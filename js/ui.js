export function showToast(message) {
  const toast = document.getElementById("toast");
  toast.textContent = message;
  toast.classList.remove("hidden");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    toast.classList.add("hidden");
  }, 3600);
}

export function maskPhone(value) {
  const rawDigits = value.replace(/\D/g, "");
  const hasCountryCodeMarker = value.trim().startsWith("+");

  // Preserva o marcador enquanto a cliente digita +55; sem isso, a máscara
  // apagaria o "+" no primeiro input e trataria 55 como DDD.
  if (hasCountryCodeMarker && (rawDigits === "" || rawDigits === "5" || rawDigits === "55")) {
    return `+${rawDigits}`;
  }

  const nationalDigits = (hasCountryCodeMarker || rawDigits.length > 11) &&
      rawDigits.startsWith("55")
    ? rawDigits.slice(2)
    : rawDigits;
  const digits = nationalDigits.slice(0, 11);
  if (digits.length <= 2) return digits;
  if (digits.length <= 7) return `(${digits.slice(0, 2)}) ${digits.slice(2)}`;
  return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
}

