import { CONFIG, formatBRL } from "./data.js";
import { state } from "./state.js";

const FREEBUSY_CACHE_TTL_MS = 45_000;
const proBusyInflight = new Map();
const proBusyGenerations = new Map();
const proBusyCacheExpiry = new Map();
const FREEBUSY_ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export function getCachedProBusyIntervals(dateIso) {
  const cached = state.proBusyCache[dateIso];
  const expiresAt = proBusyCacheExpiry.get(dateIso);
  if (!cached || !Number.isFinite(expiresAt) || Date.now() >= expiresAt) {
    if (cached) delete state.proBusyCache[dateIso];
    proBusyCacheExpiry.delete(dateIso);
    return null;
  }
  return cached;
}

export function invalidateProBusyIntervals(dateIso) {
  if (!dateIso) return;
  proBusyGenerations.set(dateIso, (proBusyGenerations.get(dateIso) || 0) + 1);
  delete state.proBusyCache[dateIso];
  proBusyCacheExpiry.delete(dateIso);
  proBusyInflight.delete(dateIso);
}

export async function fetchProBusyIntervals(dateIso, { force = false } = {}) {
  if (!CONFIG.FREEBUSY_API_URL) return null;
  if (!force) {
    const cached = getCachedProBusyIntervals(dateIso);
    if (cached) return cached;
    const pending = proBusyInflight.get(dateIso);
    if (pending) return pending.promise;
  } else {
    invalidateProBusyIntervals(dateIso);
  }

  const generation = proBusyGenerations.get(dateIso) || 0;
  const base = CONFIG.FREEBUSY_API_URL.replace(/\/$/, "");
  const request = (async () => {
    const res = await fetch(`${base}/freebusy?date=${encodeURIComponent(dateIso)}`);
    if (!res.ok) throw new Error("Falha ao consultar disponibilidade");
    const data = await res.json().catch(() => null);
    if (!data || !Array.isArray(data.busy)) {
      throw new Error("Resposta inválida ao consultar disponibilidade");
    }
    const intervals = data.busy.filter((item) => {
      if (!item || typeof item.start !== "string" || typeof item.end !== "string" ||
          !FREEBUSY_ISO_DATETIME.test(item.start) || !FREEBUSY_ISO_DATETIME.test(item.end)) return false;
      const startMs = Date.parse(item.start);
      const endMs = Date.parse(item.end);
      return Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs;
    });
    if (intervals.length !== data.busy.length) {
      throw new Error("Resposta inválida ao consultar disponibilidade");
    }
    if ((proBusyGenerations.get(dateIso) || 0) === generation &&
        proBusyInflight.get(dateIso)?.promise === requestPromise) {
      state.proBusyCache[dateIso] = intervals;
      proBusyCacheExpiry.set(dateIso, Date.now() + FREEBUSY_CACHE_TTL_MS);
    }
    return intervals;
  })();
  const requestPromise = request;
  proBusyInflight.set(dateIso, { promise: requestPromise, generation });
  try {
    return await requestPromise;
  } finally {
    if (proBusyInflight.get(dateIso)?.promise === requestPromise) {
      proBusyInflight.delete(dateIso);
    }
  }
}

// Expiração é verificada também em cada leitura; este listener remove entradas
// vencidas quando a aba volta a ficar visível, sem fazer consultas em background.
if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") {
      // Uma consulta iniciada antes de a aba ir para background não deve
      // virar um snapshot "novo" quando resolver depois do retorno.
      for (const dateIso of [...proBusyInflight.keys()]) {
        proBusyGenerations.set(dateIso, (proBusyGenerations.get(dateIso) || 0) + 1);
        proBusyInflight.delete(dateIso);
      }
      return;
    }
    for (const dateIso of Object.keys(state.proBusyCache)) getCachedProBusyIntervals(dateIso);
  });
}

export function hasBusyOverlap(dateIso, timeStr, durationMin, busyIntervals) {
  const slotStart = new Date(`${dateIso}T${timeStr}:00-03:00`);
  const slotEnd = new Date(slotStart.getTime() + durationMin * 60000);

  return busyIntervals.some((item) => {
    const busyStart = new Date(item.start);
    const busyEnd = new Date(item.end);
    return slotStart < busyEnd && slotEnd > busyStart;
  });
}

export function buildGoogleCalendarLink(booking) {
  const [hour, min] = booking.time.split(":").map(Number);
  const start = new Date(`${booking.dateIso}T00:00:00`);
  start.setHours(hour, min, 0, 0);
  const end = new Date(start.getTime() + booking.proc.durationMin * 60000);

  const fmt = (d) => d.toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";
  const params = new URLSearchParams({
    action: "TEMPLATE",
    text: `${booking.proc.name} — ${CONFIG.STUDIO_NAME}`,
    dates: `${fmt(start)}/${fmt(end)}`,
    details: `Cliente: ${booking.clientName}\nTelefone: ${booking.clientPhone}\nValor: ${formatBRL(booking.proc.price)}`,
    location: CONFIG.STUDIO_ADDRESS
  });
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

export async function syncToGoogleCalendarAPI(booking) {
  if (!CONFIG.FREEBUSY_API_URL) return false;
  const base = CONFIG.FREEBUSY_API_URL.replace(/\/$/, "");
  try {
    const res = await fetch(`${base}/book`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        procId: booking.proc?.id,
        requestId: booking.requestId,
        dateIso: booking.dateIso,
        time: booking.time,
        clientName: booking.clientName,
        clientPhone: booking.clientPhone,
        intakeSensitivity: booking.intake?.sensitivity || "",
        intakeRemoval: booking.intake?.removal || "no",
        intakeNotes: booking.intake?.notes || "",
        paymentIntent: booking.paymentIntent || ""
      })
    });
    const result = await res.json().catch(() => ({}));
    if (res.ok) {
      invalidateProBusyIntervals(booking.dateIso);
      return result;
    }
    if (res.status === 409) invalidateProBusyIntervals(booking.dateIso);
    return {
      ok: false,
      status: res.status,
      error: result.error || "Falha ao registrar o agendamento."
    };
  } catch (error) {
    return { ok: false, error: error.message || "Não foi possível conectar ao backend." };
  }
}


// Pix transparente Mercado Pago (#90): o frontend só recebe QR Code,
// copia-e-cola, valor, expiração e status sanitizado. Token do
// provedor nunca vem ao navegador e nada redireciona para fora.
export async function createPixOrder(payload) {
  if (!CONFIG.FREEBUSY_API_URL) {
    throw new Error("Serviço de pagamento indisponível no momento.");
  }
  const base = CONFIG.FREEBUSY_API_URL.replace(/\/$/, "");
  let res;
  try {
    res = await fetch(`${base}/mercadopago/pix/orders`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new Error("Não foi possível conectar ao serviço de pagamento. Sua reserva segue válida.");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok || !data?.order) {
    throw new Error(data?.error || "Não foi possível gerar a cobrança Pix no momento.");
  }
  return data.order;
}

export async function fetchPixOrderStatus(orderId) {
  if (!CONFIG.FREEBUSY_API_URL) {
    throw new Error("Serviço de pagamento indisponível no momento.");
  }
  const base = CONFIG.FREEBUSY_API_URL.replace(/\/$/, "");
  let res;
  try {
    res = await fetch(`${base}/mercadopago/pix/orders/${encodeURIComponent(orderId)}`);
  } catch {
    throw new Error("Não foi possível consultar o status do pagamento Pix.");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok || !data?.order) {
    throw new Error(data?.error || "Não foi possível consultar o status do Pix.");
  }
  return data.order;
}

// Cartão transparente Mercado Pago (#100): o frontend envia só o
// token de uso único do Brick; dado bruto de cartão nunca passa
// por aqui nem pelo backend.
export async function createCardOrder(payload) {
  if (!CONFIG.FREEBUSY_API_URL) {
    throw new Error("Serviço de pagamento indisponível no momento.");
  }
  const base = CONFIG.FREEBUSY_API_URL.replace(/\/$/, "");
  let res;
  try {
    res = await fetch(`${base}/mercadopago/card/orders`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new Error("Não foi possível conectar ao serviço de pagamento. Sua reserva segue válida.");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok || !data?.order) {
    throw new Error(data?.error || "Não foi possível processar o cartão no momento.");
  }
  return data.order;
}

export async function fetchCardOrderStatus(orderId) {
  if (!CONFIG.FREEBUSY_API_URL) {
    throw new Error("Serviço de pagamento indisponível no momento.");
  }
  const base = CONFIG.FREEBUSY_API_URL.replace(/\/$/, "");
  let res;
  try {
    res = await fetch(`${base}/mercadopago/card/orders/${encodeURIComponent(orderId)}`);
  } catch {
    throw new Error("Não foi possível consultar o status do pagamento no cartão.");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok || !data?.order) {
    throw new Error(data?.error || "Não foi possível consultar o status do cartão.");
  }
  return data.order;
}

// Google Pay via Mercado Pago (#101): o frontend envia só o token
// gerado pelo SDK do Mercado Pago; credencial da carteira nunca é
// persistida nem passa pelo nosso backend além dessa chamada única.
export async function createGooglePayOrder(payload) {
  if (!CONFIG.FREEBUSY_API_URL) {
    throw new Error("Serviço de pagamento indisponível no momento.");
  }
  const base = CONFIG.FREEBUSY_API_URL.replace(/\/$/, "");
  let res;
  try {
    res = await fetch(`${base}/mercadopago/google-pay/orders`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new Error("Não foi possível conectar ao serviço de pagamento. Sua reserva segue válida.");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok || !data?.order) {
    throw new Error(data?.error || "Não foi possível processar o Google Pay no momento.");
  }
  return data.order;
}

export async function fetchGooglePayOrderStatus(orderId) {
  if (!CONFIG.FREEBUSY_API_URL) {
    throw new Error("Serviço de pagamento indisponível no momento.");
  }
  const base = CONFIG.FREEBUSY_API_URL.replace(/\/$/, "");
  let res;
  try {
    res = await fetch(`${base}/mercadopago/google-pay/orders/${encodeURIComponent(orderId)}`);
  } catch {
    throw new Error("Não foi possível consultar o status do Google Pay.");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok || !data?.order) {
    throw new Error(data?.error || "Não foi possível consultar o status do Google Pay.");
  }
  return data.order;
}

// Catálogo dinâmico (#67): preço/promoção/disponibilidade vêm do backend
// (Firestore). Falha de rede ou payload inválido retorna null e a página
// segue com o catálogo estático embutido, sem quebrar o agendamento.
// Compartilha chamadas concorrentes, mantém apenas respostas válidas em cache
// e segura falhas por um cooldown curto para evitar retry em cascata no boot.
const CATALOG_TIMEOUT_MS = 4000;
const CATALOG_FAILURE_COOLDOWN_MS = 30_000;
let catalogRequestPromise = null;
let catalogRequestController = null;
let catalogCache = null;
let catalogFailedAt = null;

export function fetchCatalog({ force = false } = {}) {
  const now = Date.now();
  if (!force && catalogCache) return Promise.resolve(catalogCache);
  if (!force && catalogRequestPromise) {
    if (catalogFailedAt === null || now - catalogFailedAt < CATALOG_FAILURE_COOLDOWN_MS) {
      return catalogRequestPromise;
    }
  }

  if (force) {
    // force invalida o snapshot anterior: em falha, os consumidores voltam
    // ao fallback estático em vez de reutilizar silenciosamente dados antigos.
    catalogCache = null;
    if (catalogRequestController) catalogRequestController.abort();
  }
  // Marca a nova geração como em voo antes de publicar a promise: callers
  // que chegarem após o cooldown devem compartilhar esta tentativa.
  catalogFailedAt = null;

  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const requestController = controller;
  let requestPromise;
  const execute = async () => {
    let timeoutId = null;
    let hasConfiguredEndpoint = false;
    try {
      if (!CONFIG.FREEBUSY_API_URL) return null;
      hasConfiguredEndpoint = true;
      const base = CONFIG.FREEBUSY_API_URL.replace(/\/$/, "");
      const signal = controller?.signal;
      if (controller) {
        timeoutId = setTimeout(() => controller.abort(), CATALOG_TIMEOUT_MS);
      }
      const res = await fetch(`${base}/catalog`, { signal });
      if (controller?.signal.aborted || catalogRequestPromise !== requestPromise) return null;
      if (!res.ok) return null;
      const data = await res.json();
      if (controller?.signal.aborted || catalogRequestPromise !== requestPromise) return null;
      if (!data || !Array.isArray(data.procedures)) return null;
      if (catalogRequestPromise === requestPromise) {
        catalogCache = data.procedures;
        catalogFailedAt = null;
      }
      return data.procedures;
    } catch {
      return null;
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
      // Uma requisição antiga abortada nunca pode limpar/alterar o estado novo.
      if (catalogRequestPromise === requestPromise) {
        catalogRequestController = null;
        if (!hasConfiguredEndpoint) {
          // Sem endpoint não há falha transitória: limpa o estado por completo.
          catalogCache = null;
          catalogFailedAt = null;
          catalogRequestPromise = null;
        } else if (!catalogCache) {
          catalogFailedAt = Date.now();
          // Mantém a promise resolvida com null até o cooldown expirar.
        } else {
          catalogRequestPromise = null;
        }
      }
    }
  };

  requestPromise = Promise.resolve().then(execute);
  catalogRequestController = requestController;
  catalogRequestPromise = requestPromise;
  return requestPromise;
}
