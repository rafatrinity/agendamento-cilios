import assert from "node:assert/strict";
import test from "node:test";
import { saveSession, loadSession, clearSession } from "../js/payments/session-store.js";

function withSessionStorage(run) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const values = new Map();
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      setItem(key, value) { values.set(String(key), String(value)); },
      getItem(key) { return values.get(String(key)) ?? null; },
      removeItem(key) { values.delete(String(key)); },
    },
  });
  try { run(); }
  finally {
    if (descriptor) Object.defineProperty(globalThis, "sessionStorage", descriptor);
    else delete globalThis.sessionStorage;
  }
}

test("session-store round-trips structured payment state", () => {
  withSessionStorage(() => {
    const key = "atelier_test_payment";
    const data = { orderId: "order-123", status: "PENDING", amountFormatted: "R$ 123,50" };
    assert.equal(saveSession(key, data), true);
    assert.deepEqual(loadSession(key), data);
    assert.equal(clearSession(key), true);
    assert.equal(loadSession(key), null);
  });
});

test("session-store returns safe fallbacks when storage is unavailable or blocked", () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  try {
    Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: undefined });
    assert.equal(saveSession("missing", {}), false);
    assert.equal(loadSession("missing"), null);
    assert.equal(clearSession("missing"), false);
    Object.defineProperty(globalThis, "sessionStorage", { configurable: true, get() { throw new Error("blocked"); } });
    assert.equal(saveSession("blocked", {}), false);
    assert.equal(loadSession("blocked"), null);
    assert.equal(clearSession("blocked"), false);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "sessionStorage", descriptor);
    else delete globalThis.sessionStorage;
  }
});

test("session-store reports malformed JSON so the owning flow can clear it", () => {
  withSessionStorage(() => {
    let invalidCalls = 0;
    const clearInvalid = () => {
      invalidCalls += 1;
      clearSession("malformed");
    };
    for (const raw of ["{", "null", "false", "0", "\"\"", "[]"]) {
      globalThis.sessionStorage.setItem("malformed", raw);
      assert.equal(loadSession("malformed", { onInvalid: clearInvalid }), null);
      assert.equal(globalThis.sessionStorage.getItem("malformed"), null);
    }
    assert.equal(invalidCalls, 6);
  });
});

test("session-store does not report missing or inaccessible storage as malformed data", () => {
  withSessionStorage(() => {
    let invalidCalls = 0;
    assert.equal(loadSession("missing", { onInvalid: () => { invalidCalls += 1; } }), null);
    assert.equal(invalidCalls, 0);
  });
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  try {
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      get() { throw new Error("blocked"); },
    });
    let invalidCalls = 0;
    assert.equal(loadSession("blocked", { onInvalid: () => { invalidCalls += 1; } }), null);
    assert.equal(invalidCalls, 0);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "sessionStorage", descriptor);
    else delete globalThis.sessionStorage;
  }
});
