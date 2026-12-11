import { renderSlots } from "./main.js";
import { CONFIG } from "./data.js";
import { state } from "./state.js";
import { showToast } from "./ui.js";

export function updateGoogleUI() {
  const headerLabel = document.getElementById("headerGoogleLabel");
  const discBox = document.getElementById("googleDisconnectedBox");
  const connBox = document.getElementById("googleConnectedBox");
  const nameInput = document.getElementById("clientName");

  if (state.googleUser) {
    headerLabel.textContent = state.googleUser.name.split(" ")[0];
    discBox.classList.add("hidden");
    connBox.classList.remove("hidden");
    document.getElementById("userAvatar").textContent = state.googleUser.name.charAt(0).toUpperCase();
    document.getElementById("connectedUserName").textContent = state.googleUser.name;
    document.getElementById("connectedUserEmail").textContent = state.googleUser.email;
    if (!nameInput.value.trim()) {
      nameInput.value = state.googleUser.name;
    }
  } else {
    headerLabel.textContent = "Entrar";
    discBox.classList.remove("hidden");
    connBox.classList.add("hidden");
  }
  renderSlots();
  window.dispatchEvent(new Event("google-user-updated"));
}

export function parseJwt(token) {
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

export function initGoogleIdentity() {
  if (!CONFIG.GOOGLE_CLIENT_ID || !window.google?.accounts?.id || state.gsiInitialized) return;
  google.accounts.id.initialize({
    client_id: CONFIG.GOOGLE_CLIENT_ID,
    callback: (response) => {
      try {
        const profile = parseJwt(response.credential);
        state.googleUser = {
          name: profile.name || "Cliente Google",
          email: profile.email || "",
          picture: profile.picture || ""
        };
        updateGoogleUI();
        showToast("Conta Google conectada!");
      } catch {
        showToast("Não foi possível ler os dados do Google.");
      }
    }
  });
  state.gsiInitialized = true;
}

export function connectGoogleAccount() {
  if (!CONFIG.GOOGLE_CLIENT_ID || !window.google?.accounts?.id) {
    showToast("Serviço de login Google ainda carregando. Tente novamente.");
    return;
  }
  initGoogleIdentity();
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
      showToast("Use o botão do Google abaixo para entrar.");
    }
  });
}

export function disconnectGoogleAccount() {
  state.googleUser = null;
  state.accessToken = null;
  updateGoogleUI();
  showToast("Conta Google desconectada.");
}

