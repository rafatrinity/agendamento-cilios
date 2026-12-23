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

export function loadSession(key) {
  try {
    const storage = globalThis.sessionStorage;
    if (!storage) return null;
    const raw = storage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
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
