import { CONFIG, formatBRL } from "./data.js";
import { state } from "./state.js";

export async function fetchProBusyIntervals(dateIso) {
  if (!CONFIG.FREEBUSY_API_URL) return null;
  if (state.proBusyCache[dateIso]) return state.proBusyCache[dateIso];

  const base = CONFIG.FREEBUSY_API_URL.replace(/\/$/, "");
  const res = await fetch(`${base}/freebusy?date=${encodeURIComponent(dateIso)}`);
  if (!res.ok) throw new Error("Falha ao consultar disponibilidade");
  const data = await res.json().catch(() => null);
  if (!data || !Array.isArray(data.busy)) {
    throw new Error("Resposta inválida ao consultar disponibilidade");
  }
  const intervals = data.busy.filter((item) =>
    item &&
    Number.isFinite(Date.parse(item.start)) &&
    Number.isFinite(Date.parse(item.end)) &&
    Date.parse(item.end) > Date.parse(item.start)
  );
  if (intervals.length !== data.busy.length) {
    throw new Error("Resposta inválida ao consultar disponibilidade");
  }
  state.proBusyCache[dateIso] = intervals;
  return intervals;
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
        clientEmail: booking.clientEmail || "",
        notificationPreference: booking.notificationPreference || "whatsapp",
        intakeVisit: booking.intake?.visit || "",
        intakeSensitivity: booking.intake?.sensitivity || "",
        intakeRemoval: booking.intake?.removal || "no",
        intakeNotes: booking.intake?.notes || ""
      })
    });
    const result = await res.json().catch(() => ({}));
    if (res.ok) {
      delete state.proBusyCache[booking.dateIso];
      return result;
    }
    if (res.status === 409) delete state.proBusyCache[booking.dateIso];
    return {
      ok: false,
      status: res.status,
      error: result.error || "Falha ao registrar o agendamento."
    };
  } catch (error) {
    return { ok: false, error: error.message || "Não foi possível conectar ao backend." };
  }
}

