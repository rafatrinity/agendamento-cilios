// Webhook de entrada do WhatsApp Cloud API (issue #68, épica #66).
//
// Recebe as mensagens que a profissional (Amanda) e o Rafael enviam para
// o número da Meta, para que a #69 possa interpretar comandos em
// linguagem natural (preços, promoções, bloquear/desbloquear
// procedimentos). Nesta etapa o webhook só verifica, autoriza,
// deduplica, registra de forma sanitizada e responde um "recebi"
// dentro da janela de 24h aberta pela própria mensagem recebida.
//
// Segurança (fail-closed):
// - GET de verificação exige META_WEBHOOK_VERIFY_TOKEN configurado e
//   idêntico ao hub.verify_token enviado pela Meta.
// - POST exige META_APP_SECRET configurado e assinatura
//   X-Hub-Signature-256 válida (HMAC-SHA256 do corpo bruto). Sem o
//   segredo, nada é processado: o webhook fica inerte até a
//   configuração manual no app da Meta (ver README).
// - Só números autorizados (META_WEBHOOK_AUTHORIZED_NUMBERS, ou
//   META_PROFESSIONAL_RECIPIENTS se a primeira não estiver definida)
//   recebem resposta; terceiros são ignorados sem qualquer dado de
//   volta. Sem nenhuma das duas variáveis, ninguém é autorizado
//   (fail-closed): nenhum número real fica como padrão no código.
// Nenhum segredo fica no código: tudo vem de variável de ambiente /
// Secret Manager no Cloud Run.

const crypto = require("crypto");

const DEDUPE_TTL_MS = 24 * 60 * 60_000;
const DEDUPE_MAX_ENTRIES = 1000;
const MAX_TEXT_LOG_CHARS = 500;

function digitsOnly(value) {
  return String(value || "").replace(/\D/g, "");
}

// Contas brasileiras antigas às vezes chegam no webhook sem o 9º
// dígito (12 dígitos em vez de 13). Para cada número BR autorizado,
// aceitamos as duas formas; fixo (assinante começando 2-5) não ganha
// um 9 inventado.
function brazilianNumberVariants(digits) {
  const variants = [digits];
  if (/^55\d{2}9\d{8}$/.test(digits)) {
    variants.push(digits.slice(0, 4) + digits.slice(5));
  } else if (/^55\d{2}[6-9]\d{7}$/.test(digits)) {
    variants.push(`${digits.slice(0, 4)}9${digits.slice(4)}`);
  }
  return variants;
}

function parseAuthorizedNumbers(env = process.env) {
  const raw = env.META_WEBHOOK_AUTHORIZED_NUMBERS !== undefined
    ? env.META_WEBHOOK_AUTHORIZED_NUMBERS
    : (env.META_PROFESSIONAL_RECIPIENTS !== undefined
      ? env.META_PROFESSIONAL_RECIPIENTS
      : "");
  const authorized = new Set();
  for (const item of String(raw).split(",")) {
    const digits = digitsOnly(item);
    if (!/^\d{12,15}$/.test(digits)) continue;
    for (const variant of brazilianNumberVariants(digits)) {
      authorized.add(variant);
    }
  }
  return authorized;
}

function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (!bufA.length || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// Verificação do webhook (GET): a Meta chama com hub.mode=subscribe,
// hub.verify_token e hub.challenge; devolvemos o challenge em texto
// puro somente se o token conferir com o configurado.
function verifyWebhookChallenge(query, env = process.env) {
  const expected = String(env.META_WEBHOOK_VERIFY_TOKEN || "");
  if (!expected) return { ok: false, status: 503, error: "Webhook do WhatsApp não configurado." };
  const mode = query.get("hub.mode");
  const token = query.get("hub.verify_token");
  const challenge = query.get("hub.challenge");
  if (mode !== "subscribe" || !challenge || !timingSafeStringEqual(token, expected)) {
    return { ok: false, status: 403, error: "Verificação do webhook recusada." };
  }
  return { ok: true, status: 200, challenge: String(challenge) };
}

// Assinatura do POST: header "x-hub-signature-256: sha256=<hmac hex>"
// calculado com o app secret sobre o corpo bruto, byte a byte.
function verifyWebhookSignature(rawBody, signatureHeader, env = process.env) {
  const secret = String(env.META_APP_SECRET || "");
  if (!secret) return "not_configured";
  const match = /^sha256=([0-9a-f]{64})$/i.exec(String(signatureHeader || "").trim());
  if (!match) return "invalid";
  // HMAC sobre os bytes brutos recebidos, sem conversão prévia para
  // string: fidelidade byte a byte com o que a Meta assinou.
  const bodyBytes = Buffer.isBuffer(rawBody)
    ? rawBody
    : Buffer.from(String(rawBody || ""), "utf8");
  const expected = crypto
    .createHmac("sha256", secret)
    .update(bodyBytes)
    .digest("hex");
  return timingSafeStringEqual(match[1].toLowerCase(), expected) ? "valid" : "invalid";
}

// Extrai as mensagens de um payload do WhatsApp Cloud API. Payloads de
// status (entregue/lido) e outros campos retornam lista vazia.
function extractIncomingMessages(payload) {
  const messages = [];
  if (payload?.object !== "whatsapp_business_account") return messages;
  const entries = Array.isArray(payload?.entry) ? payload.entry : [];
  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      if (change?.field !== "messages") continue;
      const value = change?.value || {};
      const phoneNumberId = value.metadata?.phone_number_id
        ? String(value.metadata.phone_number_id)
        : null;
      const list = Array.isArray(value.messages) ? value.messages : [];
      for (const message of list) {
        if (!message || typeof message !== "object") continue;
        const type = String(message.type || "");
        let text = "";
        if (type === "text") text = String(message.text?.body || "");
        else if (type === "interactive") {
          text = String(
            message.interactive?.button_reply?.title
            || message.interactive?.list_reply?.title
            || ""
          );
        } else if (type === "button") text = String(message.button?.text || "");
        messages.push({
          id: message.id ? String(message.id) : null,
          from: digitsOnly(message.from),
          type,
          text: text.trim(),
          timestamp: message.timestamp ? String(message.timestamp) : null,
          phoneNumberId,
        });
      }
    }
  }
  return messages;
}

function maskNumber(digits) {
  const value = digitsOnly(digits);
  return value ? `***${value.slice(-4)}` : "***";
}

// Registro sanitizado para auditoria: nunca o número completo, nunca
// segredo; texto só de número autorizado e truncado (comandos da #69).
function summarizeIncomingMessage(message, authorized) {
  const summary = {
    from: maskNumber(message.from),
    authorized: Boolean(authorized),
    type: message.type || null,
    id: message.id || null,
    textLength: message.text ? message.text.length : 0,
  };
  if (authorized && message.text) {
    summary.text = message.text.slice(0, MAX_TEXT_LOG_CHARS);
  }
  return summary;
}

const DEFAULT_ACK_TEXT =
  "Recebi sua mensagem ✅ Em breve você vai poder alterar preços, "
  + "promoções e disponibilidade dos procedimentos por aqui mesmo.";

// Processa as mensagens já verificadas (assinatura conferida pela
// rota). Deduplica por id da mensagem, ignora terceiros e responde
// aos autorizados. `onCommand` é o gancho da #69: recebe a mensagem
// autorizada e pode devolver o texto de resposta (ou null para o
// "recebi" padrão). Falha ao responder nunca vira erro para a Meta,
// para não gerar reentregas em cascata; fica registrada no log.
function createWhatsAppWebhookProcessor(options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || fetch;
  const nowFn = options.nowFn || (() => Date.now());
  const onCommand = typeof options.onCommand === "function" ? options.onCommand : null;
  const logger = options.logger || console;
  const seen = new Map();

  function pruneSeen(now) {
    for (const [id, seenAt] of seen) {
      if (now - seenAt > DEDUPE_TTL_MS) seen.delete(id);
    }
    while (seen.size > DEDUPE_MAX_ENTRIES) {
      seen.delete(seen.keys().next().value);
    }
  }

  async function sendTextReply(to, body, contextMessageId) {
    const { META_ACCESS_TOKEN, META_PHONE_NUMBER_ID } = env;
    if (!META_ACCESS_TOKEN || !META_PHONE_NUMBER_ID) return "not_configured";
    const apiVersion = env.META_API_VERSION || "v27.0";
    const payload = {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "text",
      text: { body },
    };
    if (contextMessageId) payload.context = { message_id: contextMessageId };
    const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(8_000)
      : undefined;
    try {
      const response = await fetchImpl(
        `https://graph.facebook.com/${apiVersion}/${META_PHONE_NUMBER_ID}/messages`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${META_ACCESS_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
          signal,
        }
      );
      if (!response.ok) {
        logger.error(
          "Falha ao responder WhatsApp recebido:",
          maskNumber(to), response.status
        );
        return "failed";
      }
      return "sent";
    } catch (error) {
      logger.error(
        "Erro ao responder WhatsApp recebido:",
        maskNumber(to), error && error.message ? error.message : error
      );
      return "failed";
    }
  }

  async function processPayload(payload) {
    const entries = Array.isArray(payload?.entry) ? payload.entry : [];
    for (const entry of entries) {
      const changes = Array.isArray(entry?.changes) ? entry.changes : [];
      for (const change of changes) {
        const statuses = Array.isArray(change?.value?.statuses) ? change.value.statuses : [];
        for (const st of statuses) {
          if (st?.status === "failed") {
            const errors = Array.isArray(st.errors)
              ? st.errors.map((err) => ({
                  code: err?.code,
                  title: err?.title,
                }))
              : [];
            logger.error("WhatsApp delivery status failed:", JSON.stringify({ status: "failed", errors }));
          }
        }
      }
    }

    const authorizedNumbers = parseAuthorizedNumbers(env);
    const expectedPhoneNumberId = env.META_PHONE_NUMBER_ID
      ? String(env.META_PHONE_NUMBER_ID)
      : null;
    const results = [];
    for (const message of extractIncomingMessages(payload)) {
      if (expectedPhoneNumberId && message.phoneNumberId
        && message.phoneNumberId !== expectedPhoneNumberId) {
        results.push({ id: message.id, status: "ignored_other_number" });
        continue;
      }
      const authorized = authorizedNumbers.has(message.from);
      logger.log(
        "WhatsApp recebido:",
        JSON.stringify(summarizeIncomingMessage(message, authorized))
      );
      if (!authorized) {
        results.push({ id: message.id, status: "ignored_unauthorized" });
        continue;
      }
      const now = nowFn();
      pruneSeen(now);
      if (message.id && seen.has(message.id)) {
        results.push({ id: message.id, status: "duplicate" });
        continue;
      }
      if (message.id) seen.set(message.id, now);

      let replyText = DEFAULT_ACK_TEXT;
      if (onCommand) {
        try {
          const commandReply = await onCommand(message);
          if (commandReply === null) {
            // Comando já tratado (dedupe persistente da #69): não
            // responder de novo à reentrega da Meta.
            replyText = null;
          } else if (typeof commandReply === "string" && commandReply.trim()) {
            replyText = commandReply.trim().slice(0, 4096);
          }
        } catch (error) {
          logger.error(
            "Erro ao processar comando do WhatsApp:",
            error && error.message ? error.message : error
          );
          replyText = "Recebi sua mensagem, mas tive um problema para "
            + "processar agora. Tente de novo em instantes, por favor.";
        }
      }
      const replyStatus = replyText
        ? await sendTextReply(message.from, replyText, message.id)
        : "skipped_duplicate";
      results.push({ id: message.id, status: "processed", replyStatus });
    }
    return results;
  }

  return { processPayload };
}

module.exports = {
  DEFAULT_ACK_TEXT,
  createWhatsAppWebhookProcessor,
  extractIncomingMessages,
  maskNumber,
  parseAuthorizedNumbers,
  summarizeIncomingMessage,
  verifyWebhookChallenge,
  verifyWebhookSignature,
};
