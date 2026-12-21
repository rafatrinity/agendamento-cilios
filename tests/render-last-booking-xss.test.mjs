import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";

test("renderLastBooking trata nome do procedimento e da cliente como texto", async () => {
  const source = await readFile(new URL("../js/main.js", import.meta.url), "utf8");
  const start = source.indexOf("function renderLastBooking(");
  const end = source.indexOf("\nfunction ", start + 1);
  assert.ok(start >= 0 && end > start, "renderLastBooking deve existir");

  const malicious = '<img src=x onerror=alert(1)>';
  const card = { innerHTML: "" };
  const section = { classList: { remove() {} } };
  const context = {
    document: { getElementById: (id) => id === "lastBookingCard" ? card : null },
    getClientBookingSection: () => section,
    escapeHtml: (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    })[character]),
    formatBRL: () => "R$ 100,00",
    STUDIO_MAPS_URL: "https://maps.example/",
    CONFIG: { STUDIO_ADDRESS: "Endereço do estúdio" },
    isPixEnabled: () => false,
    isCardEnabled: () => false,
    isGooglePayEnabled: () => false,
    stopPixTimers() {},
    stopCardTimers() {},
    stopGooglePayTimers() {},
  };

  vm.runInNewContext(source.slice(start, end), context);
  context.renderLastBooking({
    proc: { name: malicious, price: 100 },
    dayLabel: malicious,
    time: "10:00",
    clientName: malicious,
    clientPhone: malicious,
  }, "https://calendar.example/event", {});

  const expectedText = "&lt;img src=x onerror=alert(1)&gt;";
  assert.equal(card.innerHTML.split(expectedText).length - 1, 4,
    "procedimento, data, nome e telefone devem ser escapados");
  assert.doesNotMatch(card.innerHTML, /<img\s+src=x\s+onerror=/i,
    "o payload não pode virar elemento HTML executável");
  assert.match(card.innerHTML, /&lt;img/,
    "o payload deve permanecer representado como texto escapado");
});
