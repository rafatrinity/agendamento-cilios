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
  const previous = root.querySelector("[data-testimonial-prev]");
  const next = root.querySelector("[data-testimonial-next]");
  const toggle = root.querySelector("[data-testimonial-toggle]");
  const status = root.querySelector("[data-testimonial-status]");
  const announcer = root.querySelector("[data-testimonial-announcer]");
  const controls = root.querySelector("[data-testimonial-controls]");
  if (!viewport || !track || !previous || !next || !toggle || !status || !controls) return;

  const slides = renderTestimonials(track);
  if (slides.length < 2) return;
  root.dataset.initialized = "true";
  controls.hidden = false;

  let activeIndex = 0;
  let pointerDown = false;
  let hovered = false;
  let focused = false;
  let pauseUntil = 0;
  let autoplayTimer = null;
  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  let autoplayEnabled = !reducedMotion?.matches;

  const updateStatus = () => {
    status.textContent = `${activeIndex + 1} / ${slides.length}`;
  };
  const announceManualNavigation = () => {
    if (announcer) announcer.textContent = `Avaliação ${activeIndex + 1} de ${slides.length}`;
  };
  const updateToggle = () => {
    toggle.setAttribute("aria-pressed", String(autoplayEnabled));
    toggle.setAttribute("aria-label", "Reprodução automática");
    toggle.classList.toggle("is-paused", !autoplayEnabled);
  };

  const goTo = (requestedIndex, userInitiated = false) => {
    const wrapsAround = requestedIndex < 0 || requestedIndex >= slides.length;
    activeIndex = wrapTestimonialIndex(0, requestedIndex, slides.length);
    if (userInitiated) pauseUntil = Date.now() + 9000;
    viewport.scrollTo({
      left: activeIndex * viewport.clientWidth,
      behavior: reducedMotion?.matches || wrapsAround ? "auto" : "smooth"
    });
    updateStatus();
    if (userInitiated) announceManualNavigation();
  };

  const syncFromScroll = () => {
    if (viewport.clientWidth <= 0) return;
    const nextIndex = Math.round(viewport.scrollLeft / viewport.clientWidth);
    activeIndex = Math.min(slides.length - 1, Math.max(0, nextIndex));
    updateStatus();
  };

  const isPaused = () => document.hidden || root.getClientRects().length === 0 || hovered || focused || pointerDown || Date.now() < pauseUntil;
  const startAutoplay = () => {
    if (autoplayTimer || !autoplayEnabled) return;
    autoplayTimer = window.setInterval(() => {
      if (!isPaused()) goTo(activeIndex + 1);
    }, 6000);
  };
  const stopAutoplay = () => {
    if (autoplayTimer) window.clearInterval(autoplayTimer);
    autoplayTimer = null;
  };

  previous.addEventListener("click", () => goTo(activeIndex - 1, true));
  next.addEventListener("click", () => goTo(activeIndex + 1, true));
  toggle.addEventListener("click", () => {
    autoplayEnabled = !autoplayEnabled;
    updateToggle();
    if (autoplayEnabled) {
      pauseUntil = 0;
      focused = false;
      startAutoplay();
    } else {
      stopAutoplay();
    }
  });
  viewport.addEventListener("scroll", syncFromScroll, { passive: true });
  viewport.addEventListener("wheel", () => { pauseUntil = Date.now() + 9000; }, { passive: true });
  viewport.addEventListener("pointerdown", () => {
    pointerDown = true;
    pauseUntil = Date.now() + 9000;
  });
  window.addEventListener("pointerup", () => {
    if (!pointerDown) return;
    pointerDown = false;
    pauseUntil = Date.now() + 9000;
  });
  window.addEventListener("pointercancel", () => { pointerDown = false; });
  root.addEventListener("mouseenter", () => { hovered = true; });
  root.addEventListener("mouseleave", () => { hovered = false; });
  root.addEventListener("focusin", () => { focused = true; });
  root.addEventListener("focusout", () => {
    window.setTimeout(() => {
      focused = root.contains(document.activeElement);
      if (!focused) pauseUntil = Date.now() + 9000;
    }, 0);
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) pauseUntil = Date.now() + 1000;
  });
  window.addEventListener("resize", () => {
    viewport.scrollTo({ left: activeIndex * viewport.clientWidth, behavior: "auto" });
  }, { passive: true });

  reducedMotion?.addEventListener?.("change", (event) => {
    if (event.matches) {
      autoplayEnabled = false;
      stopAutoplay();
    }
    updateToggle();
  });

  updateStatus();
  updateToggle();
  if (autoplayEnabled) startAutoplay();
}

if (typeof document !== "undefined") {
  const init = () => initTestimonialsCarousel();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
}
