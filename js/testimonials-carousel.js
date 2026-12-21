export const TESTIMONIALS = Object.freeze([
  {
    date: "30 de dezembro de 2025",
    text: "Foi um prazeeeer te conhecer e conhecer seu trabalho ❤️ fez exatamente como eu qria to apaixonada. Trabalho impecável"
  },
  {
    date: "30 de dezembro de 2025",
    text: "Oiii, boa noite!! Eu que agradeço.. atendimento incrível, gostei mtt de vc e do seu trabalho 💖💖💖"
  },
  {
    date: "17 de dezembro de 2025",
    text: "Amei ❣️ Vc trabalha maravilhosamente bem 👏👏👏👏 Mão levíssima!"
  },
  {
    date: "14 de outubro de 2025",
    text: "Agora não te largo mais. Sucesso"
  },
  {
    date: "14 de outubro de 2025",
    text: "Os cílios tá intacto. Minina. Já já tiro ft de perto. Para te mostrar"
  },
  {
    date: "16 de setembro de 2025",
    text: "Eu ameiiii. Obrigada mesmo. Essa semana já deixo marcado a manutenção. Que Deus abençoe seu trabalho e sua vida muito mas muito sucesso"
  },
  {
    date: "16 de setembro de 2025",
    text: "Oii😍 Estão impecáveis 😍 continua lindos"
  },
  {
    date: "16 de setembro de 2025",
    text: "Está tudo bem, estou cuidando conforme as orientações que me passou"
  },
  {
    date: "16 de setembro de 2025",
    text: "Fiz sua propaganda lá no salão quando fui fazer progressiva"
  },
  {
    date: "16 de setembro de 2025",
    text: "Obrigada você, eu ameii muito os cílios. Do jeito que eu gosto. Depois já vamos agendar as manutenções kkkkk"
  },
  {
    date: "16 de setembro de 2025",
    text: "Bom dia Amanda tudo bem. Olha estou amando hj que lavei eles 😘😘 kkkk só caiu 2 fios apenas. Estou muito feliz obrigada. Excelente trabalho"
  },
  {
    date: "16 de setembro de 2025",
    text: "Haaa q bom q ela foi fazer com vc, eu q passei o contato"
  },
  {
    date: "16 de setembro de 2025",
    text: "Oi, td bem e vc? Tá lindo, recebi elogios com esse. Eu tbm, te indiquei"
  }
]);

export function wrapTestimonialIndex(index, delta, total = TESTIMONIALS.length) {
  if (!Number.isInteger(total) || total <= 0) return 0;
  const current = Number.isFinite(index) ? Math.trunc(index) : 0;
  const step = Number.isFinite(delta) ? Math.trunc(delta) : 0;
  return ((current + step) % total + total) % total;
}

export function renderTestimonials(track, testimonials = TESTIMONIALS) {
  if (!track || !track.ownerDocument) return [];
  const doc = track.ownerDocument;
  const slides = testimonials.map((testimonial, index) => {
    const slide = doc.createElement("article");
    slide.className = "hero-testimonial-slide";
    slide.dataset.testimonialIndex = String(index);
    slide.setAttribute("role", "group");
    slide.setAttribute("aria-roledescription", "avaliação");
    slide.setAttribute("aria-label", `${index + 1} de ${testimonials.length}`);

    const quote = doc.createElement("p");
    quote.className = "hero-testimonial-quote";
    quote.textContent = `“${testimonial.text}”`;

    const date = doc.createElement("span");
    date.className = "hero-testimonial-date";
    date.textContent = testimonial.date;

    slide.append(quote, date);
    return slide;
  });
  track.replaceChildren(...slides);
  return slides;
}

export function initTestimonialsCarousel(root = document.querySelector("[data-testimonial-carousel]")) {
  if (!root || root.dataset.initialized === "true") return;

  const viewport = root.querySelector("[data-testimonial-viewport]");
  const track = root.querySelector("[data-testimonial-track]");
  const announcer = root.querySelector("[data-testimonial-announcer]");
  if (!viewport || !track) return;

  const slides = renderTestimonials(track);
  if (slides.length < 2) return;

  root.dataset.initialized = "true";
  let activeIndex = 0;
  let pointerId = null;
  let startX = 0;
  let startY = 0;
  let lastX = 0;
  let horizontalGesture = false;
  let autoplayTimer = null;

  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  let autoplayEnabled = !reducedMotion?.matches;

  const render = (announce = false) => {
    // Evita -0% no primeiro slide, mantendo o estado inicial determinístico.
    const offset = activeIndex === 0 ? 0 : -activeIndex * 100;
    track.style.transform = `translate3d(${offset}%, 0, 0)`;
    if (announce === true && announcer) {
      announcer.textContent = `Avaliação ${activeIndex + 1} de ${slides.length}`;
    }
  };

  const stopAutoplay = () => {
    if (autoplayTimer !== null) window.clearTimeout(autoplayTimer);
    autoplayTimer = null;
  };

  const scheduleAutoplay = () => {
    stopAutoplay();
    if (!autoplayEnabled || document.hidden) return;

    autoplayTimer = window.setTimeout(() => {
      autoplayTimer = null;
      if (root.getClientRects().length > 0 && !document.hidden && pointerId === null) {
        activeIndex = wrapTestimonialIndex(activeIndex, 1, slides.length);
        render();
      }
      scheduleAutoplay();
    }, 4500);
  };

  const goTo = (delta) => {
    activeIndex = wrapTestimonialIndex(activeIndex, delta, slides.length);
    render(true);
    scheduleAutoplay();
  };

  const clearPointerGesture = () => {
    pointerId = null;
    horizontalGesture = false;
    viewport.classList.remove("is-dragging");
    scheduleAutoplay();
  };

  viewport.addEventListener("pointerdown", (event) => {
    if (pointerId !== null || event.isPrimary === false ||
        (event.pointerType === "mouse" && event.button !== 0)) return;

    pointerId = event.pointerId;
    startX = lastX = event.clientX;
    startY = event.clientY;
    horizontalGesture = false;
  });

  viewport.addEventListener("pointermove", (event) => {
    if (pointerId !== event.pointerId) return;

    const deltaX = event.clientX - startX;
    const deltaY = event.clientY - startY;

    if (!horizontalGesture &&
        Math.abs(deltaX) > 8 &&
        Math.abs(deltaX) > Math.abs(deltaY)) {
      horizontalGesture = true;
      stopAutoplay();
      viewport.classList.add("is-dragging");
      if (typeof viewport.setPointerCapture === "function") {
        try {
          viewport.setPointerCapture(event.pointerId);
        } catch (error) {
          if (error?.name !== "NotFoundError") throw error;
        }
      }
    }

    if (!horizontalGesture) return;

    event.preventDefault();
    lastX = event.clientX;
  }, { passive: false });

  const finishGesture = (event) => {
    if (pointerId !== event.pointerId) return;

    lastX = event.clientX;
    const distance = lastX - startX;
    const shouldNavigate = horizontalGesture && Math.abs(distance) >= 40;

    // Limpa o estado antes de qualquer evento lostpointercapture subsequente.
    pointerId = null;
    horizontalGesture = false;
    viewport.classList.remove("is-dragging");

    if (shouldNavigate) goTo(distance < 0 ? 1 : -1);
    else scheduleAutoplay();
  };

  viewport.addEventListener("pointerup", finishGesture);
  viewport.addEventListener("pointercancel", (event) => {
    if (pointerId !== event.pointerId) return;
    clearPointerGesture();
  });
  viewport.addEventListener("lostpointercapture", (event) => {
    if (pointerId !== event.pointerId) return;
    clearPointerGesture();
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopAutoplay();
    else scheduleAutoplay();
  });

  reducedMotion?.addEventListener?.("change", (event) => {
    autoplayEnabled = !event.matches;
    if (autoplayEnabled) scheduleAutoplay();
    else stopAutoplay();
  });

  window.addEventListener("resize", () => render(), { passive: true });

  render();
  scheduleAutoplay();
}

if (typeof document !== "undefined") {
  const init = () => initTestimonialsCarousel();

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
}
