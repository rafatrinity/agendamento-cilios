import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";

import { PROCEDURES, applyRemoteCatalog } from "../js/data.js";

const require = createRequire(import.meta.url);
const { STATIC_CATALOG, normalizeProcedure, sortProcedures } = require("../backend/catalog.js");

test("catálogo V1: ordenação explícita por sortOrder com Remoção e preservação de Volume Egípcio", () => {
  const colocacao = PROCEDURES.filter((proc) => proc.category !== "manutencao")
    .sort((a, b) => a.sortOrder - b.sortOrder);
  const manutencao = PROCEDURES.filter((proc) => proc.category === "manutencao")
    .sort((a, b) => a.sortOrder - b.sortOrder);

  assert.deepEqual(
    colocacao.map((proc) => proc.id),
    ["volume-brasileiro", "volume-russo", "remocao", "fio-a-fio", "volume-egipcio"]
  );
  assert.deepEqual(
    manutencao.map((proc) => proc.id),
    ["manutencao-brasileiro", "manutencao-russo", "manutencao-fio-a-fio", "manutencao-egipcio"]
  );
});

test("catálogo V1: prints não sobrescrevem Manutenção Brasileiro (1h00) nem Manutenção Russo (R$130)", () => {
  const byId = Object.fromEntries(STATIC_CATALOG.map((proc) => [proc.id, proc]));
  assert.equal(byId["manutencao-brasileiro"].durationMin, 60);
  assert.equal(byId["manutencao-brasileiro"].durationLabel, "1h00");
  assert.equal(byId["manutencao-russo"].price, 130);
  assert.equal(byId["manutencao-russo"].durationMin, 90);
  assert.equal(byId["remocao"].price, 30);
  assert.equal(byId["remocao"].durationMin, 30);
  assert.equal(byId["remocao"].available, true);
  assert.equal(byId["remocao"].sortOrder, 3);
});

test("backend/catalog.js preserva e ordena sortOrder mesmo com indisponíveis no meio", () => {
  const normalized = normalizeProcedure({
    id: "remocao",
    price: 35,
    available: true,
    sortOrder: 10,
  });
  assert.equal(normalized.price, 35);
  assert.equal(normalized.sortOrder, 10);

  const sorted = sortProcedures([
    { id: "c", sortOrder: 3, available: true },
    { id: "a", sortOrder: 1, available: false },
    { id: "b", sortOrder: 2, available: true },
  ]);
  assert.deepEqual(sorted.map((item) => item.id), ["a", "b", "c"]);
});

test("applyRemoteCatalog respeita sortOrder remoto sem quebrar ordem por disponibilidade", () => {
  const snapshot = PROCEDURES.map((proc) => ({ ...proc }));
  try {
    const changed = applyRemoteCatalog([
      { id: "remocao", price: 35, available: false, sortOrder: 2 },
      { id: "volume-russo", sortOrder: 3 },
    ]);
    assert.equal(changed, true);
    const colocacao = PROCEDURES.filter((proc) => proc.category !== "manutencao");
    assert.deepEqual(
      colocacao.map((proc) => proc.id),
      ["volume-brasileiro", "remocao", "volume-russo", "fio-a-fio", "volume-egipcio"]
    );
    assert.equal(PROCEDURES.find((proc) => proc.id === "remocao").price, 35);
    assert.equal(PROCEDURES.find((proc) => proc.id === "remocao").available, false);
  } finally {
    PROCEDURES.splice(0, PROCEDURES.length, ...snapshot);
  }
});

test("HTML e CSS do catálogo V1: sem filtros antigos, abas acessíveis, barra fixa e lista de espera", async () => {
  const [indexHtml, catalogCss, mainJs] = await Promise.all([
    readFile(new URL("../index.html", import.meta.url), "utf8"),
    readFile(new URL("../css/catalog-v1.css", import.meta.url), "utf8"),
    readFile(new URL("../js/main.js", import.meta.url), "utf8"),
  ]);

  // Sem filtros antigos.
  assert.doesNotMatch(indexHtml, /data-filter="all"|data-filter="natural"|data-filter="volume"/);
  assert.match(indexHtml, /href="css\/catalog-v1\.css"/);

  // Abas Colocação / Manutenção acessíveis.
  assert.match(indexHtml, /id="catalogTabColocacao"[^>]*role="tab"[^>]*aria-selected="true"/);
  assert.match(indexHtml, /id="catalogTabManutencao"[^>]*role="tab"[^>]*aria-selected="false"/);
  assert.match(indexHtml, /id="procedureGrid"[^>]*role="tabpanel"/);

  // Nota neutra (não afirma regra de 21 dias).
  assert.doesNotMatch(indexHtml, /em até 21 dias|Depois disso, é uma nova colocação/i);

  // Barra inferior fixa e sheet de lista de espera.
  assert.match(indexHtml, /id="catalogBottomBar"[^>]*class="v1-bottom-bar catalog-bottom-bar hidden"/);
  assert.match(indexHtml, /id="catalogContinueBtn"/);
  assert.match(indexHtml, /id="waitlistSheetModal"[^>]*role="dialog" aria-modal="true"/);
  assert.match(indexHtml, /id="waitlistPhone"/);
  assert.match(indexHtml, /id="waitlistPhoneError"/);
  assert.match(indexHtml, /Me avisar no WhatsApp/);
  assert.match(indexHtml, /Ver outras técnicas/);

  // Sem persistência de telefone da lista de espera.
  assert.doesNotMatch(mainJs, /localStorage\.setItem\([^)]*waitlist/i);
  assert.doesNotMatch(mainJs, /sessionStorage\.setItem\([^)]*waitlist/i);
  assert.match(mainJs, /https:\/\/wa\.me\/\$\{STUDIO_WHATSAPP_NUMBER\}\?text=/);
  assert.match(mainJs, /buildWaitlistWhatsAppUrl/);

  // Acessibilidade, alvos >=44px e reduced motion.
  assert.match(catalogCss, /\.catalog-v1-tab\[aria-selected="true"\][\s\S]*?background:\s*var\(--v1-surface\)/);
  assert.match(catalogCss, /min-height:\s*44px/);
  assert.match(catalogCss, /prefers-reduced-motion:\s*reduce/);
  assert.match(catalogCss, /body:has\(\.modal-backdrop:not\(\.hidden\)\) \.catalog-bottom-bar/);
});

test("catálogo V1: card selecionável abre detalhes pelo CTA e preserva lista de espera", async () => {
  const mainJs = await readFile(new URL("../js/main.js", import.meta.url), "utf8");

  assert.ok(mainJs.includes('role="button"'));
  assert.ok(mainJs.includes('aria-pressed="${String(isSelected)}"'));
  assert.doesNotMatch(mainJs, /details-trigger|select-trigger/);
  assert.ok(mainJs.includes('document.querySelector(`[data-proc-card="${CSS.escape(focusProcId)}"]`)?.focus();'));
  assert.ok(mainJs.includes('if (selected) openDetailsModal(selected.id);'));
  assert.ok(mainJs.includes('openBookingModal(event.currentTarget.dataset.procId);'));
  assert.ok(mainJs.includes("openWaitlistSheet(proc.id);"));
});


test("issue #170: catálogo compacto usa miniaturas 3:4, duração no cabeçalho e preço em ordem", async () => {
  const [catalogCss, mainJs] = await Promise.all([
    readFile(new URL("../css/catalog-v1.css", import.meta.url), "utf8"),
    readFile(new URL("../js/main.js", import.meta.url), "utf8"),
  ]);
  assert.ok(catalogCss.includes("aspect-ratio: 3 / 4"));
  assert.ok(catalogCss.includes("-webkit-line-clamp: 2"));
  const tabsRule = catalogCss.match(/\.catalog-v1-tabs\s*\{([^}]*)\}/);
  const cardRule = catalogCss.match(/\.catalog-v1-card\s*\{([^}]*)\}/);
  const selectedRule = catalogCss.match(/\.catalog-v1-card\.is-selected\s*\{([^}]*)\}/);
  const metaRule = catalogCss.match(/\.catalog-v1-meta-row\s*\{([^}]*)\}/);
  const mobileTabRule = catalogCss.match(/@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?\.catalog-v1-tab\s*\{([^}]*)\}/);
  const durationRule = catalogCss.match(/\.catalog-v1-duration\s*\{([^}]*)\}/);

  assert.ok(
    tabsRule &&
      /box-shadow:[^;]*rgba\(201, 164, 92,/.test(tabsRule[1]) &&
      /box-shadow:[^;]*rgba\(158, 123, 79,/.test(tabsRule[1]),
    "abas devem manter glow dourado"
  );
  assert.ok(cardRule && /box-shadow:[^;]*rgba\(158, 123, 79,/.test(cardRule[1]), "cards devem manter glow dourado");
  assert.ok(
    selectedRule &&
      /box-shadow:[^;]*rgba\(201, 164, 92,/.test(selectedRule[1]) &&
      /box-shadow:[^;]*rgba\(158, 123, 79,/.test(selectedRule[1]),
    "card selecionado deve manter glow dourado"
  );
  assert.ok(metaRule && !/border-top\s*:/.test(metaRule[1]), "linha de preço não deve ter divisória superior");
  assert.ok(mobileTabRule && /min-height:\s*44px/.test(mobileTabRule[1]), "seletor mobile deve manter altura visual compacta");
  assert.ok(
    durationRule &&
      /flex-shrink:\s*0/.test(durationRule[1]) &&
      /white-space:\s*nowrap/.test(durationRule[1]) &&
      !/margin-left:\s*auto/.test(durationRule[1]),
    "duração deve ficar junto ao badge e não quebrar"
  );
  assert.ok(catalogCss.includes("-webkit-line-clamp: 2"));
  assert.ok(mainJs.includes('class="catalog-v1-duration"><span aria-hidden="true">◷</span> ${escapeHtml(proc.durationLabel)}'));
  assert.ok(mainJs.includes('<div class="catalog-v1-meta-row">'));
  assert.ok(mainJs.includes('<strong class="catalog-v1-price">${formatBRL(proc.price)}</strong> <s class="catalog-v1-price-original"'));
  assert.ok(mainJs.includes('<span class="catalog-v1-discount">-${pct}%</span>'));
});


test("issue #175: badge curta, cards inteiros ativáveis e gesto de fechamento dos sheets", async () => {
  const [mainJs, catalogCss] = await Promise.all([
    readFile(new URL("../js/main.js", import.meta.url), "utf8"),
    readFile(new URL("../css/catalog-v1.css", import.meta.url), "utf8"),
  ]);
  assert.match(mainJs, /Indisponível<\/span>/);
  assert.doesNotMatch(mainJs, /catalog-v1-waitlist-btn|waitlist-trigger/);
  assert.match(mainJs, /role="button"/);
  assert.match(mainJs, /openDetailsModal\(proc\.id\)/);
  assert.match(mainJs, /bindBottomSheetSwipe\([\s\S]*?closeWaitlistSheet/);
  assert.match(mainJs, /if \(!deltaY && !sheet\.classList\.contains\("is-dragging"\)\) return;/);
  assert.match(mainJs, /const finish = \(\) => \{\s*if \(startY === null\) return;\s*if \(!sheet\.classList\.contains\("is-dragging"\)\) \{\s*reset\(\);\s*return;/);
  assert.match(mainJs, /recentDownwardVelocity/);
  assert.match(mainJs, /const bottomSheetSwipeResetters = new WeakMap\(\)/);
  assert.match(mainJs, /function resetBottomSheetSwipe\(modal\)/);
  assert.match(mainJs, /function showModal\(modalId\)[\s\S]*?resetBottomSheetSwipe\(modal\)/);
  assert.match(mainJs, /function closeActiveModal\([\s\S]*?resetBottomSheetSwipe\(modal\)/);

  assert.ok(mainJs.includes('sheet.style.transform = `translate3d(0, ${deltaY}px, 0)`'));
  // Issue #231: backdrop em 100lvh com compensação lvh-dvh.
  assert.match(catalogCss, /#waitlistSheetModal \{[\s\S]*?position: fixed;[\s\S]*?height: 100lvh;[\s\S]*?padding: 0 0 max\(0px, calc\(100lvh - 100dvh\)\);/);
  assert.match(catalogCss, /@media \(max-width: 360px\)[\s\S]*?\.catalog-v1-badges \{ flex-wrap: wrap; \}[\s\S]*?\.catalog-v1-badge--unavailable \{ max-width: 100%;/);
  assert.match(mainJs, /resetBottomSheetSwipe\(previousModal\)/);
});


function createBottomSheetHarness({ reducedMotion = false, scrollTop = 0, targetType = "none" } = {}) {
  let now = 0;
  let nextTimer = 1;
  const timers = new Map();
  const listeners = new Map();
  const classes = new Set();
  const styleValues = {};
  const sheet = {
    dataset: {},
    scrollTop: 0,
    getBoundingClientRect: () => ({ height: 500 }),
    addEventListener(type, callback) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(callback);
    },
    removeEventListener(type, callback) {
      listeners.set(type, (listeners.get(type) || []).filter((item) => item !== callback));
    },
    dispatch(type, event = {}) {
      for (const callback of [...(listeners.get(type) || [])]) callback(event);
    },
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      contains: (name) => classes.has(name),
    },
    style: {
      set animation(value) { styleValues.animation = value; },
      set transition(value) { styleValues.transition = value; },
      set transform(value) { styleValues.transform = value; },
      removeProperty(name) { delete styleValues[name.replace(/-([a-z])/g, (_, c) => c.toUpperCase())]; },
    },
  };
  class FakeElement {
    closest(selector) {
      if (targetType === "handle" && selector.includes(".details-v1-handle")) return this;
      if (targetType === "interactive" && selector.includes("input")) return this;
      return null;
    }
  }
  const window = {
    matchMedia: () => ({ matches: reducedMotion }),
    setTimeout(callback, delay) {
      const id = nextTimer++;
      timers.set(id, { callback, at: now + delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
  };
  const context = {
    window,
    Element: FakeElement,
    performance: { now: () => now },
  };
  const source = globalThis.__bottomSheetSource;
  vm.runInNewContext(`const bottomSheetSwipeResetters = new WeakMap();\n${source}`, context);
  const closed = [];
  const callbackStates = [];
  const scrollArea = { scrollTop };
  const reset = context.bindBottomSheetSwipe(sheet, () => {
    closed.push(true);
    callbackStates.push({
      isClosing: sheet.classList.contains("is-closing"),
      transform: styleValues.transform,
      transition: styleValues.transition,
    });
  }, scrollArea);
  const touch = (y) => ({ touches: [{ clientY: y }], changedTouches: [{ clientY: y }], target: new FakeElement(), cancelable: true, preventDefault() {} });
  return {
    sheet, closed, callbackStates, scrollArea, styleValues, reset,
    start(y = 100) { sheet.dispatch("touchstart", touch(y)); },
    move(y) { now += 16; sheet.dispatch("touchmove", touch(y)); },
    end() { sheet.dispatch("touchend", {}); },
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now) { timers.delete(id); timer.callback(); }
      }
    },
    setScrollTop(value) { scrollArea.scrollTop = value; },
    setNow(value) { now = value; },
    transitionEnd(propertyName = "transform") { sheet.dispatch("transitionend", { target: sheet, propertyName }); },
  };
}

test("issue #175: bindBottomSheetSwipe executa corretamente os gestos e suas guardas", async () => {
  const mainJs = await readFile(new URL("../js/main.js", import.meta.url), "utf8");
  const source = mainJs.match(/function bindBottomSheetSwipe\([\s\S]*?\n}\n(?=function showModal)/)?.[0];
  assert.ok(source, "função bindBottomSheetSwipe deve ser extraível para teste");
  globalThis.__bottomSheetSource = source;
  try {
    const scrolled = createBottomSheetHarness({ scrollTop: 12 });
    scrolled.start();
    scrolled.move(260);
    scrolled.end();
    assert.equal(scrolled.closed.length, 0);
    assert.equal(scrolled.sheet.classList.contains("is-dragging"), false);

    const inputTouch = createBottomSheetHarness({ targetType: "interactive" });
    inputTouch.start();
    inputTouch.move(260);
    inputTouch.end();
    assert.equal(inputTouch.closed.length, 0);
    assert.equal(inputTouch.sheet.classList.contains("is-dragging"), false);

    const tap = createBottomSheetHarness();
    tap.start();
    tap.end();
    assert.equal(tap.styleValues.transform, undefined);
    assert.equal(tap.styleValues.transition, undefined);

    const overThreshold = createBottomSheetHarness();
    overThreshold.start();
    overThreshold.move(212);
    overThreshold.end();
    assert.equal(overThreshold.sheet.classList.contains("is-closing"), true);
    overThreshold.advance(560);
    assert.equal(overThreshold.closed.length, 1);
    assert.deepEqual(overThreshold.callbackStates[0], {
      isClosing: false,
      transform: undefined,
      transition: undefined,
    }, "o gesto deve ser resetado antes de chamar onClose");

    const underThreshold = createBottomSheetHarness();
    underThreshold.start();
    underThreshold.move(150);
    underThreshold.advance(101);
    underThreshold.end();
    assert.equal(underThreshold.closed.length, 0);
    assert.equal(underThreshold.styleValues.transform, "translate3d(0, 0, 0)");
    underThreshold.advance(240);
    assert.equal(underThreshold.styleValues.transform, undefined);

    const expiredVelocity = createBottomSheetHarness();
    expiredVelocity.start();
    expiredVelocity.move(140);
    expiredVelocity.advance(101);
    expiredVelocity.end();
    assert.equal(expiredVelocity.sheet.classList.contains("is-closing"), false);
    assert.equal(expiredVelocity.closed.length, 0);


    const handleOnScrolledSheet = createBottomSheetHarness({ scrollTop: 24, targetType: "handle" });
    handleOnScrolledSheet.start();
    handleOnScrolledSheet.move(260);
    handleOnScrolledSheet.end();
    assert.equal(handleOnScrolledSheet.sheet.classList.contains("is-closing"), true, "handle deve permitir swipe mesmo com scroll interno");

    const externallyClosed = createBottomSheetHarness();
    externallyClosed.start();
    externallyClosed.move(240);
    externallyClosed.end();
    assert.equal(externallyClosed.sheet.classList.contains("is-closing"), true);
    externallyClosed.reset(); // fechamento por backdrop/botão/Escape antes do fallback de 560 ms
    externallyClosed.start();
    externallyClosed.move(120);
    externallyClosed.end();
    externallyClosed.advance(400);
    assert.equal(externallyClosed.closed.length, 0, "timer antigo não pode fechar a reabertura");

    const transitionCompletion = createBottomSheetHarness();
    transitionCompletion.start();
    transitionCompletion.move(240);
    transitionCompletion.end();
    transitionCompletion.transitionEnd("opacity");
    assert.equal(transitionCompletion.closed.length, 0, "transições que não sejam transform devem ser ignoradas");
    transitionCompletion.transitionEnd("transform");
    transitionCompletion.transitionEnd("transform");
    transitionCompletion.advance(400);
    assert.equal(transitionCompletion.closed.length, 1, "transitionend e fallback devem fechar no máximo uma vez");

    const reducedMotion = createBottomSheetHarness({ reducedMotion: true });
    reducedMotion.start();
    reducedMotion.move(260);
    reducedMotion.end();
    assert.equal(reducedMotion.closed.length, 0);
    assert.equal(reducedMotion.sheet.classList.contains("is-dragging"), false);
  } finally {
    delete globalThis.__bottomSheetSource;
  }
});
