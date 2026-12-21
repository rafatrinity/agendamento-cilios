import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { TESTIMONIALS, wrapTestimonialIndex } from "../js/testimonials-carousel.js";
import { buildHomologationHtml } from "../scripts/build-homologacao.mjs";

test("carrossel contém as 13 avaliações originais na ordem e com as datas fornecidas", () => {
  assert.equal(TESTIMONIALS.length, 13);
  assert.deepEqual(
    TESTIMONIALS.map(({ date }) => date),
    [
      "30 de dezembro de 2025",
      "30 de dezembro de 2025",
      "17 de dezembro de 2025",
      "14 de outubro de 2025",
      "14 de outubro de 2025",
      ...Array(8).fill("16 de setembro de 2025")
    ]
  );
  assert.equal(TESTIMONIALS[0].text, "Foi um prazeeeer te conhecer e conhecer seu trabalho ❤️ fez exatamente como eu qria to apaixonada. Trabalho impecável");
  assert.equal(TESTIMONIALS[1].text, "Oiii, boa noite!! Eu que agradeço.. atendimento incrível, gostei mtt de vc e do seu trabalho 💖💖💖");
  assert.equal(TESTIMONIALS[2].text, "Amei ❣️ Vc trabalha maravilhosamente bem 👏👏👏👏 Mão levíssima!");
  assert.equal(TESTIMONIALS[3].text, "Agora não te largo mais. Sucesso");
  assert.equal(TESTIMONIALS[4].text, "Os cílios tá intacto. Minina. Já já tiro ft de perto. Para te mostrar");
  assert.equal(TESTIMONIALS[5].text, "Eu ameiiii. Obrigada mesmo. Essa semana já deixo marcado a manutenção. Que Deus abençoe seu trabalho e sua vida muito mas muito sucesso");
  assert.equal(TESTIMONIALS[6].text, "Oii😍 Estão impecáveis 😍 continua lindos");
  assert.equal(TESTIMONIALS[7].text, "Está tudo bem, estou cuidando conforme as orientações que me passou");
  assert.equal(TESTIMONIALS[8].text, "Fiz sua propaganda lá no salão quando fui fazer progressiva");
  assert.equal(TESTIMONIALS[9].text, "Obrigada você, eu ameii muito os cílios. Do jeito que eu gosto. Depois já vamos agendar as manutenções kkkkk");
  assert.equal(TESTIMONIALS[10].text, "Bom dia Amanda tudo bem. Olha estou amando hj que lavei eles 😘😘 kkkk só caiu 2 fios apenas. Estou muito feliz obrigada. Excelente trabalho");
  assert.equal(TESTIMONIALS[11].text, "Haaa q bom q ela foi fazer com vc, eu q passei o contato");
  assert.equal(TESTIMONIALS[12].text, "Oi, td bem e vc? Tá lindo, recebi elogios com esse. Eu tbm, te indiquei");
});

test("navegação do carrossel percorre os índices e volta ao início/fim", () => {
  assert.equal(wrapTestimonialIndex(0, -1), 12);
  assert.equal(wrapTestimonialIndex(12, 1), 0);
  assert.equal(wrapTestimonialIndex(4, 3), 7);
  assert.equal(wrapTestimonialIndex(4, -3), 1);
  assert.equal(wrapTestimonialIndex(0, 1, 0), 0);
});

test("home expõe carrossel acessível, navegação manual e link seguro para o destaque real", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const css = await readFile(new URL("../css/home-v1.css", import.meta.url), "utf8");
  const carouselJs = await readFile(new URL("../js/testimonials-carousel.js", import.meta.url), "utf8");
  assert.match(html, /data-testimonial-carousel[^>]*role="region"/);
  assert.match(html, /data-testimonial-viewport[^>]*role="group"[^>]*tabindex="0"/);
  assert.match(html, /data-testimonial-prev/);
  assert.match(html, /data-testimonial-next/);
  assert.match(html, /data-testimonial-toggle/);
  assert.match(html, /aria-label="Reprodução automática" aria-pressed="true"/);
  assert.match(html, /js\/testimonials-carousel\.js/);
  assert.match(html, /href="https:\/\/www\.instagram\.com\/stories\/highlights\/18087718447864535\//);
  assert.match(html, /target="_blank" rel="noopener noreferrer"/);
  assert.doesNotMatch(html, /hero-proof-headline/);
  assert.match(css, /scroll-snap-type:\s*x mandatory/);
  assert.match(css, /min-height:\s*44px/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.match(carouselJs, /setInterval[\s\S]*?6000/);
  assert.match(carouselJs, /mouseenter/);
  assert.match(carouselJs, /visibilitychange/);
  assert.match(carouselJs, /quote\.textContent/);
});


test("homologacao.html é exatamente regenerável a partir de index.html", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const homologacao = await readFile(new URL("../homologacao.html", import.meta.url), "utf8");
  assert.equal(homologacao, buildHomologationHtml(html));
});

test("fallback HTML mantém a primeira avaliação visível e oculta controles até a inicialização", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /data-testimonial-track>[\s\S]*?Foi um prazeeeer te conhecer[\s\S]*?<\/div>/);
  assert.match(html, /data-testimonial-controls hidden/);
  assert.match(html, /data-testimonial-announcer aria-live="polite" aria-atomic="true"/);
  assert.ok(html.indexOf("data-testimonial-toggle") < html.indexOf("data-testimonial-prev"));
  assert.ok(html.indexOf("data-testimonial-prev") < html.indexOf("data-testimonial-next"));
});

test("renderização DOM substitui fallback com todos os slides usando textContent", async () => {
  const { renderTestimonials } = await import("../js/testimonials-carousel.js");
  class FakeElement {
    constructor(tagName, ownerDocument) {
      this.tagName = tagName;
      this.ownerDocument = ownerDocument;
      this.children = [];
      this.dataset = {};
      this.attributes = {};
      this.className = "";
      this.textContent = "";
    }
    setAttribute(name, value) { this.attributes[name] = value; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
  }
  const doc = { createElement(tagName) { return new FakeElement(tagName, doc); } };
  const track = new FakeElement("div", doc);
  const slides = renderTestimonials(track);
  assert.equal(slides.length, 13);
  assert.equal(track.children.length, 13);
  assert.equal(slides[0].children[0].textContent, `“${TESTIMONIALS[0].text}”`);
  assert.equal(slides[0].children[1].textContent, TESTIMONIALS[0].date);
  assert.equal(slides[12].dataset.testimonialIndex, "12");
  assert.equal(slides[0].attributes["aria-label"], "1 de 13");
});

test("interações do carrossel atualizam posição, anúncio, autoplay e resize", async () => {
  const { initTestimonialsCarousel } = await import("../js/testimonials-carousel.js");
  class FakeElement {
    constructor(tagName, ownerDocument) {
      this.tagName = tagName;
      this.ownerDocument = ownerDocument;
      this.children = [];
      this.dataset = {};
      this.attributes = {};
      this.listeners = {};
      this.className = "";
      this.classList = { toggle() {} };
      this.hidden = false;
      this.clientWidth = 320;
      this.scrollLeft = 0;
      this.textContent = "";
    }
    setAttribute(name, value) { this.attributes[name] = value; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    addEventListener(name, callback) {
      (this.listeners[name] ||= []).push(callback);
    }
    dispatch(name) {
      for (const callback of this.listeners[name] || []) callback({ type: name });
    }
    querySelector(selector) { return this.parts?.[selector] || null; }
    scrollTo({ left }) {
      this.scrollLeft = left;
      this.dispatch("scroll");
    }
    getClientRects() { return [1]; }
    contains() { return false; }
  }
  const timers = new Map();
  let nextTimerId = 1;
  const fakeWindow = {
    listeners: {},
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    setInterval(callback) {
      const id = nextTimerId++;
      timers.set(id, callback);
      return id;
    },
    clearInterval(id) { timers.delete(id); },
    addEventListener(name, callback) {
      (this.listeners[name] ||= []).push(callback);
    },
    dispatch(name) {
      for (const callback of this.listeners[name] || []) callback({ type: name });
    }
  };
  const fakeDocument = {
    hidden: false,
    activeElement: null,
    createElement(tagName) { return new FakeElement(tagName, fakeDocument); },
    addEventListener() {}
  };
  const previousGlobals = { window: globalThis.window, document: globalThis.document };
  const hadWindow = Object.hasOwn(globalThis, "window");
  const hadDocument = Object.hasOwn(globalThis, "document");
  globalThis.window = fakeWindow;
  globalThis.document = fakeDocument;

  try {
    const root = new FakeElement("section", fakeDocument);
    const viewport = new FakeElement("div", fakeDocument);
    const track = new FakeElement("div", fakeDocument);
    const previous = new FakeElement("button", fakeDocument);
    const next = new FakeElement("button", fakeDocument);
    const toggle = new FakeElement("button", fakeDocument);
    const status = new FakeElement("span", fakeDocument);
    const announcer = new FakeElement("span", fakeDocument);
    const controls = new FakeElement("div", fakeDocument);
    controls.hidden = true;
    root.parts = {
      "[data-testimonial-viewport]": viewport,
      "[data-testimonial-track]": track,
      "[data-testimonial-prev]": previous,
      "[data-testimonial-next]": next,
      "[data-testimonial-toggle]": toggle,
      "[data-testimonial-status]": status,
      "[data-testimonial-announcer]": announcer,
      "[data-testimonial-controls]": controls
    };

    initTestimonialsCarousel(root);
    assert.equal(controls.hidden, false);
    assert.equal(timers.size, 1, "autoplay inicia quando motion reduzido não está ativo");

    toggle.dispatch("click");
    assert.equal(toggle.attributes["aria-pressed"], "false");
    assert.equal(timers.size, 0, "pausar remove o timer");

    toggle.dispatch("click");
    assert.equal(toggle.attributes["aria-pressed"], "true");
    assert.equal(timers.size, 1, "retomar recria o timer");

    next.dispatch("click");
    assert.equal(status.textContent, "2 / 13");
    assert.equal(announcer.textContent, "Avaliação 2 de 13");
    previous.dispatch("click");
    assert.equal(status.textContent, "1 / 13");
    assert.equal(announcer.textContent, "Avaliação 1 de 13");

    viewport.scrollLeft = viewport.clientWidth * 2;
    viewport.dispatch("scroll");
    assert.equal(status.textContent, "3 / 13", "scroll manual sincroniza o indicador");

    viewport.clientWidth = 400;
    fakeWindow.dispatch("resize");
    assert.equal(viewport.scrollLeft, 800, "resize preserva o slide ativo");

    toggle.dispatch("click");
    toggle.dispatch("click");
    const autoplay = [...timers.values()][0];
    autoplay();
    assert.equal(status.textContent, "4 / 13", "timer avança para o próximo slide");
  } finally {
    if (hadWindow) globalThis.window = previousGlobals.window;
    else delete globalThis.window;
    if (hadDocument) globalThis.document = previousGlobals.document;
    else delete globalThis.document;
  }
});
