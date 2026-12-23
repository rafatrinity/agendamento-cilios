import { getSlotUnavailableReason } from "./data.js";
import { fetchProBusyIntervals, hasBusyOverlap } from "./api.js";

/**
 * Busca o primeiro horário que atende às regras de duração, antecedência,
 * dias de funcionamento e conflitos externos/locais.
 *
 * A função é compartilhada pelos fluxos Home e Agenda; cada consumidor
 * informa sua janela e duração, sem duplicar a regra de procura.
 */
export async function findNextAvailableSlot({
  days = [],
  slots = [],
  durationMin,
  getBusyIntervals = fetchProBusyIntervals,
  nowMs = Date.now(),
  maxDays = 30,
  localBookings = [],
  isCurrent = () => true
} = {}) {
  if (!Number.isFinite(durationMin) || durationMin <= 0) {
    return { status: "empty", slot: null };
  }

  const limit = Number.isFinite(maxDays) && maxDays > 0 ? Math.floor(maxDays) : 0;
  const candidates = Array.isArray(days) ? days.slice(0, limit) : [];
  for (const day of candidates) {
    if (!isCurrent()) return { status: "cancelled", slot: null };
    if (!day?.iso) continue;
    const weekday = new Date(`${day.iso}T12:00:00Z`).getUTCDay();
    if (day.isSunday || !Number.isFinite(weekday) || weekday === 0) continue;
    const eligibleTimes = slots.filter(
      (time) => getSlotUnavailableReason(day.iso, time, durationMin, nowMs) === null
    );
    if (eligibleTimes.length === 0) continue;

    let busyIntervals;
    try {
      busyIntervals = await getBusyIntervals(day.iso);
    } catch {
      return isCurrent()
        ? { status: "unavailable", slot: null }
        : { status: "cancelled", slot: null };
    }
    if (!isCurrent()) return { status: "cancelled", slot: null };
    if (!Array.isArray(busyIntervals)) {
      return { status: "unavailable", slot: null };
    }

    const time = eligibleTimes.find((candidate) =>
      !hasBusyOverlap(day.iso, candidate, durationMin, busyIntervals) &&
      !localBookings.some((booking) =>
        booking.dateIso === day.iso && booking.time === candidate
      )
    );
    if (!isCurrent()) return { status: "cancelled", slot: null };
    if (time) {
      return { status: "found", slot: { dateIso: day.iso, time, day } };
    }
  }

  return { status: "empty", slot: null };
}


/**
 * Registra a revalidação da agenda quando a aba volta a ficar visível.
 * A leitura do modal ativo é feita no momento do evento, não no binding.
 */
export function bindBookingModalVisibilityRefresh({
  documentRef,
  getActiveModalId,
  refreshSlots
} = {}) {
  if (!documentRef?.addEventListener ||
      typeof getActiveModalId !== "function" ||
      typeof refreshSlots !== "function") return;

  documentRef.addEventListener("visibilitychange", () => {
    if (documentRef.visibilityState === "visible" &&
        getActiveModalId() === "bookingModal") {
      void refreshSlots();
    }
  });
}
