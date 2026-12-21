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
// Aviso de alteração (#76): toda alteração confirmada e aplicada
// avisa o Rafael (WHATSAPP_CHANGE_NOTIFY_NUMBER) com antes/depois,
// quem e quando, reaproveitando o registro de auditoria. Falha no
// aviso nunca bloqueia nem desfaz a alteração da Amanda; é só logada
// de forma sanitizada. Desligável com WHATSAPP_CHANGE_NOTIFY_ENABLED=off.
// Janela de 24h: o aviso é texto livre; fora da janela a Meta pode
// recusar e a falha fica no log (o template aprovado existente é de
// agendamento, não serve para este aviso). Alteração feita pelo
// próprio Rafael não gera aviso para ele mesmo.
// Bloqueio de horário/dia (#77): evento de bloqueio no Google
// Calendar da profissional. Decisão vs camada própria: o /freebusy e
// a checagem de conflito do /book já leem o Calendar, então o site
// para de oferecer o horário sem nenhuma camada nova para manter em
// sincronia; a Amanda vê o bloqueio na agenda dela e pode apagar
// manualmente; desfazer/desbloquear apaga o evento. Contra: depende
// da API do Calendar (já dependência do agendamento) e exige marcar
// os eventos de bloqueio (extendedProperties) para não confundir com
// agendamento de cliente na contagem de conflitos. A cliente só vê
// horário indisponível, sem motivo.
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
  "• \"amanhã não trabalho\" / \"bloqueia dia 25/12\"",
  "• \"sexta trabalho até as 15h\" / \"sexta só a partir das 11h\"",
  "• \"bloqueia sexta das 14h às 16h\" / \"tira o bloqueio de sexta\"",
  "• \"quais dias estão bloqueados?\"",
  "• \"desfaz\" (volta a última alteração)",
  "Se esquecer os comandos, é só perguntar: \"o que eu posso fazer?\"",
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

// "até domingo", "até amanhã", "até 20/12", "dia 30/12" (sem o
// "até", igual a "até 30/12"), "por 3 dias" -> ISO do fim
// do dia limite, ou null se não houver prazo reconhecível. Prazo maior
// que MAX_BLOCK_DAYS volta com `tooLong` (quem chama decide: bloqueio
// recusa; promoção pode ter validade longa, confirmada no resumo).
// Data inexistente (31/02) ou no passado com ano explícito volta
// `invalid` com o motivo, para a resposta explicar em português.
function parseDeadline(normalized, nowMs) {
  const daysMatch = /\bpor\s+(\d+|um|dois|duas|tres|quatro|cinco|seis|sete|oito|nove|dez|quinze|trinta)\s+dias?\b/
    .exec(normalized);
  if (daysMatch) {
    const words = {
      um: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5, seis: 6,
      sete: 7, oito: 8, nove: 9, dez: 10, quinze: 15, trinta: 30,
    };
    const days = words[daysMatch[1]] || Number(daysMatch[1]);
    if (!Number.isFinite(days) || days < 1) return { invalid: true, reason: "bad" };
    return {
      iso: new Date(nowMs + days * 24 * 60 * 60_000).toISOString(),
      days,
      tooLong: days > MAX_BLOCK_DAYS,
    };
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
  const dateMatch = /\b(?:ate|dia)\s+(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/.exec(normalized);
  if (dateMatch) {
    const day = Number(dateMatch[1]);
    const month = Number(dateMatch[2]);
    let year = dateMatch[3] ? Number(dateMatch[3]) : local.year;
    if (year < 100) year += 2000;
    // Data precisa existir no calendário: 31/02 não rola para março.
    const probe = new Date(Date.UTC(year, month - 1, day));
    const exists = day >= 1 && month >= 1 && month <= 12
      && probe.getUTCFullYear() === year
      && probe.getUTCMonth() === month - 1
      && probe.getUTCDate() === day;
    if (!exists) return { invalid: true, reason: "bad_date" };
    let iso = endOfDayIso(year, month, day);
    if (Date.parse(iso) < nowMs) {
      // Com ano explícito, data passada é erro de digitação: recusar.
      // Sem ano, "até 10/12" em 13/12 quer dizer o próximo 10/12.
      if (dateMatch[3]) return { invalid: true, reason: "past" };
      year += 1;
      iso = endOfDayIso(year, month, day);
    }
    const todayUtc = Date.UTC(local.year, local.month - 1, local.day);
    const targetUtc = Date.UTC(year, month - 1, day);
    const daysAhead = Math.round((targetUtc - todayUtc) / 86_400_000);
    return { iso, tooLong: daysAhead > MAX_BLOCK_DAYS };
  }
  return null;
}

// --- Bloqueio de horário/dia (#77) ---
const OPEN_MINUTES = 8 * 60;
const CLOSE_MINUTES = 21 * 60;
const MAX_SCHEDULE_AHEAD_DAYS = 90;
const WEEKDAY_NAMES = [
  "domingo", "segunda-feira", "terça-feira", "quarta-feira",
  "quinta-feira", "sexta-feira", "sábado",
];

function dateIsoOf(year, month, day) {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function minutesLabel(minutes) {
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  return minute ? `${hour}h${String(minute).padStart(2, "0")}` : `${hour}h`;
}

function scheduleDateLabel(block) {
  const [year, month, day] = block.dateIso.split("-").map(Number);
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return `${WEEKDAY_NAMES[weekday]}, ${String(day).padStart(2, "0")}/`
    + `${String(month).padStart(2, "0")}/${year}`;
}

function scheduleSummary(block) {
  const label = scheduleDateLabel(block);
  if (block.startMin <= OPEN_MINUTES && block.endMin >= CLOSE_MINUTES) {
    return `${label}: sem atendimento o dia todo`;
  }
  if (block.startMin <= OPEN_MINUTES) {
    return `${label}: atendimento só a partir das ${minutesLabel(block.endMin)}`;
  }
  if (block.endMin >= CLOSE_MINUTES) {
    return `${label}: atendimento só até as ${minutesLabel(block.startMin)}`;
  }
  return `${label}: sem atendimento das ${minutesLabel(block.startMin)} `
    + `às ${minutesLabel(block.endMin)}`;
}

// Resolve a data falada (hoje/amanhã/dia da semana/DD/MM) no fuso do
// salão. Retorna { dateIso, weekday } ou { error } explicando.
function resolveScheduleDate(normalized, nowMs) {
  const local = localDateParts(nowMs);
  const todayUtc = Date.UTC(local.year, local.month - 1, local.day);
  const finish = (targetUtc) => {
    const date = new Date(targetUtc);
    const daysAhead = Math.round((targetUtc - todayUtc) / 86_400_000);
    if (daysAhead < 0) {
      return { error: "Essa data já passou 🤔 Me fala um dia daqui para frente, por favor?" };
    }
    if (daysAhead > MAX_SCHEDULE_AHEAD_DAYS) {
      return {
        error: `Por aqui dá para bloquear até ${MAX_SCHEDULE_AHEAD_DAYS} dias `
          + "para frente. Me fala uma data mais perto? Nada foi alterado.",
      };
    }
    const weekday = date.getUTCDay();
    if (weekday === 0) {
      return {
        error: "Domingo o salão já não atende 😊 Não precisa bloquear. "
          + "Quer bloquear outro dia?",
      };
    }
    return {
      dateIso: dateIsoOf(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()),
      weekday,
      daysAhead,
    };
  };

  const weekdayMatch = /\b(domingo|segunda|terca|quarta|quinta|sexta|sabado)(?:-feira)?\b/
    .exec(normalized);
  const explicit = /\b(?:dia\s+)?(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/.exec(normalized);
  if (explicit) {
    const day = Number(explicit[1]);
    const month = Number(explicit[2]);
    let year = explicit[3] ? Number(explicit[3]) : local.year;
    if (year < 100) year += 2000;
    const probe = new Date(Date.UTC(year, month - 1, day));
    const exists = day >= 1 && month >= 1 && month <= 12
      && probe.getUTCFullYear() === year
      && probe.getUTCMonth() === month - 1
      && probe.getUTCDate() === day;
    if (!exists) {
      return { error: "Essa data não existe no calendário 🤔 Confere o dia e me fala de novo?" };
    }
    let targetUtc = Date.UTC(year, month - 1, day);
    if (targetUtc < todayUtc) {
      if (explicit[3]) {
        return { error: "Essa data já passou 🤔 Me fala um dia daqui para frente, por favor?" };
      }
      // Sem ano, "25/12" depois do Natal é o próximo 25/12; a
      // confirmação mostra a data por extenso, com ano.
      targetUtc = Date.UTC(year + 1, month - 1, day);
    }
    // "sexta dia 11/12": as duas formas precisam apontar o mesmo dia.
    // Se divergirem, esclarecer em vez de escolher uma em silêncio.
    if (weekdayMatch
      && new Date(targetUtc).getUTCDay() !== WEEKDAY_WORDS[weekdayMatch[1]]) {
      return {
        error: "O dia da semana e a data não batem 🤔 Confere e me fala "
          + "de novo, por favor? Nada foi alterado.",
      };
    }
    return finish(targetUtc);
  }
  if (/\bdepois de amanha\b/.test(normalized)) {
    return finish(todayUtc + 2 * 86_400_000);
  }
  if (/\bamanha\b/.test(normalized)) return finish(todayUtc + 86_400_000);
  if (/\bhoje\b/.test(normalized)) return finish(todayUtc);
  if (weekdayMatch) {
    const target = WEEKDAY_WORDS[weekdayMatch[1]];
    let ahead = (target - local.weekday + 7) % 7; // hoje, se for o dia
    // "próxima sexta" / "sexta que vem" é a semana seguinte, nunca
    // hoje nem a sexta imediata desta semana.
    const nextWeek = /\b(?:proxim[ao]\s+(?:domingo|segunda|terca|quarta|quinta|sexta|sabado)|(?:domingo|segunda|terca|quarta|quinta|sexta|sabado)(?:-feira)?\s+que\s+vem|proxima\s+semana|semana\s+que\s+vem)\b/
      .test(normalized);
    if (nextWeek) ahead += 7;
    return finish(todayUtc + ahead * 86_400_000);
  }
  return null;
}

function parseHourValue(normalized, pattern) {
  const match = pattern.exec(normalized);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = match[2] ? Number(match[2]) : 0;
  if (minute > 59) return { invalid: true };
  return { minutes: hour * 60 + minute };
}

// Comandos de agenda. Só entra aqui sem procedimento citado (com
// procedimento, "bloqueia o egípcio dia 30/12" continua sendo #69).
// Retorna null quando não é comando de agenda. Ambiguidade sempre
// esclarece: remoção de bloqueio nunca vira bloqueio, turno/janela
// nunca vira dia inteiro em silêncio e vários dias são um de cada vez.
function parseScheduleCommand(normalized, nowMs) {
  if (/\b(quais|que) dias (estao|tao) bloqueados\b/.test(normalized)
    || /\b(bloqueios|dias bloqueados|agenda bloqueada)\b/.test(normalized)) {
    return { kind: "schedule_query" };
  }

  const clarify = (text) => ({ kind: "clarify", text });
  // "tira/remove/cancela o bloqueio de sexta" é DESBLOQUEAR. O
  // substantivo "bloqueio" aqui não pode disparar o verbo de bloquear.
  const removeBlock = /\b(?:tira\w*|remove\w*|cancela\w*|apaga\w*|retira\w*)\b[^.]*\bbloqueio\b/
    .test(normalized);
  const unblock = removeBlock
    || /\b(desbloque\w*|libera\w*|volta a trabalhar|vou trabalhar)\b/
      .test(normalized);
  const blockVerb = /\bbloque(?:ia|ie|iar|ando|ado|ada)\w*\b/.test(normalized)
    || (/\bbloque\w*\b/.test(normalized) && !removeBlock);
  const negWork = /\bnao (?:trabalho|atendo|vou trabalhar|vou atender)\b/
    .test(normalized);
  const fullDayPhrase = /\b(nao trabalho|nao vou trabalhar|sem atendimento|folga|fechado|nao atendo)\b/
    .test(normalized);
  const explicitFullDay = /\b(?:dia todo|dia inteiro|o dia todo)\b/.test(normalized);

  // Janela explícita: "bloqueia sexta das 14h às 16h".
  const windowMatch = /\b(?:das|de|entre)\s+(\d{1,2})(?:[:h](\d{2}))?h?\s+(?:as|a|e|ate)\s+(\d{1,2})(?:[:h](\d{2}))?h?\b/
    .exec(normalized);
  const windowBlock = windowMatch ? {
    startMin: Number(windowMatch[1]) * 60 + Number(windowMatch[2] || 0),
    endMin: Number(windowMatch[3]) * 60 + Number(windowMatch[4] || 0),
    invalid: Number(windowMatch[2] || 0) > 59
      || Number(windowMatch[4] || 0) > 59,
  } : null;

  // Turno: manhã = 8h–12h, tarde = 12h–21h, sempre por extenso na
  // confirmação. "não trabalho à tarde" bloqueia a tarde; "só
  // trabalho de manhã" bloqueia a tarde (o inverso).
  const morning = /\bmanha\b/.test(normalized);
  const afternoon = /\btarde\b/.test(normalized);
  const workOnlyShift = /\b(?:so|apenas)\b[^.]*\b(?:trabalho|atendo|trabalhar|atender)\b/
    .test(normalized)
    || /\b(?:trabalho|atendo|trabalhar|atender)\s+(?:so|apenas)\b/
      .test(normalized);

  // Limites de atendimento: "sexta trabalho até as 15h" (bloqueia
  // depois das 15h) e "sexta só a partir das 11h" (bloqueia antes).
  // Com negação ("não trabalho até/a partir") o sentido inverte e é
  // tratado como bloqueio até/desde, nunca como limite de atendimento.
  const until = negWork ? null : parseHourValue(
    normalized,
    /\b(?:so ate|(?:trabalho|atendo|vou trabalhar|vou atender|trabalhar|atender)(?: so)? ate|encerro|fecho|paro|saio) (?:as )?(\d{1,2})(?:[:h](\d{2}))?h?\b/
  );
  const from = negWork ? null : parseHourValue(
    normalized,
    /\b(?:(?:comeco|comeca|inicio|abro|chego)(?: a trabalhar)? (?:as )?|so a partir d(?:as|e) |(?:trabalho|atendo|vou trabalhar|vou atender)(?: so)? a partir d(?:as|e) |so depois d(?:as|e) )(\d{1,2})(?:[:h](\d{2}))?h?\b/
  );
  // "bloqueia/não trabalho até as 15h" = sem atendimento até as 15h;
  // "bloqueia/não trabalho a partir das 15h" = sem atendimento depois.
  // "bloqueia até as 15h" sem "só/trabalho" é ambíguo com o limite de
  // atendimento, então esclarece em vez de chutar o lado.
  const blockUntil = negWork ? parseHourValue(
    normalized, /\bate (?:as )?(\d{1,2})(?:[:h](\d{2}))?h?\b/
  ) : null;
  const blockFrom = parseHourValue(
    normalized,
    /\b(?:bloque\w*|nao trabalho|nao atendo)\b[^.]*\ba partir d(?:as|e) (\d{1,2})(?:[:h](\d{2}))?h?\b/
  );
  const ambiguousBlockUntil = blockVerb && !negWork && !until
    && /\bate (?:as )?\d{1,2}(?:[:h]\d{2})?h?\b/.test(normalized)
    && !windowBlock;

  const hasShift = morning || afternoon;
  const hasAction = unblock || blockVerb || fullDayPhrase || until || from
    || blockUntil || blockFrom || windowBlock || hasShift;
  if (!hasAction) return null;

  // Vários dias de uma vez: um de cada vez, nunca só a primeira data
  // em silêncio. Data explícita + dia da semana do mesmo dia é a
  // única combinação aceita (validada em resolveScheduleDate).
  const explicitDates = [...normalized.matchAll(/\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g)];
  const weekdayRefs = [...normalized.matchAll(
    /\b(?:domingo|segunda|terca|quarta|quinta|sexta|sabado)(?:-feira)?\b/g
  )];
  const relativeText = normalized.replace(/\bdepois de amanha\b/g, " ");
  const relativeRefs = [
    ...relativeText.matchAll(/\b(?:hoje|amanha)\b/g),
  ].length + (/\bdepois de amanha\b/.test(normalized) ? 1 : 0);
  const bareSecondDay = /\bdias?\s+\d{1,2}\s+e\s+\d{1,2}\b/.test(normalized)
    || (explicitDates.length === 1
      && /\be\s+(?:dia\s+)?\d{1,2}\b(?!\s*\/)/.test(normalized));
  const multiDayDuration = /\bpor\s+(?:\d+|um|dois|duas|tres|quatro|cinco|seis|sete|oito|nove|dez|quinze|trinta)\s+dias?\b/
    .test(normalized)
    || /\b(?:semana toda|semana inteira)\b/.test(normalized);
  const dateRefs = explicitDates.length + weekdayRefs.length + relativeRefs;
  const sameDayPair = explicitDates.length === 1 && weekdayRefs.length === 1
    && relativeRefs === 0;
  if (bareSecondDay || multiDayDuration || (dateRefs > 1 && !sameDayPair)) {
    return clarify(
      "Por aqui eu bloqueio um dia de cada vez 😊 Me fala só o "
        + "primeiro dia, exemplo: \"bloqueia dia 25/12\". Depois você "
        + "me pede o próximo. Nada foi alterado."
    );
  }

  if (unblock && blockVerb && !removeBlock) {
    return clarify(
      "Você quer bloquear ou desbloquear? Me fala só um dos dois, "
        + "por favor 😊 Exemplo: \"bloqueia dia 25/12\" ou "
        + "\"tira o bloqueio de sexta\"."
    );
  }
  if (morning && afternoon) {
    return clarify(
      "Você falou de manhã e de tarde de uma vez 🤔 Quer bloquear o "
        + "dia todo ou só um turno? Exemplo: \"sexta não trabalho\" ou "
        + "\"sexta não trabalho à tarde\". Nada foi alterado."
    );
  }
  const intervalSpecs = [windowBlock, hasShift, until, from, blockUntil, blockFrom]
    .filter(Boolean).length;
  if (intervalSpecs > 1) {
    return clarify(
      "Você falou mais de um horário de uma vez 🤔 Me pede um de cada "
        + "vez, por favor? Exemplo: \"bloqueia sexta das 14h às 16h\". "
        + "Nada foi alterado."
    );
  }
  if (explicitFullDay && intervalSpecs > 0) {
    return clarify(
      "Você falou dia todo e um horário ao mesmo tempo 🤔 É o dia "
        + "inteiro ou só esse período? Nada foi alterado."
    );
  }
  if (ambiguousBlockUntil) {
    return clarify(
      "Só para eu não inverter 🤔 Você quer sem atendimento até esse "
        + "horário, ou atendimento só até esse horário? Exemplo: "
        + "\"sexta não trabalho até as 15h\" ou \"sexta trabalho até "
        + "as 15h\". Nada foi alterado."
    );
  }
  if (unblock && (until || from)) {
    return clarify(
      "Para tirar um bloqueio, me fala o dia ou o período 🤔 Exemplo: "
        + "\"tira o bloqueio de sexta\" ou \"desbloqueia dia 25/12\". "
        + "Nada foi alterado."
    );
  }
  // Turno/janela sem verbo de ação é ambíguo (bloquear ou trabalhar?).
  if (!unblock && !blockVerb && !fullDayPhrase && !until && !from
    && !blockUntil && !blockFrom) {
    if (windowBlock && !workOnlyShift) {
      return clarify(
        "Nesse horário você quer bloquear ou trabalhar? 🤔 Exemplo: "
        + "\"bloqueia sexta das 14h às 16h\" ou \"sexta trabalho até "
        + "as 16h\". Nada foi alterado."
      );
    }
    if (hasShift && !workOnlyShift) {
      return clarify(
        "Nesse turno você quer bloquear ou trabalhar? 🤔 Exemplo: "
        + "\"sexta não trabalho à tarde\" ou \"sexta só trabalho de "
        + "manhã\". Nada foi alterado."
      );
    }
    if (!windowBlock && !hasShift) return null;
  }
  if (windowBlock && !unblock && !blockVerb && !fullDayPhrase
    && /\b(?:trabalho|atendo|trabalhar|atender)\b/.test(normalized)
    && !negWork) {
    return clarify(
      "Trabalhar só nessa janela eu não consigo montar de uma vez 🤔 "
        + "Me pede em duas partes, exemplo: \"sexta só a partir das "
        + "14h\" e depois \"sexta trabalho até as 16h\". Nada foi alterado."
    );
  }

  const date = resolveScheduleDate(normalized, nowMs);
  if (!date) {
    return clarify(
      "Qual dia? 🤔 Me fala o dia junto, exemplo: \"amanhã não "
        + "trabalho\", \"bloqueia dia 25/12\" ou \"sexta trabalho até as 15h\"."
    );
  }
  if (date.error) return clarify(date.error);
  if (until?.invalid || from?.invalid || blockUntil?.invalid
    || blockFrom?.invalid || windowBlock?.invalid) {
    return clarify(
      "Esse horário eu não entendi 🤔 Exemplo: \"sexta trabalho até as 15h\"."
    );
  }

  let startMin = OPEN_MINUTES;
  let endMin = CLOSE_MINUTES;
  if (windowBlock) {
    if (windowBlock.startMin < OPEN_MINUTES
      || windowBlock.endMin > CLOSE_MINUTES
      || windowBlock.startMin >= windowBlock.endMin) {
      return clarify(
        "O salão considera bloqueios entre 8h e 21h. A janela precisa estar dentro "
          + "desse horário, exemplo: \"bloqueia sexta das 14h às 16h\". "
          + "Nada foi alterado."
      );
    }
    startMin = windowBlock.startMin;
    endMin = windowBlock.endMin;
  } else if (hasShift) {
    // Turno bloqueado; com "só trabalho", o bloqueio é o outro turno.
    const blockMorning = workOnlyShift ? afternoon : morning;
    startMin = blockMorning ? OPEN_MINUTES : 12 * 60;
    endMin = blockMorning ? 12 * 60 : CLOSE_MINUTES;
  } else if (until) {
    if (until.minutes <= OPEN_MINUTES || until.minutes >= CLOSE_MINUTES) {
      return clarify(
        "O salão considera bloqueios entre 8h e 21h. \"Trabalho até\" precisa ser um "
          + "horário entre 8h e 21h, exemplo: \"sexta trabalho até as "
          + "15h\". Nada foi alterado."
      );
    }
    startMin = until.minutes;
  } else if (from) {
    if (from.minutes <= OPEN_MINUTES || from.minutes >= CLOSE_MINUTES) {
      return clarify(
        "O salão considera bloqueios entre 8h e 21h. O horário de começo precisa "
          + "ser entre 8h e 21h, exemplo: \"sexta só a partir das 11h\". "
          + "Nada foi alterado."
      );
    }
    endMin = from.minutes;
  } else if (blockUntil) {
    if (blockUntil.minutes <= OPEN_MINUTES
      || blockUntil.minutes > CLOSE_MINUTES) {
      return clarify(
        "O salão considera bloqueios entre 8h e 21h. \"Não trabalho até\" precisa ser "
          + "um horário depois das 8h, exemplo: \"sexta não trabalho "
          + "até as 15h\". Nada foi alterado."
      );
    }
    endMin = blockUntil.minutes;
  } else if (blockFrom) {
    if (blockFrom.minutes < OPEN_MINUTES
      || blockFrom.minutes >= CLOSE_MINUTES) {
      return clarify(
        "O salão considera bloqueios entre 8h e 21h. \"A partir\" precisa ser um "
          + "horário antes das 21h, exemplo: \"bloqueia sexta a partir "
          + "das 15h\". Nada foi alterado."
      );
    }
    startMin = blockFrom.minutes;
  } else if (!fullDayPhrase && !blockVerb && !unblock) {
    return null;
  }

  const block = { dateIso: date.dateIso, startMin, endMin };
  // Bloqueio que já terminou (hoje mais cedo) não faz sentido.
  const blockEndMs = Date.parse(
    `${block.dateIso}T${String(Math.floor(endMin / 60)).padStart(2, "0")}:`
    + `${String(endMin % 60).padStart(2, "0")}:00-03:00`
  );
  if (!unblock && blockEndMs <= nowMs) {
    return clarify(
      "Esse horário já passou 🤔 Se é para outro dia, me fala a "
        + "data, exemplo: \"bloqueia dia 25/12\". Nada foi alterado."
    );
  }
  return {
    kind: unblock ? "schedule_unblock" : "schedule_block",
    block,
    summary: scheduleSummary(block),
  };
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

// Valor em reais no formato brasileiro: "120", "R$ 120", "120 reais",
// "120,50", "120,5" e "1.000" (milhar com ponto).
const MONEY_PATTERN = String.raw`(?:r\$\s*)?(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?\s*(?:reais)?\b`;

function moneyValue(match) {
  const integer = match[1].replace(/\./g, "");
  const cents = (match[2] || "").padEnd(2, "0");
  return Number(`${integer}.${cents || "0"}`);
}

// Extrai percentual, valores monetários e variação ("desconto de 80
// reais", "aumenta 60 reais"). Dois ou mais valores só são aceitos no
// formato inequívoco "de 130 para 150"; qualquer outra combinação
// volta `ambiguous` para pedir esclarecimento — nunca chute.
function parsePrice(normalized) {
  const percentMatch = /(\d{1,3}(?:[.,]\d+)?)\s*%/.exec(normalized);
  const percent = percentMatch
    ? Number(percentMatch[1].replace(",", "."))
    : null;
  // Números que são prazo/data não são preço: "por 3 dias",
  // "até 20/12", "dia 30/12" (sem o "até" também).
  const cleaned = normalized
    .replace(/\bpor\s+(?:\d+|um|dois|duas|tres|quatro|cinco|seis|sete|oito|nove|dez|quinze|trinta)\s+dias?\b/g, " ")
    .replace(/\b(?:ate|dia)\s+\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g, " ")
    .replace(/\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g, " ")
    .replace(/\d{1,3}(?:[.,]\d+)?\s*%/g, " ");

  // Variação em reais: o valor é o tamanho do desconto/aumento, não o
  // preço final. "aumenta para 150" NÃO é variação (valor absoluto).
  let delta = null;
  let deltaKind = null;
  let rest = cleaned;
  const deltaPatterns = [
    { kind: "discount", sign: -1, re: new RegExp(String.raw`\bdesconto\s+de\s+${MONEY_PATTERN}`) },
    { kind: "discount", sign: -1, re: new RegExp(String.raw`\b${MONEY_PATTERN}\s+de\s+desconto\b`) },
    { kind: "increase", sign: 1, re: new RegExp(String.raw`\b(?:aumenta\w*|sobe\w*|acrescenta\w*)\s+(?:em\s+)?${MONEY_PATTERN}`) },
    { kind: "decrease", sign: -1, re: new RegExp(String.raw`\b(?:diminui\w*|baixa\w*|reduz\w*)\s+(?:em\s+)?${MONEY_PATTERN}`) },
    { kind: "increase", sign: 1, re: new RegExp(String.raw`\b${MONEY_PATTERN}\s+a\s+mais\b`) },
    { kind: "decrease", sign: -1, re: new RegExp(String.raw`\b${MONEY_PATTERN}\s+a\s+menos\b`) },
  ];
  for (const pattern of deltaPatterns) {
    const match = pattern.re.exec(cleaned);
    if (match) {
      deltaKind = pattern.kind;
      delta = pattern.sign * moneyValue(match);
      rest = cleaned.replace(match[0], " ");
      break;
    }
  }

  const values = [...rest.matchAll(new RegExp(MONEY_PATTERN, "g"))]
    .map((match) => ({ value: moneyValue(match), index: match.index, text: match[0] }));

  let price = null;
  let ambiguous = false;
  if (values.length === 1) {
    price = values[0].value;
  } else if (values.length >= 2) {
    // "muda de 130 para 150" / "promoção: de 180 por 150": o destino é
    // o valor depois de para/pra/por, e só com exatamente dois valores.
    const destination = values.length === 2
      ? new RegExp(String.raw`\bde\s+${MONEY_PATTERN}\s+(?:para|pra|por)\s+${MONEY_PATTERN}`)
        .exec(rest)
      : null;
    if (destination) {
      price = moneyValue([null, destination[3], destination[4]]);
    } else {
      ambiguous = true;
    }
  }
  if (delta !== null && values.length > 0) ambiguous = true;
  if (percent !== null && (price !== null || delta !== null)) ambiguous = true;
  return { percent, price, delta, deltaKind, values: values.map((v) => v.value), ambiguous };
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
  const bases = findProcedures(normalized);
  const parsed = parsePrice(normalized);
  const hasValue = parsed.price !== null || parsed.percent !== null
    || parsed.delta !== null || parsed.values.length > 0;

  // Ajuda em linguagem natural ("o que eu posso fazer?"). Só é ajuda
  // quando não há comando real junto: procedimento, valor, dia/hora ou
  // verbo de ação na mesma frase mandam no fluxo normal, nunca caem
  // aqui ("me ajuda a bloquear o brasileiro por 3 dias" é bloqueio).
  const helpPhrase = /\b(ajuda|menu|comandos|o que voce faz|o que voce pode fazer|como funciona|o que eu posso fazer|o que posso fazer|o que da pra fazer|quais comandos|me ajuda|o que posso te pedir)\b/
    .test(normalized);
  const hasScheduleHint = /\b(hoje|amanha|domingo|segunda|terca|quarta|quinta|sexta|sabado)(?:-feira)?\b/
      .test(normalized)
    || /\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/.test(normalized)
    || /\b\d{1,2}h(?:\d{2})?\b/.test(normalized);
  const hasActionHint = /\b(bloque\w*|desbloque\w*|promocao|desconto|precos?|quanto custa|catalogo|cardapio|lista|trabalho|desfaz\w*|volt(?:ar|a|e) atras|muda\w*|altera\w*|encerra\w*)\b/
    .test(normalized);
  if (helpPhrase && bases.length === 0 && !hasValue
    && !hasScheduleHint && !hasActionHint) {
    return { kind: "help" };
  }

  // "desfaz" só desfaz a última alteração quando é genérico. Pedido
  // com complemento ("desfaz a promoção do russo", "desfaz o bloqueio
  // de sexta") não pode desfazer outra coisa: esclarece e aponta o
  // comando certo, nunca a alteração genérica mais recente.
  if (/\b(desfaz\w*|volt(?:ar|a|e) atras)\b/.test(normalized)) {
    const genericUndo = /^(?:(?:me ajuda a|quero|pode|por favor)\s+)?(?:desfaz\w*|volt(?:ar|a|e) atras)(?:\s+(?:isso|por favor|a ultima alteracao|ultima alteracao|o que eu fiz))?[!. ]*$/
      .test(normalized);
    if (genericUndo && bases.length === 0 && !hasValue) {
      return { kind: "undo" };
    }
    if (/\b(?:bloqueio|desbloqueio|agenda|horario)\b/.test(normalized)
      || /\b(?:domingo|segunda|terca|quarta|quinta|sexta|sabado)(?:-feira)?\b/
        .test(normalized)
      || /\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/.test(normalized)) {
      return {
        kind: "clarify",
        text: "O \"desfaz\" sozinho volta só a última alteração que você "
          + "fez por aqui. Para tirar um bloqueio de dia/horário, me "
          + "fala assim: \"tira o bloqueio de sexta\" ou \"desbloqueia "
          + "dia 25/12\". Nada foi alterado.",
      };
    }
    return {
      kind: "clarify",
      text: "O \"desfaz\" volta só a última alteração que você fez por aqui. "
        + "Se é para encerrar uma promoção, me fala assim: "
        + "\"encerra a promoção do russo\". Se é para mudar um preço, "
        + "me fala o valor novo, exemplo: \"russo agora é 180\".",
    };
  }
  // Agenda (#77): sem procedimento citado. Com procedimento, quem
  // manda é o fluxo de preço/disponibilidade abaixo.
  if (bases.length === 0) {
    const schedule = parseScheduleCommand(normalized, nowMs);
    if (schedule) return schedule;
  }
  if ((/\b(precos|quanto custa|quanto ta|quanto esta|disponive\w*|o que tem|lista|cardapio|catalogo)\b/
    .test(normalized)
    || /\b(qual|quais|quanto)\b[^.]*\bpreco\b/.test(normalized))
    && !/\b(bloque|desbloque|promocao|desconto)\b/.test(normalized)
    && !hasValue) {
    return { kind: "query" };
  }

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
  const colocacao = /\bcolocacao\b/.test(normalized);
  if (maintenance && colocacao) {
    return {
      kind: "clarify",
      text: "Você falou da colocação e da manutenção de uma vez. "
        + "Me pede uma de cada vez, por favor? 😊",
    };
  }
  // "brasileiro 120 e manutenção 90": dois alvos e dois valores na
  // mesma frase — um de cada vez, para não trocar os preços.
  if (maintenance && parsed.values.length > 1 && !parsed.ambiguous) {
    return {
      kind: "clarify",
      text: "Parece que você quer mudar dois preços de uma vez. "
        + "Me pede um de cada vez, por favor? Exemplo: primeiro "
        + "\"volume brasileiro agora é 120\", depois \"manutenção do brasileiro 90\".",
    };
  }
  const procedureId = BASE_TO_IDS[bases[0]][maintenance ? "manutencao" : "colocacao"];

  if (/\b(encerra\w*|acaba\w*|termina\w*|tira|remove\w*|cancela\w*)\b[^.]*\bpromocao\b/
    .test(normalized)) {
    return { kind: "end_promo", procedureId };
  }

  // Bloquear/desbloquear só com verbo explícito. "volta" sozinho NÃO
  // desbloqueia: "bloqueia por 3 dias, depois volta" é bloqueio e
  // "volta o preço para 150" é preço. Verbo de bloqueio e de
  // desbloqueio juntos = esclarecimento.
  // "tira/remove/cancela o bloqueio do egípcio" é desbloquear; o
  // substantivo "bloqueio" não pode inverter para bloquear.
  const removeBlock = /\b(?:tira\w*|remove\w*|cancela\w*|apaga\w*|retira\w*)\b[^.]*\bbloqueio\b/
    .test(normalized);
  const blockVerb = (/\b(bloque\w*|pausa\w*|indisponivel|acabou (o )?material|sem material|tira do site|esconde\w*)\b/
    .test(normalized) && !removeBlock)
    || /\bbloque(?:ia|ie|iar|ando|ado|ada)\w*\b/.test(normalized);
  const unblockVerb = removeBlock
    || /\b(desbloque\w*|libera\w*|reativa\w*|chegou (o )?material|coloca de volta|pode voltar|volta (pro|para o|ao) site)\b/
      .test(normalized);
  if (blockVerb && unblockVerb) {
    return {
      kind: "clarify",
      text: "Você quer bloquear ou desbloquear? Me fala só um dos dois, "
        + "por favor 😊 Exemplo: \"bloqueia o egípcio por 3 dias\" ou "
        + "\"desbloqueia o egípcio\".",
    };
  }

  const deadline = parseDeadline(normalized, nowMs);
  if (deadline?.invalid) {
    const text = deadline.reason === "past"
      ? "Essa data já passou 🤔 Confere o dia e me fala de novo? "
        + "Exemplo: \"bloqueia o egípcio até 20/12\"."
      : deadline.reason === "bad_date"
        ? "Essa data não existe no calendário 🤔 Confere o dia e me "
          + "fala de novo? Exemplo: \"bloqueia o egípcio até 20/12\"."
        : `Esse prazo eu não consegui entender. Pode falar de outro jeito? `
          + `Exemplo: "por 3 dias" ou "até domingo" (no máximo ${MAX_BLOCK_DAYS} dias).`;
    return { kind: "clarify", text };
  }

  if (blockVerb) {
    if (hasValue) {
      return {
        kind: "clarify",
        text: "Você quer bloquear e mudar o preço de uma vez? "
          + "Me pede um de cada vez, por favor 😊",
      };
    }
    if (deadline?.tooLong) {
      return {
        kind: "clarify",
        text: `Bloqueio por aqui é de no máximo ${MAX_BLOCK_DAYS} dias. `
          + "Se for por mais tempo, me fala \"bloqueia\" sem prazo que "
          + "fica indisponível até você pedir para desbloquear. "
          + "Nada foi alterado.",
      };
    }
    return {
      kind: "block", procedureId,
      blockedUntil: deadline?.iso || null, days: deadline?.days || null,
    };
  }
  if (unblockVerb) {
    if (hasValue) {
      return {
        kind: "clarify",
        text: "Você quer desbloquear e mudar o preço de uma vez? "
          + "Me pede um de cada vez, por favor 😊",
      };
    }
    return { kind: "unblock", procedureId };
  }

  if (parsed.ambiguous) {
    return {
      kind: "clarify",
      text: "Você falou mais de um valor e eu não quero confundir 🤔 "
        + "Me fala só o preço novo, um de cada vez. Exemplo: "
        + "\"volume brasileiro agora é 120\". Nada foi alterado.",
    };
  }
  const { percent, price, delta, deltaKind } = parsed;
  const isPromo = /\b(promocao|black friday|desconto|oferta)\b/.test(normalized);
  if (price === null && percent === null && delta === null) {
    return {
      kind: "clarify",
      text: "Entendi o procedimento, mas não o valor 🤔 "
        + "Exemplo: \"volume brasileiro agora é 120\" ou \"promoção: russo 150 até domingo\".",
    };
  }
  if (isPromo || percent !== null || deltaKind === "discount") {
    return {
      kind: "promo", procedureId, price, percent,
      ...(delta !== null ? { delta } : {}),
      promoUntil: deadline?.iso || null,
    };
  }
  return { kind: "price", procedureId, price, ...(delta !== null ? { delta } : {}) };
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

function describeProcedure(proc, nowMs = Date.now()) {
  const status = proc.available ? "disponível ✅" : "indisponível ⛔";
  const promo = proc.originalPrice && proc.originalPrice > proc.price
    ? ` (promoção, era ${formatPrice(proc.originalPrice)}`
      + `${proc.promoUntil ? ` até ${formatDateBr(proc.promoUntil)}` : ""})`
    : "";
  const blocked = proc.blockedUntil && Date.parse(proc.blockedUntil) > nowMs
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
      // "aumenta 60 reais" / "diminui 20 reais": variação sobre o
      // preço atual, mostrada por extenso na confirmação.
      const target = command.delta !== null && command.delta !== undefined
        ? proc.price + command.delta
        : command.price;
      const error = checkPrice(target, proc.originalPrice || proc.price);
      if (error) return { error };
      if (target === proc.price && !proc.promoUntil && !proc.originalPrice) {
        return { error: `${name} já está ${formatPrice(proc.price)} no site. Nada para mudar 😊` };
      }
      const sealText = target === proc.price && proc.originalPrice
        ? ` e encerrar o selo de promoção (era ${formatPrice(proc.originalPrice)})`
        : "";
      return {
        patch: { price: target, originalPrice: null, promoUntil: null },
        summary: `${name} de ${formatPrice(proc.price)} para ${formatPrice(target)}${sealText}`,
        doneText: `Pronto! ${name} agora é ${formatPrice(target)} no site ✅`,
      };
    }
    case "promo": {
      const fullPrice = proc.originalPrice || proc.price;
      if (command.percent !== null && command.percent !== undefined
        && command.percent > limits.maxDiscountPercent) {
        return {
          error: `Esse desconto é maior do que o permitido `
            + `(${limits.maxDiscountPercent}% no máximo). Nada foi alterado.`,
        };
      }
      // Percentual validado antes; arredonda para cima para o desconto
      // efetivo nunca passar do percentual pedido (60% de 101 = 41).
      const price = command.percent !== null && command.percent !== undefined
        ? Math.ceil(fullPrice * (1 - command.percent / 100) - 1e-9)
        : command.delta !== null && command.delta !== undefined
          ? fullPrice + command.delta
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
      const tempBlocked = Boolean(
        proc.blockedUntil && Date.parse(proc.blockedUntil) > nowMs
      );
      if (command.blockedUntil) {
        const returnText = command.days
          ? `por ${command.days} ${command.days === 1 ? "dia" : "dias"}`
          : `até ${formatDateBr(command.blockedUntil)}`;
        // available:true é essencial: sem ele, procedimento já
        // indisponível (fio a fio/egípcio) nunca voltaria sozinho
        // ao fim do prazo. A confirmação avisa a volta automática.
        const wasText = !proc.available && !tempBlocked
          ? " (hoje está indisponível; depois desse prazo volta sozinho)"
          : " (volta sozinho depois)";
        return {
          patch: { available: true, blockedUntil: command.blockedUntil },
          summary: `bloquear ${name} ${returnText}${wasText}`,
          doneText: `Pronto! ${name} ficou indisponível no site ${returnText} e volta sozinho ✅`,
        };
      }
      if (!proc.available && !tempBlocked) {
        return { error: `${name} já está indisponível no site. Nada para mudar 😊` };
      }
      // Bloqueio temporário vigente pode virar permanente.
      const permanentText = tempBlocked
        ? `deixar ${name} indisponível de vez no site, sem data para voltar `
          + `(hoje está bloqueado até ${formatDateBr(proc.blockedUntil)})`
        : `deixar ${name} indisponível no site (até você me pedir para desbloquear)`;
      return {
        patch: { available: false, blockedUntil: null },
        summary: permanentText,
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


// --- Aviso de alteração ao Rafael (#76) ---
function canonicalNumber(value) {
  const digits = String(value || "").replace(/\D/g, "");
  // Forma brasileira com/sem o 9º dígito é o mesmo número.
  if (digits.startsWith("55") && digits.length === 13 && digits[4] === "9") {
    return digits.slice(0, 4) + digits.slice(5);
  }
  return digits;
}

function changeNotifyConfig(env = {}) {
  const enabledRaw = String(env.WHATSAPP_CHANGE_NOTIFY_ENABLED ?? "").trim().toLowerCase();
  const wanted = !["off", "false", "0", "no", "nao", "não"].includes(enabledRaw);
  const number = String(env.WHATSAPP_CHANGE_NOTIFY_NUMBER || "").replace(/\D/g, "");
  const valid = /^\d{12,15}$/.test(number);
  // Habilitado mas sem número válido: avisa no log em vez de falhar
  // em silêncio a cada alteração.
  const explicitlyOn = ["on", "true", "1", "yes", "sim"].includes(enabledRaw);
  const warning = wanted && !valid && (explicitlyOn || Boolean(number))
    ? "Aviso de alteração (#76) habilitado, mas "
      + "WHATSAPP_CHANGE_NOTIFY_NUMBER está "
      + (number ? `inválido (${number.length} dígitos, esperado 12-15 com DDI)`
        : "ausente")
      + "; nenhum aviso será enviado."
    : null;
  return { enabled: wanted && valid, number, valid, warning };
}

// Quem pediu a alteração, para o texto do aviso. Só chama de Amanda
// o número profissional conhecido (META_PROFESSIONAL_RECIPIENTS sem o
// número avisado); qualquer outro autorizado vai neutro e mascarado.
function whoLabelFor(env, from, notifyNumber) {
  const recipients = String(env.META_PROFESSIONAL_RECIPIENTS || "")
    .split(",").map((value) => canonicalNumber(value)).filter(Boolean);
  const sender = canonicalNumber(from);
  if (sender && sender !== canonicalNumber(notifyNumber)
    && recipients.includes(sender)) {
    return "Amanda";
  }
  return `número autorizado ${maskNumber(from)}`;
}

function formatDateTimeBr(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: TIME_ZONE, day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit",
  }).format(date);
}

// Texto do aviso a partir do registro de auditoria (antes/depois),
// sem número completo nem dado pessoal além de quem pediu.
function formatChangeNotification({ audit, before, after, whoLabel }) {
  const lines = [
    "🔔 Alteração no site pelo WhatsApp",
    `Quem: ${whoLabel} • ${formatDateTimeBr(audit.at)}`,
    audit.summary,
  ];
  const changes = [];
  if (before && after) {
    if (after.price !== undefined && after.price !== before.price) {
      changes.push(`Preço: ${formatPrice(before.price)} → ${formatPrice(after.price)}`);
    }
    if (after.available !== undefined && after.available !== before.available) {
      changes.push(
        `Disponibilidade: ${before.available ? "disponível" : "indisponível"}`
        + ` → ${after.available ? "disponível" : "indisponível"}`
      );
    }
    if (after.blockedUntil !== undefined
      && (after.blockedUntil || null) !== (before.blockedUntil || null)) {
      changes.push(after.blockedUntil
        ? `Bloqueado até ${formatDateBr(after.blockedUntil)} (volta sozinho)`
        : "Bloqueio temporário removido");
    }
    if (after.promoUntil !== undefined
      && (after.promoUntil || null) !== (before.promoUntil || null)) {
      changes.push(after.promoUntil
        ? `Promoção até ${formatDateBr(after.promoUntil)}`
        : "Promoção encerrada/sem prazo");
    }
  }
  if (changes.length) lines.push(...changes);
  return lines.join("\n");
}

// Envio do aviso via Graph API (texto livre, janela de 24h). Lança em
// falha; quem chama isola o erro para nunca afetar a alteração.
async function sendChangeNotification(env, fetchImpl, to, body) {
  const { META_ACCESS_TOKEN, META_PHONE_NUMBER_ID } = env;
  if (!META_ACCESS_TOKEN || !META_PHONE_NUMBER_ID) {
    throw new Error("WhatsApp não configurado para aviso de alteração.");
  }
  const apiVersion = env.META_API_VERSION || "v27.0";
  const signal = typeof AbortSignal !== "undefined"
    && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(8_000) : undefined;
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
        type: "text",
        text: { body },
      }),
      signal,
    }
  );
  if (!response.ok) {
    // Só código/subcódigo da Meta no erro (log sanitizado): nada de
    // mensagem completa, que pode trazer dado do destinatário.
    let detail = "";
    try {
      const payload = await response.json();
      const code = payload?.error?.code;
      const subcode = payload?.error?.error_subcode;
      if (Number.isFinite(code)) detail += ` código ${code}`;
      if (Number.isFinite(subcode)) detail += ` subcódigo ${subcode}`;
    } catch { /* corpo não-JSON: fica só o HTTP */ }
    throw new Error(
      `Graph API respondeu HTTP ${response.status}${detail} ao avisar alteração.`
    );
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
  const notifyConfig = changeNotifyConfig(env);
  if (notifyConfig.warning) logger.warn(notifyConfig.warning);
  const onChangeApplied = typeof options.onChangeApplied === "function"
    ? options.onChangeApplied : null;
  const notifyFetch = options.fetchImpl || fetch;
  const scheduleBlocks = options.scheduleBlocks || null;
  const recentByNumber = new Map(); // flood: máx. 20 msgs/min por número

  function floodLimited(key, nowMs) {
    const recent = (recentByNumber.get(key) || []).filter((at) => nowMs - at < 60_000);
    recent.push(nowMs);
    recentByNumber.set(key, recent);
    return recent.length > 20;
  }

  const overlapsBlock = (a, b) => a.dateIso === b.dateIso
    && a.startMin < b.endMin && a.endMin > b.startMin;
  const sameBlock = (a, b) => a.dateIso === b.dateIso
    && a.startMin === b.startMin && a.endMin === b.endMin;

  async function applyChange({ key, from, pending, nowMs, lastChangeJson }) {
    // Agenda (#77): cria/remove evento de bloqueio no Calendar.
    // Catálogo: atualiza o procedimento. Auditoria, estado para o
    // "desfaz" e aviso ao Rafael (#76) são comuns aos dois.
    let lastChange;
    let before = pending.before;
    let after = pending.patch;
    try {
      if (pending.type === "schedule_block") {
        if (!scheduleBlocks?.create) throw new Error("agenda não configurada");
        // Recheca na confirmação: outro número pode ter bloqueado o
        // mesmo período entre o pedido e o "sim". Nunca duplicar.
        if (scheduleBlocks.listFuture) {
          const future = await scheduleBlocks.listFuture(nowMs);
          const overlapping = future.filter(
            (block) => overlapsBlock(block, pending.block)
          );
          if (overlapping.length) {
            await store.setState(key, {
              pendingJson: null,
              lastChangeJson: lastChangeJson || null,
              updatedAt: new Date(nowMs).toISOString(),
            });
            return "Esse período já está bloqueado: "
              + overlapping.map((block) => scheduleSummary(block)).join("; ")
              + " 😊 Nada foi alterado, não criei bloqueio duplicado.";
          }
        }
        const created = await scheduleBlocks.create(pending.block);
        before = null;
        after = { ...pending.block, id: created?.id || null };
        lastChange = {
          type: "schedule_block", block: pending.block,
          blocks: [after],
          blockId: created?.id || null,
          blockIds: created?.id ? [created.id] : [],
          summary: pending.summary,
        };
      } else if (pending.type === "schedule_reblock") {
        if (!scheduleBlocks?.create) throw new Error("agenda não configurada");
        const wanted = pending.blocks || [];
        const future = scheduleBlocks.listFuture
          ? await scheduleBlocks.listFuture(nowMs) : [];
        // Pré-checagem de todos antes de criar qualquer um: idêntico
        // já existente é reaproveitado (sem duplicar); sobreposição
        // parcial aborta sem criar nada.
        const partial = wanted.some((block) => future.some(
          (existing) => overlapsBlock(existing, block)
            && !sameBlock(existing, block)
        ));
        if (partial) {
          await store.setState(key, {
            pendingJson: null,
            lastChangeJson: lastChangeJson || null,
            updatedAt: new Date(nowMs).toISOString(),
          });
          return "Já existe um bloqueio nesse período 😊 Nada foi "
            + "alterado, não criei bloqueio duplicado. Para ver, me "
            + "fala: \"quais dias estão bloqueados?\"";
        }
        const recreated = [];
        for (const block of wanted) {
          const existing = future.find((item) => sameBlock(item, block));
          if (existing) {
            recreated.push({ ...block, id: existing.id || null });
          } else {
            const created = await scheduleBlocks.create(block);
            recreated.push({ ...block, id: created?.id || null });
          }
        }
        before = null;
        after = recreated;
        lastChange = {
          type: "schedule_block",
          block: recreated[0] || null,
          // Todos os ids: desfazer um reblock múltiplo remove todos,
          // não só o primeiro.
          blocks: recreated,
          blockId: recreated[0]?.id || null,
          blockIds: recreated.map((block) => block.id).filter(Boolean),
          summary: pending.summary,
        };
      } else if (pending.type === "schedule_unblock") {
        if (!scheduleBlocks?.remove) throw new Error("agenda não configurada");
        for (const id of pending.removeIds || []) {
          await scheduleBlocks.remove(id);
        }
        before = pending.removedBlocks || null;
        after = null;
        lastChange = {
          type: "schedule_unblock", removedBlocks: pending.removedBlocks || [],
          summary: pending.summary,
        };
      } else {
        const updated = await catalogService.updateProcedure(
          pending.procedureId, pending.patch
        );
        if (!updated) {
          return "Não consegui salvar a alteração agora 😕 Nada foi mudado. "
            + "Tenta de novo em instantes, por favor.";
        }
        lastChange = {
          procedureId: pending.procedureId,
          summary: pending.summary,
          before: pending.before,
        };
      }
    } catch (error) {
      logger.error(
        "Falha ao aplicar comando WhatsApp:",
        String(error && error.message ? error.message : error).slice(0, 200)
      );
      return "Não consegui salvar a alteração agora 😕 Nada foi mudado. "
        + "Tenta de novo em instantes, por favor.";
    }
    const audit = {
      who: maskNumber(from),
      whoHash: key,
      at: new Date(nowMs).toISOString(),
      command: String(pending.commandText || "").slice(0, 500),
      procedureId: pending.procedureId || null,
      summary: pending.summary,
      beforeJson: JSON.stringify(before ?? null),
      afterJson: JSON.stringify(after ?? null),
      confirmed: true,
    };
    await store.appendAudit(audit);
    await store.setState(key, {
      pendingJson: null,
      lastChangeJson: JSON.stringify({ ...lastChange, at: audit.at }),
      updatedAt: audit.at,
    });
    // Aviso ao Rafael (#76): depois de aplicado e auditado, isolado —
    // falha aqui nunca bloqueia nem desfaz a alteração. Alteração do
    // próprio Rafael não avisa ele mesmo.
    if (notifyConfig.enabled
      && canonicalNumber(from) !== canonicalNumber(notifyConfig.number)) {
      const body = formatChangeNotification({
        audit,
        before: pending.type ? null : pending.before,
        after: pending.type ? null : pending.patch,
        whoLabel: whoLabelFor(env, from, notifyConfig.number),
      });
      try {
        if (onChangeApplied) {
          await onChangeApplied({ to: notifyConfig.number, body, audit });
        } else {
          await sendChangeNotification(env, notifyFetch, notifyConfig.number, body);
        }
      } catch (error) {
        logger.error(
          "Falha ao avisar alteração pelo WhatsApp:",
          maskNumber(notifyConfig.number),
          String(error && error.message ? error.message : error).slice(0, 200)
        );
      }
    }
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
    // Idempotência persistente ANTES do flood: reentrega da Meta não
    // repete comando, não responde de novo e não consome a cota.
    if (message.id) {
      const claimed = await store.claimMessage(message.id, {
        who: maskNumber(from), whoHash: key,
      });
      if (!claimed) return null; // duplicada: webhook não responde de novo
    }
    if (floodLimited(key, nowMs)) {
      return "Recebi muitas mensagens seguidas 😅 Aguarda um minutinho "
        + "e me manda de novo, por favor.";
    }
    // Áudio, foto, figurinha etc. ainda não são comandos.
    if (message.type && message.type !== "text"
      && message.type !== "interactive" && message.type !== "button"
      && !String(message.text || "").trim()) {
      return "Recebi 😊 Mas por aqui eu só entendo mensagem escrita, "
        + "por enquanto — áudio e foto ainda não. Me escreve o pedido? "
        + "Exemplo: \"volume brasileiro agora é 120\".";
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
      return applyChange({
        key, from, pending, nowMs,
        lastChangeJson: state?.lastChangeJson || null,
      });
    }

    if (command.kind === "help") return HELP_TEXT;
    if (command.kind === "clarify") return command.text;

    const { procedures } = await catalogService.getCatalog();
    const byId = Object.fromEntries(procedures.map((proc) => [proc.id, proc]));

    if (command.kind === "query") {
      return "Preços e disponibilidade no site agora:\n"
        + procedures.map((proc) => describeProcedure(proc, nowMs)).join("\n");
    }

    if (command.kind === "schedule_query"
      || command.kind === "schedule_block"
      || command.kind === "schedule_unblock") {
      if (!scheduleBlocks?.listFuture) {
        return "Os comandos de agenda ainda não estão ativos 😕 "
          + "Por enquanto, bloqueio de dia/horário é no Google Calendar.";
      }
      let future;
      try {
        future = await scheduleBlocks.listFuture(nowMs);
      } catch (error) {
        logger.error("Falha ao listar bloqueios de agenda:",
          String(error && error.message ? error.message : error).slice(0, 200));
        return "Não consegui consultar a agenda agora 😕 Tenta de novo em instantes?";
      }
      if (command.kind === "schedule_query") {
        if (!future.length) {
          return "Nenhum dia/horário bloqueado daqui para frente 😊";
        }
        return "Bloqueios futuros:\n"
          + future.map((block) => `• ${scheduleSummary(block)}`).join("\n");
      }
      if (command.kind === "schedule_unblock") {
        const removed = future.filter(
          (block) => block.dateIso === command.block.dateIso
            && block.startMin < command.block.endMin
            && block.endMin > command.block.startMin
        );
        if (!removed.length) {
          return `Não encontrei bloqueio em ${scheduleDateLabel(command.block)} 😊 `
            + "Nada foi alterado. Para ver os bloqueios, me fala: "
            + "\"quais dias estão bloqueados?\"";
        }
        const pendingUnblock = {
          type: "schedule_unblock",
          removeIds: removed.map((block) => block.id).filter(Boolean),
          removedBlocks: removed,
          summary: `desbloquear ${removed.map((b) => scheduleSummary(b)).join("; ")}`,
          doneText: "Pronto! Horário desbloqueado e de volta no site ✅",
          commandText: message.text,
          expiresAt: new Date(nowMs + PENDING_TTL_MS).toISOString(),
        };
        await store.setState(key, {
          pendingJson: JSON.stringify(pendingUnblock),
          lastChangeJson: state?.lastChangeJson || null,
          updatedAt: new Date(nowMs).toISOString(),
        });
        return `Entendi: ${pendingUnblock.summary}. Confirma? Responda sim ou não.`;
      }
      // Bloqueio duplicado: mesmo dia/período já bloqueado (ou
      // sobreposição parcial) não cria evento novo nem pede confirmação.
      const overlapping = future.filter(
        (block) => overlapsBlock(block, command.block)
      );
      if (overlapping.length) {
        return "Esse período já está bloqueado: "
          + overlapping.map((block) => scheduleSummary(block)).join("; ")
          + " 😊 Nada foi alterado. Para tirar, me fala: \"tira o "
          + "bloqueio\" e o dia, exemplo: \"tira o bloqueio de sexta\".";
      }
      // schedule_block: avisa conflito com agendamento existente,
      // nunca cancela sozinho.
      let conflicts = 0;
      try {
        conflicts = scheduleBlocks.countConflicts
          ? await scheduleBlocks.countConflicts(command.block) : 0;
      } catch (error) {
        logger.error("Falha ao contar conflitos de agenda:",
          String(error && error.message ? error.message : error).slice(0, 200));
        return "Não consegui conferir se já tem agendamento nesse "
          + "período 😕 Nada foi alterado. Tenta de novo em instantes?";
      }
      const conflictNote = conflicts > 0
        ? ` Atenção: já tem ${conflicts} agendamento${conflicts > 1 ? "s" : ""} `
          + "nesse período. Eles NÃO serão cancelados; você resolve com "
          + "a cliente pelo WhatsApp, como sempre."
        : "";
      const pendingBlock = {
        type: "schedule_block",
        block: command.block,
        summary: command.summary,
        doneText: `Pronto! ${command.summary} ✅ O site já não oferece `
          + "esse horário." + conflictNote,
        commandText: message.text,
        expiresAt: new Date(nowMs + PENDING_TTL_MS).toISOString(),
      };
      await store.setState(key, {
        pendingJson: JSON.stringify(pendingBlock),
        lastChangeJson: state?.lastChangeJson || null,
        updatedAt: new Date(nowMs).toISOString(),
      });
      logger.log("Bloqueio de agenda aguardando confirmação:",
        maskNumber(from), command.summary, `conflitos=${conflicts}`);
      return `Entendi: ${command.summary}.${conflictNote} `
        + "Confirma? Responda sim ou não.";
    }

    if (command.kind === "undo") {
      const last = state?.lastChangeJson ? JSON.parse(state.lastChangeJson) : null;
      if (!last) {
        return "Não encontrei nenhuma alteração sua para desfazer 😊";
      }
      if (last.type === "schedule_block" || last.type === "schedule_unblock") {
        if (!scheduleBlocks) {
          return "Os comandos de agenda ainda não estão ativos 😕 Nada foi alterado.";
        }
        const undoPending = last.type === "schedule_block"
          ? {
            type: "schedule_unblock",
            // Reblock múltiplo guarda todos os ids/blocks; registros
            // antigos só têm block/blockId.
            removeIds: Array.isArray(last.blockIds) && last.blockIds.length
              ? last.blockIds
              : (last.blockId ? [last.blockId] : []),
            removedBlocks: Array.isArray(last.blocks) && last.blocks.length
              ? last.blocks
              : (last.block ? [{ ...last.block, id: last.blockId }] : []),
            summary: `desfazer o bloqueio (${last.summary})`,
            doneText: "Pronto! Desfiz o bloqueio, o horário voltou a ficar "
              + "disponível no site ✅",
            commandText: message.text,
            expiresAt: new Date(nowMs + PENDING_TTL_MS).toISOString(),
          }
          : {
            type: "schedule_reblock",
            blocks: last.removedBlocks || [],
            summary: `desfazer o desbloqueio (${last.summary})`,
            doneText: "Pronto! Desfiz o desbloqueio, o bloqueio voltou ✅",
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
  canonicalNumber,
  changeNotifyConfig,
  formatChangeNotification,
  buildChange,
  createConfiguredCommandStore,
  createFirestoreCommandStore,
  createMemoryCommandStore,
  createWhatsAppCommandService,
  limitsFromEnv,
  sendChangeNotification,
  whoLabelFor,
  parseCommand,
  parseDeadline,
  parseScheduleCommand,
  scheduleSummary,
};
