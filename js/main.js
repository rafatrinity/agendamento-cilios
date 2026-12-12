import { CONFIG, PROCEDURES, BASE_SLOTS, UPCOMING_DAYS, formatBRL, getSlotUnavailableReason } from "./data.js";
import { state } from "./state.js";
import { showToast, maskPhone } from "./ui.js";
import { fetchProBusyIntervals, hasBusyOverlap, buildGoogleCalendarLink, syncToGoogleCalendarAPI } from "./api.js";
import { updateGoogleUI, initGoogleIdentity, connectGoogleAccount, disconnectGoogleAccount } from "./auth.js";

const PROCEDURE_PRESENTATION = {
  "fio-a-fio": {
    volumeLevel: 1,
    volumeLabel: "Leve",
    retention: "20 a 30 dias",
    indication: "Para quem deseja realçar os cílios com um efeito natural, delicado e próximo ao rímel.",
    maintenance: "A manutenção costuma ser avaliada entre 15 e 21 dias, conforme a retenção dos fios."
  },
  "volume-brasileiro": {
    volumeLevel: 2,
    volumeLabel: "Equilibrado",
    retention: "20 a 30 dias",
    indication: "Para quem procura preenchimento perceptível, mantendo leveza e naturalidade.",
    maintenance: "A manutenção costuma ser avaliada entre 15 e 21 dias, conforme a retenção dos fios."
  },
  "volume-egipcio": {
    volumeLevel: 3,
    volumeLabel: "Intenso",
    retention: "20 a 30 dias",
    indication: "Para quem gosta de textura, definição e um olhar mais marcante.",
    maintenance: "A manutenção costuma ser avaliada entre 15 e 21 dias, conforme a retenção dos fios."
  },
  "volume-russo": {
    volumeLevel: 4,
    volumeLabel: "Glamour",
    retention: "20 a 30 dias",
    indication: "Para quem prefere cílios mais encorpados, com densidade e destaque.",
    maintenance: "A manutenção costuma ser avaliada entre 15 e 21 dias, conforme a retenção dos fios."
  },
  "manutencao-fio-a-fio": {
    volumeLevel: 1,
    volumeLabel: "Leve",
    retention: "15 a 21 dias",
    indication: "Para quem já utiliza a técnica fio a fio e deseja recuperar o preenchimento.",
    maintenance: "O retoque depende da quantidade de fios preservados e da avaliação do procedimento anterior."
  },
  "manutencao-brasileiro": {
    volumeLevel: 2,
    volumeLabel: "Equilibrado",
    retention: "15 a 21 dias",
    indication: "Para quem já utiliza o volume brasileiro e deseja recuperar falhas e definição.",
    maintenance: "O retoque depende da quantidade de fios preservados e da avaliação do procedimento anterior."
  },
  "manutencao-egipcio": {
    volumeLevel: 3,
    volumeLabel: "Intenso",
    retention: "15 a 21 dias",
    indication: "Para quem já utiliza o volume egípcio e deseja recuperar a textura e o efeito pluma.",
    maintenance: "O retoque depende da quantidade de fios preservados e da avaliação do procedimento anterior."
  },
  "manutencao-russo": {
    volumeLevel: 4,
    volumeLabel: "Glamour",
    retention: "15 a 21 dias",
    indication: "Para quem já utiliza o volume russo e deseja recuperar a densidade do olhar.",
    maintenance: "O retoque depende da quantidade de fios preservados e da avaliação do procedimento anterior."
  }
};

const MAINTENANCE_BY_BASE_ID = {
  "fio-a-fio": "manutencao-fio-a-fio",
  "volume-brasileiro": "manutencao-brasileiro",
  "volume-egipcio": "manutencao-egipcio",
  "volume-russo": "manutencao-russo"
};

const STUDIO_MAPS_URL = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(CONFIG.STUDIO_ADDRESS)}`;

let recommendedProcedureId = null;
let bookingReviewStage = false;
const cardModeByBaseId = new Map();

function findMaintenanceFor(baseProc) {
  const mappedId = MAINTENANCE_BY_BASE_ID[baseProc.id];
  if (mappedId) {
    const exactMatch = PROCEDURES.find((item) => item.id === mappedId);
    if (exactMatch) return exactMatch;
  }

  return PROCEDURES.find(
    (item) =>
      item.category === "manutencao" &&
      (item.id === `manutencao-${baseProc.id}` ||
        item.id === `manutencao-${baseProc.id.replace(/^volume-/, "")}`)
  ) || null;
}

function getPresentation(proc) {
  return PROCEDURE_PRESENTATION[proc.id] || {
    volumeLevel: 2,
    volumeLabel: "Equilibrado",
    retention: "Consulte a profissional",
    indication: "A técnica pode ser escolhida conforme o efeito desejado e a avaliação dos fios naturais.",
    maintenance: "A frequência de manutenção deve considerar a retenção e a condição dos fios."
  };
}

function renderCatalog() {
  const grid = document.getElementById("procedureGrid");
  if (!grid) return;

  const baseList = PROCEDURES.filter((proc) => proc.category !== "manutencao");
  const list = state.filter === "all"
    ? baseList
    : baseList.filter((proc) => proc.category === state.filter);

  grid.innerHTML = list.map((proc) => {
    const maintProc = findMaintenanceFor(proc);
    const mode = cardModeByBaseId.get(proc.id) === "manutencao" && maintProc
      ? "manutencao"
      : "procedimento";
    const activeProc = mode === "manutencao" ? maintProc : proc;
    const presentation = getPresentation(activeProc);
    const isRecommended = recommendedProcedureId === proc.id || recommendedProcedureId === activeProc.id;
    const volumeDots = Array.from({ length: 5 }, (_, index) =>
      `<span class="volume-dot ${index < presentation.volumeLevel ? "active" : ""}"></span>`
    ).join("");

    return `
      <article class="product-card ${isRecommended ? "is-recommended" : ""}" data-proc-card="${proc.id}">
        <div class="product-media">
          <picture>
            <source type="image/webp" srcset="${activeProc.image.replace(/\.jpg$/i, "")}-400.webp 400w, ${activeProc.image.replace(/\.jpg$/i, "")}-800.webp 800w, ${activeProc.image.replace(/\.jpg$/i, "")}-1152.webp 1152w" sizes="(max-width: 640px) 100vw, 280px" />
            <img src="${activeProc.image}" width="1152" height="864" alt="${activeProc.name}" loading="lazy" />
          </picture>
          <span class="product-tag">${activeProc.badge}</span>
          <div class="volume-meter" aria-label="Volume ${presentation.volumeLabel}">
            <span class="volume-label">${presentation.volumeLabel}</span>
            <span class="volume-dots" aria-hidden="true">${volumeDots}</span>
          </div>
        </div>
        <div class="product-body">
          ${isRecommended ? '<span class="recommendation-label">✦ Ideal para você</span>' : ""}
          <div class="product-header-row">
            <h3 class="product-title">${proc.name}</h3>
            ${maintProc ? `
              <div class="card-mode-switch" role="group" aria-label="Tipo de atendimento para ${proc.name}">
                <button class="card-mode-btn ${mode === "procedimento" ? "active" : ""}" type="button" data-base-id="${proc.id}" data-mode="procedimento" aria-pressed="${mode === "procedimento"}">Procedimento</button>
                <button class="card-mode-btn ${mode === "manutencao" ? "active" : ""}" type="button" data-base-id="${proc.id}" data-mode="manutencao" aria-pressed="${mode === "manutencao"}">Manutenção</button>
              </div>
            ` : ""}
          </div>
          <p class="product-desc">${activeProc.description}</p>
          <span class="product-retention">Durabilidade: ${presentation.retention}</span>
          <div class="product-meta">
            <div class="product-meta-item">
              <span class="product-meta-label">Valor</span>
              <strong class="product-price">${formatBRL(activeProc.price)}</strong>
            </div>
            <div class="product-meta-item">
              <span class="product-meta-label">Duração</span>
              <strong class="product-duration">◷ ${activeProc.durationLabel}</strong>
            </div>
          </div>
          <div class="product-actions">
            <button class="btn btn-details details-trigger" type="button" data-proc-id="${activeProc.id}">Detalhes</button>
            <button class="btn btn-primary book-trigger" type="button" data-proc-id="${activeProc.id}">Agendar</button>
          </div>
        </div>
      </article>
    `;
  }).join("");
}

function renderDates() {
  const strip = document.getElementById("dateStrip");
  if (!strip) return;
  strip.innerHTML = UPCOMING_DAYS.map((day, idx) => `
    <button class="date-chip ${idx === state.selectedDateIdx ? "active" : ""}" type="button" data-date-idx="${idx}" aria-pressed="${idx === state.selectedDateIdx}" aria-label="${day.fullLabel}">
      <span>${day.weekday}</span>
      <strong>${day.dayMonth}</strong>
    </button>
  `).join("");

  const range = document.getElementById("calendarRange");
  if (range && UPCOMING_DAYS.length) {
    range.textContent = `${UPCOMING_DAYS[0].dayMonth} a ${UPCOMING_DAYS.at(-1).dayMonth} · próximos ${CONFIG.BOOKING_WINDOW_DAYS} dias`;
  }
  updateCalendarNav();
}

function updateCalendarNav() {
  const strip = document.getElementById("dateStrip");
  const prev = document.getElementById("calendarPrevBtn");
  const next = document.getElementById("calendarNextBtn");
  if (!strip || !prev || !next) return;
  const maxScroll = Math.max(0, strip.scrollWidth - strip.clientWidth);
  prev.disabled = strip.scrollLeft <= 1;
  next.disabled = strip.scrollLeft >= maxScroll - 1;
}

function scrollCalendar(direction) {
  const strip = document.getElementById("dateStrip");
  if (!strip) return;
  strip.scrollBy({ left: direction * Math.max(220, strip.clientWidth * 0.8), behavior: "smooth" });
}

function setNextAvailableStatus(message) {
  const status = document.getElementById("nextAvailableStatus");
  if (status) status.textContent = message;
}

let nextAvailableSearchId = 0;

function collectBookingIntake() {
  const visit = document.querySelector('input[name="intakeVisit"]:checked')?.value || "";
  const sensitivity = document.querySelector('input[name="intakeSensitivity"]:checked')?.value || "";
  const removal = document.querySelector('input[name="intakeRemoval"]:checked')?.value || "no";
  const notes = document.getElementById("intakeNotes")?.value?.trim().slice(0, 300) || "";
  return { visit, sensitivity, removal, notes };
}

async function findNextAvailableSlot() {
  const button = document.getElementById("nextAvailableBtn");
  const proc = state.selectedProc;
  if (!button || !proc || button.disabled) return;

  const searchId = ++nextAvailableSearchId;
  button.disabled = true;
  button.textContent = "Procurando...";
  setNextAvailableStatus("Consultando a agenda nos próximos 30 dias...");

  try {
    for (let idx = 0; idx < UPCOMING_DAYS.length; idx += 1) {
      const day = UPCOMING_DAYS[idx];
      const candidateTimes = BASE_SLOTS.filter((time) =>
        !getSlotUnavailableReason(day.iso, time, proc.durationMin)
      );
      if (!candidateTimes.length) continue;

      const intervals = await fetchProBusyIntervals(day.iso);
      if (searchId !== nextAvailableSearchId || state.selectedProc !== proc) return;

      const time = candidateTimes.find((candidate) =>
        !hasBusyOverlap(day.iso, candidate, proc.durationMin, intervals) &&
        !state.bookings.some((booking) => booking.dateIso === day.iso && booking.time === candidate)
      );
      if (!time) continue;

      state.selectedDateIdx = idx;
      state.selectedTime = time;
      renderDates();
      document.querySelector(`[data-date-idx="${idx}"]`)?.scrollIntoView({
        behavior: "smooth",
        block: "nearest",
        inline: "center"
      });
      await renderSlots();
      if (searchId !== nextAvailableSearchId) return;
      setNextAvailableStatus(`Próximo horário disponível: ${day.fullLabel}, às ${time}.`);
      return;
    }

    setNextAvailableStatus("Não há horários disponíveis nos próximos 30 dias para este procedimento. Tente novamente mais tarde ou fale com o estúdio pelos canais oficiais.");
  } catch {
    if (searchId === nextAvailableSearchId) {
      setNextAvailableStatus("Não foi possível concluir a busca na agenda. Tente novamente em alguns instantes.");
    }
  } finally {
    if (searchId === nextAvailableSearchId) {
      button.disabled = false;
      button.textContent = "Próximo horário disponível";
    }
  }
}

let availabilityRequestId = 0;
let pendingBookingRequest = null;

function setAvailabilityStatus(status) {
  state.availabilityStatus = status;
  const submitBtn = document.getElementById("confirmBookingBtn");
  if (submitBtn) submitBtn.disabled = status !== "ready";
}

function renderAvailabilityError(grid) {
  state.selectedTime = null;
  setAvailabilityStatus("error");
  grid.innerHTML = `
    <div class="slot-error" role="alert">
      <p>Não foi possível consultar a agenda da profissional. Nenhum horário foi confirmado como disponível.</p>
      <button class="btn btn-details slot-retry-btn" type="button" data-action="retry-availability">Tentar novamente</button>
    </div>
  `;
}

export async function renderSlots() {
  const grid = document.getElementById("slotGrid");
  if (!grid) return;

  const requestId = ++availabilityRequestId;
  const day = UPCOMING_DAYS[state.selectedDateIdx];
  const durationMin = state.selectedProc?.durationMin || 90;

  if (!CONFIG.FREEBUSY_API_URL) {
    renderAvailabilityError(grid);
    return;
  }

  setAvailabilityStatus("loading");
  grid.innerHTML = '<p class="slot-loading" role="status">Consultando horários disponíveis...</p>';

  let intervals;
  try {
    intervals = await fetchProBusyIntervals(day.iso);
  } catch {
    if (requestId !== availabilityRequestId) return;
    renderAvailabilityError(grid);
    return;
  }

  if (requestId !== availabilityRequestId) return;
  if (!Array.isArray(intervals)) {
    renderAvailabilityError(grid);
    return;
  }

  const unavailable = new Map();
  const reasonLabels = {
    past: "Horário passado",
    lead: "Antecedência mínima",
    closing: "Ultrapassa o fechamento",
    busy: "Indisponível"
  };
  BASE_SLOTS.forEach((time) => {
    const reason = getSlotUnavailableReason(day.iso, time, durationMin);
    if (reason) unavailable.set(time, reasonLabels[reason]);
    else if (hasBusyOverlap(day.iso, time, durationMin, intervals)) unavailable.set(time, reasonLabels.busy);
  });

  state.bookings.forEach((booking) => {
    if (booking.dateIso === day.iso && !unavailable.has(booking.time)) {
      unavailable.set(booking.time, reasonLabels.busy);
    }
  });

  if (state.selectedTime && unavailable.has(state.selectedTime)) {
    state.selectedTime = null;
  }

  grid.innerHTML = BASE_SLOTS.map((time) => {
    const disabled = unavailable.has(time);
    const label = disabled ? unavailable.get(time) : "Disponível";
    const badge = disabled ? "Indisponível" : state.selectedTime === time ? "Selecionado" : "Selecionar";
    const isActive = !disabled && state.selectedTime === time;

    return `
      <button class="slot-btn ${isActive ? "active" : ""}" type="button" data-time="${time}" data-status-label="${label}" data-badge-label="${badge}" ${disabled ? "disabled" : ""} aria-label="${time}, ${isActive ? "Selecionado" : label}" aria-pressed="${isActive}">
        ${time}
        <small>${label}</small>
      </button>
    `;
  }).join("");

  if (unavailable.size === BASE_SLOTS.length) {
    setNextAvailableStatus("Nenhum horário disponível nesta data. Use “Próximo horário disponível” ou escolha outra data nos próximos 30 dias.");
  } else if (document.getElementById("nextAvailableStatus")?.textContent.startsWith("Nenhum horário disponível nesta data.")) {
    setNextAvailableStatus("");
  }

  setAvailabilityStatus("ready");
  applyTimelineLayout();
}

function updateFilterButtons(filter) {
  document.querySelectorAll(".filter-btn").forEach((button) => {
    const isActive = button.dataset.filter === filter;
    button.classList.toggle("active", isActive);
    button.setAttribute("aria-selected", String(isActive));
  });
}

function chooseRecommendation(procId) {
  const proc = PROCEDURES.find((item) => item.id === procId && item.category !== "manutencao");
  if (!proc) return;

  state.filter = "all";
  recommendedProcedureId = procId;
  updateFilterButtons("all");
  renderCatalog();

  document.getElementById("consultPanel").classList.add("hidden");
  document.getElementById("consultFloatingBtn").setAttribute("aria-expanded", "false");

  const card = document.querySelector(`[data-proc-card="${procId}"]`);
  if (card) {
    card.scrollIntoView({ behavior: "smooth", block: "center" });
  }
}

let activeModalId = null;
let modalReturnFocus = null;
const MODAL_FOCUSABLE_SELECTOR = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function showModal(modalId) {
  const modal = document.getElementById(modalId);
  if (!modal) return;
  if (!activeModalId) modalReturnFocus = document.activeElement;
  if (activeModalId && activeModalId !== modalId) document.getElementById(activeModalId)?.classList.add("hidden");
  activeModalId = modalId;
  modal.classList.remove("hidden");
  document.getElementById("consultFloatingWidget")?.classList.add("is-modal-open");
  const body = modal.querySelector(".modal-body");
  if (body) body.scrollTop = 0;
  const initialFocus = modal.querySelector("[data-modal-initial-focus]") || modal.querySelector(".modal-header .icon-close") || modal.querySelector(MODAL_FOCUSABLE_SELECTOR);
  requestAnimationFrame(() => initialFocus?.focus());
}

function closeActiveModal(expectedModalId = null) {
  if (!activeModalId || (expectedModalId && activeModalId !== expectedModalId)) return;
  document.getElementById(activeModalId)?.classList.add("hidden");
  activeModalId = null;
  const anotherModalIsOpen = ["procedureDetailsModal", "bookingModal"].some((id) => !document.getElementById(id)?.classList.contains("hidden"));
  if (!anotherModalIsOpen) document.getElementById("consultFloatingWidget")?.classList.remove("is-modal-open");
  const target = modalReturnFocus;
  modalReturnFocus = null;
  if (target?.isConnected && !target.closest(".hidden")) requestAnimationFrame(() => target.focus());
}

function openDetailsModal(procId) {
  const proc = PROCEDURES.find((item) => item.id === procId);
  if (!proc) return;
  const presentation = getPresentation(proc);
  document.getElementById("detailsBadge").textContent = proc.badge;
  document.getElementById("detailsTitle").textContent = proc.name;
  document.getElementById("detailsDescription").textContent = proc.description;
  document.getElementById("detailsIndication").textContent = presentation.indication;
  document.getElementById("detailsRetention").textContent = presentation.retention;
  document.getElementById("detailsMaintenance").textContent = presentation.maintenance;
  document.getElementById("detailsPrice").textContent = formatBRL(proc.price);
  document.getElementById("detailsDuration").textContent = proc.durationLabel;
  document.getElementById("detailsBookBtn").dataset.procId = proc.id;
  showModal("procedureDetailsModal");
}

function closeDetailsModal() { closeActiveModal("procedureDetailsModal"); }

function openBookingModal(procId) {
  const proc = PROCEDURES.find((item) => item.id === procId);
  if (!proc) return;
  const intakeVisitOptions = document.querySelectorAll('input[name="intakeVisit"]');
  if (proc.category === "manutencao" && !document.querySelector('input[name="intakeVisit"]:checked')) {
    intakeVisitOptions.forEach((radio) => {
      radio.checked = radio.value === "maintenance";
    });
  }
  setBookingReviewStage(false);
  const previousProc = state.selectedProc;
  const changedProcedure = Boolean(previousProc && previousProc.id !== proc.id);
  const hadPreviousTemporalChoice = state.selectedTime !== null || state.selectedDateIdx !== 0;
  state.selectedProc = proc;
  state.selectedDateIdx = 0;
  state.selectedTime = null;
  nextAvailableSearchId += 1;
  setNextAvailableStatus("");
  pendingBookingRequest = null;
  document.getElementById("formError").classList.add("hidden");
  const notice = document.getElementById("bookingSelectionNotice");
  if (notice) {
    notice.textContent = changedProcedure
      ? "Você mudou de procedimento. Escolha novamente a data e o horário para " + proc.name + "."
      : hadPreviousTemporalChoice ? "Ao reabrir o agendamento, escolha novamente a data e o horário." : "";
    notice.classList.toggle("hidden", !changedProcedure && !hadPreviousTemporalChoice);
  }
  document.getElementById("modalTitle").textContent = proc.name;
  document.getElementById("modalThumb").src = proc.image;
  document.getElementById("modalThumbWebp").srcset = proc.image.replace(/\.jpg$/i, "-400.webp");
  document.getElementById("modalThumb").alt = proc.name;
  document.getElementById("modalProcName").textContent = proc.name;
  document.getElementById("modalProcMeta").textContent = "Duração estimada: " + proc.durationLabel;
  document.getElementById("modalProcPrice").textContent = formatBRL(proc.price);
  renderDates();
  showModal("bookingModal");
  renderSlots();
}

function closeBookingModal() {
  nextAvailableSearchId += 1;
  pendingBookingRequest = null;
  closeActiveModal("bookingModal");
}

function updateNotificationFields() {
  const preference = document.getElementById("notificationPreference")?.value || "whatsapp";
  const emailField = document.getElementById("notificationEmailField");
  const emailInput = document.getElementById("clientEmail");
  const phoneInput = document.getElementById("clientPhone");
  const phoneLabel = document.querySelector('label[for="clientPhone"]');
  const needsEmail = preference === "email" || preference === "both";
  const needsManualEmail = needsEmail && !state.googleUser?.email;
  const needsWhatsApp = preference === "whatsapp" || preference === "both";

  emailField?.classList.toggle("hidden", !needsManualEmail);
  if (phoneInput) phoneInput.required = needsWhatsApp;
  if (phoneLabel) phoneLabel.textContent = needsWhatsApp ? "Telefone / WhatsApp *" : "Telefone / WhatsApp (opcional)";
  if (emailInput) {
    emailInput.required = needsManualEmail;
    if (state.googleUser?.email) {
      emailInput.value = state.googleUser.email;
    }
  }

  // A troca de canal pode tornar um campo opcional ou obrigatório; limpa ou
  // apresenta o erro imediatamente nos campos que a cliente já tocou.
  ["clientPhone", "clientEmail"].forEach((fieldName) => {
    if (document.getElementById(fieldName)?.dataset.touched === "true") {
      validateContactField(fieldName);
    }
  });
}

function renderLastBooking(booking, gcalUrl, apiResult) {
  const section = document.getElementById("meusAgendamentos");
  const card = document.getElementById("lastBookingCard");

  const notifications = Array.isArray(apiResult?.notifications) ? apiResult.notifications : [];
  const notificationsSent = notifications.length > 0 && notifications.every((item) => item.status === "sent");
  const notificationStatus = notificationsSent
    ? "A confirmação foi enviada pelo canal escolhido."
    : "Sua reserva está confirmada. Uma ou mais notificações não foram enviadas; isso não altera seu horário reservado.";

  section.classList.remove("hidden");
  card.innerHTML = `
    <div class="confirmed-top">
      <div><strong>${booking.proc.name}</strong> • ${formatBRL(booking.proc.price)}</div>
      <span class="confirmed-badge">✓ Agendamento confirmado</span>
    </div>
    <p class="booking-notification-status">${notificationStatus}</p>
    <div class="confirmed-grid">
      <div class="confirmed-item">
        <span>Data e horário</span>
        <strong>${booking.dayLabel} às ${booking.time}</strong>
      </div>
      <div class="confirmed-item">
        <span>Cliente</span>
        <strong>${booking.clientName}</strong>
      </div>
      <div class="confirmed-item">
        <span>WhatsApp / telefone</span>
        <strong>${booking.clientPhone}</strong>
      </div>
      <div class="confirmed-item">
        <span>Local do atendimento</span>
        <strong><a href="${STUDIO_MAPS_URL}" target="_blank" rel="noopener noreferrer">${CONFIG.STUDIO_ADDRESS}</a></strong>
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
      <a class="btn btn-google" href="${gcalUrl}" target="_blank" rel="noopener noreferrer">Adicionar à minha agenda</a>
      <a class="btn btn-details" href="${STUDIO_MAPS_URL}" target="_blank" rel="noopener noreferrer">Ver rota no Google Maps</a>
      <a class="btn btn-secondary" href="https://wa.me/5521973844875?text=Ol%C3%A1%21%20Fiz%20um%20agendamento%20no%20Atelier%20C%C3%ADlios%20e%20gostaria%20de%20tirar%20uma%20d%C3%BAvida." target="_blank" rel="noopener noreferrer">Falar no WhatsApp</a>
    </div>
  `;
}


function setBookingReviewStage(isReview) {
  bookingReviewStage = isReview;
  document.getElementById("bookingDateStep")?.classList.toggle("hidden", isReview);
  document.getElementById("bookingContactStepTitle")?.classList.toggle("hidden", isReview);
  document.getElementById("bookingContactFields")?.classList.toggle("hidden", isReview);
  document.getElementById("bookingReviewPanel")?.classList.toggle("hidden", !isReview);
  document.getElementById("reviewBackBtn")?.classList.toggle("hidden", !isReview);
  document.getElementById("bookingModalActions")?.classList.toggle("is-review", isReview);
  document.getElementById("confirmBookingBtn").textContent = isReview ? "Confirmar agendamento" : "Revisar agendamento";
}

function renderBookingReview(booking) {
  const visitLabels = { first: "Primeira vez", maintenance: "Manutenção", unsure: "Não tenho certeza" };
  const sensitivityLabels = { no: "Não", yes: "Sim", unsure: "Não sei" };
  const rows = [
    ["Procedimento", booking.proc.name], ["Data", booking.dayLabel],
    ["Horário", booking.time], ["Duração", booking.proc.durationLabel],
    ["Valor", formatBRL(booking.proc.price)], ["Endereço", CONFIG.STUDIO_ADDRESS],
    ["Confirmação", ({ whatsapp: "WhatsApp", email: "E-mail", both: "WhatsApp e e-mail" })[booking.notificationPreference]],
    ["Primeira vez/manutenção", visitLabels[booking.intake.visit] || "Não informado"],
    ["Sensibilidade/alergia", sensitivityLabels[booking.intake.sensitivity] || "Não informado"],
    ["Remoção de extensão", booking.intake.removal === "yes" ? "Sim" : "Não"],
  ];
  if (booking.intake.notes) rows.push(["Observações", booking.intake.notes]);
  const summary = document.getElementById("bookingReviewSummary");
  summary.textContent = "";
  rows.forEach(([label, value]) => {
    const row = document.createElement("div"); row.className = "booking-review-item";
    const name = document.createElement("span"); name.textContent = label;
    const detail = document.createElement("strong"); detail.textContent = value;
    row.append(name, detail); summary.appendChild(row);
  });
}
function validateContactField(fieldName) {
  const nameInput = document.getElementById("clientName");
  const phoneInput = document.getElementById("clientPhone");
  const emailInput = document.getElementById("clientEmail");
  const preference = document.getElementById("notificationPreference")?.value || "whatsapp";
  const needsWhatsApp = preference === "whatsapp" || preference === "both";
  const needsEmail = preference === "email" || preference === "both";
  const emailValue = state.googleUser?.email || emailInput?.value.trim() || "";
  let message = "";

  if (fieldName === "clientName" && nameInput.value.trim().length < 3) {
    message = "Informe seu nome completo (mínimo de 3 caracteres).";
  } else if (fieldName === "clientPhone" && needsWhatsApp) {
    const rawDigits = (phoneInput.value || "").replace(/\D/g, "");
    const digits = rawDigits.length === 13 && rawDigits.startsWith("55")
      ? rawDigits.slice(2)
      : rawDigits;
    if (!/^(?:11|12|13|14|15|16|17|18|19|21|22|24|27|28|31|32|33|34|35|37|38|41|42|43|44|45|46|47|48|49|51|53|54|55|61|62|63|64|65|66|67|68|69|71|73|74|75|77|79|81|82|83|84|85|86|87|88|89|91|92|93|94|95|96|97|98|99)9\d{8}$/.test(digits)) {
      message = "Informe um celular brasileiro válido com DDD (ex.: (21) 99999-9999).";
    }
  } else if (fieldName === "clientEmail" && needsEmail &&
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailValue)) {
    message = "Informe um endereço de e-mail válido.";
  }

  const input = fieldName === "clientName" ? nameInput : fieldName === "clientPhone" ? phoneInput : emailInput;
  const error = document.getElementById(`${fieldName}Error`);
  if (input && error && input.dataset.touched === "true") {
    input.setAttribute("aria-invalid", String(Boolean(message)));
    error.textContent = message;
    error.classList.toggle("hidden", !message);
  }
  return !message;
}

function validateContactForm() {
  const fields = ["clientName", "clientPhone", "clientEmail"];
  const invalid = fields.filter((fieldName) => {
    const input = document.getElementById(fieldName);
    if (input) input.dataset.touched = "true";
    return !validateContactField(fieldName);
  });
  if (!invalid.length) return true;
  document.getElementById(invalid[0])?.focus();
  return false;
}

async function handleBookingSubmit(event) {
  event.preventDefault();

  const errorEl = document.getElementById("formError");
  const clientName = document.getElementById("clientName").value.trim();
  const clientPhone = document.getElementById("clientPhone").value.trim();
  const digits = clientPhone.replace(/\D/g, "");
  const notificationPreference = document.getElementById("notificationPreference").value;
  const clientEmail = state.googleUser?.email || document.getElementById("clientEmail").value.trim();
  const intake = collectBookingIntake();

  if (state.availabilityStatus !== "ready") {
    errorEl.textContent = "Aguarde a consulta de disponibilidade ou tente novamente no Passo 1.";
    errorEl.classList.remove("hidden");
    return;
  }
  if (!state.selectedTime) {
    errorEl.textContent = "Selecione um horário disponível no Passo 1.";
    errorEl.classList.remove("hidden");
    return;
  }
  if (!["whatsapp", "email", "both"].includes(notificationPreference)) {
    errorEl.textContent = "Escolha como deseja receber a confirmação.";
    errorEl.classList.remove("hidden");
    return;
  }
  if (!validateContactForm()) {
    errorEl.textContent = "Revise os campos destacados antes de continuar.";
    errorEl.classList.remove("hidden");
    return;
  }

  errorEl.classList.add("hidden");
  const day = UPCOMING_DAYS[state.selectedDateIdx];
  if (!bookingReviewStage) {
    renderBookingReview({ proc: state.selectedProc, dayLabel: day.weekday + ", " + day.dayMonth, time: state.selectedTime, notificationPreference, intake });
    setBookingReviewStage(true);
    return;
  }
  const normalizedEmail = notificationPreference === "whatsapp" ? "" : clientEmail.toLowerCase();
  const attemptKey = JSON.stringify([
    state.selectedProc.id,
    day.iso,
    state.selectedTime,
    clientName,
    digits,
    normalizedEmail,
    notificationPreference,
    JSON.stringify(intake)
  ]);
  if (!pendingBookingRequest || pendingBookingRequest.key !== attemptKey) {
    pendingBookingRequest = {
      key: attemptKey,
      requestId: crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`
    };
  }
  const booking = {
    requestId: pendingBookingRequest.requestId,
    proc: state.selectedProc,
    dateIso: day.iso,
    dayLabel: `${day.weekday}, ${day.dayMonth}`,
    time: state.selectedTime,
    clientName,
    clientPhone,
    clientEmail: notificationPreference === "whatsapp" ? "" : clientEmail,
    notificationPreference,
    intake
  };

  const submitBtn = document.getElementById("confirmBookingBtn");
  if (submitBtn) submitBtn.disabled = true;
  let apiResult;
  try {
    apiResult = await syncToGoogleCalendarAPI(booking);
  } finally {
    if (submitBtn) submitBtn.disabled = state.availabilityStatus !== "ready";
  }

  if (CONFIG.FREEBUSY_API_URL && !apiResult?.ok) {
    if (apiResult?.status === 409) {
      pendingBookingRequest = null;
      state.selectedTime = null;
      setBookingReviewStage(false);
      errorEl.textContent = "Esse horário acabou de ser ocupado. Escolha outro horário disponível; seus dados foram preservados.";
      errorEl.classList.remove("hidden");
      await renderSlots();
      return;
    }
    errorEl.textContent = "Não foi possível concluir a reserva por um problema de conexão. Seus dados foram preservados; tente novamente em instantes.";
    errorEl.classList.remove("hidden");
    return;
  }

  pendingBookingRequest = null;
  state.bookings.push(booking);

  try {
    const persistedBooking = { ...booking, intake: undefined };
    localStorage.setItem("atelier_cilios_last_booking", JSON.stringify(persistedBooking));
  } catch {
    // O navegador pode bloquear o armazenamento local.
  }

  const gcalUrl = buildGoogleCalendarLink(booking);
  closeBookingModal();
  renderLastBooking(booking, gcalUrl, apiResult);
  const requestedNotifications = apiResult?.notifications || [];
  const notificationsSent = requestedNotifications.length > 0 &&
    requestedNotifications.every((item) => item.status === "sent");
  if (notificationsSent) {
    showToast("Agendamento confirmado! Sua confirmação foi enviada.");
  } else {
    showToast("Agendamento confirmado. Confira o status da notificação na tela.");
  }
  document.getElementById("meusAgendamentos").scrollIntoView({ behavior: "smooth" });

}

document.addEventListener("DOMContentLoaded", () => {
  renderCatalog();
  updateGoogleUI();

  const consultWidget = document.getElementById("consultFloatingWidget");
  const consultToggle = document.getElementById("consultFloatingBtn");
  const consultPanel = document.getElementById("consultPanel");
  const consultClose = document.getElementById("consultCloseBtn");

  const setConsultOpen = (open) => {
    consultPanel.classList.toggle("hidden", !open);
    consultToggle.setAttribute("aria-expanded", String(open));
  };

  consultToggle.addEventListener("click", () => {
    if (consultToggle.dataset.wasDragged === "true") {
      consultToggle.dataset.wasDragged = "false";
      return;
    }
    setConsultOpen(consultPanel.classList.contains("hidden"));
  });

  consultClose.addEventListener("click", () => setConsultOpen(false));

  consultPanel.addEventListener("click", (event) => {
    const option = event.target.closest("[data-recommend]");
    if (option) chooseRecommendation(option.dataset.recommend);
  });

  // Arrastar o botão para baixo funciona como gesto de dispensar.
  let consultDragStartY = 0;
  let consultDragDeltaY = 0;
  let consultDragging = false;
  consultToggle.addEventListener("pointerdown", (event) => {
    consultDragStartY = event.clientY;
    consultDragDeltaY = 0;
    consultDragging = true;
    consultToggle.dataset.wasDragged = "false";
    consultToggle.setPointerCapture?.(event.pointerId);
  });
  consultToggle.addEventListener("pointermove", (event) => {
    if (!consultDragging) return;
    consultDragDeltaY = event.clientY - consultDragStartY;
    if (consultDragDeltaY > 0) {
      consultToggle.style.transform = `translateY(${Math.min(consultDragDeltaY, 95)}px) scale(${Math.max(.72, 1 - consultDragDeltaY / 260)})`;
      consultToggle.style.opacity = String(Math.max(.25, 1 - consultDragDeltaY / 115));
    }
  });
  const finishConsultDrag = () => {
    if (!consultDragging) return;
    consultDragging = false;
    if (consultDragDeltaY > 72) {
      consultWidget.classList.add("is-dismissed");
    } else {
      consultToggle.style.transform = "";
      consultToggle.style.opacity = "";
      if (consultDragDeltaY > 8) consultToggle.dataset.wasDragged = "true";
    }
  };
  consultToggle.addEventListener("pointerup", finishConsultDrag);
  consultToggle.addEventListener("pointercancel", finishConsultDrag);

  document.querySelectorAll(".filter-btn").forEach((button) => {
    button.addEventListener("click", () => {
      state.filter = button.dataset.filter;
      recommendedProcedureId = null;
      updateFilterButtons(state.filter);
      renderCatalog();
    });
  });

  // Permite navegar pelos filtros como abas usando as setas do teclado.
  const filterTabs = document.querySelector(".filter-tabs");
  if (filterTabs) {
    filterTabs.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
      const buttons = Array.from(filterTabs.querySelectorAll(".filter-btn"));
      const currentIndex = buttons.indexOf(document.activeElement);
      if (currentIndex < 0 || buttons.length < 2) return;

      event.preventDefault();
      const direction = event.key === "ArrowRight" ? 1 : -1;
      const nextIndex = (currentIndex + direction + buttons.length) % buttons.length;
      buttons[nextIndex].focus();
      buttons[nextIndex].click();
    });
  }

  document.getElementById("procedureGrid").addEventListener("click", (event) => {
    const modeButton = event.target.closest(".card-mode-btn");
    if (modeButton) {
      cardModeByBaseId.set(modeButton.dataset.baseId, modeButton.dataset.mode);
      renderCatalog();
      return;
    }

    const detailsButton = event.target.closest(".details-trigger");
    if (detailsButton) {
      openDetailsModal(detailsButton.dataset.procId);
      return;
    }

    const bookButton = event.target.closest(".book-trigger");
    if (bookButton) openBookingModal(bookButton.dataset.procId);
  });

  document.getElementById("detailsBookBtn").addEventListener("click", (event) => {
    openBookingModal(event.currentTarget.dataset.procId);
  });

  document.getElementById("closeDetailsModalBtn").addEventListener("click", closeDetailsModal);
  document.getElementById("procedureDetailsModal").addEventListener("click", (event) => {
    if (event.target.id === "procedureDetailsModal") closeDetailsModal();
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

  document.getElementById("dateStrip").addEventListener("click", (event) => {
    const chip = event.target.closest(".date-chip");
    if (!chip) return;
    state.selectedDateIdx = Number(chip.dataset.dateIdx);
    state.selectedTime = null;
    setNextAvailableStatus("");
    renderDates();
    renderSlots();
  });

  document.getElementById("calendarPrevBtn")?.addEventListener("click", () => scrollCalendar(-1));
  document.getElementById("calendarNextBtn")?.addEventListener("click", () => scrollCalendar(1));
  document.getElementById("dateStrip")?.addEventListener("scroll", updateCalendarNav, { passive: true });
  document.getElementById("nextAvailableBtn")?.addEventListener("click", findNextAvailableSlot);

  document.getElementById("slotGrid").addEventListener("click", (event) => {
    if (event.target.closest('[data-action="retry-availability"]')) {
      renderSlots();
      return;
    }

    const slot = event.target.closest(".slot-btn");
    if (!slot || slot.disabled || state.availabilityStatus !== "ready") return;

    state.selectedTime = slot.dataset.time;
    document.querySelectorAll("#slotGrid .timeline-row").forEach((row) => {
      row.classList.toggle("is-active", row.querySelector(".slot-btn") === slot);
    });
    document.querySelectorAll("#slotGrid .slot-btn").forEach((button) => {
      const isSelected = button === slot;
      button.classList.toggle("active", isSelected);
      button.setAttribute("aria-pressed", String(isSelected));
      button.setAttribute("aria-label", button.dataset.time + ", " + (isSelected ? "Selecionado" : button.dataset.statusLabel || "Disponível"));
      const badge = button.querySelector(".timeline-slot-badge");
      if (badge && !button.disabled) badge.textContent = isSelected ? "Selecionado" : "Selecionar";
    });
  });

  ["clientName", "clientPhone", "clientEmail"].forEach((fieldName) => {
    const input = document.getElementById(fieldName);
    if (!input) return;
    input.addEventListener("blur", () => {
      if (fieldName === "clientPhone") input.value = maskPhone(input.value);
      input.dataset.touched = "true";
      validateContactField(fieldName);
    });
    input.addEventListener("input", () => {
      if (fieldName === "clientPhone") input.value = maskPhone(input.value);
      validateContactField(fieldName);
    });
  });

  document.querySelectorAll('input[name="intakeRemoval"]').forEach((radio) => {
    radio.addEventListener("change", async () => {
      const hadTemporalChoice = state.selectedTime !== null;
      state.selectedTime = null;
      state.availabilityStatus = "idle";
      setBookingReviewStage(false);
      if (hadTemporalChoice) {
        const notice = document.getElementById("bookingSelectionNotice");
        if (notice) {
          notice.textContent = "A resposta sobre remoção mudou. Consulte novamente a disponibilidade e escolha o horário.";
          notice.classList.remove("hidden");
        }
      }
      await renderSlots();
    });
  });

  document.getElementById("notificationSwitch")?.addEventListener("click", (event) => {
    const option = event.target.closest(".notification-option");
    if (!option) return;
    const input = document.getElementById("notificationPreference");
    if (input) input.value = option.dataset.value;
    document.querySelectorAll("#notificationSwitch .notification-option").forEach((btn) => {
      const isSelected = btn === option;
      btn.classList.toggle("active", isSelected);
      btn.setAttribute("aria-pressed", String(isSelected));
    });
    updateNotificationFields();
  });
  window.addEventListener("google-user-updated", updateNotificationFields);
  updateNotificationFields();

  document.getElementById("closeModalBtn").addEventListener("click", closeBookingModal);
  document.getElementById("cancelModalBtn").addEventListener("click", closeBookingModal);
  document.getElementById("bookingModal").addEventListener("click", (event) => {
    if (event.target.id === "bookingModal") closeBookingModal();
  });

  document.getElementById("bookingForm").addEventListener("submit", handleBookingSubmit);
  document.getElementById("reviewBackBtn")?.addEventListener("click", () => setBookingReviewStage(false));

  document.addEventListener("keydown", (event) => {
    if (!activeModalId) return;
    if (event.key === "Escape") {
      event.preventDefault();
      closeActiveModal();
      return;
    }
    if (event.key !== "Tab") return;
    const modal = document.getElementById(activeModalId);
    const focusable = Array.from(modal?.querySelectorAll(MODAL_FOCUSABLE_SELECTOR) || []).filter((element) => element.getClientRects().length > 0);
    if (!focusable.length) {
      event.preventDefault();
      modal?.querySelector(".modal-card")?.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && (document.activeElement === first || !modal.contains(document.activeElement))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (document.activeElement === last || !modal.contains(document.activeElement))) {
      event.preventDefault();
      first.focus();
    }
  });

  const currentYear = document.getElementById("currentYear");
  if (currentYear) currentYear.textContent = String(new Date().getFullYear());
});

function applyTimelineLayout() {
  const slotGrid = document.getElementById("slotGrid");
  if (!slotGrid) return;

  if (!slotGrid.dataset.timelineBound) {
    slotGrid.dataset.timelineBound = "true";
    slotGrid.addEventListener("click", (event) => {
      const clickedButton = event.target.closest(".slot-btn");
      if (!clickedButton || clickedButton.disabled) return;

      slotGrid.querySelectorAll(".timeline-row").forEach((row) => {
        const button = row.querySelector(".slot-btn");
        row.classList.toggle("is-active", button === clickedButton);
      });
    });
  }

  const directButtons = Array.from(slotGrid.children).filter((element) =>
    element.classList?.contains("slot-btn")
  );
  if (!directButtons.length) return;

  directButtons.forEach((button) => {
    const time = button.dataset.time || button.textContent.trim().slice(0, 5);
    const isDisabled = Boolean(button.disabled);
    const isActive = button.classList.contains("active");

    button.innerHTML = `
      <span class="timeline-slot-status">${button.dataset.statusLabel || (isDisabled ? "Indisponível" : "Disponível")}</span>
      <span class="timeline-slot-badge">${button.dataset.badgeLabel || (isDisabled ? "Indisponível" : isActive ? "Selecionado" : "Selecionar")}</span>
    `;

    const row = document.createElement("div");
    row.className = "timeline-row";
    if (isDisabled) row.classList.add("is-disabled");
    if (isActive) row.classList.add("is-active");

    const timeElement = document.createElement("span");
    timeElement.className = "timeline-time";
    timeElement.textContent = time;

    const trackElement = document.createElement("div");
    trackElement.className = "timeline-track";
    trackElement.setAttribute("aria-hidden", "true");
    trackElement.innerHTML = '<span class="timeline-dot"></span>';

    slotGrid.insertBefore(row, button);
    row.appendChild(timeElement);
    row.appendChild(trackElement);
    row.appendChild(button);
  });
}
