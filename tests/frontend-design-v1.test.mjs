// Auditoria da issue #227 — o que resta neste arquivo e por quê:
// - Comportamento observável (abrir/fechar, swipe, reabertura, reduced
//   motion, cascata efetiva, layout computado do modal de procedimento e
//   da waitlist) vive em tests/e2e/procedure-details-modal.spec.js e nos
//   smoke tests. As asserções textuais equivalentes sobre js/main.js/CSS
//   foram removidas daqui; renomear funções/variáveis ou reformatar o
//   código não deve quebrar aqueles cenários.
// - O que permanece é contrato estrutural/estático que o navegador não
//   expõe de forma mais direta ou que exigiria fluxos completos
//   (pagamento/sucesso) para observar: tokens e contraste, ausência de
//   tokens/keyframes órfãos ou colidentes, widget de consultoria
//   preservado e inerte nos dois HTML, estados CSS de controles, escala
//   tipográfica e a estrutura da revisão/pagamento (#150).
// - Nenhum teste abaixo deve validar comportamento por busca textual em
//   js/main.js; ao adicionar cobertura nova, prefira Playwright e só
//   mantenha regex quando o contrato for o próprio texto/estrutura.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const [css, homeCss, catalogCss, bookingCss, paymentsCss, scheduleCss, indexHtml, homologacaoHtml] = await Promise.all([
  readFile(new URL("../styles.css", import.meta.url), "utf8"),
  readFile(new URL("../css/home-v1.css", import.meta.url), "utf8"),
  readFile(new URL("../css/catalog-v1.css", import.meta.url), "utf8"),
  readFile(new URL("../css/booking-v1.css", import.meta.url), "utf8"),
  readFile(new URL("../css/payments-v1.css", import.meta.url), "utf8"),
  readFile(new URL("../css/schedule-v1.css", import.meta.url), "utf8"),
  readFile(new URL("../index.html", import.meta.url), "utf8"),
  readFile(new URL("../homologacao.html", import.meta.url), "utf8"),
]);

const allCss = [css, homeCss, catalogCss, bookingCss, paymentsCss, scheduleCss].join("\n");

const tokens = {
  "--v1-bg": "#FAF7F4",
  "--v1-surface": "#FFFFFF",
  "--v1-soft": "#F2ECE4",
  "--v1-ink": "#231F1E",
  "--v1-terracotta": "#A66353",
  "--v1-terracotta-dark": "#8C4F40",
  "--v1-gold": "#9E7B4F",
  "--v1-glow": "#D9A441",
  "--v1-blob-outline": "#C9973F",
  "--v1-error": "#C0392B",
  "--v1-error-soft": "#F0CACA",
  "--v1-error-ink": "#8F2118",
};

function luminance(hex) {
  const channels = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255);
  const linear = channels.map((channel) => (
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  ));
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrast(foreground, background) {
  const [lighter, darker] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (lighter + 0.05) / (darker + 0.05);
}

test("declara os tokens cromáticos únicos do Olhar Editorial", () => {
  for (const [name, value] of Object.entries(tokens)) {
    assert.match(css, new RegExp(`${name}:\\s*${value};`), `${name} deve ser ${value}`);
  }
});

test("não declara tokens customizados órfãos e preserva --shadow-soft", () => {
  for (const name of [
    "--ghost", "--primary", "--secondary", "--v1-gold-outline",
    "--warning", "--warning-bg", "--shadow", "--v1-stagger-duration",
    "--v1-shared-duration", "--v1-skeleton-duration",
  ]) {
    assert.doesNotMatch(
      allCss,
      new RegExp("(^|[;{])\\s*" + name + "\\s*:", "m"),
      name + " não deve ser declarado",
    );
  }
  assert.match(css, /--shadow-soft:\s*0 8px 26px/);
  assert.equal([...css.matchAll(/var\(\s*--shadow-soft\s*(?:,|\))/g)].length, 2);
});


test("issue #201: keyframes não colidem entre Home e pagamentos", () => {
  assert.match(homeCss, /\.hero-proof-stars span\s*\{[^}]*animation:\s*v1StarTwinkle/);
  assert.match(homeCss, /@keyframes v1StarTwinkle\s*\{/);
  assert.match(paymentsCss, /\.v1-sparkle\s*\{[^}]*animation:\s*v1PayStarTwinkle/);
  assert.match(paymentsCss, /@keyframes v1PayStarTwinkle\s*\{/);
  assert.doesNotMatch(paymentsCss, /@keyframes v1StarTwinkle\s*\{/);
  for (const name of ["v1-card-enter", "v1-spin", "v1-skeleton-shimmer", "v1-progress-indeterminate"]) {
    assert.doesNotMatch(allCss, new RegExp("@keyframes\\s+" + name + "\\s*\\{"));
  }
});


test("consultoria flutuante permanece preservada, mas desativada e inacessível", () => {
  for (const html of [indexHtml, homologacaoHtml]) {
    assert.match(html, /<div id="consultFloatingWidget" class="consult-floating-widget" hidden aria-hidden="true" inert>/);
    assert.match(html, /<section id="consultPanel"/);
    assert.match(html, /<button id="consultFloatingBtn"/);
  }
  assert.match(css, /\.consult-floating-widget\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);
  const widgetRules = [...css.matchAll(/\.consult-floating-widget[^\{]*\{([^}]*)\}/g)];
  const widgetZIndexes = widgetRules.flatMap(([, rule]) => [...rule.matchAll(/z-index:\s*(\d+)\s*;/g)].map(([, value]) => Number(value)));
  assert.ok(widgetZIndexes.length >= 2, "as regras-base e responsivas do widget devem continuar preservadas");
  assert.ok(widgetZIndexes.every((value) => value < 60), "widget deve ficar abaixo dos modais");
});

test("animações independentes preservam reduced motion", () => {
  assert.match(homeCss, /@media \(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.hero-proof-stars span\s*\{\s*animation:\s*none/);
  assert.match(paymentsCss, /@media \(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.v1-success-halo,[\s\S]*?\.v1-sparkle\s*\{\s*animation:\s*none\s*!important/);
});

test("mantém contraste AA para ações e erros em fundos claros", () => {
  assert.ok(contrast("#FFFFFF", tokens["--v1-terracotta-dark"]) >= 4.5);
  assert.ok(contrast(tokens["--v1-terracotta-dark"], tokens["--v1-bg"]) >= 4.5);
  assert.ok(contrast(tokens["--v1-error-ink"], tokens["--v1-error-soft"]) >= 4.5);
});

test("define estados dos controles realmente usados na interface", () => {
  assert.match(css, /\.btn-primary\s*\{/);
  assert.match(catalogCss, /\.catalog-v1-tab\[aria-selected="true"\]/);
  assert.match(bookingCss, /\.booking-payment-option:has\(input:checked\)/);
  assert.match(css, /\.field input\[aria-invalid="true"\]/);
  assert.match(css, /\.field-error,/);
});

test("fornece alvos de toque, foco, barra, sheets e carregamento usados", () => {
  for (const [source, selector] of [
    [css, ".v1-bottom-bar"],
    [css, ".v1-sheet"],
    [catalogCss, ".catalog-bottom-bar"],
    [paymentsCss, ".pay-v1-spinner"],
    [paymentsCss, ".pay-v1-steps"],
    [scheduleCss, ".schedule-skeleton"],
  ]) {
    assert.ok(source.includes(selector), "componente ausente: " + selector);
  }
  assert.match(css, /:focus-visible\s*\{[^}]*outline:\s*3px/s);
  assert.match(css, /\.btn\s*\{[^}]*min-height:\s*46px/s);
  assert.match(catalogCss, /\.catalog-v1-tab\s*\{[^}]*min-height:\s*44px/s);
  assert.match(catalogCss, /@media \(max-width:\s*520px\)[\s\S]*?\.catalog-v1-tab \{[^}]*min-height:\s*44px/s);
  assert.match(homeCss, /\.home-mobile-bar-cta\s*\{[^}]*min-height:\s*56px/s);
});

test("respeita reduced motion com fade curto e sem animação espacial", () => {
  assert.match(css, /@media \(prefers-reduced-motion:\s*reduce\)[\s\S]*?animation:\s*none\s*!important/);
  assert.match(css, /animation:\s*v1-reduced-fade 120ms ease-out both !important/);
  assert.match(css, /@keyframes v1-reduced-fade\s*\{\s*from\s*\{\s*opacity:\s*0;\s*\}\s*to\s*\{\s*opacity:\s*1;\s*\}/);
});


test('revisão Gemini: sheets, foco e drag não regredem', () => {
  assert.match(css, /#pixSheetModal,\s*#cardSheetModal,\s*#googlePaySheetModal \{[^}]*padding: 0;/s); // #231: sem compensação lvh-dvh
  assert.match(css, /\.modal-backdrop\[role="dialog"\] :focus-visible \{ outline: 3px solid var\(--v1-terracotta-dark\);/);
  assert.match(css, /\.field input:focus-visible,[\s\S]*?outline: 3px solid var\(--v1-terracotta-dark\);/);
  assert.match(css, /animation-fill-mode: backwards;/);
  assert.match(css, /\.v1-sheet\.is-dragging,[\s\S]*?animation: none;/);
  assert.match(css, /--v1-gold-ink: #7D5D33;/);
});

test("detalhes do procedimento V1: estrutura HTML preservada (comportamento no E2E)", async () => {
  const indexHtml = await readFile(new URL("../index.html", import.meta.url), "utf8");

  for (const id of [
    "detailsHeroImage", "detailsBadge", "detailsTitle", "detailsDescription",
    "detailsDuration", "detailsRetention", "detailsMaintenanceLabel",
    "detailsMaintenance", "detailsHighlights", "detailsOriginalPrice",
    "detailsPrice", "detailsPixPill", "detailsBookBtn", "closeDetailsModalBtn",
  ]) assert.ok(indexHtml.includes(`id="${id}"`), `ID ausente: ${id}`);

  assert.match(indexHtml, /details-v1-hero/);
  assert.match(indexHtml, /details-v1-sheet/);
  assert.match(indexHtml, /details-v1-stats/);
  assert.match(indexHtml, /details-v1-highlights/);
  assert.match(indexHtml, /Você também pode pagar no estúdio, sem desconto\./);
});

test("escala tipográfica global de 85% e home sem font-size fixo em px", async () => {
  const [styles, home, payments, booking, catalog, schedule] = await Promise.all([
    readFile(new URL("../styles.css", import.meta.url), "utf8"),
    readFile(new URL("../css/home-v1.css", import.meta.url), "utf8"),
    readFile(new URL("../css/payments-v1.css", import.meta.url), "utf8"),
    readFile(new URL("../css/booking-v1.css", import.meta.url), "utf8"),
    readFile(new URL("../css/catalog-v1.css", import.meta.url), "utf8"),
    readFile(new URL("../css/schedule-v1.css", import.meta.url), "utf8"),
  ]);

  assert.match(styles, /html\s*\{[^}]*font-size:\s*85%;/);
  assert.match(styles, /body\s*\{[^}]*font-size:\s*0\.9375rem;/);
  for (const [name, css] of Object.entries({ styles, home, payments, booking, catalog, schedule })) {
    assert.doesNotMatch(css, /font-size\s*:[^;]*\dpx\b/i, name + " não deve fixar font-size em px");
  }
  assert.equal((home.match(/font-size\s*:/g) || []).length, 23);
  assert.equal((home.match(/font-size\s*:[^;]*\drem\s*;/gi) || []).length, 21);
});


test("issue #150: revisão/pagamento ocupa o modal sem cards aninhados ou rodapé no scroll", async () => {
  const [bookingCss, stylesCss, homolog, index] = await Promise.all([
    readFile(new URL("../css/booking-v1.css", import.meta.url), "utf8"),
    readFile(new URL("../styles.css", import.meta.url), "utf8"),
    readFile(new URL("../homologacao.html", import.meta.url), "utf8"),
    readFile(new URL("../index.html", import.meta.url), "utf8"),
  ]);

  for (const html of [homolog, index]) {
    assert.match(html, /<button id="reviewBackBtn"[^>]*>←<\/button>/);
    assert.match(html, /id="bookingModalActions" class="modal-actions hidden"/);
    assert.match(html, /form="bookingForm"/);
    assert.match(html, /PASSO 4 DE 4|data-label="Pagamento"/);
    assert.match(html, /QR Code na próxima tela/);
    assert.match(html, /Pague com a carteira do Google/);
    assert.match(html, /Pix, cartão ou dinheiro/);
    assert.match(html, /Crédito ou débito, sem sair da página/);
    const bookingFormStart = html.indexOf('<form id="bookingForm"');
    const bookingFormEnd = html.indexOf("</form>", bookingFormStart);
    assert.ok(bookingFormStart >= 0 && bookingFormEnd < html.indexOf('id="bookingModalActions"'));
  }

  // Issue #231: backdrop fixo em height: 100%, sem compensação lvh-dvh.
  assert.match(bookingCss, /#bookingModal \{[\s\S]*?height:\s*100%;[\s\S]*?padding:\s*0;/);
  assert.doesNotMatch(bookingCss, /100lvh/);
  assert.match(bookingCss, /background:\s*#FAF7F4/);
  assert.match(bookingCss, /#bookingModal #bookingForm\.step-box,[\s\S]*?padding:\s*0;[\s\S]*?border:\s*0;/);
  assert.match(bookingCss, /#bookingModal #bookingModalActions\.is-review[\s\S]*?display:\s*flex/);
  assert.match(bookingCss, /background:\s*#1E7E52/);
  assert.match(bookingCss, /min-height:\s*68px/);
  assert.doesNotMatch(stylesCss, /#bookingModal \.modal-actions\.is-review\s*\{[^}]*grid-template-columns/s);
  assert.doesNotMatch(bookingCss, /booking-review-item/);
  assert.match(bookingCss, /booking-review-calendar/);
  assert.match(bookingCss, /booking-review-total-row[\s\S]*?justify-content:\s*space-between/);
  assert.match(bookingCss, /booking-review-total[\s\S]*?color:\s*#E2B86B/);
});


test("issue #150 follow-up: progresso contextual, CTA de dados e título acessível", async () => {
  const [bookingCss, homolog, index] = await Promise.all([
    readFile(new URL("../css/booking-v1.css", import.meta.url), "utf8"),
    readFile(new URL("../homologacao.html", import.meta.url), "utf8"),
    readFile(new URL("../index.html", import.meta.url), "utf8"),
  ]);

  assert.match(bookingCss, /#bookingModal #bookingModalActions:not\(\.is-review\) #confirmBookingBtn\s*\{[^}]*width:\s*100%/s);
  assert.match(bookingCss, /\.sr-only\s*\{[\s\S]*?clip:\s*rect\(0,\s*0,\s*0,\s*0\)/);
  assert.match(bookingCss, /#bookingModal \.booking-review-heading\s*\{\s*display:\s*contents/);

  for (const html of [homolog, index]) {
    assert.match(html, /id="bookingReviewTitle" class="sr-only"/);
  }
});
