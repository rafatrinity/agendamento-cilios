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
  assert.match(html, /data-testimonial-viewport[^>]*role="group"/);
  assert.doesNotMatch(html, /data-testimonial-(?:prev|next|toggle|status|controls)/);
  assert.match(html, /js\/testimonials-carousel\.js/);
  assert.match(html, /href="https:\/\/www\.instagram\.com\/stories\/highlights\/18087718447864535\//);
  assert.match(html, /target="_blank" rel="noopener noreferrer"/);
  assert.doesNotMatch(html, /hero-proof-headline/);
  assert.match(css, /touch-action:\s*pan-y/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.match(carouselJs, /setTimeout[\s\S]*?4500/);
  assert.match(carouselJs, /pointerdown/);
  assert.match(carouselJs, /pointermove/);
  assert.match(carouselJs, /pointerup/);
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

test("gesto horizontal tem limiar e o autoplay respeita reduced motion", async () => {
  const js = await readFile(new URL("../js/testimonials-carousel.js", import.meta.url), "utf8");
  assert.match(js, /Math\.abs\(distance\) >= 40/);
  assert.match(js, /pointercancel/);
  assert.match(js, /prefers-reduced-motion: reduce/);
  assert.match(js, /visibilitychange/);
  assert.match(js, /event\.preventDefault\(\)/);
});
