import { CONFIG, PROCEDURES, BASE_SLOTS, PRO_BUSY_BY_OFFSET, CLIENT_CONFLICT_OFFSET, UPCOMING_DAYS, formatBRL } from "./data.js";
import { state } from "./state.js";
import { showToast, maskPhone } from "./ui.js";
import { fetchProBusyIntervals, hasBusyOverlap, buildGoogleCalendarLink, syncToGoogleCalendarAPI } from "./api.js";
import { updateGoogleUI, initGoogleIdentity, connectGoogleAccount, disconnectGoogleAccount } from "./auth.js";


/**
 * Configuração do Google Cloud / Google Calendar API
 * Substitua GOOGLE_CLIENT_ID pelo seu ID OAuth 2.0 do Google Cloud Console
 * e PROFESSIONAL_CALENDAR_ID pelo e-mail/ID da agenda fixa da profissional.
 */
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

function renderDates() {
  const strip = document.getElementById("dateStrip");
  strip.innerHTML = UPCOMING_DAYS.map((day, idx) => `
    <button class="date-chip ${idx === state.selectedDateIdx ? "active" : ""}" type="button" data-date-idx="${idx}">
      <span>${day.weekday}</span>
      <strong>${day.dayMonth}</strong>
    </button>
  `).join("");
}

export async function renderSlots() {
  try {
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

  } finally {
    applyTimelineLayout();
  }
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
    <div class="confirmed-checklist">
      <strong>Cuidados antes do atendimento</strong>
      <ul>
        <li>Venha sem rímel, delineador ou maquiagem na região dos olhos.</li>
        <li>Evite cremes, demaquilantes ou produtos oleosos nos olhos no dia.</li>
        <li>Tolerância máxima de atraso de 10 minutos para não comprometer o atendimento.</li>
      </ul>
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
    document.querySelectorAll("#slotGrid .slot-btn").forEach((btn) => {
      btn.classList.toggle("active", btn === slot);
    });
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

function applyTimelineLayout() {
  const slotGrid = document.getElementById("slotGrid");
  if (!slotGrid) return;

  if (!slotGrid.dataset.timelineBound) {
    slotGrid.dataset.timelineBound = "true";
    slotGrid.addEventListener("click", (event) => {
      const clickedBtn = event.target.closest(".slot-btn");
      if (!clickedBtn || clickedBtn.disabled) return;
      slotGrid.querySelectorAll(".timeline-row").forEach((row) => {
        const btn = row.querySelector(".slot-btn");
        row.classList.toggle("is-active", btn === clickedBtn);
      });
    });
  }

  const directButtons = Array.from(slotGrid.children).filter((el) =>
    el.classList?.contains("slot-btn")
  );
  if (!directButtons.length) return;

  directButtons.forEach((btn) => {
    const time = btn.dataset.time || btn.textContent.trim().slice(0, 5);
    const isDisabled = Boolean(btn.disabled);
    const isActive = btn.classList.contains("active");

    btn.innerHTML = `
      <span class="timeline-slot-status">${isDisabled ? "Indisponível" : "Disponível"}</span>
      <span class="timeline-slot-badge" aria-hidden="true">${isDisabled ? "Ocupado" : isActive ? "Selecionado" : "Selecionar"}</span>
    `;

    const row = document.createElement("div");
    row.className = "timeline-row";
    if (isDisabled) row.classList.add("is-disabled");
    if (isActive) row.classList.add("is-active");

    const timeEl = document.createElement("span");
    timeEl.className = "timeline-time";
    timeEl.textContent = time;

    const trackEl = document.createElement("div");
    trackEl.className = "timeline-track";
    trackEl.setAttribute("aria-hidden", "true");
    trackEl.innerHTML = '<span class="timeline-dot"></span>';

    slotGrid.insertBefore(row, btn);
    row.appendChild(timeEl);
    row.appendChild(trackEl);
    row.appendChild(btn);
  });
}
