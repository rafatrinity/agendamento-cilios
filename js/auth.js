import { CONFIG } from "./data.js";
import { state } from "./state.js";
import { showToast } from "./ui.js";

function prefillSessionFields(user) {
  if (!user) return;
  const nameInput = document.getElementById("clientName");
  if (nameInput && !nameInput.value.trim() && user.name) {
    nameInput.value = user.name;
  }
  const emailInput = document.getElementById("clientEmail");
  if (emailInput && !emailInput.value.trim() && user.email) {
    emailInput.value = user.email;
  }
}

export function updateGoogleUI({ onRenderSlots } = {}) {
  const headerBtn = document.getElementById("headerGoogleBtn");
  const headerLabel = document.getElementById("headerGoogleLabel");
  const discBox = document.getElementById("googleDisconnectedBox");
  const connBox = document.getElementById("googleConnectedBox");

  // Decisão de produto: não há login persistente nem estado logado no header.
  // O botão "Entrar" apenas pré-preenche nome e e-mail na sessão atual.
  if (headerLabel) {
    headerLabel.textContent = "Entrar";
  }
  if (headerBtn) {
    headerBtn.setAttribute(
      "aria-label",
      "Entrar com Google para preencher nome e e-mail nesta sessão"
    );
    headerBtn.removeAttribute("data-signed-in");
  }

  if (state.googleUser) {
    discBox?.classList.add("hidden");
    connBox?.classList.remove("hidden");
    const avatar = document.getElementById("userAvatar");
    const connectedName = document.getElementById("connectedUserName");
    const connectedEmail = document.getElementById("connectedUserEmail");
    if (avatar) avatar.textContent = (state.googleUser.name || "C").charAt(0).toUpperCase();
    if (connectedName) connectedName.textContent = state.googleUser.name || "Cliente Google";
    if (connectedEmail) connectedEmail.textContent = state.googleUser.email || "";
    prefillSessionFields(state.googleUser);
  } else {
    discBox?.classList.remove("hidden");
    connBox?.classList.add("hidden");
  }
  onRenderSlots?.();
  window.dispatchEvent(new Event("google-user-updated"));
}

let onAuthChangeCallback = null;

function parseJwt(token) {
  const base64Url = token.split(".")[1];
  const base64 = base64Url.replace(/-/g, "+").replace(/_/g, "/");
  const jsonPayload = decodeURIComponent(
    atob(base64)
      .split("")
      .map((c) => "%" + ("00" + c.charCodeAt(0).toString(16)).slice(-2))
      .join("")
  );
  return JSON.parse(jsonPayload);
}

export function initGoogleIdentity({ onAuthChange } = {}) {
  if (typeof onAuthChange === "function") onAuthChangeCallback = onAuthChange;
  if (!CONFIG.GOOGLE_CLIENT_ID || !window.google?.accounts?.id || state.gsiInitialized) return;
  google.accounts.id.initialize({
    client_id: CONFIG.GOOGLE_CLIENT_ID,
    auto_select: false,
    cancel_on_tap_outside: true,
    callback: (response) => {
      try {
        const profile = parseJwt(response.credential);
        state.googleUser = {
          name: profile.name || "Cliente Google",
          email: profile.email || "",
          picture: profile.picture || ""
        };
        updateGoogleUI({ onRenderSlots: onAuthChangeCallback });
        showToast("Dados preenchidos com sua conta Google nesta sessão.");
      } catch {
        showToast("Não foi possível ler os dados do Google.");
      }
    }
  });
  state.gsiInitialized = true;
}

export function connectGoogleAccount({ onAuthChange } = {}) {
  if (!CONFIG.GOOGLE_CLIENT_ID || !window.google?.accounts?.id) {
    showToast("Serviço de login Google ainda carregando. Tente novamente.");
    return;
  }
  initGoogleIdentity({ onAuthChange });
  google.accounts.id.prompt((notification) => {
    if (notification.isNotDisplayed() || notification.isSkippedMoment()) {
      const discBox = document.getElementById("googleDisconnectedBox");
      if (discBox && !document.getElementById("gsiFallbackBtn")) {
        const wrap = document.createElement("div");
        wrap.id = "gsiFallbackBtn";
        wrap.style.marginTop = "8px";
        discBox.appendChild(wrap);
        google.accounts.id.renderButton(wrap, { theme: "outline", size: "large", text: "signin_with" });
      }
      showToast("Use o botão do Google abaixo para preencher seus dados.");
    }
  });
}

export function disconnectGoogleAccount({ onAuthChange } = {}) {
  state.googleUser = null;
  state.accessToken = null;
  updateGoogleUI({ onRenderSlots: onAuthChange ?? onAuthChangeCallback });
  showToast("Dados Google removidos desta sessão.");
}
