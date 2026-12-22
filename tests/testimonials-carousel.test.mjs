import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import {
  TESTIMONIALS,
  wrapTestimonialIndex,
  renderTestimonials,
  initTestimonialsCarousel
} from "../js/testimonials-carousel.js";
import { buildHomologationHtml } from "../scripts/build-homologacao.mjs";

test("carrossel contém as 13 avaliações originais na ordem e com as datas fornecidas", () => {
  assert.equal(TESTIMONIALS.length, 13);
  assert.deepEqual(TESTIMONIALS.map(({ date }) => date), [
    "30 de dezembro de 2025",
    "30 de dezembro de 2025",
    "17 de dezembro de 2025",
    "14 de outubro de 2025",
    "14 de outubro de 2025",
    ...Array(8).fill("16 de setembro de 2025")
  ]);
  const expectedTexts = [
    "Foi um prazeeeer te conhecer e conhecer seu trabalho ❤️ fez exatamente como eu qria to apaixonada. Trabalho impecável",
    "Oiii, boa noite!! Eu que agradeço.. atendimento incrível, gostei mtt de vc e do seu trabalho 💖💖💖",
    "Amei ❣️ Vc trabalha maravilhosamente bem 👏👏👏👏 Mão levíssima!",
    "Agora não te largo mais. Sucesso",
    "Os cílios tá intacto. Minina. Já já tiro ft de perto. Para te mostrar",
    "Eu ameiiii. Obrigada mesmo. Essa semana já deixo marcado a manutenção. Que Deus abençoe seu trabalho e sua vida muito mas muito sucesso",
    "Oii😍 Estão impecáveis 😍 continua lindos",
    "Está tudo bem, estou cuidando conforme as orientações que me passou",
    "Fiz sua propaganda lá no salão quando fui fazer progressiva",
    "Obrigada você, eu ameii muito os cílios. Do jeito que eu gosto. Depois já vamos agendar as manutenções kkkkk",
    "Bom dia Amanda tudo bem. Olha estou amando hj que lavei eles 😘😘 kkkk só caiu 2 fios apenas. Estou muito feliz obrigada. Excelente trabalho",
    "Haaa q bom q ela foi fazer com vc, eu q passei o contato",
    "Oi, td bem e vc? Tá lindo, recebi elogios com esse. Eu tbm, te indiquei"
  ];
  assert.deepEqual(TESTIMONIALS.map(({ text }) => text), expectedTexts);
});

test("navegação circular percorre os índices e volta ao início/fim", () => {
  assert.equal(wrapTestimonialIndex(0, -1), 12);
  assert.equal(wrapTestimonialIndex(12, 1), 0);
  assert.equal(wrapTestimonialIndex(4, 3), 7);
  assert.equal(wrapTestimonialIndex(4, -3), 1);
  assert.equal(wrapTestimonialIndex(0, 1, 0), 0);
});

test("renderização DOM substitui fallback com todos os slides usando textContent", () => {
  const doc = new FakeDocument();
  const track = new FakeElement("div", doc);
  const slides = renderTestimonials(track);
  assert.equal(slides.length, 13);
  assert.equal(track.children.length, 13);
  assert.equal(slides[0].children[0].textContent, `“${TESTIMONIALS[0].text}”`);
  assert.equal(slides[0].children[1].textContent, TESTIMONIALS[0].date);
  assert.equal(slides[12].dataset.testimonialIndex, "12");
  assert.equal(slides[0].attributes["aria-label"], "1 de 13");
});

test("HTML mantém fallback, live region, link externo e não inclui controles removidos", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /data-testimonial-track>[\s\S]*?Foi um prazeeeer te conhecer[\s\S]*?<\/div>/);
  assert.match(html, /data-testimonial-announcer aria-live="polite" aria-atomic="true"/);
  assert.doesNotMatch(html, /data-testimonial-(?:prev|next|toggle|status|controls)/);
  assert.match(html, /VER AVALIAÇÕES REAIS NO INSTAGRAM/);
  assert.match(html, /js\/testimonials-carousel\.js/);
  assert.match(html, /hero-next-slot-card[\s\S]*?<\/a>\s*<\/div>\s*<section class="hero-proof-card"/);
});

test("CSS limita os containers do carrossel sem clipping global ou regras antigas de controles", async () => {
  const css = await readFile(new URL("../css/home-v1.css", import.meta.url), "utf8");
  assert.match(css, /\.hero-testimonial-carousel\s*\{[^}]*overflow:\s*hidden/s);
  assert.match(css, /\.hero-testimonial-viewport\s*\{[^}]*touch-action:\s*pan-y/s);
  assert.match(css, /\.hero-testimonial-slide\s*\{[^}]*min-width:\s*0/s);
  assert.doesNotMatch(css, /html,\s*body\s*\{[^}]*overflow-x:\s*clip/s);
  assert.doesNotMatch(css, /\.hero-testimonial-controls|\.hero-testimonial-control\s*\{|\.hero-testimonial-status\s*\{/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
});

test("homologacao.html é exatamente regenerável a partir de index.html", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const homologacao = await readFile(new URL("../homologacao.html", import.meta.url), "utf8");
  assert.equal(homologacao, buildHomologationHtml(html));
});

test("swipe esquerda/direita exige pelo menos 40px e movimento vertical não captura ponteiro", () => {
  const h = createCarouselHarness();
  h.viewport.dispatch("pointerdown", pointer(1, 100, 100));
  h.viewport.dispatch("pointermove", pointer(1, 60, 102));
  assert.equal(h.viewport.captureCalls.length, 1);
  assert.equal(h.viewport.classList.contains("is-dragging"), true);
  h.viewport.dispatch("pointerup", pointer(1, 60, 102));
  assert.equal(h.track.style.transform, "translate3d(-100%, 0, 0)");

  h.viewport.dispatch("pointerdown", pointer(2, 100, 100));
  h.viewport.dispatch("pointermove", pointer(2, 140, 101));
  h.viewport.dispatch("pointerup", pointer(2, 140, 101));
  assert.equal(h.track.style.transform, "translate3d(0%, 0, 0)");

  h.viewport.dispatch("pointerdown", pointer(3, 100, 100));
  h.viewport.dispatch("pointermove", pointer(3, 130, 102));
  h.viewport.dispatch("pointerup", pointer(3, 130, 102));
  assert.equal(h.track.style.transform, "translate3d(0%, 0, 0)");

  h.viewport.dispatch("pointerdown", pointer(4, 100, 100));
  h.viewport.dispatch("pointermove", pointer(4, 96, 130));
  assert.equal(h.viewport.captureCalls.length, 3);
  assert.equal(h.viewport.classList.contains("is-dragging"), false);
  h.viewport.dispatch("pointerup", pointer(4, 96, 130));
  h.restore();
});

test("resize não anuncia novamente a avaliação ao leitor de tela", () => {
  const h = createCarouselHarness();
  h.announcer.textContent = "";
  h.window.dispatch("resize", { type: "resize" });
  assert.equal(h.announcer.textContent, "");
  h.viewport.dispatch("pointerdown", pointer(1, 100, 100));
  h.viewport.dispatch("pointermove", pointer(1, 50, 100));
  h.viewport.dispatch("pointerup", pointer(1, 50, 100));
  assert.equal(h.announcer.textContent, "Avaliação 2 de 13");
  h.announcer.textContent = "";
  h.window.dispatch("resize", { type: "resize" });
  assert.equal(h.announcer.textContent, "");
  h.restore();
});

test("autoplay usa 4500ms e reinicia após swipe", () => {
  const h = createCarouselHarness();
  const firstTimer = h.latestTimerId();
  h.viewport.dispatch("pointerdown", pointer(1, 100, 100));
  h.viewport.dispatch("pointermove", pointer(1, 50, 100));
  h.viewport.dispatch("pointerup", pointer(1, 50, 100));
  assert.ok(h.clearedTimers.includes(firstTimer));
  assert.equal(h.latestTimerDelay(), 4500);
  assert.equal(h.track.style.transform, "translate3d(-100%, 0, 0)");

  const autoplayTimer = h.latestTimerId();
  h.runTimer(autoplayTimer);
  assert.equal(h.track.style.transform, "translate3d(-200%, 0, 0)");
  assert.equal(h.latestTimerDelay(), 4500);
  h.restore();
});

test("pointercancel e lostpointercapture liberam pointerId e retomam autoplay", () => {
  for (const eventName of ["pointercancel", "lostpointercapture"]) {
    const h = createCarouselHarness();
    h.viewport.dispatch("pointerdown", pointer(7, 100, 100));
    h.viewport.dispatch("pointermove", pointer(7, 50, 100));
    h.viewport.dispatch(eventName, pointer(7, 50, 100));
    assert.equal(h.viewport.classList.contains("is-dragging"), false);
    assert.equal(h.latestTimerDelay(), 4500);

    // Um novo ponteiro deve ser aceito após o cancelamento/liberação.
    h.viewport.dispatch("pointerdown", pointer(8, 100, 100));
    h.viewport.dispatch("pointermove", pointer(8, 50, 100));
    h.viewport.dispatch("pointerup", pointer(8, 50, 100));
    assert.equal(h.track.style.transform, "translate3d(-100%, 0, 0)");
    h.restore();
  }
});

test("visibilitychange pausa e retoma o autoplay conforme document.hidden", () => {
  const h = createCarouselHarness();
  h.document.hidden = true;
  h.document.dispatch("visibilitychange");
  assert.equal(h.timerCount(), 0);
  h.document.hidden = false;
  h.document.dispatch("visibilitychange");
  assert.equal(h.latestTimerDelay(), 4500);
  h.restore();
});

test("prefers-reduced-motion desativa autoplay e permite reativação dinâmica", () => {
  const h = createCarouselHarness({ reducedMotion: true });
  assert.equal(h.timerCount(), 0);
  h.media.dispatch("change", { matches: false });
  assert.equal(h.latestTimerDelay(), 4500);
  h.media.dispatch("change", { matches: true });
  assert.equal(h.timerCount(), 0);
  h.restore();
});

function pointer(pointerId, clientX, clientY) {
  return {
    pointerId, clientX, clientY, pointerType: "touch", isPrimary: true,
    preventDefault() { this.defaultPrevented = true; }
  };
}

function createCarouselHarness({ reducedMotion = false } = {}) {
  const oldWindow = globalThis.window;
  const oldDocument = globalThis.document;
  const document = new FakeDocument();
  const media = new FakeEventTarget();
  media.matches = reducedMotion;
  const timers = new Map();
  const clearedTimers = [];
  let nextTimerId = 1;
  const window = new FakeEventTarget();
  window.matchMedia = () => media;
  window.setTimeout = (callback, delay) => {
    const id = nextTimerId++;
    timers.set(id, { callback, delay });
    return id;
  };
  window.clearTimeout = id => {
    clearedTimers.push(id);
    timers.delete(id);
  };
  globalThis.window = window;
  globalThis.document = document;

  const root = new FakeElement("section", document);
  root.getClientRects = () => [1];
  const viewport = new FakeElement("div", document);
  const track = new FakeElement("div", document);
  const announcer = new FakeElement("span", document);
  root.querySelector = selector => ({
    "[data-testimonial-viewport]": viewport,
    "[data-testimonial-track]": track,
    "[data-testimonial-announcer]": announcer
  })[selector] ?? null;

  initTestimonialsCarousel(root);
  return {
    root, viewport, track, announcer, document, media, window, clearedTimers,
    latestTimerId: () => [...timers.keys()].at(-1),
    latestTimerDelay: () => [...timers.values()].at(-1)?.delay,
    timerCount: () => timers.size,
    runTimer(id) {
      const timer = timers.get(id);
      assert.ok(timer, `timer ${id} deve existir`);
      timers.delete(id);
      timer.callback();
    },
    restore() {
      if (oldWindow === undefined) delete globalThis.window;
      else globalThis.window = oldWindow;
      if (oldDocument === undefined) delete globalThis.document;
      else globalThis.document = oldDocument;
    }
  };
}

class FakeEventTarget {
  constructor() { this.listeners = new Map(); }
  addEventListener(type, callback) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(callback);
    this.listeners.set(type, listeners);
  }
  dispatch(type, event = {}) {
    for (const callback of this.listeners.get(type) ?? []) callback(event);
  }
}

class FakeElement extends FakeEventTarget {
  constructor(tagName, ownerDocument) {
    super();
    this.tagName = tagName;
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.dataset = {};
    this.attributes = {};
    this.className = "";
    this.textContent = "";
    this.style = {};
    this.classList = {
      values: new Set(),
      add: value => this.classList.values.add(value),
      remove: value => this.classList.values.delete(value),
      contains: value => this.classList.values.has(value)
    };
    this.captureCalls = [];
  }
  setAttribute(name, value) { this.attributes[name] = value; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setPointerCapture(pointerId) { this.captureCalls.push(pointerId); }
}

class FakeDocument extends FakeEventTarget {
  constructor() { super(); this.hidden = false; }
  createElement(tagName) { return new FakeElement(tagName, this); }
}
