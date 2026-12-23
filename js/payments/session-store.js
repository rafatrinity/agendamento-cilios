// sessionStorage is best-effort: private browsing, sandboxing or browser policy
// can make it unavailable. Payment flows must continue in the current page.
export function saveSession(key, data) {
  try {
    const storage = globalThis.sessionStorage;
    if (!storage) return false;
    storage.setItem(key, JSON.stringify(data));
    return true;
  } catch {
    return false;
  }
}

export function loadSession(key, { onInvalid } = {}) {
  let raw;
  try {
    const storage = globalThis.sessionStorage;
    if (!storage) return null;
    raw = storage.getItem(key);
  } catch {
    return null;
  }

  if (!raw) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Invalid persisted data can be discarded without treating storage access
    // failures as corruption.
    try { onInvalid?.(); } catch { /* best-effort cleanup */ }
    return null;
  }

  // Payment sessions are objects. Valid JSON primitives, null and arrays
  // cannot represent a restorable session and must be discarded as well.
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    try { onInvalid?.(); } catch { /* best-effort cleanup */ }
    return null;
  }
  return parsed;
}

export function clearSession(key) {
  try {
    const storage = globalThis.sessionStorage;
    if (!storage) return false;
    storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}
