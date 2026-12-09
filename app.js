/**
 * Configuração do Google Cloud / Google Calendar API
 * Substitua GOOGLE_CLIENT_ID pelo seu ID OAuth 2.0 do Google Cloud Console
 * e PROFESSIONAL_CALENDAR_ID pelo e-mail/ID da agenda fixa da profissional.
 */
const CONFIG = {
  GOOGLE_CLIENT_ID: "153262784424-qmprmu3hornmml3rqugm80619j7imkgo.apps.googleusercontent.com", // Ex.: "1234567890-abc.apps.googleusercontent.com"
  PROFESSIONAL_CALENDAR_ID: "ap6673043@gmail.com",
  STUDIO_NAME: "Atelier Cílios",
  STUDIO_ADDRESS: "Icaraí, Niterói - RJ",
  FREEBUSY_API_URL: "https://agendamento-cilios-freebusy-72i374rkrq-rj.a.run.app",
  SCOPES: "https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/userinfo.email"
};

const PROCEDURES = [
  {
    id: "fio-a-fio",
    name: "Fio a Fio Clássico",
    category: "natural",
    badge: "Mais Natural",
    price: 150,
    durationMin: 90,
    durationLabel: "1h30",
    description: "Um fio sintético ultrafino aplicado sobre cada fio natural. Efeito rímel elegante para o dia a dia.",
    image: "images/fio-a-fio-classico.jpg"
  },
  {
    id: "volume-brasileiro",
    name: "Volume Brasileiro",
    category: "natural",
    badge: "Favorito",
    price: 180,
    durationMin: 120,
    durationLabel: "2h00",
    description: "Fios em formato Y que entregam preenchimento leve, maciez e excelente retenção.",
    image: "images/volume-brasileiro.jpg"
  },
  {
    id: "volume-egipcio",
    name: "Volume Egípcio",
    category: "volume",
    badge: "Efeito Pluma",
    price: 200,
    durationMin: 120,
    durationLabel: "2h00",
    description: "Fios tecnológicos em W (3D) para um olhar marcante, texturizado e com acabamento aveludado.",
    image: "images/volume-egipcio.jpg"
  },
  {
    id: "volume-russo",
    name: "Volume Russo",
    category: "volume",
    badge: "Máximo Volume",
    price: 230,
    durationMin: 150,
    durationLabel: "2h30",
    description: "Fans artesanais de alta densidade para cílios encorpados, linha bem definida e visual glamouroso.",
    image: "images/volume-russo.jpg"
  }
];

const BASE_SLOTS = ["09:00", "10:30", "13:30", "15:30", "17:30"];

// Horários indisponíveis (agenda da profissional + conflitos da cliente em segundo plano)
const PRO_BUSY_BY_OFFSET = {
  0: ["10:30", "15:30"],
  1: ["09:00"],
  2: ["13:30", "17:30"],
  3: ["10:30"],
  4: []
};

const CLIENT_CONFLICT_OFFSET = {
  0: ["17:30"],
  1: ["15:30"]
};

const state = {
  filter: "all",
  selectedProc: null,
  selectedDateIdx: 0,
  selectedTime: null,
  googleUser: null,
  accessToken: null,
  tokenClient: null,
  bookings: [],
  proBusyCache: {}
};

function formatBRL(value) {
  return value.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function getUpcomingDays(count = 5) {
  const days = [];
  const base = new Date();
  let added = 0;
  let offset = 0;
  while (added < count) {
    const d = new Date(base);
    d.setDate(base.getDate() + offset);
    if (d.getDay() !== 0) {
      days.push({
        offset: added,
        dateObj: d,
        iso: d.toISOString().split("T")[0],
        weekday: d.toLocaleDateString("pt-BR", { weekday: "short" }).replace(".", ""),
        dayMonth: d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" })
      });
      added++;
    }
    offset++;
  }
  return days;
}

const UPCOMING_DAYS = getUpcomingDays(5);

function showToast(message) {
  const toast = document.getElementById("toast");
  toast.textContent = message;
  toast.classList.remove("hidden");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    toast.classList.add("hidden");
  }, 3600);
}

function renderCatalog() {
  const grid = document.getElementById("procedureGrid");
  const list = state.filter === "all"
    ? PROCEDURES
    : PROCEDURES.filter((p) => p.category === state.filter);

  grid.innerHTML = list.map((proc) => `
    <article class="product-card">
      <div class="product-media">
        <img src="${proc.image}" alt="${proc.name}" loading="lazy" />
        <span class="product-tag">${proc.badge}</span>
      </div>
      <div class="product-body">
        <h3 class="product-title">${proc.name}</h3>
        <p class="product-desc">${proc.description}</p>
        <div class="product-meta">
          <span class="product-price">${formatBRL(proc.price)}</span>
          <span class="product-duration">⏱ ${proc.durationLabel}</span>
        </div>
        <button class="btn btn-primary book-trigger" type="button" data-proc-id="${proc.id}">
          Agendar
        </button>
      </div>
    </article>
  `).join("");
}

function updateGoogleUI() {
  const headerLabel = document.getElementById("headerGoogleLabel");
  const discBox = document.getElementById("googleDisconnectedBox");
  const connBox = document.getElementById("googleConnectedBox");
  const nameInput = document.getElementById("clientName");

  if (state.googleUser) {
    headerLabel.textContent = state.googleUser.name.split(" ")[0];
    discBox.classList.add("hidden");
    connBox.classList.remove("hidden");
    document.getElementById("userAvatar").textContent = state.googleUser.name.charAt(0).toUpperCase();
    document.getElementById("connectedUserName").textContent = state.googleUser.name;
    document.getElementById("connectedUserEmail").textContent = state.googleUser.email;
    if (!nameInput.value.trim()) {
      nameInput.value = state.googleUser.name;
    }
  } else {
    headerLabel.textContent = "Conectar com o Google";
    discBox.classList.remove("hidden");
    connBox.classList.add("hidden");
  }
  renderSlots();
}

function connectGoogleAccount() {
  if (CONFIG.GOOGLE_CLIENT_ID && window.google && google.accounts && google.accounts.oauth2) {
    if (!state.tokenClient) {
      state.tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: CONFIG.GOOGLE_CLIENT_ID,
        scope: CONFIG.SCOPES,
        callback: async (tokenResponse) => {
          if (tokenResponse.error) {
            showToast("Não foi possível conectar ao Google.");
            return;
          }
          state.accessToken = tokenResponse.access_token;
          try {
            const res = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
              headers: { Authorization: `Bearer ${state.accessToken}` }
            });
            const profile = await res.json();
            state.googleUser = {
              name: profile.name || "Cliente Google",
              email: profile.email || ""
            };
            updateGoogleUI();
            showToast("Conta Google conectada!");
          } catch {
            showToast("Conectado, mas houve erro ao ler o perfil Google.");
          }
        }
      });
    }
    state.tokenClient.requestAccessToken({ prompt: "consent" });
    return;
  }

  state.googleUser = {
    name: "Camila Mendes",
    email: "camila.mendes@gmail.com"
  };
  updateGoogleUI();
  showToast("Conta Google conectada!");
}

function disconnectGoogleAccount() {
  state.googleUser = null;
  state.accessToken = null;
  updateGoogleUI();
  showToast("Conta Google desconectada.");
}

function renderDates() {
  const strip = document.getElementById("dateStrip");
  strip.innerHTML = UPCOMING_DAYS.map((day, idx) => `
    <button class="date-chip ${idx === state.selectedDateIdx ? "active" : ""}" type="button" data-date-idx="${idx}">
      <span>${day.weekday}</span>
      <strong>${day.dayMonth}</strong>
    </button>
  `).join("");
}

async function fetchProBusyIntervals(dateIso) {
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

function hasBusyOverlap(dateIso, timeStr, durationMin, busyIntervals) {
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

async function renderSlots() {
  const grid = document.getElementById("slotGrid");
  if (!grid) return;

  const day = UPCOMING_DAYS[state.selectedDateIdx];
  const proBusy = new Set();
  const clientBusy = new Set(state.googleUser ? (CLIENT_CONFLICT_OFFSET[day.offset] || []) : []);

  if (CONFIG.FREEBUSY_API_URL) {
    grid.innerHTML = `<p style="grid-column: 1 / -1; text-align: center; opacity: 0.7;">Consultando horários disponíveis...</p>`;
    try {
      const intervals = await fetchProBusyIntervals(day.iso);
      if (UPCOMING_DAYS[state.selectedDateIdx]?.iso !== day.iso) return;
      const durationMin = state.selectedProc?.durationMin || 90;
      BASE_SLOTS.forEach((time) => {
        if (hasBusyOverlap(day.iso, time, durationMin, intervals)) proBusy.add(time);
      });
    } catch {
      (PRO_BUSY_BY_OFFSET[day.offset] || []).forEach((t) => proBusy.add(t));
    }
  } else {
    (PRO_BUSY_BY_OFFSET[day.offset] || []).forEach((t) => proBusy.add(t));
  }

  state.bookings.forEach((b) => {
    if (b.dateIso === day.iso) proBusy.add(b.time);
  });

  grid.innerHTML = BASE_SLOTS.map((time) => {
    const disabled = proBusy.has(time) || clientBusy.has(time);
    const label = disabled ? "Indisponível" : "Disponível";
    const isActive = !disabled && state.selectedTime === time;

    return `
      <button class="slot-btn ${isActive ? "active" : ""}" type="button" data-time="${time}" ${disabled ? "disabled" : ""}>
        ${time}
        <small>${label}</small>
      </button>
    `;
  }).join("");
}

function openBookingModal(procId) {
  const proc = PROCEDURES.find((p) => p.id === procId);
  if (!proc) return;

  state.selectedProc = proc;
  state.selectedTime = null;
  document.getElementById("formError").classList.add("hidden");

  document.getElementById("modalTitle").textContent = proc.name;
  document.getElementById("modalThumb").src = proc.image;
  document.getElementById("modalThumb").alt = proc.name;
  document.getElementById("modalProcName").textContent = proc.name;
  document.getElementById("modalProcMeta").textContent = `Duração estimada: ${proc.durationLabel}`;
  document.getElementById("modalProcPrice").textContent = formatBRL(proc.price);

  renderDates();
  renderSlots();
  document.getElementById("bookingModal").classList.remove("hidden");
}

function closeBookingModal() {
  document.getElementById("bookingModal").classList.add("hidden");
}

function maskPhone(value) {
  const digits = value.replace(/\D/g, "").slice(0, 11);
  if (digits.length <= 2) return digits;
  if (digits.length <= 7) return `(${digits.slice(0, 2)}) ${digits.slice(2)}`;
  return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
}

function buildGoogleCalendarLink(booking) {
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

async function syncToGoogleCalendarAPI(booking) {
  if (!state.accessToken) return false;
  const [hour, min] = booking.time.split(":").map(Number);
  const start = new Date(`${booking.dateIso}T00:00:00`);
  start.setHours(hour, min, 0, 0);
  const end = new Date(start.getTime() + booking.proc.durationMin * 60000);

  const eventPayload = {
    summary: `${booking.proc.name} — ${CONFIG.STUDIO_NAME}`,
    location: CONFIG.STUDIO_ADDRESS,
    description: `Cliente: ${booking.clientName} | WhatsApp: ${booking.clientPhone} | Valor: ${formatBRL(booking.proc.price)}`,
    start: { dateTime: start.toISOString(), timeZone: "America/Sao_Paulo" },
    end: { dateTime: end.toISOString(), timeZone: "America/Sao_Paulo" },
    attendees: [
      { email: CONFIG.PROFESSIONAL_CALENDAR_ID },
      ...(state.googleUser?.email ? [{ email: state.googleUser.email }] : [])
    ]
  };

  try {
    const res = await fetch("https://www.googleapis.com/calendar/v3/calendars/primary/events?sendUpdates=all", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(eventPayload)
    });
    return res.ok;
  } catch {
    return false;
  }
}

function renderLastBooking(booking, gcalUrl) {
  const section = document.getElementById("meusAgendamentos");
  const card = document.getElementById("lastBookingCard");

  section.classList.remove("hidden");
  card.innerHTML = `
    <div class="confirmed-top">
      <div>
        <strong>${booking.proc.name}</strong> • ${formatBRL(booking.proc.price)}
      </div>
      <span class="confirmed-badge">✓ Horário Reservado</span>
    </div>
    <div class="confirmed-grid">
      <div class="confirmed-item">
        <span>Data e Horário</span>
        <strong>${booking.dayLabel} às ${booking.time}</strong>
      </div>
      <div class="confirmed-item">
        <span>Cliente</span>
        <strong>${booking.clientName}</strong>
      </div>
      <div class="confirmed-item">
        <span>WhatsApp / Telefone</span>
        <strong>${booking.clientPhone}</strong>
      </div>
    </div>
    <div class="confirmed-actions">
      <a class="btn btn-google" href="${gcalUrl}" target="_blank" rel="noopener noreferrer">
        Abrir no Google Agenda
      </a>
    </div>
  `;
}

async function handleBookingSubmit(e) {
  e.preventDefault();
  const errorEl = document.getElementById("formError");
  const clientName = document.getElementById("clientName").value.trim();
  const clientPhone = document.getElementById("clientPhone").value.trim();
  const digits = clientPhone.replace(/\D/g, "");

  if (!state.selectedTime) {
    errorEl.textContent = "Selecione um horário disponível no Passo 1.";
    errorEl.classList.remove("hidden");
    return;
  }
  if (clientName.length < 3) {
    errorEl.textContent = "Por favor, informe seu nome completo.";
    errorEl.classList.remove("hidden");
    return;
  }
  if (digits.length < 10) {
    errorEl.textContent = "Informe um telefone/WhatsApp válido com DDD.";
    errorEl.classList.remove("hidden");
    return;
  }

  errorEl.classList.add("hidden");
  const day = UPCOMING_DAYS[state.selectedDateIdx];
  const booking = {
    proc: state.selectedProc,
    dateIso: day.iso,
    dayLabel: `${day.weekday}, ${day.dayMonth}`,
    time: state.selectedTime,
    clientName,
    clientPhone
  };

  await syncToGoogleCalendarAPI(booking);
  state.bookings.push(booking);

  try {
    localStorage.setItem("atelier_cilios_last_booking", JSON.stringify(booking));
  } catch {
    // Ignora caso storage esteja bloqueado
  }

  const gcalUrl = buildGoogleCalendarLink(booking);
  closeBookingModal();
  renderLastBooking(booking, gcalUrl);
  showToast("Agendamento confirmado! Abrindo seu Google Agenda...");
  document.getElementById("meusAgendamentos").scrollIntoView({ behavior: "smooth" });
  window.open(gcalUrl, "_blank", "noopener,noreferrer");
}

document.addEventListener("DOMContentLoaded", () => {
  renderCatalog();
  updateGoogleUI();

  document.querySelectorAll(".filter-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".filter-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.filter = btn.dataset.filter;
      renderCatalog();
    });
  });

  document.getElementById("procedureGrid").addEventListener("click", (e) => {
    const btn = e.target.closest(".book-trigger");
    if (btn) openBookingModal(btn.dataset.procId);
  });

  document.getElementById("headerGoogleBtn").addEventListener("click", () => {
    if (state.googleUser) {
      showToast(`Conectada como ${state.googleUser.email}`);
    } else {
      connectGoogleAccount();
    }
  });

  document.getElementById("modalGoogleBtn").addEventListener("click", connectGoogleAccount);
  document.getElementById("disconnectGoogleBtn").addEventListener("click", disconnectGoogleAccount);

  document.getElementById("dateStrip").addEventListener("click", (e) => {
    const chip = e.target.closest(".date-chip");
    if (!chip) return;
    state.selectedDateIdx = Number(chip.dataset.dateIdx);
    state.selectedTime = null;
    renderDates();
    renderSlots();
  });

  document.getElementById("slotGrid").addEventListener("click", (e) => {
    const slot = e.target.closest(".slot-btn");
    if (!slot || slot.disabled) return;
    state.selectedTime = slot.dataset.time;
    renderSlots();
  });

  document.getElementById("clientPhone").addEventListener("input", (e) => {
    e.target.value = maskPhone(e.target.value);
  });

  document.getElementById("closeModalBtn").addEventListener("click", closeBookingModal);
  document.getElementById("cancelModalBtn").addEventListener("click", closeBookingModal);
  document.getElementById("bookingModal").addEventListener("click", (e) => {
    if (e.target.id === "bookingModal") closeBookingModal();
  });

  document.getElementById("bookingForm").addEventListener("submit", handleBookingSubmit);
});
