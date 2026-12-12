const http = require("http");
const crypto = require("crypto");
const {
  createPagBankClient,
  getPagBankConfig,
  getPagBankSandboxStatus,
  summarizePagBankWebhook,
  verifyPagBankWebhookAuthenticity,
} = require("./pagbank");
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

const PROCEDURES_CATALOG = Object.freeze({
  "fio-a-fio": { id: "fio-a-fio", name: "Fio a Fio Clássico", price: 150, durationMin: 90 },
  "volume-brasileiro": { id: "volume-brasileiro", name: "Volume Brasileiro", price: 180, durationMin: 120 },
  "volume-egipcio": { id: "volume-egipcio", name: "Volume Egípcio", price: 200, durationMin: 120 },
  "volume-russo": { id: "volume-russo", name: "Volume Russo", price: 230, durationMin: 150 },
  "manutencao-fio-a-fio": { id: "manutencao-fio-a-fio", name: "Manutenção Fio a Fio", price: 100, durationMin: 60 },
  "manutencao-brasileiro": { id: "manutencao-brasileiro", name: "Manutenção Volume Brasileiro", price: 120, durationMin: 60 },
  "manutencao-egipcio": { id: "manutencao-egipcio", name: "Manutenção Volume Egípcio", price: 135, durationMin: 75 },
  "manutencao-russo": { id: "manutencao-russo", name: "Manutenção Volume Russo", price: 150, durationMin: 90 },
});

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

function readRawBody(req) {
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
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function formatDateBR(dateIso) {
  const [year, month, day] = dateIso.split("-").map(Number);
  return `${String(day).padStart(2, "0")}/${String(month).padStart(2, "0")}/${year}`;
}

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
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

function validateAndResolveBooking(data, nowMs = Date.now()) {
  if (!data || typeof data !== "object") {
    return { ok: false, status: 400, error: "Payload inválido." };
  }

  const procId = typeof data.procId === "string" ? data.procId.trim() : "";
  const proc = PROCEDURES_CATALOG[procId];
  if (!proc) {
    return { ok: false, status: 400, error: "Procedimento inválido ou não encontrado no catálogo." };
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

  const notificationPreference = String(data.notificationPreference || "whatsapp").trim();
  if (!["whatsapp", "email", "both"].includes(notificationPreference)) {
    return { ok: false, status: 400, error: "Preferência de confirmação inválida." };
  }

  const clientEmail = String(data.clientEmail || "").trim();
  if ((notificationPreference === "email" || notificationPreference === "both") &&
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail)) {
    return { ok: false, status: 400, error: "Informe um e-mail válido para receber a confirmação." };
  }

  const rawClientPhone = String(data.clientPhone || "").trim();
  const rawPhoneDigits = rawClientPhone.replace(/\D/g, "");
  const phoneDigits = rawPhoneDigits.length === 13 && rawPhoneDigits.startsWith("55")
    ? rawPhoneDigits.slice(2)
    : rawPhoneDigits;
  if ((notificationPreference === "whatsapp" || notificationPreference === "both") &&
      !/^(?:11|12|13|14|15|16|17|18|19|21|22|24|27|28|31|32|33|34|35|37|38|41|42|43|44|45|46|47|48|49|51|53|54|55|61|62|63|64|65|66|67|68|69|71|73|74|75|77|79|81|82|83|84|85|86|87|88|89|91|92|93|94|95|96|97|98|99)9\d{8}$/.test(phoneDigits)) {
    return { ok: false, status: 400, error: "Informe um celular brasileiro válido com DDD." };
  }
  const clientPhone = phoneDigits;

  const normalizedEmail = notificationPreference === "whatsapp" ? "" : clientEmail.toLowerCase();
  const intakeVisit = ["first", "maintenance", "unsure"].includes(String(data.intakeVisit || ""))
    ? String(data.intakeVisit)
    : "";
  const intakeSensitivity = ["yes", "no", "unsure"].includes(String(data.intakeSensitivity || ""))
    ? String(data.intakeSensitivity)
    : "";
  const intakeRemoval = ["yes", "no"].includes(String(data.intakeRemoval || ""))
    ? String(data.intakeRemoval)
    : "no";
  const intakeNotes = String(data.intakeNotes || "").trim().slice(0, 300);

  const requestHash = crypto
    .createHash("sha256")
    .update(JSON.stringify({
      procId: proc.id,
      dateIso,
      time,
      clientName,
      phoneDigits,
      clientEmail: normalizedEmail,
      notificationPreference,
      intakeVisit,
      intakeSensitivity,
      intakeRemoval,
      intakeNotes,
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
      clientEmail,
      notificationPreference,
      intakeVisit,
      intakeSensitivity,
      intakeRemoval,
      intakeNotes,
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
  const fbRes = await fetchImpl("https://www.googleapis.com/calendar/v3/freeBusy", {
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
  });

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

async function sendEmailConfirmation(booking, fetchImpl = fetch) {
  if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM) {
    return { channel: "email", status: "not_configured" };
  }

  const safe = {
    name: escapeHtml(booking.clientName),
    procedure: escapeHtml(booking.procName),
    date: escapeHtml(formatDateBR(booking.dateIso)),
    time: escapeHtml(booking.time),
    address: escapeHtml(STUDIO_ADDRESS),
  };
  const html = `
    <div style="font-family:Arial,sans-serif;line-height:1.6;color:#342b28">
      <h2>Agendamento confirmado — Atelier Cílios</h2>
      <p>Olá, <strong>${safe.name}</strong>! Seu horário foi registrado.</p>
      <p><strong>Procedimento:</strong> ${safe.procedure}<br>
      <strong>Data:</strong> ${safe.date}<br>
      <strong>Horário:</strong> ${safe.time}<br>
      <strong>Local:</strong> ${safe.address}</p>
      <p>Em caso de necessidade, entre em contato com o Atelier.</p>
    </div>`;

  const response = await fetchImpl("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: process.env.EMAIL_FROM,
      to: [booking.clientEmail],
      subject: "Confirmação do seu agendamento — Atelier Cílios",
      html,
    }),
  });
  if (!response.ok) {
    const detail = await response.text();
    console.error("Falha no envio de e-mail:", response.status, detail);
    return { channel: "email", status: "failed" };
  }
  return { channel: "email", status: "sent" };
}

async function sendWhatsAppConfirmation(booking, fetchImpl = fetch) {
  const { META_ACCESS_TOKEN, META_PHONE_NUMBER_ID } = process.env;
  if (!META_ACCESS_TOKEN || !META_PHONE_NUMBER_ID || !process.env.META_TEMPLATE_NAME) {
    return { channel: "whatsapp", status: "not_configured" };
  }

  const to = formatWhatsAppNumber(booking.clientPhone);
  if (!/^\d{12,13}$/.test(to)) {
    return { channel: "whatsapp", status: "failed", reason: "invalid_phone" };
  }

  const apiVersion = process.env.META_API_VERSION || "v27.0";
  const templateName = process.env.META_TEMPLATE_NAME || "confirmacao_cilios";
  const language = process.env.META_TEMPLATE_LANGUAGE || "pt_BR";
  const parameters = [
    booking.clientName,
    booking.procName,
    formatDateBR(booking.dateIso),
    booking.time,
    STUDIO_ADDRESS,
  ].map((text) => ({ type: "text", text: String(text) }));

  const response = await fetchImpl(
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
  );

  if (!response.ok) {
    const detail = await response.text();
    console.error("Falha no envio de WhatsApp:", response.status, detail);
    return { channel: "whatsapp", status: "failed" };
  }
  return { channel: "whatsapp", status: "sent" };
}

function getClientIp(req) {
  const forwarded = req.headers?.["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  return req.socket?.remoteAddress || "unknown";
}

function createAppServer(options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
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

  const inFlightRequests = new Map();
  const completedRequests = new Map();
  const IDEMPOTENCY_TTL_MS = 2 * 60_000;

  return http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, getCorsHeaders(req));
      return res.end();
    }

    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const clientIp = getClientIp(req);

    if (req.method === "GET" && url.pathname === "/pagbank/sandbox/status") {
      const limit = pagbankStatusLimiter(clientIp, nowFn());
      if (!limit.allowed) {
        return sendJson(req, res, 429, { error: "Muitas consultas em sequência. Aguarde alguns instantes." }, {
          "Retry-After": String(limit.retryAfterSec),
        });
      }

      // Diagnóstico sanitizado da Etapa A da issue #51: confirma que o
      // segredo foi injetado e que a autenticação Sandbox funciona.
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
        console.error("Erro ao verificar PagBank Sandbox:", err && err.message ? err.message : err);
        return sendJson(req, res, 502, {
          ok: false,
          pagbank: {
            configured: config.configured,
            environment: config.environment,
            authenticated: false,
          },
          error: "Não foi possível verificar a autenticação PagBank Sandbox.",
        });
      }
    }

    if (req.method === "POST" && url.pathname === "/pagbank/sandbox/webhook") {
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
        return sendJson(req, res, 503, { ok: false, error: "PagBank Sandbox não configurado." });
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
        || (authenticity === "absent" && !(summary.id && summary.id.startsWith("ORDE_")))) {
        console.warn(
          "Webhook PagBank Sandbox recusado:",
          JSON.stringify({ authenticity, notification: summary })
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
        console.log("Webhook PagBank Sandbox duplicado ignorado:", JSON.stringify(summary));
        return sendJson(req, res, 200, { ok: true, duplicate: true, id: summary.id });
      }

      let verified = null;
      if (summary.id && summary.id.startsWith("ORDE_")) {
        try {
          verified = summarizePagBankWebhook(await pagbankWebhookOrderFn(summary.id));
        } catch (err) {
          console.error(
            "Erro ao reconfirmar pedido do webhook PagBank Sandbox:",
            err && err.message ? err.message : err
          );
          return sendJson(req, res, 502, {
            ok: false,
            error: "Não foi possível reconfirmar o pedido na API PagBank Sandbox.",
          });
        }
      }
      if (authenticity === "absent" && (!verified || verified.id !== summary.id)) {
        console.warn(
          "Webhook PagBank Sandbox sem assinatura não confirmado na API:",
          JSON.stringify({ authenticity, notification: summary })
        );
        return sendJson(req, res, 401, { ok: false, error: "Autenticidade inválida." });
      }
      if (pagbankWebhookSeen.has(dedupeKey)) {
        console.log("Webhook PagBank Sandbox duplicado ignorado:", JSON.stringify(summary));
        return sendJson(req, res, 200, { ok: true, duplicate: true, id: summary.id });
      }
      pagbankWebhookSeen.set(dedupeKey, now);
      console.log(
        "Webhook PagBank Sandbox processado:",
        JSON.stringify({ authenticity, notification: summary, verified })
      );
      return sendJson(req, res, 200, {
        ok: true,
        duplicate: false,
        id: summary.id,
        charges: (verified || summary).charges,
      });
    }

    if (req.method === "GET" && url.pathname === "/freebusy") {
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
          return sendJson(req, res, err.status, { error: err.message, details: err.details });
        }
        console.error("Erro ao consultar agenda:", err);
        return sendJson(req, res, 500, { error: "Erro interno ao consultar agenda" });
      }
    }

    if (req.method === "POST" && url.pathname === "/book") {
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

      const validation = validateAndResolveBooking(rawData, nowFn());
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

        const intakeVisitLabels = {
          first: "Primeira vez",
          maintenance: "Manutenção",
          unsure: "Não tenho certeza",
        };
        const intakeSensitivityLabels = {
          yes: "Sim",
          no: "Não",
          unsure: "Não sei",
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
E-mail: ${booking.clientEmail}
Valor: ${booking.priceFormatted}
Confirmação: ${booking.notificationPreference}
Intake mínimo:
Primeira vez/manutenção: ${intakeVisitLabels[booking.intakeVisit] || "Não informado"}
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
          return sendJson(req, res, eventRes.status, { error: "Erro ao criar evento no Google Agenda." });
        }

        const created = await eventRes.json();
        const notificationTasks = [];
        if (booking.notificationPreference === "whatsapp" || booking.notificationPreference === "both") {
          notificationTasks.push(sendWhatsAppConfirmation(booking, fetchImpl));
        }
        if (booking.notificationPreference === "email" || booking.notificationPreference === "both") {
          notificationTasks.push(sendEmailConfirmation(booking, fetchImpl));
        }
        const notifications = await Promise.all(notificationTasks.map(async (task) => {
          try {
            return await task;
          } catch (error) {
            console.error("Erro inesperado na notificação:", error);
            return { channel: "unknown", status: "failed" };
          }
        }));

        const responsePayload = {
          ok: true,
          eventId: created.id,
          htmlLink: created.htmlLink,
          notifications,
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
          return sendJson(req, res, err.status, { error: err.message, details: err.details });
        }
        console.error("Erro interno ao agendar:", err);
        return sendJson(req, res, 500, { error: "Erro interno ao agendar." });
      } finally {
        inFlightRequests.delete(booking.requestId);
      }
    }

    return sendJson(req, res, 404, { error: "Rota não encontrada." });
  });
}

if (require.main === module) {
  const port = process.env.PORT || 8080;
  const server = createAppServer();
  server.listen(port, () => console.log(`API rodando na porta ${port}`));
}

module.exports = {
  PROCEDURES_CATALOG,
  createAppServer,
  createRateLimiter,
  getAllowedOrigins,
  hasBusyOverlap,
  parseValidDateIso,
  validateAndResolveBooking,
  getBookingRules,
};
