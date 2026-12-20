"use strict";

const crypto = require("crypto");

// Cliente Mercado Pago: Pix (#90), cartão transparente (#100) e
// Google Pay (#101) via
// Checkout Transparente / API de Orders, único provedor de pagamento
// do projeto. Fail-closed por padrão: só habilita com a flag do
// método (MERCADOPAGO_PIX_ENABLED / MERCADOPAGO_CARD_ENABLED) E
// MERCADOPAGO_ENVIRONMENT explicitamente "test" ou "production" E o
// Access Token do ambiente correspondente. Produção exige ainda
// MERCADOPAGO_PRODUCTION_ENABLED=true e token de produção separado,
// nunca igual ao de teste. Tokens vêm do Secret Manager via Cloud
// Run e nunca entram em respostas, erros ou logs. Erros da API são
// sanitizados: só status HTTP e código são propagados.
//
// Validado em sandbox em 2026-12-18: POST /v1/orders com
// payment_method {id:"pix", type:"bank_transfer"} retornou 201,
// status action_required / waiting_transfer, com qr_code,
// qr_code_base64 e ticket_url em transactions.payments[0]
// .payment_method. Valores são strings decimais ("1.00").

const MERCADOPAGO_BASE_URL = "https://api.mercadopago.com";
// IDs de order observados: ORDTST... (teste) e ORD... (produção),
// alfanuméricos maiúsculos. Padrão conservador para nunca ecoar
// entrada arbitrária para a API.
const MERCADOPAGO_ORDER_ID_PATTERN = /^ORD[A-Z0-9]{10,60}$/;
// Device ID do SDK JS (window.MP_DEVICE_SESSION_ID, #143): padrão
// conservador para nunca ecoar entrada arbitrária no header
// X-meli-session-id. Inválido/ausente vira "" e o header é omitido
// (device é opcional; nunca falha o pagamento nem entra em log).
const MERCADOPAGO_DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const DEFAULT_TIMEOUT_MS = 8_000;

function normalizeMercadoPagoDeviceId(value) {
  const deviceId = typeof value === "string" ? value.trim() : "";
  return MERCADOPAGO_DEVICE_ID_PATTERN.test(deviceId) ? deviceId : "";
}

// HTTP 402 da Orders API (#143): a order foi criada, mas a
// transação falhou (detalhe em `errors`). O payload pode trazer a
// order no topo (com `errors` ao lado) ou aninhada em `order`/`data`.
// Só aceitamos como order recuperável se tiver id no padrão E status
// de falha (failed/rejected/canceled/cancelled/expired, com trim):
// um 402 nunca pode virar WAITING/PAID/IN_ANALYSIS. A checagem final
// pelo sanitize cobre também status_detail/pagamento divergentes
// (ex.: order failed com pagamento accredited). Fora disso, o
// chamador mantém a exceção 402 e nada é registrado.
const MERCADOPAGO_402_RECOVERABLE_STATUSES = new Set([
  "failed", "rejected", "canceled", "cancelled", "expired",
]);
function extractMercadoPagoOrder(payload) {
  if (!payload || typeof payload !== "object") return null;
  const candidates = [payload, payload.order, payload.data];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") continue;
    if (!MERCADOPAGO_ORDER_ID_PATTERN.test(String(candidate.id || ""))) continue;
    const status = typeof candidate.status === "string"
      ? candidate.status.trim().toLowerCase() : "";
    if (!MERCADOPAGO_402_RECOVERABLE_STATUSES.has(status)) continue;
    const sanitized = sanitizeMercadoPagoCardOrder(candidate);
    if (!sanitized
      || !["DECLINED", "CANCELED", "EXPIRED"].includes(sanitized.status)) {
      continue;
    }
    return candidate;
  }
  return null;
}

function getMercadoPagoConfig(env = process.env, flagEnvName = "MERCADOPAGO_PIX_ENABLED") {
  const environment = String(env.MERCADOPAGO_ENVIRONMENT || "").trim().toLowerCase();
  const flagEnabled = String(env[flagEnvName] || "").trim().toLowerCase() === "true";
  if (!flagEnabled) {
    return { configured: false, environment: environment || null, accessToken: "", reason: "flag_disabled" };
  }
  if (environment !== "test" && environment !== "production") {
    return { configured: false, environment: environment || null, accessToken: "", reason: "unsupported_environment" };
  }
  if (environment === "production") {
    const productionEnabled = String(env.MERCADOPAGO_PRODUCTION_ENABLED || "")
      .trim().toLowerCase() === "true";
    if (!productionEnabled) {
      return { configured: false, environment, accessToken: "", reason: "production_disabled" };
    }
    const accessToken = String(env.MERCADOPAGO_PRODUCTION_ACCESS_TOKEN || "").trim();
    if (!accessToken) {
      return { configured: false, environment, accessToken: "", reason: "missing_production_access_token" };
    }
    if (accessToken === String(env.MERCADOPAGO_TEST_ACCESS_TOKEN || "").trim()) {
      return { configured: false, environment, accessToken: "", reason: "production_token_equals_test" };
    }
    return { configured: true, environment, accessToken, reason: null };
  }
  const accessToken = String(env.MERCADOPAGO_TEST_ACCESS_TOKEN || "").trim();
  if (!accessToken) {
    return { configured: false, environment, accessToken: "", reason: "missing_test_access_token" };
  }
  return { configured: true, environment, accessToken, reason: null };
}

class MercadoPagoApiError extends Error {
  constructor(status, code) {
    super(`Mercado Pago respondeu HTTP ${status}${code ? ` (${code})` : ""}.`);
    this.name = "MercadoPagoApiError";
    this.status = status;
    this.code = code || null;
  }
}

// Único ponto de tradução de status da Orders API para o vocabulário
// interno (mesmo dos demais métodos: WAITING/PAID/EXPIRED/CANCELED/
// DECLINED). Tabela oficial de status da order (Checkout API):
// processed/accredited = pago e creditado; action_required/
// waiting_transfer = aguardando Pix; canceled/expired e
// failed/expired = expirado; canceled = cancelado; failed = falhou.
// Status desconhecido NUNCA vira PAID: fica WAITING e a
// reconciliação/polling decide depois. Reembolso (total ou parcial)
// mantém PAID: o pagamento existiu e o follow-up não deve regredir.
function mapMercadoPagoStatus(status, statusDetail) {
  const s = String(status || "").trim().toLowerCase();
  const d = String(statusDetail || "").trim().toLowerCase();
  if (s === "processed" || d === "accredited"
    || d === "partially_refunded" || s === "refunded") return "PAID";
  if (s === "expired" || d === "expired") return "EXPIRED";
  if (s === "canceled" || s === "cancelled") return "CANCELED";
  if (s === "failed" || s === "rejected") return "DECLINED";
  // Cartão em análise (#100/#143): processing/in_process/in_review
  // ou pending_review_manual. Nunca vira PAID sem
  // processed/accredited.
  if (s === "processing" || s === "in_process" || s === "in_review"
    || d === "pending_review_manual" || d === "pending_contingency"
    || d === "pending_challenge") return "IN_ANALYSIS";
  return "WAITING";
}

function amountString(amountCents) {
  return (Number(amountCents) / 100).toFixed(2);
}

// Headers extras só de chamadores internos validados (ex.:
// X-meli-session-id do cartão, #143); nunca sobrescrevem os headers
// já definidos (autenticação/conteúdo/idempotência). Nomes de header
// são case-insensitive, então a comparação é em minúsculas: um extra
// "authorization"/"content-type" não pode passar pelo guard.
function applyMercadoPagoExtraHeaders(headers, extraHeaders) {
  if (!extraHeaders || typeof extraHeaders !== "object") return headers;
  const reserved = new Set(Object.keys(headers).map((name) => name.toLowerCase()));
  for (const [name, value] of Object.entries(extraHeaders)) {
    const key = name.toLowerCase();
    if (value && !reserved.has(key)) {
      headers[name] = String(value);
      reserved.add(key);
    }
  }
  return headers;
}

function createMercadoPagoClient(options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const config = options.config
    || getMercadoPagoConfig(options.env || process.env, options.flagEnvName);
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
  if (!config.configured || !config.accessToken) {
    throw new Error("Mercado Pago não configurado para o ambiente informado.");
  }

  async function request(path, { method = "GET", body, idempotencyKey, extraHeaders, returnOrderOn402 = false } = {}) {
    const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    const headers = {
      Authorization: `Bearer ${config.accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": "agendamento-cilios-backend/1.0",
    };
    if (idempotencyKey) headers["X-Idempotency-Key"] = String(idempotencyKey);
    applyMercadoPagoExtraHeaders(headers, extraHeaders);
    const response = await fetchImpl(`${MERCADOPAGO_BASE_URL}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok) {
      // Só criação de order de cartão pede isto (#143): 402 com
      // order identificável é recusa registrada, não exceção.
      // Pix/Google Pay não passam a flag e seguem lançando.
      if (response.status === 402 && returnOrderOn402) {
        const order = extractMercadoPagoOrder(payload);
        if (order) return order;
      }
      const firstError = payload && Array.isArray(payload.errors)
        ? payload.errors[0]
        : null;
      const code = payload && (payload.error || payload.code
        || (firstError && firstError.code) || payload.message)
        ? String(payload.error || payload.code
          || (firstError && firstError.code) || payload.message).slice(0, 80)
        : null;
      throw new MercadoPagoApiError(response.status, code);
    }
    return payload;
  }

  return {
    environment: config.environment,

    async getOrder(orderId) {
      if (!MERCADOPAGO_ORDER_ID_PATTERN.test(String(orderId || ""))) {
        throw new Error("Identificador de pedido Mercado Pago inválido.");
      }
      return request(`/v1/orders/${orderId}`);
    },

    // Cobrança Pix transparente (#90). A chave de idempotência é
    // derivada da referência: retry da mesma criação nunca duplica
    // cobrança. Validade via expiration_time (duração ISO 8601),
    // campo da API de Orders validado em sandbox em 2026-12-18;
    // date_of_expiration não é aceito nela (400
    // unsupported_properties). String fixa mantém o corpo idêntico
    // em retries, sem conflito de idempotência.
    async createPixOrder({
      referenceId,
      customerEmail,
      itemName,
      amountCents,
      expiresAt,
    }) {
      const amount = amountString(amountCents);
      const body = {
        type: "online",
        processing_mode: "automatic",
        total_amount: amount,
        external_reference: String(referenceId),
        description: String(itemName),
        payer: { email: String(customerEmail) },
        transactions: {
          payments: [{
            amount,
            payment_method: { id: "pix", type: "bank_transfer" },
            expiration_time: "PT30M",
          }],
        },
      };
      return request("/v1/orders", {
        method: "POST",
        body,
        idempotencyKey: String(referenceId), // referência já carrega o prefixo mp90-
      });
    },

    // Cobrança de cartão transparente (#100): o token nasce no
    // navegador (MercadoPago.js/Brick) e é de uso único; número,
    // validade e CVV nunca chegam aqui. À vista (installments: 1)
    // até decisão de parcelamento (#43/#50). Referência por
    // tentativa (mp100-...-<n>) é a chave de idempotência: retry de
    // rede da mesma tentativa não duplica; recusa gera tentativa
    // nova com referência nova e token novo.
    // Google Pay via Mercado Pago (#101): o SDK JS exibe o botão,
    // verifica disponibilidade da carteira e gera um token Mercado
    // Pago a partir dos dados protegidos do Google Pay; gateway e
    // gatewayMerchantId são configurados automaticamente pelo SDK
    // (documentação oficial). O backend cria a order na Orders API
    // com esse token, como cartão de crédito à vista. A forma exata
    // do callback do SDK e do payment_method precisa ser confirmada
    // no sandbox com a conta habilitada antes de ligar a flag.
    async createGooglePayOrder({
      referenceId,
      customerEmail,
      customerTaxId,
      itemName,
      amountCents,
      googlePayToken,
      paymentMethodId,
    }) {
      const amount = amountString(amountCents);
      const payer = { email: String(customerEmail) };
      const taxId = String(customerTaxId || "").replace(/\D/g, "");
      if (taxId) payer.identification = { type: "CPF", number: taxId };
      const body = {
        type: "online",
        processing_mode: "automatic",
        total_amount: amount,
        external_reference: String(referenceId),
        description: String(itemName),
        payer,
        transactions: {
          payments: [{
            amount,
            payment_method: {
              id: String(paymentMethodId),
              type: "credit_card",
              token: String(googlePayToken),
              installments: 1,
            },
          }],
        },
      };
      return request("/v1/orders", {
        method: "POST",
        body,
        idempotencyKey: String(referenceId),
      });
    },

    // Enriquecimento #143: payer com nome, items e device ID no
    // header seguem as recomendações oficiais de aprovação.
    // capture_mode fica "automatic_async" explícito: o
    // "automatic" do PR #144 é modo binário (aprovado/recusado
    // sem pendentes; quem ficaria pendente é recusado, o que
    // pode diminuir aprovação — teste de homologação
    // 2026-12-19 voltou failed/high_risk com HTTP 402).
    // IN_ANALYSIS é estado suportado: polling, webhook e
    // reconciliação decidem o desfecho.
    async createCardOrder({
      referenceId,
      customerName,
      customerEmail,
      customerTaxId,
      itemName,
      amountCents,
      cardToken,
      paymentMethodId,
      paymentType,
      deviceId,
    }) {
      const amount = amountString(amountCents);
      const payer = { entity_type: "individual", email: String(customerEmail) };
      const nameParts = String(customerName || "").trim().split(/\s+/).filter(Boolean);
      if (nameParts.length > 0) payer.first_name = nameParts[0];
      // Nome único: sem sobrenome inventado.
      if (nameParts.length > 1) payer.last_name = nameParts.slice(1).join(" ");
      const taxId = String(customerTaxId || "").replace(/\D/g, "");
      if (taxId) payer.identification = { type: "CPF", number: taxId };
      const body = {
        type: "online",
        processing_mode: "automatic",
        capture_mode: "automatic_async",
        total_amount: amount,
        external_reference: String(referenceId),
        description: String(itemName),
        payer,
        items: [{
          title: String(itemName),
          unit_price: amount,
          quantity: 1,
        }],
        transactions: {
          payments: [{
            amount,
            payment_method: {
              id: String(paymentMethodId),
              type: String(paymentType),
              token: String(cardToken),
              installments: 1,
            },
          }],
        },
      };
      const validDeviceId = normalizeMercadoPagoDeviceId(deviceId);
      return request("/v1/orders", {
        method: "POST",
        body,
        idempotencyKey: String(referenceId),
        extraHeaders: validDeviceId
          ? { "X-meli-session-id": validDeviceId }
          : undefined,
        returnOrderOn402: true,
      });
    },
  };
}

// Sanitiza a order para uso interno/frontend: status interno, valor,
// QR copia-e-cola e imagem (base64 vira data URI; ticket_url é a
// página hospedada e NÃO é exposta, para não redirecionar a cliente
// para fora do site). Nunca expõe pagador, credenciais ou payload.
function sanitizeMercadoPagoPixOrder(order) {
  if (!order || typeof order !== "object") return null;
  const payments = order.transactions && Array.isArray(order.transactions.payments)
    ? order.transactions.payments
    : [];
  const payment = payments.length > 0 && payments[0] && typeof payments[0] === "object"
    ? payments[0]
    : null;
  const method = payment && payment.payment_method && typeof payment.payment_method === "object"
    ? payment.payment_method
    : null;
  const totalAmount = Number(order.total_amount);
  const paymentAmount = payment ? Number(payment.amount) : NaN;
  const amountCents = Number.isFinite(paymentAmount)
    ? Math.round(paymentAmount * 100)
    : (Number.isFinite(totalAmount) ? Math.round(totalAmount * 100) : null);
  const qrCodeBase64 = method && typeof method.qr_code_base64 === "string"
    ? method.qr_code_base64.trim()
    : "";
  return {
    orderId: order.id ? String(order.id) : null,
    referenceId: order.external_reference ? String(order.external_reference) : null,
    status: mapMercadoPagoStatus(
      (payment && payment.status) || order.status,
      (payment && payment.status_detail) || order.status_detail
    ),
    amountCents,
    qrCodeText: method && method.qr_code ? String(method.qr_code) : null,
    qrCodeImageUrl: qrCodeBase64 ? `data:image/png;base64,${qrCodeBase64}` : null,
    expiresAt: payment && payment.date_of_expiration
      ? String(payment.date_of_expiration)
      : null,
  };
}

// Sanitiza a order de cartão (#100): status interno, valor, bandeira
// e tipo. O token do cartão que a API ecoa em payment_method NUNCA é
// propagado, nem pagador/identificação. Últimos dígitos só se a API
// devolver em campo próprio de cartão (nunca derivados de token).
function sanitizeMercadoPagoCardOrder(order) {
  if (!order || typeof order !== "object") return null;
  const payments = order.transactions && Array.isArray(order.transactions.payments)
    ? order.transactions.payments
    : [];
  const payment = payments.length > 0 && payments[0] && typeof payments[0] === "object"
    ? payments[0]
    : null;
  const method = payment && payment.payment_method && typeof payment.payment_method === "object"
    ? payment.payment_method
    : null;
  const card = payment && payment.card && typeof payment.card === "object"
    ? payment.card
    : null;
  const totalAmount = Number(order.total_amount);
  const paymentAmount = payment ? Number(payment.amount) : NaN;
  const amountCents = Number.isFinite(paymentAmount)
    ? Math.round(paymentAmount * 100)
    : (Number.isFinite(totalAmount) ? Math.round(totalAmount * 100) : null);
  const lastFour = card && /^\d{4}$/.test(String(card.last_four_digits || ""))
    ? String(card.last_four_digits)
    : null;
  return {
    orderId: order.id ? String(order.id) : null,
    referenceId: order.external_reference ? String(order.external_reference) : null,
    status: mapMercadoPagoStatus(
      (payment && payment.status) || order.status,
      (payment && payment.status_detail) || order.status_detail
    ),
    amountCents,
    brand: method && method.id ? String(method.id) : null,
    paymentType: method && method.type ? String(method.type) : null,
    lastFourDigits: lastFour,
  };
}

// Autenticidade do webhook (documentação oficial de notificações do
// Checkout Transparente): header x-signature "ts=<ts>,v1=<hmac>",
// HMAC-SHA256 com o segredo da aplicação sobre o manifest
// "id:<data.id>;request-id:<x-request-id>;ts:<ts>;" (pares ausentes
// são omitidos; o data.id entra em minúsculas no manifest, mesmo
// quando a URL traz o ID da order em maiúsculas, ex.: ORDTST...). Comparação em tempo constante. Mesmo com assinatura
// válida, quem chama SEMPRE reconfirma a order na API e nunca confia
// no payload. Sem segredo configurado, retorna false (fail-closed).
function verifyMercadoPagoWebhookSignature({ dataId, requestId, signatureHeader }, options = {}) {
  const env = options.env || process.env;
  const secret = String(options.secret || env.MERCADOPAGO_WEBHOOK_SECRET || "").trim();
  if (!secret) return false;
  const parts = {};
  for (const pair of String(signatureHeader || "").split(",")) {
    const idx = pair.indexOf("=");
    if (idx > 0) parts[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
  }
  const ts = parts.ts || "";
  const v1 = (parts.v1 || "").toLowerCase();
  if (!ts || !/^[0-9a-f]{64}$/.test(v1)) return false;
  const manifestParts = [];
  if (dataId) manifestParts.push(`id:${String(dataId).toLowerCase()}`);
  if (requestId) manifestParts.push(`request-id:${requestId}`);
  manifestParts.push(`ts:${ts}`);
  const manifest = `${manifestParts.join(";")};`;
  const expected = crypto.createHmac("sha256", secret).update(manifest, "utf8").digest("hex");
  return crypto.timingSafeEqual(Buffer.from(v1, "utf8"), Buffer.from(expected, "utf8"));
}

// Resumo sanitizado da notificação para log/resposta: só
// identificadores e status. Nunca inclui pagador nem payload bruto.
function summarizeMercadoPagoWebhook(payload, queryDataId) {
  const data = payload && typeof payload.data === "object" && payload.data ? payload.data : {};
  return {
    type: payload && payload.type ? String(payload.type) : null,
    action: payload && payload.action ? String(payload.action) : null,
    dataId: queryDataId ? String(queryDataId) : (data.id ? String(data.id) : null),
    status: data.status ? String(data.status) : null,
    statusDetail: data.status_detail ? String(data.status_detail) : null,
    payloadKeys: payload && typeof payload === "object" ? Object.keys(payload) : [],
  };
}

module.exports = {
  applyMercadoPagoExtraHeaders,
  MERCADOPAGO_BASE_URL,
  MERCADOPAGO_ORDER_ID_PATTERN,
  MercadoPagoApiError,
  createMercadoPagoClient,
  extractMercadoPagoOrder,
  getMercadoPagoConfig,
  mapMercadoPagoStatus,
  normalizeMercadoPagoDeviceId,
  sanitizeMercadoPagoCardOrder,
  // Google Pay devolve order de cartão: mesmo sanitize (token e
  // pagador nunca propagados).
  sanitizeMercadoPagoGooglePayOrder: sanitizeMercadoPagoCardOrder,
  sanitizeMercadoPagoPixOrder,
  summarizeMercadoPagoWebhook,
  verifyMercadoPagoWebhookSignature,
};
