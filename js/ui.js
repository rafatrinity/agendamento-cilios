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
  const nationalDigits = (value.trim().startsWith("+") || rawDigits.length > 11) &&
      rawDigits.startsWith("55")
    ? rawDigits.slice(2)
    : rawDigits;
  const digits = nationalDigits.slice(0, 11);
  if (digits.length <= 2) return digits;
  if (digits.length <= 7) return `(${digits.slice(0, 2)}) ${digits.slice(2)}`;
  return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
}

