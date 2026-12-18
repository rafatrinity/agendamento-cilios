const http = require("http");
const crypto = require("crypto");
const {
  ORDER_ID_PATTERN,
  createPagBankClient,
  getPagBankConfig,
  getPagBankSandboxStatus,
  sanitizeCardOrder,
  sanitizeGooglePayOrder,
  sanitizePixOrder,
  summarizePagBankWebhook,
  verifyPagBankWebhookAuthenticity,
} = require("./pagbank");
const {
  createConfiguredCardStore,
  createConfiguredGooglePayStore,
  createConfiguredMercadoPagoPixStore,
  createConfiguredPixStore,
} = require("./pix-store");
const {
  MERCADOPAGO_ORDER_ID_PATTERN,
  createMercadoPagoClient,
  getMercadoPagoConfig,
  sanitizeMercadoPagoPixOrder,
  summarizeMercadoPagoWebhook,
  verifyMercadoPagoWebhookSignature,
} = require("./mercadopago");
const { createAlerter, withTransientRetry } = require("./alerts");
const { STATIC_CATALOG, catalogMap, createConfiguredCatalogService } = require("./catalog");
const {
  createWhatsAppWebhookProcessor,
  extractIncomingMessages,
  verifyWebhookChallenge,
  verifyWebhookSignature,
} = require("./whatsapp-webhook");
const {
  createConfiguredCommandStore,
  createWhatsAppCommandService,
} = require("./whatsapp-commands");
const CALENDAR_ID = process.env.CALENDAR_ID || "5c8714c84c638cf37e3879178c4837c0d911431ff6ec11b02c9d59acad1b9a3d@group.calendar.google.com";
const STUDIO_ADDRESS = process.env.STUDIO_ADDRESS || "RG Mall - Engenho do Mato, Região Oceânica, Niterói - RJ";
const TIME_ZONE = "America/Sao_Paulo";
const OPEN_MINUTES = 9 * 60;  // 09:00
const CLOSE_MINUTES = 19 * 60; // 19:00

function nonNegativeIntegerEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

function getBookingRules() {
  return {
    windowDays: nonNegativeIntegerEnv("BOOKING_WINDOW_DAYS", 30),
    minLeadMinutes: nonNegativeIntegerEnv("MIN_BOOKING_LEAD_MINUTES", 60),
    openMinutes: OPEN_MINUTES,
    closeMinutes: CLOSE_MINUTES,
  };
}

function getStudioDateIso(nowMs) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(nowMs));
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function addDaysToDateIso(dateIso, days) {
  const [year, month, day] = dateIso.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days, 12));
  return [
    date.getUTCFullYear(),
    String(date.getUTCMonth() + 1).padStart(2, "0"),
    String(date.getUTCDate()).padStart(2, "0"),
  ].join("-");
}

const DEFAULT_ALLOWED_ORIGINS = [
  "https://rafatrinity.github.io",
  "http://localhost:3000",
  "http://localhost:5500",
  "http://127.0.0.1:5500",
  "http://localhost:8080",
  "http://127.0.0.1:8080",
];

// Catálogo estático embutido = seed/fallback do catálogo dinâmico (#67).
// A fonte de verdade em produção é o Firestore (coleção `catalog`);
// PROCEDURES_CATALOG segue exportado para testes e fallback síncrono.
const PROCEDURES_CATALOG = Object.freeze(catalogMap(STATIC_CATALOG.map((proc) => ({ ...proc }))));

function getAllowedOrigins() {
  const extra = String(process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return new Set([...DEFAULT_ALLOWED_ORIGINS, ...extra]);
}

function getCorsHeaders(req) {
  const origin = req.headers?.origin;
  const headers = {
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
  if (origin && getAllowedOrigins().has(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function sendJson(req, res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...getCorsHeaders(req),
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

function formatBRL(value) {
  return `R$ ${Number(value).toFixed(2).replace(".", ",")}`;
}

// Pix transparente (issue #57): dados primeiro; clicar em pagar
// antecipado confirma/bloqueia o agendamento e gera o QR no bottom
// sheet, com desconto de 5% calculado no servidor e janela de 30 minutos.
// Não pagar nunca cancela nem libera o horário: o agendamento continua
// pelo valor cheio, como não pago, para a profissional conversar no
// WhatsApp. Cancelamento é só manual, na agenda, após conversa.
const PIX_DISCOUNT_PERCENT = 5;
const PIX_PAYMENT_WINDOW_MS = 30 * 60_000;
// Reconciliação no servidor: só pedidos pendentes criados nesta janela
// são reconfirmados na API. Mais velhos que isso já expiraram/resolveram
// e varrê-los para sempre só geraria chamada e ruído.
const PAYMENT_RECONCILE_WINDOW_MS = 48 * 60 * 60_000;

// Comparação em tempo constante via hash: timingSafeEqual direto
// lançaria (e vazaria pelo tamanho) com segredos de comprimentos
// diferentes; os hashes têm sempre o mesmo tamanho.
function timingSafeSecretEqual(provided, expected) {
  const providedHash = crypto.createHash("sha256").update(String(provided || "")).digest();
  const expectedHash = crypto.createHash("sha256").update(String(expected || "")).digest();
  return crypto.timingSafeEqual(providedHash, expectedHash);
}

function calculatePixAmountCents(priceReais) {
  return Math.round(Number(priceReais) * 100 * (100 - PIX_DISCOUNT_PERCENT) / 100);
}

function isValidCpf(value) {
  const digits = String(value || "").replace(/\D/g, "");
  if (!/^\d{11}$/.test(digits) || /^(\d)\1{10}$/.test(digits)) return false;
  for (const length of [9, 10]) {
    let sum = 0;
    for (let i = 0; i < length; i += 1) sum += Number(digits[i]) * (length + 1 - i);
    const check = (sum * 10) % 11 % 10;
    if (check !== Number(digits[length])) return false;
  }
  return true;
}

function pixReferenceId(bookingEventId) {
  const hash = crypto.createHash("sha256").update(String(bookingEventId)).digest("hex");
  return `pix57-${hash.slice(0, 32)}`;
}

function pixPaymentState(status) {
  if (status === "PAID") return "paid_discount";
  if (["EXPIRED", "DECLINED", "CANCELED"].includes(status)) return "unpaid_full_price";
  return "awaiting_payment";
}

function publicPixOrder(record) {
  if (!record) return null;
  return {
    orderId: record.orderId || null,
    referenceId: record.referenceId || null,
    status: record.status || null,
    amountCents: Number.isFinite(record.amountCents) ? record.amountCents : null,
    amountFormatted: Number.isFinite(record.amountCents)
      ? formatBRL(record.amountCents / 100)
      : null,
    originalAmountCents: Number.isFinite(record.originalAmountCents)
      ? record.originalAmountCents
      : null,
    discountPercent: PIX_DISCOUNT_PERCENT,
    paymentState: pixPaymentState(record.status),
    qrCodeText: record.qrCodeText || null,
    qrCodeImageUrl: record.qrCodeImageUrl || null,
    expiresAt: record.expiresAt || null,
  };
}

// Cartão transparente (issue #58): mesmo desconto/janela do Pix, à
// vista até a decisão de parcelamento (#43/#50). O backend só recebe o
// cartão criptografado pelo PagBank.js no navegador; número, validade
// e CVV brutos são recusados se aparecerem no payload, por defesa em
// profundidade, e nunca são logados nem persistidos.
function cardReferenceId(bookingEventId, attempt) {
  const hash = crypto.createHash("sha256").update(String(bookingEventId)).digest("hex");
  return `card58-${hash.slice(0, 28)}-${attempt}`;
}

function cardPaymentState(status) {
  if (status === "PAID") return "paid_discount";
  if (["DECLINED", "CANCELED", "EXPIRED"].includes(status)) return "unpaid_full_price";
  return "awaiting_payment";
}

const CARD_DECLINED_MESSAGE = "O cartão foi recusado. Confira os dados ou tente outro cartão; "
  + "seu agendamento continua reservado pelo valor cheio e nada foi cancelado.";

function publicCardOrder(record) {
  if (!record) return null;
  return {
    orderId: record.orderId || null,
    referenceId: record.referenceId || null,
    status: record.status || null,
    amountCents: Number.isFinite(record.amountCents) ? record.amountCents : null,
    amountFormatted: Number.isFinite(record.amountCents)
      ? formatBRL(record.amountCents / 100)
      : null,
    originalAmountCents: Number.isFinite(record.originalAmountCents)
      ? record.originalAmountCents
      : null,
    discountPercent: PIX_DISCOUNT_PERCENT,
    installments: 1,
    methodType: record.methodType || null,
    brand: record.brand || null,
    lastDigits: record.lastDigits || null,
    paymentState: cardPaymentState(record.status),
    message: record.status === "DECLINED" ? CARD_DECLINED_MESSAGE : null,
  };
}

// Google Pay (issue #49, slice sandbox): mesmo desconto/janela do
// Pix/cartão, à vista. O backend só recebe a credencial (token) que o
// Google Pay devolve ao navegador; ela é repassada uma única vez ao
// PagBank e nunca é persistida nem logada. Dado bruto de cartão é
// recusado como no #58. Produção é fail-closed neste slice: o endpoint
// só habilita em sandbox com flag própria (ver googlePayEnabled).
function googlePayReferenceId(bookingEventId, attempt) {
  const hash = crypto.createHash("sha256").update(String(bookingEventId)).digest("hex");
  return `gpay49-${hash.slice(0, 28)}-${attempt}`;
}

function googlePayPaymentState(status) {
  return cardPaymentState(status);
}

const GOOGLE_PAY_DECLINED_MESSAGE = "O pagamento com Google Pay foi recusado. "
  + "Tente novamente ou pague no salão; seu agendamento continua reservado "
  + "pelo valor cheio e nada foi cancelado.";

function publicGooglePayOrder(record) {
  if (!record) return null;
  return {
    orderId: record.orderId || null,
    referenceId: record.referenceId || null,
    status: record.status || null,
    amountCents: Number.isFinite(record.amountCents) ? record.amountCents : null,
    amountFormatted: Number.isFinite(record.amountCents)
      ? formatBRL(record.amountCents / 100)
      : null,
    originalAmountCents: Number.isFinite(record.originalAmountCents)
      ? record.originalAmountCents
      : null,
    discountPercent: PIX_DISCOUNT_PERCENT,
    installments: 1,
    methodType: record.methodType || null,
    walletType: "GOOGLE_PAY",
    brand: record.brand || null,
    lastDigits: record.lastDigits || null,
    paymentState: googlePayPaymentState(record.status),
    message: record.status === "DECLINED" ? GOOGLE_PAY_DECLINED_MESSAGE : null,
  };
}

// Pix Mercado Pago (issue #90): mesmo desconto/janela/regras do Pix
// PagBank (#57), outro provedor. Referência própria (mp90-) para os
// ledgers nunca se misturarem e para a anti-dupla-cobrança enxergar
// os dois Pix como métodos distintos.
function mercadoPagoPixReferenceId(bookingEventId) {
  const hash = crypto.createHash("sha256").update(String(bookingEventId)).digest("hex");
  return `mp90-${hash.slice(0, 32)}`;
}

function publicMercadoPagoPixOrder(record) {
  if (!record) return null;
  return { ...publicPixOrder(record), provider: "mercadopago" };
}

const RAW_CARD_FIELDS = [
  "cardNumber", "number", "pan", "cvv", "securityCode", "security_code",
  "expMonth", "expYear", "expiry", "expiration", "card",
];

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1e6) reject(new Error("Payload muito grande"));
    });
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error("JSON inválido"));
      }
    });
    req.on("error", reject);
  });
}

// Corpo bruto em Buffer, para assinaturas HMAC byte a byte (webhook
// do WhatsApp). readRawBody mantém a versão string do PagBank.
function readRawBodyBuffer(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1e6) {
        reject(new Error("Payload muito grande"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readRawBody(req) {
  return (await readRawBodyBuffer(req)).toString("utf8");
}

function formatDateBR(dateIso) {
  const [year, month, day] = dateIso.split("-").map(Number);
  return `${String(day).padStart(2, "0")}/${String(month).padStart(2, "0")}/${year}`;
}

function formatWhatsAppNumber(phone) {
  let digits = String(phone || "").replace(/\D/g, "");
  const countryCode = process.env.WHATSAPP_DEFAULT_COUNTRY_CODE || "55";
  if (digits.length === 10 || digits.length === 11) digits = countryCode + digits;
  return digits;
}

function parseValidDateIso(dateIso) {
  if (!dateIso || !/^\d{4}-\d{2}-\d{2}$/.test(dateIso)) return null;
  const [year, month, day] = dateIso.split("-").map(Number);
  const utcDate = new Date(Date.UTC(year, month - 1, day));
  if (
    utcDate.getUTCFullYear() !== year ||
    utcDate.getUTCMonth() !== month - 1 ||
    utcDate.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day, dayOfWeek: utcDate.getUTCDay() };
}

function hasBusyOverlap(start, end, busyIntervals) {
  return (busyIntervals || []).some((item) => {
    if (!item || !item.start || !item.end) return false;
    const busyStart = new Date(item.start);
    const busyEnd = new Date(item.end);
    if (!Number.isFinite(busyStart.getTime()) || !Number.isFinite(busyEnd.getTime())) {
      return false;
    }
    return start < busyEnd && end > busyStart;
  });
}

function validateAndResolveBooking(data, nowMs = Date.now(), catalog = PROCEDURES_CATALOG) {
  if (!data || typeof data !== "object") {
    return { ok: false, status: 400, error: "Payload inválido." };
  }

  const procId = typeof data.procId === "string" ? data.procId.trim() : "";
  const proc = catalog[procId];
  if (!proc) {
    return { ok: false, status: 400, error: "Procedimento inválido ou não encontrado no catálogo." };
  }
  if (proc.available === false) {
    return { ok: false, status: 400, error: "Procedimento indisponível no momento." };
  }

  const dateIso = typeof data.dateIso === "string" ? data.dateIso.trim() : "";
  const parsedDate = parseValidDateIso(dateIso);
  if (!parsedDate) {
    return { ok: false, status: 400, error: "Data inválida. Use o formato YYYY-MM-DD." };
  }
  if (parsedDate.dayOfWeek === 0) {
    return { ok: false, status: 400, error: "O estúdio não realiza atendimentos aos domingos." };
  }
  const bookingRules = getBookingRules();
  const lastBookableDate = addDaysToDateIso(getStudioDateIso(nowMs), bookingRules.windowDays);
  if (dateIso > lastBookableDate) {
    return {
      ok: false,
      status: 400,
      error: `Agendamentos estão disponíveis somente para os próximos ${bookingRules.windowDays} dias.`,
    };
  }

  const time = typeof data.time === "string" ? data.time.trim() : "";
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    return { ok: false, status: 400, error: "Horário inválido. Use o formato HH:MM." };
  }
  const [hour, minute] = time.split(":").map(Number);
  const startMinutes = hour * 60 + minute;
  const endMinutes = startMinutes + proc.durationMin;
  if (startMinutes < OPEN_MINUTES || endMinutes > CLOSE_MINUTES) {
    return {
      ok: false,
      status: 400,
      error: "Horário fora do expediente (09:00 às 19:00) ou procedimento ultrapassa o fechamento.",
    };
  }


  const start = new Date(`${dateIso}T${time}:00-03:00`);
  const end = new Date(start.getTime() + proc.durationMin * 60000);
  if (!Number.isFinite(start.getTime()) || start.getTime() <= nowMs) {
    return { ok: false, status: 400, error: "Não é possível agendar em data ou horário que já passou." };
  }
  if (start.getTime() < nowMs + bookingRules.minLeadMinutes * 60_000) {
    return {
      ok: false,
      status: 400,
      error: `Agendamentos precisam de antecedência mínima de ${bookingRules.minLeadMinutes} minutos.`,
    };
  }

  const clientName = String(data.clientName || "").trim();
  if (clientName.length < 3 || clientName.length > 120) {
    return { ok: false, status: 400, error: "Informe seu nome completo." };
  }

  // A notificação automática vai só para a profissional; telefone/WhatsApp
  // da cliente é o contato principal e é sempre obrigatório.
  // notificationPreference/clientEmail de clientes antigos são ignorados.
  const rawClientPhone = String(data.clientPhone || "").trim();
  const rawPhoneDigits = rawClientPhone.replace(/\D/g, "");
  const phoneDigits = rawPhoneDigits.length === 13 && rawPhoneDigits.startsWith("55")
    ? rawPhoneDigits.slice(2)
    : rawPhoneDigits;
  if (!/^(?:11|12|13|14|15|16|17|18|19|21|22|24|27|28|31|32|33|34|35|37|38|41|42|43|44|45|46|47|48|49|51|53|54|55|61|62|63|64|65|66|67|68|69|71|73|74|75|77|79|81|82|83|84|85|86|87|88|89|91|92|93|94|95|96|97|98|99)9\d{8}$/.test(phoneDigits)) {
    return { ok: false, status: 400, error: "Informe um celular brasileiro válido com DDD." };
  }
  const clientPhone = phoneDigits;

  const intakeSensitivity = ["yes", "no"].includes(String(data.intakeSensitivity || ""))
    ? String(data.intakeSensitivity)
    : "";
  const intakeRemoval = ["yes", "no"].includes(String(data.intakeRemoval || ""))
    ? String(data.intakeRemoval)
    : "no";
  const intakeNotes = String(data.intakeNotes || "").trim().slice(0, 300);
  const paymentIntent = ["pix_advance", "mercadopago_pix_advance", "card_advance", "google_pay_advance", "salon"].includes(String(data.paymentIntent || ""))
    ? String(data.paymentIntent)
    : "";

  const requestHash = crypto
    .createHash("sha256")
    .update(JSON.stringify({
      procId: proc.id,
      dateIso,
      time,
      clientName,
      phoneDigits,
      intakeSensitivity,
      intakeRemoval,
      intakeNotes,
      paymentIntent,
    }))
    .digest("hex");

  const requestId = typeof data.requestId === "string" && data.requestId.trim()
    ? data.requestId.trim().slice(0, 128)
    : requestHash;

  return {
    ok: true,
    booking: {
      procId: proc.id,
      procName: proc.name,
      durationMin: proc.durationMin,
      price: proc.price,
      priceFormatted: formatBRL(proc.price),
      dateIso,
      time,
      start,
      end,
      clientName,
      clientPhone,
      intakeSensitivity,
      intakeRemoval,
      intakeNotes,
      paymentIntent,
      requestId,
      requestHash,
    },
  };
}

function createRateLimiter({ windowMs = 60_000, maxRequests = 30 } = {}) {
  const hits = new Map();
  return function checkLimit(key, nowMs = Date.now()) {
    const entry = hits.get(key);
    if (!entry || nowMs >= entry.resetAt) {
      hits.set(key, { count: 1, resetAt: nowMs + windowMs });
      if (hits.size > 1000) {
        for (const [k, v] of hits.entries()) {
          if (nowMs >= v.resetAt) hits.delete(k);
        }
      }
      return { allowed: true, retryAfterSec: 0 };
    }
    entry.count += 1;
    if (entry.count > maxRequests) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - nowMs) / 1000)),
      };
    }
    return { allowed: true, retryAfterSec: 0 };
  };
}

async function queryFreeBusy(dateIso, token, fetchImpl = fetch) {
  // Leitura idempotente: retry curto em falha transitória (#61).
  const fbRes = await withTransientRetry(() => fetchImpl("https://www.googleapis.com/calendar/v3/freeBusy", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      timeMin: `${dateIso}T00:00:00-03:00`,
      timeMax: `${dateIso}T23:59:59-03:00`,
      timeZone: TIME_ZONE,
      items: [{ id: CALENDAR_ID }],
    }),
  }));

  if (!fbRes.ok) {
    const err = new Error("Erro na API freeBusy");
    err.status = fbRes.status;
    err.details = await fbRes.text();
    throw err;
  }

  const fbData = await fbRes.json().catch(() => null);
  const calInfo = fbData?.calendars?.[CALENDAR_ID];
  if (calInfo?.errors?.length) {
    const err = new Error("Sem acesso à agenda");
    err.status = 403;
    err.details = calInfo.errors;
    throw err;
  }
  if (!calInfo || !Array.isArray(calInfo.busy)) {
    const err = new Error("Resposta inválida ao consultar agenda.");
    err.status = 502;
    throw err;
  }

  return calInfo.busy;
}

function collapseTemplateWhitespace(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}


// Destinatários autorizados da profissional (Rafael + salão). Usados na
// notificação do agendamento e no acompanhamento de pagamento confirmado.
function getProfessionalRecipients() {
  const rawRecipients = process.env.META_PROFESSIONAL_RECIPIENTS !== undefined
    ? process.env.META_PROFESSIONAL_RECIPIENTS
    : "5521974527006,5521973844875";
  return [...new Set(
    String(rawRecipients)
      .split(",")
      .map((item) => item.replace(/\D/g, ""))
      .filter((item) => /^\d{12,15}$/.test(item))
  )];
}

// Notificação exclusiva à profissional (nunca à cliente): template
// notificacao_profissional para os números configurados, com link wa.me
// e saudação pré-preenchida para ela confirmar com a cliente.
async function sendProfessionalWhatsAppNotification(booking, fetchImpl = fetch) {
  // Padrão mantido por enquanto: META_PROFESSIONAL_RECIPIENTS ainda
  // não está configurada no Cloud Run, e remover o padrão quebraria a
  // notificação à profissional que já está no ar. Quando a variável
  // for configurada (passo manual junto à ativação do webhook #68),
  // este padrão pode sair, como já saiu o do webhook.
  const recipients = getProfessionalRecipients();

  if (!recipients.length) {
    return [{ channel: "whatsapp", status: "failed" }];
  }

  const { META_ACCESS_TOKEN, META_PHONE_NUMBER_ID } = process.env;
  if (!META_ACCESS_TOKEN || !META_PHONE_NUMBER_ID) {
    return recipients.map((to) => ({
      channel: "whatsapp",
      recipient: `***${to.slice(-4)}`,
      status: "not_configured",
    }));
  }

  const apiVersion = process.env.META_API_VERSION || "v27.0";
  const templateName =
    process.env.META_PROFESSIONAL_TEMPLATE_NAME || "notificacao_profissional";
  const language = process.env.META_TEMPLATE_LANGUAGE || "pt_BR";
  const clientName = collapseTemplateWhitespace(booking.clientName);
  // Regra das duas mensagens (#86): a 1ª, no agendamento, só informa a
  // reserva e o pagamento antecipado pendente/aguardando — nunca afirma
  // "NÃO PAGO" como fato final, pois o pagamento ainda pode cair. A 2ª
  // mensagem sai quando virar PAID (followUpPaidBooking), com o nome da
  // cliente e o Calendar atualizado como pago.
  const paymentNote = ["pix_advance", "mercadopago_pix_advance"].includes(booking.paymentIntent)
    ? `Pagamento: reserva feita; pagamento antecipado no Pix pendente/aguardando confirmação (5% de desconto se confirmar; se não confirmar, valor cheio ${booking.priceFormatted}; sem cancelamento automático)`
    : booking.paymentIntent === "card_advance"
      ? `Pagamento: reserva feita; pagamento antecipado no cartão pendente/aguardando aprovação (5% de desconto se aprovar; se não aprovar, valor cheio ${booking.priceFormatted}; sem cancelamento automático)`
      : booking.paymentIntent === "google_pay_advance"
        ? `Pagamento: reserva feita; pagamento antecipado no Google Pay pendente/aguardando confirmação (5% de desconto se confirmar; se não confirmar, valor cheio ${booking.priceFormatted}; sem cancelamento automático)`
      : booking.paymentIntent === "salon"
        ? `Pagamento: no salão, valor cheio ${booking.priceFormatted}`
        : "";
  const notes = [collapseTemplateWhitespace(booking.intakeNotes), paymentNote]
    .filter(Boolean).join(" | ") || "Sem observações";
  const greeting = encodeURIComponent(
    `Oi, ${clientName}! Aqui é a Amanda, do Atelier Cílios ✨ Posso confirmar seu agendamento? 😊`
  );
  const parameters = [
    clientName,
    collapseTemplateWhitespace(booking.procName),
    formatDateBR(booking.dateIso),
    collapseTemplateWhitespace(booking.time),
    formatWhatsAppNumber(booking.clientPhone),
    notes,
    greeting,
  ].map((text) => ({ type: "text", text: String(text) }));

  return Promise.all(recipients.map(async (to) => {
    const recipient = `***${to.slice(-4)}`;
    try {
      // Retry curto em falha transitória (#61): duplicar o aviso à
      // profissional é melhor que perder o agendamento em silêncio.
      const response = await withTransientRetry(() => fetchImpl(
        `https://graph.facebook.com/${apiVersion}/${META_PHONE_NUMBER_ID}/messages`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${META_ACCESS_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            messaging_product: "whatsapp",
            recipient_type: "individual",
            to,
            type: "template",
            template: {
              name: templateName,
              language: { code: language },
              components: [{ type: "body", parameters }],
            },
          }),
        }
      ));
      if (!response.ok) {
        const detail = await response.text();
        console.error(
          "Falha no envio de WhatsApp para profissional:",
          recipient, response.status, detail
        );
        return { channel: "whatsapp", recipient, status: "failed", httpStatus: response.status };
      }
      return { channel: "whatsapp", recipient, status: "sent" };
    } catch (error) {
      console.error("Erro no envio de WhatsApp para profissional:", recipient, error);
      return { channel: "whatsapp", recipient, status: "failed" };
    }
  }));
}

function getClientIp(req) {
  const forwarded = req.headers?.["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  return req.socket?.remoteAddress || "unknown";
}

// Bloqueios de agenda (#77) como eventos no Google Calendar da
// profissional: o /freebusy e a checagem do /book já leem o Calendar,
// então nenhum horário bloqueado é oferecido nem agendado, sem camada
// própria para sincronizar. Eventos marcados em extendedProperties
// para distinguir de agendamento de cliente.
function blockDateTimeIso(dateIso, minutes) {
  const hour = String(Math.floor(minutes / 60)).padStart(2, "0");
  const minute = String(minutes % 60).padStart(2, "0");
  return `${dateIso}T${hour}:${minute}:00-03:00`;
}

function createCalendarScheduleBlocks({ auth, fetchImpl = fetch, calendarId = CALENDAR_ID } = {}) {
  const base = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`;
  async function call(url, options = {}) {
    const client = await auth.getClient();
    const { token } = await client.getAccessToken();
    const signal = typeof AbortSignal !== "undefined"
      && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(8_000) : undefined;
    const response = await fetchImpl(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(options.headers || {}),
      },
      signal,
    });
    return response;
  }
  async function listEvents(timeMinMs, timeMaxMs, onlyBlocks) {
    const params = new URLSearchParams({
      timeMin: new Date(timeMinMs).toISOString(),
      timeMax: new Date(timeMaxMs).toISOString(),
      singleEvents: "true",
      orderBy: "startTime",
      maxResults: "250",
    });
    if (onlyBlocks) {
      params.set("privateExtendedProperty", "museScheduleBlock=1");
    }
    const response = await call(`${base}?${params}`);
    if (!response.ok) {
      throw new Error(`Calendar list respondeu HTTP ${response.status}.`);
    }
    const data = await response.json().catch(() => null);
    return Array.isArray(data?.items) ? data.items : [];
  }
  function toBlock(event) {
    const priv = event.extendedProperties?.private || {};
    if (priv.museScheduleBlock !== "1" || !priv.dateIso) return null;
    return {
      id: event.id,
      dateIso: priv.dateIso,
      startMin: Number(priv.startMin),
      endMin: Number(priv.endMin),
    };
  }
  return {
    async listFuture(nowMs) {
      const events = await listEvents(nowMs, nowMs + 91 * 86_400_000, true);
      return events
        .filter((event) => event.status !== "cancelled")
        .map(toBlock)
        .filter((block) => block && Number.isFinite(block.startMin)
          && Number.isFinite(block.endMin))
        .sort((a, b) => `${a.dateIso}${a.startMin}`.localeCompare(`${b.dateIso}${b.startMin}`));
    },
    async create(block) {
      const response = await call(base, {
        method: "POST",
        body: JSON.stringify({
          summary: "Bloqueio pelo WhatsApp — sem atendimento",
          description: "Bloqueio de horário criado pelo comando do WhatsApp (#77). "
            + "Apagar este evento libera o horário no site.",
          start: { dateTime: blockDateTimeIso(block.dateIso, block.startMin), timeZone: TIME_ZONE },
          end: { dateTime: blockDateTimeIso(block.dateIso, block.endMin), timeZone: TIME_ZONE },
          transparency: "opaque",
          extendedProperties: {
            private: {
              museScheduleBlock: "1",
              dateIso: block.dateIso,
              startMin: String(block.startMin),
              endMin: String(block.endMin),
            },
          },
        }),
      });
      if (!response.ok) {
        throw new Error(`Calendar create respondeu HTTP ${response.status}.`);
      }
      const event = await response.json().catch(() => null);
      return { id: event?.id || null };
    },
    async remove(id) {
      if (!id) return;
      const response = await call(`${base}/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      if (!response.ok && response.status !== 404 && response.status !== 410) {
        throw new Error(`Calendar delete respondeu HTTP ${response.status}.`);
      }
    },
    // Agendamentos de cliente no período (nunca cancelados daqui).
    async countConflicts(block) {
      const startMs = Date.parse(blockDateTimeIso(block.dateIso, block.startMin));
      const endMs = Date.parse(blockDateTimeIso(block.dateIso, block.endMin));
      const events = await listEvents(startMs, endMs, false);
      return events.filter((event) => {
        if (event.status === "cancelled") return false;
        if (event.extendedProperties?.private?.museScheduleBlock === "1") return false;
        const start = Date.parse(event.start?.dateTime || "");
        const end = Date.parse(event.end?.dateTime || "");
        return Number.isFinite(start) && Number.isFinite(end)
          && start < endMs && end > startMs;
      }).length;
    },
  };
}

function createAppServer(options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const alerter = options.alerter || createAlerter({
    env: options.alertEnv || process.env,
    fetchImpl,
    nowFn: options.nowFn,
  });
  const nowFn = options.nowFn || (() => Date.now());
  const auth = options.auth || new (require("google-auth-library").GoogleAuth)({
    scopes: [
      "https://www.googleapis.com/auth/calendar.readonly",
      "https://www.googleapis.com/auth/calendar.events",
    ],
  });

  const freebusyLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: Number(options.freebusyMaxPerMin || process.env.RATE_LIMIT_FREEBUSY_MAX || 40),
  });
  const bookLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: Number(options.bookMaxPerMin || process.env.RATE_LIMIT_BOOK_MAX || 10),
  });
  const pagbankStatusLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: Number(options.pagbankStatusMaxPerMin || 10),
  });
  const pagbankStatusFn = options.pagbankStatusFn
    || (() => getPagBankSandboxStatus({ fetchImpl, env: options.pagbankEnv || process.env }));
  let pagbankStatusCache = null;
  const pagbankWebhookLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: Number(options.pagbankWebhookMaxPerMin || 60),
  });
  // Dedupe em memória de notificações já processadas (Etapa A, sem banco):
  // reentregas do mesmo pedido com os mesmos status são reconhecidas e
  // respondidas sem reprocessar. Reinício do serviço limpa o registro, o
  // que é seguro porque o estado é sempre reconfirmado na API.
  const pagbankWebhookSeen = new Map();
  const PAGBANK_WEBHOOK_DEDUPE_TTL_MS = 24 * 60 * 60_000;
  const pagbankWebhookOrderFn = options.pagbankWebhookOrderFn
    || ((orderId) => createPagBankClient({
      fetchImpl,
      env: options.pagbankEnv || process.env,
    }).getOrder(orderId));

  // Pix transparente (#57): flag desligada por padrão. Com a flag ligada,
  // exige store durável configurada (Firestore) ou injetada nos testes;
  // memória do Cloud Run nunca vira ledger financeiro por acidente.
  const pixEnv = options.pagbankEnv || process.env;
  // Fail-closed (#51 Etapa B): flag ligada sem config PagBank válida do
  // ambiente (ex.: production sem PAGBANK_PRODUCTION_ENABLED/token
  // separado) não habilita cobrança. Funções injetadas em teste contam
  // como config válida.
  const pagbankEnvironment = getPagBankConfig(pixEnv).environment;
  const pagbankConfigured = getPagBankConfig(pixEnv).configured
    || Boolean(options.pagbankPixCreateFn || options.pagbankCardCreateFn
      || options.pagbankGooglePayCreateFn);
  const pixEnabled = pagbankConfigured
    && String(pixEnv.PAGBANK_PIX_TRANSPARENT_ENABLED || "").trim().toLowerCase() === "true";
  // Reconciliação interna (POST /internal/reconcile-payments): segredo
  // próprio, fail-closed sem ele. Com o segredo configurado as stores
  // são criadas mesmo com as flags de pagamento desligadas, para um
  // pedido pendente nunca ficar órfão se a flag for desligada depois.
  const reconcileEnv = options.reconcileEnv || pixEnv;
  function paymentReconcileSecret() {
    if (typeof options.paymentReconcileSecret === "string") {
      return options.paymentReconcileSecret;
    }
    return String(reconcileEnv.PAYMENT_RECONCILE_SECRET || "");
  }
  const reconcileConfigured = Boolean(paymentReconcileSecret());
  // Google Pay (#49, slice sandbox): FAIL-CLOSED fora de sandbox.
  // Produção PagBank está bloqueada (403 ACCESS_DENIED, #51) e o
  // Google Pay ainda exige aprovação própria do Google; portanto,
  // mesmo com PAGBANK_GOOGLE_PAY_ENABLED=true, em production (ou
  // qualquer ambiente != sandbox) o endpoint responde desabilitado e
  // nenhuma cobrança real pode ser criada por este caminho. A
  // condição efetiva (não a env crua) também decide inicializar as
  // stores Pix/cartão para a checagem de pagamento duplicado: flag
  // ligada em production não inicializa store à toa. Reconciliação
  // continua inicializando as stores por conta própria, para pedido
  // Pix/cartão pendente nunca ficar órfão.
  const googlePayEnabled = pagbankConfigured
    && pagbankEnvironment === "sandbox"
    && String(pixEnv.PAGBANK_GOOGLE_PAY_ENABLED || "").trim().toLowerCase() === "true";
  // Pix Mercado Pago (#90): FAIL-CLOSED. Só habilita com flag própria
  // + ambiente explícito (test/production) + token do ambiente;
  // produção exige ainda MERCADOPAGO_PRODUCTION_ENABLED=true e token
  // separado (ver getMercadoPagoConfig). Funções injetadas em teste
  // contam como config válida, como nos demais métodos. A condição
  // efetiva (não a env crua) decide inicializar as stores Pix/cartão
  // para a checagem de pagamento duplicado, como no Google Pay:
  // flag ligada sem config válida não inicializa store à toa.
  const mpEnv = options.mercadopagoEnv || process.env;
  const mercadoPagoConfig = getMercadoPagoConfig(mpEnv);
  const mercadoPagoPixEnabled = (mercadoPagoConfig.configured
    || Boolean(options.mercadopagoPixCreateFn))
    && String(mpEnv.MERCADOPAGO_PIX_ENABLED || "").trim().toLowerCase() === "true";
  let pixStore = options.pixStore || null;
  let pixStoreConfigError = null;
  if (!pixStore && (pixEnabled || reconcileConfigured || String(pixEnv.PAGBANK_CARD_TRANSPARENT_ENABLED || "").trim().toLowerCase() === "true"
    || googlePayEnabled
    || mercadoPagoPixEnabled)) {
    try {
      pixStore = createConfiguredPixStore(pixEnv, { fetchImpl });
    } catch (err) {
      pixStoreConfigError = err;
    }
  }
  const pixCreateLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: Number(options.pixCreateMaxPerMin || 10),
  });
  const pixStatusLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: Number(options.pixStatusMaxPerMin || 60),
  });
  const pixCreateFn = options.pagbankPixCreateFn
    || ((payload) => createPagBankClient({ fetchImpl, env: pixEnv }).createPixOrder(payload));
  const pixGetFn = options.pagbankPixGetFn
    || ((orderId) => createPagBankClient({ fetchImpl, env: pixEnv }).getOrder(orderId));
  const pixInFlight = new Map();
  // Cartão transparente (#58): flag própria, desligada por padrão,
  // store durável própria. Chave pública é buscada no PagBank com o
  // token do servidor e cacheada; ela é pública por desenho.
  const cardEnabled = pagbankConfigured
    && String(pixEnv.PAGBANK_CARD_TRANSPARENT_ENABLED || "").trim().toLowerCase() === "true";
  let cardStore = options.cardStore || null;
  let cardStoreConfigError = null;
  if (!cardStore && (cardEnabled || reconcileConfigured || googlePayEnabled
    || mercadoPagoPixEnabled)) {
    try {
      cardStore = createConfiguredCardStore(pixEnv, { fetchImpl });
    } catch (err) {
      cardStoreConfigError = err;
    }
  }
  const cardCreateLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: Number(options.cardCreateMaxPerMin || 10),
  });
  const cardStatusLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: Number(options.cardStatusMaxPerMin || 60),
  });
  const cardPublicKeyFn = options.pagbankCardPublicKeyFn
    || (() => createPagBankClient({ fetchImpl, env: pixEnv }).getCardPublicKey());
  let cardPublicKeyCache = null;
  const cardCreateFn = options.pagbankCardCreateFn
    || ((payload) => createPagBankClient({ fetchImpl, env: pixEnv }).createCardOrder(payload));
  const cardGetFn = options.pagbankCardGetFn
    || ((orderId) => createPagBankClient({ fetchImpl, env: pixEnv }).getOrder(orderId));
  const cardInFlight = new Map();
  // googlePayEnabled (sandbox + flag) definido acima, antes das
  // stores Pix/cartão.
  let googlePayStore = options.googlePayStore || null;
  let googlePayStoreConfigError = null;
  if (!googlePayStore && pagbankEnvironment === "sandbox"
    && (googlePayEnabled || reconcileConfigured)) {
    try {
      googlePayStore = createConfiguredGooglePayStore(pixEnv, { fetchImpl });
    } catch (err) {
      googlePayStoreConfigError = err;
    }
  }
  const googlePayCreateLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: Number(options.googlePayCreateMaxPerMin || 10),
  });
  const googlePayStatusLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: Number(options.googlePayStatusMaxPerMin || 60),
  });
  const googlePayCreateFn = options.pagbankGooglePayCreateFn
    || ((payload) => createPagBankClient({ fetchImpl, env: pixEnv }).createGooglePayOrder(payload));
  const googlePayGetFn = options.pagbankGooglePayGetFn
    || ((orderId) => createPagBankClient({ fetchImpl, env: pixEnv }).getOrder(orderId));
  const googlePayInFlight = new Map();
  // mercadoPagoPixEnabled definido acima, antes das stores Pix/cartão.
  let mercadoPagoPixStore = options.mercadopagoPixStore || null;
  let mercadoPagoPixStoreConfigError = null;
  if (!mercadoPagoPixStore && (mercadoPagoPixEnabled || reconcileConfigured)) {
    try {
      mercadoPagoPixStore = createConfiguredMercadoPagoPixStore(mpEnv, { fetchImpl });
    } catch (err) {
      mercadoPagoPixStoreConfigError = err;
    }
  }
  const mercadoPagoPixCreateLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: Number(options.mercadopagoPixCreateMaxPerMin || 10),
  });
  const mercadoPagoPixStatusLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: Number(options.mercadopagoPixStatusMaxPerMin || 60),
  });
  const mercadoPagoWebhookLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: Number(options.mercadopagoWebhookMaxPerMin || 60),
  });
  const mercadoPagoPixCreateFn = options.mercadopagoPixCreateFn
    || ((payload) => createMercadoPagoClient({ fetchImpl, env: mpEnv }).createPixOrder(payload));
  const mercadoPagoPixGetFn = options.mercadopagoPixGetFn
    || ((orderId) => createMercadoPagoClient({ fetchImpl, env: mpEnv }).getOrder(orderId));
  const mercadoPagoPixInFlight = new Map();
  const reconcileLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: Number(options.reconcileMaxPerMin || 30),
  });
  // Catálogo dinâmico (#67): Firestore quando configurado, com cache
  // curto, seed automático e fallback estático. Nunca quebra o fluxo.
  const catalogService = options.catalogService
    || createConfiguredCatalogService(options.catalogEnv || process.env, { fetchImpl, nowFn });
  const catalogLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: Number(options.catalogMaxPerMin || 60),
  });
  // Webhook de entrada do WhatsApp (#68): recebe mensagens da
  // profissional para os comandos da #69. Fail-closed sem
  // META_WEBHOOK_VERIFY_TOKEN/META_APP_SECRET (configuração manual no
  // app da Meta, ver README); só números autorizados recebem resposta.
  const whatsappWebhookEnv = options.whatsappWebhookEnv || process.env;
  // Comandos em linguagem natural (#69/#70): parser determinístico com
  // confirmação obrigatória, estado/auditoria/dedupe persistentes no
  // Firestore. Sem Firestore, o serviço responde que ainda não está
  // ativo e nada é alterado. Handler injetado (testes) tem prioridade.
  const whatsappCommandService = options.whatsappCommandService
    || createWhatsAppCommandService({
      catalogService,
      store: options.whatsappCommandStore !== undefined
        ? options.whatsappCommandStore
        : createConfiguredCommandStore(
          options.whatsappCommandEnv || process.env, { fetchImpl }
        ),
      env: options.whatsappCommandEnv || process.env,
      fetchImpl,
      onChangeApplied: options.whatsappChangeNotifyFn,
      scheduleBlocks: options.scheduleBlocks !== undefined
        ? options.scheduleBlocks
        : createCalendarScheduleBlocks({ auth, fetchImpl }),
      nowFn,
    });
  const whatsappWebhookProcessor = options.whatsappWebhookProcessor
    || createWhatsAppWebhookProcessor({
      env: whatsappWebhookEnv,
      fetchImpl,
      nowFn,
      onCommand: options.whatsappCommandHandler
        || ((message) => whatsappCommandService.handleMessage(message)),
    });
  // Limite só para mensagens já autenticadas (assinatura válida):
  // statuses da Meta e requisições sem assinatura não consomem cota.
  const whatsappWebhookLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: Number(options.whatsappWebhookMaxPerMin || 60),
  });
  const whatsappWebhookVerifyLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: Number(options.whatsappWebhookVerifyMaxPerMin || 30),
  });

  // Confirma no Calendar que a reserva existe, não foi cancelada e é do
  // procedimento informado; devolve quando ela foi criada (início da
  // janela de 30 minutos). Sem isso, qualquer um poderia gerar cobrança
  // com desconto sem agendamento real.
  async function verifyPixBooking(bookingEventId) {
    if (typeof options.pixBookingVerifyFn === "function") {
      return options.pixBookingVerifyFn(bookingEventId);
    }
    const client = await auth.getClient();
    const { token } = await client.getAccessToken();
    const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(8_000)
      : undefined;
    const response = await fetchImpl(
      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(CALENDAR_ID)}`
        + `/events/${encodeURIComponent(bookingEventId)}`,
      { headers: { Authorization: `Bearer ${token}` }, signal }
    );
    if (response.status === 404 || response.status === 410) return null;
    if (!response.ok) {
      const err = new Error("Não foi possível confirmar o agendamento.");
      err.status = 502;
      throw err;
    }
    const event = await response.json().catch(() => null);
    if (!event || event.status === "cancelled") return null;
    const description = String(event.description || "");
    const match = /\(([a-z0-9-]+)\)\s*\nCliente:/.exec(description);
    const priceMatch = /Valor:\s*R\$\s*([\d.]+(?:,\d{2})?)/.exec(description);
    const snapshotPrice = priceMatch
      ? Number(priceMatch[1].replace(/\./g, "").replace(",", "."))
      : NaN;
    const createdAtMs = Date.parse(event.created || "");
    return {
      procId: match ? match[1] : null,
      price: Number.isFinite(snapshotPrice) && snapshotPrice > 0 ? snapshotPrice : null,
      createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : null,
    };
  }

  // Atualiza o registro durável a partir de um estado reconfirmado na API
  // (polling ou webhook). Cobrança vencida sem pagamento vira EXPIRED e
  // nunca PAID; o agendamento não é tocado em nenhum caminho daqui.
  // Guarda monotônica de status: webhook/polling fora de ordem nunca
  // regride um registro (PAID não volta a WAITING/IN_ANALYSIS/
  // DECLINED; terminal não volta a pendente). PAID tardio após
  // EXPIRED/DECLINED continua aceito: é progressão, não regressão.
  function isPaymentStatusRegression(currentStatus, nextStatus) {
    const rank = (status) => {
      if (status === "PAID") return 3;
      if (["DECLINED", "CANCELED", "EXPIRED"].includes(status)) return 2;
      return 1; // WAITING/IN_ANALYSIS/desconhecido
    };
    return rank(nextStatus) < rank(currentStatus);
  }

  async function syncPixRecordStatus(record, sanitized) {
    if (!record || !sanitized) return record;
    let status = sanitized.status || record.status;
    const expiresAtMs = Date.parse(record.expiresAt || sanitized.expiresAt || "");
    if (status !== "PAID" && Number.isFinite(expiresAtMs) && nowFn() > expiresAtMs) {
      status = "EXPIRED";
    }
    if (status === record.status) return record;
    if (isPaymentStatusRegression(record.status, status)) return record;
    const paymentState = pixPaymentState(status);
    const updated = await pixStore.update(record.referenceId, {
      status,
      paymentState,
      updatedAt: new Date(nowFn()).toISOString(),
    });
    return updated || { ...record, status, paymentState };
  }

  // Mesmo sync do Pix PagBank, na store do Mercado Pago (#90):
  // expiração local pela janela, guarda monotônica, nunca cancela.
  async function syncMercadoPagoPixRecordStatus(record, sanitized) {
    if (!record || !sanitized) return record;
    let status = sanitized.status || record.status;
    const expiresAtMs = Date.parse(record.expiresAt || sanitized.expiresAt || "");
    if (status !== "PAID" && Number.isFinite(expiresAtMs) && nowFn() > expiresAtMs) {
      status = "EXPIRED";
    }
    if (status === record.status) return record;
    if (isPaymentStatusRegression(record.status, status)) return record;
    const paymentState = pixPaymentState(status);
    const updated = await mercadoPagoPixStore.update(record.referenceId, {
      status,
      paymentState,
      updatedAt: new Date(nowFn()).toISOString(),
    });
    return updated || { ...record, status, paymentState };
  }

  async function syncCardRecordStatus(record, sanitized) {
    if (!record || !sanitized || !sanitized.status || sanitized.status === record.status) {
      return record;
    }
    if (isPaymentStatusRegression(record.status, sanitized.status)) return record;
    const paymentState = cardPaymentState(sanitized.status);
    const updated = await cardStore.update(record.referenceId, {
      status: sanitized.status,
      paymentState,
      brand: sanitized.brand || record.brand || "",
      lastDigits: sanitized.lastDigits || record.lastDigits || "",
      updatedAt: new Date(nowFn()).toISOString(),
    });
    return updated || { ...record, status: sanitized.status, paymentState };
  }


  async function syncGooglePayRecordStatus(record, sanitized) {
    if (!record || !sanitized || !sanitized.status || sanitized.status === record.status) {
      return record;
    }
    if (isPaymentStatusRegression(record.status, sanitized.status)) return record;
    const paymentState = googlePayPaymentState(sanitized.status);
    const updated = await googlePayStore.update(record.referenceId, {
      status: sanitized.status,
      paymentState,
      brand: sanitized.brand || record.brand || "",
      lastDigits: sanitized.lastDigits || record.lastDigits || "",
      updatedAt: new Date(nowFn()).toISOString(),
    });
    return updated || { ...record, status: sanitized.status, paymentState };
  }

  // Mesmo booking já pago por outro método nunca gera nova cobrança:
  // confere Pix, cartão (tentativas) e Google Pay (tentativas) nas
  // stores disponíveis. Store ausente = método nunca habilitado aqui.
  async function findPaidOtherMethod(bookingEventId, excludeMethod) {
    if (excludeMethod !== "pix" && pixStore) {
      const record = await pixStore.getByReference(pixReferenceId(bookingEventId));
      if (record && record.status === "PAID") return "Pix";
    }
    if (excludeMethod !== "mercadopago_pix" && mercadoPagoPixStore) {
      const record = await mercadoPagoPixStore.getByReference(
        mercadoPagoPixReferenceId(bookingEventId)
      );
      if (record && record.status === "PAID") return "Pix";
    }
    if (excludeMethod !== "card" && cardStore) {
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        const record = await cardStore.getByReference(cardReferenceId(bookingEventId, attempt));
        if (record && record.status === "PAID") return "cartão";
      }
    }
    if (excludeMethod !== "google_pay" && googlePayStore) {
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        const record = await googlePayStore.getByReference(
          googlePayReferenceId(bookingEventId, attempt)
        );
        if (record && record.status === "PAID") return "Google Pay";
      }
    }
    return null;
  }

  // Acompanhamento de pagamento confirmado (#86): a 1ª notificação sai
  // na confirmação da reserva, antes do pagamento, dizendo apenas que o
  // pagamento antecipado está pendente/aguardando.
  // Quando Pix/cartão vira PAID (criação, polling ou webhook
  // reconfirmado), o evento do Calendar é atualizado para PAGO e a
  // profissional recebe uma segunda mensagem dizendo que foi pago com
  // desconto. Dedupe durável no registro do pedido
  // (paidFollowUpClaimedAt/paidFollowUpSentAt): webhook + polling
  // repetidos geram uma única mensagem por reserva. Falha aqui gera
  // alerta (#61) e nunca quebra o pagamento nem a resposta à cliente.
  const paidFollowUpInFlight = new Map();
  const PAID_FOLLOW_UP_CLAIM_TTL_MS = 2 * 60_000;

  async function updateCalendarEventPaid(record, method) {
    const client = await auth.getClient();
    const { token } = await client.getAccessToken();
    const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(8_000) : undefined;
    const eventUrl = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(CALENDAR_ID)}`
      + `/events/${encodeURIComponent(record.bookingEventId)}`;
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const getRes = await fetchImpl(eventUrl, { headers, signal });
    if (!getRes.ok) throw new Error(`Calendar get respondeu HTTP ${getRes.status}.`);
    const event = await getRes.json().catch(() => null);
    if (!event) throw new Error("Calendar get retornou evento inválido.");
    const description = String(event.description || "");
    const clientMatch = /Cliente:\s*(.+)/.exec(description);
    const procMatch = /Procedimento:\s*(.+?)\s*\(/.exec(description);
    // Fallback do nome da cliente (#86: a 2ª mensagem identifica pelo
    // nome): o summary do evento é "<procedimento> - <cliente>".
    const summaryMatch = /^(.+?)\s+-\s+(.+)$/.exec(String(event.summary || "").trim());
    const startMs = Date.parse(event.start?.dateTime || "");
    let dateIso = null;
    let time = null;
    if (Number.isFinite(startMs)) {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", hourCycle: "h23",
      }).formatToParts(new Date(startMs));
      const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
      dateIso = `${values.year}-${values.month}-${values.day}`;
      time = `${values.hour}:${values.minute}`;
    }
    const info = {
      clientName: clientMatch ? clientMatch[1].trim()
        : (summaryMatch ? summaryMatch[2].trim() : null),
      procName: procMatch ? procMatch[1].trim()
        : (summaryMatch ? summaryMatch[1].trim() : null),
      dateIso,
      time,
    };
    const methodLabel = method === "card" ? "cartão"
      : method === "google_pay" ? "Google Pay" : "Pix";
    const amountFormatted = formatBRL((record.amountCents || 0) / 100);
    const originalFormatted = Number.isFinite(record.originalAmountCents)
      ? formatBRL(record.originalAmountCents / 100) : null;
    const paidLine = `Pagamento: PAGO antecipado no ${methodLabel} com ${PIX_DISCOUNT_PERCENT}% de desconto`
      + ` — ${amountFormatted}${originalFormatted ? ` (valor cheio ${originalFormatted})` : ""};`
      + " não cobrar de novo no salão";
    const alreadyPaid = description.includes("Pagamento: PAGO antecipado")
      && event.extendedProperties?.private?.paymentState === "paid_discount";
    if (!alreadyPaid) {
      const newDescription = /^Pagamento:.*$/m.test(description)
        ? description.replace(/^Pagamento:.*$/m, paidLine)
        : `${description}\n${paidLine}`.trim();
      const patchRes = await fetchImpl(eventUrl, {
        method: "PATCH",
        headers,
        signal,
        body: JSON.stringify({
          description: newDescription,
          extendedProperties: {
            private: {
              ...(event.extendedProperties?.private || {}),
              paymentState: "paid_discount",
              paymentMethod: method,
              paidAmountCents: String(record.amountCents || ""),
            },
          },
        }),
      });
      if (!patchRes.ok) throw new Error(`Calendar patch respondeu HTTP ${patchRes.status}.`);
    }
    return info;
  }

  async function sendPaidWhatsAppNotification(record, method, info) {
    const recipients = getProfessionalRecipients();
    const { META_ACCESS_TOKEN, META_PHONE_NUMBER_ID } = process.env;
    if (!recipients.length || !META_ACCESS_TOKEN || !META_PHONE_NUMBER_ID) {
      return recipients.map((to) => ({
        channel: "whatsapp", recipient: `***${to.slice(-4)}`, status: "not_configured",
      }));
    }
    const apiVersion = process.env.META_API_VERSION || "v27.0";
    const methodLabel = method === "card" ? "cartão"
      : method === "google_pay" ? "Google Pay" : "Pix";
    const procName = info.procName
      || PROCEDURES_CATALOG[record.procId]?.name
      || record.procId || "procedimento";
    const lines = [
      "✅ Pagamento confirmado — Atelier Cílios",
      `${info.clientName ? `${collapseTemplateWhitespace(info.clientName)} pagou` : "Cliente pagou"}`
        + ` antecipado no ${methodLabel} com ${PIX_DISCOUNT_PERCENT}% de desconto.`,
      `Procedimento: ${collapseTemplateWhitespace(procName)}`,
      `Valor pago: ${formatBRL((record.amountCents || 0) / 100)}`,
    ];
    if (info.dateIso && info.time) {
      lines.push(`Agendamento: ${formatDateBR(info.dateIso)} às ${info.time}`);
    }
    lines.push("Não cobrar de novo no salão.");
    const text = lines.join("\n");
    return Promise.all(recipients.map(async (to) => {
      const recipient = `***${to.slice(-4)}`;
      try {
        const response = await withTransientRetry(() => fetchImpl(
          `https://graph.facebook.com/${apiVersion}/${META_PHONE_NUMBER_ID}/messages`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${META_ACCESS_TOKEN}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              messaging_product: "whatsapp",
              recipient_type: "individual",
              to,
              type: "text",
              text: { body: text },
            }),
          }
        ));
        if (!response.ok) {
          console.error(
            "Falha no aviso de pagamento confirmado:", recipient, response.status
          );
          return { channel: "whatsapp", recipient, status: "failed", httpStatus: response.status };
        }
        return { channel: "whatsapp", recipient, status: "sent" };
      } catch (error) {
        console.error("Erro no aviso de pagamento confirmado:", recipient, error);
        return { channel: "whatsapp", recipient, status: "failed" };
      }
    }));
  }

  async function followUpPaidBooking(record, method, store) {
    if (!record || record.status !== "PAID" || !record.bookingEventId || !store) return;
    if (typeof options.paidFollowUpFn === "function") {
      // Mesmo dedupe durável do caminho real: sem isso, a reconciliação
      // repetiria o follow-up de um PAID já avisado a cada varredura.
      try {
        const fresh = (await store.getByReference(record.referenceId)) || record;
        if (fresh.paidFollowUpSentAt) return;
        await options.paidFollowUpFn(record, method);
        await store.update(record.referenceId, {
          paidFollowUpSentAt: new Date(nowFn()).toISOString(),
          updatedAt: new Date(nowFn()).toISOString(),
        }).catch(() => {});
      } catch (err) {
        console.error("Erro no acompanhamento de pagamento:", err && err.message ? err.message : err);
        void alerter.report("paid_notification_failed", { component: method });
      }
      return;
    }
    const lockKey = record.bookingEventId;
    if (paidFollowUpInFlight.has(lockKey)) return paidFollowUpInFlight.get(lockKey);
    const promise = (async () => {
      try {
        const fresh = (await store.getByReference(record.referenceId)) || record;
        if (fresh.paidFollowUpSentAt) return;
        const claimedAtMs = Date.parse(fresh.paidFollowUpClaimedAt || "");
        if (Number.isFinite(claimedAtMs) && nowFn() - claimedAtMs < PAID_FOLLOW_UP_CLAIM_TTL_MS) {
          return; // outra instância/processo já está cuidando
        }
        await store.update(record.referenceId, {
          paidFollowUpClaimedAt: new Date(nowFn()).toISOString(),
          paymentState: "paid_discount",
          updatedAt: new Date(nowFn()).toISOString(),
        });
        let info = { clientName: null, procName: null, dateIso: null, time: null };
        let calendarOk = false;
        try {
          info = await updateCalendarEventPaid(fresh, method);
          calendarOk = true;
        } catch (err) {
          console.error(
            "Erro ao atualizar evento como pago:", err && err.message ? err.message : err
          );
          void alerter.report("calendar_paid_update_failed", { component: method });
        }
        const results = await sendPaidWhatsAppNotification(fresh, method, info);
        const failed = results.find(
          (item) => item.status === "failed" || item.status === "not_configured"
        );
        if (failed || !results.length) {
          void alerter.report("paid_notification_failed", {
            component: method,
            status: failed ? failed.httpStatus : undefined,
          });
          // Libera o claim para a próxima observação (polling/webhook)
          // tentar de novo; o alerta já avisou o Rafael.
          await store.update(record.referenceId, {
            paidFollowUpClaimedAt: "",
            updatedAt: new Date(nowFn()).toISOString(),
          }).catch(() => {});
          return;
        }
        await store.update(record.referenceId, {
          paidFollowUpSentAt: new Date(nowFn()).toISOString(),
          ...(calendarOk
            ? { paidCalendarUpdatedAt: new Date(nowFn()).toISOString() } : {}),
          updatedAt: new Date(nowFn()).toISOString(),
        });
      } catch (err) {
        console.error(
          "Erro no acompanhamento de pagamento confirmado:",
          err && err.message ? err.message : err
        );
        void alerter.report("paid_notification_failed", { component: method });
      } finally {
        paidFollowUpInFlight.delete(lockKey);
      }
    })();
    paidFollowUpInFlight.set(lockKey, promise);
    return promise;
  }

  // Reconciliação independente da página e do webhook: um Pix
  // transparente pode ficar WAITING até expirar sem webhook (nunca
  // houve pagamento) e um pagamento confirmado com a página fechada
  // e webhook perdido ficaria sem follow-up. A varredura reconfirma
  // cada pendente recente na API e reaproveita o mesmo caminho do
  // polling/webhook (sanitize + sync + followUpPaidBooking, que já
  // deduplica o aviso). Erro num item não para os demais e gera
  // alerta (#61); a resposta carrega só contagens sanitizadas.
  const reconcileLimitPerStatus = Number.isInteger(options.reconcileLimitPerStatus)
    && options.reconcileLimitPerStatus > 0
    ? options.reconcileLimitPerStatus
    : 100;
  const reconcileWindowMs = Number(options.reconcileWindowMs) > 0
    ? Number(options.reconcileWindowMs)
    : PAYMENT_RECONCILE_WINDOW_MS;
  let reconcileInFlight = null;

  // Órfão pendente há mais que a janela: depois da última reconfirmação
  // na API ele sai do status pendente (EXPIRED local), senão registros
  // velhos saturam o limite do listByStatus para sempre e pedidos novos
  // nunca são varridos. EXPIRED local não cancela cobrança nem reserva:
  // se um webhook/polling tardio trouxer PAID, sync + follow-up rodam
  // normalmente a partir desse estado.
  const RECONCILE_ORPHAN_MAX_ERRORS = 3;
  // PAID já avisados acumulam para sempre; a busca de retry varre uma
  // janela maior e prioriza os mais recentes, para um follow-up que
  // falhou não ficar escondido atrás de PAIDs antigos já enviados.
  const RECONCILE_PAID_FETCH_LIMIT = 500;

  async function expireOrphanRecord(record, method, store) {
    const paymentState = ["pix", "mercadopago_pix"].includes(method)
      ? pixPaymentState("EXPIRED") : cardPaymentState("EXPIRED");
    const updated = await store.update(record.referenceId, {
      status: "EXPIRED",
      paymentState,
      reconcileOrphanedAt: new Date(nowFn()).toISOString(),
      updatedAt: new Date(nowFn()).toISOString(),
    });
    return updated || { ...record, status: "EXPIRED", paymentState };
  }

  async function reconcileMethod({ method, store, statuses, getFn, sanitize, sync, orderIdPattern = ORDER_ID_PATTERN }) {
    const counts = {
      checked: 0, updated: 0, paid: 0, expired: 0, errors: 0, skipped: 0,
      followUpRetried: 0,
    };
    if (!store || typeof store.listByStatus !== "function") return counts;
    const seen = new Set();
    const now = nowFn();
    for (const status of statuses) {
      let records;
      try {
        records = await store.listByStatus(status, reconcileLimitPerStatus);
      } catch (err) {
        counts.errors += 1;
        console.error(
          `Erro ao listar pendentes para reconciliação (${method}):`,
          err && err.message ? err.message : err
        );
        void alerter.report("payment_reconcile_failed", { component: method, status: err.status });
        continue;
      }
      // Recentes primeiro: mesmo com órfãos velhos na mesma página do
      // listByStatus, quem ainda está na janela é reconfirmado antes.
      const ordered = (Array.isArray(records) ? records : []).slice().sort((a, b) => {
        const aMs = Date.parse(a?.createdAt || "");
        const bMs = Date.parse(b?.createdAt || "");
        const aRecent = Number.isFinite(aMs) && now - aMs <= reconcileWindowMs ? 0 : 1;
        const bRecent = Number.isFinite(bMs) && now - bMs <= reconcileWindowMs ? 0 : 1;
        if (aRecent !== bRecent) return aRecent - bRecent;
        return (Number.isFinite(bMs) ? bMs : 0) - (Number.isFinite(aMs) ? aMs : 0);
      });
      for (const record of ordered) {
        if (record && record.referenceId && seen.has(record.referenceId)) continue;
        if (record && record.referenceId) seen.add(record.referenceId);
        const createdAtMs = Date.parse(record?.createdAt || "");
        const isOrphanAge = Number.isFinite(createdAtMs)
          && now - createdAtMs > reconcileWindowMs;
        if (!record?.referenceId || !orderIdPattern.test(record.orderId || "")
          || !Number.isFinite(createdAtMs)
          || createdAtMs - now > 60 * 60_000) {
          // Registro que nunca poderá ser reconfirmado (sem referência/
          // pedido/data válidos) também satura a varredura: com
          // referência, marca EXPIRED local; sem, só pula. Data futura
          // além da tolerância é relógio, não órfão: só pula.
          const futureDated = Number.isFinite(createdAtMs)
            && createdAtMs - now > 60 * 60_000;
          if (record?.referenceId && !futureDated) {
            try {
              await expireOrphanRecord(record, method, store);
              counts.updated += 1;
              counts.expired += 1;
              continue;
            } catch (err) {
              counts.errors += 1;
              console.error(
                `Erro ao expirar órfão de reconciliação (${method}):`,
                err && err.message ? err.message : err
              );
              void alerter.report("payment_reconcile_failed", {
                component: method, status: err && err.status,
              });
              continue;
            }
          }
          counts.skipped += 1;
          continue;
        }
        counts.checked += 1;
        try {
          const sanitized = sanitize(await getFn(record.orderId));
          if (!sanitized || sanitized.orderId !== record.orderId
            || (sanitized.referenceId && sanitized.referenceId !== record.referenceId)) {
            throw new Error("Resposta de reconciliação divergente do pedido registrado.");
          }
          let synced = await sync(record, sanitized);
          if (isOrphanAge && synced
            && ["WAITING", "IN_ANALYSIS"].includes(synced.status)) {
            // Última reconfirmação feita e segue pendente após a janela:
            // expira local para liberar a varredura (ver comentário do
            // órfão acima; PAID tardio continua recuperável).
            synced = await expireOrphanRecord(synced, method, store);
          }
          if (synced && synced.status !== record.status) {
            counts.updated += 1;
            if (synced.status === "PAID") counts.paid += 1;
            if (synced.status === "EXPIRED") counts.expired += 1;
          }
          await followUpPaidBooking(synced, method, store);
        } catch (err) {
          counts.errors += 1;
          console.error(
            `Erro ao reconciliar pagamento pendente (${method}):`,
            err && err.message ? err.message : err
          );
          void alerter.report("payment_reconcile_failed", {
            component: method,
            status: err && err.status,
          });
          if (isOrphanAge) {
            // Órfão cuja reconfirmação sempre falha (ex.: pedido some da
            // API) também precisa sair da frente: conta as falhas e,
            // no teto, expira local. Dentro da janela, erro nunca expira.
            const errorCount = (Number(record.reconcileErrorCount) || 0) + 1;
            try {
              if (errorCount >= RECONCILE_ORPHAN_MAX_ERRORS) {
                await expireOrphanRecord(record, method, store);
                counts.updated += 1;
                counts.expired += 1;
              } else {
                await store.update(record.referenceId, {
                  reconcileErrorCount: errorCount,
                  updatedAt: new Date(nowFn()).toISOString(),
                });
              }
            } catch { /* próxima varredura tenta de novo */ }
          }
        }
      }
    }
    // Retry do follow-up de PAID (#86): se a 2ª mensagem WhatsApp (e o
    // Calendar pago) falharam na confirmação, o registro fica PAID sem
    // paidFollowUpSentAt e nenhuma varredura de pendentes o alcança.
    // Aqui ele é tentado de novo, respeitando o dedupe durável
    // (paidFollowUpSentAt/claim dentro de followUpPaidBooking): já
    // enviado nunca repete. Janela pela última atualização (quando
    // virou PAID) ou criação, para não insistir para sempre.
    try {
      const paidRecords = await store.listByStatus(
        "PAID", Math.max(reconcileLimitPerStatus, RECONCILE_PAID_FETCH_LIMIT)
      );
      const retryable = (Array.isArray(paidRecords) ? paidRecords : [])
        .filter((record) => {
          if (!record?.referenceId || !record.bookingEventId) return false;
          // Quem virou PAID nesta mesma varredura já teve o follow-up
          // tentado agora; retry é para a próxima, sem risco de duplicar
          // numa falha ambígua de envio.
          if (seen.has(record.referenceId)) return false;
          if (record.paidFollowUpSentAt) return false;
          const referenceMs = Date.parse(record.updatedAt || record.createdAt || "");
          return Number.isFinite(referenceMs)
            && now - referenceMs <= reconcileWindowMs
            && referenceMs - now <= 60 * 60_000;
        })
        .sort((a, b) => Date.parse(b.updatedAt || b.createdAt || "")
          - Date.parse(a.updatedAt || a.createdAt || ""))
        .slice(0, reconcileLimitPerStatus);
      for (const record of retryable) {
        counts.followUpRetried += 1;
        await followUpPaidBooking(record, method, store);
      }
    } catch (err) {
      counts.errors += 1;
      console.error(
        `Erro ao listar PAID para retry de follow-up (${method}):`,
        err && err.message ? err.message : err
      );
      void alerter.report("payment_reconcile_failed", {
        component: method, status: err && err.status,
      });
    }
    return counts;
  }

  function reconcilePendingPayments() {
    // Chamadas simultâneas (scheduler + manual) compartilham a mesma
    // varredura: nada de follow-up duplicado por corrida.
    if (reconcileInFlight) return reconcileInFlight;
    reconcileInFlight = (async () => {
      try {
        const pix = await reconcileMethod({
          method: "pix",
          store: pixStore,
          statuses: ["WAITING"],
          getFn: pixGetFn,
          sanitize: sanitizePixOrder,
          sync: syncPixRecordStatus,
        });
        const card = await reconcileMethod({
          method: "card",
          store: cardStore,
          statuses: ["WAITING", "IN_ANALYSIS"],
          getFn: cardGetFn,
          sanitize: sanitizeCardOrder,
          sync: syncCardRecordStatus,
        });
        const mercadoPagoPix = await reconcileMethod({
          method: "mercadopago_pix",
          store: mercadoPagoPixStore,
          statuses: ["WAITING"],
          getFn: mercadoPagoPixGetFn,
          sanitize: sanitizeMercadoPagoPixOrder,
          sync: syncMercadoPagoPixRecordStatus,
          orderIdPattern: MERCADOPAGO_ORDER_ID_PATTERN,
        });
        const googlePay = await reconcileMethod({
          method: "google_pay",
          store: googlePayStore,
          statuses: ["WAITING", "IN_ANALYSIS"],
          getFn: googlePayGetFn,
          sanitize: sanitizeGooglePayOrder,
          sync: syncGooglePayRecordStatus,
        });
        const totals = {
          checked: 0, updated: 0, paid: 0, expired: 0, errors: 0, skipped: 0,
          followUpRetried: 0,
        };
        for (const counts of [pix, mercadoPagoPix, card, googlePay]) {
          for (const key of Object.keys(totals)) totals[key] += counts[key];
        }
        return { ...totals, pix, mercadoPagoPix, card, googlePay };
      } finally {
        reconcileInFlight = null;
      }
    })();
    return reconcileInFlight;
  }

  const inFlightRequests = new Map();
  const completedRequests = new Map();
  const IDEMPOTENCY_TTL_MS = 2 * 60_000;

  const server = http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, getCorsHeaders(req));
      return res.end();
    }

    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    // Rotas PagBank sem "sandbox" no caminho são as canônicas (#51 Etapa
    // B); o prefixo antigo só é aceito como alias no próprio sandbox
    // (revisão Gemini): em produção ele responde 404, para nenhuma rota
    // de cobrança real viver sob um caminho "sandbox". O ambiente real
    // vem da config, nunca do caminho.
    if (url.pathname.startsWith("/pagbank/sandbox/") && pagbankEnvironment !== "sandbox") {
      return sendJson(req, res, 404, { ok: false, error: "Rota não encontrada." });
    }
    const pathname = url.pathname.replace(/^\/pagbank\/sandbox\//, "/pagbank/");
    const clientIp = getClientIp(req);

    if (req.method === "GET" && pathname === "/pagbank/status") {
      const limit = pagbankStatusLimiter(clientIp, nowFn());
      if (!limit.allowed) {
        return sendJson(req, res, 429, { error: "Muitas consultas em sequência. Aguarde alguns instantes." }, {
          "Retry-After": String(limit.retryAfterSec),
        });
      }

      // Diagnóstico sanitizado da Etapa A da issue #51: confirma que o
      // segredo foi injetado e que a autenticação do ambiente funciona.
      // Nunca retorna o token nem cria cobrança.
      try {
        const now = nowFn();
        if (pagbankStatusCache && now < pagbankStatusCache.expiresAt) {
          return sendJson(req, res, 200, { ok: true, pagbank: pagbankStatusCache.status });
        }
        const status = await pagbankStatusFn();
        if (status && status.authenticated) {
          pagbankStatusCache = { status, expiresAt: now + 60_000 };
        } else {
          pagbankStatusCache = null;
        }
        return sendJson(req, res, 200, { ok: true, pagbank: status });
      } catch (err) {
        pagbankStatusCache = null;
        const config = getPagBankConfig(options.pagbankEnv || process.env);
        console.error(`Erro ao verificar PagBank (${pagbankEnvironment}):`, err && err.message ? err.message : err);
        return sendJson(req, res, 502, {
          ok: false,
          pagbank: {
            configured: config.configured,
            environment: config.environment,
            authenticated: false,
          },
          error: "Não foi possível verificar a autenticação PagBank.",
        });
      }
    }

    if (req.method === "POST" && pathname === "/pagbank/webhook") {
      const limit = pagbankWebhookLimiter(clientIp, nowFn());
      if (!limit.allowed) {
        return sendJson(req, res, 429, { error: "Muitas notificações em sequência." }, {
          "Retry-After": String(limit.retryAfterSec),
        });
      }

      // Webhook de teste da Etapa A (issue #51): valida a autenticidade,
      // deduplica reentregas e reconfirma o estado do pedido na API antes
      // de registrar. Não altera agendamentos nem cria cobrança. O payload
      // bruto e dados do cliente nunca são logados ou retornados.
      const pagbankEnv = options.pagbankEnv || process.env;
      const config = getPagBankConfig(pagbankEnv);
      if (!config.configured) {
        return sendJson(req, res, 503, { ok: false, error: "PagBank não configurado para o ambiente atual." });
      }
      let rawBody;
      try {
        rawBody = await readRawBody(req);
      } catch {
        return sendJson(req, res, 400, { ok: false, error: "Payload inválido." });
      }
      let payload;
      try {
        payload = JSON.parse(rawBody);
      } catch {
        return sendJson(req, res, 400, { ok: false, error: "JSON inválido." });
      }
      const summary = summarizePagBankWebhook(payload);
      // O Sandbox nem sempre envia o x-authenticity-token (observado em
      // 2026-12-12: notificação real de pagamento recusada por ausência ou
      // divergência de assinatura). Política desta rota, restrita ao
      // Sandbox: assinatura presente e inválida é recusada; assinatura
      // ausente só é aceita para pedido ORDE_... cujo estado é reconfirmado
      // na API, tratando a notificação como dica, nunca como verdade.
      const authenticityHeader = req.headers["x-authenticity-token"];
      const authenticity = authenticityHeader
        ? (verifyPagBankWebhookAuthenticity(rawBody, authenticityHeader, { env: pagbankEnv })
          ? "valid"
          : "invalid")
        : "absent";
      if (authenticity === "invalid"
        || (config.environment === "production" && authenticity !== "valid")
        || (authenticity === "absent" && !(summary.id && summary.id.startsWith("ORDE_")))) {
        console.warn(
          `Webhook PagBank (${config.environment}) recusado:`,
          JSON.stringify({ environment: config.environment, authenticity, notification: summary })
        );
        return sendJson(req, res, 401, { ok: false, error: "Autenticidade inválida." });
      }
      const dedupeKey = [
        summary.id || "",
        summary.status || "",
        ...summary.charges.map((charge) => `${charge.id}:${charge.status}`),
      ].join("|");
      const now = nowFn();
      for (const [key, seenAt] of pagbankWebhookSeen) {
        if (now - seenAt > PAGBANK_WEBHOOK_DEDUPE_TTL_MS) pagbankWebhookSeen.delete(key);
      }
      if (authenticity === "valid" && pagbankWebhookSeen.has(dedupeKey)) {
        console.log(`Webhook PagBank (${config.environment}) duplicado ignorado:`, JSON.stringify({ environment: config.environment, notification: summary }));
        return sendJson(req, res, 200, { ok: true, duplicate: true, id: summary.id });
      }

      let verified = null;
      if (summary.id && summary.id.startsWith("ORDE_")) {
        try {
          verified = summarizePagBankWebhook(await pagbankWebhookOrderFn(summary.id));
        } catch (err) {
          console.error(
            `Erro ao reconfirmar pedido do webhook PagBank (${config.environment}):`,
            err && err.message ? err.message : err
          );
          void alerter.report("pagbank_webhook_failed", { component: "reconfirm" });
          return sendJson(req, res, 502, {
            ok: false,
            error: "Não foi possível reconfirmar o pedido na API PagBank.",
          });
        }
      }
      if (authenticity === "absent" && (!verified || verified.id !== summary.id)) {
        console.warn(
          `Webhook PagBank (${config.environment}) sem assinatura não confirmado na API:`,
          JSON.stringify({ environment: config.environment, authenticity, notification: summary })
        );
        return sendJson(req, res, 401, { ok: false, error: "Autenticidade inválida." });
      }
      if (pagbankWebhookSeen.has(dedupeKey)) {
        console.log(`Webhook PagBank (${config.environment}) duplicado ignorado:`, JSON.stringify({ environment: config.environment, notification: summary }));
        return sendJson(req, res, 200, { ok: true, duplicate: true, id: summary.id });
      }
      pagbankWebhookSeen.set(dedupeKey, now);
      // Pix transparente (#57): o estado reconfirmado na API atualiza o
      // registro durável do pedido. Reentrega duplicada já retornou acima
      // e a atualização é idempotente; o agendamento nunca é alterado.
      const verifiedReference = verified && verified.referenceId;
      if (pixStore && verifiedReference && verifiedReference.startsWith("pix57-")) {
        try {
          const record = await pixStore.getByReference(verifiedReference);
          if (record) {
            const chargeStatus = verified.charges && verified.charges[0]
              ? verified.charges[0].status
              : null;
            const synced = await syncPixRecordStatus(record, { status: chargeStatus });
            await followUpPaidBooking(synced, "pix", pixStore);
          }
        } catch (err) {
          console.error(
            "Erro ao atualizar registro Pix pelo webhook:",
            err && err.message ? err.message : err
          );
          void alerter.report("pagbank_webhook_failed", { component: "pix_store" });
        }
      }
      if (cardStore && verifiedReference && verifiedReference.startsWith("card58-")) {
        try {
          const record = await cardStore.getByReference(verifiedReference);
          if (record) {
            const chargeStatus = verified.charges && verified.charges[0]
              ? verified.charges[0].status
              : null;
            const synced = await syncCardRecordStatus(record, { status: chargeStatus });
            await followUpPaidBooking(synced, "card", cardStore);
          }
        } catch (err) {
          console.error(
            "Erro ao atualizar registro de cartão pelo webhook:",
            err && err.message ? err.message : err
          );
          void alerter.report("pagbank_webhook_failed", { component: "card_store" });
        }
      }
      if (googlePayStore && verifiedReference && verifiedReference.startsWith("gpay49-")) {
        try {
          const record = await googlePayStore.getByReference(verifiedReference);
          if (record) {
            const chargeStatus = verified.charges && verified.charges[0]
              ? verified.charges[0].status
              : null;
            const synced = await syncGooglePayRecordStatus(record, { status: chargeStatus });
            await followUpPaidBooking(synced, "google_pay", googlePayStore);
          }
        } catch (err) {
          console.error(
            "Erro ao atualizar registro Google Pay pelo webhook:",
            err && err.message ? err.message : err
          );
          void alerter.report("pagbank_webhook_failed", { component: "google_pay_store" });
        }
      }
      console.log(
        `Webhook PagBank (${config.environment}) processado:`,
        JSON.stringify({ environment: config.environment, authenticity, notification: summary, verified })
      );
      return sendJson(req, res, 200, {
        ok: true,
        duplicate: false,
        id: summary.id,
        charges: (verified || summary).charges,
      });
    }

    if (req.method === "POST" && pathname === "/pagbank/pix/orders") {
      const limit = pixCreateLimiter(clientIp, nowFn());
      if (!limit.allowed) {
        return sendJson(req, res, 429, { ok: false, error: "Muitas tentativas em sequência. Aguarde alguns instantes." }, {
          "Retry-After": String(limit.retryAfterSec),
        });
      }
      if (!pixEnabled) {
        return sendJson(req, res, 403, { ok: false, error: "Pagamento Pix ainda não está habilitado." });
      }
      if (!pixStore) {
        if (pixStoreConfigError) {
          console.error("Store Pix mal configurada:", pixStoreConfigError.message);
        }
        return sendJson(req, res, 503, { ok: false, error: "Pagamento Pix indisponível no momento. Sua reserva segue válida para pagamento no salão." });
      }

      let data;
      try {
        data = await readJsonBody(req);
      } catch (err) {
        return sendJson(req, res, 400, { ok: false, error: err.message || "Payload inválido." });
      }
      const bookingEventId = typeof data.bookingEventId === "string" ? data.bookingEventId.trim() : "";
      const procId = typeof data.procId === "string" ? data.procId.trim() : "";
      const { procedures: pixCatalogProcedures } = await catalogService.getCatalog();
      const proc = catalogMap(pixCatalogProcedures)[procId];
      const clientName = String(data.clientName || "").trim();
      const clientEmail = String(data.clientEmail || "").trim().toLowerCase();
      const clientTaxId = String(data.clientTaxId || "").replace(/\D/g, "");
      if (!/^[A-Za-z0-9_-]{8,128}$/.test(bookingEventId)) {
        return sendJson(req, res, 400, { ok: false, error: "Agendamento não identificado. Sua reserva segue válida para pagamento no salão." });
      }
      // Reserva já criada: bloqueio/preço alterado depois do /book não
      // recusa o Pix; o valor é o snapshot do evento (abaixo).
      if (!proc) {
        return sendJson(req, res, 400, { ok: false, error: "Procedimento inválido." });
      }
      if (clientName.length < 3 || clientName.length > 120) {
        return sendJson(req, res, 400, { ok: false, error: "Informe seu nome completo." });
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail)) {
        return sendJson(req, res, 400, { ok: false, error: "Informe um e-mail válido para gerar o Pix." });
      }
      if (!isValidCpf(clientTaxId)) {
        return sendJson(req, res, 400, { ok: false, error: "Informe um CPF válido para gerar o Pix." });
      }

      const referenceId = pixReferenceId(bookingEventId);
      // Clique duplo simultâneo para a mesma reserva espera a primeira
      // criação e recebe o mesmo pedido, sem duplicar cobrança.
      if (pixInFlight.has(referenceId)) {
        try {
          const record = await pixInFlight.get(referenceId);
          return sendJson(req, res, 200, { ok: true, duplicate: true, order: publicPixOrder(record) });
        } catch {
          return sendJson(req, res, 502, { ok: false, error: "Não foi possível gerar a cobrança Pix no momento. Sua reserva segue válida para pagamento no salão." });
        }
      }

      const createPromise = (async () => {
        const existing = await pixStore.getByReference(referenceId);
        if (existing && existing.orderId) {
          const synced = await syncPixRecordStatus(existing, { status: existing.status });
          return { record: synced, duplicate: true };
        }

        const booking = await verifyPixBooking(bookingEventId);
        if (!booking) {
          const err = new Error("Agendamento não encontrado.");
          err.status = 404;
          err.publicError = "Agendamento não encontrado para gerar o Pix.";
          throw err;
        }
        if (booking.procId !== proc.id) {
          const err = new Error("Procedimento divergente do agendamento.");
          err.status = 409;
          err.publicError = "O procedimento não corresponde ao agendamento reservado.";
          throw err;
        }
        const now = nowFn();
        const windowStartMs = Number.isFinite(booking.createdAtMs) ? booking.createdAtMs : now;
        const expiresAtMs = windowStartMs + PIX_PAYMENT_WINDOW_MS;
        if (now >= expiresAtMs) {
          const err = new Error("Janela de pagamento com desconto expirada.");
          err.status = 410;
          err.publicError = "A janela de 30 minutos para pagar com desconto expirou. Sua reserva segue válida para pagamento normal no salão.";
          throw err;
        }

        // Mesmo booking já pago por outro método nunca gera nova cobrança.
        const paidOtherMethod = await findPaidOtherMethod(bookingEventId, "pix");
        if (paidOtherMethod) {
          const err = new Error(`Booking já pago via ${paidOtherMethod}.`);
          err.status = 409;
          err.publicError = `Este agendamento já foi pago via ${paidOtherMethod}. Nenhuma cobrança Pix foi feita.`;
          throw err;
        }
        const snapshotPrice = Number(booking.price) > 0 ? Number(booking.price) : proc.price;
        const amountCents = calculatePixAmountCents(snapshotPrice);
        const expiresAt = new Date(expiresAtMs).toISOString();
        const notificationUrl = String(pixEnv.PAGBANK_WEBHOOK_URL || "").trim();
        const created = await pixCreateFn({
          referenceId,
          customerName: clientName,
          customerEmail: clientEmail,
          customerTaxId: clientTaxId,
          itemName: `${proc.name} - Atelier Cílios`,
          amountCents,
          expiresAt,
          notificationUrls: notificationUrl ? [notificationUrl] : undefined,
        });
        const sanitized = sanitizePixOrder(created);
        if (!sanitized || !sanitized.orderId || !sanitized.qrCodeText) {
          throw new Error("Resposta Pix inválida do PagBank.");
        }
        const record = {
          referenceId,
          environment: pagbankEnvironment,
          bookingEventId,
          procId: proc.id,
          orderId: sanitized.orderId,
          status: sanitized.status || "WAITING",
          amountCents,
          originalAmountCents: Math.round(snapshotPrice * 100),
          discountPercent: PIX_DISCOUNT_PERCENT,
          paymentState: pixPaymentState(sanitized.status || "WAITING"),
          qrCodeText: sanitized.qrCodeText,
          qrCodeImageUrl: sanitized.qrCodeImageUrl || "",
          expiresAt: sanitized.expiresAt || expiresAt,
          createdAt: new Date(now).toISOString(),
          updatedAt: new Date(now).toISOString(),
        };
        const stored = await pixStore.create(record);
        return { record: stored.record || record, duplicate: !stored.created };
      })();
      const inFlightPromise = createPromise.then((result) => result.record);
      inFlightPromise.catch(() => {}); // quem espera trata o erro; sem rejeição solta
      pixInFlight.set(referenceId, inFlightPromise);
      try {
        const { record, duplicate } = await createPromise;
        await followUpPaidBooking(record, "pix", pixStore);
        return sendJson(req, res, duplicate ? 200 : 201, {
          ok: true,
          duplicate,
          order: publicPixOrder(record),
        });
      } catch (err) {
        // Nunca logar CPF, e-mail ou copia-e-cola; só a mensagem sanitizada.
        console.error(`Erro ao criar pedido Pix (${pagbankEnvironment}):`, err && err.message ? err.message : err);
        if (!err.status || err.status >= 500) {
          void alerter.report("pix_create_failed", { status: err.status });
        }
        return sendJson(req, res, err.status || 502, {
          ok: false,
          error: err.publicError
            || "Não foi possível gerar a cobrança Pix no momento. Sua reserva segue válida para pagamento no salão.",
        });
      } finally {
        pixInFlight.delete(referenceId);
      }
    }

    if (req.method === "GET" && pathname.startsWith("/pagbank/pix/orders/")) {
      const limit = pixStatusLimiter(clientIp, nowFn());
      if (!limit.allowed) {
        return sendJson(req, res, 429, { ok: false, error: "Muitas consultas em sequência. Aguarde alguns instantes." }, {
          "Retry-After": String(limit.retryAfterSec),
        });
      }
      if (!pixEnabled) {
        return sendJson(req, res, 403, { ok: false, error: "Pagamento Pix ainda não está habilitado." });
      }
      if (!pixStore) {
        return sendJson(req, res, 503, { ok: false, error: "Pagamento Pix indisponível no momento." });
      }
      let orderId;
      try {
        orderId = decodeURIComponent(pathname.slice("/pagbank/pix/orders/".length));
      } catch {
        return sendJson(req, res, 400, { ok: false, error: "Identificador de pedido Pix inválido." });
      }
      if (!ORDER_ID_PATTERN.test(orderId)) {
        return sendJson(req, res, 400, { ok: false, error: "Identificador de pedido Pix inválido." });
      }
      try {
        // Polling sanitizado: o estado vem sempre reconfirmado na API,
        // nunca do navegador. Expirado sem pagamento vira EXPIRED e a
        // reserva permanece válida para pagamento presencial.
        const sanitized = sanitizePixOrder(await pixGetFn(orderId));
        if (!sanitized || sanitized.orderId !== orderId) {
          return sendJson(req, res, 502, { ok: false, error: "Não foi possível consultar o status do Pix." });
        }
        let record = sanitized.referenceId
          ? await pixStore.getByReference(sanitized.referenceId)
          : null;
        if (!record) record = await pixStore.getByOrderId(orderId);
        if (record) {
          record = await syncPixRecordStatus(record, sanitized);
          await followUpPaidBooking(record, "pix", pixStore);
          return sendJson(req, res, 200, { ok: true, order: publicPixOrder(record) });
        }
        const expiresAtMs = Date.parse(sanitized.expiresAt || "");
        const status = sanitized.status !== "PAID"
          && Number.isFinite(expiresAtMs) && nowFn() > expiresAtMs
          ? "EXPIRED"
          : sanitized.status;
        return sendJson(req, res, 200, {
          ok: true,
          order: publicPixOrder({ ...sanitized, status }),
        });
      } catch (err) {
        console.error(`Erro ao consultar pedido Pix (${pagbankEnvironment}):`, err && err.message ? err.message : err);
        return sendJson(req, res, 502, { ok: false, error: "Não foi possível consultar o status do Pix." });
      }
    }

    // Pix Mercado Pago (#90): mesmas regras do Pix PagBank (#57) —
    // dados primeiro, reserva confirmada/bloqueada, 5% de desconto,
    // janela de 30 minutos, nunca cancela automaticamente. O backend
    // só envia e-mail da pagadora ao Mercado Pago; CPF não é exigido
    // pela Orders API neste fluxo e nunca é persistido/logado.
    if (req.method === "POST" && pathname === "/mercadopago/pix/orders") {
      const limit = mercadoPagoPixCreateLimiter(clientIp, nowFn());
      if (!limit.allowed) {
        return sendJson(req, res, 429, { ok: false, error: "Muitas tentativas em sequência. Aguarde alguns instantes." }, {
          "Retry-After": String(limit.retryAfterSec),
        });
      }
      if (!mercadoPagoPixEnabled) {
        return sendJson(req, res, 403, { ok: false, error: "Pagamento Pix ainda não está habilitado." });
      }
      if (!mercadoPagoPixStore) {
        if (mercadoPagoPixStoreConfigError) {
          console.error("Store Pix Mercado Pago mal configurada:", mercadoPagoPixStoreConfigError.message);
        }
        return sendJson(req, res, 503, { ok: false, error: "Pagamento Pix indisponível no momento. Sua reserva segue válida para pagamento no salão." });
      }
      let data;
      try {
        data = await readJsonBody(req);
      } catch (err) {
        return sendJson(req, res, 400, { ok: false, error: err.message || "Payload inválido." });
      }
      const bookingEventId = typeof data.bookingEventId === "string" ? data.bookingEventId.trim() : "";
      const procId = typeof data.procId === "string" ? data.procId.trim() : "";
      const { procedures: mpCatalogProcedures } = await catalogService.getCatalog();
      const proc = catalogMap(mpCatalogProcedures)[procId];
      const clientName = String(data.clientName || "").trim();
      const clientEmail = String(data.clientEmail || "").trim().toLowerCase();
      if (!/^[A-Za-z0-9_-]{8,128}$/.test(bookingEventId)) {
        return sendJson(req, res, 400, { ok: false, error: "Agendamento não identificado. Sua reserva segue válida para pagamento no salão." });
      }
      if (!proc) {
        return sendJson(req, res, 400, { ok: false, error: "Procedimento inválido." });
      }
      if (clientName.length < 3 || clientName.length > 120) {
        return sendJson(req, res, 400, { ok: false, error: "Informe seu nome completo." });
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail)) {
        return sendJson(req, res, 400, { ok: false, error: "Informe um e-mail válido para gerar o Pix." });
      }
      const referenceId = mercadoPagoPixReferenceId(bookingEventId);
      if (mercadoPagoPixInFlight.has(referenceId)) {
        try {
          const record = await mercadoPagoPixInFlight.get(referenceId);
          return sendJson(req, res, 200, { ok: true, duplicate: true, order: publicMercadoPagoPixOrder(record) });
        } catch {
          return sendJson(req, res, 502, { ok: false, error: "Não foi possível gerar a cobrança Pix no momento. Sua reserva segue válida para pagamento no salão." });
        }
      }
      const createPromise = (async () => {
        const existing = await mercadoPagoPixStore.getByReference(referenceId);
        if (existing && existing.orderId) {
          const synced = await syncMercadoPagoPixRecordStatus(existing, { status: existing.status });
          return { record: synced, duplicate: true };
        }
        const booking = await verifyPixBooking(bookingEventId);
        if (!booking) {
          const err = new Error("Agendamento não encontrado.");
          err.status = 404;
          err.publicError = "Agendamento não encontrado para gerar o Pix.";
          throw err;
        }
        if (booking.procId !== proc.id) {
          const err = new Error("Procedimento divergente do agendamento.");
          err.status = 409;
          err.publicError = "O procedimento não corresponde ao agendamento reservado.";
          throw err;
        }
        const now = nowFn();
        const windowStartMs = Number.isFinite(booking.createdAtMs) ? booking.createdAtMs : now;
        const expiresAtMs = windowStartMs + PIX_PAYMENT_WINDOW_MS;
        if (now >= expiresAtMs) {
          const err = new Error("Janela de pagamento com desconto expirada.");
          err.status = 410;
          err.publicError = "A janela de 30 minutos para pagar com desconto expirou. Sua reserva segue válida para pagamento normal no salão.";
          throw err;
        }
        const paidOtherMethod = await findPaidOtherMethod(bookingEventId, "mercadopago_pix");
        if (paidOtherMethod) {
          const err = new Error(`Booking já pago via ${paidOtherMethod}.`);
          err.status = 409;
          err.publicError = `Este agendamento já foi pago via ${paidOtherMethod}. Nenhuma cobrança Pix foi feita.`;
          throw err;
        }
        const snapshotPrice = Number(booking.price) > 0 ? Number(booking.price) : proc.price;
        const amountCents = calculatePixAmountCents(snapshotPrice);
        const expiresAt = new Date(expiresAtMs).toISOString();
        const created = await mercadoPagoPixCreateFn({
          referenceId,
          customerEmail: clientEmail,
          itemName: `${proc.name} - Atelier Cílios`,
          amountCents,
          expiresAt,
        });
        const sanitized = sanitizeMercadoPagoPixOrder(created);
        if (!sanitized || !sanitized.orderId || !sanitized.qrCodeText) {
          throw new Error("Resposta Pix inválida do Mercado Pago.");
        }
        const record = {
          referenceId,
          environment: mercadoPagoConfig.environment || "test",
          bookingEventId,
          procId: proc.id,
          orderId: sanitized.orderId,
          status: sanitized.status || "WAITING",
          amountCents,
          originalAmountCents: Math.round(snapshotPrice * 100),
          discountPercent: PIX_DISCOUNT_PERCENT,
          paymentState: pixPaymentState(sanitized.status || "WAITING"),
          qrCodeText: sanitized.qrCodeText,
          qrCodeImageUrl: sanitized.qrCodeImageUrl || "",
          expiresAt,
          createdAt: new Date(now).toISOString(),
          updatedAt: new Date(now).toISOString(),
        };
        const stored = await mercadoPagoPixStore.create(record);
        return { record: stored.record || record, duplicate: !stored.created };
      })();
      const inFlightPromise = createPromise.then((result) => result.record);
      inFlightPromise.catch(() => {});
      mercadoPagoPixInFlight.set(referenceId, inFlightPromise);
      try {
        const { record, duplicate } = await createPromise;
        await followUpPaidBooking(record, "mercadopago_pix", mercadoPagoPixStore);
        return sendJson(req, res, duplicate ? 200 : 201, {
          ok: true,
          duplicate,
          order: publicMercadoPagoPixOrder(record),
        });
      } catch (err) {
        console.error("Erro ao criar pedido Pix Mercado Pago:", err && err.message ? err.message : err);
        if (!err.status || err.status >= 500) {
          void alerter.report("mercadopago_pix_create_failed", { status: err.status });
        }
        return sendJson(req, res, err.status || 502, {
          ok: false,
          error: err.publicError
            || "Não foi possível gerar a cobrança Pix no momento. Sua reserva segue válida para pagamento no salão.",
        });
      } finally {
        mercadoPagoPixInFlight.delete(referenceId);
      }
    }

    if (req.method === "GET" && pathname.startsWith("/mercadopago/pix/orders/")) {
      const limit = mercadoPagoPixStatusLimiter(clientIp, nowFn());
      if (!limit.allowed) {
        return sendJson(req, res, 429, { ok: false, error: "Muitas consultas em sequência. Aguarde alguns instantes." }, {
          "Retry-After": String(limit.retryAfterSec),
        });
      }
      if (!mercadoPagoPixEnabled) {
        return sendJson(req, res, 403, { ok: false, error: "Pagamento Pix ainda não está habilitado." });
      }
      if (!mercadoPagoPixStore) {
        return sendJson(req, res, 503, { ok: false, error: "Pagamento Pix indisponível no momento." });
      }
      let orderId;
      try {
        orderId = decodeURIComponent(pathname.slice("/mercadopago/pix/orders/".length));
      } catch {
        return sendJson(req, res, 400, { ok: false, error: "Identificador de pedido Pix inválido." });
      }
      if (!MERCADOPAGO_ORDER_ID_PATTERN.test(orderId)) {
        return sendJson(req, res, 400, { ok: false, error: "Identificador de pedido Pix inválido." });
      }
      try {
        const sanitized = sanitizeMercadoPagoPixOrder(await mercadoPagoPixGetFn(orderId));
        if (!sanitized || sanitized.orderId !== orderId) {
          return sendJson(req, res, 502, { ok: false, error: "Não foi possível consultar o status do Pix." });
        }
        let record = sanitized.referenceId
          ? await mercadoPagoPixStore.getByReference(sanitized.referenceId)
          : null;
        if (!record) record = await mercadoPagoPixStore.getByOrderId(orderId);
        if (record) {
          record = await syncMercadoPagoPixRecordStatus(record, sanitized);
          await followUpPaidBooking(record, "mercadopago_pix", mercadoPagoPixStore);
          return sendJson(req, res, 200, { ok: true, order: publicMercadoPagoPixOrder(record) });
        }
        return sendJson(req, res, 200, {
          ok: true,
          order: publicMercadoPagoPixOrder(sanitized),
        });
      } catch (err) {
        console.error("Erro ao consultar pedido Pix Mercado Pago:", err && err.message ? err.message : err);
        return sendJson(req, res, 502, { ok: false, error: "Não foi possível consultar o status do Pix." });
      }
    }

    // Webhook Mercado Pago (#90): assinatura x-signature validada
    // quando MERCADOPAGO_WEBHOOK_SECRET está configurado (inválida =
    // 401). Sem segredo, nada do payload é confiável: só o id da
    // order é usado, a order precisa existir na nossa store e o
    // estado é sempre reconfirmado na API. Reentrega é idempotente
    // (sync monotônico + dedupe durável do follow-up).
    if (req.method === "POST" && pathname === "/mercadopago/webhook") {
      const limit = mercadoPagoWebhookLimiter(clientIp, nowFn());
      if (!limit.allowed) {
        return sendJson(req, res, 429, { ok: false, error: "Muitas notificações em sequência." }, {
          "Retry-After": String(limit.retryAfterSec),
        });
      }
      let payload;
      try {
        payload = JSON.parse((await readRawBody(req)) || "{}");
      } catch {
        return sendJson(req, res, 400, { ok: false, error: "Payload inválido." });
      }
      const queryDataId = url.searchParams.get("data.id") || url.searchParams.get("data_id");
      const summary = summarizeMercadoPagoWebhook(payload, queryDataId);
      const webhookSecret = String(mpEnv.MERCADOPAGO_WEBHOOK_SECRET || "").trim();
      if (webhookSecret) {
        const valid = verifyMercadoPagoWebhookSignature({
          dataId: summary.dataId,
          requestId: req.headers["x-request-id"],
          signatureHeader: req.headers["x-signature"],
        }, { env: mpEnv });
        if (!valid) {
          return sendJson(req, res, 401, { ok: false, error: "Assinatura inválida." });
        }
      }
      if (!mercadoPagoPixStore || !summary.dataId
        || !MERCADOPAGO_ORDER_ID_PATTERN.test(summary.dataId)) {
        return sendJson(req, res, 200, { ok: true, ignored: true });
      }
      try {
        const record = await mercadoPagoPixStore.getByOrderId(summary.dataId);
        if (!record) return sendJson(req, res, 200, { ok: true, ignored: true });
        const sanitized = sanitizeMercadoPagoPixOrder(
          await mercadoPagoPixGetFn(summary.dataId)
        );
        if (!sanitized || sanitized.orderId !== summary.dataId
          || (sanitized.referenceId && sanitized.referenceId !== record.referenceId)) {
          return sendJson(req, res, 200, { ok: true, ignored: true });
        }
        const synced = await syncMercadoPagoPixRecordStatus(record, sanitized);
        await followUpPaidBooking(synced, "mercadopago_pix", mercadoPagoPixStore);
        return sendJson(req, res, 200, {
          ok: true,
          id: summary.dataId,
          status: synced.status,
        });
      } catch (err) {
        console.error("Erro ao processar webhook Mercado Pago:", err && err.message ? err.message : err);
        void alerter.report("mercadopago_webhook_failed", { component: "mercadopago_pix" });
        return sendJson(req, res, 502, { ok: false, error: "Falha ao reconfirmar a notificação." });
      }
    }

    // Cartão transparente (#58): chave pública para o PagBank.js
    // criptografar no navegador. Pública por desenho; token nunca sai.
    if (req.method === "GET" && pathname === "/pagbank/card/public-key") {
      const limit = cardStatusLimiter(clientIp, nowFn());
      if (!limit.allowed) {
        return sendJson(req, res, 429, { ok: false, error: "Muitas consultas em sequência. Aguarde alguns instantes." }, {
          "Retry-After": String(limit.retryAfterSec),
        });
      }
      if (!cardEnabled) {
        return sendJson(req, res, 403, { ok: false, error: "Pagamento com cartão ainda não está habilitado." });
      }
      try {
        const now = nowFn();
        if (!cardPublicKeyCache || now >= cardPublicKeyCache.expiresAt) {
          cardPublicKeyCache = {
            publicKey: await cardPublicKeyFn(),
            expiresAt: now + 60 * 60_000,
          };
        }
        return sendJson(req, res, 200, { ok: true, publicKey: cardPublicKeyCache.publicKey });
      } catch (err) {
        cardPublicKeyCache = null;
        console.error("Erro ao buscar chave pública de cartão:", err && err.message ? err.message : err);
        return sendJson(req, res, 502, { ok: false, error: "Pagamento com cartão indisponível no momento. Sua reserva segue válida para pagamento no salão." });
      }
    }

    if (req.method === "POST" && pathname === "/pagbank/card/orders") {
      const limit = cardCreateLimiter(clientIp, nowFn());
      if (!limit.allowed) {
        return sendJson(req, res, 429, { ok: false, error: "Muitas tentativas em sequência. Aguarde alguns instantes." }, {
          "Retry-After": String(limit.retryAfterSec),
        });
      }
      if (!cardEnabled) {
        return sendJson(req, res, 403, { ok: false, error: "Pagamento com cartão ainda não está habilitado." });
      }
      if (!cardStore) {
        if (cardStoreConfigError) {
          console.error("Store de cartão mal configurada:", cardStoreConfigError.message);
        }
        return sendJson(req, res, 503, { ok: false, error: "Pagamento com cartão indisponível no momento. Sua reserva segue válida para pagamento no salão." });
      }

      let data;
      try {
        data = await readJsonBody(req);
      } catch (err) {
        return sendJson(req, res, 400, { ok: false, error: err.message || "Payload inválido." });
      }
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        return sendJson(req, res, 400, { ok: false, error: "Payload inválido." });
      }
      // Defesa em profundidade: dado bruto de cartão nunca é aceito,
      // logado ou repassado. Só o texto criptografado pelo PagBank.js.
      if (RAW_CARD_FIELDS.some((field) => field in data)) {
        return sendJson(req, res, 400, { ok: false, error: "Dados de cartão devem ser criptografados no navegador." });
      }
      const bookingEventId = typeof data.bookingEventId === "string" ? data.bookingEventId.trim() : "";
      const procId = typeof data.procId === "string" ? data.procId.trim() : "";
      const { procedures: cardCatalogProcedures } = await catalogService.getCatalog();
      const proc = catalogMap(cardCatalogProcedures)[procId];
      const clientName = String(data.clientName || "").trim();
      const clientEmail = String(data.clientEmail || "").trim().toLowerCase();
      const clientTaxId = String(data.clientTaxId || "").replace(/\D/g, "");
      const holderName = String(data.holderName || "").trim();
      const cardType = ["CREDIT_CARD", "DEBIT_CARD"].includes(String(data.cardType || ""))
        ? String(data.cardType)
        : "";
      const encryptedCard = typeof data.encryptedCard === "string" ? data.encryptedCard.trim() : "";
      if (!/^[A-Za-z0-9_-]{8,128}$/.test(bookingEventId)) {
        return sendJson(req, res, 400, { ok: false, error: "Agendamento não identificado. Sua reserva segue válida para pagamento no salão." });
      }
      if (!proc) {
        return sendJson(req, res, 400, { ok: false, error: "Procedimento inválido." });
      }
      if (clientName.length < 3 || clientName.length > 120) {
        return sendJson(req, res, 400, { ok: false, error: "Informe seu nome completo." });
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail)) {
        return sendJson(req, res, 400, { ok: false, error: "Informe um e-mail válido para pagar com cartão." });
      }
      if (!isValidCpf(clientTaxId)) {
        return sendJson(req, res, 400, { ok: false, error: "Informe um CPF válido para pagar com cartão." });
      }
      if (holderName.length < 3 || holderName.length > 120) {
        return sendJson(req, res, 400, { ok: false, error: "Informe o nome impresso no cartão." });
      }
      if (!cardType) {
        return sendJson(req, res, 400, { ok: false, error: "Escolha crédito ou débito." });
      }
      if (!/^[A-Za-z0-9+/=_-]{100,4096}$/.test(encryptedCard)) {
        return sendJson(req, res, 400, { ok: false, error: "Não foi possível criptografar o cartão. Confira os dados e tente novamente." });
      }

      // Uma cobrança por tentativa: recusa permite nova tentativa com
      // referência nova; aprovado/em análise deduplica sem cobrar de novo.
      const inFlightKey = cardReferenceId(bookingEventId, "inflight");
      if (cardInFlight.has(inFlightKey)) {
        try {
          const record = await cardInFlight.get(inFlightKey);
          return sendJson(req, res, 200, { ok: true, duplicate: true, order: publicCardOrder(record) });
        } catch {
          return sendJson(req, res, 502, { ok: false, error: "Não foi possível processar o cartão no momento. Sua reserva segue válida para pagamento no salão." });
        }
      }

      const createPromise = (async () => {
        for (let attempt = 1; attempt <= 5; attempt += 1) {
          const existing = await cardStore.getByReference(cardReferenceId(bookingEventId, attempt));
          if (!existing || !existing.orderId) break;
          if (["PAID", "IN_ANALYSIS", "WAITING"].includes(existing.status)) {
            return { record: existing, duplicate: true };
          }
          if (attempt === 5) {
            const err = new Error("Limite de tentativas de cartão atingido.");
            err.status = 429;
            err.publicError = "Muitas tentativas com cartão. Sua reserva segue válida; pague no salão ou fale com a profissional pelo WhatsApp.";
            throw err;
          }
        }
        let attempt = 1;
        while (attempt <= 5) {
          const existing = await cardStore.getByReference(cardReferenceId(bookingEventId, attempt));
          if (!existing) break;
          attempt += 1;
        }
        const referenceId = cardReferenceId(bookingEventId, attempt);

        const booking = await verifyPixBooking(bookingEventId);
        if (!booking) {
          const err = new Error("Agendamento não encontrado.");
          err.status = 404;
          err.publicError = "Agendamento não encontrado para pagar com cartão.";
          throw err;
        }
        if (booking.procId !== proc.id) {
          const err = new Error("Procedimento divergente do agendamento.");
          err.status = 409;
          err.publicError = "O procedimento não corresponde ao agendamento reservado.";
          throw err;
        }
        const now = nowFn();
        const windowStartMs = Number.isFinite(booking.createdAtMs) ? booking.createdAtMs : now;
        if (now >= windowStartMs + PIX_PAYMENT_WINDOW_MS) {
          const err = new Error("Janela de pagamento com desconto expirada.");
          err.status = 410;
          err.publicError = "A janela de 30 minutos para pagar com desconto expirou. Sua reserva segue válida para pagamento normal no salão.";
          throw err;
        }

        // Mesmo booking já pago por outro método nunca gera nova cobrança.
        const paidOtherMethod = await findPaidOtherMethod(bookingEventId, "card");
        if (paidOtherMethod) {
          const err = new Error(`Booking já pago via ${paidOtherMethod}.`);
          err.status = 409;
          err.publicError = `Este agendamento já foi pago via ${paidOtherMethod}. Nenhuma cobrança de cartão foi feita.`;
          throw err;
        }
        const snapshotPrice = Number(booking.price) > 0 ? Number(booking.price) : proc.price;
        const amountCents = calculatePixAmountCents(snapshotPrice);
        const notificationUrl = String(pixEnv.PAGBANK_WEBHOOK_URL || "").trim();
        const created = await cardCreateFn({
          referenceId,
          customerName: clientName,
          customerEmail: clientEmail,
          customerTaxId: clientTaxId,
          itemName: `${proc.name} - Atelier Cílios`,
          amountCents,
          encryptedCard,
          cardType,
          holderName,
          notificationUrls: notificationUrl ? [notificationUrl] : undefined,
        });
        const sanitized = sanitizeCardOrder(created);
        if (!sanitized || !sanitized.orderId || !sanitized.status) {
          throw new Error("Resposta de cartão inválida do PagBank.");
        }
        const record = {
          referenceId,
          environment: pagbankEnvironment,
          bookingEventId,
          procId: proc.id,
          orderId: sanitized.orderId,
          status: sanitized.status,
          amountCents,
          originalAmountCents: Math.round(snapshotPrice * 100),
          discountPercent: PIX_DISCOUNT_PERCENT,
          installments: 1,
          methodType: sanitized.methodType || cardType,
          brand: sanitized.brand || "",
          lastDigits: sanitized.lastDigits || "",
          paymentState: cardPaymentState(sanitized.status),
          createdAt: new Date(now).toISOString(),
          updatedAt: new Date(now).toISOString(),
        };
        const stored = await cardStore.create(record);
        return { record: stored.record || record, duplicate: !stored.created };
      })();
      const inFlightPromise = createPromise.then((result) => result.record);
      inFlightPromise.catch(() => {});
      cardInFlight.set(inFlightKey, inFlightPromise);
      try {
        const { record, duplicate } = await createPromise;
        await followUpPaidBooking(record, "card", cardStore);
        return sendJson(req, res, duplicate ? 200 : 201, {
          ok: true,
          duplicate,
          order: publicCardOrder(record),
        });
      } catch (err) {
        // Nunca logar cartão criptografado, CPF ou e-mail.
        console.error(`Erro ao criar pedido de cartão (${pagbankEnvironment}):`, err && err.message ? err.message : err);
        if (!err.status || err.status >= 500) {
          void alerter.report("card_create_failed", { status: err.status });
        }
        return sendJson(req, res, err.status || 502, {
          ok: false,
          error: err.publicError
            || "Não foi possível processar o cartão no momento. Sua reserva segue válida para pagamento no salão.",
        });
      } finally {
        cardInFlight.delete(inFlightKey);
      }
    }

    if (req.method === "GET" && pathname.startsWith("/pagbank/card/orders/")) {
      const limit = cardStatusLimiter(clientIp, nowFn());
      if (!limit.allowed) {
        return sendJson(req, res, 429, { ok: false, error: "Muitas consultas em sequência. Aguarde alguns instantes." }, {
          "Retry-After": String(limit.retryAfterSec),
        });
      }
      if (!cardEnabled) {
        return sendJson(req, res, 403, { ok: false, error: "Pagamento com cartão ainda não está habilitado." });
      }
      if (!cardStore) {
        return sendJson(req, res, 503, { ok: false, error: "Pagamento com cartão indisponível no momento." });
      }
      let orderId;
      try {
        orderId = decodeURIComponent(pathname.slice("/pagbank/card/orders/".length));
      } catch {
        return sendJson(req, res, 400, { ok: false, error: "Identificador de pedido de cartão inválido." });
      }
      if (!ORDER_ID_PATTERN.test(orderId)) {
        return sendJson(req, res, 400, { ok: false, error: "Identificador de pedido de cartão inválido." });
      }
      try {
        // Polling sanitizado, estado sempre reconfirmado na API:
        // IN_ANALYSIS resolve por webhook/polling, nunca pelo navegador.
        const sanitized = sanitizeCardOrder(await cardGetFn(orderId));
        if (!sanitized || sanitized.orderId !== orderId) {
          return sendJson(req, res, 502, { ok: false, error: "Não foi possível consultar o status do cartão." });
        }
        let record = sanitized.referenceId
          ? await cardStore.getByReference(sanitized.referenceId)
          : null;
        if (!record) record = await cardStore.getByOrderId(orderId);
        if (record) {
          record = await syncCardRecordStatus(record, sanitized);
          await followUpPaidBooking(record, "card", cardStore);
          return sendJson(req, res, 200, { ok: true, order: publicCardOrder(record) });
        }
        return sendJson(req, res, 200, { ok: true, order: publicCardOrder(sanitized) });
      } catch (err) {
        console.error(`Erro ao consultar pedido de cartão (${pagbankEnvironment}):`, err && err.message ? err.message : err);
        return sendJson(req, res, 502, { ok: false, error: "Não foi possível consultar o status do cartão." });
      }
    }

    // Google Pay (#49, slice sandbox): fail-closed fora de sandbox —
    // googlePayEnabled já exige environment=sandbox + flag própria;
    // em production responde 403 mesmo com a flag ligada. A credencial
    // do Google é repassada uma única vez e nunca persistida/logada.
    if (req.method === "POST" && pathname === "/pagbank/google-pay/orders") {
      const limit = googlePayCreateLimiter(clientIp, nowFn());
      if (!limit.allowed) {
        return sendJson(req, res, 429, { ok: false, error: "Muitas tentativas em sequência. Aguarde alguns instantes." }, {
          "Retry-After": String(limit.retryAfterSec),
        });
      }
      if (!googlePayEnabled) {
        return sendJson(req, res, 403, { ok: false, error: "Pagamento com Google Pay ainda não está habilitado." });
      }
      if (!googlePayStore) {
        if (googlePayStoreConfigError) {
          console.error("Store Google Pay mal configurada:", googlePayStoreConfigError.message);
        }
        return sendJson(req, res, 503, { ok: false, error: "Pagamento com Google Pay indisponível no momento. Sua reserva segue válida para pagamento no salão." });
      }

      let data;
      try {
        data = await readJsonBody(req);
      } catch (err) {
        return sendJson(req, res, 400, { ok: false, error: err.message || "Payload inválido." });
      }
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        return sendJson(req, res, 400, { ok: false, error: "Payload inválido." });
      }
      // Defesa em profundidade: dado bruto de cartão nunca é aceito,
      // logado ou repassado. Só a credencial do Google Pay.
      if (RAW_CARD_FIELDS.some((field) => field in data)) {
        return sendJson(req, res, 400, { ok: false, error: "Dados de cartão não devem ser enviados; use o Google Pay." });
      }
      const bookingEventId = typeof data.bookingEventId === "string" ? data.bookingEventId.trim() : "";
      const procId = typeof data.procId === "string" ? data.procId.trim() : "";
      const { procedures: googlePayCatalogProcedures } = await catalogService.getCatalog();
      const proc = catalogMap(googlePayCatalogProcedures)[procId];
      const clientName = String(data.clientName || "").trim();
      const clientEmail = String(data.clientEmail || "").trim().toLowerCase();
      const clientTaxId = String(data.clientTaxId || "").replace(/\D/g, "");
      const credential = typeof data.credential === "string" ? data.credential.trim() : "";
      if (!/^[A-Za-z0-9_-]{8,128}$/.test(bookingEventId)) {
        return sendJson(req, res, 400, { ok: false, error: "Agendamento não identificado. Sua reserva segue válida para pagamento no salão." });
      }
      if (!proc) {
        return sendJson(req, res, 400, { ok: false, error: "Procedimento inválido." });
      }
      if (clientName.length < 3 || clientName.length > 120) {
        return sendJson(req, res, 400, { ok: false, error: "Informe seu nome completo." });
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail)) {
        return sendJson(req, res, 400, { ok: false, error: "Informe um e-mail válido para pagar com Google Pay." });
      }
      if (!isValidCpf(clientTaxId)) {
        return sendJson(req, res, 400, { ok: false, error: "Informe um CPF válido para pagar com Google Pay." });
      }
      // Token do Google Pay: string opaca (JSON assinado/criptografado
      // pelo Google). Só tamanho é validado; conteúdo nunca é logado.
      if (credential.length < 20 || credential.length > 8192) {
        return sendJson(req, res, 400, { ok: false, error: "Não foi possível confirmar o Google Pay. Tente novamente; sua reserva segue válida." });
      }

      // Uma cobrança por tentativa, como no cartão: recusa permite nova
      // tentativa com referência nova; aprovado/em análise deduplica.
      const inFlightKey = googlePayReferenceId(bookingEventId, "inflight");
      if (googlePayInFlight.has(inFlightKey)) {
        try {
          const record = await googlePayInFlight.get(inFlightKey);
          return sendJson(req, res, 200, { ok: true, duplicate: true, order: publicGooglePayOrder(record) });
        } catch {
          return sendJson(req, res, 502, { ok: false, error: "Não foi possível processar o Google Pay no momento. Sua reserva segue válida para pagamento no salão." });
        }
      }

      const createPromise = (async () => {
        // Varredura única dos 5 slots: aprovado/em análise deduplica;
        // slot livre é o primeiro sem registro. Registro sem orderId
        // também ocupa o slot (a referência já existe na store), então
        // sem slot livre falha fechado — nunca gera referência -6.
        let attempt = null;
        for (let slot = 1; slot <= 5; slot += 1) {
          const existing = await googlePayStore.getByReference(
            googlePayReferenceId(bookingEventId, slot)
          );
          if (!existing) {
            if (attempt === null) attempt = slot;
            continue;
          }
          if (existing.orderId
            && ["PAID", "IN_ANALYSIS", "WAITING"].includes(existing.status)) {
            return { record: existing, duplicate: true };
          }
        }
        if (attempt === null) {
          const err = new Error("Limite de tentativas de Google Pay atingido.");
          err.status = 429;
          err.publicError = "Muitas tentativas com Google Pay. Sua reserva segue válida; pague no salão ou fale com a profissional pelo WhatsApp.";
          throw err;
        }
        const referenceId = googlePayReferenceId(bookingEventId, attempt);

        const booking = await verifyPixBooking(bookingEventId);
        if (!booking) {
          const err = new Error("Agendamento não encontrado.");
          err.status = 404;
          err.publicError = "Agendamento não encontrado para pagar com Google Pay.";
          throw err;
        }
        if (booking.procId !== proc.id) {
          const err = new Error("Procedimento divergente do agendamento.");
          err.status = 409;
          err.publicError = "O procedimento não corresponde ao agendamento reservado.";
          throw err;
        }
        const now = nowFn();
        const windowStartMs = Number.isFinite(booking.createdAtMs) ? booking.createdAtMs : now;
        if (now >= windowStartMs + PIX_PAYMENT_WINDOW_MS) {
          const err = new Error("Janela de pagamento com desconto expirada.");
          err.status = 410;
          err.publicError = "A janela de 30 minutos para pagar com desconto expirou. Sua reserva segue válida para pagamento normal no salão.";
          throw err;
        }

        // Mesmo booking já pago por outro método nunca gera nova cobrança.
        const paidOtherMethod = await findPaidOtherMethod(bookingEventId, "google_pay");
        if (paidOtherMethod) {
          const err = new Error(`Booking já pago via ${paidOtherMethod}.`);
          err.status = 409;
          err.publicError = `Este agendamento já foi pago via ${paidOtherMethod}. Nenhuma cobrança de Google Pay foi feita.`;
          throw err;
        }
        const snapshotPrice = Number(booking.price) > 0 ? Number(booking.price) : proc.price;
        const amountCents = calculatePixAmountCents(snapshotPrice);
        const notificationUrl = String(pixEnv.PAGBANK_WEBHOOK_URL || "").trim();
        const created = await googlePayCreateFn({
          referenceId,
          customerName: clientName,
          customerEmail: clientEmail,
          customerTaxId: clientTaxId,
          itemName: `${proc.name} - Atelier Cílios`,
          amountCents,
          credential,
          notificationUrls: notificationUrl ? [notificationUrl] : undefined,
        });
        const sanitized = sanitizeGooglePayOrder(created);
        if (!sanitized || !sanitized.orderId || !sanitized.status) {
          throw new Error("Resposta de Google Pay inválida do PagBank.");
        }
        const record = {
          referenceId,
          environment: pagbankEnvironment,
          bookingEventId,
          procId: proc.id,
          orderId: sanitized.orderId,
          status: sanitized.status,
          amountCents,
          originalAmountCents: Math.round(snapshotPrice * 100),
          discountPercent: PIX_DISCOUNT_PERCENT,
          installments: 1,
          methodType: sanitized.methodType || "CREDIT_CARD",
          walletType: "GOOGLE_PAY",
          brand: sanitized.brand || "",
          lastDigits: sanitized.lastDigits || "",
          paymentState: googlePayPaymentState(sanitized.status),
          createdAt: new Date(now).toISOString(),
          updatedAt: new Date(now).toISOString(),
        };
        const stored = await googlePayStore.create(record);
        return { record: stored.record || record, duplicate: !stored.created };
      })();
      const inFlightPromise = createPromise.then((result) => result.record);
      inFlightPromise.catch(() => {});
      googlePayInFlight.set(inFlightKey, inFlightPromise);
      try {
        const { record, duplicate } = await createPromise;
        await followUpPaidBooking(record, "google_pay", googlePayStore);
        return sendJson(req, res, duplicate ? 200 : 201, {
          ok: true,
          duplicate,
          order: publicGooglePayOrder(record),
        });
      } catch (err) {
        // Nunca logar a credencial do Google Pay, CPF ou e-mail.
        console.error(`Erro ao criar pedido Google Pay (${pagbankEnvironment}):`, err && err.message ? err.message : err);
        if (!err.status || err.status >= 500) {
          void alerter.report("google_pay_create_failed", { status: err.status });
        }
        return sendJson(req, res, err.status || 502, {
          ok: false,
          error: err.publicError
            || "Não foi possível processar o Google Pay no momento. Sua reserva segue válida para pagamento no salão.",
        });
      } finally {
        googlePayInFlight.delete(inFlightKey);
      }
    }

    if (req.method === "GET" && pathname.startsWith("/pagbank/google-pay/orders/")) {
      const limit = googlePayStatusLimiter(clientIp, nowFn());
      if (!limit.allowed) {
        return sendJson(req, res, 429, { ok: false, error: "Muitas consultas em sequência. Aguarde alguns instantes." }, {
          "Retry-After": String(limit.retryAfterSec),
        });
      }
      if (!googlePayEnabled) {
        return sendJson(req, res, 403, { ok: false, error: "Pagamento com Google Pay ainda não está habilitado." });
      }
      if (!googlePayStore) {
        return sendJson(req, res, 503, { ok: false, error: "Pagamento com Google Pay indisponível no momento." });
      }
      let orderId;
      try {
        orderId = decodeURIComponent(pathname.slice("/pagbank/google-pay/orders/".length));
      } catch {
        return sendJson(req, res, 400, { ok: false, error: "Identificador de pedido Google Pay inválido." });
      }
      if (!ORDER_ID_PATTERN.test(orderId)) {
        return sendJson(req, res, 400, { ok: false, error: "Identificador de pedido Google Pay inválido." });
      }
      try {
        // Polling sanitizado, estado sempre reconfirmado na API.
        const sanitized = sanitizeGooglePayOrder(await googlePayGetFn(orderId));
        if (!sanitized || sanitized.orderId !== orderId) {
          return sendJson(req, res, 502, { ok: false, error: "Não foi possível consultar o status do Google Pay." });
        }
        let record = sanitized.referenceId
          ? await googlePayStore.getByReference(sanitized.referenceId)
          : null;
        if (!record) record = await googlePayStore.getByOrderId(orderId);
        if (record) {
          record = await syncGooglePayRecordStatus(record, sanitized);
          await followUpPaidBooking(record, "google_pay", googlePayStore);
          return sendJson(req, res, 200, { ok: true, order: publicGooglePayOrder(record) });
        }
        return sendJson(req, res, 200, { ok: true, order: publicGooglePayOrder(sanitized) });
      } catch (err) {
        console.error(`Erro ao consultar pedido Google Pay (${pagbankEnvironment}):`, err && err.message ? err.message : err);
        return sendJson(req, res, 502, { ok: false, error: "Não foi possível consultar o status do Google Pay." });
      }
    }

    // Reconciliação interna de pagamentos pendentes: chamada por
    // scheduler (Cloud Scheduler) com segredo próprio no header.
    // Fail-closed: sem PAYMENT_RECONCILE_SECRET responde 503 e nada é
    // varrido; segredo errado responde 401. A resposta traz só
    // contagens sanitizadas — nenhum dado de pedido ou cliente.
    if (req.method === "POST" && pathname === "/internal/reconcile-payments") {
      req.resume(); // corpo (se houver) é ignorado; drena para não travar o socket
      const secret = paymentReconcileSecret();
      if (!secret) {
        return sendJson(req, res, 503, { ok: false, error: "Reconciliação de pagamentos não configurada." });
      }
      if (!timingSafeSecretEqual(req.headers["x-reconcile-secret"], secret)) {
        return sendJson(req, res, 401, { ok: false, error: "Não autorizado." });
      }
      const limit = reconcileLimiter(clientIp, nowFn());
      if (!limit.allowed) {
        return sendJson(req, res, 429, { ok: false, error: "Muitas reconciliações em sequência." }, {
          "Retry-After": String(limit.retryAfterSec),
        });
      }
      try {
        const reconcile = await reconcilePendingPayments();
        return sendJson(req, res, 200, { ok: true, reconcile });
      } catch (err) {
        console.error("Erro na reconciliação de pagamentos:", err && err.message ? err.message : err);
        void alerter.report("payment_reconcile_failed", { status: err && err.status });
        return sendJson(req, res, 502, { ok: false, error: "Não foi possível reconciliar os pagamentos pendentes." });
      }
    }

    if (pathname === "/whatsapp/webhook" && (req.method === "GET" || req.method === "POST")) {
      if (req.method === "GET") {
        const limit = whatsappWebhookVerifyLimiter(clientIp, nowFn());
        if (!limit.allowed) {
          return sendJson(req, res, 429, { ok: false, error: "Muitas notificações em sequência." }, {
            "Retry-After": String(limit.retryAfterSec),
          });
        }
        const verification = verifyWebhookChallenge(url.searchParams, whatsappWebhookEnv);
        if (!verification.ok) {
          return sendJson(req, res, verification.status, { ok: false, error: verification.error });
        }
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end(verification.challenge);
      }
      // Fail-closed antes de ler o corpo: sem app secret, nada é
      // processado e nenhum byte do payload é consumido.
      if (!String(whatsappWebhookEnv.META_APP_SECRET || "")) {
        return sendJson(req, res, 503, { ok: false, error: "Webhook do WhatsApp não configurado." });
      }
      let rawBody;
      try {
        rawBody = await readRawBodyBuffer(req);
      } catch {
        return sendJson(req, res, 400, { ok: false, error: "Payload inválido." });
      }
      const signature = verifyWebhookSignature(
        rawBody, req.headers["x-hub-signature-256"], whatsappWebhookEnv
      );
      if (signature === "not_configured") {
        return sendJson(req, res, 503, { ok: false, error: "Webhook do WhatsApp não configurado." });
      }
      if (signature !== "valid") {
        console.warn("Webhook WhatsApp recusado: assinatura inválida.");
        return sendJson(req, res, 401, { ok: false, error: "Assinatura inválida." });
      }
      let payload;
      try {
        payload = JSON.parse(rawBody.toString("utf8"));
      } catch {
        return sendJson(req, res, 400, { ok: false, error: "JSON inválido." });
      }
      // Statuses (entregue/lido) e outros campos: 200 sem processar e
      // sem consumir o limite, que vale só para mensagens reais já
      // autenticadas. Assim, picos de status da Meta nem atacantes
      // sem assinatura válida esgotam a cota dos comandos.
      if (extractIncomingMessages(payload).length === 0) {
        return sendJson(req, res, 200, { ok: true, processed: 0, duplicates: 0, ignored: 0 });
      }
      const limit = whatsappWebhookLimiter(clientIp, nowFn());
      if (!limit.allowed) {
        return sendJson(req, res, 429, { ok: false, error: "Muitas notificações em sequência." }, {
          "Retry-After": String(limit.retryAfterSec),
        });
      }
      // Responde 200 mesmo se a resposta à profissional falhar (o erro
      // fica no log): erro aqui faria a Meta reentregar em cascata, e a
      // deduplicação por id da mensagem protege o reprocessamento.
      const results = await whatsappWebhookProcessor.processPayload(payload);
      return sendJson(req, res, 200, {
        ok: true,
        processed: results.filter((item) => item.status === "processed").length,
        duplicates: results.filter((item) => item.status === "duplicate").length,
        ignored: results.filter((item) => item.status.startsWith("ignored")).length,
      });
    }

    if (req.method === "GET" && pathname === "/catalog") {
      const limit = catalogLimiter(clientIp, nowFn());
      if (!limit.allowed) {
        return sendJson(req, res, 429, { error: "Muitas consultas em sequência. Aguarde alguns instantes." }, {
          "Retry-After": String(limit.retryAfterSec),
        });
      }
      const { procedures, source } = await catalogService.getCatalog();
      return sendJson(req, res, 200, { ok: true, source, procedures }, {
        "Cache-Control": "public, max-age=30",
      });
    }

    if (req.method === "GET" && pathname === "/freebusy") {
      const limit = freebusyLimiter(clientIp, nowFn());
      if (!limit.allowed) {
        return sendJson(req, res, 429, { error: "Muitas consultas em sequência. Aguarde alguns instantes." }, {
          "Retry-After": String(limit.retryAfterSec),
        });
      }

      const date = url.searchParams.get("date");
      if (!parseValidDateIso(date)) {
        return sendJson(req, res, 400, { error: "Parâmetro 'date' inválido. Use YYYY-MM-DD." });
      }

      try {
        const client = await auth.getClient();
        const { token } = await client.getAccessToken();
        const busy = await queryFreeBusy(date, token, fetchImpl);
        return sendJson(req, res, 200, { date, calendarId: CALENDAR_ID, busy });
      } catch (err) {
        if (err.status) {
          if (err.status >= 500 || err.status === 403) {
            void alerter.report("calendar_freebusy_failed", { status: err.status });
          }
          return sendJson(req, res, err.status, { error: err.message, details: err.details });
        }
        console.error("Erro ao consultar agenda:", err);
        void alerter.report("calendar_freebusy_failed", { status: err.status });
        return sendJson(req, res, 500, { error: "Erro interno ao consultar agenda" });
      }
    }

    if (req.method === "POST" && pathname === "/book") {
      const limit = bookLimiter(clientIp, nowFn());
      if (!limit.allowed) {
        return sendJson(req, res, 429, { error: "Muitas tentativas de agendamento. Aguarde alguns instantes." }, {
          "Retry-After": String(limit.retryAfterSec),
        });
      }

      let rawData;
      try {
        rawData = await readJsonBody(req);
      } catch (err) {
        return sendJson(req, res, 400, { error: err.message || "Payload inválido." });
      }

      const { procedures: catalogProcedures } = await catalogService.getCatalog();
      const validation = validateAndResolveBooking(rawData, nowFn(), catalogMap(catalogProcedures));
      if (!validation.ok) {
        return sendJson(req, res, validation.status, { error: validation.error });
      }

      const { booking } = validation;
      const now = nowFn();
      const cached = completedRequests.get(booking.requestId);
      if (cached && now < cached.expiresAt) {
        if (cached.requestHash !== booking.requestHash) {
          return sendJson(req, res, 409, { error: "Identificador de solicitação já utilizado para outro agendamento." });
        }
        return sendJson(req, res, 200, cached.payload);
      }
      if (inFlightRequests.has(booking.requestId)) {
        const inFlightHash = inFlightRequests.get(booking.requestId);
        const msg = inFlightHash !== booking.requestHash
          ? "Identificador de solicitação já utilizado para outro agendamento."
          : "Esta solicitação já está sendo processada.";
        return sendJson(req, res, 409, { error: msg });
      }

      inFlightRequests.set(booking.requestId, booking.requestHash);
      try {
        const client = await auth.getClient();
        const { token } = await client.getAccessToken();

        const busyIntervals = await queryFreeBusy(booking.dateIso, token, fetchImpl);
        if (hasBusyOverlap(booking.start, booking.end, busyIntervals)) {
          return sendJson(req, res, 409, { error: "Horário indisponível. Escolha outro horário." });
        }

        const intakeSensitivityLabels = {
          yes: "Sim",
          no: "Não",
        };
        const intakeRemovalLabels = { yes: "Sim", no: "Não" };
        const intakeNotes = booking.intakeNotes.replace(/\s+/g, " ").trim() || "nenhuma";
        const eventRes = await fetchImpl(
          `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(CALENDAR_ID)}/events`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              summary: `${booking.procName} - ${booking.clientName}`,
              location: STUDIO_ADDRESS,
              description: `Procedimento: ${booking.procName} (${booking.procId})
Cliente: ${booking.clientName}
WhatsApp: ${booking.clientPhone}
Valor: ${booking.priceFormatted}
Pagamento: ${["pix_advance", "mercadopago_pix_advance"].includes(booking.paymentIntent)
                ? `reserva feita; pagamento antecipado no Pix pendente/aguardando confirmação com 5% de desconto; se não confirmar, valor cheio ${booking.priceFormatted}, sem cancelamento automático (conversar no WhatsApp)`
                : booking.paymentIntent === "card_advance"
                  ? `reserva feita; pagamento antecipado no cartão pendente/aguardando aprovação com 5% de desconto; se não aprovar, valor cheio ${booking.priceFormatted}, sem cancelamento automático (conversar no WhatsApp)`
                  : booking.paymentIntent === "google_pay_advance"
                    ? `reserva feita; pagamento antecipado no Google Pay pendente/aguardando confirmação com 5% de desconto; se não confirmar, valor cheio ${booking.priceFormatted}, sem cancelamento automático (conversar no WhatsApp)`
                  : booking.paymentIntent === "salon"
                  ? `no salão, valor cheio ${booking.priceFormatted}`
                  : "não informado"}
Intake mínimo:
Sensibilidade/alergia conhecida: ${intakeSensitivityLabels[booking.intakeSensitivity] || "Não informado"}
Remoção de extensão: ${intakeRemovalLabels[booking.intakeRemoval] || "Não"}
Observações: ${intakeNotes}
Uso: preparo do atendimento. Dados sensíveis e observações são restritos à agenda da profissional.`,
              start: { dateTime: booking.start.toISOString(), timeZone: TIME_ZONE },
              end: { dateTime: booking.end.toISOString(), timeZone: TIME_ZONE },
            }),
          }
        );

        if (!eventRes.ok) {
          const errorText = await eventRes.text();
          console.error("Erro ao criar evento:", eventRes.status, errorText);
          if (eventRes.status === 409 || eventRes.status === 412) {
            return sendJson(req, res, 409, { error: "Horário indisponível. Escolha outro horário." });
          }
          void alerter.report("calendar_create_failed", { status: eventRes.status });
          return sendJson(req, res, eventRes.status, { error: "Erro ao criar evento no Google Agenda." });
        }

        const created = await eventRes.json();
        // Falha na notificação à profissional nunca desfaz o agendamento.
        let notifications;
        try {
          notifications = await sendProfessionalWhatsAppNotification(booking, fetchImpl);
        } catch (error) {
          console.error("Erro inesperado na notificação:", error);
          notifications = [{ channel: "whatsapp", status: "failed" }];
        }
        // Falha silenciosa clássica (#61): evento criado, aviso não
        // chegou. Alerta sem dado da cliente; agendamento intacto.
        const failedNotification = notifications.find(
          (item) => item.status === "failed" || item.status === "not_configured"
        );
        if (failedNotification) {
          void alerter.report("whatsapp_notification_failed", {
            status: failedNotification.httpStatus,
          });
        }

        const responsePayload = {
          ok: true,
          eventId: created.id,
          htmlLink: created.htmlLink,
          // httpStatus é detalhe interno do alerta (#61), fora da API.
          notifications: notifications.map(({ httpStatus, ...item }) => item),
          paymentIntent: booking.paymentIntent || null,
          paymentState: ["pix_advance", "mercadopago_pix_advance", "card_advance", "google_pay_advance"].includes(booking.paymentIntent)
            ? "awaiting_payment" : "pay_at_salon_full_price",
          priceFormatted: booking.priceFormatted,
        };
        completedRequests.set(booking.requestId, {
          payload: responsePayload,
          requestHash: booking.requestHash,
          expiresAt: nowFn() + IDEMPOTENCY_TTL_MS,
        });
        if (completedRequests.size > 500) {
          for (const [k, v] of completedRequests.entries()) {
            if (nowFn() >= v.expiresAt) completedRequests.delete(k);
          }
        }

        return sendJson(req, res, 201, responsePayload);
      } catch (err) {
        if (err.status) {
          // Revisão Gemini (#61): freeBusy falhando dentro do /book
          // (403 sem acesso ou 5xx) também é falha silenciosa — a
          // cliente só vê o erro, ninguém fica sabendo. Mesmo alerta
          // do GET /freebusy, antes de responder.
          if (err.status >= 500 || err.status === 403) {
            void alerter.report("calendar_freebusy_failed", { status: err.status });
          }
          return sendJson(req, res, err.status, { error: err.message, details: err.details });
        }
        console.error("Erro interno ao agendar:", err);
        void alerter.report("booking_internal_error", { status: err.status });
        return sendJson(req, res, 500, { error: "Erro interno ao agendar." });
      } finally {
        inFlightRequests.delete(booking.requestId);
      }
    }

    return sendJson(req, res, 404, { error: "Rota não encontrada." });
  });
  // Exposto para teste/uso interno; o caminho de produção é o
  // endpoint protegido POST /internal/reconcile-payments.
  server.reconcilePendingPayments = reconcilePendingPayments;
  return server;
}

if (require.main === module) {
  const port = process.env.PORT || 8080;
  const server = createAppServer();
  server.listen(port, () => console.log(`API rodando na porta ${port}`));
}

module.exports = {
  PAYMENT_RECONCILE_WINDOW_MS,
  PIX_DISCOUNT_PERCENT,
  PIX_PAYMENT_WINDOW_MS,
  PROCEDURES_CATALOG,
  calculatePixAmountCents,
  createAppServer,
  createCalendarScheduleBlocks,
  isValidCpf,
  pixReferenceId,
  pixPaymentState,
  cardReferenceId,
  cardPaymentState,
  googlePayReferenceId,
  googlePayPaymentState,
  mercadoPagoPixReferenceId,
  createRateLimiter,
  getAllowedOrigins,
  hasBusyOverlap,
  parseValidDateIso,
  validateAndResolveBooking,
  getBookingRules,
};
