// Payment flow module. Dependencies are injected by js/main.js.
export function createGooglePayPaymentModule(deps) {
  const { CONFIG, saveSession, loadSession, clearSession, showPaymentProcessing, showPaymentAwaiting, showPaymentExpired, showPaymentDeclined, showPaymentSuccess, openPaidSuccessScreen, getClientBookingSection, showModal, closeActiveModal, buildGoogleCalendarLink, formatBRL, fetchGooglePayOrderStatus, createGooglePayOrder, isPixEnabled, openStudioSuccessScreen, loadPixSession, openPixSheet, loadCardSession, loadMercadoPagoSdk, discountedAmountCents } = deps;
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
  saveSession(GOOGLE_PAY_SESSION_KEY, {
    orderId: order.orderId,
    bookingEventId: apiResult?.eventId || order.bookingEventId || "",
    status: order.status,
    amountFormatted: order.amountFormatted || "",
    expiresAt: order.expiresAt || "",
    procName: booking.proc.name,
    procPrice: booking.proc.price,
  });
}
function clearGooglePaySession() {
  clearSession(GOOGLE_PAY_SESSION_KEY);
}
function loadGooglePaySession() {
  const saved = loadSession(GOOGLE_PAY_SESSION_KEY, { onInvalid: clearGooglePaySession });
  if (!saved) return null;
  if (!saved.orderId || ["DECLINED", "CANCELED", "EXPIRED"].includes(saved.status)) {
    clearGooglePaySession();
    return null;
  }
  return saved;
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

  return { isGooglePayEnabled, stopGooglePayTimers, saveGooglePaySession, clearGooglePaySession, loadGooglePaySession, unmountGooglePay, extractGooglePayToken, setupGooglePayPaymentSection, openGooglePaySheet, closeGooglePaySheet, addGooglePayReopenNote, updateGooglePayReopenNote, restoreGooglePayPaymentSection };
}
