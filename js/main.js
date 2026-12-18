import { CONFIG, PROCEDURES, BASE_SLOTS, UPCOMING_DAYS, formatBRL, getSlotUnavailableReason, applyRemoteCatalog } from "./data.js";
import { state } from "./state.js";
import { showToast, maskPhone } from "./ui.js";
import { fetchProBusyIntervals, hasBusyOverlap, buildGoogleCalendarLink, syncToGoogleCalendarAPI, createPixOrder, fetchPixOrderStatus, fetchCardPublicKey, createCardOrder, fetchCardOrderStatus, createGooglePayOrder, fetchGooglePayOrderStatus, fetchCatalog } from "./api.js";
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

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[ch]));
}

function discountPercent(proc) {
  if (!proc.originalPrice || proc.originalPrice <= proc.price) return null;
  return Math.round((1 - proc.price / proc.originalPrice) * 100);
}

function priceHtml(proc) {
  const pct = discountPercent(proc);
  if (!pct) return `<strong class="product-price">${formatBRL(proc.price)}</strong>`;
  return `<span class="price-promo"><s class="price-original" aria-label="Preço original ${formatBRL(proc.originalPrice)}">${formatBRL(proc.originalPrice)}</s> <strong class="product-price">${formatBRL(proc.price)}</strong> <span class="discount-badge">-${pct}%</span></span>`;
}

function renderCatalog() {
  const grid = document.getElementById("procedureGrid");
  if (!grid) return;

  const baseList = PROCEDURES.filter((proc) => proc.category !== "manutencao");
  const filtered = state.filter === "all"
    ? baseList
    : baseList.filter((proc) => proc.category === state.filter);
  // Disponíveis primeiro; indisponíveis (cinza) vão para baixo.
  const list = [...filtered].sort((a, b) => Number(b.available !== false) - Number(a.available !== false));

  grid.innerHTML = list.map((proc) => {
    const maintProc = findMaintenanceFor(proc);
    const mode = cardModeByBaseId.get(proc.id) === "manutencao" && maintProc
      ? "manutencao"
      : "procedimento";
    const activeProc = mode === "manutencao" ? maintProc : proc;
    const presentation = getPresentation(activeProc);
    const isAvailable = proc.available !== false && activeProc.available !== false;
    const isRecommended = isAvailable && (recommendedProcedureId === proc.id || recommendedProcedureId === activeProc.id);
    const volumeDots = Array.from({ length: 5 }, (_, index) =>
      `<span class="volume-dot ${index < presentation.volumeLevel ? "active" : ""}"></span>`
    ).join("");

    return `
      <article class="product-card ${isRecommended ? "is-recommended" : ""} ${isAvailable ? "" : "is-unavailable"}" data-proc-card="${escapeHtml(proc.id)}" ${isAvailable ? "" : 'aria-disabled="true"'}>
        <div class="product-media">
          <picture>
            <source type="image/webp" srcset="${escapeHtml(activeProc.image).replace(/\.jpg$/i, "")}-400.webp 400w, ${activeProc.image.replace(/\.jpg$/i, "")}-800.webp 800w, ${activeProc.image.replace(/\.jpg$/i, "")}-1152.webp 1152w" sizes="(max-width: 640px) 100vw, 280px" />
            <img src="${escapeHtml(activeProc.image)}" width="1152" height="864" alt="${escapeHtml(activeProc.name)}" loading="lazy" />
          </picture>
          <span class="product-tag">${isAvailable ? escapeHtml(activeProc.badge) : "Indisponível no momento"}</span>
          <div class="volume-meter" aria-label="Volume ${presentation.volumeLabel}">
            <span class="volume-label">${presentation.volumeLabel}</span>
            <span class="volume-dots" aria-hidden="true">${volumeDots}</span>
          </div>
        </div>
        <div class="product-body">
          ${isRecommended ? '<span class="recommendation-label">✦ Ideal para você</span>' : ""}
          <div class="product-header-row">
            <h3 class="product-title">${escapeHtml(proc.name)}</h3>
            ${maintProc ? `
              <div class="card-mode-switch" role="group" aria-label="Tipo de atendimento para ${escapeHtml(proc.name)}">
                <button class="card-mode-btn ${mode === "procedimento" ? "active" : ""}" type="button" data-base-id="${escapeHtml(proc.id)}" data-mode="procedimento" aria-pressed="${mode === "procedimento"}" ${isAvailable ? "" : "disabled aria-disabled=\"true\""}>Procedimento</button>
                <button class="card-mode-btn ${mode === "manutencao" ? "active" : ""}" type="button" data-base-id="${escapeHtml(proc.id)}" data-mode="manutencao" aria-pressed="${mode === "manutencao"}" ${isAvailable ? "" : "disabled aria-disabled=\"true\""}>Manutenção</button>
              </div>
            ` : ""}
          </div>
          <p class="product-desc">${escapeHtml(activeProc.description)}</p>
          <span class="product-retention">Durabilidade: ${presentation.retention}</span>
          <div class="product-meta">
            <div class="product-meta-item">
              <span class="product-meta-label">Valor</span>
              ${isAvailable ? priceHtml(activeProc) : `<strong class="product-price">${formatBRL(activeProc.price)}</strong>`}
            </div>
            <div class="product-meta-item">
              <span class="product-meta-label">Duração</span>
              <strong class="product-duration">◷ ${escapeHtml(activeProc.durationLabel)}</strong>
            </div>
          </div>
          <div class="product-actions">
            <button class="btn btn-details details-trigger" type="button" data-proc-id="${escapeHtml(activeProc.id)}" ${isAvailable ? "" : 'disabled aria-disabled="true"'}>Detalhes</button>
            <button class="btn btn-primary book-trigger" type="button" data-proc-id="${escapeHtml(activeProc.id)}" ${isAvailable ? "" : 'disabled aria-disabled="true"'}>${isAvailable ? "Agendar" : "Indisponível no momento"}</button>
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
  const sensitivity = document.querySelector('input[name="intakeSensitivity"]:checked')?.value || "";
  const removal = document.querySelector('input[name="intakeRemoval"]:checked')?.value || "no";
  const notes = document.getElementById("intakeNotes")?.value?.trim().slice(0, 300) || "";
  return { sensitivity, removal, notes };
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
  if (!proc || proc.available === false) return;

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
  const anotherModalIsOpen = ["procedureDetailsModal", "bookingModal", "pixSheetModal", "cardSheetModal"].some((id) => !document.getElementById(id)?.classList.contains("hidden"));
  if (!anotherModalIsOpen) document.getElementById("consultFloatingWidget")?.classList.remove("is-modal-open");
  const target = modalReturnFocus;
  modalReturnFocus = null;
  if (target?.isConnected && !target.closest(".hidden")) requestAnimationFrame(() => target.focus());
}

function openDetailsModal(procId) {
  const proc = PROCEDURES.find((item) => item.id === procId);
  if (!proc || proc.available === false) return;
  const presentation = getPresentation(proc);
  document.getElementById("detailsBadge").textContent = proc.badge;
  document.getElementById("detailsTitle").textContent = proc.name;
  document.getElementById("detailsDescription").textContent = proc.description;
  document.getElementById("detailsIndication").textContent = presentation.indication;
  document.getElementById("detailsRetention").textContent = presentation.retention;
  document.getElementById("detailsMaintenance").textContent = presentation.maintenance;
  document.getElementById("detailsPrice").textContent = discountPercent(proc)
    ? `${formatBRL(proc.originalPrice)} → ${formatBRL(proc.price)} (-${discountPercent(proc)}%)`
    : formatBRL(proc.price);
  document.getElementById("detailsDuration").textContent = proc.durationLabel;
  document.getElementById("detailsBookBtn").dataset.procId = proc.id;
  showModal("procedureDetailsModal");
}

function closeDetailsModal() { closeActiveModal("procedureDetailsModal"); }

function openBookingModal(procId) {
  const proc = PROCEDURES.find((item) => item.id === procId);
  if (!proc || proc.available === false) return;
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

// Pix transparente (#57), regra definitiva: dados primeiro, mensagem de
// desconto, e clicar em pagar antecipado CONFIRMA o agendamento, bloqueia
// a agenda, avisa a profissional e abre o bottom sheet com QR/copia-e-
// cola. Não pagar nunca cancela nem libera o horário: continua pelo valor
// cheio, como não pago, para conversa no WhatsApp. Cancelamento é só
// manual da profissional na agenda. Sem redirecionamento.
let pixTimers = [];
let pixSheetState = null; // { booking, apiResult, order, finished }

// Pix (#57 PagBank / #90 Mercado Pago): um único botão/fluxo Pix na
// página. Com os dois ligados, o Mercado Pago tem prioridade; a
// anti-dupla-cobrança do backend cobre os dois provedores.
function pixProvider() {
  if (CONFIG.MERCADOPAGO_PIX_ENABLED) return "mercadopago";
  if (CONFIG.PIX_TRANSPARENT_ENABLED) return "pagbank";
  return null;
}
function isPixEnabled() {
  return pixProvider() !== null;
}
let bookingSubmissionInFlight = false;
let confirmedBookingAttemptKey = null;

function stopPixTimers() {
  pixTimers.forEach((timer) => clearInterval(timer));
  pixTimers = [];
}

// Feedback visual de pagamento confirmado (Pix/cartão): substitui o
// conteúdo do sheet por um estado final inequívoco — círculo verde com
// check subindo (animação desativada com prefers-reduced-motion no
// CSS), título, valor e procedimento. Sem isso, o PAID detectado pelo
// polling mudava só um texto pequeno de status e o QR continuava na
// tela, sem a cliente perceber que pagou.
function showPaymentSuccess(section, { title, amountFormatted, procName }) {
  section.querySelector(".payment-success")?.remove();
  const success = document.createElement("div");
  success.className = "payment-success";
  success.setAttribute("role", "status");
  success.innerHTML = `
    <span class="payment-success-icon" aria-hidden="true">
      <svg viewBox="0 0 52 52" focusable="false">
        <circle class="payment-success-circle" cx="26" cy="26" r="24" fill="none"/>
        <path class="payment-success-check" fill="none" d="M14 27l8 8 16-17"/>
      </svg>
    </span>
    <strong class="payment-success-title"></strong>
    <p class="payment-success-detail"></p>
    <p class="payment-success-note">Seu horário está reservado e pago com desconto. A profissional confirmará pelo WhatsApp. 💅</p>`;
  // textContent: valor/procedimento nunca viram HTML.
  success.querySelector(".payment-success-title").textContent = title;
  success.querySelector(".payment-success-detail").textContent =
    [amountFormatted, procName].filter(Boolean).join(" · ");
  section.prepend(success);
  return success;
}


// Validação local é só UX (evita chamada desnecessária); o backend
// continua sendo a autoridade para e-mail e CPF.
function isValidPixEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || "").trim());
}

function isValidPixCpf(value) {
  const digits = String(value || "").replace(/\D/g, "");
  if (!/^\d{11}$/.test(digits) || /^(\d)\1{10}$/.test(digits)) return false;
  for (const length of [9, 10]) {
    let sum = 0;
    for (let i = 0; i < length; i += 1) sum += Number(digits[i]) * (length + 1 - i);
    if ((sum * 10) % 11 % 10 !== Number(digits[length])) return false;
  }
  return true;
}

function maskPixCpf(value) {
  const digits = String(value || "").replace(/\D/g, "").slice(0, 11);
  if (digits.length <= 3) return digits;
  if (digits.length <= 6) return `${digits.slice(0, 3)}.${digits.slice(3)}`;
  if (digits.length <= 9) return `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6)}`;
  return `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6, 9)}-${digits.slice(9)}`;
}

// Restauração após reload: guarda só o estado mínimo do pagamento na
// sessionStorage (escopo da aba). O copia-e-cola/QR só permite PAGAR
// esta cobrança e expira em minutos; nenhum CPF, e-mail, nome ou
// telefone é persistido aqui. A sessão NÃO some ao expirar: fica por
// uma graça de 24h após o expiresAt para, ao restaurar/reabrir,
// consultar o status no backend antes de mostrar qualquer QR — um
// pagamento feito no limite pode confirmar depois do vencimento, e
// mostrar "não pago" (ou o QR vencido) sem consultar seria errado.
// Limpa ao confirmar PAID/recusa ou ao passar a graça.
const PIX_SESSION_KEY = "atelier_pix57_pending";
const PIX_SESSION_GRACE_MS = 24 * 60 * 60_000;

function savePixSession(order, booking) {
  try {
    sessionStorage.setItem(PIX_SESSION_KEY, JSON.stringify({
      orderId: order.orderId,
      status: order.status,
      qrCodeText: order.qrCodeText || "",
      qrCodeImageUrl: order.qrCodeImageUrl || "",
      amountFormatted: order.amountFormatted || "",
      expiresAt: order.expiresAt || "",
      provider: order.provider || pixProvider() || "pagbank",
      procName: booking.proc.name,
      procPrice: booking.proc.price,
    }));
  } catch {
    // sessionStorage pode estar bloqueada; o fluxo na página segue normal.
  }
}

function clearPixSession() {
  try { sessionStorage.removeItem(PIX_SESSION_KEY); } catch { /* idem */ }
}

function loadPixSession() {
  try {
    const raw = sessionStorage.getItem(PIX_SESSION_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw);
    const expiresAtMs = Date.parse(saved?.expiresAt || "");
    // Dentro da graça, até sessão já marcada EXPIRED volta: quem
    // decide o estado final é a consulta ao backend, não o relógio
    // local. PAID salvo também volta para exibir o sucesso sem QR.
    if (!saved?.orderId || !Number.isFinite(expiresAtMs)
      || expiresAtMs + PIX_SESSION_GRACE_MS <= Date.now()
      || ["DECLINED", "CANCELED"].includes(saved.status)) {
      clearPixSession();
      return null;
    }
    return saved;
  } catch {
    clearPixSession();
    return null;
  }
}

function restorePixPaymentSection() {
  if (!isPixEnabled()) return;
  const saved = loadPixSession();
  if (!saved) return;
  const sectionEl = document.getElementById("meusAgendamentos");
  const card = document.getElementById("lastBookingCard");
  if (!sectionEl || !card || card.querySelector(".pix-payment")) return;
  sectionEl.classList.remove("hidden");
  card.innerHTML = `
    <div class="confirmed-top">
      <div><strong class="pix-restored-proc"></strong></div>
      <span class="confirmed-badge">✓ Agendamento confirmado</span>
    </div>
    <p class="booking-notification-status">Seu horário está reservado. Você ainda pode concluir o Pix com desconto dentro do prazo abaixo; se ele expirar, pague normalmente no salão.</p>
  `;
  // textContent, nunca innerHTML, para dado vindo do sessionStorage.
  card.querySelector(".pix-restored-proc").textContent = saved.procName || "Seu agendamento";
  const booking = { proc: { name: saved.procName, price: Number(saved.procPrice) || 0 } };
  addPixReopenNote(card, booking, {}, saved);
  if (saved.status === "PAID") {
    // PAID é estado final: restaura direto o sucesso, sem QR e sem
    // depender de nova consulta (que poderia falhar e deixar a UI
    // dizendo "verificando" para um pagamento já confirmado).
    clearPixSession();
    card.querySelector(".booking-notification-status").textContent =
      "Seu horário está reservado e o pagamento Pix com desconto já foi confirmado.";
    const noteText = card.querySelector(".pix-reopen-text");
    if (noteText) {
      noteText.textContent = "Pagamento Pix confirmado com desconto ✓ Seu horário está reservado.";
    }
    card.querySelector("#pixReopenBtn")?.classList.add("hidden");
    showPaymentSuccess(card, {
      title: "Pix recebido com sucesso",
      amountFormatted: saved.amountFormatted || "",
      procName: saved.procName,
    });
    return;
  }
  const expiresAtMs = Date.parse(saved.expiresAt || "");
  if (Number.isFinite(expiresAtMs) && expiresAtMs > Date.now()) {
    // Dentro do prazo: o sheet consulta o status antes de mostrar o QR.
    openPixSheet(booking, {}, saved);
    return;
  }
  // Já vencido, dentro da graça de 24h: não reabre o sheet sozinho a
  // cada reload nem mostra QR vencido. Consulta o backend e atualiza
  // a nota: PAID vira sucesso sem QR; EXPIRED/WAITING vencido vira
  // não pago, com botão para verificar de novo (a sessão fica).
  card.querySelector(".booking-notification-status").textContent =
    "Seu horário está reservado. O prazo do Pix com desconto acabou; estamos verificando se o pagamento foi confirmado.";
  const noteText = card.querySelector(".pix-reopen-text");
  const reopenBtn = card.querySelector("#pixReopenBtn");
  if (noteText) noteText.textContent = "Verificando o status do Pix…";
  if (reopenBtn) reopenBtn.textContent = "Verificar se o Pix foi pago";
  fetchPixOrderStatus(saved.orderId, saved.provider)
    .then((updated) => {
      const statusText = card.querySelector(".booking-notification-status");
      if (updated.status === "PAID") {
        clearPixSession();
        if (statusText) {
          statusText.textContent =
            "Seu horário está reservado e o pagamento Pix com desconto já foi confirmado.";
        }
        if (noteText) {
          noteText.textContent = "Pagamento Pix confirmado com desconto ✓ Seu horário está reservado.";
        }
        reopenBtn?.classList.add("hidden");
        showPaymentSuccess(card, {
          title: "Pix recebido com sucesso",
          amountFormatted: updated.amountFormatted || saved.amountFormatted || "",
          procName: saved.procName,
        });
        return;
      }
      if (["DECLINED", "CANCELED"].includes(updated.status)) {
        // Estado final sem pagamento: sessão sai, botão de verificar some.
        clearPixSession();
        reopenBtn?.classList.add("hidden");
      } else {
        // EXPIRED (ou WAITING já vencido): guarda a sessão atualizada
        // como EXPIRED para reabrir/reload refletirem o mesmo estado,
        // mantendo o botão de verificar dentro da graça.
        savePixSession({
          ...saved,
          ...updated,
          status: "EXPIRED",
          qrCodeText: updated.qrCodeText || saved.qrCodeText || "",
          qrCodeImageUrl: updated.qrCodeImageUrl || saved.qrCodeImageUrl || "",
          amountFormatted: updated.amountFormatted || saved.amountFormatted || "",
          expiresAt: updated.expiresAt || saved.expiresAt || "",
        }, booking);
        if (reopenBtn) reopenBtn.textContent = "Verificar se o Pix foi pago";
      }
      if (statusText) {
        statusText.textContent =
          "Seu horário está reservado. O Pix com desconto expirou sem confirmação; pague normalmente no salão ou verifique de novo abaixo.";
      }
      if (noteText) {
        noteText.textContent = "Pix não pago — seu agendamento continua reservado pelo valor cheio e a profissional confirmará pelo WhatsApp.";
      }
    })
    .catch(() => {
      // Sem consulta não dá para afirmar pago nem não pago: mantém a
      // sessão e o botão de verificar; nada é cancelado.
      if (noteText) {
        noteText.textContent = "Não foi possível verificar o Pix agora. Seu agendamento continua reservado; toque em verificar para tentar de novo.";
      }
    });
}

function setupPixPaymentSection(card, booking, apiResult, restoredOrder = null, options = {}) {
  stopPixTimers();
  const deadlineMs = Date.now() + CONFIG.PIX_PAYMENT_WINDOW_MINUTES * 60_000;
  const discounted = booking.proc.price * (100 - CONFIG.PIX_DISCOUNT_PERCENT) / 100;

  const section = document.createElement("div");
  section.className = "pix-payment";
  section.innerHTML = `
    <p class="pix-reserved-banner">✓ Horário reservado para você</p>
    <p class="pix-payment-note">Pague <strong class="pix-amount"></strong> (em vez de
      <s class="pix-original"></s>) dentro de
      <strong class="pix-countdown" aria-live="polite"></strong> para garantir os
      ${CONFIG.PIX_DISCOUNT_PERCENT}% de desconto. Se não pagar, seu agendamento
      continua pelo valor cheio e a profissional confirma pelo WhatsApp — nada é cancelado automaticamente.</p>
    <div class="pix-fields">
      <label>E-mail para o Pix
        <input class="pix-email" type="email" autocomplete="email" inputmode="email" placeholder="voce@email.com">
      </label>
      <label>CPF para gerar a cobrança
        <input class="pix-tax-id" type="text" autocomplete="off" inputmode="numeric" maxlength="14" placeholder="000.000.000-00" aria-label="CPF para gerar a cobrança">
      </label>
    </div>
    <button class="btn btn-primary pix-generate" type="button">Gerar Pix com desconto</button>
    <div class="pix-qr hidden">
      <img class="pix-qr-image" alt="QR Code Pix para pagamento" width="220" height="220">
      <label class="pix-copy-label">Pix copia e cola
        <textarea class="pix-copy-text" readonly rows="3"></textarea>
      </label>
      <button class="btn btn-primary pix-copy" type="button">Copiar código Pix</button>
    </div>
    <p class="pix-status" role="status" aria-live="polite"></p>
  `;
  section.querySelector(".pix-amount").textContent = formatBRL(discounted);
  section.querySelector(".pix-original").textContent = formatBRL(booking.proc.price);
  card.appendChild(section);

  const countdownEl = section.querySelector(".pix-countdown");
  const statusEl = section.querySelector(".pix-status");
  const generateBtn = section.querySelector(".pix-generate");
  const qrBox = section.querySelector(".pix-qr");
  let order = null;
  let finished = false;

  const finish = (message, paid = false, { keepSession = false } = {}) => {
    finished = true;
    // Expirado mantém a sessão pela graça de 24h (reabrir/reload
    // reconsulta o backend: pagamento no limite pode confirmar
    // depois). Pago/recusado limpa: estado final já conhecido.
    if (keepSession && order?.orderId) {
      savePixSession({ ...order, status: "EXPIRED" }, booking);
    } else if (!keepSession) {
      clearPixSession();
    }
    stopPixTimers();
    generateBtn.disabled = true;
    statusEl.textContent = message;
    if (!paid) {
      // Não pago também some com o QR: código vencido/recusado na
      // tela só confunde; fica a mensagem e a nota de verificar.
      section.querySelector(".pix-qr")?.classList.add("hidden");
      section.querySelector(".pix-fields")?.classList.add("hidden");
      generateBtn.classList.add("hidden");
    }
    if (paid) {
      // Estado final estável: some QR/campos/contagem, entra o sucesso.
      section.querySelector(".pix-qr")?.classList.add("hidden");
      section.querySelector(".pix-fields")?.classList.add("hidden");
      section.querySelector(".pix-payment-note")?.classList.add("hidden");
      section.querySelector(".pix-reserved-banner")?.classList.add("hidden");
      generateBtn.classList.add("hidden");
      statusEl.classList.add("hidden");
      showPaymentSuccess(section, {
        title: "Pix recebido com sucesso",
        amountFormatted: order?.amountFormatted || formatBRL(discounted),
        procName: booking.proc.name,
      });
    }
    if (pixSheetState) { pixSheetState.finished = true; pixSheetState.paid = paid; }
    updatePixReopenNote(paid);
  };

  const tickCountdown = () => {
    const orderExpiryMs = Date.parse(order?.expiresAt || "");
    const remainingMs = (Number.isFinite(orderExpiryMs) ? orderExpiryMs : deadlineMs) - Date.now();
    if (remainingMs <= 0) {
      countdownEl.textContent = "0:00";
      if (!finished && order?.status !== "PAID") {
        if (order?.orderId) {
          // Última consulta antes de declarar não pago: pagamento
          // feito no limite pode ter confirmado agora. O pollStatus
          // decide PAID (sucesso) ou EXPIRED (não pago, sessão fica).
          void pollStatus();
        } else {
          finish("O prazo do Pix com desconto acabou e ele ficou como não pago. Seu agendamento continua reservado pelo valor cheio; a profissional confirmará pelo WhatsApp.");
        }
      }
      return;
    }
    const totalSeconds = Math.ceil(remainingMs / 1000);
    countdownEl.textContent = `${Math.floor(totalSeconds / 60)}:${String(totalSeconds % 60).padStart(2, "0")}`;
  };
  tickCountdown();
  pixTimers.push(setInterval(tickCountdown, 1000));

  let pollInFlight = null;
  const pollStatus = () => {
    if (!order?.orderId || finished) return Promise.resolve(null);
    if (pollInFlight) return pollInFlight;
    pollInFlight = (async () => {
      try {
        const updated = await fetchPixOrderStatus(order.orderId, order.provider || pixProvider());
        // Preserva QR/valor salvos se a consulta não os trouxer.
        order = {
          ...order,
          ...updated,
          qrCodeText: updated.qrCodeText || order.qrCodeText || "",
          qrCodeImageUrl: updated.qrCodeImageUrl || order.qrCodeImageUrl || "",
          amountFormatted: updated.amountFormatted || order.amountFormatted || "",
          expiresAt: updated.expiresAt || order.expiresAt || "",
        };
        if (pixSheetState) pixSheetState.order = order;
        const expiresAtMs = Date.parse(order.expiresAt || "");
        const locallyExpired = Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now();
        if (updated.status === "PAID") {
          // Sucesso sem QR, mesmo restaurando já vencido.
          finish("Pagamento Pix confirmado com desconto ✓ Seu horário está reservado; a profissional confirmará pelo WhatsApp.", true);
        } else if (["DECLINED", "CANCELED"].includes(updated.status)) {
          finish("O pagamento Pix não foi concluído e ficou como não pago. Seu agendamento continua reservado pelo valor cheio; a profissional confirmará pelo WhatsApp.");
        } else if (updated.status === "EXPIRED" || locallyExpired) {
          finish("O Pix expirou sem pagamento e ficou como não pago. Seu agendamento continua reservado pelo valor cheio; a profissional confirmará pelo WhatsApp.", false, { keepSession: true });
        } else {
          // Sessão salva acompanha o status/expiração frescos, para um
          // reload restaurar o estado atual e não o da geração.
          savePixSession(order, booking);
          // Só mostra o QR depois de confirmar que segue WAITING e
          // dentro do prazo (restauração/reabertura inclusas).
          showOrderQr(order);
          statusEl.textContent = "Aguardando confirmação do pagamento Pix…";
        }
        return updated;
      } catch {
        // Polling é só complemento de UX; a confirmação financeira é
        // do backend (webhook/polling/reconciliação). Falha aqui não
        // cancela nada: dentro do prazo mostra o QR salvo; vencido,
        // fica não pago com a sessão guardada para verificar depois.
        const expiresAtMs = Date.parse(order?.expiresAt || "");
        if (Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now()) {
          finish("O prazo do Pix com desconto acabou e ele ficou como não pago. Seu agendamento continua reservado pelo valor cheio; a profissional confirmará pelo WhatsApp.", false, { keepSession: true });
        } else if (order?.qrCodeText) {
          showOrderQr(order);
          statusEl.textContent = "Escaneie o QR Code ou copie o código para pagar sem sair desta página.";
        }
        return null;
      } finally {
        pollInFlight = null;
      }
    })();
    return pollInFlight;
  };

  const taxIdInput = section.querySelector(".pix-tax-id");
  const emailInput = section.querySelector(".pix-email");
  if (options.clientEmail) emailInput.value = options.clientEmail;
  if (options.clientTaxId) taxIdInput.value = maskPixCpf(options.clientTaxId);
  // E-mail/CPF ficam só em memória desta página (options), para reabrir
  // o sheet após uma falha sem redigitar. Nunca vão para
  // sessionStorage/localStorage/log; reload volta com os campos vazios.
  emailInput.addEventListener("input", () => { options.clientEmail = emailInput.value.trim(); });
  taxIdInput.addEventListener("input", () => {
    taxIdInput.value = maskPixCpf(taxIdInput.value);
    options.clientTaxId = taxIdInput.value.replace(/\D/g, "");
  });

  const showOrderQr = (currentOrder) => {
    const image = section.querySelector(".pix-qr-image");
    // Se a imagem externa do QR falhar, esconde só a imagem: o
    // copia-e-cola logo abaixo continua visível e utilizável.
    image.onerror = () => image.classList.add("hidden");
    if (currentOrder.qrCodeImageUrl) {
      image.classList.remove("hidden");
      image.src = currentOrder.qrCodeImageUrl;
    } else {
      image.classList.add("hidden");
    }
    section.querySelector(".pix-copy-text").value = currentOrder.qrCodeText || "";
    if (currentOrder.amountFormatted) {
      section.querySelector(".pix-amount").textContent = currentOrder.amountFormatted;
    }
    qrBox.classList.remove("hidden");
  };

  const generatePixOrder = async () => {
    const clientEmail = (section.querySelector(".pix-email").value || options.clientEmail || "").trim();
    const clientTaxId = String(taxIdInput.value || options.clientTaxId || "").replace(/\D/g, "");
    if (!isValidPixEmail(clientEmail)) {
      statusEl.textContent = "Informe um e-mail válido para gerar o Pix. Seu agendamento já está reservado."; section.querySelector(".pix-fields").classList.remove("hidden"); generateBtn.classList.remove("hidden");
      section.querySelector(".pix-email").focus();
      return;
    }
    if (!isValidPixCpf(clientTaxId)) {
      statusEl.textContent = "Informe um CPF válido para gerar o Pix. Seu agendamento já está reservado."; section.querySelector(".pix-fields").classList.remove("hidden"); generateBtn.classList.remove("hidden");
      taxIdInput.focus();
      return;
    }
    generateBtn.disabled = true;
    statusEl.textContent = "Gerando cobrança Pix…";
    try {
      order = await createPixOrder({
        bookingEventId: apiResult.eventId,
        procId: booking.proc.id,
        clientName: booking.clientName,
        clientEmail,
        clientTaxId,
      }, pixProvider());
      if (order.status === "PAID") {
        finish("Pagamento Pix confirmado com desconto ✓ Seu horário está reservado; a profissional confirmará pelo WhatsApp.", true);
        return;
      }
      if (order.status === "EXPIRED") {
        finish("O Pix expirou sem pagamento. Seu agendamento continua reservado pelo valor cheio; a profissional confirmará pelo WhatsApp.", false, { keepSession: true });
        return;
      }
      showOrderQr(order);
      if (pixSheetState) pixSheetState.order = order;
      savePixSession(order, booking);
      statusEl.textContent = "Escaneie o QR Code ou copie o código para pagar sem sair desta página.";
      tickCountdown();
      pixTimers.push(setInterval(pollStatus, 5000));
    } catch (error) {
      generateBtn.disabled = false;
      section.querySelector(".pix-fields").classList.remove("hidden");
      generateBtn.classList.remove("hidden");
      statusEl.textContent = (error.message || "Não foi possível gerar o Pix.") + " Seu agendamento continua reservado pelo valor cheio.";
    }
  };
  generateBtn.addEventListener("click", generatePixOrder);

  section.querySelector(".pix-copy").addEventListener("click", async () => {
    const text = section.querySelector(".pix-copy-text").value;
    try {
      await navigator.clipboard.writeText(text);
      statusEl.textContent = "Código Pix copiado.";
    } catch {
      section.querySelector(".pix-copy-text").select();
      statusEl.textContent = "Selecione e copie o código Pix acima.";
    }
  });

  if (restoredOrder) {
    order = restoredOrder;
    section.querySelector(".pix-fields").classList.add("hidden");
    generateBtn.classList.add("hidden");
    // Consulta antes de mostrar o QR: PAID vira sucesso sem QR,
    // EXPIRED vira não pago sem QR, WAITING no prazo mostra o QR.
    statusEl.textContent = "Consultando o status do pagamento Pix…";
    tickCountdown();
    void pollStatus();
    pixTimers.push(setInterval(pollStatus, 5000));
  } else if (options.autoGenerate) {
    section.querySelector(".pix-fields").classList.add("hidden");
    generateBtn.classList.add("hidden");
    statusEl.textContent = "Gerando seu Pix com desconto…";
    generatePixOrder();
  }
}

function openPixSheet(booking, apiResult, restoredOrder = null, options = {}) {
  const content = document.getElementById("pixSheetContent");
  if (!content) return;
  content.innerHTML = "";
  pixSheetState = { booking, apiResult, order: restoredOrder, finished: false, paid: false, options };
  setupPixPaymentSection(content, booking, apiResult, restoredOrder, options);
  showModal("pixSheetModal");
}

function closePixSheet() {
  // Fechar o sheet não cancela agendamento nem Pix.
  closeActiveModal("pixSheetModal");
  updatePixReopenNote(Boolean(pixSheetState?.paid));
  document.getElementById("pixReopenBtn")?.focus();
}

function addPixReopenNote(card, booking, apiResult, restoredOrder = null) {
  card.querySelector(".pix-reopen-note")?.remove();
  const note = document.createElement("div");
  note.className = "pix-reopen-note";
  note.innerHTML = `
    <p class="pix-reopen-text" role="status">Pix aguardando pagamento — seu horário já está reservado. Se não pagar, o agendamento continua pelo valor cheio.</p>
    <button id="pixReopenBtn" class="btn btn-primary" type="button">Reabrir Pix com desconto</button>`;
  card.appendChild(note);
  note.querySelector("#pixReopenBtn").addEventListener("click", () => {
    const saved = loadPixSession() || restoredOrder;
    // Reaproveita e-mail/CPF só da memória da página (se a geração
    // falhou antes de existir pedido salvo), sem gerar de novo sozinho:
    // a cliente confere os campos preenchidos e toca em gerar.
    openPixSheet(booking, apiResult, saved, { ...(pixSheetState?.options || {}), autoGenerate: false });
  });
}

function updatePixReopenNote(paid = false) {
  const note = document.querySelector(".pix-reopen-note");
  if (!note) return;
  const text = note.querySelector(".pix-reopen-text");
  const button = note.querySelector("#pixReopenBtn");
  if (paid) {
    text.textContent = "Pagamento Pix confirmado com desconto ✓ Seu horário está reservado.";
    button?.classList.add("hidden");
  } else if (pixSheetState?.finished) {
    // Não pago não some: dentro da graça a cliente pode verificar de
    // novo (pagamento no limite pode confirmar depois do vencimento).
    // Sem sessão guardada (recusa/cancelamento) o botão some como antes.
    text.textContent = "Pix não pago — seu agendamento continua reservado pelo valor cheio e a profissional confirmará pelo WhatsApp.";
    if (button) {
      button.textContent = "Verificar se o Pix foi pago";
      button.classList.toggle("hidden", !loadPixSession());
    }
  }
}

// Cartão transparente (#58): mesmo fluxo do Pix — clicar em pagar
// antecipado confirma/bloqueia a reserva e abre o bottom sheet. O
// formulário é nosso (identidade Atelier), mas número/validade/CVV são
// criptografados no navegador pelo PagBank.js com a chave pública da
// conta; só o texto criptografado vai ao backend. Nada de cartão é
// salvo (nem localStorage/sessionStorage) e os campos sensíveis são
// limpos após cada tentativa. Recusa permite tentar outro cartão;
// IN_ANALYSIS aguarda confirmação por polling/webhook. Não pagar nunca
// cancela: continua pelo valor cheio, conversa no WhatsApp. À vista
// até a decisão de parcelamento (#43/#50).
let cardTimers = [];
let cardSheetState = null; // { booking, apiResult, order, finished, paid, options }
let pagbankJsPromise = null;

function stopCardTimers() {
  cardTimers.forEach((timer) => clearInterval(timer));
  cardTimers = [];
}

function isValidCardNumber(value) {
  const digits = String(value || "").replace(/\D/g, "");
  if (!/^\d{13,19}$/.test(digits) || /^(\d)\1+$/.test(digits)) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = Number(digits[i]);
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

function maskCardNumber(value) {
  const digits = String(value || "").replace(/\D/g, "").slice(0, 19);
  return digits.replace(/(\d{4})(?=\d)/g, "$1 ");
}

function parseCardExpiry(value) {
  const digits = String(value || "").replace(/\D/g, "");
  if (!/^\d{4}$/.test(digits)) return null;
  const month = digits.slice(0, 2);
  const year = `20${digits.slice(2)}`;
  const monthNumber = Number(month);
  if (monthNumber < 1 || monthNumber > 12) return null;
  const endOfMonth = new Date(Number(year), monthNumber, 0, 23, 59, 59);
  if (endOfMonth < new Date()) return null;
  return { expMonth: month, expYear: year };
}

function maskCardExpiry(value) {
  const digits = String(value || "").replace(/\D/g, "").slice(0, 4);
  return digits.length <= 2 ? digits : `${digits.slice(0, 2)}/${digits.slice(2)}`;
}

const CARD_ENCRYPT_ERRORS = {
  INVALID_NUMBER: "Confira o número do cartão.",
  INVALID_SECURITY_CODE: "Confira o código de segurança (CVV).",
  INVALID_EXPIRATION_MONTH: "Confira o mês de validade do cartão.",
  INVALID_EXPIRATION_YEAR: "Confira o ano de validade do cartão.",
  INVALID_HOLDER: "Informe o nome impresso no cartão.",
  INVALID_PUBLIC_KEY: "Pagamento com cartão indisponível no momento. Sua reserva segue válida.",
};

function loadPagBankJs() {
  if (window.PagSeguro?.encryptCard) return Promise.resolve(window.PagSeguro);
  if (!pagbankJsPromise) {
    pagbankJsPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://assets.pagseguro.com.br/checkout-sdk-js/rc/dist/browser/pagseguro.min.js";
      script.async = true;
      script.onload = () => {
        if (window.PagSeguro?.encryptCard) resolve(window.PagSeguro);
        else reject(new Error("PagBank.js indisponível."));
      };
      script.onerror = () => reject(new Error("PagBank.js indisponível."));
      document.head.appendChild(script);
    }).catch((err) => {
      pagbankJsPromise = null;
      throw err;
    });
  }
  return pagbankJsPromise;
}

// Restauração mínima após reload só para IN_ANALYSIS/WAITING: orderId e
// exibição, nenhum dado de cartão, CPF ou e-mail.
const CARD_SESSION_KEY = "atelier_card58_pending";

function saveCardSession(order, booking) {
  try {
    sessionStorage.setItem(CARD_SESSION_KEY, JSON.stringify({
      orderId: order.orderId,
      status: order.status,
      amountFormatted: order.amountFormatted || "",
      procName: booking.proc.name,
      procPrice: booking.proc.price,
      savedAt: Date.now(),
    }));
  } catch { /* sessionStorage bloqueada: fluxo na página segue normal */ }
}

function clearCardSession() {
  try { sessionStorage.removeItem(CARD_SESSION_KEY); } catch { /* idem */ }
}

function loadCardSession() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(CARD_SESSION_KEY) || "null");
    if (!saved?.orderId || !["IN_ANALYSIS", "WAITING"].includes(saved.status)
      || Date.now() - Number(saved.savedAt || 0) > 24 * 60 * 60_000) {
      clearCardSession();
      return null;
    }
    return saved;
  } catch {
    clearCardSession();
    return null;
  }
}

function restoreCardPaymentSection() {
  if (!CONFIG.CARD_TRANSPARENT_ENABLED) return;
  const saved = loadCardSession();
  if (!saved) return;
  const sectionEl = document.getElementById("meusAgendamentos");
  const card = document.getElementById("lastBookingCard");
  if (!sectionEl || !card || card.querySelector(".card-payment")) return;
  sectionEl.classList.remove("hidden");
  card.innerHTML = `
    <div class="confirmed-top">
      <div><strong class="card-restored-proc"></strong></div>
      <span class="confirmed-badge">✓ Agendamento confirmado</span>
    </div>
    <p class="booking-notification-status">Seu horário está reservado e o pagamento com cartão está em análise. A profissional confirmará pelo WhatsApp.</p>
  `;
  card.querySelector(".card-restored-proc").textContent = saved.procName || "Seu agendamento";
  const booking = { proc: { name: saved.procName, price: Number(saved.procPrice) || 0 } };
  addCardReopenNote(card, booking, {}, saved);
  openCardSheet(booking, {}, saved);
}

function setupCardPaymentSection(card, booking, apiResult, restoredOrder = null, options = {}) {
  stopCardTimers();
  const discounted = booking.proc.price * (100 - CONFIG.PIX_DISCOUNT_PERCENT) / 100;
  const section = document.createElement("section");
  section.className = "card-payment";
  section.innerHTML = `
    <p class="pix-reserved-banner">✓ Horário reservado para você</p>
    <p class="pix-payment-note">Pague <strong class="card-amount"></strong> (em vez de
      <s class="card-original"></s>) à vista no cartão para garantir os
      ${CONFIG.PIX_DISCOUNT_PERCENT}% de desconto. Se não pagar, seu agendamento
      continua reservado pelo valor cheio e a profissional confirma pelo WhatsApp.</p>
    <div class="card-type" role="radiogroup" aria-label="Tipo de cartão">
      <label><input type="radio" name="cardType" value="CREDIT_CARD" checked> Crédito</label>
      <label><input type="radio" name="cardType" value="DEBIT_CARD"> Débito</label>
    </div>
    <div class="pix-fields card-fields">
      <label>Número do cartão
        <input class="card-number" type="text" autocomplete="cc-number" inputmode="numeric" maxlength="23" placeholder="0000 0000 0000 0000">
      </label>
      <label>Nome impresso no cartão
        <input class="card-holder" type="text" autocomplete="cc-name" maxlength="120" placeholder="Como está no cartão">
      </label>
      <label>Validade (MM/AA)
        <input class="card-expiry" type="text" autocomplete="cc-exp" inputmode="numeric" maxlength="5" placeholder="MM/AA">
      </label>
      <label>CVV
        <input class="card-cvv" type="text" autocomplete="cc-csc" inputmode="numeric" maxlength="4" placeholder="123">
      </label>
      <label>E-mail para o pagamento
        <input class="card-email" type="email" autocomplete="email" inputmode="email" placeholder="voce@email.com">
      </label>
      <label>CPF do titular
        <input class="card-tax-id" type="text" autocomplete="off" inputmode="numeric" maxlength="14" placeholder="000.000.000-00" aria-label="CPF do titular do cartão">
      </label>
    </div>
    <button class="btn btn-primary card-pay" type="button">Pagar com cartão</button>
    <p class="pix-status card-status" role="status" aria-live="polite"></p>
    <p class="card-secure-note">🔒 Os dados do cartão são criptografados no seu navegador pelo PagBank e não passam pelo nosso servidor.</p>
  `;
  card.appendChild(section);
  section.querySelector(".card-amount").textContent = formatBRL(discounted);
  section.querySelector(".card-original").textContent = formatBRL(booking.proc.price);
  const statusEl = section.querySelector(".card-status");
  const payBtn = section.querySelector(".card-pay");
  const numberInput = section.querySelector(".card-number");
  const holderInput = section.querySelector(".card-holder");
  const expiryInput = section.querySelector(".card-expiry");
  const cvvInput = section.querySelector(".card-cvv");
  const emailInput = section.querySelector(".card-email");
  const taxIdInput = section.querySelector(".card-tax-id");
  if (options.clientEmail) emailInput.value = options.clientEmail;
  if (options.clientTaxId) taxIdInput.value = maskPixCpf(options.clientTaxId);
  if (booking.clientName) holderInput.value = booking.clientName;

  numberInput.addEventListener("input", () => { numberInput.value = maskCardNumber(numberInput.value); });
  expiryInput.addEventListener("input", () => { expiryInput.value = maskCardExpiry(expiryInput.value); });
  cvvInput.addEventListener("input", () => { cvvInput.value = cvvInput.value.replace(/\D/g, "").slice(0, 4); });
  taxIdInput.addEventListener("input", () => { taxIdInput.value = maskPixCpf(taxIdInput.value); });

  let currentOrder = restoredOrder;
  let finished = false;

  function finish(message, paid = false) {
    if (finished) return;
    finished = true;
    clearCardSession();
    stopCardTimers();
    statusEl.textContent = message;
    // Após reload (sem eventId/campos) não reexibir botão que não pode
    // tentar de novo: IN_ANALYSIS que vira DECLINED só informa o estado.
    payBtn.classList.toggle("hidden", paid || !apiResult?.eventId);
    if (paid) {
      section.querySelector(".card-fields")?.classList.add("hidden");
      section.querySelector(".card-type")?.classList.add("hidden");
      section.querySelector(".pix-payment-note")?.classList.add("hidden");
      section.querySelector(".pix-reserved-banner")?.classList.add("hidden");
      statusEl.classList.add("hidden");
      showPaymentSuccess(section, {
        title: "Pagamento aprovado",
        amountFormatted: currentOrder?.amountFormatted || formatBRL(discounted),
        procName: booking.proc.name,
      });
    }
    if (cardSheetState) { cardSheetState.finished = true; cardSheetState.paid = paid; }
    updateCardReopenNote(paid);
  }

  function clearSensitiveFields() {
    numberInput.value = "";
    cvvInput.value = "";
    expiryInput.value = "";
  }

  async function pollStatus() {
    if (!currentOrder?.orderId || finished) return;
    try {
      const updated = await fetchCardOrderStatus(currentOrder.orderId);
      currentOrder = updated;
      if (cardSheetState) cardSheetState.order = updated;
      if (updated.status === "PAID") {
        finish("Pagamento com cartão confirmado com desconto ✓ Seu horário está reservado; a profissional confirmará pelo WhatsApp.", true);
      } else if (["DECLINED", "CANCELED", "EXPIRED"].includes(updated.status)) {
        finish(updated.message || "O pagamento com cartão não foi concluído e ficou como não pago. Seu agendamento continua reservado pelo valor cheio; a profissional confirmará pelo WhatsApp.");
      } else {
        statusEl.textContent = "Pagamento em análise pelo banco emissor. Seu horário já está reservado; avisaremos a confirmação pelo WhatsApp.";
      }
    } catch {
      // Polling é complemento de UX; webhook reconfirmado é a verdade.
    }
  }

  function handleOrder(order) {
    currentOrder = order;
    if (cardSheetState) cardSheetState.order = order;
    if (order.status === "PAID") {
      finish("Pagamento com cartão confirmado com desconto ✓ Seu horário está reservado; a profissional confirmará pelo WhatsApp.", true);
    } else if (order.status === "DECLINED") {
      statusEl.textContent = order.message
        || "O cartão foi recusado. Confira os dados ou tente outro cartão; seu agendamento continua reservado pelo valor cheio.";
      payBtn.disabled = false;
      payBtn.textContent = "Tentar outro cartão";
      numberInput.focus();
    } else {
      // IN_ANALYSIS/WAITING: aguardando confirmação via webhook/polling.
      saveCardSession(order, booking);
      statusEl.textContent = "Pagamento em análise pelo banco emissor. Seu horário já está reservado; avisaremos a confirmação pelo WhatsApp.";
      payBtn.classList.add("hidden");
      cardTimers.push(setInterval(pollStatus, 5000));
    }
  }

  payBtn.addEventListener("click", async () => {
    const clientEmail = emailInput.value.trim();
    const clientTaxId = taxIdInput.value.replace(/\D/g, "");
    const expiry = parseCardExpiry(expiryInput.value);
    const invalid = !isValidCardNumber(numberInput.value)
      ? ["Confira o número do cartão.", numberInput]
      : holderInput.value.trim().length < 3
        ? ["Informe o nome impresso no cartão.", holderInput]
        : !expiry
          ? ["Confira a validade do cartão (MM/AA).", expiryInput]
          : !/^\d{3,4}$/.test(cvvInput.value)
            ? ["Confira o código de segurança (CVV).", cvvInput]
            : !isValidPixEmail(clientEmail)
              ? ["Informe um e-mail válido para pagar com cartão.", emailInput]
              : !isValidPixCpf(clientTaxId)
                ? ["Informe um CPF válido do titular do cartão.", taxIdInput]
                : null;
    if (invalid) {
      statusEl.textContent = `${invalid[0]} Seu agendamento já está reservado.`;
      invalid[1].focus();
      return;
    }
    payBtn.disabled = true;
    statusEl.textContent = "Processando pagamento com cartão…";
    try {
      const [pagbank, publicKey] = await Promise.all([loadPagBankJs(), fetchCardPublicKey()]);
      const encrypted = pagbank.encryptCard({
        publicKey,
        holder: holderInput.value.trim(),
        number: numberInput.value.replace(/\D/g, ""),
        expMonth: expiry.expMonth,
        expYear: expiry.expYear,
        securityCode: cvvInput.value,
      });
      clearSensitiveFields();
      if (!encrypted || encrypted.hasErrors || !encrypted.encryptedCard) {
        const code = encrypted?.errors?.[0]?.code;
        statusEl.textContent = `${CARD_ENCRYPT_ERRORS[code] || "Confira os dados do cartão e tente novamente."} Seu agendamento já está reservado.`;
        payBtn.disabled = false;
        return;
      }
      const order = await createCardOrder({
        bookingEventId: apiResult.eventId,
        procId: booking.proc.id,
        clientName: booking.clientName,
        clientEmail,
        clientTaxId,
        holderName: holderInput.value.trim(),
        cardType: section.querySelector("input[name='cardType']:checked")?.value || "CREDIT_CARD",
        encryptedCard: encrypted.encryptedCard,
      });
      handleOrder(order);
    } catch (error) {
      clearSensitiveFields();
      statusEl.textContent = `${error.message || "Não foi possível processar o cartão."} Seu agendamento continua reservado pelo valor cheio.`;
      payBtn.disabled = false;
    }
  });

  if (restoredOrder?.orderId && ["IN_ANALYSIS", "WAITING"].includes(restoredOrder.status)) {
    // Mesmo cuidado do Pix: consulta o status ao restaurar/reabrir
    // antes de afirmar qualquer estado; PAID vira sucesso, recusa
    // vira não pago. Sessão do cartão já tinha graça de 24h.
    section.querySelector(".card-fields").classList.add("hidden");
    section.querySelector(".card-type").classList.add("hidden");
    payBtn.classList.add("hidden");
    statusEl.textContent = "Consultando o status do pagamento com cartão…";
    cardTimers.push(setInterval(pollStatus, 5000));
    pollStatus();
  }
}

function openCardSheet(booking, apiResult, restoredOrder = null, options = {}) {
  const content = document.getElementById("cardSheetContent");
  if (!content) return;
  content.innerHTML = "";
  cardSheetState = { booking, apiResult, order: restoredOrder, finished: false, paid: false, options };
  setupCardPaymentSection(content, booking, apiResult, restoredOrder, options);
  showModal("cardSheetModal");
}

function closeCardSheet() {
  // Fechar o sheet não cancela agendamento nem pagamento.
  closeActiveModal("cardSheetModal");
  updateCardReopenNote(Boolean(cardSheetState?.paid));
  document.getElementById("cardReopenBtn")?.focus();
}

function addCardReopenNote(card, booking, apiResult, restoredOrder = null) {
  card.querySelector(".card-reopen-note")?.remove();
  const note = document.createElement("div");
  note.className = "pix-reopen-note card-reopen-note";
  note.innerHTML = `
    <p class="card-reopen-text" role="status">Pagamento com cartão em andamento — seu horário já está reservado. Se não concluir, o agendamento continua pelo valor cheio.</p>
    <button id="cardReopenBtn" class="btn btn-primary" type="button">Reabrir pagamento com cartão</button>`;
  card.appendChild(note);
  note.querySelector("#cardReopenBtn").addEventListener("click", () => {
    const saved = loadCardSession() || restoredOrder;
    openCardSheet(booking, apiResult, saved, { ...(cardSheetState?.options || {}) });
  });
}

function updateCardReopenNote(paid = false) {
  const note = document.querySelector(".card-reopen-note");
  if (!note) return;
  const text = note.querySelector(".card-reopen-text");
  const button = note.querySelector("#cardReopenBtn");
  if (paid) {
    text.textContent = "Pagamento com cartão confirmado com desconto ✓ Seu horário está reservado.";
    button?.classList.add("hidden");
  } else if (cardSheetState?.finished) {
    text.textContent = "Cartão não pago — seu agendamento continua reservado pelo valor cheio e a profissional confirmará pelo WhatsApp.";
    button?.classList.add("hidden");
  }
}

// Google Pay (#49, slice sandbox): mesmo fluxo do Pix/cartão — clicar
// em pagar antecipado confirma/bloqueia a reserva e abre o bottom
// sheet. O botão é o oficial do Google Pay (pay.js) e só aparece com
// flag ligada + configuração completa (merchantId/gateway/
// gatewayMerchantId em js/data.js, vazios por padrão) + isReadyToPay
// positivo. Ambiente sempre TEST neste slice: nunca PRODUCTION
// hardcoded; produção depende da liberação PagBank (#51) e da
// aprovação no Google Pay & Wallet Console. A credencial que o Google
// devolve vai uma única vez ao backend e nunca é salva nem logada.
// Recusa permite tentar de novo; IN_ANALYSIS aguarda webhook/polling.
// Não pagar nunca cancela: continua pelo valor cheio, no WhatsApp.
const GOOGLE_PAY_ENVIRONMENT = "TEST";
let googlePayTimers = [];
let googlePaySheetState = null; // { booking, apiResult, order, finished, paid, options }
let googlePayJsPromise = null;
let googlePayReadyPromise = null;
let googlePayReadyState = null; // null = isReadyToPay ainda não resolveu

function stopGooglePayTimers() {
  googlePayTimers.forEach((timer) => clearInterval(timer));
  googlePayTimers = [];
}

function isGooglePayConfigured() {
  return Boolean(
    CONFIG.GOOGLE_PAY_ENABLED
    && String(CONFIG.GOOGLE_PAY_MERCHANT_ID || "").trim()
    && String(CONFIG.GOOGLE_PAY_MERCHANT_NAME || "").trim()
    && String(CONFIG.GOOGLE_PAY_GATEWAY || "").trim()
    && String(CONFIG.GOOGLE_PAY_GATEWAY_MERCHANT_ID || "").trim()
  );
}

function googlePayBaseRequest() {
  return {
    apiVersion: 2,
    apiVersionMinor: 0,
    allowedPaymentMethods: [{
      type: "CARD",
      parameters: {
        allowedAuthMethods: ["PAN_ONLY", "CRYPTOGRAM_3DS"],
        allowedCardNetworks: ["AMEX", "MASTERCARD", "VISA"],
      },
      tokenizationSpecification: {
        type: "PAYMENT_GATEWAY",
        parameters: {
          gateway: String(CONFIG.GOOGLE_PAY_GATEWAY || "").trim(),
          gatewayMerchantId: String(CONFIG.GOOGLE_PAY_GATEWAY_MERCHANT_ID || "").trim(),
        },
      },
    }],
  };
}

function loadGooglePayJs() {
  if (window.google?.payments?.api?.PaymentsClient) return Promise.resolve(window.google);
  if (!googlePayJsPromise) {
    googlePayJsPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://pay.google.com/gp/p/js/pay.js";
      script.async = true;
      script.onload = () => {
        if (window.google?.payments?.api?.PaymentsClient) resolve(window.google);
        else reject(new Error("Google Pay indisponível."));
      };
      script.onerror = () => reject(new Error("Google Pay indisponível."));
      document.head.appendChild(script);
    }).catch((err) => {
      googlePayJsPromise = null;
      throw err;
    });
  }
  return googlePayJsPromise;
}

function getGooglePaymentsClient(google) {
  return new google.payments.api.PaymentsClient({ environment: GOOGLE_PAY_ENVIRONMENT });
}

// Pronto para pagar neste aparelho/navegador? Sem flag/configuração
// nem carrega o pay.js. Resultado cacheado por página.
function checkGooglePayReady() {
  if (!isGooglePayConfigured()) return Promise.resolve(false);
  if (!googlePayReadyPromise) {
    googlePayReadyPromise = loadGooglePayJs()
      .then((google) => getGooglePaymentsClient(google).isReadyToPay(googlePayBaseRequest()))
      .then((response) => Boolean(response?.result))
      .catch(() => false)
      .then((ready) => { googlePayReadyState = ready; return ready; });
  }
  return googlePayReadyPromise;
}

// Restauração mínima após reload só para IN_ANALYSIS/WAITING: orderId e
// exibição, nenhuma credencial, CPF ou e-mail.
const GOOGLE_PAY_SESSION_KEY = "atelier_gpay49_pending";

function saveGooglePaySession(order, booking) {
  try {
    sessionStorage.setItem(GOOGLE_PAY_SESSION_KEY, JSON.stringify({
      orderId: order.orderId,
      status: order.status,
      amountFormatted: order.amountFormatted || "",
      procName: booking.proc.name,
      procPrice: booking.proc.price,
      savedAt: Date.now(),
    }));
  } catch { /* sessionStorage bloqueada: fluxo na página segue normal */ }
}

function clearGooglePaySession() {
  try { sessionStorage.removeItem(GOOGLE_PAY_SESSION_KEY); } catch { /* idem */ }
}

function loadGooglePaySession() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(GOOGLE_PAY_SESSION_KEY) || "null");
    if (!saved?.orderId || !["IN_ANALYSIS", "WAITING"].includes(saved.status)
      || Date.now() - Number(saved.savedAt || 0) > 24 * 60 * 60_000) {
      clearGooglePaySession();
      return null;
    }
    return saved;
  } catch {
    clearGooglePaySession();
    return null;
  }
}

function restoreGooglePayPaymentSection() {
  if (!isGooglePayConfigured()) return;
  const saved = loadGooglePaySession();
  if (!saved) return;
  const sectionEl = document.getElementById("meusAgendamentos");
  const card = document.getElementById("lastBookingCard");
  if (!sectionEl || !card || card.querySelector(".google-pay-payment")) return;
  sectionEl.classList.remove("hidden");
  card.innerHTML = `
    <div class="confirmed-top">
      <div><strong class="google-pay-restored-proc"></strong></div>
      <span class="confirmed-badge">✓ Agendamento confirmado</span>
    </div>
    <p class="booking-notification-status">Seu horário está reservado e o pagamento com Google Pay está em análise. A profissional confirmará pelo WhatsApp.</p>
  `;
  card.querySelector(".google-pay-restored-proc").textContent = saved.procName || "Seu agendamento";
  const booking = { proc: { name: saved.procName, price: Number(saved.procPrice) || 0 } };
  addGooglePayReopenNote(card, booking, {}, saved);
  openGooglePaySheet(booking, {}, saved);
}

// Valor com desconto em centavos inteiros, mesma fórmula do backend
// (calculatePixAmountCents): o totalPrice do sheet nunca diverge
// 1 centavo da cobrança por ponto flutuante.
function discountedAmountCents(price) {
  return Math.round(Number(price) * 100 * (100 - CONFIG.PIX_DISCOUNT_PERCENT) / 100);
}

function setupGooglePayPaymentSection(card, booking, apiResult, restoredOrder = null, options = {}) {
  stopGooglePayTimers();
  const discounted = discountedAmountCents(booking.proc.price) / 100;
  const section = document.createElement("section");
  section.className = "google-pay-payment";
  section.innerHTML = `
    <p class="pix-reserved-banner">✓ Horário reservado para você</p>
    <p class="pix-payment-note">Pague <strong class="google-pay-amount"></strong> (em vez de
      <s class="google-pay-original"></s>) à vista no Google Pay para garantir os
      ${CONFIG.PIX_DISCOUNT_PERCENT}% de desconto. Se não pagar, seu agendamento
      continua reservado pelo valor cheio e a profissional confirma pelo WhatsApp.</p>
    <div class="pix-fields google-pay-fields">
      <label>E-mail para o pagamento
        <input class="google-pay-email" type="email" autocomplete="email" inputmode="email" placeholder="voce@email.com">
      </label>
      <label>CPF para gerar a cobrança
        <input class="google-pay-tax-id" type="text" autocomplete="off" inputmode="numeric" maxlength="14" placeholder="000.000.000-00" aria-label="CPF para gerar a cobrança">
      </label>
    </div>
    <div class="google-pay-button"></div>
    <p class="pix-status google-pay-status" role="status" aria-live="polite"></p>
    <p class="card-secure-note">🔒 O pagamento é confirmado no Google Pay; os dados do cartão não passam pelo nosso servidor.</p>
  `;
  card.appendChild(section);
  section.querySelector(".google-pay-amount").textContent = formatBRL(discounted);
  section.querySelector(".google-pay-original").textContent = formatBRL(booking.proc.price);
  const statusEl = section.querySelector(".google-pay-status");
  const buttonBox = section.querySelector(".google-pay-button");
  const emailInput = section.querySelector(".google-pay-email");
  const taxIdInput = section.querySelector(".google-pay-tax-id");
  if (options.clientEmail) emailInput.value = options.clientEmail;
  if (options.clientTaxId) taxIdInput.value = maskPixCpf(options.clientTaxId);
  taxIdInput.addEventListener("input", () => { taxIdInput.value = maskPixCpf(taxIdInput.value); });

  let currentOrder = restoredOrder;
  let finished = false;
  let processing = false;

  function finish(message, paid = false) {
    if (finished) return;
    finished = true;
    clearGooglePaySession();
    stopGooglePayTimers();
    statusEl.textContent = message;
    buttonBox.classList.toggle("hidden", paid || !apiResult?.eventId);
    if (paid) {
      section.querySelector(".google-pay-fields")?.classList.add("hidden");
      section.querySelector(".pix-payment-note")?.classList.add("hidden");
      section.querySelector(".pix-reserved-banner")?.classList.add("hidden");
      statusEl.classList.add("hidden");
      showPaymentSuccess(section, {
        title: "Google Pay aprovado",
        amountFormatted: currentOrder?.amountFormatted || formatBRL(discounted),
        procName: booking.proc.name,
      });
    }
    if (googlePaySheetState) { googlePaySheetState.finished = true; googlePaySheetState.paid = paid; }
    updateGooglePayReopenNote(paid);
  }

  async function pollStatus() {
    if (!currentOrder?.orderId || finished) return;
    try {
      const updated = await fetchGooglePayOrderStatus(currentOrder.orderId);
      currentOrder = updated;
      if (googlePaySheetState) googlePaySheetState.order = updated;
      if (updated.status === "PAID") {
        finish("Pagamento com Google Pay confirmado com desconto ✓ Seu horário está reservado; a profissional confirmará pelo WhatsApp.", true);
      } else if (["DECLINED", "CANCELED", "EXPIRED"].includes(updated.status)) {
        finish(updated.message || "O pagamento com Google Pay não foi concluído e ficou como não pago. Seu agendamento continua reservado pelo valor cheio; a profissional confirmará pelo WhatsApp.");
      } else {
        statusEl.textContent = "Pagamento em análise. Seu horário já está reservado; avisaremos a confirmação pelo WhatsApp.";
      }
    } catch {
      // Polling é complemento de UX; webhook reconfirmado é a verdade.
    }
  }

  function handleOrder(order) {
    currentOrder = order;
    if (googlePaySheetState) googlePaySheetState.order = order;
    if (order.status === "PAID") {
      finish("Pagamento com Google Pay confirmado com desconto ✓ Seu horário está reservado; a profissional confirmará pelo WhatsApp.", true);
    } else if (order.status === "DECLINED") {
      statusEl.textContent = order.message
        || "O pagamento com Google Pay foi recusado. Tente novamente; seu agendamento continua reservado pelo valor cheio.";
    } else {
      // IN_ANALYSIS/WAITING: aguardando confirmação via webhook/polling.
      saveGooglePaySession(order, booking);
      statusEl.textContent = "Pagamento em análise. Seu horário já está reservado; avisaremos a confirmação pelo WhatsApp.";
      buttonBox.classList.add("hidden");
      googlePayTimers.push(setInterval(pollStatus, 5000));
    }
  }

  async function onGooglePayButtonClicked() {
    if (processing || finished) return;
    const clientEmail = emailInput.value.trim();
    const clientTaxId = taxIdInput.value.replace(/\D/g, "");
    if (!isValidPixEmail(clientEmail)) {
      statusEl.textContent = "Informe um e-mail válido para pagar com Google Pay. Seu agendamento já está reservado.";
      emailInput.focus();
      return;
    }
    if (!isValidPixCpf(clientTaxId)) {
      statusEl.textContent = "Informe um CPF válido para pagar com Google Pay. Seu agendamento já está reservado.";
      taxIdInput.focus();
      return;
    }
    processing = true;
    statusEl.textContent = "Abrindo o Google Pay…";
    let credential = "";
    try {
      const google = await loadGooglePayJs();
      const paymentData = await getGooglePaymentsClient(google).loadPaymentData({
        ...googlePayBaseRequest(),
        merchantInfo: {
          merchantId: String(CONFIG.GOOGLE_PAY_MERCHANT_ID || "").trim(),
          merchantName: String(CONFIG.GOOGLE_PAY_MERCHANT_NAME || "").trim(),
        },
        transactionInfo: {
          totalPriceStatus: "FINAL",
          totalPrice: discounted.toFixed(2),
          currencyCode: "BRL",
          countryCode: "BR",
        },
      });
      credential = paymentData?.paymentMethodData?.tokenizationData?.token || "";
      if (!credential) throw new Error("Não foi possível confirmar o Google Pay. Tente novamente.");
      statusEl.textContent = "Processando pagamento com Google Pay…";
      const order = await createGooglePayOrder({
        bookingEventId: apiResult.eventId,
        procId: booking.proc.id,
        clientName: booking.clientName,
        clientEmail,
        clientTaxId,
        credential,
      });
      credential = ""; // uso único: não guardar nem reutilizar
      handleOrder(order);
    } catch (error) {
      credential = "";
      if (error?.statusCode === "CANCELED") {
        statusEl.textContent = "Pagamento com Google Pay cancelado. Seu agendamento continua reservado pelo valor cheio.";
      } else {
        statusEl.textContent = `${error.message || "Não foi possível processar o Google Pay."} Seu agendamento continua reservado pelo valor cheio.`;
      }
    } finally {
      processing = false;
    }
  }

  if (restoredOrder?.orderId && ["IN_ANALYSIS", "WAITING"].includes(restoredOrder.status)) {
    section.querySelector(".google-pay-fields").classList.add("hidden");
    buttonBox.classList.add("hidden");
    statusEl.textContent = "Consultando o status do pagamento com Google Pay…";
    googlePayTimers.push(setInterval(pollStatus, 5000));
    pollStatus();
    return;
  }

  // Botão oficial só com configuração completa e isReadyToPay positivo.
  statusEl.textContent = "Verificando disponibilidade do Google Pay…";
  checkGooglePayReady().then(async (ready) => {
    if (finished) return;
    if (!ready) {
      statusEl.textContent = "Google Pay indisponível neste aparelho/navegador. Seu agendamento continua reservado; pague no salão ou fale com a profissional pelo WhatsApp.";
      return;
    }
    try {
      const google = await loadGooglePayJs();
      const button = getGooglePaymentsClient(google).createButton({
        onClick: onGooglePayButtonClicked,
        buttonColor: "black",
        buttonType: "pay",
        buttonSizeMode: "fill",
      });
      buttonBox.appendChild(button);
      statusEl.textContent = "";
    } catch {
      statusEl.textContent = "Google Pay indisponível no momento. Seu agendamento continua reservado pelo valor cheio.";
    }
  });
}

function openGooglePaySheet(booking, apiResult, restoredOrder = null, options = {}) {
  const content = document.getElementById("googlePaySheetContent");
  if (!content) return;
  content.innerHTML = "";
  googlePaySheetState = { booking, apiResult, order: restoredOrder, finished: false, paid: false, options };
  setupGooglePayPaymentSection(content, booking, apiResult, restoredOrder, options);
  showModal("googlePaySheetModal");
}

function closeGooglePaySheet() {
  // Fechar o sheet não cancela agendamento nem pagamento.
  closeActiveModal("googlePaySheetModal");
  updateGooglePayReopenNote(Boolean(googlePaySheetState?.paid));
  document.getElementById("googlePayReopenBtn")?.focus();
}

function addGooglePayReopenNote(card, booking, apiResult, restoredOrder = null) {
  card.querySelector(".google-pay-reopen-note")?.remove();
  const note = document.createElement("div");
  note.className = "pix-reopen-note google-pay-reopen-note";
  note.innerHTML = `
    <p class="google-pay-reopen-text" role="status">Pagamento com Google Pay em andamento — seu horário já está reservado. Se não concluir, o agendamento continua pelo valor cheio.</p>
    <button id="googlePayReopenBtn" class="btn btn-primary" type="button">Reabrir pagamento com Google Pay</button>`;
  card.appendChild(note);
  note.querySelector("#googlePayReopenBtn").addEventListener("click", () => {
    const saved = loadGooglePaySession() || restoredOrder;
    openGooglePaySheet(booking, apiResult, saved, { ...(googlePaySheetState?.options || {}) });
  });
}

function updateGooglePayReopenNote(paid = false) {
  const note = document.querySelector(".google-pay-reopen-note");
  if (!note) return;
  const text = note.querySelector(".google-pay-reopen-text");
  const button = note.querySelector("#googlePayReopenBtn");
  if (paid) {
    text.textContent = "Pagamento com Google Pay confirmado com desconto ✓ Seu horário está reservado.";
    button?.classList.add("hidden");
  } else if (googlePaySheetState?.finished) {
    text.textContent = "Google Pay não pago — seu agendamento continua reservado pelo valor cheio e a profissional confirmará pelo WhatsApp.";
    button?.classList.add("hidden");
  }
}

function renderPixOffer(proc) {
  const card = document.getElementById("pixOfferCard");
  const payBtn = document.getElementById("payAdvanceBtn");
  const cardBtn = document.getElementById("payCardBtn");
  const googlePayBtn = document.getElementById("payGooglePayBtn");
  const confirmBtn = document.getElementById("confirmBookingBtn");
  const pixEnabled = Boolean(isPixEnabled() && proc);
  const cardEnabled = Boolean(CONFIG.CARD_TRANSPARENT_ENABLED && proc);
  const googlePayConfigured = Boolean(isGooglePayConfigured() && proc);
  // Google Pay só entra na oferta (card, texto e botão) depois que o
  // isReadyToPay resolve positivo neste aparelho: sem suporte, a
  // cliente nunca vê chamada a um método sem botão. Enquanto não
  // resolve, Pix/cartão aparecem normalmente e o fluxo gratuito
  // segue primário se for o único método.
  const googlePayVisible = googlePayConfigured && googlePayReadyState === true;
  if (googlePayConfigured && googlePayReadyState === null) {
    checkGooglePayReady().then(() => {
      if (bookingReviewStage) renderPixOffer(state.selectedProc);
    });
  }
  const offerVisible = (pixEnabled || cardEnabled || googlePayVisible) && bookingReviewStage;
  card?.classList.toggle("hidden", !offerVisible);
  payBtn?.classList.toggle("hidden", !(offerVisible && pixEnabled));
  cardBtn?.classList.toggle("hidden", !(offerVisible && cardEnabled));
  googlePayBtn?.classList.toggle("hidden", !(offerVisible && googlePayVisible));
  // Hierarquia visual: com a oferta visível, pagar antecipado é o
  // botão principal e concluir vira secundário; sem oferta (flags
  // desligadas ou fora da revisão), concluir volta a ser primário.
  confirmBtn?.classList.toggle("btn-secondary", offerVisible);
  confirmBtn?.classList.toggle("btn-primary", !offerVisible);
  if (!pixEnabled && !cardEnabled && !googlePayVisible) return;
  const discounted = discountedAmountCents(proc.price) / 100;
  const savings = proc.price - discounted;
  const methodNames = [pixEnabled ? "Pix" : null, cardEnabled ? "cartão" : null,
    googlePayVisible ? "Google Pay" : null].filter(Boolean);
  const methods = methodNames.length > 2
    ? `${methodNames.slice(0, -1).join(", ")} ou ${methodNames[methodNames.length - 1]}`
    : methodNames.join(" ou ");
  document.getElementById("pixOfferTitle").textContent =
    `Pague antecipado no ${methods} e economize ${formatBRL(savings)}`;
  document.getElementById("pixOfferText").textContent =
    `De ${formatBRL(proc.price)} por ${formatBRL(discounted)} pagando agora. ` +
    `Prefere pagar no salão? Conclua o agendamento e pague ${formatBRL(proc.price)} no atendimento.`;
  payBtn.textContent = `Pagar antecipado com Pix · ${formatBRL(discounted)}`;
  if (cardBtn) cardBtn.textContent = `Pagar antecipado com cartão · ${formatBRL(discounted)}`;
  if (googlePayBtn) googlePayBtn.textContent = `Pagar antecipado com Google Pay · ${formatBRL(discounted)}`;
  if (bookingReviewStage) confirmBtn.textContent = "Concluir agendamento";
}

function renderLastBooking(booking, gcalUrl, apiResult, options = {}) {
  const section = document.getElementById("meusAgendamentos");
  const card = document.getElementById("lastBookingCard");

  const notifications = Array.isArray(apiResult?.notifications) ? apiResult.notifications : [];
  const notificationsSent = notifications.length > 0 && notifications.every((item) => item.status === "sent");
  const notificationStatus = notificationsSent
    ? "A profissional foi avisada e entrará em contato pelo WhatsApp para confirmar."
    : "Seu horário está reservado. A profissional entrará em contato pelo WhatsApp para confirmar.";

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

  // Flag desligada (padrão) = fluxo atual, sem oferta nem sheet de Pix.
  // Com Pix: a reserva já foi confirmada pelo clique em pagar antecipado;
  // aqui fica só o aviso com botão para reabrir o sheet.
  if (isPixEnabled() && options.pixIntent && apiResult?.eventId) {
    addPixReopenNote(card, booking, apiResult);
  } else if (!options.pixIntent) {
    stopPixTimers();
  }
  if (CONFIG.CARD_TRANSPARENT_ENABLED && options.cardIntent && apiResult?.eventId) {
    addCardReopenNote(card, booking, apiResult);
  } else if (!options.cardIntent) {
    stopCardTimers();
  }
  if (isGooglePayConfigured() && options.googlePayIntent && apiResult?.eventId) {
    addGooglePayReopenNote(card, booking, apiResult);
  } else if (!options.googlePayIntent) {
    stopGooglePayTimers();
  }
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
  renderPixOffer(state.selectedProc);
}

function renderBookingReview(booking) {
  const sensitivityLabels = { no: "Não", yes: "Sim" };
  const rows = [
    ["Procedimento", booking.proc.name], ["Data", booking.dayLabel],
    ["Horário", booking.time], ["Duração", booking.proc.durationLabel],
    ["Valor", formatBRL(booking.proc.price)], ["Endereço", CONFIG.STUDIO_ADDRESS],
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
  let message = "";

  if (fieldName === "clientName" && nameInput.value.trim().length < 3) {
    message = "Informe seu nome completo (mínimo de 3 caracteres).";
  } else if (fieldName === "clientPhone") {
    const rawDigits = (phoneInput.value || "").replace(/\D/g, "");
    const digits = rawDigits.length === 13 && rawDigits.startsWith("55")
      ? rawDigits.slice(2)
      : rawDigits;
    if (!/^(?:11|12|13|14|15|16|17|18|19|21|22|24|27|28|31|32|33|34|35|37|38|41|42|43|44|45|46|47|48|49|51|53|54|55|61|62|63|64|65|66|67|68|69|71|73|74|75|77|79|81|82|83|84|85|86|87|88|89|91|92|93|94|95|96|97|98|99)9\d{8}$/.test(digits)) {
      message = "Informe um celular brasileiro válido com DDD (ex.: (21) 99999-9999).";
    }
  }

  const input = fieldName === "clientName" ? nameInput : phoneInput;
  const error = document.getElementById(`${fieldName}Error`);
  if (input && error && input.dataset.touched === "true") {
    input.setAttribute("aria-invalid", String(Boolean(message)));
    error.textContent = message;
    error.classList.toggle("hidden", !message);
  }
  return !message;
}

function validateContactForm() {
  const fields = ["clientName", "clientPhone"];
  const invalid = fields.filter((fieldName) => {
    const input = document.getElementById(fieldName);
    if (input) input.dataset.touched = "true";
    return !validateContactField(fieldName);
  });
  if (!invalid.length) return true;
  document.getElementById(invalid[0])?.focus();
  return false;
}

async function handleBookingSubmit(event, intent = "salon") {
  event.preventDefault();
  if (bookingSubmissionInFlight) return;

  const errorEl = document.getElementById("formError");
  const clientName = document.getElementById("clientName").value.trim();
  const clientPhone = document.getElementById("clientPhone").value.trim();
  const digits = clientPhone.replace(/\D/g, "");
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
  if (!validateContactForm()) {
    errorEl.textContent = "Revise os campos destacados antes de continuar.";
    errorEl.classList.remove("hidden");
    return;
  }

  errorEl.classList.add("hidden");
  const day = UPCOMING_DAYS[state.selectedDateIdx];
  let pixCredentials = null;
  const advanceIntent = (intent === "pix" && isPixEnabled())
    || (intent === "card" && CONFIG.CARD_TRANSPARENT_ENABLED)
    || (intent === "google_pay" && isGooglePayConfigured());
  if (bookingReviewStage && advanceIntent) {
    const pixEmail = document.getElementById("pixOfferEmail").value.trim();
    const pixTaxId = document.getElementById("pixOfferTaxId").value.replace(/\D/g, "");
    const pixError = document.getElementById("pixOfferError");
    const invalid = !isValidPixEmail(pixEmail)
      ? ["Informe um e-mail válido para o pagamento antecipado.", "pixOfferEmail"]
      : !isValidPixCpf(pixTaxId)
        ? ["Informe um CPF válido para o pagamento antecipado.", "pixOfferTaxId"]
        : null;
    if (invalid) {
      pixError.textContent = invalid[0];
      pixError.classList.remove("hidden");
      document.getElementById(invalid[1]).focus();
      return;
    }
    pixError.classList.add("hidden");
    pixCredentials = { clientEmail: pixEmail, clientTaxId: pixTaxId };
  }
  if (!bookingReviewStage) {
    renderBookingReview({ proc: state.selectedProc, dayLabel: day.weekday + ", " + day.dayMonth, time: state.selectedTime, intake });
    setBookingReviewStage(true);
    return;
  }
  const attemptKey = JSON.stringify([
    intent,
    state.selectedProc.id,
    day.iso,
    state.selectedTime,
    clientName,
    digits,
    JSON.stringify(intake)
  ]);
  if (confirmedBookingAttemptKey === attemptKey) return;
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
    intake,
    paymentIntent: intent === "pix" && isPixEnabled()
      ? (pixProvider() === "mercadopago" ? "mercadopago_pix_advance" : "pix_advance")
      : intent === "card" && CONFIG.CARD_TRANSPARENT_ENABLED
        ? "card_advance"
        : intent === "google_pay" && isGooglePayConfigured()
          ? "google_pay_advance"
          : "salon"
  };

  const submitBtn = document.getElementById("confirmBookingBtn");
  const payBtn = document.getElementById("payAdvanceBtn");
  const cardBtn = document.getElementById("payCardBtn");
  const googlePayBtn = document.getElementById("payGooglePayBtn");
  bookingSubmissionInFlight = true;
  if (submitBtn) submitBtn.disabled = true;
  if (payBtn) payBtn.disabled = true;
  if (cardBtn) cardBtn.disabled = true;
  if (googlePayBtn) googlePayBtn.disabled = true;
  let apiResult;
  try {
    apiResult = await syncToGoogleCalendarAPI(booking);
  } finally {
    bookingSubmissionInFlight = false;
    if (submitBtn) submitBtn.disabled = state.availabilityStatus !== "ready";
    if (payBtn) payBtn.disabled = false;
    if (cardBtn) cardBtn.disabled = false;
    if (googlePayBtn) googlePayBtn.disabled = false;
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
  confirmedBookingAttemptKey = attemptKey;
  state.bookings.push(booking);

  try {
    const persistedBooking = { ...booking, intake: undefined };
    localStorage.setItem("atelier_cilios_last_booking", JSON.stringify(persistedBooking));
  } catch {
    // O navegador pode bloquear o armazenamento local.
  }

  const gcalUrl = buildGoogleCalendarLink(booking);
  closeBookingModal();
  const pixIntent = intent === "pix" && isPixEnabled() && Boolean(apiResult?.eventId);
  const cardIntent = intent === "card" && CONFIG.CARD_TRANSPARENT_ENABLED && Boolean(apiResult?.eventId);
  const googlePayIntent = intent === "google_pay" && isGooglePayConfigured() && Boolean(apiResult?.eventId);
  renderLastBooking(booking, gcalUrl, apiResult, { pixIntent, cardIntent, googlePayIntent });
  showToast("Agendamento registrado! A profissional confirmará pelo WhatsApp.");
  document.getElementById("meusAgendamentos").scrollIntoView({ behavior: "smooth" });
  if (pixIntent) {
    // A reserva já está confirmada/bloqueada; o sheet só mostra o Pix.
    openPixSheet(booking, apiResult, null, {
      autoGenerate: true,
      clientEmail: pixCredentials?.clientEmail || "",
      clientTaxId: pixCredentials?.clientTaxId || "",
    });
  }
  if (cardIntent) {
    // Idem cartão: reserva confirmada; o sheet só coleta/criptografa.
    openCardSheet(booking, apiResult, null, {
      clientEmail: pixCredentials?.clientEmail || "",
      clientTaxId: pixCredentials?.clientTaxId || "",
    });
  }
  if (googlePayIntent) {
    // Idem Google Pay: reserva confirmada; o sheet só abre o botão oficial.
    openGooglePaySheet(booking, apiResult, null, {
      clientEmail: pixCredentials?.clientEmail || "",
      clientTaxId: pixCredentials?.clientTaxId || "",
    });
  }

}

document.addEventListener("DOMContentLoaded", () => {
  renderCatalog();
  // Catálogo dinâmico (#67): renderiza já com o estático e atualiza
  // preço/promoção/disponibilidade quando o backend responde.
  fetchCatalog().then((remote) => {
    if (!remote || !applyRemoteCatalog(remote)) return;
    renderCatalog();
    const selected = state.selectedProc
      ? PROCEDURES.find((item) => item.id === state.selectedProc.id)
      : null;
    if (selected) {
      state.selectedProc = selected;
      const title = document.getElementById("modalTitle");
      if (title) title.textContent = selected.name;
      const nameEl = document.getElementById("modalProcName");
      if (nameEl) nameEl.textContent = selected.name;
      const metaEl = document.getElementById("modalProcMeta");
      if (metaEl) metaEl.textContent = "Duração estimada: " + selected.durationLabel;
      const priceEl = document.getElementById("modalProcPrice");
      if (priceEl) priceEl.textContent = formatBRL(selected.price);
      if (activeModalId === "bookingModal") renderSlots();
      if (selected.available === false) {
        showToast("Este procedimento ficou indisponível no momento. Escolha outro, por favor.");
      }
    }
  });
  restorePixPaymentSection();
  restoreCardPaymentSection();
  restoreGooglePayPaymentSection();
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

  ["clientName", "clientPhone"].forEach((fieldName) => {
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

  document.getElementById("closeModalBtn").addEventListener("click", closeBookingModal);
  document.getElementById("cancelModalBtn").addEventListener("click", closeBookingModal);
  document.getElementById("bookingModal").addEventListener("click", (event) => {
    if (event.target.id === "bookingModal") closeBookingModal();
  });

  document.getElementById("bookingForm").addEventListener("submit", (event) => {
    const fromPixField = ["pixOfferEmail", "pixOfferTaxId"].includes(document.activeElement?.id);
    const advanceMethod = isPixEnabled() ? "pix"
      : CONFIG.CARD_TRANSPARENT_ENABLED ? "card"
        : isGooglePayConfigured() ? "google_pay" : "salon";
    handleBookingSubmit(event, fromPixField && bookingReviewStage ? advanceMethod : "salon");
  });
  document.getElementById("payAdvanceBtn")?.addEventListener("click", (event) => handleBookingSubmit(event, "pix"));
  document.getElementById("payCardBtn")?.addEventListener("click", (event) => handleBookingSubmit(event, "card"));
  document.getElementById("payGooglePayBtn")?.addEventListener("click", (event) => handleBookingSubmit(event, "google_pay"));
  document.getElementById("closeGooglePaySheetBtn")?.addEventListener("click", closeGooglePaySheet);
  document.getElementById("googlePaySheetModal")?.addEventListener("click", (event) => {
    if (event.target.id === "googlePaySheetModal") closeGooglePaySheet();
  });
  document.getElementById("closeCardSheetBtn")?.addEventListener("click", closeCardSheet);
  document.getElementById("cardSheetModal")?.addEventListener("click", (event) => {
    if (event.target.id === "cardSheetModal") closeCardSheet();
  });
  document.getElementById("pixOfferTaxId")?.addEventListener("input", (event) => {
    event.currentTarget.value = maskPixCpf(event.currentTarget.value);
  });
  document.getElementById("closePixSheetBtn")?.addEventListener("click", closePixSheet);
  document.getElementById("pixSheetModal")?.addEventListener("click", (event) => {
    if (event.target.id === "pixSheetModal") closePixSheet();
  });
  document.getElementById("reviewBackBtn")?.addEventListener("click", () => setBookingReviewStage(false));

  document.addEventListener("keydown", (event) => {
    if (!activeModalId) return;
    if (event.key === "Escape") {
      event.preventDefault();
      // Mesmo caminho do botão/backdrop do sheet: atualiza o aviso de
      // reabertura e foca #pixReopenBtn, em vez de só restaurar o foco.
      if (activeModalId === "pixSheetModal") closePixSheet();
      else if (activeModalId === "cardSheetModal") closeCardSheet();
      else if (activeModalId === "googlePaySheetModal") closeGooglePaySheet();
      else closeActiveModal();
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
