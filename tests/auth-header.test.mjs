import test from "node:test";
import assert from "node:assert/strict";

// Regressão #235: após o login Google nesta sessão, o botão do header deve
// mostrar o primeiro nome da pessoa (G + nome), e voltar para "Entrar" ao
// desconectar. Teste comportamental de updateGoogleUI com DOM mínimo.

class ElementStub {
  constructor() {
    this.textContent = "";
    this.value = "";
    this.title = "";
    this.attrs = {};
    const classes = new Set();
    this.classList = {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name)
    };
  }
  setAttribute(name, value) {
    this.attrs[name] = value;
  }
  removeAttribute(name) {
    delete this.attrs[name];
    if (name === "title") this.title = "";
  }
  getAttribute(name) {
    return this.attrs[name] ?? null;
  }
}

let elements = {};
globalThis.document = {
  getElementById: (id) => (elements[id] ??= new ElementStub())
};
const dispatched = [];
globalThis.window = {
  location: { pathname: "/", search: "" },
  dispatchEvent: (event) => dispatched.push(event.type)
};

const { state } = await import("../js/state.js");
const { updateGoogleUI, disconnectGoogleAccount } = await import("../js/auth.js");

function reset() {
  elements = {};
  dispatched.length = 0;
  state.googleUser = null;
}

test("sem login, botão do header mostra Entrar e sem data-signed-in", () => {
  reset();
  updateGoogleUI();
  assert.equal(elements.headerGoogleLabel.textContent, "Entrar");
  assert.equal(elements.headerGoogleBtn.getAttribute("data-signed-in"), null);
  assert.equal(elements.headerGoogleBtn.title, "");
  assert.match(elements.headerGoogleBtn.getAttribute("aria-label"), /Entrar com Google/);
});

test("após login, botão mostra o primeiro nome e pré-preenche nome/e-mail", () => {
  reset();
  state.googleUser = {
    name: "  Rafael   Pereira da Trindade ",
    email: "rafael@example.com",
    picture: ""
  };
  updateGoogleUI();
  assert.equal(elements.headerGoogleLabel.textContent, "Rafael");
  assert.equal(elements.headerGoogleBtn.getAttribute("data-signed-in"), "true");
  assert.match(elements.headerGoogleBtn.getAttribute("aria-label"), /Rafael Pereira da Trindade/);
  assert.equal(elements.headerGoogleBtn.title, "rafael@example.com");
  assert.equal(elements.clientName.value, "  Rafael   Pereira da Trindade ");
  assert.equal(elements.clientEmail.value, "rafael@example.com");
  assert.deepEqual(dispatched, ["google-user-updated"]);
});

test("desconectar volta o botão para Entrar e limpa o estado visual", () => {
  reset();
  state.googleUser = { name: "Amanda Pereira", email: "amanda@example.com", picture: "" };
  updateGoogleUI();
  assert.equal(elements.headerGoogleLabel.textContent, "Amanda");

  disconnectGoogleAccount();
  assert.equal(state.googleUser, null);
  assert.equal(elements.headerGoogleLabel.textContent, "Entrar");
  assert.equal(elements.headerGoogleBtn.getAttribute("data-signed-in"), null);
  assert.equal(elements.headerGoogleBtn.title, "");
  assert.match(elements.headerGoogleBtn.getAttribute("aria-label"), /Entrar com Google/);
});

test("login sem nome mantém Entrar, mas marca a sessão como conectada", () => {
  reset();
  state.googleUser = { name: "", email: "sem.nome@example.com", picture: "" };
  updateGoogleUI();
  assert.equal(elements.headerGoogleLabel.textContent, "Entrar");
  assert.equal(elements.headerGoogleBtn.getAttribute("data-signed-in"), "true");
  assert.match(elements.headerGoogleBtn.getAttribute("aria-label"), /sem\.nome@example\.com/);
});

test("login com nome só de espaços cai para o e-mail no aria-label", () => {
  reset();
  state.googleUser = { name: "   ", email: "espacos@example.com", picture: "" };
  updateGoogleUI();
  assert.equal(elements.headerGoogleLabel.textContent, "Entrar");
  assert.equal(elements.headerGoogleBtn.getAttribute("data-signed-in"), "true");
  assert.match(elements.headerGoogleBtn.getAttribute("aria-label"), /espacos@example\.com/);
});
