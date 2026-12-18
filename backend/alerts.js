// Alertas de falha silenciosa (issue #61).
//
// Princípios:
// - Todo alerta vira log estruturado JSON (severity ERROR, alert:true),
//   que o Cloud Monitoring consegue transformar em alerta por log
//   (ver docs/alertas-falhas.md). Isso funciona sem nenhuma config.
// - Opcionalmente avisa no WhatsApp (texto livre) o número de
//   ALERT_WHATSAPP_NUMBER ou, na falta, WHATSAPP_CHANGE_NOTIFY_NUMBER
//   (#76). Texto livre só chega dentro da janela de 24h da Meta desde
//   a última mensagem daquele número para o número do Atelier; fora
//   dela o envio falha e fica só o log. Desligável com
//   ALERT_WHATSAPP_ENABLED=off.
// - Nunca leva dado de cliente: só tipo da falha, componente e
//   status/código sanitizados (whitelist abaixo).
// - Anti-spam: cooldown por tipo (padrão 15 min) e teto diário em
//   memória; ocorrências suprimidas são contadas e informadas no
//   próximo alerta daquele tipo. Reinício do Cloud Run zera o
//   cooldown, o que é aceitável nesta escala.
// - Falha ao alertar nunca quebra o fluxo principal: report() não
//   lança e o envio é fire-and-forget isolado.

const ALERT_LABELS = Object.freeze({
  whatsapp_notification_failed: "notificação de agendamento à profissional falhou",
  calendar_create_failed: "criação de evento no Google Calendar falhou",
  calendar_freebusy_failed: "consulta de disponibilidade (freeBusy) falhou",
  pagbank_webhook_failed: "processamento de webhook PagBank falhou",
  pix_create_failed: "criação de cobrança Pix falhou",
  booking_internal_error: "erro interno ao agendar",
  paid_notification_failed: "aviso de pagamento confirmado à profissional falhou",
  calendar_paid_update_failed: "atualizar evento como pago no Calendar falhou",
  card_create_failed: "criação de cobrança de cartão falhou",
  google_pay_create_failed: "criação de cobrança Google Pay falhou",
  mercadopago_pix_create_failed: "criação de cobrança Pix Mercado Pago falhou",
  mercadopago_webhook_failed: "processamento de webhook Mercado Pago falhou",
  payment_reconcile_failed: "reconciliação de pagamento pendente falhou",
});

function isTransientStatus(status) {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

// Retry curto só para falha transitória (rede, 408, 429, 5xx).
// Quem chama decide onde é seguro repetir: leitura (freeBusy) e
// notificação (duplicar aviso é melhor que perder). Criação de
// evento/pedido NÃO usa isto: sem chave idempotente do outro lado,
// repetir pode duplicar; nesses casos o alerta + fallback manual
// são a estratégia (ver docs/alertas-falhas.md).
async function withTransientRetry(fn, options = {}) {
  const attempts = Math.max(1, options.attempts || 2);
  const delayMs = options.delayMs ?? 400;
  const sleep = options.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const result = await fn(attempt);
      const status = result && typeof result.status === "number" ? result.status : null;
      if (status !== null && isTransientStatus(status) && attempt < attempts) {
        await sleep(delayMs * attempt);
        continue;
      }
      return result;
    } catch (err) {
      lastError = err;
      const status = err && typeof err.status === "number" ? err.status : null;
      const transient = status === null || isTransientStatus(status);
      if (!transient || attempt >= attempts) throw err;
      await sleep(delayMs * attempt);
    }
  }
  throw lastError;
}

function sanitizeDetails(details = {}) {
  const clean = {};
  if (Number.isFinite(details.status)) clean.status = details.status;
  if (Number.isFinite(details.code)) clean.code = details.code;
  if (Number.isFinite(details.subcode)) clean.subcode = details.subcode;
  if (typeof details.component === "string" && /^[a-z0-9_-]{1,40}$/.test(details.component)) {
    clean.component = details.component;
  }
  return clean;
}

function alertConfig(env = {}) {
  const enabledRaw = String(env.ALERT_WHATSAPP_ENABLED ?? "").trim().toLowerCase();
  const wanted = !["off", "false", "0", "no", "nao", "não"].includes(enabledRaw);
  const number = String(
    env.ALERT_WHATSAPP_NUMBER || env.WHATSAPP_CHANGE_NOTIFY_NUMBER || ""
  ).replace(/\D/g, "");
  const valid = /^\d{12,15}$/.test(number);
  const cooldownMinutes = Number(env.ALERT_COOLDOWN_MINUTES);
  return {
    whatsappEnabled: wanted && valid
      && Boolean(env.META_ACCESS_TOKEN) && Boolean(env.META_PHONE_NUMBER_ID),
    number,
    cooldownMs: (Number.isFinite(cooldownMinutes) && cooldownMinutes >= 0
      ? cooldownMinutes : 15) * 60_000,
  };
}

function createAlerter(options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || fetch;
  const nowFn = options.nowFn || (() => Date.now());
  const logger = options.logger || console;
  const config = alertConfig(env);
  const lastSentByType = new Map(); // type -> { at, suppressed }
  let sentToday = { day: "", count: 0 };
  const DAILY_CAP = 20;

  async function sendWhatsAppAlert(text) {
    const apiVersion = env.META_API_VERSION || "v27.0";
    const signal = typeof AbortSignal !== "undefined"
      && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(8_000) : undefined;
    const response = await fetchImpl(
      `https://graph.facebook.com/${apiVersion}/${env.META_PHONE_NUMBER_ID}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.META_ACCESS_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: config.number,
          type: "text",
          text: { body: text },
        }),
        signal,
      }
    );
    if (!response.ok) {
      throw new Error(`Graph API respondeu HTTP ${response.status} ao enviar alerta.`);
    }
  }

  // Não lança nunca. Retorna { logged, whatsapp: sent|suppressed|disabled|failed }.
  async function report(type, details = {}) {
    try {
      const clean = sanitizeDetails(details);
      const now = nowFn();
      const previous = lastSentByType.get(type);
      const inCooldown = previous && now - previous.at < config.cooldownMs;
      logger.error(JSON.stringify({
        severity: "ERROR",
        alert: true,
        alertType: type,
        ...clean,
        suppressedByCooldown: Boolean(inCooldown),
      }));
      if (!config.whatsappEnabled) return { logged: true, whatsapp: "disabled" };
      if (inCooldown) {
        previous.suppressed += 1;
        return { logged: true, whatsapp: "suppressed" };
      }
      const day = new Date(now).toISOString().slice(0, 10);
      if (sentToday.day !== day) sentToday = { day, count: 0 };
      if (sentToday.count >= DAILY_CAP) {
        return { logged: true, whatsapp: "suppressed" };
      }
      const suppressedNote = previous && previous.suppressed
        ? `\n(+${previous.suppressed} ocorrência(s) igual(is) suprimida(s) no cooldown)`
        : "";
      const statusNote = clean.status ? ` (HTTP ${clean.status})` : "";
      const text = "🚨 Alerta Atelier Cílios\n"
        + `${ALERT_LABELS[type] || type}${statusNote}.\n`
        + "Detalhes no log do Cloud Run (buscar por alertType). "
        + "Se a falha for de notificação, confira a agenda: o agendamento pode existir sem aviso."
        + suppressedNote;
      lastSentByType.set(type, { at: now, suppressed: 0 });
      sentToday.count += 1;
      await sendWhatsAppAlert(text);
      return { logged: true, whatsapp: "sent" };
    } catch (err) {
      try {
        logger.error("Falha ao enviar alerta (fluxo principal intacto):",
          err && err.message ? err.message : err);
      } catch { /* nem o log pode quebrar o fluxo */ }
      return { logged: true, whatsapp: "failed" };
    }
  }

  return { report, config };
}

module.exports = {
  ALERT_LABELS,
  alertConfig,
  createAlerter,
  isTransientStatus,
  sanitizeDetails,
  withTransientRetry,
};
