export const CONFIG = {
  GOOGLE_CLIENT_ID: "153262784424-qmprmu3hornmml3rqugm80619j7imkgo.apps.googleusercontent.com", // Ex.: "1234567890-abc.apps.googleusercontent.com"
  PROFESSIONAL_CALENDAR_ID: "5c8714c84c638cf37e3879178c4837c0d911431ff6ec11b02c9d59acad1b9a3d@group.calendar.google.com",
  STUDIO_NAME: "Atelier Cílios",
  STUDIO_ADDRESS: "RG Mall - Engenho do Mato, Região Oceânica, Niterói - RJ",
  FREEBUSY_API_URL: "https://agendamento-cilios-freebusy-72i374rkrq-rj.a.run.app",
  // Pix Mercado Pago (#90): ligado no site, único meio de pagamento
  // antecipado. Só funciona junto com MERCADOPAGO_PIX_ENABLED=true,
  // ambiente/token e store durável no backend.
  MERCADOPAGO_PIX_ENABLED: true,
  // Cartão Mercado Pago (#100): ligado em produção após homologação
  // ponta a ponta (2026-12-18). Public Key de produção (pública por
  // desenho); backend com MERCADOPAGO_CARD_ENABLED=true e store
  // durável. Preço cheio: 5% só no Pix.
  MERCADOPAGO_CARD_ENABLED: true,
  MERCADOPAGO_PUBLIC_KEY: "APP_USR-2225c0ce-c21b-47b1-90e9-feb3dc1801d6",
  // Google Pay via Mercado Pago (#101): desligado por padrão e
  // fail-closed sem Public Key; em produção exige ainda Merchant ID
  // do Google Pay & Wallet Console e site aprovado (ambiente
  // PRODUCTION). TEST é só sandbox. Preço cheio: 5% só no Pix.
  MERCADOPAGO_GOOGLE_PAY_ENABLED: false,
  GOOGLE_PAY_MERCHANT_ID: "",
  GOOGLE_PAY_MERCHANT_NAME: "Atelier Cílios",
  GOOGLE_PAY_ENVIRONMENT: "TEST",
  PIX_DISCOUNT_PERCENT: 5,
  PIX_PAYMENT_WINDOW_MINUTES: 30,
  BOOKING_WINDOW_DAYS: 30,
  MIN_BOOKING_LEAD_MINUTES: 60,
  SCOPES: "https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/userinfo.email",
  HOMOLOGATION: false
};

// Homologação (#98): só na página homologacao.html. A config de
// produção acima nunca muda; aqui o backend e a Public Key de TESTE
// vêm da query (?api=https://...run.app&pk=...) e ficam na sessão.
// A Public Key de teste real da aplicação tem formato
// APP_USR-<uuid> (confirmado no painel, ambiente Teste); o formato
// TEST-... também é aceito. Qualquer outro formato é recusado.
// Sem api/pk válidos, fail-closed: FREEBUSY_API_URL vazio
// (nunca cai no backend de produção) e cartão sem Public Key.
const PRODUCTION_API_URL = "https://agendamento-cilios-freebusy-72i374rkrq-rj.a.run.app";
export function applyHomologationConfig(config, locationLike, storage) {
  const params = new URLSearchParams(locationLike.search || "");
  const read = (key) => params.get(key)
    || (storage ? storage.getItem(`homologacao_${key}`) : null) || "";
  const api = read("api").trim().replace(/\/$/, "");
  const pk = read("pk").trim();
  // Só o serviço de homologação: qualquer outro host run.app —
  // incluindo o backend de produção — é recusado.
  const apiOk = api !== PRODUCTION_API_URL
    && /^https:\/\/agendamento-cilios-homologacao-[a-z0-9.-]+\.run\.app$/.test(api);
  const pkOk = /^TEST-.+$/.test(pk)
    || /^APP_USR-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(pk);
  if (storage) {
    if (apiOk) storage.setItem("homologacao_api", api);
    else if (typeof storage.removeItem === "function") storage.removeItem("homologacao_api");
    if (pkOk) storage.setItem("homologacao_pk", pk);
    else if (typeof storage.removeItem === "function") storage.removeItem("homologacao_pk");
  }
  config.HOMOLOGATION = true;
  config.FREEBUSY_API_URL = apiOk ? api : "";
  config.MERCADOPAGO_PIX_ENABLED = true;
  config.MERCADOPAGO_CARD_ENABLED = true;
  config.MERCADOPAGO_PUBLIC_KEY = pkOk ? pk : "";
  // Google Pay (#101) em homologação: ambiente TEST do SDK
  // com o Merchant ID real do Wallet Console. Backend de homologação
  // com MERCADOPAGO_GOOGLE_PAY_ENABLED=true e store própria.
  config.MERCADOPAGO_GOOGLE_PAY_ENABLED = true;
  config.GOOGLE_PAY_ENVIRONMENT = "TEST";
  config.GOOGLE_PAY_MERCHANT_ID = "BCR2DN6D6CBJJGSN";
  return config;
}

if (typeof window !== "undefined"
  && /\/homologacao\.html$/.test(window.location.pathname)) {
  let storage = null;
  try { storage = window.sessionStorage; } catch { storage = null; }
  applyHomologationConfig(CONFIG, window.location, storage);
}

export const PROCEDURES = [
  {
    id: "volume-brasileiro",
    name: "Volume Brasileiro",
    category: "natural",
    badge: "Favorito",
    price: 130,
    originalPrice: 180,
    available: true,
    durationMin: 120,
    durationLabel: "2h00",
    description: "Fios em formato Y que entregam preenchimento leve, maciez e excelente retenção.",
    image: "images/volume-brasileiro.jpg",
    sortOrder: 1
  },
  {
    id: "volume-russo",
    name: "Volume Russo",
    category: "volume",
    badge: "Máximo Volume",
    price: 180,
    originalPrice: 230,
    available: true,
    durationMin: 150,
    durationLabel: "2h30",
    description: "Fans artesanais de alta densidade para cílios encorpados, linha bem definida e visual glamouroso.",
    image: "images/volume-russo.jpg",
    sortOrder: 2
  },
  {
    id: "remocao",
    name: "Remoção",
    category: "remocao",
    badge: "Remoção",
    price: 30,
    available: true,
    durationMin: 30,
    durationLabel: "0h30",
    description: "Remoção cuidadosa dos fios com produto específico para preservar a saúde dos seus cílios naturais.",
    image: "data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 320 240' fill='none'%3E%3Crect width='320' height='240' fill='%23F2ECE4'/%3E%3Cpath d='M92 126c22-26 48-39 68-39s46 13 68 39' stroke='%238C4F40' stroke-width='5' stroke-linecap='round'/%3E%3Cpath d='M118 124l-10-16M142 111l-5-18M168 109l2-19M194 116l10-17M214 128l14-12' stroke='%239E7B4F' stroke-width='3.5' stroke-linecap='round'/%3E%3Cpath d='M120 156h80' stroke='%23A66353' stroke-width='3' stroke-linecap='round' opacity='0.65'/%3E%3C/svg%3E",
    sortOrder: 3
  },
  {
    id: "fio-a-fio",
    name: "Fio a Fio Clássico",
    category: "natural",
    badge: "Mais Natural",
    price: 150,
    available: false,
    durationMin: 90,
    durationLabel: "1h30",
    description: "Um fio sintético ultrafino aplicado sobre cada fio natural. Efeito rímel elegante para o dia a dia.",
    image: "images/fio-a-fio-classico.jpg",
    sortOrder: 4
  },
  {
    id: "volume-egipcio",
    name: "Volume Egípcio",
    category: "volume",
    badge: "Efeito Pluma",
    price: 200,
    available: false,
    durationMin: 120,
    durationLabel: "2h00",
    description: "Fios tecnológicos em W (3D) para um olhar marcante, texturizado e com acabamento aveludado.",
    image: "images/volume-egipcio.jpg",
    sortOrder: 5
  },
  {
    id: "manutencao-brasileiro",
    name: "Manutenção Volume Brasileiro",
    category: "manutencao",
    badge: "Retoque",
    price: 100,
    originalPrice: 120,
    available: true,
    durationMin: 60,
    durationLabel: "1h00",
    description: "Retoque para preencher as falhas do ciclo natural e preservar a maciez e a definição em Y.",
    image: "images/volume-brasileiro.jpg",
    sortOrder: 6
  },
  {
    id: "manutencao-russo",
    name: "Manutenção Volume Russo",
    category: "manutencao",
    badge: "Retoque",
    price: 130,
    originalPrice: 150,
    available: true,
    durationMin: 90,
    durationLabel: "1h30",
    description: "Reposição dos fans artesanais para recuperar a densidade e o volume marcante.",
    image: "images/volume-russo.jpg",
    sortOrder: 7
  },
  {
    id: "manutencao-fio-a-fio",
    name: "Manutenção Fio a Fio",
    category: "manutencao",
    badge: "Retoque",
    price: 100,
    available: false,
    durationMin: 60,
    durationLabel: "1h00",
    description: "Reposição dos fios que caíram naturalmente, mantendo o efeito clássico alinhado.",
    image: "images/fio-a-fio-classico.jpg",
    sortOrder: 8
  },
  {
    id: "manutencao-egipcio",
    name: "Manutenção Volume Egípcio",
    category: "manutencao",
    badge: "Retoque",
    price: 135,
    available: false,
    durationMin: 75,
    durationLabel: "1h15",
    description: "Manutenção dos fios em W (3D) para devolver a textura leve e o efeito pluma sem refazer do zero.",
    image: "images/volume-egipcio.jpg",
    sortOrder: 9
  }
];

export const BASE_SLOTS = ["08:00", "10:00", "12:00", "14:00", "16:00", "18:00"];

export const BOOKING_RULES = Object.freeze({
  timeZone: "America/Sao_Paulo",
  openMinutes: 8 * 60,
  lastStartMinutes: 18 * 60,
  closeMinutes: 21 * 60
});

export function formatBRL(value) {
  return value.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

export function getEffectiveDurationMin(proc, intakeRemoval = "no", procedures = PROCEDURES) {
  const durationMin = Number(proc?.durationMin);
  if (!Number.isFinite(durationMin) || durationMin <= 0) return 0;
  return durationMin + getRemovalAddon(proc, intakeRemoval, procedures).durationMin;
}

function timeToMinutes(time) {
  const [hour, minute] = String(time).split(":").map(Number);
  return hour * 60 + minute;
}

export function getSlotUnavailableReason(dateIso, time, durationMin, nowMs = Date.now()) {
  const startMinutes = timeToMinutes(time);
  const endMinutes = startMinutes + durationMin;

  const date = new Date(`${dateIso}T12:00:00Z`);
  if (!Number.isFinite(date.getTime())) return "past";
  if (date.getUTCDay() === 0) return "closed";
  if (startMinutes < BOOKING_RULES.openMinutes
    || startMinutes > BOOKING_RULES.lastStartMinutes
    || endMinutes > BOOKING_RULES.closeMinutes) {
    return "closing";
  }

  const startMs = Date.parse(`${dateIso}T${time}:00-03:00`);
  if (!Number.isFinite(startMs) || startMs <= nowMs) return "past";
  if (startMs < nowMs + CONFIG.MIN_BOOKING_LEAD_MINUTES * 60_000) return "lead";
  return null;
}

export function getUpcomingDays(windowDays = CONFIG.BOOKING_WINDOW_DAYS, now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: BOOKING_RULES.timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map((part) => [part.type, Number(part.value)]));
  const days = [];

  for (let offset = 0; offset <= windowDays; offset += 1) {
    // Meio-dia UTC mantém o dia civil estável ao formatar os rótulos.
    const date = new Date(Date.UTC(values.year, values.month - 1, values.day + offset, 12));
    const dayOfWeek = date.getUTCDay();

    const iso = [
      date.getUTCFullYear(),
      String(date.getUTCMonth() + 1).padStart(2, "0"),
      String(date.getUTCDate()).padStart(2, "0")
    ].join("-");

    days.push({
      offset,
      dateObj: date,
      iso,
      dayOfWeek,
      isSunday: dayOfWeek === 0,
      weekday: date.toLocaleDateString("pt-BR", { weekday: "short", timeZone: "UTC" }).replace(".", ""),
      dayMonth: date.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", timeZone: "UTC" }),
      fullLabel: date.toLocaleDateString("pt-BR", {
        weekday: "long",
        day: "2-digit",
        month: "long",
        year: "numeric",
        timeZone: "UTC"
      })
    });
  }

  return days;
}

export const UPCOMING_DAYS = getUpcomingDays();

// Catálogo dinâmico (#67): o backend/Firestore é a fonte de verdade de
// preço, promoção e disponibilidade. Aplica a resposta de GET /catalog
// sobre o catálogo estático embutido (fallback), no lugar, para todas as
// referências existentes enxergarem os valores novos. Campo inválido ou
// id desconhecido é ignorado; procedimento ausente mantém o estático.
let lastAppliedCatalogRef = null;
let lastAppliedNowMs = null;
let lastAppliedNextTransitionAt = Infinity;

export function applyRemoteCatalog(remoteProcedures, nowMs = Date.now()) {
  if (!Array.isArray(remoteProcedures)) return false;
  if (remoteProcedures === lastAppliedCatalogRef
    && (nowMs === lastAppliedNowMs || nowMs < lastAppliedNextTransitionAt)) return true;
  let changed = false;
  for (const remote of remoteProcedures) {
    if (!remote || typeof remote !== "object") continue;
    const proc = PROCEDURES.find((item) => item.id === remote.id);
    if (!proc) continue;
    const price = Number(remote.price);
    if (Number.isFinite(price) && price > 0 && price <= 100000) proc.price = price;
    const original = Number(remote.originalPrice);
    proc.originalPrice = Number.isFinite(original) && original > proc.price ? original : undefined;
    if (typeof remote.available === "boolean") proc.available = remote.available;
    const blockedUntilMs = remote.blockedUntil ? Date.parse(remote.blockedUntil) : NaN;
    proc.blockedUntil = Number.isFinite(blockedUntilMs) ? new Date(blockedUntilMs).toISOString() : null;
    if (proc.blockedUntil && blockedUntilMs > nowMs) proc.available = false;
    const duration = Number(remote.durationMin);
    if (Number.isInteger(duration) && duration >= 15 && duration <= 600) {
      proc.durationMin = duration;
      proc.durationLabel = `${Math.floor(duration / 60)}h${String(duration % 60).padStart(2, "0")}`;
    }
    if (typeof remote.name === "string" && remote.name.replace(/[<>"'`]/g, "").trim()) {
      proc.name = remote.name.replace(/[<>"'`]/g, "").trim().slice(0, 80);
    }
    const sortOrder = Number(remote.sortOrder);
    if (Number.isInteger(sortOrder) && sortOrder >= 1 && sortOrder <= 999) {
      proc.sortOrder = sortOrder;
    }
    changed = true;
  }
  if (changed) {
    PROCEDURES.sort((a, b) => {
      const orderA = Number.isInteger(a.sortOrder) ? a.sortOrder : Number.MAX_SAFE_INTEGER;
      const orderB = Number.isInteger(b.sortOrder) ? b.sortOrder : Number.MAX_SAFE_INTEGER;
      if (orderA !== orderB) return orderA - orderB;
      return String(a.id).localeCompare(String(b.id));
    });
  }
  if (changed) {
    lastAppliedCatalogRef = remoteProcedures;
    lastAppliedNowMs = nowMs;
    lastAppliedNextTransitionAt = remoteProcedures.reduce((next, remote) => {
      const blockedUntil = remote?.blockedUntil ? Date.parse(remote.blockedUntil) : NaN;
      return Number.isFinite(blockedUntil) && blockedUntil > nowMs
        ? Math.min(next, blockedUntil)
        : next;
    }, Infinity);
  }
  return changed;
}


export function getRemovalAddon(proc, intakeRemoval = "no", procedures = PROCEDURES) {
  const identity = `${proc?.id || ""} ${proc?.name || ""}`;
  if (intakeRemoval !== "yes" || /remo[cç][aã]o/i.test(identity)) return { price: 0, durationMin: 0 };
  const removal = procedures.find((item) => item.id === "remocao");
  return {
    price: Number(removal?.price) > 0 ? Number(removal.price) : 30,
    durationMin: Number(removal?.durationMin) > 0 ? Number(removal.durationMin) : 30
  };
}

export function getEffectivePrice(proc, intakeRemoval = "no", procedures = PROCEDURES) {
  return Number(proc?.price || 0) + getRemovalAddon(proc, intakeRemoval, procedures).price;
}
