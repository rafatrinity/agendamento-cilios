import {
  BASE_SLOTS,
  BOOKING_RULES,
  CONFIG,
  PROCEDURES,
  UPCOMING_DAYS,
  applyRemoteCatalog,
  formatBRL,
} from "./data.js";
import { fetchCatalog, fetchProBusyIntervals } from "./api.js";
import { findNextAvailableSlot as searchAvailableSlot } from "./availability.js";

export function getShortestAvailableDurationMin(procedures = PROCEDURES, nowMs = Date.now()) {
  if (!Array.isArray(procedures)) return null;
  let shortest = null;
  for (const proc of procedures) {
    if (!proc || proc.available !== true) continue;
    if (proc.blockedUntil) {
      const blockedMs = Date.parse(proc.blockedUntil);
      if (Number.isFinite(blockedMs) && blockedMs > nowMs) continue;
    }
    const duration = Number(proc.durationMin);
    if (!Number.isFinite(duration) || duration <= 0) continue;
    if (shortest === null || duration < shortest) shortest = duration;
  }
  return shortest;
}
const MAX_NEXT_SLOT_DAYS_CHECKED = 14;

function getCivilDateKey(nowMs) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: BOOKING_RULES.timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date(nowMs));
  const map = Object.fromEntries(parts.map((part) => [part.type, Number(part.value)]));
  return {
    iso: `${map.year}-${String(map.month).padStart(2, "0")}-${String(map.day).padStart(2, "0")}`,
    dayNumber: Math.floor(Date.UTC(map.year, map.month - 1, map.day) / 86_400_000)
  };
}

function getIsoDayNumber(dateIso) {
  const [year, month, day] = String(dateIso).split("-").map(Number);
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

function capitalize(str) {
  if (!str) return "";
  return str.charAt(0).toUpperCase() + str.slice(1);
}

export function formatHomeDayLabel(dateIso, dayMeta, nowMs = Date.now()) {
  const today = getCivilDateKey(nowMs);
  const diffDays = getIsoDayNumber(dateIso) - today.dayNumber;
  if (diffDays === 0) return { dayLabel: "Hoje", isToday: true };
  if (diffDays === 1) return { dayLabel: "Amanhã", isToday: false };

  const d = new Date(`${dateIso}T12:00:00Z`);
  const weekday = dayMeta?.weekday
    || d.toLocaleDateString("pt-BR", { weekday: "short", timeZone: "UTC" }).replace(".", "");
  const dayMonth = dayMeta?.dayMonth
    || d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", timeZone: "UTC" });
  return { dayLabel: `${capitalize(weekday)} ${dayMonth}`, isToday: false };
}

export async function findHomeNextAvailableSlot({
  days = UPCOMING_DAYS,
  slots = BASE_SLOTS,
  getBusyIntervals = fetchProBusyIntervals,
  nowMs = Date.now(),
  minDurationMin = getShortestAvailableDurationMin(PROCEDURES, nowMs),
  maxDays = MAX_NEXT_SLOT_DAYS_CHECKED
} = {}) {
  const result = await searchAvailableSlot({
    days,
    slots,
    durationMin: minDurationMin,
    getBusyIntervals,
    nowMs,
    maxDays
  });
  if (result.status !== "found" || !result.slot) return result;

  const { dayLabel, isToday } = formatHomeDayLabel(
    result.slot.dateIso,
    result.slot.day,
    nowMs
  );
  return {
    status: "found",
    slot: {
      dateIso: result.slot.dateIso,
      time: result.slot.time,
      dayLabel,
      isToday,
      label: `${dayLabel}, ${result.slot.time}`
    }
  };
}

export { findHomeNextAvailableSlot as findNextAvailableSlot };

export function getCheapestMaintenancePrice(procedures = PROCEDURES, nowMs = Date.now()) {
  if (!Array.isArray(procedures)) return null;
  let minPrice = null;

  for (const proc of procedures) {
    if (!proc || proc.category !== "manutencao") continue;
    if (proc.available !== true) continue;
    if (proc.blockedUntil) {
      const blockedMs = Date.parse(proc.blockedUntil);
      if (Number.isFinite(blockedMs) && blockedMs > nowMs) continue;
    }
    const price = Number(proc.price);
    if (!Number.isFinite(price) || price <= 0) continue;
    if (minPrice === null || price < minPrice) {
      minPrice = price;
    }
  }

  return minPrice;
}

function updateBottomBarPrice(procedures = PROCEDURES, nowMs = Date.now()) {
  const priceEl = document.getElementById("homeBottomBarPrice");
  const labelEl = document.getElementById("homeBottomBarLabel");
  if (!priceEl) return;

  const minPrice = getCheapestMaintenancePrice(procedures, nowMs);
  if (minPrice === null) {
    if (labelEl) labelEl.textContent = "Atendimento";
    priceEl.textContent = "Ver valores";
    return;
  }

  if (labelEl) labelEl.textContent = "A partir de";
  priceEl.textContent = `${formatBRL(minPrice)} · manutenção`;
}

function applyNextSlotCardState(result) {
  const card = document.getElementById("heroNextSlotCard");
  const valueEl = document.getElementById("heroNextSlotValue");
  if (!card) return;

  card.setAttribute("aria-busy", "false");
  if (!valueEl) return;
  if (result?.status === "found" && result.slot?.label) {
    valueEl.textContent = result.slot.label;
    card.dataset.status = "ready";
    card.dataset.dateIso = result.slot.dateIso;
    card.dataset.time = result.slot.time;
    card.setAttribute("aria-label", `Próximo horário livre: ${result.slot.label}. Ver procedimentos`);
    card.classList.remove("hidden");
  } else {
    valueEl.textContent = "";
    card.dataset.status = result?.status || "unavailable";
    delete card.dataset.dateIso;
    delete card.dataset.time;
    card.classList.add("hidden");
  }
}

let homeAvailabilityRequestId = 0;

async function refreshHomeNextSlotCard() {
  const card = document.getElementById("heroNextSlotCard");
  if (!card || !CONFIG.FREEBUSY_API_URL) {
    if (card) applyNextSlotCardState({ status: "unavailable", slot: null });
    return;
  }

  const requestId = ++homeAvailabilityRequestId;
  // Nunca mantenha um horário antigo visível enquanto a agenda é revalidada.
  card.setAttribute("aria-busy", "true");
  card.classList.add("hidden");
  try {
    const result = await findHomeNextAvailableSlot();
    if (requestId !== homeAvailabilityRequestId || document.visibilityState === "hidden") return;
    applyNextSlotCardState(result);
  } catch {
    if (requestId === homeAvailabilityRequestId) {
      applyNextSlotCardState({ status: "unavailable", slot: null });
    }
  }
}

function initHomeV1() {
  // Atualiza preço imediatamente com fallback estático (sem preço fixo duplicado no HTML)
  updateBottomBarPrice(PROCEDURES);

  const card = document.getElementById("heroNextSlotCard");
  if (!CONFIG.FREEBUSY_API_URL) {
    if (card) applyNextSlotCardState({ status: "unavailable", slot: null });
    return;
  }

  if (card) card.setAttribute("aria-busy", "true");
  // Catálogo primeiro: preço e menor duração disponível mandam no card.
  fetchCatalog().then((remote) => {
    if (remote && applyRemoteCatalog(remote)) updateBottomBarPrice(PROCEDURES);
  }).catch(() => {
    // Fallback estático já exibido; falha de rede não vira rejeição não tratada.
  }).finally(() => {
    void refreshHomeNextSlotCard();
  });
}

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void refreshHomeNextSlotCard();
    else homeAvailabilityRequestId += 1;
  });
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initHomeV1);
  } else {
    initHomeV1();
  }
}
