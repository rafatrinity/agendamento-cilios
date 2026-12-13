"use strict";

// Comandos em linguagem natural pelo WhatsApp (issue #69, épica #66),
// com os limites de segurança da #70.
//
// Decisão: parser DETERMINÍSTICO em português simples, sem IA externa.
// Motivos: o vocabulário é pequeno e conhecido (8 procedimentos, preço,
// promoção, bloquear/desbloquear, consultar, desfazer), o comportamento
// é previsível e testável, não há custo nem dependência de rede além do
// Firestore, e nenhuma interpretação criativa altera preço. Pedido que o
// parser não entende com certeza gera pergunta de esclarecimento com
// exemplos — nunca chute. E nenhuma alteração é aplicada sem o "sim"
// explícito da profissional na conversa.
//
// Estado durável no Firestore (coleções próprias, via REST, mesmo
// padrão de catalog.js/pix-store.js):
// - `whatsapp_processed`: um documento por message id já tratado
//   (idempotência entre reentregas da Meta e reinícios do Cloud Run).
// - `whatsapp_state`: um documento por número autorizado (id = hash do
//   número, nunca o número) com o comando aguardando confirmação e a
//   última alteração aplicada (para o "desfaz").
// - `whatsapp_audit`: registro de cada alteração aplicada (quem, quando,
//   comando, antes/depois). Nunca guarda número completo nem segredo.
// Sem Firestore configurado, comandos de alteração não são aplicados:
// a resposta explica que ainda não está ativo. Consulta também exige a
// store para dedupe persistente; sem ela, nada é processado aqui e o
// webhook responde o texto padrão.

const crypto = require("crypto");
const { decodeFields, encodeFields } = require("./catalog");

const PENDING_TTL_MS = 10 * 60_000;
const MAX_BLOCK_DAYS = 90;
const TIME_ZONE = "America/Sao_Paulo";

const HELP_TEXT = [
  "Posso te ajudar por aqui 😊 Exemplos do que você pode me pedir:",
  "• \"quais são os preços?\"",
  "• \"volume brasileiro agora é 120\"",
  "• \"promoção: russo 150 até domingo\"",
  "• \"bloqueia o egípcio por 3 dias\" (acabou o material)",
  "• \"desbloqueia o fio a fio\" (chegou material)",
  "• \"manutenção do brasileiro 90\"",
  "• \"desfaz\" (volta a última alteração)",
  "Antes de mudar qualquer coisa no site, eu sempre peço sua confirmação.",
].join("\n");

function normalizeText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function formatPrice(value) {
  const number = Number(value);
  const text = Number.isInteger(number)
    ? String(number)
    : number.toFixed(2).replace(".", ",");
  return `R$ ${text}`;
}

function formatDateBr(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: TIME_ZONE, day: "2-digit", month: "2-digit",
  }).format(date);
}

// Fim do dia (23:59:59) em America/Sao_Paulo para uma data local
// (ano/mês/dia). O Brasil não tem mais horário de verão, então o
// deslocamento é fixo em -03:00.
function endOfDayIso(year, month, day) {
  return new Date(Date.UTC(year, month - 1, day, 23 + 3, 59, 59)).toISOString();
}

function localDateParts(nowMs) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
    weekday: "short",
  }).formatToParts(new Date(nowMs));
  const get = (type) => parts.find((part) => part.type === type)?.value;
  const weekdays = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    weekday: weekdays[get("weekday")],
  };
}

const WEEKDAY_WORDS = {
  domingo: 0, segunda: 1, terca: 2, quarta: 3, quinta: 4, sexta: 5, sabado: 6,
};

// "até domingo", "até amanhã", "até 20/12", "por 3 dias" -> ISO do fim
// do dia limite, ou null se não houver prazo reconhecível.
function parseDeadline(normalized, nowMs) {
  const daysMatch = /\bpor\s+(\d{1,3}|um|dois|duas|tres|quatro|cinco|seis|sete|oito|nove|dez|quinze|trinta)\s+dias?\b/
    .exec(normalized);
  if (daysMatch) {
    const words = {
      um: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5, seis: 6,
      sete: 7, oito: 8, nove: 9, dez: 10, quinze: 15, trinta: 30,
    };
    const days = words[daysMatch[1]] || Number(daysMatch[1]);
    if (days >= 1 && days <= MAX_BLOCK_DAYS) {
      return { iso: new Date(nowMs + days * 24 * 60 * 60_000).toISOString(), days };
    }
    return { invalid: true };
  }
  const local = localDateParts(nowMs);
  if (/\bate\s+amanha\b/.test(normalized)) {
    const tomorrow = new Date(Date.UTC(local.year, local.month - 1, local.day + 1));
    return {
      iso: endOfDayIso(
        tomorrow.getUTCFullYear(), tomorrow.getUTCMonth() + 1, tomorrow.getUTCDate()
      ),
    };
  }
  if (/\bate\s+hoje\b/.test(normalized)) {
    return { iso: endOfDayIso(local.year, local.month, local.day) };
  }
  const weekdayMatch = /\bate\s+(domingo|segunda|terca|quarta|quinta|sexta|sabado)(?:-feira)?\b/
    .exec(normalized);
  if (weekdayMatch) {
    const target = WEEKDAY_WORDS[weekdayMatch[1]];
    let ahead = (target - local.weekday + 7) % 7;
    if (ahead === 0) ahead = 7; // "até domingo" num domingo = próximo domingo
    const date = new Date(Date.UTC(local.year, local.month - 1, local.day + ahead));
    return {
      iso: endOfDayIso(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()),
    };
  }
  const dateMatch = /\bate\s+(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/.exec(normalized);
  if (dateMatch) {
    const day = Number(dateMatch[1]);
    const month = Number(dateMatch[2]);
    let year = dateMatch[3] ? Number(dateMatch[3]) : local.year;
    if (year < 100) year += 2000;
    if (day >= 1 && day <= 31 && month >= 1 && month <= 12) {
      let iso = endOfDayIso(year, month, day);
      if (!dateMatch[3] && Date.parse(iso) < nowMs) {
        iso = endOfDayIso(year + 1, month, day);
      }
      return { iso };
    }
    return { invalid: true };
  }
  return null;
}

// Apelidos de cada procedimento (texto já normalizado, sem acento).
// "arabe" entra como apelido do egípcio porque é como ele às vezes é
// chamado na conversa; a confirmação mostra o nome oficial antes de
// aplicar, então um engano é barrado no "sim/não".
const PROCEDURE_ALIASES = [
  { base: "brasileiro", aliases: ["volume brasileiro", "brasileiro"] },
  { base: "russo", aliases: ["volume russo", "russo"] },
  { base: "egipcio", aliases: ["volume egipcio", "egipcio", "volume arabe", "arabe", "efeito pluma", "pluma"] },
  { base: "fio-a-fio", aliases: ["fio a fio"] },
];

const BASE_TO_IDS = {
  brasileiro: { colocacao: "volume-brasileiro", manutencao: "manutencao-brasileiro" },
  russo: { colocacao: "volume-russo", manutencao: "manutencao-russo" },
  egipcio: { colocacao: "volume-egipcio", manutencao: "manutencao-egipcio" },
  "fio-a-fio": { colocacao: "fio-a-fio", manutencao: "manutencao-fio-a-fio" },
};

function findProcedures(normalized) {
  const found = [];
  for (const { base, aliases } of PROCEDURE_ALIASES) {
    if (aliases.some((alias) => new RegExp(`\\b${alias}\\b`).test(normalized))) {
      found.push(base);
    }
  }
  return found;
}

function parsePrice(normalized) {
  // Percentual primeiro: "20% de desconto", "desconto de 20%".
  const percent = /(\d{1,3})\s*%/.exec(normalized);
  // Valor em reais: "120", "R$ 120", "120 reais", "120,50". Ignora
  // números que são prazo ("por 3 dias", "até 20/12").
  const withoutDeadline = normalized
    .replace(/\bpor\s+\d{1,3}\s+dias?\b/g, " ")
    .replace(/\bate\s+\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g, " ");
  const value = /(?:r\$\s*)?(\d{2,5})(?:[.,](\d{2}))?\s*(?:reais)?\b/
    .exec(withoutDeadline.replace(/\d{1,3}\s*%/g, " "));
  return {
    percent: percent ? Number(percent[1]) : null,
    price: value ? Number(`${value[1]}.${value[2] || "0"}`) : null,
  };
}

// Interpreta a mensagem. Retorna { kind, ... } ou { kind: "clarify",
// text } quando não dá para ter certeza. Nunca decide sozinho.
function parseCommand(text, nowMs = Date.now()) {
  const normalized = normalizeText(text);
  if (!normalized) return { kind: "clarify", text: HELP_TEXT };

  if (/^(sim|s|confirmo|confirmado|pode|isso|isso mesmo|ok|ta bom|fechado)[!. ]*$/.test(normalized)) {
    return { kind: "confirm" };
  }
  if (/^(nao|n|cancela|cancelar|deixa|esquece)[!. ]*$/.test(normalized)) {
    return { kind: "cancel" };
  }
  if (/\b(ajuda|menu|comandos|o que voce faz|como funciona)\b/.test(normalized)) {
    return { kind: "help" };
  }
  if (/\b(desfaz|desfazer|volta o preco|voltar atras)\b/.test(normalized)
    || /^desfazer?\b/.test(normalized)) {
    return { kind: "undo" };
  }
  if ((/\b(precos|quanto custa|quanto ta|quanto esta|disponive|o que tem|lista|cardapio|catalogo)\b/
    .test(normalized)
    || /\b(qual|quais|quanto)\b[^.]*\bpreco\b/.test(normalized))
    && !/\b(bloque|desbloque|promocao|desconto)\b/.test(normalized)
    && parsePrice(normalized).price === null) {
    return { kind: "query" };
  }

  const bases = findProcedures(normalized);
  if (bases.length === 0) {
    return {
      kind: "clarify",
      text: "Não entendi qual procedimento é 🤔 Pode falar o nome dele? "
        + "Exemplo: \"volume brasileiro agora é 120\" ou \"bloqueia o egípcio por 3 dias\".\n\n"
        + HELP_TEXT,
    };
  }
  if (bases.length > 1) {
    return {
      kind: "clarify",
      text: "Você falou de mais de um procedimento de uma vez. "
        + "Me pede um de cada vez, por favor? Assim eu não confundo os preços 😊",
    };
  }
  const maintenance = /\bmanutencao\b/.test(normalized);
  const procedureId = BASE_TO_IDS[bases[0]][maintenance ? "manutencao" : "colocacao"];
  const deadline = parseDeadline(normalized, nowMs);
  if (deadline?.invalid) {
    return {
      kind: "clarify",
      text: `Esse prazo eu não consegui entender. Pode falar de outro jeito? `
        + `Exemplo: "por 3 dias" ou "até domingo" (no máximo ${MAX_BLOCK_DAYS} dias).`,
    };
  }

  const isUnblock = /\b(desbloque\w*|libera\w*|volta\w*|reativa\w*|chegou (o )?material)\b/
    .test(normalized);
  const isBlock = !isUnblock
    && /\b(bloque\w*|pausa\w*|indisponivel|acabou (o )?material|sem material|tira do site|esconde)\b/
      .test(normalized);
  if (isUnblock) return { kind: "unblock", procedureId };
  if (isBlock) {
    return { kind: "block", procedureId, blockedUntil: deadline?.iso || null, days: deadline?.days || null };
  }

  const { percent, price } = parsePrice(normalized);
  const isPromo = /\b(promocao|black friday|desconto|oferta)\b/.test(normalized);
  if (/\b(encerra|acaba|termina|tira|remove|cancela)\b[^.]*\bpromocao\b/.test(normalized)) {
    return { kind: "end_promo", procedureId };
  }
  if (price === null && percent === null) {
    return {
      kind: "clarify",
      text: "Entendi o procedimento, mas não o valor 🤔 "
        + "Exemplo: \"volume brasileiro agora é 120\" ou \"promoção: russo 150 até domingo\".",
    };
  }
  if (isPromo || percent !== null) {
    return {
      kind: "promo", procedureId, price, percent,
      promoUntil: deadline?.iso || null,
    };
  }
  return { kind: "price", procedureId, price };
}

function limitsFromEnv(env = {}) {
  const number = (name, fallback) => {
    const value = Number(env[name]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  return {
    minPrice: number("WHATSAPP_COMMAND_MIN_PRICE", 30),
    maxPrice: number("WHATSAPP_COMMAND_MAX_PRICE", 1000),
    maxDiscountPercent: number("WHATSAPP_COMMAND_MAX_DISCOUNT_PERCENT", 60),
  };
}

function hashNumber(digits) {
  return crypto.createHash("sha256").update(String(digits)).digest("hex").slice(0, 32);
}

function maskNumber(digits) {
  const value = String(digits || "").replace(/\D/g, "");
  return value ? `***${value.slice(-4)}` : "***";
}

// Store em memória para testes. A de produção é a do Firestore abaixo;
// as duas têm a mesma interface.
function createMemoryCommandStore() {
  const processed = new Set();
  const states = new Map();
  const audits = [];
  return {
    kind: "memory",
    audits,
    async claimMessage(id) {
      if (processed.has(id)) return false;
      processed.add(id);
      return true;
    },
    async getState(key) {
      return states.get(key) || null;
    },
    async setState(key, state) {
      states.set(key, { ...state });
    },
    async appendAudit(record) {
      audits.push({ ...record });
    },
  };
}

// Store Firestore via REST. Documentos são mapas simples; objetos
// aninhados (pending/lastChange/before/after) vão como JSON em texto
// para manter encode/decode simples e auditável.
function createFirestoreCommandStore(options = {}) {
  const projectId = String(options.projectId || "").trim();
  if (!projectId) throw new Error("FIRESTORE_PROJECT_ID não configurado para comandos.");
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 5_000;
  const fetchImpl = options.fetchImpl || fetch;
  const database = String(options.database || "(default)").trim();
  const baseUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}`
    + `/databases/${encodeURIComponent(database)}/documents`;
  let authClientPromise = null;

  async function accessToken() {
    if (typeof options.tokenFn === "function") return options.tokenFn();
    if (!authClientPromise) {
      const { GoogleAuth } = require("google-auth-library");
      authClientPromise = new GoogleAuth({
        scopes: ["https://www.googleapis.com/auth/datastore"],
      }).getClient();
    }
    const client = await authClientPromise;
    const { token } = await client.getAccessToken();
    return token;
  }

  async function request(path, { method = "GET", body } = {}) {
    const token = await accessToken();
    const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    let payload = null;
    try { payload = await response.json(); } catch { payload = null; }
    return { ok: response.ok, status: response.status, payload };
  }

  async function createDoc(collection, id, record) {
    const { ok, status } = await request(
      `/${encodeURIComponent(collection)}?documentId=${encodeURIComponent(id)}`,
      { method: "POST", body: { fields: encodeFields(record) } }
    );
    if (status === 409) return false;
    if (!ok) throw new Error(`Firestore respondeu HTTP ${status} em ${collection}.`);
    return true;
  }

  return {
    kind: "firestore",
    async claimMessage(id, record = {}) {
      return createDoc("whatsapp_processed", id, {
        ...record, processedAt: new Date().toISOString(),
      });
    },
    async getState(key) {
      const { ok, status, payload } = await request(
        `/whatsapp_state/${encodeURIComponent(key)}`
      );
      if (status === 404) return null;
      if (!ok) throw new Error(`Firestore respondeu HTTP ${status} ao ler estado.`);
      const record = decodeFields(payload && payload.fields);
      return {
        pendingJson: record.pendingJson || null,
        lastChangeJson: record.lastChangeJson || null,
        updatedAt: record.updatedAt || null,
      };
    },
    async setState(key, state) {
      const { ok, status } = await request(
        `/whatsapp_state/${encodeURIComponent(key)}`,
        { method: "PATCH", body: { fields: encodeFields(state) } }
      );
      if (!ok) throw new Error(`Firestore respondeu HTTP ${status} ao salvar estado.`);
    },
    async appendAudit(record) {
      const id = `${Date.now()}-${crypto.randomBytes(6).toString("hex")}`;
      await createDoc("whatsapp_audit", id, record);
    },
  };
}

function createConfiguredCommandStore(env = process.env, options = {}) {
  const mode = String(env.WHATSAPP_COMMAND_STORE || "").trim().toLowerCase();
  const projectId = env.FIRESTORE_PROJECT_ID || env.GOOGLE_CLOUD_PROJECT;
  if (mode === "off" || mode === "static" || !projectId) return null;
  try {
    return createFirestoreCommandStore({
      projectId, fetchImpl: options.fetchImpl, tokenFn: options.tokenFn,
      timeoutMs: options.timeoutMs,
    });
  } catch (err) {
    console.error("Comandos WhatsApp mal configurados:", err.message);
    return null;
  }
}

function describeProcedure(proc) {
  const status = proc.available ? "disponível ✅" : "indisponível ⛔";
  const promo = proc.originalPrice && proc.originalPrice > proc.price
    ? ` (promoção, era ${formatPrice(proc.originalPrice)}`
      + `${proc.promoUntil ? ` até ${formatDateBr(proc.promoUntil)}` : ""})`
    : "";
  const blocked = proc.blockedUntil && Date.parse(proc.blockedUntil) > Date.now()
    ? `, bloqueado até ${formatDateBr(proc.blockedUntil)}`
    : "";
  return `• ${proc.name}: ${formatPrice(proc.price)}${promo} — ${status}${blocked}`;
}

// Monta a alteração proposta (patch + resumo) a partir do comando e do
// catálogo atual. Retorna { patch, summary, doneText } ou { error }.
function buildChange(command, proc, limits, nowMs) {
  const name = proc.name;
  const checkPrice = (price, reference) => {
    if (!Number.isFinite(price) || price < limits.minPrice || price > limits.maxPrice) {
      return `Esse valor não posso colocar: o preço precisa ficar entre `
        + `${formatPrice(limits.minPrice)} e ${formatPrice(limits.maxPrice)}. `
        + `Nada foi alterado.`;
    }
    if (reference && price < reference) {
      const discount = ((reference - price) / reference) * 100;
      if (discount > limits.maxDiscountPercent) {
        return `Esse desconto é maior do que o permitido `
          + `(${limits.maxDiscountPercent}% no máximo). Nada foi alterado.`;
      }
    }
    return null;
  };

  switch (command.kind) {
    case "price": {
      const error = checkPrice(command.price, proc.originalPrice || proc.price);
      if (error) return { error };
      if (command.price === proc.price && !proc.promoUntil) {
        return { error: `${name} já está ${formatPrice(proc.price)} no site. Nada para mudar 😊` };
      }
      return {
        patch: { price: command.price, originalPrice: null, promoUntil: null },
        summary: `${name} de ${formatPrice(proc.price)} para ${formatPrice(command.price)}`,
        doneText: `Pronto! ${name} agora é ${formatPrice(command.price)} no site ✅`,
      };
    }
    case "promo": {
      const fullPrice = proc.originalPrice || proc.price;
      const price = command.percent !== null && command.percent !== undefined
        ? Math.round(fullPrice * (1 - command.percent / 100))
        : command.price;
      const error = checkPrice(price, fullPrice);
      if (error) return { error };
      if (price >= fullPrice) {
        return {
          error: `Promoção precisa ser menor que o preço cheio `
            + `(${formatPrice(fullPrice)}). Nada foi alterado.`,
        };
      }
      const untilText = command.promoUntil
        ? ` até ${formatDateBr(command.promoUntil)} (depois volta sozinho para ${formatPrice(fullPrice)})`
        : " (sem data para acabar; me fala \"encerra a promoção\" quando quiser voltar)";
      return {
        patch: { price, originalPrice: fullPrice, promoUntil: command.promoUntil || null },
        summary: `promoção do ${name}: de ${formatPrice(fullPrice)} por ${formatPrice(price)}${untilText}`,
        doneText: `Pronto! Promoção no site: ${name} por ${formatPrice(price)}${untilText} ✅`,
      };
    }
    case "end_promo": {
      if (!proc.originalPrice) {
        return { error: `${name} não está em promoção agora. Nada para mudar 😊` };
      }
      return {
        patch: { price: proc.originalPrice, originalPrice: null, promoUntil: null },
        summary: `encerrar a promoção do ${name} e voltar para ${formatPrice(proc.originalPrice)}`,
        doneText: `Pronto! ${name} voltou para ${formatPrice(proc.originalPrice)} no site ✅`,
      };
    }
    case "block": {
      if (!proc.available && !command.blockedUntil) {
        return { error: `${name} já está indisponível no site. Nada para mudar 😊` };
      }
      if (command.blockedUntil) {
        const returnText = command.days
          ? `por ${command.days} ${command.days === 1 ? "dia" : "dias"}`
          : `até ${formatDateBr(command.blockedUntil)}`;
        return {
          patch: { blockedUntil: command.blockedUntil },
          summary: `bloquear ${name} ${returnText} (volta sozinho depois)`,
          doneText: `Pronto! ${name} ficou indisponível no site ${returnText} e volta sozinho ✅`,
        };
      }
      return {
        patch: { available: false, blockedUntil: null },
        summary: `deixar ${name} indisponível no site (até você me pedir para desbloquear)`,
        doneText: `Pronto! ${name} ficou indisponível no site ✅ `
          + `Quando quiser, me fala "desbloqueia o ${name.toLowerCase()}".`,
      };
    }
    case "unblock": {
      if (proc.available && !proc.blockedUntil) {
        return { error: `${name} já está disponível no site. Nada para mudar 😊` };
      }
      return {
        patch: { available: true, blockedUntil: null },
        summary: `desbloquear ${name} (volta a aparecer disponível no site)`,
        doneText: `Pronto! ${name} está disponível no site de novo ✅`,
      };
    }
    default:
      return { error: HELP_TEXT };
  }
}

// Serviço de comandos: recebe a mensagem autorizada e devolve o texto
// de resposta. Alteração só depois do "sim"; estado e auditoria na
// store; catálogo atualizado via catalogService.updateProcedure.
function createWhatsAppCommandService(options = {}) {
  const catalogService = options.catalogService;
  const store = options.store || null;
  const env = options.env || process.env;
  const limits = options.limits || limitsFromEnv(env);
  const nowFn = options.nowFn || (() => Date.now());
  const logger = options.logger || console;
  const recentByNumber = new Map(); // flood: máx. 20 msgs/min por número

  function floodLimited(key, nowMs) {
    const recent = (recentByNumber.get(key) || []).filter((at) => nowMs - at < 60_000);
    recent.push(nowMs);
    recentByNumber.set(key, recent);
    return recent.length > 20;
  }

  async function applyChange({ key, from, pending, nowMs }) {
    const updated = await catalogService.updateProcedure(
      pending.procedureId, pending.patch
    );
    if (!updated) {
      return "Não consegui salvar a alteração agora 😕 Nada foi mudado. "
        + "Tenta de novo em instantes, por favor.";
    }
    const audit = {
      who: maskNumber(from),
      whoHash: key,
      at: new Date(nowMs).toISOString(),
      command: String(pending.commandText || "").slice(0, 500),
      procedureId: pending.procedureId,
      summary: pending.summary,
      beforeJson: JSON.stringify(pending.before),
      afterJson: JSON.stringify(pending.patch),
      confirmed: true,
    };
    await store.appendAudit(audit);
    const state = await store.getState(key);
    await store.setState(key, {
      pendingJson: null,
      lastChangeJson: JSON.stringify({
        procedureId: pending.procedureId,
        summary: pending.summary,
        before: pending.before,
        at: audit.at,
      }),
      updatedAt: audit.at,
    });
    return pending.doneText;
  }

  async function handleMessage(message) {
    const nowMs = nowFn();
    const from = String(message.from || "");
    const key = hashNumber(from);
    if (!store || !catalogService?.updateProcedure) {
      return "Recebi sua mensagem ✅ Os comandos pelo WhatsApp ainda não "
        + "estão ativos. Assim que estiverem, você vai poder alterar "
        + "preços e disponibilidade por aqui mesmo.";
    }
    if (floodLimited(key, nowMs)) {
      return "Recebi muitas mensagens seguidas 😅 Aguarda um minutinho "
        + "e me manda de novo, por favor.";
    }
    // Idempotência persistente: reentrega da Meta não repete comando
    // nem confirmação.
    if (message.id) {
      const claimed = await store.claimMessage(message.id, {
        who: maskNumber(from), whoHash: key,
      });
      if (!claimed) return null; // duplicada: webhook não responde de novo
    }

    const state = await store.getState(key);
    const pending = state?.pendingJson ? JSON.parse(state.pendingJson) : null;
    const command = parseCommand(message.text, nowMs);

    if (command.kind === "confirm" || command.kind === "cancel") {
      if (!pending || Date.parse(pending.expiresAt) < nowMs) {
        if (pending) {
          await store.setState(key, {
            pendingJson: null,
            lastChangeJson: state?.lastChangeJson || null,
            updatedAt: new Date(nowMs).toISOString(),
          });
        }
        return "Não tem nenhuma alteração esperando confirmação agora 😊 "
          + "Me fala o que você quer mudar. Exemplo: \"volume brasileiro agora é 120\".";
      }
      if (command.kind === "cancel") {
        await store.setState(key, {
          pendingJson: null,
          lastChangeJson: state?.lastChangeJson || null,
          updatedAt: new Date(nowMs).toISOString(),
        });
        return "Tudo bem, cancelei 👍 Nada foi alterado no site.";
      }
      return applyChange({ key, from, pending, nowMs });
    }

    if (command.kind === "help") return HELP_TEXT;
    if (command.kind === "clarify") return command.text;

    const { procedures } = await catalogService.getCatalog();
    const byId = Object.fromEntries(procedures.map((proc) => [proc.id, proc]));

    if (command.kind === "query") {
      return "Preços e disponibilidade no site agora:\n"
        + procedures.map(describeProcedure).join("\n");
    }

    if (command.kind === "undo") {
      const last = state?.lastChangeJson ? JSON.parse(state.lastChangeJson) : null;
      if (!last) {
        return "Não encontrei nenhuma alteração sua para desfazer 😊";
      }
      const proc = byId[last.procedureId];
      const undoPending = {
        procedureId: last.procedureId,
        patch: last.before,
        before: snapshotOf(proc),
        summary: `desfazer a última alteração (${last.summary})`,
        doneText: `Pronto! Desfiz a alteração: ${proc ? proc.name : last.procedureId} `
          + "voltou ao que era antes ✅",
        commandText: message.text,
        expiresAt: new Date(nowMs + PENDING_TTL_MS).toISOString(),
      };
      await store.setState(key, {
        pendingJson: JSON.stringify(undoPending),
        lastChangeJson: state?.lastChangeJson || null,
        updatedAt: new Date(nowMs).toISOString(),
      });
      return `Entendi: ${undoPending.summary}. Confirma? Responda sim ou não.`;
    }

    const proc = byId[command.procedureId];
    if (!proc) {
      return "Não encontrei esse procedimento 🤔 Me fala o nome de novo, por favor?";
    }
    const change = buildChange(command, proc, limits, nowMs);
    if (change.error) return change.error;

    const newPending = {
      procedureId: proc.id,
      patch: change.patch,
      before: snapshotOf(proc),
      summary: change.summary,
      doneText: change.doneText,
      commandText: message.text,
      expiresAt: new Date(nowMs + PENDING_TTL_MS).toISOString(),
    };
    await store.setState(key, {
      pendingJson: JSON.stringify(newPending),
      lastChangeJson: state?.lastChangeJson || null,
      updatedAt: new Date(nowMs).toISOString(),
    });
    logger.log("Comando WhatsApp aguardando confirmação:", maskNumber(from), change.summary);
    return `Entendi: ${change.summary}. Confirma? Responda sim ou não.`;
  }

  function snapshotOf(proc) {
    if (!proc) return {};
    return {
      price: proc.price,
      originalPrice: proc.originalPrice ?? null,
      promoUntil: proc.promoUntil ?? null,
      available: proc.available,
      blockedUntil: proc.blockedUntil ?? null,
    };
  }

  return { handleMessage };
}

module.exports = {
  HELP_TEXT,
  buildChange,
  createConfiguredCommandStore,
  createFirestoreCommandStore,
  createMemoryCommandStore,
  createWhatsAppCommandService,
  limitsFromEnv,
  parseCommand,
  parseDeadline,
};
