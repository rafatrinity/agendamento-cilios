import { CONFIG, PROCEDURES, BASE_SLOTS, UPCOMING_DAYS, formatBRL, getSlotUnavailableReason, getEffectiveDurationMin, getEffectivePrice, getRemovalAddon, applyRemoteCatalog } from "./data.js";
import { state } from "./state.js";
import { findNextAvailableSlot as searchAvailableSlot } from "./availability.js";
import { showToast, maskPhone } from "./ui.js";
import { fetchProBusyIntervals, hasBusyOverlap, buildGoogleCalendarLink, syncToGoogleCalendarAPI, createPixOrder, fetchPixOrderStatus, createCardOrder, fetchCardOrderStatus, createGooglePayOrder, fetchGooglePayOrderStatus, fetchCatalog } from "./api.js";
import { updateGoogleUI, connectGoogleAccount, disconnectGoogleAccount } from "./auth.js";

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
  "remocao": {
    volumeLevel: 0,
    volumeLabel: "Remoção",
    retention: "Sessão única",
    indication: "Para quem deseja remover extensões atuais com cuidado e preservar os fios naturais.",
    maintenance: "Procedimento avulso, agendável sozinho pelo mesmo fluxo com 5% de desconto no Pix."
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

const STUDIO_WHATSAPP_NUMBER = "5521973844875";

let recommendedProcedureId = null;
let bookingReviewStage = false;
let bookingContactStage = false;
let bookingCareStage = false;
let selectedPaymentMethod = "salon";
let lastReviewBooking = null;

function getClientBookingSection() {
  return document.getElementById("seuAgendamento") || document.getElementById("meusAgendamentos");
}

function isRemovalOnlyProc(proc = state.selectedProc) {
  const identity = `${proc?.id || ""} ${proc?.name || ""}`;
  return /remo[cç][aã]o/i.test(identity);
}

function getPaymentMethodAmount(effectivePrice, method = selectedPaymentMethod) {
  const base = Number(effectivePrice) || 0;
  return method === "pix" ? discountedAmountCents(base) / 100 : base;
}

function getDefaultPaymentMethod() {
  return isPixEnabled() ? "pix" : "salon";
}
let catalogTab = "colocacao";
let catalogSelectedId = null;
let waitlistProcId = null;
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
  if (!pct) return `<strong class="catalog-v1-price">${formatBRL(proc.price)}</strong>`;
  return `<span class="catalog-v1-price-group"><strong class="catalog-v1-price">${formatBRL(proc.price)}</strong> <s class="catalog-v1-price-original" aria-label="Preço original ${formatBRL(proc.originalPrice)}">${formatBRL(proc.originalPrice)}</s> <span class="catalog-v1-discount">-${pct}%</span></span>`;
}

function sortByOrder(list) {
  return [...list].sort((a, b) => {
    const orderA = Number.isInteger(a.sortOrder) ? a.sortOrder : Number.MAX_SAFE_INTEGER;
    const orderB = Number.isInteger(b.sortOrder) ? b.sortOrder : Number.MAX_SAFE_INTEGER;
    if (orderA !== orderB) return orderA - orderB;
    return String(a.id).localeCompare(String(b.id));
  });
}

function isValidWaitlistPhone(value) {
  const rawDigits = String(value || "").replace(/\D/g, "");
  const digits = rawDigits.length === 13 && rawDigits.startsWith("55")
    ? rawDigits.slice(2)
    : rawDigits;
  return /^(?:11|12|13|14|15|16|17|18|19|21|22|24|27|28|31|32|33|34|35|37|38|41|42|43|44|45|46|47|48|49|51|53|54|55|61|62|63|64|65|66|67|68|69|71|73|74|75|77|79|81|82|83|84|85|86|87|88|89|91|92|93|94|95|96|97|98|99)9\d{8}$/.test(digits);
}

function buildWaitlistWhatsAppUrl(proc, phone) {
  const message = `Olá! Gostaria de entrar na lista de espera para ${proc.name}. Meu WhatsApp para aviso é ${phone}.`;
  return `https://wa.me/${STUDIO_WHATSAPP_NUMBER}?text=${encodeURIComponent(message)}`;
}

function catalogMediaHtml(proc) {
  const isDataUri = typeof proc.image === "string" && proc.image.startsWith("data:");
  if (!proc.image || isDataUri) {
    return `
      <div class="catalog-v1-media is-removal-placeholder" aria-hidden="true">
        <svg viewBox="0 0 64 64" fill="none" focusable="false">
          <path d="M14 35c6-8 12-12 18-12s12 4 18 12" stroke="#8C4F40" stroke-width="2.6" stroke-linecap="round"/>
          <path d="M22 34l-3-6M29 29l-1.5-6M36 28.5l.8-6M43 31l3-5.5" stroke="#9E7B4F" stroke-width="2.2" stroke-linecap="round"/>
          <path d="M22 44h20" stroke="#A66353" stroke-width="2" stroke-linecap="round" opacity="0.65"/>
        </svg>
      </div>
    `;
  }
  const baseSrc = escapeHtml(proc.image).replace(/\.jpg$/i, "");
  return `
    <div class="catalog-v1-media">
      <picture>
        <source type="image/webp" srcset="${baseSrc}-400.webp 400w, ${baseSrc}-800.webp 800w, ${baseSrc}-1152.webp 1152w" sizes="(max-width: 520px) 84px, 96px" />
        <img src="${escapeHtml(proc.image)}" width="864" height="1152" alt="${escapeHtml(proc.name)}" loading="lazy" />
      </picture>
    </div>
  `;
}

function ensureValidCatalogSelection() {
  const selected = catalogSelectedId
    ? PROCEDURES.find((item) => item.id === catalogSelectedId && item.available !== false)
    : null;
  if (selected) return selected;
  const firstAvailable = sortByOrder(PROCEDURES.filter((item) =>
    catalogTab === "manutencao" ? item.category === "manutencao" : item.category !== "manutencao"
  )).find((item) => item.available !== false)
    || sortByOrder(PROCEDURES).find((item) => item.available !== false)
    || null;
  catalogSelectedId = firstAvailable ? firstAvailable.id : null;
  return firstAvailable;
}

function updateCatalogBottomBar() {
  const bar = document.getElementById("catalogBottomBar");
  if (!bar) return;
  const selected = ensureValidCatalogSelection();
  if (!selected) {
    bar.classList.add("hidden");
    return;
  }
  const nameEl = document.getElementById("catalogBottomName");
  const metaEl = document.getElementById("catalogBottomMeta");
  const continueBtn = document.getElementById("catalogContinueBtn");
  if (nameEl) nameEl.textContent = selected.name;
  if (metaEl) metaEl.textContent = `${formatBRL(selected.price)} · ${selected.durationLabel}`;
  if (continueBtn) continueBtn.dataset.procId = selected.id;
  bar.classList.remove("hidden");
}

function updateCatalogTabs() {
  const isManutencao = catalogTab === "manutencao";
  const colocacaoTab = document.getElementById("catalogTabColocacao");
  const manutencaoTab = document.getElementById("catalogTabManutencao");
  const grid = document.getElementById("procedureGrid");
  const note = document.getElementById("catalogMaintenanceNote");
  if (colocacaoTab) {
    colocacaoTab.setAttribute("aria-selected", String(!isManutencao));
    colocacaoTab.tabIndex = isManutencao ? -1 : 0;
  }
  if (manutencaoTab) {
    manutencaoTab.setAttribute("aria-selected", String(isManutencao));
    manutencaoTab.tabIndex = isManutencao ? 0 : -1;
  }
  if (grid) {
    grid.setAttribute("aria-labelledby", isManutencao ? "catalogTabManutencao" : "catalogTabColocacao");
  }
  if (note) note.classList.toggle("hidden", !isManutencao);
}

function renderCatalog({ focusProcId = null } = {}) {
  const grid = document.getElementById("procedureGrid");
  if (!grid) return;

  updateCatalogTabs();
  const filtered = PROCEDURES.filter((proc) =>
    catalogTab === "manutencao" ? proc.category === "manutencao" : proc.category !== "manutencao"
  );
  // Ordenação explícita por sortOrder: nunca empurra indisponíveis quebrando a ordem.
  const list = sortByOrder(filtered);
  const selected = ensureValidCatalogSelection();

  grid.innerHTML = list.map((proc) => {
    const isAvailable = proc.available !== false;
    const isSelected = isAvailable && selected?.id === proc.id;
    const isRecommended = isAvailable && recommendedProcedureId === proc.id;

    return `
      <article class="catalog-v1-card ${isSelected ? "is-selected" : ""} ${isAvailable ? "" : "is-unavailable"}" data-proc-card="${escapeHtml(proc.id)}" data-available="${String(isAvailable)}" tabindex="0" role="button" ${isAvailable ? `aria-pressed="${String(isSelected)}"` : ""} aria-label="${escapeHtml(proc.name)}${isAvailable ? (isSelected ? ", selecionado" : ", ver detalhes do procedimento") : ", indisponível; abrir lista de espera"}">
        ${catalogMediaHtml(proc)}
        <div class="catalog-v1-content">
          <div class="catalog-v1-badges">
            ${isAvailable
              ? `<span class="catalog-v1-badge">${escapeHtml(proc.badge)}</span>`
              : `<span class="catalog-v1-badge catalog-v1-badge--unavailable">Indisponível</span>`}
            ${isRecommended ? `<span class="catalog-v1-badge catalog-v1-badge--recommended">✦ Ideal para você</span>` : ""}
            <span class="catalog-v1-duration"><span aria-hidden="true">◷</span> ${escapeHtml(proc.durationLabel)}</span>
          </div>
          <div class="catalog-v1-copy">
            <h3 class="catalog-v1-title">${escapeHtml(proc.name)}</h3>
            <p class="catalog-v1-desc">${escapeHtml(proc.description)}</p>
          </div>
          <div class="catalog-v1-meta-row">
            ${isAvailable ? priceHtml(proc) : `<strong class="catalog-v1-price">${formatBRL(proc.price)}</strong>`}
          </div>

        </div>
      </article>
    `;
  }).join("");

  updateCatalogBottomBar();
  if (focusProcId) {
    document.querySelector(`[data-proc-card="${CSS.escape(focusProcId)}"]`)?.focus();
  }
}

function renderDates() {
  const strip = document.getElementById("dateStrip");
  if (!strip) return;
  strip.innerHTML = UPCOMING_DAYS.map((day, idx) => {
    const closed = day.isSunday;
    const selected = idx === state.selectedDateIdx;
    return `
      <button class="date-chip ${selected ? "active" : ""} ${closed ? "is-closed" : ""}" type="button" data-date-idx="${idx}" aria-pressed="${selected}" aria-disabled="${closed}" aria-label="${day.fullLabel}${closed ? ", fechado" : ""}" ${closed ? "disabled" : ""}>
        <span>${day.weekday}</span>
        <strong>${day.dayMonth}</strong>
        ${closed ? '<small>Fechado</small>' : ""}
      </button>
    `;
  }).join("");

  const range = document.getElementById("calendarRange");
  if (range && UPCOMING_DAYS.length) {
    range.textContent = `${UPCOMING_DAYS[0].dayMonth} a ${UPCOMING_DAYS.at(-1).dayMonth} · próximos ${CONFIG.BOOKING_WINDOW_DAYS} dias`;
  }
  updateCalendarNav();
  updateScheduleStickyBar();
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

function getSelectedRemoval() {
  return document.querySelector('input[name="intakeRemoval"]:checked')?.value || "no";
}

function getSelectedDuration(proc = state.selectedProc) {
  return getEffectiveDurationMin(proc, getSelectedRemoval());
}

function formatTimeFromMinutes(minutes) {
  const safeMinutes = Math.max(0, Number(minutes) || 0);
  return `${String(Math.floor(safeMinutes / 60)).padStart(2, "0")}:${String(safeMinutes % 60).padStart(2, "0")}`;
}

function updateScheduleStickyBar() {
  const bar = document.getElementById("scheduleStickyBar");
  const continueButton = document.getElementById("scheduleContinueBtn");
  if (!bar || !continueButton) return;
  const day = UPCOMING_DAYS[state.selectedDateIdx];
  const time = state.selectedTime;
  const proc = state.selectedProc;
  const valid = Boolean(proc && day && !day.isSunday && time && state.availabilityStatus === "ready");
  const procedure = document.getElementById("scheduleStickyProcedure");
  const date = document.getElementById("scheduleStickyDate");
  const selectedTime = document.getElementById("scheduleStickyTime");
  if (procedure) procedure.textContent = proc?.name || "";
  if (date) date.textContent = day ? `${day.weekday}, ${day.dayMonth}` : "Escolha uma data";
  if (selectedTime) {
    if (valid) {
      const [hour, minute] = time.split(":").map(Number);
      const end = formatTimeFromMinutes(hour * 60 + minute + getSelectedDuration(proc));
      selectedTime.textContent = `${time}–${end} · você sai às ${end}`;
    } else {
      selectedTime.textContent = day?.isSunday ? "Domingo · fechado" : "Escolha um horário disponível";
    }
  }
  continueButton.disabled = !valid;
  continueButton.setAttribute("aria-disabled", String(!valid));
  bar.classList.toggle("has-selection", valid);
}

function firstBookableDayIndex() {
  const index = UPCOMING_DAYS.findIndex((day) => !day.isSunday);
  return index < 0 ? 0 : index;
}

async function handleFindNextAvailableSlot() {
  const button = document.getElementById("nextAvailableBtn");
  const proc = state.selectedProc;
  if (!button || !proc || button.disabled) return;

  const searchId = ++nextAvailableSearchId;
  const durationMin = getSelectedDuration(proc);
  button.disabled = true;
  button.textContent = "Procurando...";
  setNextAvailableStatus("Consultando a agenda nos próximos 30 dias...");

  try {
    const result = await searchAvailableSlot({
      days: UPCOMING_DAYS,
      slots: BASE_SLOTS,
      durationMin,
      getBusyIntervals: fetchProBusyIntervals,
      nowMs: Date.now(),
      maxDays: 30,
      localBookings: state.bookings,
      isCurrent: () => searchId === nextAvailableSearchId && state.selectedProc === proc
    });
    if (result.status === "cancelled" || searchId !== nextAvailableSearchId || state.selectedProc !== proc) return;

    if (result.status === "unavailable") {
      setNextAvailableStatus("Não foi possível concluir a busca na agenda. Tente novamente em alguns instantes.");
      return;
    }
    if (result.status !== "found" || !result.slot) {
      setNextAvailableStatus("Não há horários disponíveis nos próximos 30 dias para este procedimento. Tente novamente mais tarde ou fale com o estúdio pelos canais oficiais.");
      return;
    }

    const idx = UPCOMING_DAYS.findIndex((day) => day.iso === result.slot.dateIso);
    if (idx < 0) return;
    state.selectedDateIdx = idx;
    state.selectedTime = result.slot.time;
    renderDates();
    document.querySelector(`[data-date-idx="${idx}"]`)?.scrollIntoView({
      behavior: "smooth",
      block: "nearest",
      inline: "center"
    });
    await renderSlots();
    if (searchId !== nextAvailableSearchId || state.selectedProc !== proc) return;
    updateScheduleStickyBar();
    setNextAvailableStatus(`Próximo horário disponível: ${result.slot.day.fullLabel}, às ${result.slot.time}.`);
  } catch {
    if (searchId === nextAvailableSearchId) {
      setNextAvailableStatus("Não foi possível concluir a busca na agenda. Tente novamente em alguns instantes.");
    }
  } finally {
    if (searchId === nextAvailableSearchId) {
      button.disabled = false;
      button.textContent = "Ver próximo dia com vaga";
    }
  }
}

let availabilityRequestId = 0;
let pendingBookingRequest = null;

function setAvailabilityStatus(status) {
  state.availabilityStatus = status;
  const submitBtn = document.getElementById("confirmBookingBtn");
  if (submitBtn) submitBtn.disabled = status !== "ready" || !state.selectedTime;
  updateScheduleStickyBar();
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
  const durationMin = state.selectedProc ? getSelectedDuration(state.selectedProc) : 90;

  if (!day || day.isSunday) {
    state.selectedTime = null;
    setAvailabilityStatus("ready");
    grid.innerHTML = `
      <div class="slot-empty slot-empty-closed">
        <strong>Domingo é dia de descanso.</strong>
        <p>O estúdio não realiza atendimentos aos domingos. Escolha outro dia para consultar a agenda.</p>
        <a class="btn btn-secondary slot-whatsapp-link" href="https://wa.me/5521973844875?text=Ol%C3%A1%2C%20Amanda!%20Gostaria%20de%20consultar%20um%20hor%C3%A1rio%20para%20meu%20procedimento." target="_blank" rel="noopener noreferrer">Falar com a Amanda</a>
      </div>
    `;
    updateScheduleStickyBar();
    return;
  }

  if (!CONFIG.FREEBUSY_API_URL) {
    renderAvailabilityError(grid);
    return;
  }

  setAvailabilityStatus("loading");
  grid.innerHTML = '<div class="slot-loading" role="status"><span class="schedule-skeleton"></span><span class="schedule-skeleton"></span><span class="schedule-skeleton"></span><span class="schedule-skeleton"></span><span class="schedule-skeleton"></span><span class="schedule-skeleton"></span><p>Consultando a agenda da profissional…</p></div>';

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
    closed: "Fechado",
    closing: "Fora do horário",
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
    grid.insertAdjacentHTML("beforeend", `
      <div class="slot-empty" role="status">
        <strong>Não encontramos horários livres neste dia.</strong>
        <p>Consulte o próximo dia com vaga ou fale diretamente com a Amanda.</p>
        <a class="btn btn-secondary slot-whatsapp-link" href="https://wa.me/5521973844875?text=Ol%C3%A1%2C%20Amanda!%20Gostaria%20de%20consultar%20um%20hor%C3%A1rio%20para%20meu%20procedimento." target="_blank" rel="noopener noreferrer">Falar com a Amanda</a>
      </div>
    `);
    setNextAvailableStatus("Nenhum horário disponível nesta data.");
  } else if (document.getElementById("nextAvailableStatus")?.textContent.startsWith("Nenhum horário disponível nesta data.")) {
    setNextAvailableStatus("");
  }

  setAvailabilityStatus("ready");
  applyTimelineLayout();
  updateScheduleStickyBar();
}

function chooseRecommendation(procId) {
  const proc = PROCEDURES.find((item) => item.id === procId && item.category !== "manutencao");
  if (!proc || proc.available === false) return;

  catalogTab = "colocacao";
  catalogSelectedId = procId;
  recommendedProcedureId = procId;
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

const bottomSheetSwipeResetters = new WeakMap();

function resetBottomSheetSwipe(modal) {
  const sheet = modal?.querySelector(".waitlist-sheet-card, .details-v1-sheet");
  if (sheet) bottomSheetSwipeResetters.get(sheet)?.();
}

function bindBottomSheetSwipe(sheet, onClose, scrollArea = sheet) {
  if (!sheet) return () => {};
  if (sheet.dataset.swipeBound === "true") return bottomSheetSwipeResetters.get(sheet) || (() => {});
  sheet.dataset.swipeBound = "true";
  const scrollContainer = scrollArea || sheet;
  const interactiveTargetSelector = "input, button, select, textarea, a[href], [contenteditable='true'], [role='button'], [role='link']";
  let startY = null;
  let startOnHandle = false;
  let lastY = 0;
  let lastMoveAt = 0;
  let lastMoveY = 0;
  let recentDownwardVelocity = 0;
  let finishTimer = null;
  let settleTimer = null;
  let transitionEndHandler = null;
  const prefersReducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
  const clearTimers = () => {
    if (finishTimer !== null) window.clearTimeout(finishTimer);
    if (settleTimer !== null) window.clearTimeout(settleTimer);
    finishTimer = null;
    settleTimer = null;
  };
  const reset = () => {
    clearTimers();
    if (transitionEndHandler) {
      sheet.removeEventListener("transitionend", transitionEndHandler);
      transitionEndHandler = null;
    }
    startY = null;
    startOnHandle = false;
    recentDownwardVelocity = 0;
    sheet.classList.remove("is-dragging", "is-closing");
    sheet.style.removeProperty("transition");
    sheet.style.removeProperty("transform");
  };
  bottomSheetSwipeResetters.set(sheet, reset);
  sheet.addEventListener("touchstart", (event) => {
    if (event.touches.length !== 1 || prefersReducedMotion() || sheet.classList.contains("is-closing")) return;
    const target = event.target instanceof Element ? event.target : null;
    const onHandle = Boolean(target?.closest(".details-v1-handle, .pix-sheet-handle"));
    if (!onHandle && target?.closest(interactiveTargetSelector)) return;
    if (!onHandle && scrollContainer.scrollTop > 0) return;
    clearTimers();
    startOnHandle = onHandle;
    startY = lastY = event.touches[0].clientY;
    lastMoveAt = performance.now();
    lastMoveY = startY;
    recentDownwardVelocity = 0;
  }, { passive: true });
  sheet.addEventListener("touchmove", (event) => {
    if (startY === null || event.touches.length !== 1) return;
    if (scrollContainer.scrollTop > 0 && !startOnHandle) {
      reset();
      return;
    }
    const currentY = event.touches[0].clientY;
    const deltaY = Math.max(0, currentY - startY);
    const now = performance.now();
    const moveDeltaY = currentY - lastMoveY;
    const moveDuration = Math.max(1, now - lastMoveAt);
    recentDownwardVelocity = moveDeltaY > 0 ? moveDeltaY / moveDuration : 0;
    lastMoveY = currentY;
    lastMoveAt = now;
    lastY = currentY;
    if (!deltaY && !sheet.classList.contains("is-dragging")) return;
    sheet.style.animation = "none";
    sheet.classList.add("is-dragging");
    sheet.style.transform = `translate3d(0, ${deltaY}px, 0)`;
    if (event.cancelable) event.preventDefault();
  }, { passive: false });
  const finish = () => {
    if (startY === null) return;
    if (!sheet.classList.contains("is-dragging")) {
      reset();
      return;
    }
    const deltaY = Math.max(0, lastY - startY);
    const velocity = performance.now() - lastMoveAt <= 100 ? recentDownwardVelocity : 0;
    const shouldClose = deltaY > sheet.getBoundingClientRect().height * 0.22 || (deltaY > 35 && velocity > 0.55);
    if (shouldClose) {
      if (prefersReducedMotion()) {
        reset();
        onClose();
        return;
      }
      sheet.classList.remove("is-dragging");
      sheet.classList.add("is-closing");
      sheet.style.transition = "transform 300ms cubic-bezier(.22, 1, .36, 1)";
      sheet.style.transform = "translate3d(0, 100%, 0)";
      let completed = false;
      const complete = () => {
        if (completed) return;
        completed = true;
        sheet.removeEventListener("transitionend", done);
        transitionEndHandler = null;
        reset();
        onClose();
      };
      const done = (event) => {
        if (event.target === sheet && event.propertyName === "transform") complete();
      };
      transitionEndHandler = done;
      sheet.addEventListener("transitionend", done);
      finishTimer = window.setTimeout(complete, 360);
    } else {
      sheet.classList.remove("is-dragging");
      sheet.style.transition = "transform 220ms cubic-bezier(.22, 1, .36, 1)";
      sheet.style.transform = "translate3d(0, 0, 0)";
      settleTimer = window.setTimeout(reset, 240);
    }
  };
  sheet.addEventListener("touchend", finish, { passive: true });
  sheet.addEventListener("touchcancel", reset, { passive: true });
  return reset;
}
function showModal(modalId) {
  const modal = document.getElementById(modalId);
  if (!modal) return;
  if (!activeModalId) modalReturnFocus = document.activeElement;
  if (activeModalId && activeModalId !== modalId) {
    const previousModal = document.getElementById(activeModalId);
    resetBottomSheetSwipe(previousModal);
    previousModal?.classList.add("hidden");
  }
  resetBottomSheetSwipe(modal);
  activeModalId = modalId;
  modal.querySelector(".waitlist-sheet-card, .details-v1-sheet")?.style.removeProperty("animation");
  modal.classList.remove("hidden");
  document.getElementById("consultFloatingWidget")?.classList.add("is-modal-open");
  const scrollContainer = modalId === "procedureDetailsModal"
    ? modal.querySelector(".details-v1-sheet")
    : modal.querySelector(".modal-body");
  if (scrollContainer) scrollContainer.scrollTop = 0;
  const initialFocus = modal.querySelector("[data-modal-initial-focus]") || modal.querySelector(".modal-header .icon-close") || modal.querySelector(MODAL_FOCUSABLE_SELECTOR);
  requestAnimationFrame(() => initialFocus?.focus());
}

function closeActiveModal(expectedModalId = null) {
  if (!activeModalId || (expectedModalId && activeModalId !== expectedModalId)) return;
  const modal = document.getElementById(activeModalId);
  resetBottomSheetSwipe(modal);
  modal?.classList.add("hidden");
  activeModalId = null;
  const anotherModalIsOpen = ["procedureDetailsModal", "bookingModal", "pixSheetModal", "cardSheetModal", "googlePaySheetModal", "paidSuccessModal"].some((id) => !document.getElementById(id)?.classList.contains("hidden"));
  if (!anotherModalIsOpen) document.getElementById("consultFloatingWidget")?.classList.remove("is-modal-open");
  const target = modalReturnFocus;
  modalReturnFocus = null;
  if (target?.isConnected && !target.closest(".hidden")) requestAnimationFrame(() => target.focus());
}

function validateWaitlistPhoneField() {
  const input = document.getElementById("waitlistPhone");
  const error = document.getElementById("waitlistPhoneError");
  if (!input || !error) return false;
  const message = isValidWaitlistPhone(input.value)
    ? ""
    : "Informe um celular brasileiro válido com DDD (ex.: (21) 99999-9999).";
  if (input.dataset.touched === "true") {
    input.setAttribute("aria-invalid", String(Boolean(message)));
    error.textContent = message;
    error.classList.toggle("hidden", !message);
  }
  return !message;
}

function openWaitlistSheet(procId) {
  const proc = PROCEDURES.find((item) => item.id === procId);
  if (!proc) return;
  waitlistProcId = proc.id;
  const nameEl = document.getElementById("waitlistProcName");
  const metaEl = document.getElementById("waitlistProcMeta");
  const phoneInput = document.getElementById("waitlistPhone");
  const phoneError = document.getElementById("waitlistPhoneError");
  if (nameEl) nameEl.textContent = proc.name;
  if (metaEl) metaEl.textContent = `${formatBRL(proc.price)} · ${proc.durationLabel} · Indisponível no momento`;
  if (phoneInput) {
    phoneInput.value = "";
    phoneInput.dataset.touched = "false";
    phoneInput.removeAttribute("aria-invalid");
  }
  if (phoneError) {
    phoneError.textContent = "";
    phoneError.classList.add("hidden");
  }
  showModal("waitlistSheetModal");
}

function closeWaitlistSheet() {
  waitlistProcId = null;
  closeActiveModal("waitlistSheetModal");
}

function handleWaitlistSubmit(event) {
  event.preventDefault();
  const proc = PROCEDURES.find((item) => item.id === waitlistProcId);
  const phoneInput = document.getElementById("waitlistPhone");
  if (!proc || !phoneInput) return;
  phoneInput.dataset.touched = "true";
  if (!validateWaitlistPhoneField()) {
    phoneInput.focus();
    return;
  }
  const informedPhone = maskPhone(phoneInput.value);
  const whatsappUrl = buildWaitlistWhatsAppUrl(proc, informedPhone);
  window.open(whatsappUrl, "_blank", "noopener,noreferrer");
  phoneInput.value = "";
  closeWaitlistSheet();
  showToast("Abrimos o WhatsApp do estúdio com sua solicitação. Seu número não foi salvo aqui.");
}

function openDetailsModal(procId) {
  const proc = PROCEDURES.find((item) => item.id === procId);
  if (!proc || proc.available === false) return;

  const presentation = getPresentation(proc);
  const heroImage = document.getElementById("detailsHeroImage");
  if (heroImage) {
    heroImage.src = proc.image || "";
    heroImage.alt = proc.name;
  }

  document.getElementById("detailsBadge").textContent = proc.badge || "PROCEDIMENTO";
  document.getElementById("detailsTitle").textContent = proc.name;
  document.getElementById("detailsDescription").textContent = proc.description;
  document.getElementById("detailsDuration").textContent = proc.durationLabel || "—";

  const retention = presentation.retentionShort
    || String(presentation.retention || "Consulte a profissional").replace(/\s+a\s+/i, "–");
  document.getElementById("detailsRetention").textContent = retention;

  const maintenanceLabel = document.getElementById("detailsMaintenanceLabel");
  const maintenanceValue = document.getElementById("detailsMaintenance");
  const maintenanceProc = findMaintenanceFor(proc);
  if (proc.id === "remocao") {
    maintenanceLabel.textContent = "TIPO";
    maintenanceValue.textContent = "Avulso";
  } else if (proc.category === "manutencao") {
    maintenanceLabel.textContent = "SESSÃO";
    maintenanceValue.textContent = "Retoque";
  } else if (maintenanceProc) {
    maintenanceLabel.textContent = "MANUT. 15–21D";
    maintenanceValue.textContent = formatBRL(maintenanceProc.price);
  } else {
    maintenanceLabel.textContent = "TIPO";
    maintenanceValue.textContent = "Consulte";
  }

  const fallbackHighlights = proc.id === "remocao"
    ? [
      presentation.indication,
      "Remoção cuidadosa para preservar os fios naturais.",
      "Sessão avulsa, sem necessidade de manutenção."
    ]
    : proc.category === "manutencao"
      ? [
        presentation.indication,
        "Recupera o preenchimento e a definição da técnica.",
        "A avaliação considera a retenção dos fios naturais."
      ]
      : [
        presentation.indication,
        "Aplicação individualizada para valorizar o formato dos olhos.",
        "A escolha respeita a leveza e a condição dos fios naturais."
      ];
  const highlightItems = Array.isArray(presentation.highlights) && presentation.highlights.length
    ? presentation.highlights.slice(0, 3)
    : fallbackHighlights.filter(Boolean).slice(0, 3);
  document.getElementById("detailsHighlights").innerHTML = highlightItems.map((item) => `
    <li>
      <svg class="details-v1-check" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <polyline points="20 6 9 17 4 12"/>
      </svg>
      <span>${escapeHtml(item)}</span>
    </li>
  `).join("");

  const originalPrice = document.getElementById("detailsOriginalPrice");
  if (Number(proc.originalPrice) > Number(proc.price)) {
    originalPrice.textContent = `De ${formatBRL(proc.originalPrice)}`;
    originalPrice.classList.remove("hidden");
  } else {
    originalPrice.textContent = "";
    originalPrice.classList.add("hidden");
  }

  document.getElementById("detailsPrice").textContent = formatBRL(proc.price);
  const configuredDiscount = Number(CONFIG.PIX_DISCOUNT_PERCENT);
  const pixPercent = Number.isFinite(configuredDiscount)
    ? Math.max(0, Math.min(100, configuredDiscount))
    : 5;
  const pixPrice = Number((proc.price * (1 - pixPercent / 100)).toFixed(2));
  const pixPill = document.getElementById("detailsPixPill");
  pixPill.textContent = `${formatBRL(pixPrice)} no Pix antecipado (−${pixPercent}%)`;
  pixPill.classList.toggle("hidden", pixPercent <= 0);

  const bookButton = document.getElementById("detailsBookBtn");
  bookButton.dataset.procId = proc.id;
  bookButton.textContent = "Escolher horário";
  showModal("procedureDetailsModal");
}

function closeDetailsModal() { closeActiveModal("procedureDetailsModal"); }

function updateRemovalHelp(proc = state.selectedProc) {
  const help = document.getElementById("intakeRemovalHelp");
  const priceBadge = document.getElementById("intakeRemovalAddonPrice");
  const checkbox = document.getElementById("intakeRemovalCheckbox");
  if (!proc) return;
  const removalOnly = isRemovalOnlyProc(proc);
  const addon = getRemovalAddon(proc, "yes");
  if (checkbox) {
    checkbox.disabled = removalOnly;
    if (removalOnly) checkbox.checked = false;
  }
  if (priceBadge) {
    priceBadge.textContent = removalOnly ? "Já incluída" : `+${formatBRL(addon.price)}`;
  }
  if (help) {
    help.textContent = removalOnly
      ? "A remoção já está incluída no procedimento selecionado."
      : `Adiciona ${addon.durationMin} min e ${formatBRL(addon.price)} ao resumo antes de confirmar.`;
  }
}

function syncModalHeaderSummary(proc = state.selectedProc) {
  if (!proc) return;
  const removal = getSelectedRemoval();
  const effectivePrice = getEffectivePrice(proc, removal);
  const durationMin = getEffectiveDurationMin(proc, removal);
  const durationLabel = `${Math.floor(durationMin / 60)}h${String(durationMin % 60).padStart(2, "0")}`;
  const metaEl = document.getElementById("modalProcMeta");
  const priceEl = document.getElementById("modalProcPrice");
  if (metaEl) metaEl.textContent = `Duração estimada: ${durationLabel}`;
  if (priceEl) priceEl.textContent = formatBRL(effectivePrice);
}

function syncBookingStepProgress() {
  const list = document.getElementById("bookingStepProgress");
  const progressBar = document.getElementById("bookingStepProgressBar");
  if (!list) return;
  const activeStep = bookingReviewStage
    ? "review"
    : bookingContactStage
      ? "contact"
      : bookingCareStage
        ? "care"
        : "date";
  const order = ["date", "care", "contact", "review"];
  const activeIdx = order.indexOf(activeStep);
  const progress = activeIdx / (order.length - 1);
  const progressPercent = Math.round(progress * 100);
  const stepText = `Passo ${activeIdx + 1} de ${order.length}`;

  if (progressBar) {
    progressBar.style.setProperty("--booking-progress", String(progress));
    progressBar.setAttribute("aria-valuenow", String(progressPercent));
    progressBar.setAttribute("aria-valuetext", stepText);
  }

  list.querySelectorAll("li[data-booking-step]").forEach((item) => {
    const idx = order.indexOf(item.dataset.bookingStep);
    item.classList.toggle("is-active", idx === activeIdx);
    item.classList.toggle("is-done", idx < activeIdx);
    const label = activeStep === "review"
      ? "CONFIRMAR"
      : (item.dataset.label || item.textContent).toUpperCase();
    item.textContent = idx === activeIdx
      ? `PASSO ${idx + 1} DE ${order.length} · ${label}`
      : item.dataset.label || item.textContent;
    if (idx === activeIdx) item.setAttribute("aria-current", "step");
    else item.removeAttribute("aria-current");
  });
}

function openBookingModal(procId) {
  const proc = PROCEDURES.find((item) => item.id === procId);
  if (!proc || proc.available === false) return;
  bookingCareStage = false;
  bookingContactStage = false;
  selectedPaymentMethod = getDefaultPaymentMethod();
  lastReviewBooking = null;
  document.getElementById("careRemovalConflictNotice")?.classList.add("hidden");
  setBookingReviewStage(false);
  const previousProc = state.selectedProc;
  const changedProcedure = Boolean(previousProc && previousProc.id !== proc.id);
  const hadPreviousTemporalChoice = state.selectedTime !== null || state.selectedDateIdx !== firstBookableDayIndex();
  state.selectedProc = proc;
  state.selectedDateIdx = firstBookableDayIndex();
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
  document.getElementById("modalThumbWebp").srcset = proc.image.startsWith("data:") ? "" : proc.image.replace(/\.jpg$/i, "-400.webp");
  const removalOnly = isRemovalOnlyProc(proc);
  document.querySelectorAll('input[name="intakeRemoval"]').forEach((input) => {
    input.disabled = removalOnly;
    if (removalOnly) input.checked = input.type === "radio" ? input.value === "no" : false;
  });
  updateRemovalHelp(proc);
  document.getElementById("modalThumb").alt = proc.name;
  document.getElementById("modalProcName").textContent = proc.name;
  syncModalHeaderSummary(proc);
  renderDates();
  updateScheduleStickyBar();
  showModal("bookingModal");
  renderSlots();
}

function closeBookingModal() {
  bookingCareStage = false;
  bookingContactStage = false;
  nextAvailableSearchId += 1;
  pendingBookingRequest = null;
  closeActiveModal("bookingModal");
}

// Pix transparente Mercado Pago (#90), regra definitiva: dados primeiro, mensagem de
// desconto, e clicar em pagar antecipado CONFIRMA o agendamento, bloqueia
// a agenda, avisa a profissional e abre o bottom sheet com QR/copia-e-
// cola. Não pagar nunca cancela nem libera o horário: continua pelo valor
// cheio, como não pago, para conversa no WhatsApp. Cancelamento é só
// manual da profissional na agenda. Sem redirecionamento.
let pixTimers = [];
let pixSheetState = null; // { booking, apiResult, order, finished }

function isPixEnabled() {
  return Boolean(CONFIG.MERCADOPAGO_PIX_ENABLED);
}
let bookingSubmissionInFlight = false;
let confirmedBookingAttemptKey = null;

function stopPixTimers() {
  pixTimers.forEach((timer) => clearInterval(timer));
  pixTimers = [];
}

// Helpers visuais de pagamento e desfechos V1 (#119).
// Todos os desfechos têm saída clara, valores exibidos = cobrados,
// sem botão "Meus agendamentos", sem política 24h inventada e sem
// cancelamento automático.
const AMANDA_WHATSAPP_NUMBER = "5521973844875";

function buildAmandaWhatsAppUrl(message) {
  return `https://wa.me/${AMANDA_WHATSAPP_NUMBER}?text=${encodeURIComponent(message)}`;
}

function goHomeFromSheet(sheetId) {
  if (sheetId === "pixSheetModal") closePixSheet();
  else if (sheetId === "cardSheetModal") closeCardSheet();
  else if (sheetId === "googlePaySheetModal") closeGooglePaySheet();
  else closeActiveModal();
  const homeEl = document.getElementById("inicio");
  if (homeEl?.scrollIntoView) homeEl.scrollIntoView({ behavior: "smooth" });
}

function createOutcomeButton(label, variant, onClick, href = null) {
  if (href) {
    const link = document.createElement("a");
    link.className = `pay-v1-btn pay-v1-btn--${variant}`;
    link.href = href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = label;
    return link;
  }
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `pay-v1-btn pay-v1-btn--${variant}`;
  btn.textContent = label;
  if (typeof onClick === "function") btn.addEventListener("click", onClick);
  return btn;
}

function showPaymentProcessing(section, {
  title = "Processando pagamento",
  subtitle = "Confirmando com segurança junto ao provedor de pagamento.",
  activeStep = 1,
} = {}) {
  section.querySelector(".pay-v1-processing")?.remove();
  const steps = ["Enviado", "Confirmando com o banco", "Reservado"];
  const box = document.createElement("div");
  box.className = "pay-v1-outcome pay-v1-processing";
  box.setAttribute("role", "status");
  box.setAttribute("aria-live", "polite");
  box.innerHTML = `
    <div class="pay-v1-spinner-wrap" aria-hidden="true"><div class="pay-v1-spinner"></div></div>
    <h4 class="pay-v1-outcome-title"></h4>
    <p class="pay-v1-outcome-text"></p>
    <ol class="pay-v1-steps" aria-label="Etapas do pagamento"></ol>
    <p class="pay-v1-do-not-close">Não feche esta tela</p>`;
  box.querySelector(".pay-v1-outcome-title").textContent = title;
  box.querySelector(".pay-v1-outcome-text").textContent = subtitle;
  const list = box.querySelector(".pay-v1-steps");
  steps.forEach((label, index) => {
    const li = document.createElement("li");
    li.className = "pay-v1-step";
    if (index < activeStep) li.classList.add("is-done");
    else if (index === activeStep) li.classList.add("is-active");
    const dot = document.createElement("span");
    dot.className = "pay-v1-step-dot";
    dot.setAttribute("aria-hidden", "true");
    dot.textContent = index < activeStep ? "✓" : String(index + 1);
    const text = document.createElement("span");
    text.textContent = label;
    li.append(dot, text);
    list.appendChild(li);
  });
  section.prepend(box);
  return box;
}

function showPaymentAwaiting(section, {
  procName = "",
  amountFormatted = "",
  sheetId = null,
  onGoHome = null,
} = {}) {
  section.querySelector(".pay-v1-awaiting")?.remove();
  const box = document.createElement("div");
  box.className = "pay-v1-outcome pay-v1-awaiting";
  box.setAttribute("role", "status");
  box.setAttribute("aria-live", "polite");
  box.innerHTML = `
    <span class="pay-v1-badge-icon pay-v1-badge-icon--gold" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>
    </span>
    <h4 class="pay-v1-outcome-title">Aguardando confirmação</h4>
    <p class="pay-v1-outcome-detail"></p>
    <p class="pay-v1-outcome-text">Não pague de novo — avisaremos no WhatsApp. Seu horário continua reservado.</p>
    <div class="pay-v1-actions"></div>`;
  box.querySelector(".pay-v1-outcome-detail").textContent =
    [amountFormatted, procName].filter(Boolean).join(" · ");
  const actions = box.querySelector(".pay-v1-actions");
  actions.append(
    createOutcomeButton(
      "Falar com a Amanda",
      "primary",
      null,
      buildAmandaWhatsAppUrl(`Olá, Amanda! Fiz um pagamento para ${procName || "meu agendamento"} e ele está aguardando confirmação.`)
    ),
    createOutcomeButton("Voltar ao início", "secondary", () => {
      if (typeof onGoHome === "function") onGoHome();
      else goHomeFromSheet(sheetId);
    })
  );
  section.prepend(box);
  return box;
}

function showPaymentExpired(section, {
  procName = "",
  fullPriceFormatted = "",
  discountedFormatted = "",
  canUseCard = false,
  onRegeneratePix = null,
  onUseCard = null,
  onPayAtStudio = null,
} = {}) {
  section.querySelector(".pay-v1-expired")?.remove();
  const box = document.createElement("div");
  box.className = "pay-v1-outcome pay-v1-expired";
  box.setAttribute("role", "status");
  box.setAttribute("aria-live", "polite");
  box.innerHTML = `
    <span class="pay-v1-badge-icon pay-v1-badge-icon--gold" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>
    </span>
    <h4 class="pay-v1-outcome-title">Prazo do Pix expirado</h4>
    <p class="pay-v1-outcome-text"></p>
    <div class="pay-v1-actions"></div>`;
  box.querySelector(".pay-v1-outcome-text").textContent =
    `Seu horário continua reservado pelo valor cheio${fullPriceFormatted ? ` (${fullPriceFormatted})` : ""}. Gere um novo Pix com 5% de desconto ou escolha outra opção.`;
  const actions = box.querySelector(".pay-v1-actions");
  if (typeof onRegeneratePix === "function") {
    actions.append(createOutcomeButton(
      discountedFormatted ? `Gerar novo Pix · ${discountedFormatted}` : "Gerar novo Pix",
      "primary",
      onRegeneratePix
    ));
  }
  if (canUseCard && typeof onUseCard === "function") {
    actions.append(createOutcomeButton(
      fullPriceFormatted ? `Pagar no cartão · ${fullPriceFormatted}` : "Pagar no cartão",
      "secondary",
      onUseCard
    ));
  }
  actions.append(
    createOutcomeButton(
      "Falar com a Amanda",
      "secondary",
      null,
      buildAmandaWhatsAppUrl(`Olá, Amanda! O Pix para ${procName || "meu agendamento"} expirou e gostaria de confirmar meu horário.`)
    ),
    createOutcomeButton("Pagar no estúdio", "ghost", onPayAtStudio || (() => goHomeFromSheet("pixSheetModal")))
  );
  section.prepend(box);
  return box;
}

function showPaymentDeclined(section, {
  procName = "",
  fullPriceFormatted = "",
  discountedFormatted = "",
  canRetry = true,
  retryLabel = "Tentar outro cartão",
  canUsePix = false,
  onRetry = null,
  onUsePix = null,
  onPayAtStudio = null,
} = {}) {
  section.querySelector(".pay-v1-declined")?.remove();
  const box = document.createElement("div");
  box.className = "pay-v1-outcome pay-v1-declined";
  box.setAttribute("role", "alert");
  box.innerHTML = `
    <span class="pay-v1-badge-icon pay-v1-badge-icon--error" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
    </span>
    <h4 class="pay-v1-outcome-title">Pagamento não aprovado</h4>
    <p class="pay-v1-outcome-text">Nenhuma cobrança foi feita e seu horário continua reservado.</p>
    <div class="pay-v1-reasons">
      <strong>Possíveis motivos</strong>
      <ul>
        <li>Limite ou saldo insuficiente no cartão.</li>
        <li>Bloqueio preventivo do banco para compras online.</li>
        <li>Dados preenchidos com alguma divergência ou instabilidade temporária.</li>
      </ul>
    </div>
    <div class="pay-v1-actions"></div>`;
  const actions = box.querySelector(".pay-v1-actions");
  if (canRetry && typeof onRetry === "function") {
    actions.append(createOutcomeButton(retryLabel, "primary", onRetry));
  }
  if (canUsePix && typeof onUsePix === "function") {
    actions.append(createOutcomeButton(
      discountedFormatted ? `Pagar com Pix (−5%) · ${discountedFormatted}` : "Pagar com Pix (−5%)",
      "secondary",
      onUsePix
    ));
  }
  actions.append(
    createOutcomeButton(
      "Falar com a Amanda",
      "secondary",
      null,
      buildAmandaWhatsAppUrl(`Olá, Amanda! Meu pagamento para ${procName || "meu agendamento"} não foi aprovado e gostaria de combinar.`)
    ),
    createOutcomeButton(
      fullPriceFormatted ? `Pagar no estúdio · ${fullPriceFormatted}` : "Pagar no estúdio",
      "ghost",
      onPayAtStudio || (() => goHomeFromSheet())
    )
  );
  section.prepend(box);
  return box;
}

function showPaymentSuccess(section, {
  title = "Pagamento confirmado",
  amountFormatted = "",
  procName = "",
  note = "",
  variant = "paid",
  studioMethods = false,
  sheetId = null,
  onGoHome = null,
} = {}) {
  section.querySelector(".payment-success")?.remove();
  const isStudio = variant === "studio";
  const success = document.createElement("div");
  success.className = `payment-success pay-v1-success${isStudio ? " pay-v1-success--studio" : ""}`;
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
    <p class="payment-success-note"></p>
    ${studioMethods ? '<div class="pay-v1-studio-methods">Pagamento no dia: Pix, cartão ou dinheiro (valor cheio)</div>' : ""}
    <div class="pay-v1-next-steps">
      <strong>Próximos passos</strong>
      <ul>
        <li>A Amanda confirmará seu horário pelo WhatsApp.</li>
        <li>Chegue 10 minutinhos antes do atendimento.</li>
        <li>Venha sem rímel, delineador ou produtos oleosos nos olhos.</li>
      </ul>
    </div>
    <div class="pay-v1-actions"></div>`;
  success.querySelector(".payment-success-title").textContent = title;
  success.querySelector(".payment-success-detail").textContent =
    [amountFormatted, procName].filter(Boolean).join(" · ");
  success.querySelector(".payment-success-note").textContent = note
    || (isStudio
      ? "Seu horário está reservado. Para dúvidas ou ajustes, fale direto com a Amanda no WhatsApp."
      : "Seu horário está reservado e pago. Para dúvidas ou ajustes, fale direto com a Amanda no WhatsApp.");
  const actions = success.querySelector(".pay-v1-actions");
  actions.append(
    createOutcomeButton(
      "Falar com a Amanda",
      "primary",
      null,
      buildAmandaWhatsAppUrl(`Olá, Amanda! Acabei de confirmar ${procName || "meu agendamento"} no Atelier Cílios.`)
    ),
    createOutcomeButton("Voltar ao início", "secondary", () => {
      if (typeof onGoHome === "function") onGoHome();
      else goHomeFromSheet(sheetId);
    })
  );
  section.prepend(success);
  return success;
}



function formatPaidSuccessTimeRange(booking) {
  const start = String(booking?.time || "").slice(0, 5);
  const duration = Number(booking?.proc?.durationMin) || 0;
  if (!/^\d{2}:\d{2}$/.test(start) || !duration) return start || "Horário a confirmar";
  const [hours, minutes] = start.split(":").map(Number);
  const endMinutes = (hours * 60 + minutes + duration) % (24 * 60);
  return `${start}–${String(Math.floor(endMinutes / 60)).padStart(2, "0")}:${String(endMinutes % 60).padStart(2, "0")}`;
}

function openPaidSuccessScreen(booking, {
  gcalUrl = "",
  amountFormatted = "",
  method = "pix",
  closeSheetId = null,
} = {}) {
  const modal = document.getElementById("paidSuccessModal");
  const content = document.getElementById("paidSuccessContent");
  if (!modal || !content || !booking) return;

  const firstName = String(booking.clientName || "").trim().split(/\s+/)[0] || "";
  const isStudio = method === "studio";
  const fullPrice = amountFormatted || formatBRL(booking.proc?.price || 0);
  const methodLabel = method === "pix" ? "Pix" : method === "card" ? "cartão" : method === "google_pay" ? "Google Pay" : "pagamento no estúdio";
  const screen = modal.querySelector(".v1-paid-success-screen");
  screen?.classList.toggle("v1-paid-success-screen--studio", isStudio);
  const subtitle = isStudio
    ? `Você paga no estúdio no dia do procedimento: ${fullPrice} (Pix, cartão ou dinheiro).`
    : "Pagamento confirmado com sucesso.";
  content.innerHTML = `
    <h1 id="paidSuccessTitle" class="v1-paid-success-title">Horário reservado!</h1>
    <p class="v1-paid-success-subtitle"></p>
    <p class="v1-paid-success-greeting"></p>
    <section class="v1-paid-success-summary" aria-label="Resumo do agendamento">
      <strong class="v1-paid-success-procedure"></strong>
      <span class="v1-paid-success-date"></span>
      <span class="v1-paid-success-location"><svg class="v1-paid-success-map-pin" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1 1 16 0Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><circle cx="12" cy="10" r="2.5" fill="none" stroke="currentColor" stroke-width="1.8"/></svg> RG Mall · Engenho do Mato, Niterói</span>
      <span class="v1-paid-success-amount"></span>
    </section>
    <ol class="v1-paid-success-steps">
      <li><span>1</span><div><strong>A Amanda confirma no seu WhatsApp</strong><p>É rapidinho — fique de olho na conversa.</p></div></li>
      <li><span>2</span><div><strong>Chegue 10 minutinhos antes</strong><p>Sem maquiagem nos olhos, se puder. Para cancelar ou remarcar, fale direto com a Amanda no WhatsApp.</p></div></li>
    </ol>
    <div class="v1-paid-success-actions">
      <a class="pay-v1-btn pay-v1-btn--primary v1-paid-success-calendar" target="_blank" rel="noopener noreferrer">Adicionar à agenda</a>
      <a class="pay-v1-btn pay-v1-btn--secondary v1-paid-success-whatsapp" target="_blank" rel="noopener noreferrer"><svg class="v1-paid-success-whatsapp-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="currentColor" d="M20.1 3.9A11.8 11.8 0 0 0 1.5 18.1L0 24l6-1.6A11.9 11.9 0 0 0 24 12a11.8 11.8 0 0 0-3.9-8.1ZM12 21.8a9.8 9.8 0 0 1-5-1.4l-.4-.2-3.5.9.9-3.4-.2-.4A9.8 9.8 0 1 1 12 21.8Zm5.4-7.3c-.3-.2-1.7-.9-2-.9s-.5-.2-.7.2-.8.9-1 1.1-.4.2-.7.1a8 8 0 0 1-2.4-1.5 9 9 0 0 1-1.7-2.1c-.2-.3 0-.5.1-.7l.5-.6.3-.5c.1-.2 0-.4 0-.6l-.9-2.1c-.2-.5-.5-.4-.7-.4h-.6c-.2 0-.6.1-.9.4s-1.2 1.2-1.2 2.9 1.2 3.3 1.4 3.5a11 11 0 0 0 4.3 3.8c.6.3 1.1.5 1.5.6.6.2 1.2.2 1.7.1.5-.1 1.7-.7 1.9-1.4s.2-1.3.2-1.4-.2-.3-.5-.5Z"/></svg><span>Falar com a Amanda</span></a>
      <button class="pay-v1-btn pay-v1-btn--ghost v1-paid-success-home" type="button">Voltar ao início</button>
    </div>`;
  content.querySelector(".v1-paid-success-subtitle").textContent = subtitle;
  content.querySelector(".v1-paid-success-greeting").textContent = firstName ? `Te esperamos, ${firstName}.` : "Te esperamos em breve.";
  content.querySelector(".v1-paid-success-procedure").textContent = booking.proc?.name || "Seu procedimento";
  content.querySelector(".v1-paid-success-date").textContent = `${booking.dayLabel || booking.dateIso || "Data a confirmar"} · ${formatPaidSuccessTimeRange(booking)}`;
  content.querySelector(".v1-paid-success-amount").textContent = isStudio
    ? `${fullPrice} · valor integral a pagar no dia`
    : amountFormatted ? `${amountFormatted} · ${methodLabel}` : `Pagamento via ${methodLabel}`;
  const calendar = content.querySelector(".v1-paid-success-calendar");
  if (gcalUrl) calendar.href = gcalUrl;
  else { calendar.removeAttribute("href"); calendar.setAttribute("aria-disabled", "true"); }
  content.querySelector(".v1-paid-success-whatsapp").href = buildAmandaWhatsAppUrl(
    `Olá, Amanda! Acabei de confirmar meu agendamento de ${booking.proc?.name || "cílios"} para ${booking.dayLabel || booking.dateIso || ""} às ${booking.time || ""}.`
  );
  content.querySelector(".v1-paid-success-home").addEventListener("click", () => {
    closeActiveModal("paidSuccessModal");
    document.getElementById("seuAgendamento")?.classList.add("hidden");
    document.getElementById("inicio")?.scrollIntoView({ behavior: "smooth" });
  });
  if (closeSheetId && activeModalId === closeSheetId) {
    document.getElementById(closeSheetId)?.classList.add("hidden");
    activeModalId = null;
  }
  showModal("paidSuccessModal");
}

function openStudioSuccessScreen(booking, closeSheetId = null) {
  if (!booking?.proc) return;
  openPaidSuccessScreen(booking, {
    gcalUrl: buildGoogleCalendarLink(booking),
    amountFormatted: formatBRL(booking.proc.price),
    method: "studio",
    closeSheetId,
  });
}

// Validação local é só UX (evita chamada desnecessária); o backend
// continua sendo a autoridade para o e-mail do Pix.
function isValidPixEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || "").trim());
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
const PIX_SESSION_KEY = "atelier_pix_pending";
const PIX_SESSION_GRACE_MS = 24 * 60 * 60_000;

function savePixSession(order, booking) {
  try {
    sessionStorage.setItem(PIX_SESSION_KEY, JSON.stringify({
      orderId: order.orderId,
      status: order.status,
      amountFormatted: order.amountFormatted || "",
      expiresAt: order.expiresAt || "",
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
  const sectionEl = getClientBookingSection();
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
      title: "Pagamento confirmado",
      amountFormatted: saved.amountFormatted || "",
      procName: saved.procName,
      note: "Seu horário está reservado e pago com desconto de 5%. A profissional confirmará pelo WhatsApp. 💅",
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
  fetchPixOrderStatus(saved.orderId)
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
          title: "Pagamento confirmado",
          amountFormatted: updated.amountFormatted || saved.amountFormatted || "",
          procName: saved.procName,
          note: "Seu horário está reservado e pago com desconto de 5%. A profissional confirmará pelo WhatsApp. 💅",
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
  const fullPrice = booking.proc.price;
  const discounted = discountedAmountCents(fullPrice) / 100;
  const fullPriceFormatted = formatBRL(fullPrice);
  const discountedFormatted = formatBRL(discounted);

  const section = document.createElement("div");
  section.className = "pix-payment pay-v1-flow";
  section.innerHTML = `
    <p class="pix-reserved-banner pay-v1-reserved-banner">✓ Horário reservado para você</p>
    <div class="pay-v1-summary">
      <div class="pay-v1-summary-meta">
        <span>Pix com desconto</span>
        <strong class="pix-proc-name"></strong>
      </div>
      <div class="pay-v1-summary-price">
        <s class="pix-original"></s>
        <strong class="pix-amount"></strong>
        <span class="pay-v1-badge-discount">−${CONFIG.PIX_DISCOUNT_PERCENT}% só no Pix</span>
      </div>
    </div>
    <div class="pay-v1-timer-row">
      <span>Prazo para pagar com desconto</span>
      <strong class="pix-countdown" aria-live="polite"></strong>
    </div>
    <p class="pix-payment-note pay-v1-note">Pague dentro de ${CONFIG.PIX_PAYMENT_WINDOW_MINUTES} minutos para garantir ${CONFIG.PIX_DISCOUNT_PERCENT}% de desconto. Se não pagar, seu horário continua reservado pelo valor cheio — nada é cancelado automaticamente.</p>
    <div class="pix-fields">
      <label>E-mail para o Pix
        <input class="pix-email" type="email" autocomplete="email" inputmode="email" placeholder="voce@email.com">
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
    <p class="pix-status pay-v1-status" role="status" aria-live="polite"></p>
  `;
  section.querySelector(".pix-proc-name").textContent = booking.proc.name || "Procedimento";
  section.querySelector(".pix-amount").textContent = discountedFormatted;
  section.querySelector(".pix-original").textContent = fullPriceFormatted;
  card.appendChild(section);

  const countdownEl = section.querySelector(".pix-countdown");
  const statusEl = section.querySelector(".pix-status");
  const generateBtn = section.querySelector(".pix-generate");
  const qrBox = section.querySelector(".pix-qr");
  const fieldsBox = section.querySelector(".pix-fields");
  const timerRow = section.querySelector(".pay-v1-timer-row");
  const summaryBox = section.querySelector(".pay-v1-summary");
  const noteBox = section.querySelector(".pix-payment-note");
  const reservedBanner = section.querySelector(".pix-reserved-banner");
  let order = restoredOrder;
  let finished = false;

  const setStatus = (message, isError = false) => {
    statusEl.textContent = message;
    statusEl.classList.toggle("is-error", isError);
    statusEl.classList.toggle("pay-v1-inline-error", isError);
    statusEl.classList.toggle("hidden", !message);
  };

  const clearOutcomePanels = () => {
    section.querySelector(".pay-v1-processing")?.remove();
    section.querySelector(".pay-v1-awaiting")?.remove();
    section.querySelector(".pay-v1-expired")?.remove();
    section.querySelector(".pay-v1-declined")?.remove();
    section.querySelector(".payment-success")?.remove();
  };

  const hideFormChrome = () => {
    qrBox?.classList.add("hidden");
    fieldsBox?.classList.add("hidden");
    generateBtn.classList.add("hidden");
    noteBox?.classList.add("hidden");
    timerRow?.classList.add("hidden");
    summaryBox?.classList.add("hidden");
    reservedBanner?.classList.add("hidden");
  };

  const showFormChrome = () => {
    clearOutcomePanels();
    fieldsBox?.classList.remove("hidden");
    generateBtn.classList.remove("hidden");
    generateBtn.disabled = false;
    noteBox?.classList.remove("hidden");
    timerRow?.classList.remove("hidden");
    summaryBox?.classList.remove("hidden");
    reservedBanner?.classList.remove("hidden");
  };

  const confirmStudioAfterPix = async () => {
    if (!order) return openStudioSuccessScreen(booking, "pixSheetModal");
    if (!order.orderId) {
      setStatus("Não foi possível confirmar o Pix anterior. Não pague novamente; fale com a Amanda.", true);
      return;
    }
    setStatus("Confirmando o Pix anterior antes de pagar no estúdio…");
    try {
      const updated = await fetchPixOrderStatus(order.orderId);
      if (updated.status === "PAID") {
        order = { ...order, ...updated };
        finish("Pagamento confirmado", true);
        return;
      }
      if (!["EXPIRED", "CANCELED", "DECLINED"].includes(updated.status)) {
        setStatus("Ainda não foi possível confirmar o Pix anterior. Não pague novamente; fale com a Amanda.", true);
        return;
      }
      openStudioSuccessScreen(booking, "pixSheetModal");
    } catch {
      setStatus("Não foi possível confirmar o Pix anterior. Não pague novamente; fale com a Amanda.", true);
    }
  };

  const finish = (message, paid = false, { keepSession = false, outcome = "expired" } = {}) => {
    finished = true;
    clearOutcomePanels();
    if (keepSession && order?.orderId) {
      savePixSession({ ...order, status: "EXPIRED" }, booking);
    } else if (!keepSession) {
      clearPixSession();
    }
    stopPixTimers();
    generateBtn.disabled = true;
    hideFormChrome();
    setStatus("");
    if (paid) {
      openPaidSuccessScreen(booking, {
        gcalUrl: buildGoogleCalendarLink(booking),
        amountFormatted: order?.amountFormatted || discountedFormatted,
        method: "pix",
        closeSheetId: "pixSheetModal",
      });
    } else if (outcome === "declined") {
      showPaymentDeclined(section, {
        procName: booking.proc.name,
        fullPriceFormatted,
        discountedFormatted,
        canRetry: true,
        retryLabel: "Gerar novo Pix",
        canUsePix: false,
        onRetry: () => {
          finished = false;
          order = null;
          showFormChrome();
          setStatus("Confira seus dados e toque em gerar um novo Pix.");
        },
        onPayAtStudio: () => void confirmStudioAfterPix(),
      });
    } else {
      showPaymentExpired(section, {
        procName: booking.proc.name,
        fullPriceFormatted,
        discountedFormatted,
        canUseCard: isCardEnabled(),
        onRegeneratePix: () => {
          finished = false;
          order = null;
          showFormChrome();
          if (isValidPixEmail(options.clientEmail)) {
            void generatePixOrder();
          } else {
            setStatus("Confira o e-mail para gerar um novo Pix com 5% de desconto.");
          }
        },
        onUseCard: () => openCardSheet(booking, apiResult, { ...options }),
        onPayAtStudio: () => void confirmStudioAfterPix(),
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
          void pollStatus();
        } else {
          finish("O prazo do Pix acabou.", false, { keepSession: false, outcome: "expired" });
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
        const updated = await fetchPixOrderStatus(order.orderId);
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
          finish("Pagamento confirmado.", true);
        } else if (["DECLINED", "CANCELED"].includes(updated.status)) {
          finish("O pagamento Pix não foi concluído.", false, { outcome: "declined" });
        } else if (updated.status === "EXPIRED" || locallyExpired) {
          finish("O Pix expirou sem pagamento.", false, { keepSession: true, outcome: "expired" });
        } else {
          savePixSession(order, booking);
          clearOutcomePanels();
          showOrderQr(order);
          setStatus("Aguardando confirmação do pagamento Pix…");
        }
        return updated;
      } catch {
        const expiresAtMs = Date.parse(order?.expiresAt || "");
        if (Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now()) {
          finish("O prazo do Pix acabou.", false, { keepSession: true, outcome: "expired" });
        } else if (order?.qrCodeText) {
          clearOutcomePanels();
          showOrderQr(order);
          setStatus("Escaneie o QR Code ou copie o código para pagar sem sair desta página.");
        }
        return null;
      } finally {
        pollInFlight = null;
      }
    })();
    return pollInFlight;
  };

  const emailInput = section.querySelector(".pix-email");
  if (options.clientEmail) emailInput.value = options.clientEmail;
  // O e-mail fica só em memória desta página (options). Nunca vai
  // para sessionStorage/localStorage/log.
  emailInput.addEventListener("input", () => {
    emailInput.removeAttribute("aria-invalid");
    options.clientEmail = emailInput.value.trim();
  });

  const showOrderQr = (currentOrder) => {
    const image = section.querySelector(".pix-qr-image");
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
    summaryBox?.classList.remove("hidden");
    timerRow?.classList.remove("hidden");
    reservedBanner?.classList.remove("hidden");
    noteBox?.classList.remove("hidden");
    qrBox.classList.remove("hidden");
  };

  const generatePixOrder = async () => {
    const clientEmail = (emailInput.value || options.clientEmail || "").trim();
    if (!isValidPixEmail(clientEmail)) {
      showFormChrome();
      emailInput.setAttribute("aria-invalid", "true");
      setStatus("Informe um e-mail válido para gerar o Pix. Seu agendamento já está reservado.", true);
      emailInput.focus();
      return;
    }
    generateBtn.disabled = true;
    fieldsBox?.classList.add("hidden");
    generateBtn.classList.add("hidden");
    setStatus("");
    clearOutcomePanels();
    showPaymentProcessing(section, {
      title: "Gerando seu Pix",
      subtitle: "Preparando o QR Code com 5% de desconto.",
      activeStep: 0,
    });
    try {
      order = await createPixOrder({
        bookingEventId: apiResult.eventId,
        procId: booking.proc.id,
        clientName: booking.clientName,
        clientEmail,
      });
      clearOutcomePanels();
      if (order.status === "PAID") {
        finish("Pagamento confirmado.", true);
        return;
      }
      if (order.status === "EXPIRED") {
        finish("O Pix expirou sem pagamento.", false, { keepSession: true, outcome: "expired" });
        return;
      }
      showOrderQr(order);
      if (pixSheetState) pixSheetState.order = order;
      savePixSession(order, booking);
      setStatus("Escaneie o QR Code ou copie o código para pagar sem sair desta página.");
      tickCountdown();
      pixTimers.push(setInterval(pollStatus, 5000));
    } catch (error) {
      clearOutcomePanels();
      showFormChrome();
      setStatus((error.message || "Não foi possível gerar o Pix.") + " Seu agendamento continua reservado pelo valor cheio.", true);
    }
  };
  generateBtn.addEventListener("click", generatePixOrder);

  section.querySelector(".pix-copy").addEventListener("click", async () => {
    const text = section.querySelector(".pix-copy-text").value;
    try {
      await navigator.clipboard.writeText(text);
      setStatus("Código Pix copiado.");
    } catch {
      section.querySelector(".pix-copy-text").select();
      setStatus("Selecione e copie o código Pix acima.");
    }
  });

  if (restoredOrder) {
    order = restoredOrder;
    fieldsBox?.classList.add("hidden");
    generateBtn.classList.add("hidden");
    setStatus("Consultando o status do pagamento Pix…");
    tickCountdown();
    void pollStatus();
    pixTimers.push(setInterval(pollStatus, 5000));
  } else if (options.autoGenerate) {
    fieldsBox?.classList.add("hidden");
    generateBtn.classList.add("hidden");
    void generatePixOrder();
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


// Cartão transparente Mercado Pago (#100): Brick oficial tokeniza no
// navegador (campos PCI do SDK); nosso backend recebe só o token de
// uso único. Flag desligada ou sem Public Key = nenhum botão e
// nenhum SDK carregado (fail-closed). À vista até decisão de
// parcelamento (#43/#50). Não pagar/recusar nunca cancela.
let cardTimers = [];
let cardSheetState = null;
let cardBrickController = null;
let mercadoPagoSdkPromise = null;

function isCardEnabled() {
  return Boolean(CONFIG.MERCADOPAGO_CARD_ENABLED
    && String(CONFIG.MERCADOPAGO_PUBLIC_KEY || "").trim());
}

function stopCardTimers() {
  cardTimers.forEach((timer) => clearInterval(timer));
  cardTimers = [];
}

function loadMercadoPagoSdk() {
  if (window.MercadoPago) return Promise.resolve(window.MercadoPago);
  if (!mercadoPagoSdkPromise) {
    mercadoPagoSdkPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://sdk.mercadopago.com/js/v2";
      script.async = true;
      script.onload = () => resolve(window.MercadoPago);
      script.onerror = () => reject(new Error("Não foi possível carregar o pagamento no cartão."));
      document.head.appendChild(script);
    });
  }
  return mercadoPagoSdkPromise;
}

const CARD_SESSION_KEY = "atelier_card_pending";
function saveCardSession(order, booking, apiResult = null) {
  try {
    sessionStorage.setItem(CARD_SESSION_KEY, JSON.stringify({
      orderId: order.orderId,
      bookingEventId: apiResult?.eventId || order.bookingEventId || "",
      status: order.status,
      amountFormatted: order.amountFormatted || "",
      expiresAt: order.expiresAt || "",
      procName: booking.proc.name,
      procPrice: booking.proc.price,
    }));
  } catch { /* sessionStorage bloqueada: fluxo segue na página */ }
}
function clearCardSession() {
  try { sessionStorage.removeItem(CARD_SESSION_KEY); } catch { /* idem */ }
}
function loadCardSession() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(CARD_SESSION_KEY) || "null");
    if (!saved?.orderId || ["DECLINED", "CANCELED", "EXPIRED"].includes(saved.status)) {
      clearCardSession();
      return null;
    }
    return saved;
  } catch {
    clearCardSession();
    return null;
  }
}

async function unmountCardBrick() {
  if (cardBrickController) {
    try { await cardBrickController.unmount(); } catch { /* já desmontado */ }
    cardBrickController = null;
  }
}

function setupCardPaymentSection(content, booking, apiResult, options = {}, restoredOrder = null) {
  stopCardTimers();
  // Cartão é preço cheio (1x à vista): os 5% de desconto valem só no Pix.
  const fullPrice = booking.proc.price;
  const fullPriceFormatted = formatBRL(fullPrice);
  const discountedFormatted = formatBRL(discountedAmountCents(fullPrice) / 100);
  const section = document.createElement("div");
  section.className = "pix-payment card-payment pay-v1-flow";
  section.innerHTML = `
    <p class="pix-reserved-banner pay-v1-reserved-banner">✓ Horário reservado para você</p>
    <div class="pay-v1-summary">
      <div class="pay-v1-summary-meta">
        <span>Cartão de crédito · 1x à vista</span>
        <strong class="card-proc-name"></strong>
      </div>
      <div class="pay-v1-summary-price">
        <strong class="card-amount"></strong>
      </div>
    </div>
    <p class="pix-payment-note pay-v1-installment-note">Valor cheio, à vista (1x). O desconto de ${CONFIG.PIX_DISCOUNT_PERCENT}% vale só no Pix.</p>
    <div id="cardBrickContainer"></div>
    <button class="btn btn-primary card-retry hidden" type="button">Tentar outro cartão</button>
    <p class="pix-status card-status pay-v1-status" role="status" aria-live="polite"></p>
    <p class="pay-v1-security-note">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
      <span>Os dados do cartão são tokenizados no seu navegador pelo Brick oficial do Mercado Pago e nunca passam pelo nosso servidor.</span>
    </p>
  `;
  section.querySelector(".card-proc-name").textContent = booking.proc.name || "Procedimento";
  section.querySelector(".card-amount").textContent = fullPriceFormatted;
  content.appendChild(section);
  const statusEl = section.querySelector(".card-status");
  const retryBtn = section.querySelector(".card-retry");
  const brickEl = section.querySelector("#cardBrickContainer");
  const summaryBox = section.querySelector(".pay-v1-summary");
  const reservedBanner = section.querySelector(".pix-reserved-banner");
  const installmentNote = section.querySelector(".pay-v1-installment-note");
  const securityNote = section.querySelector(".pay-v1-security-note");
  let order = restoredOrder;
  let finished = false;
  let pollAttempts = 0;
  const CARD_POLL_MAX_ATTEMPTS = 120; // 5s x 120 = teto de 10 min

  const setStatus = (message, isError = false) => {
    statusEl.textContent = message;
    statusEl.classList.toggle("is-error", isError);
    statusEl.classList.toggle("pay-v1-inline-error", isError);
    statusEl.classList.toggle("hidden", !message);
  };

  const clearOutcomePanels = () => {
    section.querySelector(".pay-v1-processing")?.remove();
    section.querySelector(".pay-v1-awaiting")?.remove();
    section.querySelector(".pay-v1-declined")?.remove();
    section.querySelector(".payment-success")?.remove();
  };

  const hideBrickChrome = () => {
    brickEl?.classList.add("hidden");
    retryBtn.classList.add("hidden");
    summaryBox?.classList.add("hidden");
    reservedBanner?.classList.add("hidden");
    installmentNote?.classList.add("hidden");
    securityNote?.classList.add("hidden");
  };

  const showBrickChrome = () => {
    clearOutcomePanels();
    brickEl?.classList.remove("hidden");
    summaryBox?.classList.remove("hidden");
    reservedBanner?.classList.remove("hidden");
    installmentNote?.classList.remove("hidden");
    securityNote?.classList.remove("hidden");
  };

  const showAwaitingState = () => {
    clearOutcomePanels();
    hideBrickChrome();
    setStatus("");
    showPaymentAwaiting(section, {
      procName: booking.proc.name,
      amountFormatted: order?.amountFormatted || fullPriceFormatted,
      sheetId: "cardSheetModal",
    });
  };

  const showDeclinedState = () => {
    clearOutcomePanels();
    hideBrickChrome();
    setStatus("");
    showPaymentDeclined(section, {
      procName: booking.proc.name,
      fullPriceFormatted,
      discountedFormatted,
      canRetry: true,
      retryLabel: "Tentar outro cartão",
      canUsePix: isPixEnabled(),
      onRetry: () => {
        showBrickChrome();
        void renderBrick();
      },
      onUsePix: () => openPixSheet(booking, apiResult, null, { ...options, autoGenerate: false }),
      onPayAtStudio: () => openStudioSuccessScreen(booking, "cardSheetModal"),
    });
  };

  const finishPaid = () => {
    finished = true;
    clearCardSession();
    stopCardTimers();
    void unmountCardBrick();
    clearOutcomePanels();
    hideBrickChrome();
    setStatus("");
    openPaidSuccessScreen(booking, {
      gcalUrl: buildGoogleCalendarLink(booking),
      amountFormatted: order?.amountFormatted || fullPriceFormatted,
      method: "card",
      closeSheetId: "cardSheetModal",
    });
    if (cardSheetState) { cardSheetState.finished = true; cardSheetState.paid = true; cardSheetState.order = order; }
    updateCardReopenNote(true);
  };

  const startCardPolling = () => {
    cardTimers.push(setInterval(() => {
      pollAttempts += 1;
      if (pollAttempts > CARD_POLL_MAX_ATTEMPTS) {
        stopCardTimers();
        if (!finished) showAwaitingState();
        return;
      }
      void pollStatus();
    }, 5000));
  };

  const pollStatus = async () => {
    if (!order?.orderId || finished) return;
    try {
      const updated = await fetchCardOrderStatus(order.orderId);
      order = { ...order, ...updated };
      if (cardSheetState) cardSheetState.order = order;
      if (updated.status === "PAID") finishPaid();
      else if (["DECLINED", "CANCELED", "EXPIRED"].includes(updated.status)) {
        finished = true;
        if (cardSheetState) cardSheetState.finished = true;
        clearCardSession();
        stopCardTimers();
        showDeclinedState();
        updateCardReopenNote(false);
      } else {
        saveCardSession(order, booking, apiResult);
        showAwaitingState();
      }
    } catch {
      // Polling é complemento de UX; webhook/reconciliação decidem.
    }
  };

  const renderBrick = async () => {
    retryBtn.classList.add("hidden");
    setStatus("Carregando pagamento seguro…");
    try {
      const MercadoPago = await loadMercadoPagoSdk();
      const mp = new MercadoPago(String(CONFIG.MERCADOPAGO_PUBLIC_KEY).trim(), { locale: "pt-BR" });
      const bricksBuilder = mp.bricks();
      cardBrickController = await bricksBuilder.create("cardPayment", "cardBrickContainer", {
        initialization: {
          amount: fullPrice,
          payer: { email: options.clientEmail || "" },
        },
        customization: {
          paymentMethods: {
            types: { included: ["credit_card"] },
            maxInstallments: 1,
          },
          visual: {
            style: {
              theme: "flat",
              customVariables: {
                baseColor: "#A66252",
                textPrimaryColor: "#1A1817",
                textSecondaryColor: "#6F6764",
                inputBackgroundColor: "#FFFFFF",
                formBackgroundColor: "#FFFFFF",
                outlinePrimaryColor: "#A66252",
                outlineSecondaryColor: "#E9E5E2",
                buttonTextColor: "#FFFFFF",
                borderRadiusLarge: "14px",
              },
            },
          },
        },
        callbacks: {
          onReady: () => { setStatus(""); },
          onSubmit: (formData) => new Promise((resolve, reject) => {
            clearOutcomePanels();
            showPaymentProcessing(section, {
              title: "Processando pagamento",
              subtitle: "Confirmando com o banco e garantindo seu horário.",
              activeStep: 1,
            });
            brickEl?.classList.add("hidden");
            setStatus("");
            // Device ID do SDK do MP (#143): global criada pelo
            // SDK JS; vai só nesta requisição, sem persistir em
            // storage. Ausente/inválido = omitido (backend valida
            // de novo e ignora inválido).
            const rawDeviceId = typeof window !== "undefined"
              ? window.MP_DEVICE_SESSION_ID
              : "";
            const deviceId = typeof rawDeviceId === "string"
              && /^[A-Za-z0-9_-]{8,128}$/.test(rawDeviceId.trim())
              ? rawDeviceId.trim()
              : "";
            createCardOrder({
              bookingEventId: apiResult.eventId,
              procId: booking.proc.id,
              clientName: booking.clientName,
              clientEmail: formData?.payer?.email || options.clientEmail || "",
              clientTaxId: formData?.payer?.identification?.number || options.clientTaxId || "",
              cardToken: formData?.token || "",
              paymentMethodId: formData?.payment_method_id || "",
              paymentType: "credit_card",
              ...(deviceId ? { deviceId } : {}),
            }).then((created) => {
              order = created;
              if (cardSheetState) cardSheetState.order = order;
              resolve();
              if (created.status === "PAID") {
                finishPaid();
              } else if (created.status === "DECLINED") {
                clearCardSession();
                void unmountCardBrick();
                showDeclinedState();
              } else {
                saveCardSession(order, booking, apiResult);
                void unmountCardBrick();
                showAwaitingState();
                startCardPolling();
              }
            }).catch((error) => {
              clearOutcomePanels();
              brickEl?.classList.remove("hidden");
              setStatus((error.message || "Não foi possível processar o cartão.")
                + " Nenhuma cobrança foi feita e seu horário continua reservado.", true);
              reject(error);
            });
          }),
          onError: () => {
            setStatus("Confira os dados do cartão no formulário seguro acima e tente novamente. Seu agendamento continua reservado.", true);
          },
        },
      });
    } catch (error) {
      setStatus((error.message || "Pagamento no cartão indisponível.")
        + " Seu agendamento continua reservado pelo valor cheio.", true);
      retryBtn.classList.remove("hidden");
    }
  };
  retryBtn.addEventListener("click", () => {
    showBrickChrome();
    void renderBrick();
  });
  if (restoredOrder?.orderId
    && !["DECLINED", "CANCELED", "EXPIRED"].includes(restoredOrder.status)) {
    if (restoredOrder.status === "PAID") {
      finishPaid();
    } else {
      showAwaitingState();
      void pollStatus();
      startCardPolling();
    }
  } else {
    void renderBrick();
  }
}

function openCardSheet(booking, apiResult, options = {}) {
  const content = document.getElementById("cardSheetContent");
  if (!content) return;
  content.innerHTML = "";
  const previousOrder = cardSheetState?.apiResult?.eventId === apiResult?.eventId
    ? cardSheetState.order
    : null;
  const saved = loadCardSession();
  const restoredOrder = previousOrder
    || (saved?.bookingEventId && saved.bookingEventId === apiResult?.eventId ? saved : null);
  cardSheetState = {
    booking, apiResult, order: restoredOrder,
    finished: restoredOrder?.status === "PAID",
    paid: restoredOrder?.status === "PAID", options,
  };
  setupCardPaymentSection(content, booking, apiResult, options, restoredOrder);
  showModal("cardSheetModal");
}

function closeCardSheet() {
  // Fechar o sheet não cancela agendamento nem pagamento.
  stopCardTimers();
  void unmountCardBrick();
  closeActiveModal("cardSheetModal");
  updateCardReopenNote(Boolean(cardSheetState?.paid));
}

function addCardReopenNote(card, booking, apiResult, options = {}) {
  card.querySelector(".card-reopen-note")?.remove();
  const note = document.createElement("div");
  note.className = "pix-reopen-note card-reopen-note";
  note.innerHTML = `
    <p class="card-reopen-text" role="status">Pagamento no cartão aguardando — seu horário já está reservado. Se não pagar, o agendamento continua pelo valor cheio.</p>
    <button id="cardReopenBtn" class="btn btn-primary" type="button">Pagar no cartão</button>`;
  card.appendChild(note);
  note.querySelector("#cardReopenBtn").addEventListener("click", () => {
    openCardSheet(booking, apiResult, options);
  });
}

function updateCardReopenNote(paid = false) {
  const note = document.querySelector(".card-reopen-note");
  if (!note) return;
  const text = note.querySelector(".card-reopen-text");
  const button = note.querySelector("#cardReopenBtn");
  if (paid) {
    text.textContent = "Pagamento no cartão confirmado ✓ Seu horário está reservado.";
    button?.classList.add("hidden");
  } else if (cardSheetState?.finished || loadCardSession()) {
    text.textContent = "Pagamento no cartão em análise ou não concluído — seu agendamento continua reservado e a profissional confirmará pelo WhatsApp.";
  }
}

function restoreCardPaymentSection() {
  if (!isCardEnabled() || loadPixSession()) return;
  const saved = loadCardSession();
  if (!saved) return;
  const sectionEl = getClientBookingSection();
  const card = document.getElementById("lastBookingCard");
  if (!sectionEl || !card || card.querySelector(".card-payment")) return;
  sectionEl.classList.remove("hidden");
  card.innerHTML = `
    <div class="confirmed-top">
      <div><strong class="card-restored-proc"></strong></div>
      <span class="confirmed-badge">✓ Agendamento confirmado</span>
    </div>
    <p class="booking-notification-status">Verificando o status do pagamento no cartão…</p>
  `;
  card.querySelector(".card-restored-proc").textContent = saved.procName || "Seu agendamento";
  let attempts = 0;
  const applyStatus = (updated) => {
    const statusText = card.querySelector(".booking-notification-status");
    if (updated.status === "PAID") {
      clearCardSession();
      if (statusText) statusText.textContent = "Seu horário está reservado e o pagamento no cartão já foi confirmado.";
      if (!card.querySelector(".payment-success")) {
        showPaymentSuccess(card, {
          title: "Pagamento confirmado",
          amountFormatted: updated.amountFormatted || saved.amountFormatted || "",
          procName: saved.procName,
          note: "Seu horário está reservado e pago. A profissional confirmará pelo WhatsApp. 💅",
        });
      }
      return true;
    }
    if (["DECLINED", "CANCELED", "EXPIRED"].includes(updated.status)) {
      clearCardSession();
      if (statusText) statusText.textContent = "O pagamento no cartão não foi concluído. Seu horário continua reservado pelo valor cheio; a profissional confirmará pelo WhatsApp.";
      return true;
    }
    saveCardSession(
      { ...saved, ...updated },
      { proc: { name: saved.procName, price: saved.procPrice } },
      { eventId: saved.bookingEventId || "" }
    );
    if (statusText) {
      statusText.textContent = attempts >= 120
        ? "Pagamento no cartão ainda em análise. Seu horário segue reservado e a profissional será avisada na confirmação; não é preciso pagar de novo."
        : "Pagamento no cartão em análise. Seu horário segue reservado e a profissional será avisada na confirmação.";
    }
    return false;
  };
  const check = () => fetchCardOrderStatus(saved.orderId)
    .then((updated) => applyStatus(updated))
    .catch(() => {
      const statusText = card.querySelector(".booking-notification-status");
      if (statusText && attempts === 0) {
        statusText.textContent = "Não foi possível verificar o cartão agora. Seu agendamento continua reservado.";
      }
      return false;
    });
  void check().then((terminal) => {
    if (terminal) return;
    // IN_ANALYSIS pós-refresh: polling até sair do estado, teto de
    // 10 minutos (5s x 120); webhook/reconciliação seguem decidindo.
    const timer = setInterval(() => {
      attempts += 1;
      if (attempts > 120) {
        clearInterval(timer);
        return;
      }
      void check().then((done) => { if (done) clearInterval(timer); });
    }, 5000);
    cardTimers.push(timer);
  });
}


// Google Pay via Mercado Pago (#101): o SDK JS do Mercado Pago
// verifica a carteira, exibe o botão oficial e gera o token a partir
// dos dados protegidos do Google Pay (gateway/gatewayMerchantId são
// automáticos pelo SDK). Flag desligada, sem Public Key ou, em
// PRODUCTION, sem Merchant ID = nenhum botão e nenhum SDK carregado
// (fail-closed). Preço cheio: os 5% valem só no Pix. Não pagar/
// recusar nunca cancela. A forma exata do callback do SDK precisa
// ser confirmada no sandbox com a conta habilitada; o adaptador
// abaixo isola essa leitura num único ponto.
let googlePayTimers = [];
let googlePaySheetState = null;
let googlePayController = null;

function isGooglePayEnabled() {
  if (!CONFIG.MERCADOPAGO_GOOGLE_PAY_ENABLED) return false;
  if (!String(CONFIG.MERCADOPAGO_PUBLIC_KEY || "").trim()) return false;
  const environment = String(CONFIG.GOOGLE_PAY_ENVIRONMENT || "TEST").trim().toUpperCase();
  if (environment === "PRODUCTION"
    && !String(CONFIG.GOOGLE_PAY_MERCHANT_ID || "").trim()) return false;
  return environment === "TEST" || environment === "PRODUCTION";
}

function stopGooglePayTimers() {
  googlePayTimers.forEach((timer) => clearInterval(timer));
  googlePayTimers = [];
}

const GOOGLE_PAY_SESSION_KEY = "atelier_google_pay_pending";
function saveGooglePaySession(order, booking, apiResult = null) {
  try {
    sessionStorage.setItem(GOOGLE_PAY_SESSION_KEY, JSON.stringify({
      orderId: order.orderId,
      bookingEventId: apiResult?.eventId || order.bookingEventId || "",
      status: order.status,
      amountFormatted: order.amountFormatted || "",
      expiresAt: order.expiresAt || "",
      procName: booking.proc.name,
      procPrice: booking.proc.price,
    }));
  } catch { /* sessionStorage bloqueada: fluxo segue na página */ }
}
function clearGooglePaySession() {
  try { sessionStorage.removeItem(GOOGLE_PAY_SESSION_KEY); } catch { /* idem */ }
}
function loadGooglePaySession() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(GOOGLE_PAY_SESSION_KEY) || "null");
    if (!saved?.orderId || ["DECLINED", "CANCELED", "EXPIRED"].includes(saved.status)) {
      clearGooglePaySession();
      return null;
    }
    return saved;
  } catch {
    clearGooglePaySession();
    return null;
  }
}

async function unmountGooglePay() {
  if (googlePayController) {
    try { await googlePayController.unmount(); } catch { /* já desmontado */ }
    googlePayController = null;
  }
}

// Adaptador do callback do SDK: aceita as formas documentadas de
// token/bandeira sem nunca logar nem persistir o token.
function extractGooglePayToken(formData, additionalData) {
  const token = formData?.token || formData?.googlePayToken
    || additionalData?.token || "";
  const paymentMethodId = String(
    formData?.payment_method_id || formData?.paymentMethodId
    || additionalData?.paymentMethodId || ""
  ).trim().toLowerCase();
  return { token: String(token || ""), paymentMethodId };
}

function setupGooglePayPaymentSection(content, booking, apiResult, options = {}, restoredOrder = null) {
  stopGooglePayTimers();
  const fullPrice = booking.proc.price;
  const fullPriceFormatted = formatBRL(fullPrice);
  const discountedFormatted = formatBRL(discountedAmountCents(fullPrice) / 100);
  const section = document.createElement("div");
  section.className = "pix-payment google-pay-payment pay-v1-flow";
  section.innerHTML = `
    <p class="pix-reserved-banner pay-v1-reserved-banner">✓ Horário reservado para você</p>
    <div class="pay-v1-summary">
      <div class="pay-v1-summary-meta">
        <span>Google Pay (1x à vista)</span>
        <strong class="google-pay-proc-name"></strong>
      </div>
      <div class="pay-v1-summary-price">
        <strong class="google-pay-amount"></strong>
      </div>
    </div>
    <p class="pix-payment-note pay-v1-installment-note">Valor cheio, à vista (1x). O desconto de ${CONFIG.PIX_DISCOUNT_PERCENT}% vale só no Pix.</p>
    <div id="googlePayContainer"></div>
    <button class="btn btn-primary google-pay-retry hidden" type="button">Tentar de novo</button>
    <p class="pix-status google-pay-status pay-v1-status" role="status" aria-live="polite"></p>
    <p class="pay-v1-security-note">O Google Pay é processado pelo Mercado Pago; nenhum dado do cartão passa pelo nosso servidor.</p>
  `;
  section.querySelector(".google-pay-proc-name").textContent = booking.proc.name || "Procedimento";
  section.querySelector(".google-pay-amount").textContent = fullPriceFormatted;
  content.appendChild(section);
  const statusEl = section.querySelector(".google-pay-status");
  const retryBtn = section.querySelector(".google-pay-retry");
  const gpContainer = section.querySelector("#googlePayContainer");
  const summaryBox = section.querySelector(".pay-v1-summary");
  const reservedBanner = section.querySelector(".pix-reserved-banner");
  const installmentNote = section.querySelector(".pay-v1-installment-note");
  const securityNote = section.querySelector(".pay-v1-security-note");
  let order = restoredOrder;
  let finished = false;
  let pollAttempts = 0;
  const GOOGLE_PAY_POLL_MAX_ATTEMPTS = 120; // 5s x 120 = teto de 10 min

  const setStatus = (message, isError = false) => {
    statusEl.textContent = message;
    statusEl.classList.toggle("is-error", isError);
    statusEl.classList.toggle("pay-v1-inline-error", isError);
    statusEl.classList.toggle("hidden", !message);
  };

  const clearOutcomePanels = () => {
    section.querySelector(".pay-v1-processing")?.remove();
    section.querySelector(".pay-v1-awaiting")?.remove();
    section.querySelector(".pay-v1-declined")?.remove();
    section.querySelector(".payment-success")?.remove();
  };

  const hideChrome = () => {
    gpContainer?.classList.add("hidden");
    retryBtn.classList.add("hidden");
    summaryBox?.classList.add("hidden");
    reservedBanner?.classList.add("hidden");
    installmentNote?.classList.add("hidden");
    securityNote?.classList.add("hidden");
  };

  const showChrome = () => {
    clearOutcomePanels();
    gpContainer?.classList.remove("hidden");
    summaryBox?.classList.remove("hidden");
    reservedBanner?.classList.remove("hidden");
    installmentNote?.classList.remove("hidden");
    securityNote?.classList.remove("hidden");
  };

  const showAwaitingState = () => {
    clearOutcomePanels();
    hideChrome();
    setStatus("");
    showPaymentAwaiting(section, {
      procName: booking.proc.name,
      amountFormatted: order?.amountFormatted || fullPriceFormatted,
      sheetId: "googlePaySheetModal",
    });
  };

  const showDeclinedState = () => {
    clearOutcomePanels();
    hideChrome();
    setStatus("");
    showPaymentDeclined(section, {
      procName: booking.proc.name,
      fullPriceFormatted,
      discountedFormatted,
      canRetry: true,
      retryLabel: "Tentar de novo",
      canUsePix: isPixEnabled(),
      onRetry: () => {
        showChrome();
        void renderGooglePay();
      },
      onUsePix: () => openPixSheet(booking, apiResult, null, { ...options, autoGenerate: false }),
      onPayAtStudio: () => openStudioSuccessScreen(booking, "googlePaySheetModal"),
    });
  };

  const finishPaid = () => {
    finished = true;
    clearGooglePaySession();
    stopGooglePayTimers();
    void unmountGooglePay();
    clearOutcomePanels();
    hideChrome();
    setStatus("");
    openPaidSuccessScreen(booking, {
      gcalUrl: buildGoogleCalendarLink(booking),
      amountFormatted: order?.amountFormatted || fullPriceFormatted,
      method: "google_pay",
      closeSheetId: "googlePaySheetModal",
    });
    if (googlePaySheetState) {
      googlePaySheetState.finished = true;
      googlePaySheetState.paid = true;
      googlePaySheetState.order = order;
    }
    updateGooglePayReopenNote(true);
  };

  const startGooglePayPolling = () => {
    googlePayTimers.push(setInterval(() => {
      pollAttempts += 1;
      if (pollAttempts > GOOGLE_PAY_POLL_MAX_ATTEMPTS) {
        stopGooglePayTimers();
        if (!finished) showAwaitingState();
        return;
      }
      void pollStatus();
    }, 5000));
  };

  const pollStatus = async () => {
    if (!order?.orderId || finished) return;
    try {
      const updated = await fetchGooglePayOrderStatus(order.orderId);
      order = { ...order, ...updated };
      if (googlePaySheetState) googlePaySheetState.order = order;
      if (updated.status === "PAID") finishPaid();
      else if (["DECLINED", "CANCELED", "EXPIRED"].includes(updated.status)) {
        finished = true;
        if (googlePaySheetState) googlePaySheetState.finished = true;
        clearGooglePaySession();
        stopGooglePayTimers();
        showDeclinedState();
        updateGooglePayReopenNote(false);
      } else {
        saveGooglePaySession(order, booking, apiResult);
        showAwaitingState();
      }
    } catch {
      // Polling é complemento de UX; webhook/reconciliação decidem.
    }
  };

  const renderGooglePay = async () => {
    retryBtn.classList.add("hidden");
    setStatus("Carregando Google Pay…");
    try {
      const MercadoPago = await loadMercadoPagoSdk();
      const mp = new MercadoPago(String(CONFIG.MERCADOPAGO_PUBLIC_KEY).trim(), { locale: "pt-BR" });
      const bricksBuilder = mp.bricks();
      googlePayController = await bricksBuilder.create("googlePay", "googlePayContainer", {
        initialization: {
          amount: fullPrice,
          payer: { email: options.clientEmail || "" },
        },
        customization: {
          merchantInfo: {
            ...(String(CONFIG.GOOGLE_PAY_MERCHANT_ID || "").trim()
              ? { merchantId: String(CONFIG.GOOGLE_PAY_MERCHANT_ID).trim() }
              : {}),
            merchantName: CONFIG.GOOGLE_PAY_MERCHANT_NAME || CONFIG.STUDIO_NAME,
          },
          environment: String(CONFIG.GOOGLE_PAY_ENVIRONMENT || "TEST").trim().toUpperCase(),
        },
        callbacks: {
          onReady: () => { setStatus(""); },
          onSubmit: (formData, additionalData) => new Promise((resolve, reject) => {
            clearOutcomePanels();
            showPaymentProcessing(section, {
              title: "Processando pagamento",
              subtitle: "Confirmando com segurança e garantindo seu horário.",
              activeStep: 1,
            });
            gpContainer?.classList.add("hidden");
            setStatus("");
            const { token, paymentMethodId } = extractGooglePayToken(formData, additionalData);
            createGooglePayOrder({
              bookingEventId: apiResult.eventId,
              procId: booking.proc.id,
              clientName: booking.clientName,
              clientEmail: formData?.payer?.email || options.clientEmail || "",
              clientTaxId: formData?.payer?.identification?.number || options.clientTaxId || "",
              googlePayToken: token,
              paymentMethodId,
            }).then((created) => {
              order = created;
              if (googlePaySheetState) googlePaySheetState.order = order;
              resolve();
              if (created.status === "PAID") {
                finishPaid();
              } else if (created.status === "DECLINED") {
                clearGooglePaySession();
                void unmountGooglePay();
                showDeclinedState();
              } else {
                saveGooglePaySession(order, booking, apiResult);
                void unmountGooglePay();
                showAwaitingState();
                startGooglePayPolling();
              }
            }).catch((error) => {
              clearOutcomePanels();
              gpContainer?.classList.remove("hidden");
              setStatus((error.message || "Não foi possível processar o Google Pay.")
                + " Nenhuma cobrança foi feita e seu horário continua reservado.", true);
              reject(error);
            });
          }),
          onCancel: () => {
            setStatus("Google Pay fechado. Seu agendamento continua reservado; você pode tentar de novo ou pagar no estúdio.");
          },
          onError: () => {
            setStatus("Não foi possível usar o Google Pay neste aparelho. Seu agendamento continua reservado; tente outro meio de pagamento.", true);
          },
        },
      });
    } catch (error) {
      setStatus((error.message || "Google Pay indisponível.")
        + " Seu agendamento continua reservado pelo valor cheio.", true);
      retryBtn.classList.remove("hidden");
    }
  };
  retryBtn.addEventListener("click", () => {
    showChrome();
    void renderGooglePay();
  });
  if (restoredOrder?.orderId
    && !["DECLINED", "CANCELED", "EXPIRED"].includes(restoredOrder.status)) {
    if (restoredOrder.status === "PAID") {
      finishPaid();
    } else {
      showAwaitingState();
      void pollStatus();
      startGooglePayPolling();
    }
  } else {
    void renderGooglePay();
  }
}

function openGooglePaySheet(booking, apiResult, options = {}) {
  const content = document.getElementById("googlePaySheetContent");
  if (!content) return;
  content.innerHTML = "";
  const previousOrder = googlePaySheetState?.apiResult?.eventId === apiResult?.eventId
    ? googlePaySheetState.order
    : null;
  const saved = loadGooglePaySession();
  const restoredOrder = previousOrder
    || (saved?.bookingEventId && saved.bookingEventId === apiResult?.eventId ? saved : null);
  googlePaySheetState = {
    booking, apiResult, order: restoredOrder,
    finished: restoredOrder?.status === "PAID",
    paid: restoredOrder?.status === "PAID", options,
  };
  setupGooglePayPaymentSection(content, booking, apiResult, options, restoredOrder);
  showModal("googlePaySheetModal");
}

function closeGooglePaySheet() {
  // Fechar o sheet não cancela agendamento nem pagamento.
  stopGooglePayTimers();
  void unmountGooglePay();
  closeActiveModal("googlePaySheetModal");
  updateGooglePayReopenNote(Boolean(googlePaySheetState?.paid));
}

function addGooglePayReopenNote(card, booking, apiResult, options = {}) {
  card.querySelector(".google-pay-reopen-note")?.remove();
  const note = document.createElement("div");
  note.className = "pix-reopen-note google-pay-reopen-note";
  note.innerHTML = `
    <p class="google-pay-reopen-text" role="status">Pagamento no Google Pay aguardando — seu horário já está reservado. Se não pagar, o agendamento continua pelo valor cheio.</p>
    <button id="googlePayReopenBtn" class="btn btn-primary" type="button">Pagar com Google Pay</button>`;
  card.appendChild(note);
  note.querySelector("#googlePayReopenBtn").addEventListener("click", () => {
    openGooglePaySheet(booking, apiResult, options);
  });
}

function updateGooglePayReopenNote(paid = false) {
  const note = document.querySelector(".google-pay-reopen-note");
  if (!note) return;
  const text = note.querySelector(".google-pay-reopen-text");
  const button = note.querySelector("#googlePayReopenBtn");
  if (paid) {
    text.textContent = "Pagamento no Google Pay confirmado ✓ Seu horário está reservado.";
    button?.classList.add("hidden");
  } else if (googlePaySheetState?.finished || loadGooglePaySession()) {
    text.textContent = "Pagamento no Google Pay em análise ou não concluído — seu agendamento continua reservado e a profissional confirmará pelo WhatsApp.";
  }
}

function restoreGooglePayPaymentSection() {
  if (!isGooglePayEnabled() || loadPixSession() || loadCardSession()) return;
  const saved = loadGooglePaySession();
  if (!saved) return;
  const sectionEl = getClientBookingSection();
  const card = document.getElementById("lastBookingCard");
  if (!sectionEl || !card || card.querySelector(".google-pay-payment")) return;
  sectionEl.classList.remove("hidden");
  card.innerHTML = `
    <div class="confirmed-top">
      <div><strong class="google-pay-restored-proc"></strong></div>
      <span class="confirmed-badge">✓ Agendamento confirmado</span>
    </div>
    <p class="booking-notification-status">Verificando o status do pagamento no Google Pay…</p>
  `;
  card.querySelector(".google-pay-restored-proc").textContent = saved.procName || "Seu agendamento";
  let attempts = 0;
  const applyStatus = (updated) => {
    const statusText = card.querySelector(".booking-notification-status");
    if (updated.status === "PAID") {
      clearGooglePaySession();
      if (statusText) statusText.textContent = "Seu horário está reservado e o pagamento no Google Pay já foi confirmado.";
      if (!card.querySelector(".payment-success")) {
        showPaymentSuccess(card, {
          title: "Pagamento confirmado",
          amountFormatted: updated.amountFormatted || saved.amountFormatted || "",
          procName: saved.procName,
          note: "Seu horário está reservado e pago. A profissional confirmará pelo WhatsApp. 💅",
        });
      }
      return true;
    }
    if (["DECLINED", "CANCELED", "EXPIRED"].includes(updated.status)) {
      clearGooglePaySession();
      if (statusText) statusText.textContent = "O pagamento no Google Pay não foi concluído. Seu horário continua reservado pelo valor cheio; a profissional confirmará pelo WhatsApp.";
      return true;
    }
    saveGooglePaySession(
      { ...saved, ...updated },
      { proc: { name: saved.procName, price: saved.procPrice } },
      { eventId: saved.bookingEventId || "" }
    );
    if (statusText) {
      statusText.textContent = attempts >= 120
        ? "Pagamento no Google Pay ainda em análise. Seu horário segue reservado e a profissional será avisada na confirmação; não é preciso pagar de novo."
        : "Pagamento no Google Pay em análise. Seu horário segue reservado e a profissional será avisada na confirmação.";
    }
    return false;
  };
  const check = () => fetchGooglePayOrderStatus(saved.orderId)
    .then((updated) => applyStatus(updated))
    .catch(() => {
      const statusText = card.querySelector(".booking-notification-status");
      if (statusText && attempts === 0) {
        statusText.textContent = "Não foi possível verificar o Google Pay agora. Seu agendamento continua reservado.";
      }
      return false;
    });
  void check().then((terminal) => {
    if (terminal) return;
    const timer = setInterval(() => {
      attempts += 1;
      if (attempts > 120) {
        clearInterval(timer);
        return;
      }
      void check().then((done) => { if (done) clearInterval(timer); });
    }, 5000);
    googlePayTimers.push(timer);
  });
}

// Valor com desconto em centavos inteiros, mesma fórmula do backend
// (calculatePixAmountCents): o valor exibido nunca diverge 1 centavo
// da cobrança por ponto flutuante.
function discountedAmountCents(price) {
  return Math.round(Number(price) * 100 * (100 - CONFIG.PIX_DISCOUNT_PERCENT) / 100);
}

function renderPixOffer(proc) {
  const confirmBtn = document.getElementById("confirmBookingBtn");
  const effectivePrice = proc ? getEffectivePrice(proc, getSelectedRemoval()) : 0;
  const discounted = discountedAmountCents(effectivePrice) / 100;
  confirmBtn?.classList.remove("btn-secondary");
  confirmBtn?.classList.add("btn-primary");
  if (!confirmBtn) return;
  if (!bookingReviewStage) {
    confirmBtn.textContent = "Revisar agendamento";
    return;
  }
  const labels = {
    pix: `Confirmar com Pix · ${formatBRL(discounted)}`,
    card: `Confirmar com cartão · ${formatBRL(effectivePrice)}`,
    google_pay: `Confirmar com Google Pay · ${formatBRL(effectivePrice)}`,
    salon: "Confirmar agendamento",
  };
  confirmBtn.textContent = labels[selectedPaymentMethod] || "Confirmar agendamento";
}

function updateBookingPaymentUI() {
  const proc = state.selectedProc;
  const pixEnabled = Boolean(isPixEnabled() && proc);
  const cardEnabled = Boolean(isCardEnabled() && proc);
  const googlePayEnabled = Boolean(isGooglePayEnabled() && proc);

  const methodAvailability = {
    pix: pixEnabled,
    card: cardEnabled,
    google_pay: googlePayEnabled,
    salon: true,
  };

  if (!methodAvailability[selectedPaymentMethod]) {
    selectedPaymentMethod = pixEnabled ? "pix" : "salon";
  }

  const rowMap = [
    ["pix", "paymentOptionPix", "payMethodPix", "payMethodPixPrice"],
    ["card", "paymentOptionCard", "payMethodCard", "payMethodCardPrice"],
    ["google_pay", "paymentOptionGooglePay", "payMethodGooglePay", "payMethodGooglePayPrice"],
    ["salon", "paymentOptionSalon", "payMethodSalon", "payMethodSalonPrice"],
  ];

  const effectivePrice = proc ? getEffectivePrice(proc, getSelectedRemoval()) : 0;
  const pixTotal = discountedAmountCents(effectivePrice) / 100;

  rowMap.forEach(([method, optionId, radioId, priceId]) => {
    const option = document.getElementById(optionId);
    const radio = document.getElementById(radioId);
    const priceEl = document.getElementById(priceId);
    const enabled = methodAvailability[method];
    option?.classList.toggle("hidden", !enabled);
    option?.classList.toggle("is-selected", enabled && selectedPaymentMethod === method);
    if (radio) {
      radio.disabled = !enabled;
      radio.checked = enabled && selectedPaymentMethod === method;
    }
    if (priceEl && proc) {
      priceEl.textContent = formatBRL(method === "pix" ? pixTotal : effectivePrice);
    }
  });

  document.querySelector(".booking-trust-note")?.classList.toggle("hidden",
    !(bookingReviewStage && selectedPaymentMethod === "pix"));

  // O CTA único do formulário encaminha o método selecionado nos radios.

  const footerTotal = document.getElementById("bookingFooterTotal");
  const footerLabel = document.getElementById("bookingFooterTotalLabel");
  const footerHint = document.getElementById("bookingFooterTotalHint");
  const footerValue = document.getElementById("bookingFooterTotalValue");
  const totalAmount = getPaymentMethodAmount(effectivePrice, selectedPaymentMethod);

  if (footerTotal) footerTotal.classList.toggle("hidden", !bookingReviewStage);
  if (footerLabel) {
    const labels = {
      pix: "Total no Pix (−5%)",
      card: "Total no cartão",
      google_pay: "Total no Google Pay",
      salon: "Total no estúdio",
    };
    footerLabel.textContent = labels[selectedPaymentMethod] || "Total";
  }
  if (footerHint) {
    footerHint.textContent = selectedPaymentMethod === "pix"
      ? `Economia de ${formatBRL(effectivePrice - pixTotal)}`
      : "Valor cheio";
  }
  if (footerValue && proc) {
    footerValue.textContent = formatBRL(totalAmount);
  }

  const confirmBtn = document.getElementById("confirmBookingBtn");
  if (confirmBtn && bookingReviewStage) {
    confirmBtn.textContent = "Confirmar";
    confirmBtn.classList.remove("btn-secondary");
    confirmBtn.classList.add("btn-primary");
  }
}

function renderLastBooking(booking, gcalUrl, apiResult, options = {}) {
  const section = getClientBookingSection();
  const card = document.getElementById("lastBookingCard");

  const notifications = Array.isArray(apiResult?.notifications) ? apiResult.notifications : [];
  const notificationsSent = notifications.length > 0 && notifications.every((item) => item.status === "sent");
  const notificationStatus = notificationsSent
    ? "A profissional foi avisada e entrará em contato pelo WhatsApp para confirmar."
    : "Seu horário está reservado. A profissional entrará em contato pelo WhatsApp para confirmar.";

  if (!section || !card) return;
  section.classList.remove("hidden");
  card.innerHTML = `
    <div class="confirmed-top">
      <div><strong>${escapeHtml(booking.proc.name)}</strong> • ${formatBRL(booking.proc.price)}</div>
      <span class="confirmed-badge">✓ Agendamento confirmado</span>
    </div>
    <p class="booking-notification-status">${notificationStatus}</p>
    <div class="confirmed-grid">
      <div class="confirmed-item">
        <span>Data e horário</span>
        <strong>${escapeHtml(booking.dayLabel)} às ${escapeHtml(booking.time)}</strong>
      </div>
      <div class="confirmed-item">
        <span>Cliente</span>
        <strong>${escapeHtml(booking.clientName)}</strong>
      </div>
      <div class="confirmed-item">
        <span>WhatsApp / telefone</span>
        <strong>${escapeHtml(booking.clientPhone)}</strong>
      </div>
      <div class="confirmed-item">
        <span>Local do atendimento</span>
        <strong><a href="${escapeHtml(STUDIO_MAPS_URL)}" target="_blank" rel="noopener noreferrer">${escapeHtml(CONFIG.STUDIO_ADDRESS)}</a></strong>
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
      <a class="btn btn-google" href="${escapeHtml(gcalUrl)}" target="_blank" rel="noopener noreferrer">Adicionar à minha agenda</a>
      <a class="btn btn-details" href="${escapeHtml(STUDIO_MAPS_URL)}" target="_blank" rel="noopener noreferrer">Ver rota no Google Maps</a>
      <a class="btn btn-secondary" href="https://wa.me/5521973844875?text=Ol%C3%A1%21%20Fiz%20um%20agendamento%20no%20Atelier%20C%C3%ADlios%20e%20gostaria%20de%20tirar%20uma%20d%C3%BAvida." target="_blank" rel="noopener noreferrer">Falar no WhatsApp</a>
    </div>
  `;

  // Flag desligada (padrão) = fluxo atual, sem oferta nem sheet de Pix.
  // Com Pix: a reserva já foi confirmada pelo clique em pagar antecipado;
  // aqui fica só o aviso com botão para reabrir o sheet.
  if (isPixEnabled() && options.pixIntent && apiResult?.eventId) {
    addPixReopenNote(card, booking, apiResult);
  } else if (isCardEnabled() && options.cardIntent && apiResult?.eventId) {
    addCardReopenNote(card, booking, apiResult, options.cardOptions || {});
  } else if (isGooglePayEnabled() && options.googlePayIntent && apiResult?.eventId) {
    addGooglePayReopenNote(card, booking, apiResult, options.cardOptions || {});
  } else if (!options.pixIntent && !options.cardIntent && !options.googlePayIntent) {
    stopPixTimers();
    stopCardTimers();
    stopGooglePayTimers();
  }
}


function setBookingReviewStage(isReview) {
  bookingReviewStage = isReview;
  const showCare = bookingCareStage && !bookingContactStage && !isReview;
  const showContact = bookingContactStage && !isReview;
  const showDate = !showCare && !showContact && !isReview;
  document.getElementById("bookingDateStep")?.classList.toggle("hidden", !showDate);
  document.getElementById("bookingCareStep")?.classList.toggle("hidden", !showCare);
  document.getElementById("bookingContactStepTitle")?.classList.toggle("hidden", !showContact);
  document.getElementById("bookingContactFields")?.classList.toggle("hidden", !showContact);
  document.getElementById("bookingReviewPanel")?.classList.toggle("hidden", !isReview);
  document.getElementById("bookingModal")?.classList.toggle("is-review", isReview);
  document.getElementById("selectedBookingSummary")?.classList.toggle("hidden", isReview);
  document.getElementById("reviewBackBtn")?.classList.toggle("hidden", !isReview);
  document.getElementById("bookingDateBackBtn")?.classList.toggle("hidden", !showContact);
  document.getElementById("bookingModalActions")?.classList.toggle("hidden", !showContact && !isReview);
  document.getElementById("bookingModalActions")?.classList.toggle("is-review", isReview);
  document.getElementById("scheduleStickyBar")?.classList.toggle("hidden", !showDate);
  const modalTitle = document.getElementById("modalTitle");
  if (modalTitle && isReview) modalTitle.textContent = "Quase lá";
  else if (modalTitle && state.selectedProc) modalTitle.textContent = state.selectedProc.name;
  const confirm = document.getElementById("confirmBookingBtn");
  if (confirm) {
    confirm.textContent = isReview ? "Confirmar" : "Revisar agendamento";
    confirm.disabled = state.availabilityStatus !== "ready" || !state.selectedTime;
  }
  renderPixOffer(state.selectedProc);
  updateBookingPaymentUI();
  syncBookingStepProgress();
}

function renderBookingReview(booking) {
  lastReviewBooking = booking;
  const basePrice = booking.proc.basePrice ?? booking.proc.price;
  const removalPrice = Number(booking.proc.removalAddonPrice) || 0;
  const totalPrice = booking.proc.price ?? (basePrice + removalPrice);
  const endTime = formatTimeFromMinutes(
    Number(booking.time.slice(0, 2)) * 60 + Number(booking.time.slice(3, 5)) + booking.proc.durationMin
  );
  const summary = document.getElementById("bookingReviewSummary");
  if (!summary) return;
  summary.textContent = "";

  const mainRow = document.createElement("div");
  mainRow.className = "booking-review-main";

  const details = document.createElement("div");
  details.className = "booking-review-details";
  const procedure = document.createElement("strong");
  procedure.className = "booking-review-procedure";
  procedure.textContent = booking.proc.name;
  const schedule = document.createElement("span");
  schedule.className = "booking-review-schedule";
  schedule.textContent = `${booking.dayLabel} · ${booking.time}–${endTime}`;
  details.append(procedure, schedule);

  const priceGroup = document.createElement("div");
  priceGroup.className = "booking-review-price";
  const calendar = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  calendar.setAttribute("class", "booking-review-calendar");
  calendar.setAttribute("viewBox", "0 0 24 24");
  calendar.setAttribute("fill", "none");
  calendar.setAttribute("stroke", "currentColor");
  calendar.setAttribute("stroke-width", "1.7");
  calendar.setAttribute("stroke-linecap", "round");
  calendar.setAttribute("stroke-linejoin", "round");
  calendar.setAttribute("aria-hidden", "true");
  const calendarPath = document.createElementNS("http://www.w3.org/2000/svg", "path");
  calendarPath.setAttribute("d", "M8 2v4m8-4v4M3 10h18M5 4h14a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z");
  calendar.appendChild(calendarPath);

  const price = document.createElement("strong");
  price.className = "booking-review-base-price";
  price.textContent = formatBRL(basePrice);
  priceGroup.append(calendar, price);
  mainRow.append(details, priceGroup);
  summary.appendChild(mainRow);

  if (removalPrice > 0) {
    const totalRow = document.createElement("div");
    totalRow.className = "booking-review-total-row";

    const addonCopy = document.createElement("span");
    addonCopy.className = "booking-review-addon-copy";
    addonCopy.textContent = `Remoção + ${formatBRL(removalPrice)}`;

    const total = document.createElement("strong");
    total.className = "booking-review-total";
    total.textContent = formatBRL(totalPrice);
    totalRow.append(addonCopy, total);
    summary.appendChild(totalRow);
  }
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
    if (digits.length < 11) {
      message = "Confira o número: faltam dígitos do WhatsApp.";
    } else if (!/^(?:11|12|13|14|15|16|17|18|19|21|22|24|27|28|31|32|33|34|35|37|38|41|42|43|44|45|46|47|48|49|51|53|54|55|61|62|63|64|65|66|67|68|69|71|73|74|75|77|79|81|82|83|84|85|86|87|88|89|91|92|93|94|95|96|97|98|99)9\d{8}$/.test(digits)) {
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
    || (intent === "card" && isCardEnabled())
    || (intent === "google_pay" && isGooglePayEnabled());
  if (bookingReviewStage && advanceIntent) {
    const emailInput = document.getElementById("clientEmail");
    const clientEmail = emailInput?.value.trim() || "";
    if (clientEmail && !isValidPixEmail(clientEmail)) {
      errorEl.textContent = "Confira o e-mail informado ou deixe o campo vazio para preenchê-lo no pagamento.";
      errorEl.classList.remove("hidden");
      emailInput?.focus();
      return;
    }
    pixCredentials = { clientEmail, clientTaxId: "" };
  }
  if (!bookingReviewStage) {
    const durationMin = getEffectiveDurationMin(state.selectedProc, intake.removal);
    const procForBooking = {
      ...state.selectedProc,
      basePrice: state.selectedProc.price,
      removalAddonPrice: getRemovalAddon(state.selectedProc, intake.removal).price,
      price: getEffectivePrice(state.selectedProc, intake.removal),
      durationMin,
      durationLabel: `${Math.floor(durationMin / 60)}h${String(durationMin % 60).padStart(2, "0")}`,
    };
    renderBookingReview({ proc: procForBooking, dayLabel: day.weekday + ", " + day.dayMonth, time: state.selectedTime, intake });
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
    proc: {
      ...state.selectedProc,
      basePrice: state.selectedProc.price,
      removalAddonPrice: getRemovalAddon(state.selectedProc, intake.removal).price,
      price: getEffectivePrice(state.selectedProc, intake.removal),
      durationMin: getEffectiveDurationMin(state.selectedProc, intake.removal),
      durationLabel: `${Math.floor(getEffectiveDurationMin(state.selectedProc, intake.removal) / 60)}h${String(getEffectiveDurationMin(state.selectedProc, intake.removal) % 60).padStart(2, "0")}`,
    },
    dateIso: day.iso,
    dayLabel: `${day.weekday}, ${day.dayMonth}`,
    time: state.selectedTime,
    clientName,
    clientPhone,
    intake,
    paymentIntent: intent === "pix" && isPixEnabled() ? "mercadopago_pix_advance"
      : intent === "card" && isCardEnabled() ? "mercadopago_card_advance"
      : intent === "google_pay" && isGooglePayEnabled() ? "mercadopago_google_pay_advance" : "salon"
  };

  const submitBtn = document.getElementById("confirmBookingBtn");
  bookingSubmissionInFlight = true;
  if (submitBtn) submitBtn.disabled = true;
  let apiResult;
  try {
    apiResult = await syncToGoogleCalendarAPI(booking);
  } finally {
    bookingSubmissionInFlight = false;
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
  confirmedBookingAttemptKey = attemptKey;
  state.bookings.push(booking);

  // Nenhum dado pessoal ou sensível é persistido em localStorage/sessionStorage/cookies.
  // O resumo permanece apenas em memória durante a sessão atual.

  const gcalUrl = buildGoogleCalendarLink(booking);
  closeBookingModal();
  const pixIntent = intent === "pix" && isPixEnabled() && Boolean(apiResult?.eventId);
  const cardIntent = intent === "card" && isCardEnabled() && Boolean(apiResult?.eventId);
  const googlePayIntent = intent === "google_pay" && isGooglePayEnabled() && Boolean(apiResult?.eventId);
  renderLastBooking(booking, gcalUrl, apiResult, {
    pixIntent,
    cardIntent,
    googlePayIntent,
    cardOptions: {
      clientEmail: pixCredentials?.clientEmail || "",
      clientTaxId: pixCredentials?.clientTaxId || "",
    },
  });
  // O resumo permanece em memória para restauração/reabertura, mas não aparece
  // inline no catálogo: o desfecho é apresentado no sheet/tela final dedicado.
  getClientBookingSection()?.classList.add("hidden");
  showToast("Agendamento registrado! A profissional confirmará pelo WhatsApp.");
  if (pixIntent) {
    // A reserva já está confirmada/bloqueada; o sheet só mostra o Pix.
    openPixSheet(booking, apiResult, null, {
      autoGenerate: true,
      clientEmail: pixCredentials?.clientEmail || "",
      clientTaxId: pixCredentials?.clientTaxId || "",
    });
  } else if (cardIntent) {
    openCardSheet(booking, apiResult, {
      clientEmail: pixCredentials?.clientEmail || "",
      clientTaxId: pixCredentials?.clientTaxId || "",
    });
  } else if (googlePayIntent) {
    openGooglePaySheet(booking, apiResult, {
      clientEmail: pixCredentials?.clientEmail || "",
      clientTaxId: pixCredentials?.clientTaxId || "",
    });
  } else {
    openStudioSuccessScreen(booking);
  }

}

document.addEventListener("DOMContentLoaded", () => {
  renderCatalog();
  // Catálogo dinâmico (#67): renderiza já com o estático e atualiza
  // preço/promoção/disponibilidade quando o backend responde.
  fetchCatalog().then((remote) => {
    if (!remote || !applyRemoteCatalog(remote)) return;
    renderCatalog();
    updateRemovalHelp();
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
  updateGoogleUI({ onRenderSlots: renderSlots });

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

  const catalogTabsContainer = document.querySelector(".catalog-v1-tabs");
  const catalogTabButtons = Array.from(document.querySelectorAll(".catalog-v1-tab"));
  catalogTabButtons.forEach((button) => {
    button.addEventListener("click", () => {
      const nextTab = button.dataset.catalogTab === "manutencao" ? "manutencao" : "colocacao";
      if (catalogTab === nextTab) return;
      catalogTab = nextTab;
      recommendedProcedureId = null;
      renderCatalog();
    });
  });

  if (catalogTabsContainer) {
    catalogTabsContainer.addEventListener("keydown", (event) => {
      const keys = ["ArrowRight", "ArrowLeft", "Home", "End"];
      if (!keys.includes(event.key) || catalogTabButtons.length < 2) return;
      const currentIndex = catalogTabButtons.indexOf(document.activeElement);
      if (currentIndex < 0) return;

      event.preventDefault();
      let nextIndex = currentIndex;
      if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % catalogTabButtons.length;
      else if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + catalogTabButtons.length) % catalogTabButtons.length;
      else if (event.key === "Home") nextIndex = 0;
      else if (event.key === "End") nextIndex = catalogTabButtons.length - 1;
      catalogTabButtons[nextIndex].focus();
      catalogTabButtons[nextIndex].click();
    });
  }

  const handleCatalogCardActivate = (card) => {
    const procId = card?.dataset?.procCard;
    if (!procId) return;
    const proc = PROCEDURES.find((item) => item.id === procId);
    if (!proc) return;
    if (proc.available === false) {
      openWaitlistSheet(proc.id);
      return;
    }
    catalogSelectedId = proc.id;
    renderCatalog({ focusProcId: proc.id });
    openDetailsModal(proc.id);
  };

  document.getElementById("procedureGrid").addEventListener("click", (event) => {
    const card = event.target.closest("[data-proc-card]");
    if (card) handleCatalogCardActivate(card);
  });

  document.getElementById("procedureGrid").addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const card = event.target.closest("[data-proc-card]");
    if (!card || event.target !== card) return;
    event.preventDefault();
    handleCatalogCardActivate(card);
  });

  document.getElementById("catalogContinueBtn")?.addEventListener("click", () => {
    const selected = ensureValidCatalogSelection();
    if (selected) openDetailsModal(selected.id);
  });

  document.getElementById("waitlistForm")?.addEventListener("submit", handleWaitlistSubmit);
  const waitlistPhoneInput = document.getElementById("waitlistPhone");
  if (waitlistPhoneInput) {
    waitlistPhoneInput.addEventListener("input", () => {
      waitlistPhoneInput.value = maskPhone(waitlistPhoneInput.value);
      validateWaitlistPhoneField();
    });
    waitlistPhoneInput.addEventListener("blur", () => {
      waitlistPhoneInput.value = maskPhone(waitlistPhoneInput.value);
      waitlistPhoneInput.dataset.touched = "true";
      validateWaitlistPhoneField();
    });
  }
  document.getElementById("closeWaitlistSheetBtn")?.addEventListener("click", closeWaitlistSheet);
  document.getElementById("waitlistSheetModal")?.addEventListener("click", (event) => {
    if (event.target.id === "waitlistSheetModal") closeWaitlistSheet();
  });
  document.getElementById("waitlistOtherBtn")?.addEventListener("click", () => {
    closeWaitlistSheet();
    catalogTab = "colocacao";
    renderCatalog();
    document.getElementById("catalogo")?.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  });

  document.getElementById("detailsBookBtn").addEventListener("click", (event) => {
    openBookingModal(event.currentTarget.dataset.procId);
  });

  document.getElementById("closeDetailsModalBtn").addEventListener("click", closeDetailsModal);
  document.getElementById("procedureDetailsModal").addEventListener("click", (event) => {
    if (event.target.id === "procedureDetailsModal") closeDetailsModal();
  });
  const detailsSheet = document.querySelector("#procedureDetailsModal .details-v1-sheet");
  const waitlistSheet = document.querySelector("#waitlistSheetModal .waitlist-sheet-card");
  bindBottomSheetSwipe(detailsSheet, closeDetailsModal, detailsSheet);
  bindBottomSheetSwipe(waitlistSheet, closeWaitlistSheet, waitlistSheet?.querySelector(".waitlist-sheet-body"));

  document.getElementById("headerGoogleBtn").addEventListener("click", () => {
    if (state.googleUser) {
      showToast(`Conectada como ${state.googleUser.email}`);
    } else {
      connectGoogleAccount({ onAuthChange: renderSlots });
    }
  });

  document.getElementById("modalGoogleBtn").addEventListener("click", () => connectGoogleAccount({ onAuthChange: renderSlots }));
  document.getElementById("disconnectGoogleBtn").addEventListener("click", () => disconnectGoogleAccount({ onAuthChange: renderSlots }));

  document.getElementById("dateStrip").addEventListener("click", (event) => {
    const chip = event.target.closest(".date-chip");
    if (!chip || chip.disabled) return;
    state.selectedDateIdx = Number(chip.dataset.dateIdx);
    state.selectedTime = null;
    setNextAvailableStatus("");
    renderDates();
    renderSlots();
    updateScheduleStickyBar();
  });

  document.getElementById("calendarPrevBtn")?.addEventListener("click", () => scrollCalendar(-1));
  document.getElementById("calendarNextBtn")?.addEventListener("click", () => scrollCalendar(1));
  document.getElementById("dateStrip")?.addEventListener("scroll", updateCalendarNav, { passive: true });
  document.getElementById("nextAvailableBtn")?.addEventListener("click", handleFindNextAvailableSlot);
  document.getElementById("scheduleContinueBtn")?.addEventListener("click", () => {
    if (!state.selectedTime || state.availabilityStatus !== "ready") return;
    bookingCareStage = true;
    bookingContactStage = false;
    updateRemovalHelp(state.selectedProc);
    syncModalHeaderSummary(state.selectedProc);
    setBookingReviewStage(false);
    document.getElementById("bookingCareStepHeading")?.scrollIntoView?.({ block: "nearest" });
    document.getElementById("intakeRemovalCheckbox")?.focus();
  });
  document.getElementById("careBackBtn")?.addEventListener("click", () => {
    bookingCareStage = false;
    bookingContactStage = false;
    setBookingReviewStage(false);
    updateScheduleStickyBar();
    document.getElementById("scheduleContinueBtn")?.focus();
  });
  document.getElementById("careContinueBtn")?.addEventListener("click", () => {
    if (!state.selectedTime || state.availabilityStatus !== "ready") {
      bookingCareStage = false;
      bookingContactStage = false;
      setBookingReviewStage(false);
      return;
    }
    bookingCareStage = true;
    bookingContactStage = true;
    setBookingReviewStage(false);
    document.getElementById("clientName")?.focus();
  });
  document.getElementById("bookingDateBackBtn")?.addEventListener("click", () => {
    bookingContactStage = false;
    bookingCareStage = true;
    setBookingReviewStage(false);
    document.getElementById("careContinueBtn")?.focus();
  });
  document.getElementById("intakeNotes")?.addEventListener("input", (event) => {
    const count = document.getElementById("intakeNotesCount");
    if (count) count.textContent = `${event.currentTarget.value.length}/300`;
  });
  document.querySelectorAll('input[name="bookingPaymentMethod"]').forEach((radio) => {
    radio.addEventListener("change", () => {
      if (!radio.checked || radio.disabled) return;
      selectedPaymentMethod = radio.value;
      updateBookingPaymentUI();
    });
  });

  document.getElementById("slotGrid").addEventListener("click", (event) => {
    if (event.target.closest('[data-action="retry-availability"]')) {
      renderSlots();
      return;
    }

    const slot = event.target.closest(".slot-btn");
    if (!slot || slot.disabled || state.availabilityStatus !== "ready") return;

    state.selectedTime = slot.dataset.time;
    const confirm = document.getElementById("confirmBookingBtn");
    if (confirm) confirm.disabled = false;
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
    updateScheduleStickyBar();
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

  document.querySelectorAll('input[name="intakeRemoval"]').forEach((input) => {
    input.addEventListener("change", async () => {
      const previousTime = state.selectedTime;
      const day = UPCOMING_DAYS[state.selectedDateIdx];
      syncModalHeaderSummary(state.selectedProc);
      const conflictNotice = document.getElementById("careRemovalConflictNotice");
      if (bookingCareStage && previousTime && day && state.selectedProc) {
        const nextDuration = getSelectedDuration(state.selectedProc);
        const reason = getSlotUnavailableReason(day.iso, previousTime, nextDuration);
        if (!reason) {
          const intervals = state.proBusyCache[day.iso] || [];
          if (!hasBusyOverlap(day.iso, previousTime, nextDuration, intervals)) {
            conflictNotice?.classList.add("hidden");
            updateScheduleStickyBar();
            updateBookingPaymentUI();
            return;
          }
        }
        state.selectedTime = null;
        state.availabilityStatus = "idle";
        if (conflictNotice) {
          conflictNotice.textContent = "Com a remoção adicional (+tempo), esse horário não comporta mais o atendimento. Volte para escolher outro horário.";
          conflictNotice.classList.remove("hidden");
        }
        await renderSlots();
        updateScheduleStickyBar();
        return;
      }
      state.selectedTime = null;
      state.availabilityStatus = "idle";
      setBookingReviewStage(false);
      if (previousTime) {
        const notice = document.getElementById("bookingSelectionNotice");
        if (notice) {
          notice.textContent = "A resposta sobre remoção mudou. Consulte novamente a disponibilidade e escolha o horário.";
          notice.classList.remove("hidden");
        }
      }
      await renderSlots();
      updateScheduleStickyBar();
    });
  });

  document.getElementById("closeModalBtn").addEventListener("click", closeBookingModal);
  document.getElementById("cancelModalBtn")?.addEventListener("click", closeBookingModal);
  document.getElementById("bookingModal").addEventListener("click", (event) => {
    if (event.target.id === "bookingModal") closeBookingModal();
  });

  document.getElementById("bookingForm").addEventListener("submit", (event) => {
    const resolvedMethod = bookingReviewStage ? selectedPaymentMethod : "salon";
    handleBookingSubmit(event, resolvedMethod);
  });
  document.getElementById("closeGooglePaySheetBtn")?.addEventListener("click", closeGooglePaySheet);
  document.getElementById("googlePaySheetModal")?.addEventListener("click", (event) => {
    if (event.target.id === "googlePaySheetModal") closeGooglePaySheet();
  });
  document.getElementById("closeCardSheetBtn")?.addEventListener("click", closeCardSheet);
  document.getElementById("cardSheetModal")?.addEventListener("click", (event) => {
    if (event.target.id === "cardSheetModal") closeCardSheet();
  });
  document.getElementById("closePixSheetBtn")?.addEventListener("click", closePixSheet);
  document.getElementById("pixSheetModal")?.addEventListener("click", (event) => {
    if (event.target.id === "pixSheetModal") closePixSheet();
  });
  document.getElementById("reviewBackBtn")?.addEventListener("click", () => {
    bookingContactStage = true;
    setBookingReviewStage(false);
    document.getElementById("clientName")?.focus();
  });

  document.addEventListener("keydown", (event) => {
    if (!activeModalId) return;
    if (event.key === "Escape") {
      event.preventDefault();
      // Mesmo caminho do botão/backdrop do sheet: atualiza o aviso de
      // reabertura e foca #pixReopenBtn, em vez de só restaurar o foco.
      if (activeModalId === "pixSheetModal") closePixSheet();
      else if (activeModalId === "cardSheetModal") closeCardSheet();
      else if (activeModalId === "googlePaySheetModal") closeGooglePaySheet();
      else if (activeModalId === "paidSuccessModal") closeActiveModal("paidSuccessModal");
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
