import assert from "node:assert/strict";
import test from "node:test";
import { saveSession, loadSession, clearSession } from "../js/payments/session-store.js";

test("session-store round-trips structured payment state", () => {
  const key = "atelier_test_payment";
  const data = { orderId: "order-123", status: "PENDING", amountFormatted: "R$ 123,50" };
  assert.equal(saveSession(key, data), true);
  assert.deepEqual(loadSession(key), data);
  assert.equal(clearSession(key), true);
  assert.equal(loadSession(key), null);
});

test("session-store fails closed when storage is unavailable", () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  try {
    Object.defineProperty(globalThis, "sessionStorage", { configurable: true, get() { throw new Error("blocked"); } });
    assert.equal(saveSession("blocked", {}), false);
    assert.equal(loadSession("blocked"), null);
    assert.equal(clearSession("blocked"), false);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "sessionStorage", descriptor);
    else delete globalThis.sessionStorage;
  }
});
