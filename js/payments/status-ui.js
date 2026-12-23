let dependencies = null;

export function configurePaymentStatusUI(nextDependencies) {
  dependencies = nextDependencies;
}

function getDependencies() {
  if (!dependencies) throw new Error("Payment status UI dependencies were not configured.");
  return dependencies;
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
      getDependencies().buildAmandaWhatsAppUrl(`Olá, Amanda! Fiz um pagamento para ${procName || "meu agendamento"} e ele está aguardando confirmação.`)
    ),
    createOutcomeButton("Voltar ao início", "secondary", () => {
      if (typeof onGoHome === "function") onGoHome();
      else getDependencies().goHomeFromSheet(sheetId);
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
      getDependencies().buildAmandaWhatsAppUrl(`Olá, Amanda! O Pix para ${procName || "meu agendamento"} expirou e gostaria de confirmar meu horário.`)
    ),
    createOutcomeButton("Pagar no estúdio", "ghost", onPayAtStudio || (() => getDependencies().goHomeFromSheet("pixSheetModal")))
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
      getDependencies().buildAmandaWhatsAppUrl(`Olá, Amanda! Meu pagamento para ${procName || "meu agendamento"} não foi aprovado e gostaria de combinar.`)
    ),
    createOutcomeButton(
      fullPriceFormatted ? `Pagar no estúdio · ${fullPriceFormatted}` : "Pagar no estúdio",
      "ghost",
      onPayAtStudio || (() => getDependencies().goHomeFromSheet())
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
      getDependencies().buildAmandaWhatsAppUrl(`Olá, Amanda! Acabei de confirmar ${procName || "meu agendamento"} no Atelier Cílios.`)
    ),
    createOutcomeButton("Voltar ao início", "secondary", () => {
      if (typeof onGoHome === "function") onGoHome();
      else getDependencies().goHomeFromSheet(sheetId);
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
  const fullPrice = amountFormatted || getDependencies().formatBRL(booking.proc?.price || 0);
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
  content.querySelector(".v1-paid-success-whatsapp").href = getDependencies().buildAmandaWhatsAppUrl(
    `Olá, Amanda! Acabei de confirmar meu agendamento de ${booking.proc?.name || "cílios"} para ${booking.dayLabel || booking.dateIso || ""} às ${booking.time || ""}.`
  );
  content.querySelector(".v1-paid-success-home").addEventListener("click", () => {
    getDependencies().closeActiveModal("paidSuccessModal");
    document.getElementById("seuAgendamento")?.classList.add("hidden");
    document.getElementById("inicio")?.scrollIntoView({ behavior: "smooth" });
  });
  if (closeSheetId && getDependencies().getActiveModalId() === closeSheetId) {
    document.getElementById(closeSheetId)?.classList.add("hidden");
    getDependencies().setActiveModalId(null);
  }
  getDependencies().showModal("paidSuccessModal");
}


export {
  createOutcomeButton,
  showPaymentProcessing,
  showPaymentAwaiting,
  showPaymentExpired,
  showPaymentDeclined,
  showPaymentSuccess,
  formatPaidSuccessTimeRange,
  openPaidSuccessScreen,
};
