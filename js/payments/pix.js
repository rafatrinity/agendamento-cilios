// Payment flow module. Dependencies are injected by js/main.js.
export function createPixPaymentModule(deps) {
  const { CONFIG, saveSession, loadSession, clearSession, showPaymentProcessing, showPaymentAwaiting, showPaymentExpired, showPaymentDeclined, showPaymentSuccess, openPaidSuccessScreen, getClientBookingSection, showModal, closeActiveModal, buildGoogleCalendarLink, formatBRL, fetchPixOrderStatus, createPixOrder, isCardEnabled, openCardSheet, closeCardSheet, closeGooglePaySheet } = deps;
let pixTimers = [];
  let pixSheetState = null;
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
  saveSession(PIX_SESSION_KEY, {
    orderId: order.orderId,
    status: order.status,
    amountFormatted: order.amountFormatted || "",
    expiresAt: order.expiresAt || "",
    procName: booking.proc.name,
    procPrice: booking.proc.price,
  });
}

function clearPixSession() {
  clearSession(PIX_SESSION_KEY);
}

function loadPixSession() {
  const saved = loadSession(PIX_SESSION_KEY, { onInvalid: clearPixSession });
  if (!saved) return null;
  const expiresAtMs = Date.parse(saved?.expiresAt || "");
  // Within the grace period, the backend—not the local clock—decides
  // whether a payment completed at the expiry boundary.
  if (!saved?.orderId || !Number.isFinite(expiresAtMs)
    || expiresAtMs + PIX_SESSION_GRACE_MS <= Date.now()
    || ["DECLINED", "CANCELED"].includes(saved.status)) {
    clearPixSession();
    return null;
  }
  return saved;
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


function discountedAmountCents(price) {
  return Math.round(Number(price) * 100 * (100 - CONFIG.PIX_DISCOUNT_PERCENT) / 100);
}
  return { isPixEnabled, stopPixTimers, buildAmandaWhatsAppUrl, goHomeFromSheet, openStudioSuccessScreen, isValidPixEmail, savePixSession, clearPixSession, loadPixSession, restorePixPaymentSection, setupPixPaymentSection, openPixSheet, closePixSheet, addPixReopenNote, updatePixReopenNote, discountedAmountCents };
}
