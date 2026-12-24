import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createPaymentCommon } from "../js/payments/common.js";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const js = await readFile(new URL("../js/main.js", import.meta.url), "utf8");
const statusUi = await readFile(new URL("../js/payments/status-ui.js", import.meta.url), "utf8");
const pix = await readFile(new URL("../js/payments/pix.js", import.meta.url), "utf8");
const card = await readFile(new URL("../js/payments/card.js", import.meta.url), "utf8");
const googlePay = await readFile(new URL("../js/payments/google-pay.js", import.meta.url), "utf8");
const paymentCommon = await readFile(new URL("../js/payments/common.js", import.meta.url), "utf8");
const css = await readFile(new URL("../css/payments-v1.css", import.meta.url), "utf8");
const dataJs = await readFile(new URL("../js/data.js", import.meta.url), "utf8");

test("módulos de pagamento mantêm API pública mínima e dependências específicas", () => {
  const pixDeps = pix.match(/const \{([^}]+)\} = deps;/)?.[1] || "";
  const cardDeps = card.match(/const \{([^}]+)\} = deps;/)?.[1] || "";
  const googlePayDeps = googlePay.match(/const \{([^}]+)\} = deps;/)?.[1] || "";

  assert.match(pixDeps, /showPaymentExpired/);
  assert.doesNotMatch(pixDeps, /showPaymentAwaiting/);
  assert.match(cardDeps, /showPaymentAwaiting/);
  assert.doesNotMatch(cardDeps, /showPaymentExpired/);
  assert.match(googlePayDeps, /showPaymentAwaiting/);
  assert.doesNotMatch(googlePayDeps, /showPaymentExpired/);

  for (const helper of ["buildAmandaWhatsAppUrl", "goHomeFromSheet", "openStudioSuccessScreen", "discountedAmountCents"]) {
    assert.match(paymentCommon, new RegExp(`function ${helper}\\(`));
  }
  assert.doesNotMatch(pix, /function (buildAmandaWhatsAppUrl|goHomeFromSheet|openStudioSuccessScreen|discountedAmountCents)\(/);
  assert.doesNotMatch(js, /\b(savePixSession|clearPixSession|setupPixPaymentSection|updatePixReopenNote|saveCardSession|clearCardSession|unmountCardBrick|setupCardPaymentSection|updateCardReopenNote|saveGooglePaySession|clearGooglePaySession|loadGooglePaySession|unmountGooglePay|extractGooglePayToken|setupGooglePayPaymentSection|updateGooglePayReopenNote)\b/);
  assert.match(card, /loadMercadoPagoSdk/); // API interna consumida pelo Google Pay.
});

test("helpers de pagamento são inicializados antes da UI e fecham o sheet correto", () => {
  const bridgeIndex = js.indexOf("const paymentBridge = {};");
  const helpersIndex = js.indexOf("const { buildAmandaWhatsAppUrl, goHomeFromSheet", bridgeIndex);
  const configureIndex = js.indexOf("configurePaymentStatusUI({");
  assert.ok(bridgeIndex >= 0 && helpersIndex > bridgeIndex && configureIndex > helpersIndex,
    "paymentCommon deve ser inicializado antes de configurePaymentStatusUI");
  const commonSetup = js.slice(bridgeIndex, configureIndex);
  for (const dependency of ["closePixSheet", "closeCardSheet", "closeGooglePaySheet"]) {
    assert.match(commonSetup, new RegExp(dependency + ": \\(\\) => paymentBridge\\."));
  }

  const originalDocument = globalThis.document;
  const closed = [];
  let scrolled = false;
  globalThis.document = {
    getElementById(id) {
      assert.equal(id, "inicio");
      return { scrollIntoView() { scrolled = true; } };
    },
  };
  try {
    const common = createPaymentCommon({
      CONFIG: { PIX_DISCOUNT_PERCENT: 5 },
      openPaidSuccessScreen() {},
      buildGoogleCalendarLink() { return ""; },
      formatBRL() { return ""; },
      closePixSheet() { closed.push("pix"); },
      closeCardSheet() { closed.push("card"); },
      closeGooglePaySheet() { closed.push("google-pay"); },
      closeActiveModal() { closed.push("other"); },
    });
    common.goHomeFromSheet("pixSheetModal");
    common.goHomeFromSheet("cardSheetModal");
    common.goHomeFromSheet("googlePaySheetModal");
    common.goHomeFromSheet("unknown");
    assert.deepEqual(closed, ["pix", "card", "google-pay", "other"]);
    assert.equal(scrolled, true);
  } finally {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  }
});

test("index.html carrega css/payments-v1.css e preserva IDs dos sheets", () => {
  assert.match(html, /<link rel="stylesheet" href="css\/payments-v1\.css" \/>/);
  for (const id of [
    "pixSheetModal",
    "pixSheetTitle",
    "pixSheetContent",
    "closePixSheetBtn",
    "cardSheetModal",
    "cardSheetTitle",
    "cardSheetContent",
    "closeCardSheetBtn",
    "googlePaySheetModal",
    "googlePaySheetTitle",
    "googlePaySheetContent",
    "closeGooglePaySheetBtn",
    "paidSuccessModal",
    "paidSuccessContent",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `ID ausente: ${id}`);
  }
});

test("Google Pay segue desligado em produção e sem G colorido na opção", () => {
  assert.match(dataJs, /MERCADOPAGO_GOOGLE_PAY_ENABLED:\s*false/);
  assert.match(html, /id="paymentOptionGooglePay"/);
  assert.match(html, /name="bookingPaymentMethod" value="google_pay"/);
  assert.doesNotMatch(html, /id="payGooglePayBtn"/);
  const googlePayOptionStart = html.indexOf('<label id="paymentOptionGooglePay"');
  const googlePayOptionEnd = html.indexOf("</label>", googlePayOptionStart);
  const googlePayOption = googlePayOptionStart >= 0 && googlePayOptionEnd >= 0
    ? html.slice(googlePayOptionStart, googlePayOptionEnd + "</label>".length)
    : "";
  assert.ok(googlePayOption, "opção Google Pay ausente");
  assert.doesNotMatch(googlePayOption, /google-icon|#EA4335|#4285F4|#FBBC05|#34A853/i);
});

test("Cartão usa apenas o Brick oficial do Mercado Pago e cobra valor cheio 1x", () => {
  assert.match(card, /bricksBuilder\.create\("cardPayment",\s*"cardBrickContainer"/);
  assert.match(card, /maxInstallments:\s*1/);
  assert.doesNotMatch(card, /name="cardNumber"|id="cardNumber"|id="cardCvv"|placeholder="0000 0000 0000 0000"/i);
  assert.match(card, /Valor cheio, à vista \(1x\)\. O desconto de \$\{CONFIG\.PIX_DISCOUNT_PERCENT\}% vale só no Pix\./);
  assert.match(card, /tokenizados no seu navegador pelo Brick oficial do Mercado Pago/);
});

test("Pix mantém janela de 30 min, contagem, QR, copia-e-cola e desconto de 5% só no Pix", () => {
  assert.match(dataJs, /PIX_DISCOUNT_PERCENT:\s*5/);
  assert.match(dataJs, /PIX_PAYMENT_WINDOW_MINUTES:\s*30/);
  assert.match(paymentCommon, /function discountedAmountCents\(price\)/);
  assert.match(pix, /pix-qr-image/);
  assert.match(pix, /pix-copy-text/);
  assert.match(pix, /pix-countdown/);
  assert.match(statusUi, /Prazo do Pix expirado/);
  assert.match(pix, /Gerar novo Pix/);
});

test("E-mail e CPF ficam só em memória (nunca persistidos em sessionStorage ou localStorage)", () => {
  const savePixBlock = pix.match(/function savePixSession[\s\S]*?\n}/);
  assert.ok(savePixBlock, "savePixSession não encontrado");
  assert.doesNotMatch(savePixBlock[0], /clientEmail|clientTaxId|cpf/i);

  const saveCardBlock = card.match(/function saveCardSession[\s\S]*?\n}/);
  assert.ok(saveCardBlock, "saveCardSession não encontrado");
  assert.doesNotMatch(saveCardBlock[0], /clientEmail|clientTaxId|cpf/i);

  const saveGpBlock = googlePay.match(/function saveGooglePaySession[\s\S]*?\n}/);
  assert.ok(saveGpBlock, "saveGooglePaySession não encontrado");
  assert.doesNotMatch(saveGpBlock[0], /clientEmail|clientTaxId|cpf/i);
});

test("Todos os desfechos existem com saídas claras, sem Meus agendamentos e sem política 24h inventada", () => {
  assert.match(statusUi, /function showPaymentProcessing\(/);
  assert.match(statusUi, /Enviado/);
  assert.match(statusUi, /Confirmando com o banco/);
  assert.match(statusUi, /Reservado/);
  assert.match(statusUi, /Não feche esta tela/);

  assert.match(statusUi, /function showPaymentAwaiting\(/);
  assert.match(statusUi, /Não pague de novo — avisaremos no WhatsApp/);

  assert.match(statusUi, /function showPaymentExpired\(/);

  assert.match(statusUi, /function showPaymentDeclined\(/);
  assert.match(statusUi, /Nenhuma cobrança foi feita e seu horário continua reservado/);
  assert.match(statusUi, /Tentar outro cartão/);
  assert.match(statusUi, /Pagar com Pix \(−5%\)/);

  assert.match(statusUi, /function showPaymentSuccess\(/);
  assert.match(statusUi, /title = "Pagamento confirmado"/);
  assert.match(statusUi, /Chegue 10 minutinhos antes/);
  assert.match(statusUi, /Falar com a Amanda/);
  assert.match(statusUi, /Voltar ao início/);

  assert.match(paymentCommon, /function openStudioSuccessScreen\(/);
  assert.match(paymentCommon, /method: "studio"/);
  assert.match(statusUi, /Você paga no estúdio no dia do procedimento/);
  assert.match(statusUi, /Pix, cartão ou dinheiro/);
  assert.match(statusUi, /v1-paid-success-screen--studio/);

  const successBlock = statusUi.match(/function showPaymentSuccess[\s\S]*?\n\}/);
  assert.ok(successBlock, "showPaymentSuccess não encontrado");
  assert.doesNotMatch(successBlock[0], /Meus agendamentos/i);
  assert.doesNotMatch(successBlock[0], /24h|24 horas|sem custo até/i);
});

test("css/payments-v1.css implementa padding dinâmico, backwards, foco 3px, alvo 44px e reduced motion", () => {
  assert.match(css, /padding:\s*0 0 max\(0px, 100lvh - 100dvh\);/);
  assert.match(css, /animation-fill-mode:\s*backwards;/);
  assert.match(css, /:focus-visible\s*\{[^}]*outline:\s*3px solid/s);
  assert.match(css, /min-height:\s*44px;/);
  assert.match(css, /@media \(prefers-reduced-motion:\s*reduce\)/);
  assert.match(css, /payReducedFade 120ms ease-out both !important/);
  assert.match(css, /stroke-dashoffset:\s*0\s*!important/);
});

test("Escape e closeActiveModal reconhecem todos os sheets e a tela final paga", () => {
  assert.ok(js.includes('else if (activeModalId === "paidSuccessModal") closeActiveModal("paidSuccessModal");'));
  assert.match(js, /document\.querySelector\("\.modal-backdrop:not\(\.hidden\)"\)/);
  assert.doesNotMatch(js, /studioSuccessSheetModal|openStudioSuccessSheet/);
});

test("Sheet Pix pede e-mail, não CPF", () => {
  const pixSetup = pix.slice(
    pix.indexOf("function setupPixPaymentSection"),
    pix.indexOf("function openPixSheet")
  );
  assert.match(pixSetup, /pix-email/);
  assert.doesNotMatch(pixSetup, /pix-tax-id|taxIdInput|isValidPixCpf|maskPixCpf|CPF para gerar a cobrança/);
});


test("tela final paga dedicada preserva os estados pendentes e oferece agenda/WhatsApp", () => {
  assert.match(html, /id="paidSuccessModal"/);
  assert.match(html, /v1-sparkle--tl/);
  assert.match(statusUi, /function openPaidSuccessScreen\(/);
  assert.match(pix, /method: "pix"/);
  assert.match(card, /method: "card"/);
  assert.match(googlePay, /method: "google_pay"/);
  assert.match(statusUi, /Adicionar à agenda/);
  assert.match(statusUi, /Falar com a Amanda/);
  assert.match(statusUi, /Voltar ao início/);
  assert.match(statusUi, /RG Mall · Engenho do Mato, Niterói/);
  assert.match(statusUi, /v1-paid-success-whatsapp-icon/);
  assert.match(statusUi, /v1-paid-success-map-pin/);
  assert.doesNotMatch(statusUi, /♧|⌖/);
  assert.match(css, /\.v1-paid-success-actions \.v1-paid-success-calendar:hover/);
  assert.match(css, /\.v1-paid-success-actions \.v1-paid-success-calendar:active/);
  assert.match(css, /\.v1-paid-success-screen--studio \.v1-success-halo/);
  assert.match(css, /linear-gradient\(145deg,#D9A13B 0%,#C9973F 100%\)/);
  assert.match(css, /@keyframes v1StudioSuccessHaloPulse/);
  assert.match(css, /@keyframes v1StudioSuccessCircleShimmer/);
  assert.match(css, /\.v1-paid-success-whatsapp \{ color: #231F1E; \}/);
  assert.match(css, /\.v1-paid-success-whatsapp-icon \{[^}]*color: #287A50;/);
  assert.doesNotMatch(statusUi.match(/function openPaidSuccessScreen\([\s\S]*?\n\}/)?.[0] || "", /24h|24 horas|sem custo até/i);
  assert.match(css, /@media \(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.v1-success-check[\s\S]*?stroke-dashoffset:\s*0/);
});


test("Cartão: retry após recusa no polling reinicia o estado da tentativa", () => {
  const reset = card.match(/const resetForRetry = \(\) => \{([\s\S]*?)\n  \};/)?.[1] || "";
  assert.match(reset, /stopCardTimers\(\)/);
  assert.match(reset, /finished = false/);
  assert.match(reset, /pollAttempts = 0/);
  assert.match(reset, /order = null/);
  assert.match(reset, /cardSheetState\.finished = false/);
  assert.match(reset, /cardSheetState\.paid = false/);
  assert.match(reset, /cardSheetState\.order = null/);
  const retryCallback = card.match(/onRetry: \(\) => \{([\s\S]*?)\n      \}/)?.[1] || "";
  const retryButton = card.match(/retryBtn\.addEventListener\("click", \(\) => \{([\s\S]*?)\n  \}\);/)?.[1] || "";
  for (const callback of [retryCallback, retryButton]) {
    assert.match(callback, /resetForRetry\(\)/);
    assert.match(callback, /showBrickChrome\(\)[\s\S]*void renderBrick\(\)/);
  }
  assert.match(card, /if \(!order\?\.orderId \|\| finished\) return/);
  assert.match(card, /fetchCardOrderStatus\(order\.orderId\)/);
  assert.match(card, /updated\.status === "PAID"[\s\S]*finishPaid\(\)/);
  assert.match(card, /\["DECLINED", "CANCELED", "EXPIRED"\][\s\S]*finished = true/);
});

test("Google Pay: retry após recusa no polling reinicia o estado da tentativa", () => {
  const reset = googlePay.match(/const resetForRetry = \(\) => \{([\s\S]*?)\n  \};/)?.[1] || "";
  assert.match(reset, /stopGooglePayTimers\(\)/);
  assert.match(reset, /finished = false/);
  assert.match(reset, /pollAttempts = 0/);
  assert.match(reset, /order = null/);
  assert.match(reset, /googlePaySheetState\.finished = false/);
  assert.match(reset, /googlePaySheetState\.paid = false/);
  assert.match(reset, /googlePaySheetState\.order = null/);
  const retryCallback = googlePay.match(/onRetry: \(\) => \{([\s\S]*?)\n      \}/)?.[1] || "";
  const retryButton = googlePay.match(/retryBtn\.addEventListener\("click", \(\) => \{([\s\S]*?)\n  \}\);/)?.[1] || "";
  for (const callback of [retryCallback, retryButton]) {
    assert.match(callback, /resetForRetry\(\)/);
    assert.match(callback, /showChrome\(\)[\s\S]*void renderGooglePay\(\)/);
  }
  assert.match(googlePay, /if \(!order\?\.orderId \|\| finished\) return/);
  assert.match(googlePay, /fetchGooglePayOrderStatus\(order\.orderId\)/);
  assert.match(googlePay, /updated\.status === "PAID"[\s\S]*finishPaid\(\)/);
  assert.match(googlePay, /\["DECLINED", "CANCELED", "EXPIRED"\][\s\S]*finished = true/);
});


class PaymentFlowFakeElement {
  constructor() {
    this.children = [];
    this.listeners = new Map();
    this.nodes = new Map();
    this.classes = new Set();
    this.classList = {
      add: (...names) => names.forEach((name) => this.classes.add(name)),
      remove: (...names) => names.forEach((name) => this.classes.delete(name)),
      toggle: (name, force) => {
        if (force === undefined ? !this.classes.has(name) : force) this.classes.add(name);
        else this.classes.delete(name);
      },
      contains: (name) => this.classes.has(name),
    };
  }
  set innerHTML(value) { this._innerHTML = value; }
  get innerHTML() { return this._innerHTML || ""; }
  appendChild(child) { this.children.push(child); return child; }
  querySelector(selector) {
    if (!this.nodes.has(selector)) this.nodes.set(selector, new PaymentFlowFakeElement());
    return this.nodes.get(selector);
  }
  addEventListener(type, callback) { this.listeners.set(type, callback); }
  remove() { this.removed = true; }
}

async function exercisePaymentRetryAfterPollingDecline({
  createModule, openMethod, fetchDependency, createDependency, sessionKey, paymentMethod,
}) {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const content = new PaymentFlowFakeElement();
  const sessions = new Map();
  const timers = [];
  const brickInstances = [];
  const declinedStates = [];
  const paidScreens = [];
  const polledOrderIds = [];
  const statusQueue = [
    ...Array.from({ length: 119 }, () => ({ status: "IN_ANALYSIS" })),
    { status: "DECLINED" },
    { status: "IN_ANALYSIS" },
    { status: "PAID" },
  ];
  let createdOrderCount = 0;

  class FakeMercadoPago {
    constructor() {}
    bricks() {
      return {
        create: async (type, containerId, configuration) => {
          brickInstances.push({ type, containerId, callbacks: configuration.callbacks });
          return { unmount: async () => {} };
        },
      };
    }
  }

  globalThis.document = {
    getElementById(id) {
      assert.equal(id, paymentMethod === "card" ? "cardSheetContent" : "googlePaySheetContent");
      return content;
    },
    createElement() { return new PaymentFlowFakeElement(); },
    querySelector() { return null; },
  };
  globalThis.window = { MercadoPago: FakeMercadoPago };
  globalThis.setInterval = (callback, delay) => {
    const timer = { callback, delay, cleared: false };
    timers.push(timer);
    return timer;
  };
  globalThis.clearInterval = (timer) => {
    if (timer) timer.cleared = true;
  };

  const dependencies = {
    CONFIG: {
      MERCADOPAGO_CARD_ENABLED: true,
      MERCADOPAGO_GOOGLE_PAY_ENABLED: true,
      MERCADOPAGO_PUBLIC_KEY: "TEST_PUBLIC_KEY",
      GOOGLE_PAY_ENVIRONMENT: "TEST",
      GOOGLE_PAY_MERCHANT_NAME: "Atelier Cílios",
      PIX_DISCOUNT_PERCENT: 5,
      STUDIO_NAME: "Atelier Cílios",
    },
    saveSession(key, value) { sessions.set(key, structuredClone(value)); },
    loadSession(key) { return sessions.get(key) || null; },
    clearSession(key) { sessions.delete(key); },
    showPaymentProcessing() {},
    showPaymentAwaiting() {},
    showPaymentDeclined(_section, state) { declinedStates.push(state); },
    showPaymentSuccess() {},
    openPaidSuccessScreen(_booking, state) { paidScreens.push(state); },
    getClientBookingSection() { return null; },
    showModal() {},
    closeActiveModal() {},
    buildGoogleCalendarLink() { return "https://calendar.example.test"; },
    formatBRL() { return "R$ 100,00"; },
    isPixEnabled() { return false; },
    openStudioSuccessScreen() {},
    loadPixSession() { return null; },
    openPixSheet() {},
    loadCardSession() { return null; },
    loadMercadoPagoSdk: async () => FakeMercadoPago,
    discountedAmountCents(value) { return Math.round(value * 95); },
  };
  dependencies[fetchDependency] = async (orderId) => {
    polledOrderIds.push(orderId);
    const next = statusQueue.shift();
    assert.ok(next, "resposta de status inesperada: a fila de respostas acabou");
    return next;
  };
  dependencies[createDependency] = async () => {
    createdOrderCount += 1;
    return {
      orderId: "order-00" + createdOrderCount,
      status: "IN_ANALYSIS",
      amountFormatted: "R$ 100,00",
    };
  };

  const booking = {
    proc: { id: "lash-volume", name: "Volume brasileiro", price: 100 },
    clientName: "Cliente de teste",
  };
  const apiResult = { eventId: "booking-event-001" };
  const getActiveTimer = () => [...timers].reverse().find((timer) => !timer.cleared);
  const flushAsync = async () => new Promise((resolve) => setImmediate(resolve));
  const waitForBrickCount = async (expected) => {
    for (let attempt = 0; attempt < 20 && brickInstances.length < expected; attempt += 1) {
      await flushAsync();
    }
    assert.equal(brickInstances.length, expected, "Brick " + expected + " não foi inicializado");
  };
  const submitPayment = async (instance) => {
    await instance.callbacks.onSubmit({
      token: "test-token",
      payment_method_id: "visa",
      payer: { email: "cliente@example.test" },
    }, { token: "test-token", paymentMethodId: "visa" });
    await flushAsync();
  };

  try {
    const module = createModule(dependencies);
    module[openMethod](booking, apiResult, { clientEmail: "cliente@example.test" });
    await waitForBrickCount(1);
    await submitPayment(brickInstances[0]);

    assert.equal(createdOrderCount, 1, "a primeira tentativa deve criar um pedido");
    assert.equal(sessions.get(sessionKey)?.orderId, "order-001");

    // Leva a primeira tentativa ao limite de 120 consultas e então recebe DECLINED.
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const timer = getActiveTimer();
      assert.ok(timer, "polling da primeira tentativa parou antes da consulta " + (attempt + 1));
      assert.equal(timer.delay, 5000);
      timer.callback();
      await flushAsync();
    }

    assert.equal(polledOrderIds.length, 120);
    assert.ok(polledOrderIds.every((id) => id === "order-001"));
    assert.equal(declinedStates.length, 1, "a recusa deve ser apresentada");
    assert.equal(sessions.has(sessionKey), false, "a sessão da tentativa recusada deve ser limpa");
    assert.equal(getActiveTimer(), undefined, "o polling terminal deve ser interrompido");

    // Executa o callback real entregue à UI de recusa, não o helper interno de reset.
    declinedStates[0].onRetry();
    await waitForBrickCount(2);
    await submitPayment(brickInstances[1]);

    assert.equal(createdOrderCount, 2, "o retry deve criar uma segunda tentativa");
    assert.equal(sessions.get(sessionKey)?.orderId, "order-002");

    // Sem zerar pollAttempts, este tick seria o 121º e não consultaria o servidor.
    const retryTimer = getActiveTimer();
    assert.ok(retryTimer, "o retry deve iniciar um novo polling");
    retryTimer.callback();
    await flushAsync();
    assert.equal(polledOrderIds.at(-1), "order-002",
      "o primeiro polling do retry deve consultar o novo orderId");

    const paidTimer = getActiveTimer();
    assert.ok(paidTimer, "o polling deve continuar enquanto a segunda tentativa está em análise");
    paidTimer.callback();
    await flushAsync();

    assert.deepEqual(polledOrderIds.slice(-2), ["order-002", "order-002"]);
    assert.equal(paidScreens.length, 1, "PAID deve abrir a tela de sucesso");
    assert.equal(paidScreens[0].method, paymentMethod);
    assert.equal(sessions.has(sessionKey), false, "a sessão deve ser limpa após PAID");
    assert.equal(getActiveTimer(), undefined, "o polling deve parar após PAID");
  } finally {
    globalThis.document = originalDocument;
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  }
}

test("Cartão: retry comportamental após DECLINED no 120º polling permite nova tentativa e PAID", async () => {
  const { createCardPaymentModule } = await import("../js/payments/card.js");
  await exercisePaymentRetryAfterPollingDecline({
    createModule: createCardPaymentModule,
    openMethod: "openCardSheet",
    fetchDependency: "fetchCardOrderStatus",
    createDependency: "createCardOrder",
    sessionKey: "atelier_card_pending",
    paymentMethod: "card",
  });
});

test("Google Pay: retry comportamental após DECLINED no 120º polling permite nova tentativa e PAID", async () => {
  const { createGooglePayPaymentModule } = await import("../js/payments/google-pay.js");
  await exercisePaymentRetryAfterPollingDecline({
    createModule: createGooglePayPaymentModule,
    openMethod: "openGooglePaySheet",
    fetchDependency: "fetchGooglePayOrderStatus",
    createDependency: "createGooglePayOrder",
    sessionKey: "atelier_google_pay_pending",
    paymentMethod: "google_pay",
  });
});
