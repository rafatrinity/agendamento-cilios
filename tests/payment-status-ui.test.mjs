import assert from "node:assert/strict";
import test from "node:test";
import {
  configurePaymentStatusUI,
  showPaymentProcessing,
  showPaymentAwaiting,
  showPaymentExpired,
  showPaymentDeclined,
  showPaymentSuccess,
  openPaidSuccessScreen,
} from "../js/payments/status-ui.js";

// A small DOM test double that parses assigned HTML into a searchable tree.
// Unlike the previous fake, querySelector only returns nodes actually present
// in the parsed template, so missing markup/selectors cannot silently pass.
class FakeElement {
  constructor(tagName = "div") {
    this.tagName = tagName.toLowerCase();
    this.children = [];
    this.attributes = {};
    this.listeners = {};
    this._text = "";
    this._innerHTML = "";
    this.className = "";
    this.href = "";
    this.classList = {
      add: (...names) => { this.className = [...new Set([...this.className.split(/\\s+/).filter(Boolean), ...names])].join(" "); },
      remove: (...names) => { this.className = this.className.split(/\\s+/).filter((name) => name && !names.includes(name)).join(" "); },
      contains: (name) => this.className.split(/\\s+/).includes(name),
      toggle: (name, force) => {
        const enabled = force === undefined ? !this.classList.contains(name) : Boolean(force);
        if (enabled) this.classList.add(name);
        else this.classList.remove(name);
        return enabled;
      },
    };
  }
  set innerHTML(value) {
    this._innerHTML = String(value);
    this._text = "";
    this.children = [];
    const stack = [this];
    const tokens = this._innerHTML.match(/<!--[\\s\\S]*?-->|<[^>]+>|[^<]+/g) || [];
    const voidTags = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr", "path", "circle", "line"]);
    for (const token of tokens) {
      if (token.startsWith("<!--")) continue;
      if (token.startsWith("</")) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      if (token.startsWith("<")) {
        const match = token.match(/^<([a-zA-Z][\\w:-]*)([\\s\\S]*?)\\s*\\/?>$/);
        if (!match) continue;
        const element = new FakeElement(match[1]);
        const attrs = match[2];
        for (const attr of attrs.matchAll(/([\\w:-]+)(?:="([^"]*)")?/g)) {
          const name = attr[1];
          const value = attr[2] ?? "";
          element.setAttribute(name, value);
          if (name === "class") element.className = value;
          if (name === "href") element.href = value;
        }
        stack.at(-1).children.push(element);
        if (!voidTags.has(element.tagName) && !token.endsWith("/>")) stack.push(element);
        continue;
      }
      stack.at(-1)._text += token.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
    }
  }
  get innerHTML() { return this._innerHTML; }
  set textContent(value) { this._text = String(value); this.children = []; this._innerHTML = ""; }
  get textContent() { return this._text + this.children.map((child) => child.textContent).join(""); }
  setAttribute(name, value) { this.attributes[name] = String(value); if (name === "class") this.className = String(value); if (name === "href") this.href = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  removeAttribute(name) { delete this.attributes[name]; if (name === "href") this.href = ""; }
  matches(selector) {
    if (selector.startsWith(".")) return this.classList.contains(selector.slice(1));
    if (selector.startsWith("#")) return this.attributes.id === selector.slice(1);
    return this.tagName === selector.toLowerCase();
  }
  querySelector(selector) {
    for (const child of this.children) {
      if (child.matches(selector)) return child;
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }
  append(...elements) { this.children.push(...elements); }
  appendChild(element) { this.children.push(element); return element; }
  prepend(element) { this.children.unshift(element); }
  remove() { this.removed = true; }
  addEventListener(type, callback) { this.listeners[type] = callback; }
  scrollIntoView(options) { this.scrollOptions = options; }
}

function withDocument(run, elements = {}) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  globalThis.document = {
    createElement: (tag) => new FakeElement(tag),
    getElementById: (id) => elements[id] || null,
  };
  try { run(); }
  finally {
    if (descriptor) Object.defineProperty(globalThis, "document", descriptor);
    else delete globalThis.document;
  }
}

function configureDependencies(overrides = {}) {
  configurePaymentStatusUI({
    buildAmandaWhatsAppUrl: (message) => `https://wa.me/5500000000000?text=${encodeURIComponent(message)}`,
    goHomeFromSheet: () => {},
    formatBRL: (value) => `R$ ${value}`,
    closeActiveModal: () => {},
    showModal: () => {},
    getActiveModalId: () => null,
    setActiveModalId: () => {},
    ...overrides,
  });
}

test("status UI renders processing steps and announces progress accessibly", () => {
  withDocument(() => {
    configureDependencies();
    const section = new FakeElement();
    const result = showPaymentProcessing(section, { title: "Confirmando Pix", subtitle: "Aguarde a resposta do banco.", activeStep: 1 });
    assert.equal(result.attributes.role, "status");
    assert.equal(result.attributes["aria-live"], "polite");
    assert.equal(result.querySelector(".pay-v1-outcome-title").textContent, "Confirmando Pix");
    assert.equal(result.querySelector(".pay-v1-outcome-text").textContent, "Aguarde a resposta do banco.");
    assert.equal(result.querySelectorAll ? result.querySelectorAll(".pay-v1-step").length : result.querySelector(".pay-v1-steps").children.length, 3);
    assert.equal(section.children[0], result);
  });
});

test("status UI renders awaiting actions and routes the home action through its callback", () => {
  withDocument(() => {
    let homeCalls = 0;
    configureDependencies({ goHomeFromSheet: () => { homeCalls += 1; } });
    const result = showPaymentAwaiting(new FakeElement(), { procName: "Volume Brasileiro", amountFormatted: "R$ 150,00", sheetId: "pixSheetModal" });
    assert.equal(result.attributes.role, "status");
    assert.equal(result.querySelector(".pay-v1-outcome-detail").textContent, "R$ 150,00 · Volume Brasileiro");
    const actions = result.querySelector(".pay-v1-actions").children;
    assert.equal(actions.length, 2);
    assert.equal(actions[0].tagName, "a");
    assert.match(actions[0].href, /^https:\\/\\/wa\\.me\\//);
    actions[1].listeners.click();
    assert.equal(homeCalls, 1);
  });
});

test("expired Pix exposes only eligible actions and invokes the selected recovery callback", () => {
  withDocument(() => {
    let regenerate = 0;
    let useCard = 0;
    let payAtStudio = 0;
    configureDependencies();
    const result = showPaymentExpired(new FakeElement(), {
      procName: "Volume Brasileiro",
      fullPriceFormatted: "R$ 200,00",
      discountedFormatted: "R$ 190,00",
      canUseCard: true,
      onRegeneratePix: () => { regenerate += 1; },
      onUseCard: () => { useCard += 1; },
      onPayAtStudio: () => { payAtStudio += 1; },
    });
    assert.equal(result.querySelector(".pay-v1-outcome-title").textContent, "Prazo do Pix expirado");
    const actions = result.querySelector(".pay-v1-actions").children;
    assert.equal(actions.length, 4);
    assert.equal(actions[0].textContent, "Gerar novo Pix · R$ 190,00");
    assert.equal(actions[1].textContent, "Pagar no cartão · R$ 200,00");
    actions[0].listeners.click();
    actions[1].listeners.click();
    actions[3].listeners.click();
    assert.deepEqual([regenerate, useCard, payAtStudio], [1, 1, 1]);
    assert.equal(showPaymentExpired(new FakeElement(), { canUseCard: false }).querySelector(".pay-v1-actions").children.length, 2);
  });
});

test("declined card exposes retry and Pix only when enabled", () => {
  withDocument(() => {
    let retry = 0;
    let pix = 0;
    let studio = 0;
    configureDependencies();
    const result = showPaymentDeclined(new FakeElement(), {
      procName: "Volume Brasileiro",
      fullPriceFormatted: "R$ 200,00",
      discountedFormatted: "R$ 190,00",
      canRetry: true,
      retryLabel: "Tentar novamente",
      canUsePix: true,
      onRetry: () => { retry += 1; },
      onUsePix: () => { pix += 1; },
      onPayAtStudio: () => { studio += 1; },
    });
    assert.equal(result.attributes.role, "alert");
    assert.equal(result.querySelector(".pay-v1-outcome-title").textContent, "Pagamento não aprovado");
    const actions = result.querySelector(".pay-v1-actions").children;
    assert.equal(actions.length, 4);
    actions[0].listeners.click();
    actions[1].listeners.click();
    actions[3].listeners.click();
    assert.deepEqual([retry, pix, studio], [1, 1, 1]);
    assert.equal(showPaymentDeclined(new FakeElement(), { canRetry: false, canUsePix: false }).querySelector(".pay-v1-actions").children.length, 2);
  });
});

test("status UI inserts user-provided content as text, not parsed markup", () => {
  withDocument(() => {
    configureDependencies();
    const result = showPaymentSuccess(new FakeElement(), {
      title: "<img src=x onerror=alert(1)>",
      amountFormatted: "R$ 150,00",
      procName: "<script>alert(1)</script>",
    });
    const title = result.querySelector(".payment-success-title");
    assert.equal(title.textContent, "<img src=x onerror=alert(1)>");
    assert.equal(title.children.length, 0);
    assert.equal(result.querySelector(".payment-success-detail").textContent, "R$ 150,00 · <script>alert(1)</script>");
    assert.equal(title.innerHTML, "");
    assert.equal(result.querySelector(".pay-v1-actions").children.length, 2);
  });
});

test("paid success screen renders studio payment details, links, closes the source sheet and opens success modal", () => {
  const modal = new FakeElement();
  modal.innerHTML = '<div class="v1-paid-success-screen"></div>';
  const content = new FakeElement();
  const sourceSheet = new FakeElement();
  const appointment = new FakeElement();
  const home = new FakeElement();
  let shownModal = null;
  let closedModal = null;
  let activeModal = "pixSheetModal";
  let resetActiveModal;
  configureDependencies({
    formatBRL: (value) => `R$ ${value.toFixed(2)}`,
    buildAmandaWhatsAppUrl: (message) => `https://wa.me/5500000000000?text=${encodeURIComponent(message)}`,
    closeActiveModal: (id) => { closedModal = id; },
    showModal: (id) => { shownModal = id; },
    getActiveModalId: () => activeModal,
    setActiveModalId: (value) => { resetActiveModal = value; activeModal = value; },
  });
  withDocument(() => {
    // withDocument uses this map to expose the same nodes a page would contain.
    openPaidSuccessScreen({
      clientName: "Maria Silva",
      dayLabel: "23/12/2026",
      time: "14:30",
      proc: { name: "Volume Brasileiro", durationMin: 90, price: 200 },
    }, { method: "studio", closeSheetId: "pixSheetModal", gcalUrl: "https://calendar.example/event" });
    const subtitle = content.querySelector(".v1-paid-success-subtitle");
    assert.match(subtitle.textContent, /paga no estúdio/);
    assert.equal(content.querySelector(".v1-paid-success-greeting").textContent, "Te esperamos, Maria.");
    assert.equal(content.querySelector(".v1-paid-success-procedure").textContent, "Volume Brasileiro");
    assert.equal(content.querySelector(".v1-paid-success-date").textContent, "23/12/2026 · 14:30–16:00");
    assert.equal(content.querySelector(".v1-paid-success-amount").textContent, "R$ 200.00 · valor integral a pagar no dia");
    assert.equal(content.querySelector(".v1-paid-success-calendar").href, "https://calendar.example/event");
    assert.match(content.querySelector(".v1-paid-success-whatsapp").href, /^https:\\/\\/wa\\.me\\//);
    assert.equal(modal.querySelector(".v1-paid-success-screen").classList.contains("v1-paid-success-screen--studio"), true);
    assert.equal(sourceSheet.classList.contains("hidden"), true);
    assert.equal(resetActiveModal, null);
    assert.equal(shownModal, "paidSuccessModal");
    assert.equal(closedModal, null);
    content.querySelector(".v1-paid-success-home").listeners.click();
    assert.equal(closedModal, "paidSuccessModal");
    assert.equal(appointment.classList.contains("hidden"), true);
    assert.deepEqual(home.scrollOptions, { behavior: "smooth" });
  }, { paidSuccessModal: modal, paidSuccessContent: content, pixSheetModal: sourceSheet, seuAgendamento: appointment, inicio: home });
});

test("paid success screen disables calendar link when absent and safely ignores missing booking", () => {
  const content = new FakeElement();
  const modal = new FakeElement();
  modal.innerHTML = '<div class="v1-paid-success-screen"></div>';
  configureDependencies();
  withDocument(() => {
    assert.equal(openPaidSuccessScreen(null), undefined);
    openPaidSuccessScreen({ proc: { name: "Clássico", price: 120 }, time: "09:00" }, { method: "pix" });
    const calendar = content.querySelector(".v1-paid-success-calendar");
    assert.equal(calendar.getAttribute("aria-disabled"), "true");
    assert.equal(calendar.getAttribute("href"), null);
    assert.equal(content.querySelector(".v1-paid-success-amount").textContent, "Pagamento via Pix");
  }, { paidSuccessModal: modal, paidSuccessContent: content });
});
