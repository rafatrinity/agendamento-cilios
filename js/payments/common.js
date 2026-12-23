// Shared helpers used by the Pix, card and Google Pay payment flows.
export function createPaymentCommon(deps) {
  const { CONFIG, openPaidSuccessScreen, buildGoogleCalendarLink, formatBRL, closePixSheet, closeCardSheet, closeGooglePaySheet, closeActiveModal } = deps;
  const AMANDA_WHATSAPP_NUMBER = "5521973844875";

  function buildAmandaWhatsAppUrl(message) {
    return `https://wa.me/${AMANDA_WHATSAPP_NUMBER}?text=${encodeURIComponent(message)}`;
  }

  function goHomeFromSheet(sheetId) {
    if (sheetId === "pixSheetModal") closePixSheet();
    else if (sheetId === "cardSheetModal") closeCardSheet();
    else if (sheetId === "googlePaySheetModal") closeGooglePaySheet();
    else closeActiveModal();
    const homeEl = document.getElementById("inicio");
    if (homeEl?.scrollIntoView) homeEl.scrollIntoView({ behavior: "smooth" });
  }

  function openStudioSuccessScreen(booking, closeSheetId = null) {
    if (!booking?.proc) return;
    openPaidSuccessScreen(booking, {
      gcalUrl: buildGoogleCalendarLink(booking),
      amountFormatted: formatBRL(booking.proc.price),
      method: "studio",
      closeSheetId,
    });
  }

  function discountedAmountCents(price) {
    return Math.round(Number(price) * 100 * (100 - CONFIG.PIX_DISCOUNT_PERCENT) / 100);
  }

  return { buildAmandaWhatsAppUrl, goHomeFromSheet, openStudioSuccessScreen, discountedAmountCents };
}
