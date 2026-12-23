// Payment flow module. Dependencies are injected by js/main.js.
export function createCardPaymentModule(deps) {
  const { CONFIG, saveSession, loadSession, clearSession, showPaymentProcessing, showPaymentAwaiting, showPaymentExpired, showPaymentDeclined, showPaymentSuccess, openPaidSuccessScreen, getClientBookingSection, showModal, closeActiveModal, buildGoogleCalendarLink, formatBRL, fetchCardOrderStatus, createCardOrder, isPixEnabled, openStudioSuccessScreen, loadPixSession, openPixSheet, discountedAmountCents } = deps;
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
  saveSession(CARD_SESSION_KEY, {
    orderId: order.orderId,
    bookingEventId: apiResult?.eventId || order.bookingEventId || "",
    status: order.status,
    amountFormatted: order.amountFormatted || "",
    expiresAt: order.expiresAt || "",
    procName: booking.proc.name,
    procPrice: booking.proc.price,
  });
}
function clearCardSession() {
  clearSession(CARD_SESSION_KEY);
}
function loadCardSession() {
  const saved = loadSession(CARD_SESSION_KEY, { onInvalid: clearCardSession });
  if (!saved) return null;
  if (!saved.orderId || ["DECLINED", "CANCELED", "EXPIRED"].includes(saved.status)) {
    clearCardSession();
    return null;
  }
  return saved;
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


  return { isCardEnabled, stopCardTimers, loadMercadoPagoSdk, saveCardSession, clearCardSession, loadCardSession, unmountCardBrick, setupCardPaymentSection, openCardSheet, closeCardSheet, addCardReopenNote, updateCardReopenNote, restoreCardPaymentSection };
}
