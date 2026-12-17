"use strict";

const crypto = require("crypto");

// Cliente PagBank (issue #51). Sandbox é o padrão; produção (Etapa B)
// só existe atrás de três chaves simultâneas, todas desligadas por padrão:
// PAGBANK_ENVIRONMENT=production, PAGBANK_PRODUCTION_ENABLED=true e um
// token de produção separado em PAGBANK_PRODUCTION_ACCESS_TOKEN. Sem
// qualquer uma delas o cliente fica desconfigurado (fail-closed) e
// nenhuma cobrança real pode ser criada. Tokens vêm do Secret Manager
// via Cloud Run e nunca entram em respostas, erros ou logs.
// - Erros da API são sanitizados: só status HTTP e código do erro são
//   propagados, sem ecoar corpo da resposta nem credenciais.

const PAGBANK_SANDBOX_BASE_URL = "https://sandbox.api.pagseguro.com";
const PAGBANK_PRODUCTION_BASE_URL = "https://api.pagseguro.com";
const VERIFY_ORDER_ID = "ORDE_00000000-0000-0000-0000-000000000000";
const ORDER_ID_PATTERN = /^ORDE_[0-9a-fA-F-]{36}$/;
const DEFAULT_TIMEOUT_MS = 8_000;

function getPagBankConfig(env = process.env) {
  const environment = String(env.PAGBANK_ENVIRONMENT || "sandbox").trim().toLowerCase();

  if (environment === "production") {
    const productionEnabled = String(env.PAGBANK_PRODUCTION_ENABLED || "").trim().toLowerCase() === "true";
    if (!productionEnabled) {
      return { configured: false, environment, baseUrl: null, accessToken: "", reason: "production_disabled" };
    }
    const accessToken = String(env.PAGBANK_PRODUCTION_ACCESS_TOKEN || "").trim();
    if (!accessToken) {
      return { configured: false, environment, baseUrl: PAGBANK_PRODUCTION_BASE_URL, accessToken: "", reason: "missing_production_access_token" };
    }
    // Token de produção igual ao de sandbox indica troca de credencial:
    // recusa em vez de cobrar com a credencial errada.
    if (accessToken === String(env.PAGBANK_ACCESS_TOKEN || "").trim()) {
      return { configured: false, environment, baseUrl: null, accessToken: "", reason: "production_token_equals_sandbox" };
    }
    return { configured: true, environment, baseUrl: PAGBANK_PRODUCTION_BASE_URL, accessToken, reason: null };
  }
  if (environment !== "sandbox") {
    return { configured: false, environment, baseUrl: null, accessToken: "", reason: "unsupported_environment" };
  }
  const accessToken = String(env.PAGBANK_ACCESS_TOKEN || "").trim();
  if (!accessToken) {
    return { configured: false, environment, baseUrl: PAGBANK_SANDBOX_BASE_URL, accessToken: "", reason: "missing_access_token" };
  }
  return { configured: true, environment, baseUrl: PAGBANK_SANDBOX_BASE_URL, accessToken, reason: null };
}

function publicPagBankStatus(config) {
  return {
    configured: Boolean(config && config.configured),
    environment: config ? config.environment : "sandbox",
    reason: config ? config.reason : "missing_access_token",
  };
}

class PagBankApiError extends Error {
  constructor(status, code) {
    super(`PagBank respondeu HTTP ${status}${code ? ` (${code})` : ""}.`);
    this.name = "PagBankApiError";
    this.status = status;
    this.code = code || null;
  }
}

// Único ponto que monta o payment_method do Google Pay (#49). Ver o
// comentário em createGooglePayOrder: forma a confirmar com o PagBank
// (wallet documentado na issue; type/installments/capture herdados do
// cartão #58). Se a API esperar outra forma (ex.: type próprio de
// carteira), a correção é só aqui.
function buildGooglePayPaymentMethod(credential) {
  return {
    type: "CREDIT_CARD",
    installments: 1,
    capture: true,
    wallet: {
      type: "GOOGLE_PAY",
      credential: String(credential),
    },
  };
}

function createPagBankClient(options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const config = options.config || getPagBankConfig(options.env || process.env);
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;

  const expectedBaseUrl = config.environment === "production"
    ? PAGBANK_PRODUCTION_BASE_URL
    : PAGBANK_SANDBOX_BASE_URL;
  if (config.baseUrl !== expectedBaseUrl) {
    throw new Error("Cliente PagBank: URL base não corresponde ao ambiente configurado.");
  }
  if (!config.accessToken) {
    throw new Error("Token PagBank do ambiente configurado não está definido.");
  }

  async function request(path, { method = "GET", body } = {}) {
    const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    const response = await fetchImpl(`${config.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${config.accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": "agendamento-cilios-backend/1.0",
      },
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
      const code = payload && Array.isArray(payload.error_messages)
        ? payload.error_messages[0] && payload.error_messages[0].code
        : null;
      throw new PagBankApiError(response.status, code ? String(code) : null);
    }
    return payload;
  }

  return {
    environment: config.environment,
    baseUrl: config.baseUrl,

    // Leitura inofensiva: consultar um pedido inexistente retorna 404
    // quando o token é aceito e 401/403 quando não é. Nenhuma cobrança
    // é criada e nenhum dado de cliente é enviado.
    async verifyAuthentication() {
      try {
        await request(`/orders/${VERIFY_ORDER_ID}`);
        return { authenticated: true, environment: config.environment, httpStatus: 200 };
      } catch (err) {
        if (err instanceof PagBankApiError && err.status === 404) {
          return { authenticated: true, environment: config.environment, httpStatus: 404 };
        }
        if (err instanceof PagBankApiError && (err.status === 401 || err.status === 403)) {
          return { authenticated: false, environment: config.environment, httpStatus: err.status };
        }
        throw err;
      }
    },

    async getOrder(orderId) {
      if (!ORDER_ID_PATTERN.test(String(orderId || ""))) {
        throw new Error("Identificador de pedido PagBank inválido.");
      }
      return request(`/orders/${orderId}`);
    },

    // Chave pública para criptografia do cartão no navegador
    // (PagBank.js). É pública por desenho; o token continua secreto.
    async getCardPublicKey() {
      const payload = await request("/public-keys/card");
      const publicKey = payload && typeof payload.public_key === "string"
        ? payload.public_key.trim()
        : "";
      if (!publicKey) throw new Error("Resposta de chave pública inválida do PagBank.");
      return publicKey;
    },

    // Cobrança de cartão transparente (#58): recebe SOMENTE o cartão
    // já criptografado no navegador pelo PagBank.js. Número, validade
    // e CVV brutos nunca chegam a este módulo. À vista (installments
    // 1) até a decisão de parcelamento de #43/#50.
    async createCardOrder({
      referenceId,
      customerName,
      customerEmail,
      customerTaxId,
      itemName,
      amountCents,
      encryptedCard,
      cardType,
      holderName,
      notificationUrls,
    }) {
      const type = cardType === "DEBIT_CARD" ? "DEBIT_CARD" : "CREDIT_CARD";
      const paymentMethod = {
        type,
        capture: true,
        card: {
          encrypted: String(encryptedCard),
          holder: {
            name: String(holderName),
            tax_id: String(customerTaxId),
          },
        },
      };
      if (type === "CREDIT_CARD") paymentMethod.installments = 1;
      const body = {
        reference_id: String(referenceId),
        customer: {
          name: String(customerName),
          email: String(customerEmail),
          tax_id: String(customerTaxId),
        },
        items: [
          {
            name: String(itemName),
            quantity: 1,
            unit_amount: Number(amountCents),
          },
        ],
        charges: [
          {
            reference_id: String(referenceId),
            description: String(itemName),
            amount: { value: Number(amountCents), currency: "BRL" },
            payment_method: paymentMethod,
          },
        ],
      };
      if (Array.isArray(notificationUrls) && notificationUrls.length > 0) {
        body.notification_urls = notificationUrls.map((url) => String(url));
      }
      return request("/orders", { method: "POST", body });
    },

    // Cobrança Google Pay (#49, slice sandbox): a credencial é o token
    // que o Google Pay devolve ao navegador; ela só trafega nesta
    // chamada e nunca é persistida nem logada. A montagem do
    // payment_method fica isolada em buildGooglePayPaymentMethod
    // (abaixo) porque a forma exata não pôde ser confirmada na
    // referência oficial acessível neste slice: a issue #49 documenta
    // o objeto wallet { type: "GOOGLE_PAY", credential }; o type
    // CREDIT_CARD + installments/capture segue o padrão da cobrança
    // de cartão (#58), já que a credencial do Google Pay é um token
    // de cartão. Confirmar com o PagBank antes de qualquer produção.
    async createGooglePayOrder({
      referenceId,
      customerName,
      customerEmail,
      customerTaxId,
      itemName,
      amountCents,
      credential,
      notificationUrls,
    }) {
      const body = {
        reference_id: String(referenceId),
        customer: {
          name: String(customerName),
          email: String(customerEmail),
          tax_id: String(customerTaxId),
        },
        items: [
          {
            name: String(itemName),
            quantity: 1,
            unit_amount: Number(amountCents),
          },
        ],
        charges: [
          {
            reference_id: String(referenceId),
            description: String(itemName),
            amount: { value: Number(amountCents), currency: "BRL" },
            payment_method: buildGooglePayPaymentMethod(credential),
          },
        ],
      };
      if (Array.isArray(notificationUrls) && notificationUrls.length > 0) {
        body.notification_urls = notificationUrls.map((url) => String(url));
      }
      return request("/orders", { method: "POST", body });
    },

    async createPixOrder({
      referenceId,
      customerName,
      customerEmail,
      customerTaxId,
      itemName,
      amountCents,
      expiresAt,
      notificationUrls,
    }) {
      const body = {
        reference_id: String(referenceId),
        customer: {
          name: String(customerName),
          email: String(customerEmail),
          tax_id: String(customerTaxId),
        },
        items: [
          {
            name: String(itemName),
            quantity: 1,
            unit_amount: Number(amountCents),
          },
        ],
        qr_codes: [
          {
            amount: { value: Number(amountCents) },
            expiration_date: String(expiresAt),
          },
        ],
      };
      if (Array.isArray(notificationUrls) && notificationUrls.length > 0) {
        body.notification_urls = notificationUrls.map((url) => String(url));
      }
      return request("/orders", { method: "POST", body });
    },
  };
}

// Status público e sanitizado para diagnóstico: informa se o segredo foi
// injetado e se a autenticação do ambiente funciona, sem expor o token.
async function getPagBankStatus(options = {}) {
  const config = options.config || getPagBankConfig(options.env || process.env);
  const status = publicPagBankStatus(config);
  if (!config.configured) {
    return { ...status, authenticated: false };
  }
  const client = options.client || createPagBankClient({
    fetchImpl: options.fetchImpl,
    config,
    timeoutMs: options.timeoutMs,
  });
  const verification = await client.verifyAuthentication();
  return {
    ...status,
    authenticated: verification.authenticated,
    httpStatus: verification.httpStatus,
  };
}

// Autenticidade do webhook PagBank: o header x-authenticity-token é o
// SHA-256 hexadecimal de "{token}-{payload bruto}", sem formatação.
// A comparação é em tempo constante e o token nunca sai deste módulo.
function verifyPagBankWebhookAuthenticity(rawBody, authenticityToken, options = {}) {
  const config = options.config || getPagBankConfig(options.env || process.env);
  if (!config.configured || !config.accessToken) return false;
  const received = String(authenticityToken || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(received)) return false;
  const expected = crypto
    .createHash("sha256")
    .update(`${config.accessToken}-${String(rawBody || "")}`, "utf8")
    .digest("hex");
  return crypto.timingSafeEqual(Buffer.from(received, "utf8"), Buffer.from(expected, "utf8"));
}

// Resumo sanitizado da notificação para log e resposta: só identificadores,
// status e valores. Nunca inclui cliente, cartão ou payload bruto.
function summarizePagBankWebhook(payload) {
  const charges = payload && Array.isArray(payload.charges) ? payload.charges : [];
  // Notificação avulsa de cobrança (CHAR_...) pode trazer status, valor e
  // método na raiz, sem charges[]. Nesse caso a raiz é a própria cobrança.
  const rootCharge = charges.length === 0
    && payload
    && typeof payload.id === "string"
    && payload.id.startsWith("CHAR_")
    ? [payload]
    : charges;
  return {
    id: payload && payload.id ? String(payload.id) : null,
    referenceId: payload && payload.reference_id ? String(payload.reference_id) : null,
    status: payload && payload.status ? String(payload.status) : null,
    // Só os nomes dos campos de topo, para o formato da notificação ser
    // observável no log sem expor valores nem dados do cliente.
    payloadKeys: payload && typeof payload === "object" ? Object.keys(payload) : [],
    charges: rootCharge.map((charge) => ({
      id: charge && charge.id ? String(charge.id) : null,
      status: charge && charge.status ? String(charge.status) : null,
      amountCents: charge && charge.amount && Number.isFinite(charge.amount.value)
        ? charge.amount.value
        : null,
      method: charge && charge.payment_method && charge.payment_method.type
        ? String(charge.payment_method.type)
        : null,
    })),
  };
}

// Sanitiza o pedido Pix retornado pela API PagBank para uso no frontend:
// nunca expõe dados do cliente, credenciais ou payload bruto.
function sanitizePixOrder(order) {
  if (!order || typeof order !== "object") return null;
  const charges = Array.isArray(order.charges) ? order.charges : [];
  const firstCharge = charges.length > 0 && charges[0] && typeof charges[0] === "object"
    ? charges[0]
    : null;
  const qrCodes = Array.isArray(order.qr_codes) ? order.qr_codes : [];
  const firstQrCode = qrCodes.length > 0 && qrCodes[0] && typeof qrCodes[0] === "object"
    ? qrCodes[0]
    : null;
  const links = firstQrCode && Array.isArray(firstQrCode.links) ? firstQrCode.links : [];
  const pngLink = links.find((link) => link && link.rel === "QRCODE.PNG" && link.href);

  let status = null;
  if (firstCharge && firstCharge.status) {
    status = String(firstCharge.status);
  } else if (firstQrCode) {
    status = "WAITING";
  } else if (order.status) {
    status = String(order.status);
  }

  const qrAmount = firstQrCode && firstQrCode.amount && Number.isFinite(firstQrCode.amount.value)
    ? firstQrCode.amount.value
    : null;
  const chargeAmount = firstCharge && firstCharge.amount && Number.isFinite(firstCharge.amount.value)
    ? firstCharge.amount.value
    : null;

  return {
    orderId: order.id ? String(order.id) : null,
    referenceId: order.reference_id ? String(order.reference_id) : null,
    status,
    amountCents: qrAmount !== null ? qrAmount : chargeAmount,
    qrCodeText: firstQrCode && firstQrCode.text ? String(firstQrCode.text) : null,
    qrCodeImageUrl: pngLink ? String(pngLink.href) : null,
    expiresAt: firstQrCode && firstQrCode.expiration_date
      ? String(firstQrCode.expiration_date)
      : null,
  };
}

// Sanitiza o pedido de cartão para o frontend: status, valor, método,
// bandeira e últimos 4 dígitos (quando a API os devolve). Nunca expõe
// cartão criptografado, cliente, CPF ou payload bruto.
function sanitizeCardOrder(order) {
  if (!order || typeof order !== "object") return null;
  const charges = Array.isArray(order.charges) ? order.charges : [];
  const charge = charges.length > 0 && charges[0] && typeof charges[0] === "object"
    ? charges[0]
    : null;
  const method = charge && charge.payment_method && typeof charge.payment_method === "object"
    ? charge.payment_method
    : null;
  const card = method && method.card && typeof method.card === "object" ? method.card : null;
  const lastDigits = card && typeof card.last_digits === "string" && /^\d{4}$/.test(card.last_digits)
    ? card.last_digits
    : null;
  return {
    orderId: order.id ? String(order.id) : null,
    referenceId: order.reference_id ? String(order.reference_id) : null,
    status: charge && charge.status ? String(charge.status) : (order.status ? String(order.status) : null),
    amountCents: charge && charge.amount && Number.isFinite(charge.amount.value)
      ? charge.amount.value
      : null,
    methodType: method && method.type ? String(method.type) : null,
    brand: card && card.brand ? String(card.brand) : null,
    lastDigits,
  };
}

// Sanitiza o pedido Google Pay para o frontend: status, valor, método
// e bandeira/últimos 4 quando a API os devolve. Nunca expõe a
// credencial da carteira, cliente, CPF ou payload bruto — mesmo que a
// API ecoe a credencial na resposta.
function sanitizeGooglePayOrder(order) {
  const sanitized = sanitizeCardOrder(order);
  if (!sanitized) return null;
  return { ...sanitized, walletType: "GOOGLE_PAY" };
}

module.exports = {
  sanitizeCardOrder,
  sanitizeGooglePayOrder,
  buildGooglePayPaymentMethod,
  ORDER_ID_PATTERN,
  PAGBANK_PRODUCTION_BASE_URL,
  PAGBANK_SANDBOX_BASE_URL,
  PagBankApiError,
  createPagBankClient,
  getPagBankConfig,
  getPagBankStatus,
  getPagBankSandboxStatus: getPagBankStatus,
  publicPagBankStatus,
  sanitizePixOrder,
  summarizePagBankWebhook,
  verifyPagBankWebhookAuthenticity,
};
