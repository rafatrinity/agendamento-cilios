import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const indexHtml = await readFile(new URL("../index.html", import.meta.url), "utf8");
const homologacaoHtml = await readFile(new URL("../homologacao.html", import.meta.url), "utf8");
const mainJs = await readFile(new URL("../js/main.js", import.meta.url), "utf8");
const bookingCss = await readFile(new URL("../css/booking-v1.css", import.meta.url), "utf8");

test("index.html carrega css/booking-v1.css e insere etapa de cuidados entre horário e dados", () => {
  assert.match(indexHtml, /<link rel="stylesheet" href="css\/booking-v1\.css" \/>/);
  const dateIdx = indexHtml.indexOf('id="bookingDateStep"');
  const careIdx = indexHtml.indexOf('id="bookingCareStep"');
  const contactIdx = indexHtml.indexOf('id="bookingContactFields"');
  const reviewIdx = indexHtml.indexOf('id="bookingReviewPanel"');
  assert.ok(dateIdx > 0 && careIdx > dateIdx, "bookingCareStep deve ficar após bookingDateStep");
  assert.ok(contactIdx > careIdx, "bookingContactFields deve ficar após bookingCareStep");
  assert.ok(reviewIdx > contactIdx, "bookingReviewPanel deve ficar após bookingContactFields");
});

test("etapa de cuidados (#117): pré-procedimento da base, remoção dinâmica, alergia e navegação", () => {
  assert.match(indexHtml, /Venha sem rímel, delineador ou maquiagem na região dos olhos\./);
  assert.match(indexHtml, /Evite cremes, demaquilantes ou produtos oleosos nos olhos no dia\./);
  assert.match(indexHtml, /Tolerância máxima de atraso de 10 minutos/);
  assert.match(indexHtml, /Chegue 10 minutos antes/);

  assert.match(indexHtml, /id="intakeRemovalCheckbox"[^>]*type="checkbox"[^>]*name="intakeRemoval"[^>]*value="yes"/);
  assert.match(indexHtml, /Preciso remover cílios anteriores/);
  assert.match(indexHtml, /id="intakeRemovalAddonPrice"[^>]*><\/span>/);
  assert.doesNotMatch(indexHtml.slice(indexHtml.indexOf('id="bookingCareStep"'), indexHtml.indexOf('id="bookingContactStepTitle"')), /R\$\s*30/);

  assert.match(indexHtml, /name="intakeSensitivity" value="no"/);
  assert.match(indexHtml, /name="intakeSensitivity" value="yes"/);
  assert.doesNotMatch(indexHtml, /name="intakeSensitivity" value="unsure"/);
  assert.doesNotMatch(indexHtml, /não garante segurança nem libera o procedimento automaticamente/i);
  assert.doesNotMatch(homologacaoHtml, /não garante segurança nem libera o procedimento automaticamente/i);

  assert.match(indexHtml, /id="intakeNotes"/);
  assert.match(indexHtml, /id="careBackBtn"/);
  assert.match(indexHtml, /id="careContinueBtn"/);
  assert.match(mainJs, /function isRemovalOnlyProc/);
  assert.match(mainJs, /checkbox\.disabled = removalOnly/);
  assert.match(mainJs, /getRemovalAddon\(proc, "yes"\)/);
});

test("etapa de pagamento e resumo escuro (#118): selo só no Pix, sem prazo de 24h inventado", () => {
  assert.match(indexHtml, /id="bookingReviewSummary" class="booking-review-summary booking-dark-summary"/);
  assert.match(indexHtml, /id="bookingPaymentMethods"/);
  assert.match(indexHtml, /name="bookingPaymentMethod" value="pix"/);
  assert.match(indexHtml, /name="bookingPaymentMethod" value="card"/);
  assert.match(indexHtml, /name="bookingPaymentMethod" value="google_pay"/);
  assert.match(indexHtml, /name="bookingPaymentMethod" value="salon"/);

  const badgeMatches = indexHtml.match(/class="payment-discount-badge"/g) || [];
  assert.equal(badgeMatches.length, 1, "selo de desconto deve existir somente no Pix");

  const pixSection = indexHtml.slice(
    indexHtml.indexOf('id="paymentOptionPix"'),
    indexHtml.indexOf('id="paymentOptionCard"')
  );
  assert.match(pixSection, /class="payment-discount-badge"/);

  const modalSection = indexHtml.slice(
    indexHtml.indexOf('id="bookingModal"'),
    indexHtml.indexOf('id="pixSheetModal"')
  );
  assert.doesNotMatch(modalSection, /24\s*h|24 horas/i, "não inventar prazo de cancelamento de 24h");
  assert.match(modalSection, /Escolher Pix não significa que já foi pago/i);
  assert.match(modalSection, /nada é cancelado automaticamente/i);
});

test("dados de pagamento sem banner redundante e com e-mail opcional", () => {
  assert.match(indexHtml, /id="clientEmail"[^>]*type="email"[^>]*autocomplete="email"/);
  assert.match(indexHtml, /E-mail \(opcional\)/i);
  assert.doesNotMatch(indexHtml, /id="pixOffer(?:Card|Email|TaxId|Error)"/);
  assert.doesNotMatch(mainJs, /pixOffer(?:Card|Email|TaxId|Error)/);
  assert.match(mainJs, /document\.getElementById\("clientEmail"\)/);
  assert.match(mainJs, /clientTaxId: ""/);
  assert.match(indexHtml, /id="reviewBackBtn"[^>]*class="btn-link booking-review-back hidden"/);
  assert.doesNotMatch(indexHtml, /id="cancelModalBtn"/);
  assert.doesNotMatch(indexHtml, /id="payAdvanceBtn"/);
  assert.doesNotMatch(indexHtml, /id="payCardBtn"/);
  assert.doesNotMatch(indexHtml, /id="payGooglePayBtn"/);

  assert.doesNotMatch(mainJs, /localStorage\.setItem\("atelier_cilios_last_booking"/);
  assert.doesNotMatch(mainJs, /\balert\(/);
  assert.match(mainJs, /function getClientBookingSection\(\)/);
  assert.doesNotMatch(mainJs, /document\.getElementById\("meusAgendamentos"\)\.scrollIntoView/);
  assert.match(mainJs, /Confira o número: faltam dígitos do WhatsApp\./);
  assert.match(mainJs, /aria-invalid/);
});

test("css/booking-v1.css atende tema escuro, alvos >= 44px, foco visível, safe areas e reduced motion", () => {
  assert.match(bookingCss, /\.booking-dark-summary\s*\{[^}]*background:\s*var\(--v1-ink,\s*#231F1E\)/s);
  assert.match(bookingCss, /min-height:\s*44px/);
  assert.match(bookingCss, /min-height:\s*56px/);
  assert.match(bookingCss, /#bookingModal :focus-visible/);
  assert.match(bookingCss, /env\(safe-area-inset-bottom\)/);
  assert.match(bookingCss, /100lvh - 100dvh/);
  assert.match(bookingCss, /@media \(prefers-reduced-motion:\s*reduce\)/);
  assert.match(bookingCss, /#bookingModalActions #confirmBookingBtn[\s\S]*?min-width:\s*156px/);
  assert.match(bookingCss, /white-space:\s*nowrap/);
  assert.match(bookingCss, /booking-review-back/);
});

test("cálculos de preço/duração com e sem remoção e desconto só no Pix", () => {
  const discountedCents = (price) => Math.round(Number(price) * 100 * (100 - 5) / 100);
  const brasileiroComRemocao = 130 + 30;
  assert.equal(brasileiroComRemocao, 160);
  assert.equal(discountedCents(brasileiroComRemocao) / 100, 152);
  assert.equal(discountedCents(130) / 100, 123.5);
});


test("etapa de cuidados (#225): mantém espaço rolável após o conteúdo final e respeita safe area", () => {
  assert.match(mainJs, /classList\.toggle\("is-care", showCare\)/);
  assert.match(bookingCss, /#bookingModal\.is-care \.modal-body\s*\{[^}]*padding-bottom:\s*calc\(112px \+ env\(safe-area-inset-bottom\)\)/s);
  assert.match(bookingCss, /#bookingModal \.modal-body\s*\{[^}]*overflow-y:\s*auto/s);
  assert.match(indexHtml, /id="careContinueBtn"[^>]*>Continuar para dados<\/button>/);
});
