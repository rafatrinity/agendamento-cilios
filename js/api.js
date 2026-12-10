import { CONFIG, formatBRL } from "./data.js";
import { state } from "./state.js";

export async function fetchProBusyIntervals(dateIso) {
  if (!CONFIG.FREEBUSY_API_URL) return null;
  if (state.proBusyCache[dateIso]) return state.proBusyCache[dateIso];

  const base = CONFIG.FREEBUSY_API_URL.replace(/\/$/, "");
  const res = await fetch(`${base}/freebusy?date=${encodeURIComponent(dateIso)}`);
  if (!res.ok) throw new Error("Falha ao consultar disponibilidade");
  const data = await res.json();
  const intervals = Array.isArray(data.busy) ? data.busy : [];
  state.proBusyCache[dateIso] = intervals;
  return intervals;
}

export function hasBusyOverlap(dateIso, timeStr, durationMin, busyIntervals) {
  const [hour, min] = timeStr.split(":").map(Number);
  const slotStart = new Date(`${dateIso}T00:00:00-03:00`);
  slotStart.setHours(hour, min, 0, 0);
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
    location: CONFIG.STUDIO_ADDRESS,
    add: CONFIG.PROFESSIONAL_CALENDAR_ID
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
        procName: booking.proc.name,
        durationMin: booking.proc.durationMin,
        priceFormatted: formatBRL(booking.proc.price),
        dateIso: booking.dateIso,
        time: booking.time,
        clientName: booking.clientName,
        clientPhone: booking.clientPhone,
        clientEmail: booking.clientEmail || "",
        notificationPreference: booking.notificationPreference || "whatsapp"
      })
    });
    const result = await res.json().catch(() => ({}));
    if (res.ok) {
      delete state.proBusyCache[booking.dateIso];
      return result;
    }
    return { ok: false, error: result.error || "Falha ao registrar o agendamento." };
  } catch (error) {
    return { ok: false, error: error.message || "Não foi possível conectar ao backend." };
  }
}

