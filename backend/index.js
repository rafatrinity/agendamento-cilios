const http = require("http");
const crypto = require("crypto");
const {
  MERCADOPAGO_ORDER_ID_PATTERN,
  createMercadoPagoClient,
  getMercadoPagoConfig,
  normalizeMercadoPagoDeviceId,
  sanitizeMercadoPagoCardOrder,
  sanitizeMercadoPagoGooglePayOrder,
  sanitizeMercadoPagoPixOrder,
  summarizeMercadoPagoWebhook,
  verifyMercadoPagoWebhookSignature,
} = require("./mercadopago");
const { createAlerter, withTransientRetry } = require("./alerts");
const {
  createConfiguredMercadoPagoCardStore,
  createConfiguredMercadoPagoGooglePayStore,
  createConfiguredMercadoPagoPixStore,
} = require("./pix-store");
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
const PRODUCTION_CALENDAR_ID = "5c8714c84c638cf37e3879178c4837c0d911431ff6ec11b02c9d59acad1b9a3d@group.calendar.google.com";
// Homologação (#98): com APP_ENVIRONMENT=homologacao o serviço nunca
// agenda no Calendar real nem notifica os destinatários padrão, e
// Mercado Pago em produção é recusado. Sem Calendar de teste válido
// o Calendar fica vazio e toda operação de agenda responde 503 —
// nunca há fallback para o Calendar de produção.
function isHomologationEnv(env = process.env) {
  return String(env.APP_ENVIRONMENT || "").trim().toLowerCase() === "homologacao";
}
function resolveCalendarId(env = process.env) {
  const calendarId = String(env.CALENDAR_ID || "").trim();
  if (isHomologationEnv(env)) {
    return calendarId && calendarId !== PRODUCTION_CALENDAR_ID ? calendarId : "";
  }
  return calendarId || PRODUCTION_CALENDAR_ID;
}
const CALENDAR_ID = resolveCalendarId();
const IS_HOMOLOGATION = isHomologationEnv();
// Prefixo visível em homologação (#98): WhatsApp e Calendar marcados
// para o Rafael identificar que não é agendamento real. Em produção
// é string vazia — nenhum texto muda.
function homologationPrefix(env = process.env) {
  return isHomologationEnv(env) ? "[HOMOLOGAÇÃO] " : "";
}
const HOMOLOGATION_PREFIX = homologationPrefix();
function newWhatsAppTemplatesEnabled(env = process.env) {
  return String(env.WHATSAPP_NEW_TEMPLATES_ENABLED || "").trim().toLowerCase() === "true";
}

function homologationBookingBlocked(env = process.env) {
  return isHomologationEnv(env) && !resolveCalendarId(env);
}
function homologationMercadoPagoBlocked(env = process.env) {
  if (!isHomologationEnv(env)) return false;
  return String(env.MERCADOPAGO_ENVIRONMENT || "").trim().toLowerCase() === "production"
    || String(env.MERCADOPAGO_PRODUCTION_ENABLED || "").trim().toLowerCase() === "true";
}
const STUDIO_ADDRESS = process.env.STUDIO_ADDRESS || "RG Mall - Engenho do Mato, Região Oceânica, Niterói - RJ";
const TIME_ZONE = "America/Sao_Paulo";
const OPEN_MINUTES = 8 * 60; // 08:00
const LAST_START_MINUTES = 18 * 60; // 18:00
const CLOSE_MINUTES = 21 * 60; // 21:00, limite de término
const ALLOWED_START_TIMES = new Set(["08:00", "10:00", "12:00", "14:00", "16:00", "18:00"]);

function isRemovalOnlyProcedure(proc) {
  return /remo[cç][aã]o/i.test(`${proc?.id || ""} ${proc?.name || ""}`);
}

function getRemovalAddon(catalog, proc, intakeRemoval) {
  if (intakeRemoval !== "yes" || isRemovalOnlyProcedure(proc)) return { price: 0, durationMin: 0 };
  const removal = catalog?.remocao;
  return {
    price: Number(removal?.price) > 0 ? Number(removal.price) : 30,
    durationMin: Number(removal?.durationMin) > 0 ? Number(removal.durationMin) : 30,
  };
}
function getEffectiveDurationMin(proc, intakeRemoval, catalog = PROCEDURES_CATALOG) {
  return Number(proc.durationMin) + getRemovalAddon(catalog, proc, intakeRemoval).durationMin;
}
function getEffectivePrice(proc, intakeRemoval, catalog = PROCEDURES_CATALOG) {
  return Number(proc.price) + getRemovalAddon(catalog, proc, intakeRemoval).price;
}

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

// Pix transparente Mercado Pago (issue #90): dados primeiro; clicar em pagar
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

// Regra de 2026-12-18: 5% de desconto só no Pix. Cartão e Google Pay
// cobram o preço cheio do procedimento.
function calculateFullAmountCents(priceReais) {
  return Math.round(Number(priceReais) * 100);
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

function pixPaymentState(status) {
  if (status === "PAID") return "paid_discount";
  if (["EXPIRED", "DECLINED", "CANCELED"].includes(status)) return "unpaid_full_price";
  return "awaiting_payment";
}

// Cartão/Google Pay: preço cheio, sem desconto — PAID não é
// "paid_discount".
function fullPricePaymentState(status) {
  if (status === "PAID") return "paid";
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

// Pix Mercado Pago (issue #90): referência determinística por
// agendamento, para retry/clique duplo nunca duplicar cobrança.
const PIX_MAX_ATTEMPTS = 5;
function mercadoPagoPixReferenceId(bookingEventId, attempt = 1) {
  const hash = crypto.createHash("sha256").update(String(bookingEventId)).digest("hex");
  return attempt <= 1 ? `mp90-${hash.slice(0, 32)}` : `mp90-${hash.slice(0, 32)}-${attempt}`;
}

function publicMercadoPagoPixOrder(record) {
  if (!record) return null;
  return { ...publicPixOrder(record), provider: "mercadopago" };
}

// Cartão Mercado Pago (#100): referência por tentativa, teto de
// tentativas após recusa. Token de uso único nunca é persistido.
const CARD_MAX_ATTEMPTS = 5;
function mercadoPagoCardReferenceId(bookingEventId, attempt) {
  const hash = crypto.createHash("sha256").update(String(bookingEventId)).digest("hex");
  return `mp100-${hash.slice(0, 32)}-${attempt}`;
}

function publicMercadoPagoCardOrder(record) {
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
    discountPercent: 0,
    paymentState: fullPricePaymentState(record.status),
    brand: record.brand || null,
    paymentType: record.paymentType || null,
    lastFourDigits: record.lastFourDigits || null,
    attempt: Number.isInteger(record.attempt) ? record.attempt : null,
    expiresAt: record.expiresAt || null,
    provider: "mercadopago",
  };
}

// Google Pay Mercado Pago (#101): referência por tentativa, teto de
// tentativas após recusa. Token nunca é persistido. Preço cheio.
const GOOGLE_PAY_MAX_ATTEMPTS = 5;
function mercadoPagoGooglePayReferenceId(bookingEventId, attempt) {
  const hash = crypto.createHash("sha256").update(String(bookingEventId)).digest("hex");
  return `mp101-${hash.slice(0, 32)}-${attempt}`;
}

function publicMercadoPagoGooglePayOrder(record) {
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
    discountPercent: 0,
    paymentState: fullPricePaymentState(record.status),
    brand: record.brand || null,
    paymentType: record.paymentType || null,
    lastFourDigits: record.lastFourDigits || null,
    attempt: Number.isInteger(record.attempt) ? record.attempt : null,
    expiresAt: record.expiresAt || null,
    provider: "mercadopago",
  };
}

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
// do WhatsApp); readRawBody mantém a versão string (webhook MP).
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

  const intakeRemoval = isRemovalOnlyProcedure(proc)
    ? "no"
    : ["yes", "no"].includes(String(data.intakeRemoval || "")) ? String(data.intakeRemoval) : "no";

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
  const durationMin = getEffectiveDurationMin(proc, intakeRemoval, catalog);
  const endMinutes = startMinutes + durationMin;
  if (!ALLOWED_START_TIMES.has(time)
    || startMinutes < OPEN_MINUTES
    || startMinutes > LAST_START_MINUTES
    || endMinutes > CLOSE_MINUTES) {
    return {
      ok: false,
      status: 400,
      error: "Horário indisponível. Escolha um início entre 08:00 e 18:00 nos horários oferecidos; o atendimento deve terminar até 21:00.",
    };
  }

  const start = new Date(`${dateIso}T${time}:00-03:00`);
  const end = new Date(start.getTime() + durationMin * 60000);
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
  const intakeNotes = String(data.intakeNotes || "").trim().slice(0, 300);
  const paymentIntent = ["mercadopago_pix_advance", "mercadopago_card_advance", "mercadopago_google_pay_advance", "salon"].includes(String(data.paymentIntent || ""))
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
      durationMin,
      basePrice: proc.price,
      removalAddonPrice: getRemovalAddon(catalog, proc, intakeRemoval).price,
      price: getEffectivePrice(proc, intakeRemoval, catalog),
      priceFormatted: formatBRL(getEffectivePrice(proc, intakeRemoval, catalog)),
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
  if (!CALENDAR_ID) {
    const err = new Error("Homologação sem Calendar de teste configurado.");
    err.status = 503;
    throw err;
  }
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
    : IS_HOMOLOGATION ? "" : "5521974527006,5521973844875";
  return [...new Set(
    String(rawRecipients)
      .split(",")
      .map((item) => item.replace(/\D/g, ""))
      .filter((item) => /^\d{12,15}$/.test(item))
  )];
}

async function sendWhatsAppTemplateToRecipients(templateName, components, fetchImpl = fetch) {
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
  const language = process.env.META_TEMPLATE_LANGUAGE || "pt_BR";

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
            type: "template",
            template: {
              name: templateName,
              language: { code: language },
              components,
            },
          }),
        }
      ));
      if (!response.ok) {
        const detail = await response.text();
        console.error(
          "Falha no envio de WhatsApp para profissional:",
          templateName, recipient, response.status, detail
        );
        return { channel: "whatsapp", recipient, status: "failed", httpStatus: response.status };
      }
      return { channel: "whatsapp", recipient, status: "sent" };
    } catch (error) {
      console.error("Erro no envio de WhatsApp para profissional:", templateName, recipient, error);
      return { channel: "whatsapp", recipient, status: "failed" };
    }
  }));
}

/**
 * Notificação exclusiva à profissional (nunca à cliente): template
 * notificacao_profissional para os números configurados, com link wa.me
 * e saudação pré-preenchida para ela confirmar com a cliente.
 * @deprecated Envio legado (#146): será removido após aprovação dos
 * novos templates UTILITY pela Meta e virada da flag.
 */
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
  const paymentNote = booking.paymentIntent === "mercadopago_pix_advance"
    ? `Pagamento: reserva feita; pagamento antecipado no Pix pendente/aguardando confirmação (5% de desconto se confirmar; se não confirmar, valor cheio ${booking.priceFormatted}; sem cancelamento automático)`
    : booking.paymentIntent === "mercadopago_card_advance"
      ? `Pagamento: reserva feita; pagamento antecipado no cartão pendente/aguardando confirmação (valor cheio ${booking.priceFormatted}, sem desconto; se não confirmar, paga no salão; sem cancelamento automático)`
    : booking.paymentIntent === "mercadopago_google_pay_advance"
      ? `Pagamento: reserva feita; pagamento antecipado no Google Pay pendente/aguardando confirmação (valor cheio ${booking.priceFormatted}, sem desconto; se não confirmar, paga no salão; sem cancelamento automático)`
    : booking.paymentIntent === "salon"
      ? `Pagamento: no salão, valor cheio ${booking.priceFormatted}`
      : "";
  const notes = [collapseTemplateWhitespace(booking.intakeNotes), paymentNote]
    .filter(Boolean).join(" | ") || "Sem observações";
  const greeting = encodeURIComponent(
    `Oi, ${clientName}! Aqui é a Amanda, do Atelier Cílios ✨ Posso confirmar seu agendamento? 😊`
  );
  const parameters = [
    `${HOMOLOGATION_PREFIX}${clientName}`,
    collapseTemplateWhitespace(booking.procName),
    formatDateBR(booking.dateIso),
    collapseTemplateWhitespace(booking.time),
    formatWhatsAppNumber(booking.clientPhone),
    notes,
    greeting,
  ].map((text) => ({ type: "text", text: String(text) }));

  return sendWhatsAppTemplateToRecipients(templateName, [{ type: "body", parameters }], fetchImpl);
}

async function sendNewBookingWhatsAppTemplate(booking, fetchImpl = fetch) {
  if (!booking.eventHtmlLink || typeof booking.eventHtmlLink !== "string"
    || !booking.eventHtmlLink.startsWith("https://www.google.com/calendar/")) {
    console.warn("sendNewBookingWhatsAppTemplate: eventHtmlLink ausente ou sem prefixo esperado do Google Calendar; caindo para caminho antigo");
    return sendProfessionalWhatsAppNotification(booking, fetchImpl);
  }
  const suffix = booking.eventHtmlLink.slice("https://www.google.com/calendar/".length);
  const clientName = collapseTemplateWhitespace(booking.clientName);
  const procDisplay = collapseTemplateWhitespace(
    booking.procName + (booking.intakeRemoval === "yes" && booking.procId !== "remocao" ? " + Remoção" : "")
  );
  const dateFormatted = formatDateBR(booking.dateIso);
  const time = collapseTemplateWhitespace(booking.time);
  const intakeNotes = collapseTemplateWhitespace(booking.intakeNotes) || "Nenhuma";
  const clientPhone = formatWhatsAppNumber(booking.clientPhone);
  const greeting = `Oi, ${clientName}! Aqui é a Amanda (Atelier Cílios). Posso confirmar seu agendamento?`;
  const parameters = [
    `${HOMOLOGATION_PREFIX}${clientName}`,
    procDisplay,
    dateFormatted,
    time,
    intakeNotes,
    clientPhone,
    encodeURIComponent(greeting),
  ].map((text) => ({ type: "text", text: String(text) }));

  const components = [
    { type: "body", parameters },
    {
      type: "button",
      sub_type: "url",
      index: "0",
      parameters: [{ type: "text", text: suffix }],
    },
  ];

  return sendWhatsAppTemplateToRecipients("novo_agendamento_atelier", components, fetchImpl);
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
  function assertCalendarConfigured() {
    if (!calendarId) {
      const err = new Error("Homologação sem Calendar de teste configurado.");
      err.status = 503;
      throw err;
    }
  }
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
      assertCalendarConfigured();
      const events = await listEvents(nowMs, nowMs + 91 * 86_400_000, true);
      return events
        .filter((event) => event.status !== "cancelled")
        .map(toBlock)
        .filter((block) => block && Number.isFinite(block.startMin)
          && Number.isFinite(block.endMin))
        .sort((a, b) => `${a.dateIso}${a.startMin}`.localeCompare(`${b.dateIso}${b.startMin}`));
    },
    async create(block) {
      assertCalendarConfigured();
      const response = await call(base, {
        method: "POST",
        body: JSON.stringify({
          summary: `${HOMOLOGATION_PREFIX}Bloqueio pelo WhatsApp — sem atendimento`,
          description: `${HOMOLOGATION_PREFIX}Bloqueio de horário criado pelo comando do WhatsApp (#77). `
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
      assertCalendarConfigured();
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
      assertCalendarConfigured();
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
  // Reconciliação interna (POST /internal/reconcile-payments): segredo
  // próprio, fail-closed sem ele. Com o segredo configurado as stores
  // é criada mesmo com a flag de pagamento desligada, para um
  // pedido pendente nunca ficar órfão se a flag for desligada depois.
  const reconcileEnv = options.reconcileEnv || process.env;
  function paymentReconcileSecret() {
    if (typeof options.paymentReconcileSecret === "string") {
      return options.paymentReconcileSecret;
    }
    return String(reconcileEnv.PAYMENT_RECONCILE_SECRET || "");
  }
  const reconcileConfigured = Boolean(paymentReconcileSecret());
  // Pix Mercado Pago (#90): FAIL-CLOSED. Só habilita com flag própria
  // + ambiente explícito (test/production) + token do ambiente;
  // produção exige ainda MERCADOPAGO_PRODUCTION_ENABLED=true e token
  // separado (ver getMercadoPagoConfig). Função injetada em teste
  // conta como config válida. A condição efetiva (não a env crua)
  // decide inicializar a store: flag ligada sem config válida não
  // inicializa store à toa; reconciliação inicializa por conta
  // própria para pedido pendente nunca ficar órfão.
  const rawMpEnv = options.mercadopagoEnv || process.env;
  // Homologação nunca cobra de verdade: ambiente production ou
  // production_enabled ligado desligam todos os métodos (fail-closed).
  const mpEnv = homologationMercadoPagoBlocked({
    ...rawMpEnv,
    APP_ENVIRONMENT: rawMpEnv.APP_ENVIRONMENT ?? process.env.APP_ENVIRONMENT,
  }) ? {
      ...rawMpEnv,
      MERCADOPAGO_ENVIRONMENT: "blocked",
      MERCADOPAGO_PRODUCTION_ENABLED: "false",
      MERCADOPAGO_PIX_ENABLED: "false",
      MERCADOPAGO_CARD_ENABLED: "false",
      MERCADOPAGO_GOOGLE_PAY_ENABLED: "false",
      MERCADOPAGO_PRODUCTION_ACCESS_TOKEN: "",
      MERCADOPAGO_TEST_ACCESS_TOKEN: "",
    } : rawMpEnv;
  const mercadoPagoConfig = getMercadoPagoConfig(mpEnv);
  const mercadoPagoPixEnabled = (mercadoPagoConfig.configured
    || Boolean(options.mercadopagoPixCreateFn))
    && String(mpEnv.MERCADOPAGO_PIX_ENABLED || "").trim().toLowerCase() === "true";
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
  // Cartão Mercado Pago (#100): mesma disciplina fail-closed, flag
  // própria desligada por padrão. Store própria; inicializa também
  // com Pix/reconciliação para a guarda anti-dupla-cobrança enxergar
  // cartão já pago/pendente mesmo se a flag do cartão desligar.
  const mercadoPagoCardConfig = getMercadoPagoConfig(mpEnv, "MERCADOPAGO_CARD_ENABLED");
  const mercadoPagoCardEnabled = (mercadoPagoCardConfig.configured
    || Boolean(options.mercadopagoCardCreateFn))
    && String(mpEnv.MERCADOPAGO_CARD_ENABLED || "").trim().toLowerCase() === "true";
  let mercadoPagoCardStore = options.mercadopagoCardStore || null;
  let mercadoPagoCardStoreConfigError = null;
  if (!mercadoPagoCardStore
    && (mercadoPagoCardEnabled || mercadoPagoPixEnabled || reconcileConfigured)) {
    try {
      mercadoPagoCardStore = createConfiguredMercadoPagoCardStore(mpEnv, { fetchImpl });
    } catch (err) {
      mercadoPagoCardStoreConfigError = err;
    }
  }
  const mercadoPagoCardCreateLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: Number(options.mercadopagoCardCreateMaxPerMin || 10),
  });
  const mercadoPagoCardStatusLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: Number(options.mercadopagoCardStatusMaxPerMin || 60),
  });
  const mercadoPagoCardCreateFn = options.mercadopagoCardCreateFn
    || ((payload) => createMercadoPagoClient({
      fetchImpl, env: mpEnv, flagEnvName: "MERCADOPAGO_CARD_ENABLED",
    }).createCardOrder(payload));
  const mercadoPagoCardGetFn = options.mercadopagoCardGetFn
    || ((orderId) => createMercadoPagoClient({
      fetchImpl, env: mpEnv, flagEnvName: "MERCADOPAGO_CARD_ENABLED",
    }).getOrder(orderId));
  const mercadoPagoCardInFlight = new Map();
  // Google Pay Mercado Pago (#101): flag própria desligada por
  // padrão, fail-closed sem ambiente/token/store. Store própria;
  // inicializa também com Pix/cartão/reconciliação para a guarda
  // anti-dupla-cobrança enxergar os três métodos.
  const mercadoPagoGooglePayConfig = getMercadoPagoConfig(
    mpEnv, "MERCADOPAGO_GOOGLE_PAY_ENABLED"
  );
  const mercadoPagoGooglePayEnabled = (mercadoPagoGooglePayConfig.configured
    || Boolean(options.mercadopagoGooglePayCreateFn))
    && String(mpEnv.MERCADOPAGO_GOOGLE_PAY_ENABLED || "").trim().toLowerCase() === "true";
  let mercadoPagoGooglePayStore = options.mercadopagoGooglePayStore || null;
  let mercadoPagoGooglePayStoreConfigError = null;
  if (!mercadoPagoGooglePayStore
    && (mercadoPagoGooglePayEnabled || mercadoPagoPixEnabled
      || mercadoPagoCardEnabled || reconcileConfigured)) {
    try {
      mercadoPagoGooglePayStore = createConfiguredMercadoPagoGooglePayStore(
        mpEnv, { fetchImpl }
      );
    } catch (err) {
      mercadoPagoGooglePayStoreConfigError = err;
    }
  }
  const mercadoPagoGooglePayCreateLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: Number(options.mercadopagoGooglePayCreateMaxPerMin || 10),
  });
  const mercadoPagoGooglePayStatusLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: Number(options.mercadopagoGooglePayStatusMaxPerMin || 60),
  });
  const mercadoPagoGooglePayCreateFn = options.mercadopagoGooglePayCreateFn
    || ((payload) => createMercadoPagoClient({
      fetchImpl, env: mpEnv, flagEnvName: "MERCADOPAGO_GOOGLE_PAY_ENABLED",
    }).createGooglePayOrder(payload));
  const mercadoPagoGooglePayGetFn = options.mercadopagoGooglePayGetFn
    || ((orderId) => createMercadoPagoClient({
      fetchImpl, env: mpEnv, flagEnvName: "MERCADOPAGO_GOOGLE_PAY_ENABLED",
    }).getOrder(orderId));
  const mercadoPagoGooglePayInFlight = new Map();
  if (!mercadoPagoCardStore && mercadoPagoGooglePayEnabled) {
    try {
      mercadoPagoCardStore = createConfiguredMercadoPagoCardStore(mpEnv, { fetchImpl });
    } catch (err) {
      mercadoPagoCardStoreConfigError = mercadoPagoCardStoreConfigError || err;
    }
  }
  if (!mercadoPagoPixStore && (mercadoPagoCardEnabled || mercadoPagoGooglePayEnabled)) {
    try {
      mercadoPagoPixStore = createConfiguredMercadoPagoPixStore(mpEnv, { fetchImpl });
    } catch (err) {
      mercadoPagoPixStoreConfigError = mercadoPagoPixStoreConfigError || err;
    }
  }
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
    if (!CALENDAR_ID) {
      const err = new Error("Homologação sem Calendar de teste configurado.");
      err.status = 503;
      throw err;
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
    // Compatibilidade com eventos legados criados antes da issue #179.
    // Só resolve nomes exatos do catálogo; não confia em texto arbitrário.
    const procedureLine = /^(?:\[HOMOLOGAÇÃO\]\s*)?Procedimento:\s*(.+?)\s*$/m.exec(description);
    const legacyName = procedureLine
      ? procedureLine[1].replace(/\s*\+\s*Remoção\s*$/, "").trim()
      : "";
    const legacyProc = !match && legacyName
      ? Object.values(PROCEDURES_CATALOG).find((item) => item.name === legacyName)
      : null;
    const resolvedProcId = match ? match[1] : (legacyProc ? legacyProc.id : null);
    const priceMatch = /Valor:\s*R\$\s*([\d.]+(?:,\d{2})?)/.exec(description);
    const snapshotPrice = priceMatch
      ? Number(priceMatch[1].replace(/\./g, "").replace(",", "."))
      : NaN;
    const createdAtMs = Date.parse(event.created || "");
    return {
      procId: resolvedProcId,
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

  // Sync do Pix Mercado Pago (#90): expiração local pela janela,
  // guarda monotônica, nunca cancela.
  async function syncMercadoPagoPixRecordStatus(record, sanitized) {
    if (!record || !sanitized) return record;
    let status = sanitized.status || record.status;
    // Sem expiração só pelo relógio local: liberar outro método ou
    // desfecho exige terminal explícito do provedor.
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

  // Antes de liberar regeneração/outro método, WAITING vencido é
  // reconfirmado no Mercado Pago: pagamento no limite pode já estar
  // PAID remoto sem webhook/polling ter atualizado o registro local.
  async function refreshMercadoPagoPixRecord(record) {
    const expiresAtMs = Date.parse(record?.expiresAt || "");
    if (!record?.orderId) {
      const err = new Error("Registro Pix inconclusivo sem identificador.");
      err.status = 502;
      err.publicError = "Não foi possível confirmar o Pix anterior. Aguarde alguns instantes e tente de novo; não pague novamente.";
      throw err;
    }
    if (record.status === "PAID") return record;
    if (record.status === "WAITING" && Number.isFinite(expiresAtMs) && nowFn() <= expiresAtMs) {
      return record;
    }
    const sanitized = sanitizeMercadoPagoPixOrder(
      await mercadoPagoPixGetFn(record.orderId)
    );
    if (!sanitized || sanitized.orderId !== record.orderId
      || !["PAID", "EXPIRED", "CANCELED", "DECLINED"].includes(sanitized.status)) {
      const err = new Error("Reconfirmação Pix inconclusiva do Mercado Pago.");
      err.status = 502;
      err.publicError = "Não foi possível confirmar o Pix anterior. Aguarde alguns instantes e tente de novo; não pague novamente.";
      throw err;
    }
    return syncMercadoPagoPixRecordStatus(record, sanitized);
  }

  // Sync do cartão (#100): IN_ANALYSIS não expira pela janela local
  // (análise pode passar de 30 min; reconciliação/órfão decide).
  // WAITING vencido vira EXPIRED. Guarda monotônica igual à do Pix.
  async function syncMercadoPagoCardRecordStatus(record, sanitized) {
    if (!record || !sanitized) return record;
    let status = sanitized.status || record.status;
    const expiresAtMs = Date.parse(record.expiresAt || "");
    if (status === "WAITING" && Number.isFinite(expiresAtMs) && nowFn() > expiresAtMs) {
      status = "EXPIRED";
    }
    const brand = sanitized.brand || record.brand || null;
    const paymentType = sanitized.paymentType || record.paymentType || null;
    const lastFourDigits = sanitized.lastFourDigits || record.lastFourDigits || null;
    if (status === record.status
      && brand === (record.brand || null)
      && paymentType === (record.paymentType || null)
      && lastFourDigits === (record.lastFourDigits || null)) return record;
    if (isPaymentStatusRegression(record.status, status)) return record;
    const paymentState = fullPricePaymentState(status);
    const updated = await mercadoPagoCardStore.update(record.referenceId, {
      status,
      paymentState,
      brand: brand || "",
      paymentType: paymentType || "",
      lastFourDigits: lastFourDigits || "",
      updatedAt: new Date(nowFn()).toISOString(),
    });
    return updated || { ...record, status, paymentState, brand, paymentType, lastFourDigits };
  }

  // Anti-dupla-cobrança entre Pix e cartão (#100): reserva já paga
  // ou com cobrança pendente/em análise num método não gera cobrança
  // no outro. Retorna o registro bloqueante ou null.
  async function findBlockingCardRecord(bookingEventId) {
    if (!mercadoPagoCardStore) return null;
    for (let attempt = 1; attempt <= CARD_MAX_ATTEMPTS; attempt += 1) {
      const record = await mercadoPagoCardStore.getByReference(
        mercadoPagoCardReferenceId(bookingEventId, attempt)
      );
      if (record && ["PAID", "WAITING", "IN_ANALYSIS"].includes(record.status)) {
        return record;
      }
    }
    return null;
  }

  async function findBlockingPixRecord(bookingEventId) {
    if (!mercadoPagoPixStore) return null;
    for (let attempt = 1; attempt <= PIX_MAX_ATTEMPTS; attempt += 1) {
      const record = await mercadoPagoPixStore.getByReference(
        mercadoPagoPixReferenceId(bookingEventId, attempt)
      );
      if (!record) continue;
      const synced = await refreshMercadoPagoPixRecord(record);
      if (["PAID", "WAITING", "IN_ANALYSIS"].includes(synced.status)) return synced;
    }
    return null;
  }

  // Sync do Google Pay (#101): igual ao cartão; IN_ANALYSIS não
  // expira pela janela local, guarda monotônica, preço cheio.
  async function syncMercadoPagoGooglePayRecordStatus(record, sanitized) {
    if (!record || !sanitized) return record;
    let status = sanitized.status || record.status;
    const expiresAtMs = Date.parse(record.expiresAt || "");
    if (status === "WAITING" && Number.isFinite(expiresAtMs) && nowFn() > expiresAtMs) {
      status = "EXPIRED";
    }
    const brand = sanitized.brand || record.brand || null;
    const paymentType = sanitized.paymentType || record.paymentType || null;
    const lastFourDigits = sanitized.lastFourDigits || record.lastFourDigits || null;
    if (status === record.status
      && brand === (record.brand || null)
      && paymentType === (record.paymentType || null)
      && lastFourDigits === (record.lastFourDigits || null)) return record;
    if (isPaymentStatusRegression(record.status, status)) return record;
    const paymentState = fullPricePaymentState(status);
    const updated = await mercadoPagoGooglePayStore.update(record.referenceId, {
      status,
      paymentState,
      brand: brand || "",
      paymentType: paymentType || "",
      lastFourDigits: lastFourDigits || "",
      updatedAt: new Date(nowFn()).toISOString(),
    });
    return updated || { ...record, status, paymentState, brand, paymentType, lastFourDigits };
  }

  async function findBlockingGooglePayRecord(bookingEventId) {
    if (!mercadoPagoGooglePayStore) return null;
    for (let attempt = 1; attempt <= GOOGLE_PAY_MAX_ATTEMPTS; attempt += 1) {
      const record = await mercadoPagoGooglePayStore.getByReference(
        mercadoPagoGooglePayReferenceId(bookingEventId, attempt)
      );
      if (record && ["PAID", "WAITING", "IN_ANALYSIS"].includes(record.status)) {
        return record;
      }
    }
    return null;
  }

  // Acompanhamento de pagamento confirmado (#86): a 1ª notificação sai
  // na confirmação da reserva, antes do pagamento, dizendo apenas que o
  // pagamento antecipado está pendente/aguardando.
  // Quando o Pix vira PAID (criação, polling ou webhook
  // reconfirmado), o evento do Calendar é atualizado para PAGO e a
  // profissional recebe uma segunda mensagem dizendo que foi pago com
  // desconto. Dedupe durável no registro do pedido
  // (paidFollowUpClaimedAt/paidFollowUpSentAt): webhook + polling
  // repetidos geram uma única mensagem por reserva. Falha aqui gera
  // alerta (#61) e nunca quebra o pagamento nem a resposta à cliente.
  const paidFollowUpInFlight = new Map();
  const PAID_FOLLOW_UP_CLAIM_TTL_MS = 2 * 60_000;

  function parseCalendarEvent(event) {
    if (!event) return null;
    const description = String(event.description || "");
    const clientMatch = /Cliente:\s*(.+)/.exec(description);
    const procLineMatch = /^(?:\[HOMOLOGAÇÃO\]\s*)?Procedimento:\s*(.+)$/m.exec(description);
    let parsedProc = null;
    if (procLineMatch) {
      parsedProc = procLineMatch[1].replace(/\s*\([a-z0-9-]+\)\s*$/, "").trim();
    }
    const summaryMatch = /^(.+?)\s+-\s+(.+)$/.exec(String(event.summary || "").trim());
    const phoneMatch = /WhatsApp:\s*([0-9+() -]+)/i.exec(description)
      || /href=["']https:\/\/wa\.me\/(\d+)/i.exec(description);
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
    let procName = parsedProc || (summaryMatch
      ? summaryMatch[1].replace(/^\[HOMOLOGAÇÃO\]\s*/, "").trim() : null);
    // Evento legado: remoção só na linha do intake; explicitar no nome.
    if (procName && !procName.includes("+ Remoção")
      && /Remoção de extensão:\s*Sim/i.test(description)) {
      procName = `${procName} + Remoção`;
    }
    const paymentState = event.extendedProperties?.private?.paymentState || null;
    return {
      paymentState,
      alreadyPaid: ["paid", "paid_discount"].includes(paymentState)
        || description.includes("Pagamento: PAGO antecipado"),
      clientName: clientMatch ? clientMatch[1].trim()
        : (summaryMatch ? summaryMatch[2].trim() : null),
      procName,
      clientPhone: phoneMatch ? phoneMatch[1].replace(/\D/g, "") : null,
      dateIso,
      time,
      description,
      summary: event.summary,
    };
  }

  async function fetchCalendarEvent(eventId) {
    if (!CALENDAR_ID) {
      const err = new Error("Homologação sem Calendar de teste configurado.");
      err.status = 503;
      throw err;
    }
    const client = await auth.getClient();
    const { token } = await client.getAccessToken();
    const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(8_000) : undefined;
    const eventUrl = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(CALENDAR_ID)}`
      + `/events/${encodeURIComponent(eventId)}`;
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const getRes = await fetchImpl(eventUrl, { headers, signal });
    if (!getRes.ok) throw new Error(`Calendar get respondeu HTTP ${getRes.status}.`);
    const event = await getRes.json().catch(() => null);
    if (!event) throw new Error("Calendar get retornou evento inválido.");
    return event;
  }

  async function updateCalendarEventPaid(record, method) {
    const event = await fetchCalendarEvent(record.bookingEventId);
    const info = parseCalendarEvent(event);
    const description = String(event.description || "");
    const methodLabel = String(method || "").includes("card") ? "cartão"
      : String(method || "").includes("google_pay") ? "Google Pay" : "Pix";
    const hasDiscount = methodLabel === "Pix";
    const amountFormatted = formatBRL((record.amountCents || 0) / 100);
    const originalFormatted = Number.isFinite(record.originalAmountCents)
      ? formatBRL(record.originalAmountCents / 100) : null;
    const paidLine = hasDiscount
      ? `Pagamento: PAGO antecipado no Pix com ${PIX_DISCOUNT_PERCENT}% de desconto`
        + ` — ${amountFormatted}${originalFormatted ? ` (valor cheio ${originalFormatted})` : ""};`
        + " não cobrar de novo no salão"
      : `Pagamento: PAGO antecipado no ${methodLabel} — ${amountFormatted} (valor cheio, sem desconto);`
        + " não cobrar de novo no salão";
    const alreadyPaid = description.includes("Pagamento: PAGO antecipado")
      && ["paid_discount", "paid"].includes(
        event.extendedProperties?.private?.paymentState
      );
    if (!alreadyPaid) {
      let newDescription = /^Pagamento:.*$/m.test(description)
        ? description.replace(/^Pagamento:.*$/m, paidLine)
        : `${description}\n${paidLine}`.trim();
      if (newWhatsAppTemplatesEnabled() && formatWhatsAppNumber(info.clientPhone)) {
        const phone = formatWhatsAppNumber(info.clientPhone);
        const greetingPaid = `Oi, ${info.clientName || "cliente"}! Seu pagamento foi confirmado e seu horário no Atelier Cílios está reservado 💖✨ Nos vemos em ${info.dateIso ? formatDateBR(info.dateIso) : ""} às ${info.time || ""}!`;
        const paidLink = `<a href="https://wa.me/${phone}?text=${encodeURIComponent(greetingPaid)}">Avisar cliente: pagamento confirmado</a>`;
        const linkRegex = /<a\b[^>]*href=["']https:\/\/wa\.me\/[^"']*["'][^>]*>.*?<\/a>/i;
        if (linkRegex.test(newDescription)) {
          newDescription = newDescription.replace(linkRegex, paidLink);
        } else {
          newDescription = `${newDescription}\n${paidLink}`;
        }
      }
      const client = await auth.getClient();
      const { token } = await client.getAccessToken();
      const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(8_000) : undefined;
      const eventUrl = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(CALENDAR_ID)}`
        + `/events/${encodeURIComponent(record.bookingEventId)}`;
      const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
      const patchRes = await fetchImpl(eventUrl, {
        method: "PATCH",
        headers,
        signal,
        body: JSON.stringify({
          description: newDescription,
          extendedProperties: {
            private: {
              ...(event.extendedProperties?.private || {}),
              paymentState: hasDiscount ? "paid_discount" : "paid",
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
    if (newWhatsAppTemplatesEnabled()) {
      if (!info.clientName || !info.dateIso || !info.time || !info.clientPhone) {
        console.warn("sendPaidWhatsAppNotification: dados incompletos para template novo; caindo para texto livre legado", {
          hasClientName: Boolean(info.clientName),
          hasDateIso: Boolean(info.dateIso),
          hasTime: Boolean(info.time),
          hasClientPhone: Boolean(info.clientPhone),
        });
      } else {
        const clientName = collapseTemplateWhitespace(info.clientName);
        const procDisplay = collapseTemplateWhitespace(
          info.procName
          || PROCEDURES_CATALOG[record.procId]?.name
          || record.procId || "procedimento"
        );
        const dateFormatted = formatDateBR(info.dateIso);
        const time = collapseTemplateWhitespace(info.time);
        const methodLabelTemplate = String(method || "").includes("card") ? "Cartão"
          : String(method || "").includes("google_pay") ? "Google Pay" : "Pix";
        const amountFormatted = formatBRL((record.amountCents || 0) / 100);
        const phoneDigits55 = formatWhatsAppNumber(info.clientPhone);
        const greetingPaid = `Oi, ${clientName}! Seu pagamento foi confirmado e seu horário no Atelier Cílios está reservado 💖✨ Nos vemos em ${dateFormatted} às ${time}!`;
        const parameters = [
          `${HOMOLOGATION_PREFIX}${clientName}`,
          procDisplay,
          dateFormatted,
          time,
          methodLabelTemplate,
          amountFormatted,
          phoneDigits55,
          encodeURIComponent(greetingPaid),
        ].map((text) => ({ type: "text", text: String(text) }));

        return sendWhatsAppTemplateToRecipients(
          "pagamento_confirmado_atelier",
          [{ type: "body", parameters }],
          fetchImpl
        );
      }
    }

    /**
     * @deprecated Envio legado via texto livre (#146).
     * Será removido após aprovação dos novos templates UTILITY pela Meta.
     */
    const recipients = getProfessionalRecipients();
    const { META_ACCESS_TOKEN, META_PHONE_NUMBER_ID } = process.env;
    if (!recipients.length || !META_ACCESS_TOKEN || !META_PHONE_NUMBER_ID) {
      return recipients.map((to) => ({
        channel: "whatsapp", recipient: `***${to.slice(-4)}`, status: "not_configured",
      }));
    }
    const apiVersion = process.env.META_API_VERSION || "v27.0";
    const methodLabel = String(method || "").includes("card") ? "cartão"
      : String(method || "").includes("google_pay") ? "Google Pay" : "Pix";
    const procName = info.procName
      || PROCEDURES_CATALOG[record.procId]?.name
      || record.procId || "procedimento";
    const lines = [
      `${HOMOLOGATION_PREFIX}✅ Pagamento confirmado — Atelier Cílios`,
      `${info.clientName ? `${collapseTemplateWhitespace(info.clientName)} pagou` : "Cliente pagou"}`
        + (methodLabel === "Pix"
          ? ` antecipado no Pix com ${PIX_DISCOUNT_PERCENT}% de desconto.`
          : ` antecipado no ${methodLabel} pelo valor cheio (sem desconto).`),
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
          paymentState: String(method || "").includes("pix")
            ? "paid_discount" : "paid",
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

  const UNPAID_FOLLOW_UP_CLAIM_TTL_MS = 2 * 60_000;
  const unpaidFollowUpInFlight = new Map();
  async function followUpUnpaidBooking(record, method, store, counts) {
    if (!record || !record.bookingEventId || !store) return;
    // Trava em memória (mesmo padrão do paid): duas reconciliações no
    // mesmo processo não duplicam; entre instâncias, claim + recheck.
    const lockKey = record.bookingEventId;
    if (unpaidFollowUpInFlight.has(lockKey)) return unpaidFollowUpInFlight.get(lockKey);
    const promise = followUpUnpaidBookingInner(record, method, store, counts)
      .finally(() => unpaidFollowUpInFlight.delete(lockKey));
    unpaidFollowUpInFlight.set(lockKey, promise);
    return promise;
  }
  async function followUpUnpaidBookingInner(record, method, store, counts) {
    try {
      const fresh = (await store.getByReference(record.referenceId)) || record;
      if (fresh.status === "PAID" || fresh.unpaidFollowUpSentAt) return;
      const claimedAtMs = Date.parse(fresh.unpaidFollowUpClaimedAt || "");
      if (Number.isFinite(claimedAtMs) && nowFn() - claimedAtMs < UNPAID_FOLLOW_UP_CLAIM_TTL_MS) {
        return;
      }
      await store.update(record.referenceId, {
        unpaidFollowUpClaimedAt: new Date(nowFn()).toISOString(),
        updatedAt: new Date(nowFn()).toISOString(),
      });

      let event = null;
      let info = null;
      try {
        event = await fetchCalendarEvent(fresh.bookingEventId);
        info = parseCalendarEvent(event);
      } catch (err) {
        console.error("Erro ao ler evento do Calendar para follow-up pendente:", err && err.message ? err.message : err);
      }

      // Pagamento pode ter confirmado (webhook/reconciliação/manual)
      // entre a leitura do registro e agora: Calendar pago cancela o
      // aviso de pendente e nunca sobrescreve o link de pago.
      const recheck = (await store.getByReference(record.referenceId)) || fresh;
      if (recheck.status === "PAID" || info?.alreadyPaid) {
        await store.update(record.referenceId, {
          unpaidFollowUpClaimedAt: "",
          updatedAt: new Date(nowFn()).toISOString(),
        }).catch(() => {});
        return;
      }
      if (!info || !info.clientName || !info.dateIso || !info.time || !info.clientPhone) {
        console.error("Dados incompletos no Calendar para enviar follow-up pendente");
        void alerter.report("unpaid_notification_failed", { component: method });
        await store.update(record.referenceId, {
          unpaidFollowUpClaimedAt: "",
          updatedAt: new Date(nowFn()).toISOString(),
        }).catch(() => {});
        return;
      }

      const clientName = collapseTemplateWhitespace(info.clientName);
      const procDisplay = collapseTemplateWhitespace(
        info.procName
        || PROCEDURES_CATALOG[fresh.procId]?.name
        || fresh.procId || "procedimento"
      );
      const dateFormatted = formatDateBR(info.dateIso);
      const time = collapseTemplateWhitespace(info.time);
      const phoneDigits55 = formatWhatsAppNumber(info.clientPhone);
      const greetingPending = `Oi, ${clientName}! Seu horário de ${dateFormatted} às ${time} no Atelier Cílios continua reservado normalmente ✨ Caso prefira pagar antecipado no Pix, você garante 5% de desconto. Se quiser, me avisa que eu te envio o código 😊`;
      const parameters = [
        `${HOMOLOGATION_PREFIX}${clientName}`,
        procDisplay,
        dateFormatted,
        time,
        phoneDigits55,
        encodeURIComponent(greetingPending),
      ].map((text) => ({ type: "text", text: String(text) }));

      let results = [];
      try {
        results = await sendWhatsAppTemplateToRecipients(
          "pagamento_pendente_atelier",
          [{ type: "body", parameters }],
          fetchImpl
        );
      } catch (err) {
        console.error("Erro ao enviar template de pagamento pendente:", err);
      }
      const failed = results.find(
        (item) => item.status === "failed" || item.status === "not_configured"
      );
      if (failed || !results.length) {
        void alerter.report("unpaid_notification_failed", {
          component: method,
          status: failed ? failed.httpStatus : undefined,
        });
        await store.update(record.referenceId, {
          unpaidFollowUpClaimedAt: "",
          updatedAt: new Date(nowFn()).toISOString(),
        }).catch(() => {});
        return;
      }

      await store.update(record.referenceId, {
        unpaidFollowUpSentAt: new Date(nowFn()).toISOString(),
        updatedAt: new Date(nowFn()).toISOString(),
      });
      if (counts) counts.unpaidFollowUpSent += 1;

      try {
        const linkRegex = /<a\b[^>]*href=["']https:\/\/wa\.me\/[^"']*["'][^>]*>.*?<\/a>/i;
        const pendingLink = `<a href="https://wa.me/${phoneDigits55}?text=${encodeURIComponent(greetingPending)}">Chamar cliente: pagamento pendente</a>`;
        let newDescription = event.description || "";
        if (linkRegex.test(newDescription)) {
          newDescription = newDescription.replace(linkRegex, pendingLink);
        } else {
          newDescription = `${newDescription}\n${pendingLink}`;
        }
        const client = await auth.getClient();
        const { token } = await client.getAccessToken();
        const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
          ? AbortSignal.timeout(8_000) : undefined;
        const eventUrl = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(CALENDAR_ID)}`
          + `/events/${encodeURIComponent(fresh.bookingEventId)}`;
        await fetchImpl(eventUrl, {
          method: "PATCH",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ description: newDescription }),
          signal,
        });
      } catch (calErr) {
        console.error("Erro ao atualizar link de pagamento pendente no Calendar:", calErr && calErr.message ? calErr.message : calErr);
      }
    } catch (err) {
      console.error("Erro no follow-up de agendamento não pago:", err && err.message ? err.message : err);
      void alerter.report("unpaid_notification_failed", { component: method });
    }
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
    const paymentState = pixPaymentState("EXPIRED");
    const updated = await store.update(record.referenceId, {
      status: "EXPIRED",
      paymentState,
      reconcileOrphanedAt: new Date(nowFn()).toISOString(),
      updatedAt: new Date(nowFn()).toISOString(),
    });
    return updated || { ...record, status: "EXPIRED", paymentState };
  }

  async function reconcileMethod({ method, store, statuses, getFn, sanitize, sync, orderIdPattern = MERCADOPAGO_ORDER_ID_PATTERN }) {
    const counts = {
      checked: 0, updated: 0, paid: 0, expired: 0, errors: 0, skipped: 0,
      followUpRetried: 0, unpaidFollowUpSent: 0,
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
          if (newWhatsAppTemplatesEnabled() && synced && synced.bookingEventId && synced.status !== "PAID" && !synced.unpaidFollowUpSentAt) {
            const createdAtMs = Date.parse(synced.createdAt || "");
            const ageMs = now - createdAtMs;
            if (Number.isFinite(createdAtMs) && ageMs >= 30 * 60_000 && ageMs <= 6 * 60 * 60_000) {
              await followUpUnpaidBooking(synced, method, store, counts);
            }
          }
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
        const mercadoPagoPix = await reconcileMethod({
          method: "mercadopago_pix",
          store: mercadoPagoPixStore,
          statuses: ["WAITING"],
          getFn: mercadoPagoPixGetFn,
          sanitize: sanitizeMercadoPagoPixOrder,
          sync: syncMercadoPagoPixRecordStatus,
          orderIdPattern: MERCADOPAGO_ORDER_ID_PATTERN,
        });
        const mercadoPagoCard = await reconcileMethod({
          method: "mercadopago_card",
          store: mercadoPagoCardStore,
          statuses: ["WAITING", "IN_ANALYSIS"],
          getFn: mercadoPagoCardGetFn,
          sanitize: sanitizeMercadoPagoCardOrder,
          sync: syncMercadoPagoCardRecordStatus,
          orderIdPattern: MERCADOPAGO_ORDER_ID_PATTERN,
        });
        const mercadoPagoGooglePay = await reconcileMethod({
          method: "mercadopago_google_pay",
          store: mercadoPagoGooglePayStore,
          statuses: ["WAITING", "IN_ANALYSIS"],
          getFn: mercadoPagoGooglePayGetFn,
          sanitize: sanitizeMercadoPagoGooglePayOrder,
          sync: syncMercadoPagoGooglePayRecordStatus,
          orderIdPattern: MERCADOPAGO_ORDER_ID_PATTERN,
        });
        return {
          ...mercadoPagoPix, mercadoPagoPix, mercadoPagoCard, mercadoPagoGooglePay,
        };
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
    const pathname = url.pathname;
    const clientIp = getClientIp(req);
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
      const inFlightKey = mercadoPagoPixReferenceId(bookingEventId, 0);
      if (mercadoPagoPixInFlight.has(inFlightKey)) {
        try {
          const record = await mercadoPagoPixInFlight.get(inFlightKey);
          return sendJson(req, res, 200, { ok: true, duplicate: true, order: publicMercadoPagoPixOrder(record) });
        } catch {
          return sendJson(req, res, 502, { ok: false, error: "Não foi possível gerar a cobrança Pix no momento. Sua reserva segue válida para pagamento no salão." });
        }
      }
      const createPromise = (async () => {
        let attempt = 1;
        for (; attempt <= PIX_MAX_ATTEMPTS; attempt += 1) {
          const existing = await mercadoPagoPixStore.getByReference(
            mercadoPagoPixReferenceId(bookingEventId, attempt)
          );
          if (!existing) break;
          const synced = await refreshMercadoPagoPixRecord(existing);
          if (["PAID", "WAITING", "IN_ANALYSIS"].includes(synced.status)) {
            return { record: synced, duplicate: true };
          }
        }
        if (attempt > PIX_MAX_ATTEMPTS) {
          const err = new Error("Teto de tentativas Pix atingido.");
          err.status = 409;
          err.publicError = "Muitas tentativas de Pix para este agendamento. Sua reserva segue válida para pagamento no salão ou pelo WhatsApp.";
          throw err;
        }
        const referenceId = mercadoPagoPixReferenceId(bookingEventId, attempt);
        const blockingCard = await findBlockingCardRecord(bookingEventId);
        if (blockingCard) {
          const err = new Error("Reserva já tem pagamento no cartão.");
          err.status = 409;
          err.publicError = blockingCard.status === "PAID"
            ? "Este agendamento já foi pago antecipado no cartão."
            : "Já existe um pagamento no cartão em andamento para este agendamento.";
          throw err;
        }
        const blockingGooglePay = await findBlockingGooglePayRecord(bookingEventId);
        if (blockingGooglePay) {
          const err = new Error("Reserva já tem pagamento no Google Pay.");
          err.status = 409;
          err.publicError = blockingGooglePay.status === "PAID"
            ? "Este agendamento já foi pago antecipado no Google Pay."
            : "Já existe um pagamento no Google Pay em andamento para este agendamento.";
          throw err;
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
        // Primeira cobrança: janela desde a reserva. Regeneração após
        // expiração abre nova janela de 30 min (issue #119).
        const windowStartMs = attempt > 1
          ? now
          : (Number.isFinite(booking.createdAtMs) ? booking.createdAtMs : now);
        const expiresAtMs = windowStartMs + PIX_PAYMENT_WINDOW_MS;
        if (now >= expiresAtMs) {
          const err = new Error("Janela de pagamento com desconto expirada.");
          err.status = 410;
          err.publicError = "A janela de 30 minutos para pagar com desconto expirou. Sua reserva segue válida para pagamento normal no salão.";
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
      mercadoPagoPixInFlight.set(inFlightKey, inFlightPromise);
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
        mercadoPagoPixInFlight.delete(inFlightKey);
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
          if (!["PAID", "EXPIRED", "CANCELED", "DECLINED"].includes(sanitized.status)) {
            return sendJson(req, res, 200, {
              ok: true,
              order: publicMercadoPagoPixOrder({ ...record, ...sanitized, status: sanitized.status }),
            });
          }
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


    // Cartão transparente Mercado Pago (#100): token de uso único do
    // Brick/MercadoPago.js; dado bruto de cartão nunca chega aqui.
    // Preço cheio no servidor (5% só no Pix), janela de 30 min, nunca
    // cancela, anti-dupla-cobrança com o Pix, teto de tentativas.
    if (req.method === "POST" && pathname === "/mercadopago/card/orders") {
      const limit = mercadoPagoCardCreateLimiter(clientIp, nowFn());
      if (!limit.allowed) {
        return sendJson(req, res, 429, { ok: false, error: "Muitas tentativas em sequência. Aguarde alguns instantes." }, {
          "Retry-After": String(limit.retryAfterSec),
        });
      }
      if (!mercadoPagoCardEnabled) {
        return sendJson(req, res, 403, { ok: false, error: "Pagamento no cartão ainda não está habilitado." });
      }
      if (!mercadoPagoCardStore) {
        if (mercadoPagoCardStoreConfigError) {
          console.error("Store cartão Mercado Pago mal configurada:", mercadoPagoCardStoreConfigError.message);
        }
        return sendJson(req, res, 503, { ok: false, error: "Pagamento no cartão indisponível no momento. Sua reserva segue válida para pagamento no salão." });
      }
      let data;
      try {
        data = await readJsonBody(req);
      } catch (err) {
        return sendJson(req, res, 400, { ok: false, error: err.message || "Payload inválido." });
      }
      const bookingEventId = typeof data.bookingEventId === "string" ? data.bookingEventId.trim() : "";
      const procId = typeof data.procId === "string" ? data.procId.trim() : "";
      const { procedures: cardCatalogProcedures } = await catalogService.getCatalog();
      const proc = catalogMap(cardCatalogProcedures)[procId];
      const clientName = String(data.clientName || "").trim();
      const clientEmail = String(data.clientEmail || "").trim().toLowerCase();
      const clientTaxId = String(data.clientTaxId || "").replace(/\D/g, "");
      const cardToken = String(data.cardToken || "").trim();
      const paymentMethodId = String(data.paymentMethodId || "").trim().toLowerCase();
      const paymentType = String(data.paymentType || "").trim().toLowerCase();
      // Device ID do SDK (#143): opcional; inválido é ignorado,
      // nunca falha o pagamento e nunca é logado/persistido.
      const deviceId = normalizeMercadoPagoDeviceId(data.deviceId);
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
        return sendJson(req, res, 400, { ok: false, error: "Informe um e-mail válido para pagar no cartão." });
      }
      if (clientTaxId && !isValidCpf(clientTaxId)) {
        return sendJson(req, res, 400, { ok: false, error: "Informe um CPF válido para pagar no cartão." });
      }
      if (!/^[A-Za-z0-9_-]{8,128}$/.test(cardToken)
        || !/^[a-z0-9_]{2,32}$/.test(paymentMethodId)
        || paymentType !== "credit_card") {
        return sendJson(req, res, 400, { ok: false, error: "Dados do cartão incompletos. Confira e tente de novo." });
      }
      const inFlightKey = mercadoPagoCardReferenceId(bookingEventId, 0);
      if (mercadoPagoCardInFlight.has(inFlightKey)) {
        try {
          const record = await mercadoPagoCardInFlight.get(inFlightKey);
          return sendJson(req, res, 200, { ok: true, duplicate: true, order: publicMercadoPagoCardOrder(record) });
        } catch {
          return sendJson(req, res, 502, { ok: false, error: "Não foi possível processar o cartão no momento. Sua reserva segue válida para pagamento no salão." });
        }
      }
      const createPromise = (async () => {
        const blockingPix = await findBlockingPixRecord(bookingEventId);
        if (blockingPix) {
          const err = new Error("Reserva já tem pagamento no Pix.");
          err.status = 409;
          err.publicError = blockingPix.status === "PAID"
            ? "Este agendamento já foi pago antecipado no Pix com desconto."
            : "Já existe um Pix aguardando pagamento para este agendamento. Conclua ou aguarde ele expirar.";
          throw err;
        }
        const blockingGooglePay = await findBlockingGooglePayRecord(bookingEventId);
        if (blockingGooglePay) {
          const err = new Error("Reserva já tem pagamento no Google Pay.");
          err.status = 409;
          err.publicError = blockingGooglePay.status === "PAID"
            ? "Este agendamento já foi pago antecipado no Google Pay."
            : "Já existe um pagamento no Google Pay em andamento para este agendamento.";
          throw err;
        }
        // Tentativas anteriores: PAID/pendente bloqueia (duplicado),
        // recusada/expirada libera a próxima até o teto.
        let attempt = 1;
        for (; attempt <= CARD_MAX_ATTEMPTS; attempt += 1) {
          const existing = await mercadoPagoCardStore.getByReference(
            mercadoPagoCardReferenceId(bookingEventId, attempt)
          );
          if (!existing) break;
          if (["PAID", "WAITING", "IN_ANALYSIS"].includes(existing.status)) {
            const synced = await syncMercadoPagoCardRecordStatus(
              existing, { status: existing.status }
            );
            return { record: synced, duplicate: true };
          }
        }
        if (attempt > CARD_MAX_ATTEMPTS) {
          const err = new Error("Teto de tentativas de cartão atingido.");
          err.status = 409;
          err.publicError = "Muitas tentativas no cartão para este agendamento. Sua reserva segue válida para pagamento no salão ou pelo WhatsApp.";
          throw err;
        }
        const booking = await verifyPixBooking(bookingEventId);
        if (!booking) {
          const err = new Error("Agendamento não encontrado.");
          err.status = 404;
          err.publicError = "Agendamento não encontrado para pagar no cartão.";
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
          const err = new Error("Janela de pagamento antecipado expirada.");
          err.status = 410;
          err.publicError = "A janela de 30 minutos para pagar antecipado expirou. Sua reserva segue válida para pagamento normal no salão.";
          throw err;
        }
        const snapshotPrice = Number(booking.price) > 0 ? Number(booking.price) : proc.price;
        const amountCents = calculateFullAmountCents(snapshotPrice);
        const expiresAt = new Date(expiresAtMs).toISOString();
        const referenceId = mercadoPagoCardReferenceId(bookingEventId, attempt);
        const created = await mercadoPagoCardCreateFn({
          referenceId,
          customerName: clientName,
          customerEmail: clientEmail,
          customerTaxId: clientTaxId,
          itemName: `${proc.name} - Atelier Cílios`,
          amountCents,
          cardToken,
          paymentMethodId,
          paymentType: "credit_card",
          deviceId,
        });
        const sanitized = sanitizeMercadoPagoCardOrder(created);
        if (!sanitized || !sanitized.orderId) {
          throw new Error("Resposta de cartão inválida do Mercado Pago.");
        }
        // Log sanitizado (#143): só orderId e status (interno e
        // bruto do MP) para diagnosticar revisão manual/alto
        // risco. Nunca payer/e-mail/CPF/token/device.
        const rawPayment = created && created.transactions
          && Array.isArray(created.transactions.payments)
          ? created.transactions.payments[0]
          : null;
        console.info("Order de cartão Mercado Pago criada:", JSON.stringify({
          orderId: sanitized.orderId,
          status: sanitized.status || "WAITING",
          rawStatus: (rawPayment && rawPayment.status) || created.status || null,
          rawStatusDetail: (rawPayment && rawPayment.status_detail)
            || created.status_detail || null,
        }));
        const record = {
          referenceId,
          environment: mercadoPagoCardConfig.environment || "test",
          bookingEventId,
          procId: proc.id,
          orderId: sanitized.orderId,
          status: sanitized.status || "WAITING",
          amountCents,
          originalAmountCents: Math.round(snapshotPrice * 100),
          discountPercent: 0,
          paymentState: fullPricePaymentState(sanitized.status || "WAITING"),
          brand: sanitized.brand || paymentMethodId,
          paymentType: "credit_card",
          lastFourDigits: sanitized.lastFourDigits || "",
          attempt,
          expiresAt,
          createdAt: new Date(now).toISOString(),
          updatedAt: new Date(now).toISOString(),
        };
        const stored = await mercadoPagoCardStore.create(record);
        return { record: stored.record || record, duplicate: !stored.created };
      })();
      const inFlightPromise = createPromise.then((result) => result.record);
      inFlightPromise.catch(() => {});
      mercadoPagoCardInFlight.set(inFlightKey, inFlightPromise);
      try {
        const { record, duplicate } = await createPromise;
        await followUpPaidBooking(record, "mercadopago_card", mercadoPagoCardStore);
        // Recusa registrada (incl. 402 do MP, #143) responde 200
        // com a order DECLINED: frontend mostra a tela de
        // recusado e libera nova tentativa, sem erro genérico.
        return sendJson(req, res, duplicate || record.status === "DECLINED" ? 200 : 201, {
          ok: true,
          duplicate,
          order: publicMercadoPagoCardOrder(record),
        });
      } catch (err) {
        console.error("Erro ao criar pedido de cartão Mercado Pago:", err && err.message ? err.message : err);
        if (!err.status || err.status >= 500) {
          void alerter.report("mercadopago_card_create_failed", { status: err.status });
        }
        return sendJson(req, res, err.status || 502, {
          ok: false,
          error: err.publicError
            || "Não foi possível processar o cartão no momento. Sua reserva segue válida para pagamento no salão.",
        });
      } finally {
        mercadoPagoCardInFlight.delete(inFlightKey);
      }
    }

    if (req.method === "GET" && pathname.startsWith("/mercadopago/card/orders/")) {
      const limit = mercadoPagoCardStatusLimiter(clientIp, nowFn());
      if (!limit.allowed) {
        return sendJson(req, res, 429, { ok: false, error: "Muitas consultas em sequência. Aguarde alguns instantes." }, {
          "Retry-After": String(limit.retryAfterSec),
        });
      }
      if (!mercadoPagoCardEnabled) {
        return sendJson(req, res, 403, { ok: false, error: "Pagamento no cartão ainda não está habilitado." });
      }
      if (!mercadoPagoCardStore) {
        return sendJson(req, res, 503, { ok: false, error: "Pagamento no cartão indisponível no momento." });
      }
      let orderId;
      try {
        orderId = decodeURIComponent(pathname.slice("/mercadopago/card/orders/".length));
      } catch {
        return sendJson(req, res, 400, { ok: false, error: "Identificador de pedido de cartão inválido." });
      }
      if (!MERCADOPAGO_ORDER_ID_PATTERN.test(orderId)) {
        return sendJson(req, res, 400, { ok: false, error: "Identificador de pedido de cartão inválido." });
      }
      try {
        const sanitized = sanitizeMercadoPagoCardOrder(await mercadoPagoCardGetFn(orderId));
        if (!sanitized || sanitized.orderId !== orderId) {
          return sendJson(req, res, 502, { ok: false, error: "Não foi possível consultar o status do cartão." });
        }
        let record = sanitized.referenceId
          ? await mercadoPagoCardStore.getByReference(sanitized.referenceId)
          : null;
        if (!record) record = await mercadoPagoCardStore.getByOrderId(orderId);
        if (record) {
          record = await syncMercadoPagoCardRecordStatus(record, sanitized);
          await followUpPaidBooking(record, "mercadopago_card", mercadoPagoCardStore);
          return sendJson(req, res, 200, { ok: true, order: publicMercadoPagoCardOrder(record) });
        }
        return sendJson(req, res, 200, {
          ok: true,
          order: publicMercadoPagoCardOrder(sanitized),
        });
      } catch (err) {
        console.error("Erro ao consultar pedido de cartão Mercado Pago:", err && err.message ? err.message : err);
        return sendJson(req, res, 502, { ok: false, error: "Não foi possível consultar o status do cartão." });
      }
    }

    // Google Pay via Mercado Pago (#101): token gerado pelo SDK JS
    // a partir dos dados protegidos da carteira; credencial/token
    // nunca persistido nem logado. Preço cheio (5% só no Pix),
    // janela de 30 min, nunca cancela, anti-dupla-cobrança com Pix
    // e cartão, teto de tentativas.
    if (req.method === "POST" && pathname === "/mercadopago/google-pay/orders") {
      const limit = mercadoPagoGooglePayCreateLimiter(clientIp, nowFn());
      if (!limit.allowed) {
        return sendJson(req, res, 429, { ok: false, error: "Muitas tentativas em sequência. Aguarde alguns instantes." }, {
          "Retry-After": String(limit.retryAfterSec),
        });
      }
      if (!mercadoPagoGooglePayEnabled) {
        return sendJson(req, res, 403, { ok: false, error: "Google Pay ainda não está habilitado." });
      }
      if (!mercadoPagoGooglePayStore) {
        if (mercadoPagoGooglePayStoreConfigError) {
          console.error("Store Google Pay Mercado Pago mal configurada:", mercadoPagoGooglePayStoreConfigError.message);
        }
        return sendJson(req, res, 503, { ok: false, error: "Google Pay indisponível no momento. Sua reserva segue válida para pagamento no salão." });
      }
      let data;
      try {
        data = await readJsonBody(req);
      } catch (err) {
        return sendJson(req, res, 400, { ok: false, error: err.message || "Payload inválido." });
      }
      const bookingEventId = typeof data.bookingEventId === "string" ? data.bookingEventId.trim() : "";
      const procId = typeof data.procId === "string" ? data.procId.trim() : "";
      const { procedures: googlePayCatalogProcedures } = await catalogService.getCatalog();
      const proc = catalogMap(googlePayCatalogProcedures)[procId];
      const clientName = String(data.clientName || "").trim();
      const clientEmail = String(data.clientEmail || "").trim().toLowerCase();
      const clientTaxId = String(data.clientTaxId || "").replace(/\D/g, "");
      const googlePayToken = String(data.googlePayToken || "").trim();
      const paymentMethodId = String(data.paymentMethodId || "").trim().toLowerCase();
      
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
      if (clientTaxId && !isValidCpf(clientTaxId)) {
        return sendJson(req, res, 400, { ok: false, error: "Informe um CPF válido para pagar com Google Pay." });
      }
      // Visa/Mastercard de crédito são as bandeiras suportadas na
      // integração web do Mercado Pago; token é o do SDK.
      if (!/^[A-Za-z0-9_-]{8,512}$/.test(googlePayToken)
        || !["visa", "master"].includes(paymentMethodId)) {
        return sendJson(req, res, 400, { ok: false, error: "Dados do Google Pay incompletos. Confira e tente de novo." });
      }
      const inFlightKey = mercadoPagoGooglePayReferenceId(bookingEventId, 0);
      if (mercadoPagoGooglePayInFlight.has(inFlightKey)) {
        try {
          const record = await mercadoPagoGooglePayInFlight.get(inFlightKey);
          return sendJson(req, res, 200, { ok: true, duplicate: true, order: publicMercadoPagoGooglePayOrder(record) });
        } catch {
          return sendJson(req, res, 502, { ok: false, error: "Não foi possível processar o Google Pay no momento. Sua reserva segue válida para pagamento no salão." });
        }
      }
      const createPromise = (async () => {
        const blockingPix = await findBlockingPixRecord(bookingEventId);
        if (blockingPix) {
          const err = new Error("Reserva já tem pagamento no Pix.");
          err.status = 409;
          err.publicError = blockingPix.status === "PAID"
            ? "Este agendamento já foi pago antecipado no Pix com desconto."
            : "Já existe um Pix aguardando pagamento para este agendamento. Conclua ou aguarde ele expirar.";
          throw err;
        }
        const blockingCard = await findBlockingCardRecord(bookingEventId);
        if (blockingCard) {
          const err = new Error("Reserva já tem pagamento no cartão.");
          err.status = 409;
          err.publicError = blockingCard.status === "PAID"
            ? "Este agendamento já foi pago antecipado no cartão."
            : "Já existe um pagamento no cartão em andamento para este agendamento.";
          throw err;
        }
        // Tentativas anteriores: PAID/pendente bloqueia (duplicado),
        // recusada/expirada libera a próxima até o teto.
        let attempt = 1;
        for (; attempt <= GOOGLE_PAY_MAX_ATTEMPTS; attempt += 1) {
          const existing = await mercadoPagoGooglePayStore.getByReference(
            mercadoPagoGooglePayReferenceId(bookingEventId, attempt)
          );
          if (!existing) break;
          if (["PAID", "WAITING", "IN_ANALYSIS"].includes(existing.status)) {
            const synced = await syncMercadoPagoGooglePayRecordStatus(
              existing, { status: existing.status }
            );
            return { record: synced, duplicate: true };
          }
        }
        if (attempt > GOOGLE_PAY_MAX_ATTEMPTS) {
          const err = new Error("Teto de tentativas de Google Pay atingido.");
          err.status = 409;
          err.publicError = "Muitas tentativas no Google Pay para este agendamento. Sua reserva segue válida para pagamento no salão ou pelo WhatsApp.";
          throw err;
        }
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
        const expiresAtMs = windowStartMs + PIX_PAYMENT_WINDOW_MS;
        if (now >= expiresAtMs) {
          const err = new Error("Janela de pagamento antecipado expirada.");
          err.status = 410;
          err.publicError = "A janela de 30 minutos para pagar antecipado expirou. Sua reserva segue válida para pagamento normal no salão.";
          throw err;
        }
        const snapshotPrice = Number(booking.price) > 0 ? Number(booking.price) : proc.price;
        const amountCents = calculateFullAmountCents(snapshotPrice);
        const expiresAt = new Date(expiresAtMs).toISOString();
        const referenceId = mercadoPagoGooglePayReferenceId(bookingEventId, attempt);
        const created = await mercadoPagoGooglePayCreateFn({
          referenceId,
          customerEmail: clientEmail,
          customerTaxId: clientTaxId,
          itemName: `${proc.name} - Atelier Cílios`,
          amountCents,
          googlePayToken,
          paymentMethodId,
        });
        const sanitized = sanitizeMercadoPagoGooglePayOrder(created);
        if (!sanitized || !sanitized.orderId) {
          throw new Error("Resposta de Google Pay inválida do Mercado Pago.");
        }
        const record = {
          referenceId,
          environment: mercadoPagoGooglePayConfig.environment || "test",
          bookingEventId,
          procId: proc.id,
          orderId: sanitized.orderId,
          status: sanitized.status || "WAITING",
          amountCents,
          originalAmountCents: Math.round(snapshotPrice * 100),
          discountPercent: 0,
          paymentState: fullPricePaymentState(sanitized.status || "WAITING"),
          brand: sanitized.brand || paymentMethodId,
          paymentType: sanitized.paymentType || "credit_card",
          lastFourDigits: sanitized.lastFourDigits || "",
          attempt,
          expiresAt,
          createdAt: new Date(now).toISOString(),
          updatedAt: new Date(now).toISOString(),
        };
        const stored = await mercadoPagoGooglePayStore.create(record);
        return { record: stored.record || record, duplicate: !stored.created };
      })();
      const inFlightPromise = createPromise.then((result) => result.record);
      inFlightPromise.catch(() => {});
      mercadoPagoGooglePayInFlight.set(inFlightKey, inFlightPromise);
      try {
        const { record, duplicate } = await createPromise;
        await followUpPaidBooking(record, "mercadopago_google_pay", mercadoPagoGooglePayStore);
        return sendJson(req, res, duplicate ? 200 : 201, {
          ok: true,
          duplicate,
          order: publicMercadoPagoGooglePayOrder(record),
        });
      } catch (err) {
        console.error("Erro ao criar pedido Google Pay Mercado Pago:", err && err.message ? err.message : err);
        if (!err.status || err.status >= 500) {
          void alerter.report("mercadopago_google_pay_create_failed", { status: err.status });
        }
        return sendJson(req, res, err.status || 502, {
          ok: false,
          error: err.publicError
            || "Não foi possível processar o Google Pay no momento. Sua reserva segue válida para pagamento no salão.",
        });
      } finally {
        mercadoPagoGooglePayInFlight.delete(inFlightKey);
      }
    }

    if (req.method === "GET" && pathname.startsWith("/mercadopago/google-pay/orders/")) {
      const limit = mercadoPagoGooglePayStatusLimiter(clientIp, nowFn());
      if (!limit.allowed) {
        return sendJson(req, res, 429, { ok: false, error: "Muitas consultas em sequência. Aguarde alguns instantes." }, {
          "Retry-After": String(limit.retryAfterSec),
        });
      }
      if (!mercadoPagoGooglePayEnabled) {
        return sendJson(req, res, 403, { ok: false, error: "Google Pay ainda não está habilitado." });
      }
      if (!mercadoPagoGooglePayStore) {
        return sendJson(req, res, 503, { ok: false, error: "Google Pay indisponível no momento." });
      }
      let orderId;
      try {
        orderId = decodeURIComponent(pathname.slice("/mercadopago/google-pay/orders/".length));
      } catch {
        return sendJson(req, res, 400, { ok: false, error: "Identificador de pedido Google Pay inválido." });
      }
      if (!MERCADOPAGO_ORDER_ID_PATTERN.test(orderId)) {
        return sendJson(req, res, 400, { ok: false, error: "Identificador de pedido Google Pay inválido." });
      }
      try {
        const sanitized = sanitizeMercadoPagoGooglePayOrder(await mercadoPagoGooglePayGetFn(orderId));
        if (!sanitized || sanitized.orderId !== orderId) {
          return sendJson(req, res, 502, { ok: false, error: "Não foi possível consultar o status do Google Pay." });
        }
        let record = sanitized.referenceId
          ? await mercadoPagoGooglePayStore.getByReference(sanitized.referenceId)
          : null;
        if (!record) record = await mercadoPagoGooglePayStore.getByOrderId(orderId);
        if (record) {
          record = await syncMercadoPagoGooglePayRecordStatus(record, sanitized);
          await followUpPaidBooking(record, "mercadopago_google_pay", mercadoPagoGooglePayStore);
          return sendJson(req, res, 200, { ok: true, order: publicMercadoPagoGooglePayOrder(record) });
        }
        return sendJson(req, res, 200, {
          ok: true,
          order: publicMercadoPagoGooglePayOrder(sanitized),
        });
      } catch (err) {
        console.error("Erro ao consultar pedido Google Pay Mercado Pago:", err && err.message ? err.message : err);
        return sendJson(req, res, 502, { ok: false, error: "Não foi possível consultar o status do Google Pay." });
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
      if ((!mercadoPagoPixStore && !mercadoPagoCardStore
        && !mercadoPagoGooglePayStore) || !summary.dataId
        || !MERCADOPAGO_ORDER_ID_PATTERN.test(summary.dataId)) {
        return sendJson(req, res, 200, { ok: true, ignored: true });
      }
      try {
        // A order pode ser de Pix ou de cartão (#100): procura nas
        // duas stores e reconfirma na API com o sanitize do método.
        let record = mercadoPagoPixStore
          ? await mercadoPagoPixStore.getByOrderId(summary.dataId)
          : null;
        let method = "mercadopago_pix";
        let store = mercadoPagoPixStore;
        let sanitize = sanitizeMercadoPagoPixOrder;
        let sync = syncMercadoPagoPixRecordStatus;
        let getFn = mercadoPagoPixGetFn;
        if (!record && mercadoPagoCardStore) {
          record = await mercadoPagoCardStore.getByOrderId(summary.dataId);
          method = "mercadopago_card";
          store = mercadoPagoCardStore;
          sanitize = sanitizeMercadoPagoCardOrder;
          sync = syncMercadoPagoCardRecordStatus;
          getFn = mercadoPagoCardGetFn;
        }
        if (!record && mercadoPagoGooglePayStore) {
          record = await mercadoPagoGooglePayStore.getByOrderId(summary.dataId);
          method = "mercadopago_google_pay";
          store = mercadoPagoGooglePayStore;
          sanitize = sanitizeMercadoPagoGooglePayOrder;
          sync = syncMercadoPagoGooglePayRecordStatus;
          getFn = mercadoPagoGooglePayGetFn;
        }
        if (!record) return sendJson(req, res, 200, { ok: true, ignored: true });
        const sanitized = sanitize(await getFn(summary.dataId));
        if (!sanitized || sanitized.orderId !== summary.dataId
          || (sanitized.referenceId && sanitized.referenceId !== record.referenceId)) {
          return sendJson(req, res, 200, { ok: true, ignored: true });
        }
        const synced = await sync(record, sanitized);
        await followUpPaidBooking(synced, method, store);
        return sendJson(req, res, 200, {
          ok: true,
          id: summary.dataId,
          status: synced.status,
        });
      } catch (err) {
        console.error("Erro ao processar webhook Mercado Pago:", err && err.message ? err.message : err);
        void alerter.report("mercadopago_webhook_failed", { component: "mercadopago" });
        return sendJson(req, res, 502, { ok: false, error: "Falha ao reconfirmar a notificação." });
      }
    }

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
        await whatsappWebhookProcessor.processPayload(payload);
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

      if (homologationBookingBlocked()) {
        return sendJson(req, res, 503, { error: "Homologação sem Calendar de teste configurado." });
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
      if (homologationBookingBlocked()) {
        return sendJson(req, res, 503, { error: "Homologação sem Calendar de teste configurado." });
      }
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
        const procDisplay = booking.procName + (booking.intakeRemoval === "yes" && booking.procId !== "remocao" ? " + Remoção" : "");
        const greetingConfirm = `Oi, ${booking.clientName}! Aqui é a Amanda (Atelier Cílios). Posso confirmar seu agendamento?`;
        const waLink = `<a href="https://wa.me/${formatWhatsAppNumber(booking.clientPhone)}?text=${encodeURIComponent(greetingConfirm)}">Chamar cliente no WhatsApp</a>`;
        const paymentDesc = booking.paymentIntent === "mercadopago_pix_advance"
          ? `reserva feita; pagamento antecipado no Pix pendente/aguardando confirmação com 5% de desconto; se não confirmar, valor cheio ${booking.priceFormatted}, sem cancelamento automático (conversar no WhatsApp)`
          : booking.paymentIntent === "mercadopago_card_advance"
            ? `reserva feita; pagamento antecipado no cartão pendente/aguardando confirmação pelo valor cheio ${booking.priceFormatted} (sem desconto; desconto de 5% só no Pix); se não confirmar, paga no salão, sem cancelamento automático (conversar no WhatsApp)`
          : booking.paymentIntent === "mercadopago_google_pay_advance"
            ? `reserva feita; pagamento antecipado no Google Pay pendente/aguardando confirmação pelo valor cheio ${booking.priceFormatted} (sem desconto; desconto de 5% só no Pix); se não confirmar, paga no salão, sem cancelamento automático (conversar no WhatsApp)`
          : booking.paymentIntent === "salon"
            ? `no salão, valor cheio ${booking.priceFormatted}`
            : "não informado";

        const eventSummary = newWhatsAppTemplatesEnabled()
          ? `${HOMOLOGATION_PREFIX}${procDisplay} - ${booking.clientName}`
          : `${HOMOLOGATION_PREFIX}${booking.procName} - ${booking.clientName}`;

        const valueBreakdown = booking.removalAddonPrice
          ? ` (${booking.procName} ${formatBRL(booking.basePrice)} + Remoção ${formatBRL(booking.removalAddonPrice)})`
          : "";
        const eventDescription = newWhatsAppTemplatesEnabled()
          ? `${HOMOLOGATION_PREFIX}Procedimento: ${procDisplay} (${booking.procId})
Cliente: ${booking.clientName}
${waLink}
Valor: ${booking.priceFormatted}${valueBreakdown}
Pagamento: ${paymentDesc}
Intake mínimo:
Sensibilidade/alergia conhecida: ${intakeSensitivityLabels[booking.intakeSensitivity] || "Não informado"}
Remoção de extensão: ${intakeRemovalLabels[booking.intakeRemoval] || "Não"}
Observações: ${intakeNotes}`
          : `${HOMOLOGATION_PREFIX}Procedimento: ${booking.procName} (${booking.procId})
Cliente: ${booking.clientName}
WhatsApp: ${booking.clientPhone}
Valor: ${booking.priceFormatted}${valueBreakdown}
Pagamento: ${paymentDesc}
Intake mínimo:
Sensibilidade/alergia conhecida: ${intakeSensitivityLabels[booking.intakeSensitivity] || "Não informado"}
Remoção de extensão: ${intakeRemovalLabels[booking.intakeRemoval] || "Não"}
Observações: ${intakeNotes}
Uso: preparo do atendimento. Dados sensíveis e observações são restritos à agenda da profissional.`;

        const eventRes = await fetchImpl(
          `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(CALENDAR_ID)}/events`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              summary: eventSummary,
              location: STUDIO_ADDRESS,
              description: eventDescription,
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
          if (newWhatsAppTemplatesEnabled()) {
            notifications = await sendNewBookingWhatsAppTemplate(
              { ...booking, eventHtmlLink: created.htmlLink },
              fetchImpl
            );
          } else {
            notifications = await sendProfessionalWhatsAppNotification(booking, fetchImpl);
          }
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
          paymentState: ["mercadopago_pix_advance", "mercadopago_card_advance",
            "mercadopago_google_pay_advance"]
            .includes(booking.paymentIntent)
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
  calculateFullAmountCents,
  fullPricePaymentState,
  createAppServer,
  createCalendarScheduleBlocks,
  isValidCpf,
  pixPaymentState,
  mercadoPagoPixReferenceId,
  mercadoPagoCardReferenceId,
  CARD_MAX_ATTEMPTS,
  mercadoPagoGooglePayReferenceId,
  GOOGLE_PAY_MAX_ATTEMPTS,
  createRateLimiter,
  getAllowedOrigins,
  hasBusyOverlap,
  parseValidDateIso,
  validateAndResolveBooking,
  newWhatsAppTemplatesEnabled,
  sendNewBookingWhatsAppTemplate,
  sendProfessionalWhatsAppNotification,
  getBookingRules,
  homologationBookingBlocked,
  homologationPrefix,
  homologationMercadoPagoBlocked,
  resolveCalendarId,
};
