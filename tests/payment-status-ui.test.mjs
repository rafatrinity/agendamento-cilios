import assert from "node:assert/strict";
import test from "node:test";
import {
  configurePaymentStatusUI,
  showPaymentProcessing,
  showPaymentAwaiting,
  showPaymentSuccess,
} from "../js/payments/status-ui.js";

class FakeElement {
  constructor(tagName = "div") {
    this.tagName = tagName;
    this.children = [];
    this.attributes = {};
    this.listeners = {};
    this.className = "";
    this.textContent = "";
    this.href = "";
    this.classList = {
      values: new Set(),
      add: (...names) => names.forEach((name) => this.classList.values.add(name)),
      remove: (...names) => names.forEach((name) => this.classList.values.delete(name)),
      toggle: (name, force) => {
        const shouldAdd = force === undefined ? !this.classList.values.has(name) : force;
        if (shouldAdd) this.classList.values.add(name);
        else this.classList.values.delete(name);
        return shouldAdd;
      },
    };
  }
  set innerHTML(value) { this._innerHTML = value; }
  get innerHTML() { return this._innerHTML || ""; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  removeAttribute(name) { delete this.attributes[name]; }
  querySelector(selector) {
    if (!this.nodes) this.nodes = new Map();
    if (!this.nodes.has(selector)) this.nodes.set(selector, new FakeElement());
    return this.nodes.get(selector);
  }
  append(...elements) { this.children.push(...elements); }
  appendChild(element) { this.children.push(element); return element; }
  prepend(element) { this.children.unshift(element); }
  remove() { this.removed = true; }
  addEventListener(type, callback) { this.listeners[type] = callback; }
}

function withDocument(run) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  globalThis.document = { createElement: (tag) => new FakeElement(tag) };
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
    const result = showPaymentProcessing(section, {
      title: "Confirmando Pix",
      subtitle: "Aguarde a resposta do banco.",
      activeStep: 1,
    });
    assert.equal(result.attributes.role, "status");
    assert.equal(result.attributes["aria-live"], "polite");
    assert.equal(result.querySelector(".pay-v1-outcome-title").textContent, "Confirmando Pix");
    assert.equal(result.querySelector(".pay-v1-outcome-text").textContent, "Aguarde a resposta do banco.");
    assert.equal(result.querySelector(".pay-v1-steps").children.length, 3);
    assert.equal(section.children[0], result);
  });
});

test("status UI renders awaiting actions and routes the home action through its callback", () => {
  withDocument(() => {
    let homeCalls = 0;
    configureDependencies({ goHomeFromSheet: () => { homeCalls += 1; } });
    const section = new FakeElement();
    const result = showPaymentAwaiting(section, {
      procName: "Volume Brasileiro",
      amountFormatted: "R$ 150,00",
      sheetId: "pixSheetModal",
    });
    assert.equal(result.attributes.role, "status");
    assert.equal(result.querySelector(".pay-v1-outcome-detail").textContent, "R$ 150,00 · Volume Brasileiro");
    const actions = result.querySelector(".pay-v1-actions").children;
    assert.equal(actions.length, 2);
    assert.equal(actions[0].tagName, "a");
    assert.match(actions[0].href, /^https:\/\/wa\.me\//);
    assert.equal(actions[1].textContent, "Voltar ao início");
    actions[1].listeners.click();
    assert.equal(homeCalls, 1);
  });
});

test("status UI keeps user-provided payment details in text nodes and preserves the home callback", () => {
  withDocument(() => {
    let homeCalls = 0;
    configureDependencies({ goHomeFromSheet: () => { homeCalls += 1; } });
    const section = new FakeElement();
    const result = showPaymentSuccess(section, {
      title: "<img src=x onerror=alert(1)>",
      amountFormatted: "R$ 150,00",
      procName: "<script>alert(1)</script>",
    });
    assert.equal(result.querySelector(".payment-success-title").textContent, "<img src=x onerror=alert(1)>");
    assert.equal(result.querySelector(".payment-success-detail").textContent, "R$ 150,00 · <script>alert(1)</script>");
    assert.equal(result.querySelector(".payment-success-title").innerHTML, "");
    const actions = result.querySelector(".pay-v1-actions").children;
    assert.equal(actions.length, 2);
    actions[1].listeners.click();
    assert.equal(homeCalls, 1);
  });
});
