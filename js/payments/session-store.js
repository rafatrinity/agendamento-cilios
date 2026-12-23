// sessionStorage is best-effort: private browsing, sandboxing or browser policy
// can make it unavailable. Payment flows must continue in the current page.
export function saveSession(key, data) {
  try {
    globalThis.sessionStorage?.setItem(key, JSON.stringify(data));
    return true;
  } catch {
    return false;
  }
}

export function loadSession(key) {
  try {
    const raw = globalThis.sessionStorage?.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function clearSession(key) {
  try {
    globalThis.sessionStorage?.removeItem(key);
    return true;
  } catch {
    return false;
  }
}
