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
        intakeSensitivity: booking.intake?.sensitivity || "",
        intakeRemoval: booking.intake?.removal || "no",
        intakeNotes: booking.intake?.notes || "",
        paymentIntent: booking.paymentIntent || ""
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


// Pix transparente (#57 PagBank / #90 Mercado Pago): o frontend só
// recebe QR Code, copia-e-cola, valor, expiração e status sanitizado.
// Token de nenhum provedor vem ao navegador e nenhum meio
// redireciona para fora da página.
export async function createPixOrder(payload, provider = "pagbank") {
  if (!CONFIG.FREEBUSY_API_URL) {
    throw new Error("Serviço de pagamento indisponível no momento.");
  }
  const base = CONFIG.FREEBUSY_API_URL.replace(/\/$/, "");
  let res;
  try {
    res = await fetch(`${base}/${provider === "mercadopago" ? "mercadopago" : "pagbank"}/pix/orders`, {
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

export async function fetchPixOrderStatus(orderId, provider = "pagbank") {
  if (!CONFIG.FREEBUSY_API_URL) {
    throw new Error("Serviço de pagamento indisponível no momento.");
  }
  const base = CONFIG.FREEBUSY_API_URL.replace(/\/$/, "");
  let res;
  try {
    res = await fetch(`${base}/${provider === "mercadopago" ? "mercadopago" : "pagbank"}/pix/orders/${encodeURIComponent(orderId)}`);
  } catch {
    throw new Error("Não foi possível consultar o status do pagamento Pix.");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok || !data?.order) {
    throw new Error(data?.error || "Não foi possível consultar o status do Pix.");
  }
  return data.order;
}

// Cartão transparente (#58): o navegador busca a chave pública, o
// PagBank.js criptografa o cartão localmente e só o texto criptografado
// vai ao backend. Número/validade/CVV nunca são enviados nem salvos.
export async function fetchCardPublicKey() {
  if (!CONFIG.FREEBUSY_API_URL) {
    throw new Error("Serviço de pagamento indisponível no momento.");
  }
  const base = CONFIG.FREEBUSY_API_URL.replace(/\/$/, "");
  let res;
  try {
    res = await fetch(`${base}/pagbank/card/public-key`);
  } catch {
    throw new Error("Não foi possível conectar ao serviço de pagamento. Sua reserva segue válida.");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok || !data?.publicKey) {
    throw new Error(data?.error || "Pagamento com cartão indisponível no momento.");
  }
  return data.publicKey;
}

export async function createCardOrder(payload) {
  if (!CONFIG.FREEBUSY_API_URL) {
    throw new Error("Serviço de pagamento indisponível no momento.");
  }
  const base = CONFIG.FREEBUSY_API_URL.replace(/\/$/, "");
  let res;
  try {
    res = await fetch(`${base}/pagbank/card/orders`, {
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
    res = await fetch(`${base}/pagbank/card/orders/${encodeURIComponent(orderId)}`);
  } catch {
    throw new Error("Não foi possível consultar o status do cartão.");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok || !data?.order) {
    throw new Error(data?.error || "Não foi possível consultar o status do cartão.");
  }
  return data.order;
}

// Google Pay (#49, slice sandbox): o navegador obtém a credencial do
// Google Pay e a envia uma única vez ao backend, que a repassa ao
// PagBank. A credencial nunca é salva (nem local/sessionStorage) nem
// logada aqui; a resposta é só o pedido sanitizado.
export async function createGooglePayOrder(payload) {
  if (!CONFIG.FREEBUSY_API_URL) {
    throw new Error("Serviço de pagamento indisponível no momento.");
  }
  const base = CONFIG.FREEBUSY_API_URL.replace(/\/$/, "");
  let res;
  try {
    res = await fetch(`${base}/pagbank/google-pay/orders`, {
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
    res = await fetch(`${base}/pagbank/google-pay/orders/${encodeURIComponent(orderId)}`);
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
export async function fetchCatalog() {
  if (!CONFIG.FREEBUSY_API_URL) return null;
  const base = CONFIG.FREEBUSY_API_URL.replace(/\/$/, "");
  try {
    const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(4000)
      : undefined;
    const res = await fetch(`${base}/catalog`, { signal });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data || !Array.isArray(data.procedures)) return null;
    return data.procedures;
  } catch {
    return null;
  }
}
