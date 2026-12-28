import { test, expect } from "@playwright/test";
import {
  assertNoObservedFailures,
  isolateExternalServices
} from "./support/isolate-external-services.js";

test.beforeEach(async ({ page }) => {
  // 09:00 em America/Sao_Paulo (12:00 UTC), antes do limite de antecedência
  // dos horários matinais. O relógio é instalado antes de qualquer navegação.
  await page.clock.install({ time: new Date("2026-12-23T12:00:00.000Z") });
});

test.afterEach(async ({ page }) => {
  assertNoObservedFailures(page, expect);
});

test("index loads its ESM graph and local assets without browser errors", async ({ page }) => {
  const observed = await isolateExternalServices(page);
  const badConsole = [];
  page.on("console", message => {
    if (message.type() === "error") badConsole.push(message.text());
  });

  const response = await page.goto("/");
  expect(response?.ok()).toBeTruthy();
  await expect(page.locator("#procedureGrid [data-proc-card]").first()).toBeVisible();
  await expect(page.locator("#catalogo")).toBeVisible();

  expect(observed.pageErrors).toEqual([]);
  expect(observed.localAssetFailures).toEqual([]);
  expect(badConsole).toEqual([]);
  expect(observed.unsafeProductionRequests).toEqual([]);
});

test("procedure details and waitlist can be opened and dismissed", async ({ page }) => {
  await isolateExternalServices(page);
  await page.goto("/");

  const availableProcedure = page.locator('#procedureGrid [data-proc-card="volume-brasileiro"]');
  await expect(availableProcedure).toBeVisible();
  const catalogImage = await availableProcedure.locator("img").elementHandle();
  await availableProcedure.focus();
  await availableProcedure.click();
  await expect(page.locator("#procedureDetailsModal")).toBeVisible();
  expect(
    await catalogImage.evaluate(image => image.isConnected),
    "selecionar um procedimento não deve desmontar sua imagem do catálogo"
  ).toBe(true);
  await expect(page.locator("#detailsTitle")).not.toBeEmpty();

  await page.locator("#closeDetailsModalBtn").click();
  await expect(page.locator("#procedureDetailsModal")).toBeHidden();
  await expect(availableProcedure).toBeFocused();

  const unavailableProcedure = page.locator('#procedureGrid [data-proc-card="fio-a-fio"]');
  await expect(unavailableProcedure).toBeVisible();
  await unavailableProcedure.click();
  await expect(page.locator("#waitlistSheetModal")).toBeVisible();
  await page.locator("#closeWaitlistSheetBtn").click();
  await expect(page.locator("#waitlistSheetModal")).toBeHidden();
  await expect(unavailableProcedure).toBeFocused();
});

test("procedure details stay flush with the dynamic viewport and lock background scrolling", async ({ page }) => {
  await isolateExternalServices(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.locator('#procedureGrid [data-proc-card="volume-brasileiro"]').click();

  const modal = page.locator("#procedureDetailsModal");
  await expect(modal).toBeVisible();
  await expect.poll(() => page.locator("body").evaluate(element => getComputedStyle(element).overscrollBehavior)).toBe("none");
  await expect.poll(() => modal.evaluate(element => getComputedStyle(element).overscrollBehavior)).toBe("contain");

  const initial = await modal.evaluate(element => {
    const rect = element.getBoundingClientRect();
    return { position: getComputedStyle(element).position, top: rect.top, bottom: rect.bottom, height: rect.height, viewport: window.innerHeight };
  });
  expect(initial.position).toBe("fixed");
  expect(initial.top).toBe(0);
  expect(Math.abs(initial.bottom - initial.viewport)).toBeLessThanOrEqual(1);
  expect(Math.abs(initial.height - initial.viewport)).toBeLessThanOrEqual(1);

  // Issue #231: shell encostada na base e CTA como rodapé do sheet, fora
  // da área rolável — inteiro e clicável sem rolar, sem faixa vazando
  // abaixo do sheet. Poll para a animação de entrada assentar.
  await expect.poll(() => modal.evaluate(element => {
    const shell = element.querySelector(".details-v1-shell").getBoundingClientRect();
    const footer = element.querySelector(".details-v1-footer").getBoundingClientRect();
    const cta = element.querySelector("#detailsBookBtn").getBoundingClientRect();
    const body = element.querySelector(".details-v1-body").getBoundingClientRect();
    const hitCta = document.elementFromPoint(cta.left + cta.width / 2, cta.top + cta.height / 2)?.id;
    return Math.abs(shell.bottom - window.innerHeight) <= 1
      && Math.abs(footer.bottom - window.innerHeight) <= 1
      && Math.abs(body.bottom - footer.top) <= 1
      && cta.top >= footer.top
      && cta.bottom <= footer.bottom
      && hitCta === "detailsBookBtn";
  }), { message: "shell e rodapé com CTA devem encostar na base do viewport" }).toBe(true);

  await page.setViewportSize({ width: 390, height: 600 });
  await expect.poll(() => modal.evaluate(element => Math.round(element.getBoundingClientRect().height))).toBe(600);
  // Após o resize (análogo à barra do navegador recolhendo), o rodapé
  // continua encostado na base, sem faixa vazando abaixo do sheet.
  await expect.poll(() => modal.evaluate(element => {
    const footer = element.querySelector(".details-v1-footer").getBoundingClientRect();
    return Math.abs(footer.bottom - window.innerHeight) <= 1;
  }), { message: "rodapé dos detalhes deve seguir na base após resize" }).toBe(true);

  const coverage = await modal.evaluate(element => {
    const points = [
      [1, 1],
      [window.innerWidth - 2, 1],
      [1, window.innerHeight - 2],
      [window.innerWidth - 2, window.innerHeight - 2]
    ];
    return points.map(([x, y]) => {
      const hit = document.elementFromPoint(x, y);
      return Boolean(hit && (hit === element || element.contains(hit)));
    });
  });
  expect(coverage, "o backdrop deve cobrir os quatro cantos do viewport").toEqual([true, true, true, true]);

  await page.setViewportSize({ width: 390, height: 320 });
  const scrollBody = modal.locator(".details-v1-body");
  const handle = modal.locator(".details-v1-handle");
  await expect.poll(
    () => scrollBody.evaluate(element => element.scrollHeight > element.clientHeight),
    { message: "o conteúdo do bottom sheet deve gerar overflow interno real" }
  ).toBe(true);

  // Medir antes e depois no mesmo frame evita confundir a animação de entrada
  // do sheet (420 ms) com um deslocamento causado pela rolagem do conteúdo.
  const scrollMetrics = await modal.evaluate(modalElement => {
    const body = modalElement.querySelector(".details-v1-body");
    const handleElement = modalElement.querySelector(".details-v1-handle");
    const handleTopBefore = handleElement.getBoundingClientRect().top;
    const maxScroll = body.scrollHeight - body.clientHeight;
    body.scrollTop = Math.min(120, maxScroll);
    const scrollTop = body.scrollTop;
    const handleTopAfter = handleElement.getBoundingClientRect().top;
    return { maxScroll, scrollTop, handleDelta: Math.abs(handleTopAfter - handleTopBefore) };
  });
  expect(scrollMetrics.maxScroll, "o conteúdo deve exceder a altura visível do body").toBeGreaterThan(0);
  expect(scrollMetrics.scrollTop, "o conteúdo interno deve permitir rolagem efetiva").toBeGreaterThan(0);
  expect(scrollMetrics.handleDelta, "o handle deve permanecer fixo enquanto o body rola").toBeLessThanOrEqual(1);

  await page.locator("#closeDetailsModalBtn").click();
  await expect(modal).toBeHidden();
  await expect.poll(() => page.locator("body").evaluate(element => getComputedStyle(element).overflow)).not.toBe("hidden");
  await expect.poll(() => page.locator("html").evaluate(element => getComputedStyle(element).overflow)).not.toBe("hidden");
});

test("date navigation loads mocked availability and allows selecting a time", async ({ page }) => {
  await isolateExternalServices(page);
  await page.goto("/");
  await page.locator('#procedureGrid [data-proc-card="volume-brasileiro"]').click();
  await page.locator("#detailsBookBtn").click();

  const dates = page.locator("#dateStrip .date-chip:not(:disabled)");
  await expect(dates.last()).toBeVisible();
  await dates.last().click();

  const availableSlot = page.locator("#slotGrid .slot-btn:not(:disabled)").first();
  await expect(availableSlot).toBeVisible({ timeout: 10_000 });
  await availableSlot.click();
  await expect(availableSlot).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#scheduleContinueBtn")).toBeEnabled();
});

test("keyboard navigation changes catalog tabs and moves focus", async ({ page }) => {
  await isolateExternalServices(page);
  await page.goto("/");
  await page.locator("#catalogTabColocacao").focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("#catalogTabManutencao")).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#catalogTabManutencao")).toBeFocused();
  expect(await page.locator("#catalogTabManutencao").evaluate(element => element.matches(":focus-visible"))).toBe(true);
});

test("booking modal opens from procedure details and supports Escape", async ({ page }) => {
  await isolateExternalServices(page);
  await page.goto("/");
  await page.locator('#procedureGrid [data-proc-card="volume-brasileiro"]').click();
  await page.locator("#detailsBookBtn").click();

  const modal = page.locator("#bookingModal");
  await expect(modal).toBeVisible();
  await expect(modal.locator("#bookingStepProgress")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(modal).toBeHidden();
});


test("availability reports errors and supports retry without production writes", async ({ page }) => {
  let attempts = 0;
  let retryRequested = false;
  await isolateExternalServices(page, {
    onFreebusy: async (route) => {
      attempts += 1;
      if (!retryRequested) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ ok: false })
        });
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 250));
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ busy: [] })
      });
    }
  });
  await page.goto("/");

  await page.locator('#procedureGrid [data-proc-card="volume-brasileiro"]').click();
  await page.locator("#detailsBookBtn").click();

  await expect(page.locator("#slotGrid .slot-error")).toBeVisible();
  await expect(page.locator("#slotGrid .slot-error")).toContainText(/Não foi possível consultar a agenda/i);

  // Aguarda a falha inicial ser refletida na UI antes de capturar a contagem.
  const attemptsBeforeRetry = attempts;
  expect(attemptsBeforeRetry, "a consulta inicial deve passar pelo mock de /freebusy").toBeGreaterThan(0);

  retryRequested = true;
  await page.locator('#slotGrid [data-action="retry-availability"]').click();

  // A contagem só é validada depois de observar a nova requisição do retry.
  await expect.poll(() => attempts).toBeGreaterThan(attemptsBeforeRetry);
  await expect(page.locator("#slotGrid .slot-btn:not(:disabled)").first()).toBeVisible();
});


test("availability clearly reports a day with no free slots", async ({ page }) => {
  await isolateExternalServices(page, {
    onFreebusy: async (route, url) => {
      const date = url.searchParams.get("date");
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          busy: [{ start: date + "T00:00:00.000Z", end: date + "T23:59:59.000Z" }]
        })
      });
    }
  });
  await page.goto("/");

  await page.locator('#procedureGrid [data-proc-card="volume-brasileiro"]').click();
  await page.locator("#detailsBookBtn").click();
  await expect(page.locator("#slotGrid .slot-empty")).toBeVisible();
  await expect(page.locator("#slotGrid .slot-empty")).toContainText(/Não encontramos horários livres neste dia/i);
  await expect(page.locator("#slotGrid .slot-btn:not(:disabled)")).toHaveCount(0);
});

test("booking progresses through care, contact and review, validates contact and supports returning", async ({ page }) => {
  await isolateExternalServices(page);
  await page.goto("/");
  await page.locator('#procedureGrid [data-proc-card="volume-brasileiro"]').click();
  await page.locator("#detailsBookBtn").click();

  const availableSlot = page.locator("#slotGrid .slot-btn:not(:disabled)").first();
  await expect(availableSlot).toBeVisible();
  await availableSlot.click();
  await page.locator("#scheduleContinueBtn").click();
  await expect(page.locator("#bookingCareStep")).toBeVisible();
  await page.locator("#intakeRemovalCheckbox").check();

  await page.locator("#careContinueBtn").click();
  await expect(page.locator("#bookingContactFields")).toBeVisible();
  // Issue #223: Passo 3 abre sem autofoco no Nome (teclado recolhido no
  // mobile) e sem erro de validação antes de blur/digitação/envio. O
  // foco vai para o título do passo, para leitor de tela anunciar a etapa.
  await expect(page.locator("#bookingContactStepTitle")).toBeFocused();
  await expect(page.locator("#clientName")).not.toBeFocused();
  await expect(page.locator("#clientNameError")).toBeHidden();
  await expect(page.locator("#clientPhoneError")).toBeHidden();
  await expect(page.locator("#clientName")).not.toHaveAttribute("aria-invalid", "true");
  await expect(page.locator("#clientPhone")).not.toBeFocused();
  await expect(page.locator("#clientPhone")).not.toHaveAttribute("aria-invalid", "true");
  // O erro só aparece depois que a cliente interage e sai do campo.
  await page.locator("#clientName").click();
  await page.locator("#clientPhone").click();
  await expect(page.locator("#clientNameError")).toBeVisible();
  await page.locator("#clientName").fill("Maria Silva");
  await expect(page.locator("#clientNameError")).toBeHidden();
  await page.locator("#clientPhone").fill("123");
  await page.locator("#confirmBookingBtn").click();
  await expect(page.locator("#clientPhone")).toHaveAttribute("aria-invalid", "true");
  await expect(page.locator("#clientPhoneError")).toContainText(/celular brasileiro válido|faltam dígitos/i);

  await page.locator("#clientPhone").fill("21999999999");
  await page.locator("#confirmBookingBtn").click();
  await expect(page.locator("#bookingReviewPanel")).toBeVisible();
  await expect(page.locator("#bookingReviewSummary")).toContainText("Volume Brasileiro");
  await expect(page.locator("#bookingReviewSummary")).toContainText(/R\$/);
  await expect(page.locator("#bookingReviewSummary")).toContainText(/\d{2}:\d{2}–\d{2}:\d{2}/);
  await expect(page.locator("#bookingReviewSummary")).toContainText(/remoção/i);
  await expect(page.locator("#bookingReviewSummary")).toContainText("160");
  await expect(page.locator("#bookingReviewSummary")).not.toContainText(/alergia|RG Mall/i);
  await expect(page.locator("#confirmBookingBtn")).toHaveText("Confirmar");
  await expect(page.locator("#bookingStepProgress")).toContainText(/Pagamento|PASSO 4/i);

  await page.locator("#reviewBackBtn").click();
  await expect(page.locator("#bookingContactFields")).toBeVisible();
  await expect(page.locator("#bookingContactStepTitle")).toBeFocused();
  await expect(page.locator("#clientName")).not.toBeFocused();
  await page.locator("#bookingDateBackBtn").click();
  await expect(page.locator("#bookingCareStep")).toBeVisible();
  await page.locator("#careBackBtn").click();
  await expect(page.locator("#bookingDateStep")).toBeVisible();
});

test("care step navigation is a footer outside the scroll area and final content stays visible (#225/#231)", async ({ page }) => {
  await isolateExternalServices(page);
  // Viewport mobile baixo: o Passo 2 precisa rolar de verdade para a
  // medição valer (scrollHeight > clientHeight é assertado abaixo).
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto("/");
  await page.locator('#procedureGrid [data-proc-card="volume-brasileiro"]').click();
  await page.locator("#detailsBookBtn").click();

  const availableSlot = page.locator("#slotGrid .slot-btn:not(:disabled)").first();
  await expect(availableSlot).toBeVisible();
  await availableSlot.click();
  await page.locator("#scheduleContinueBtn").click();
  await expect(page.locator("#bookingCareStep")).toBeVisible();

  // Issue #231: a navegação do Passo 2 é rodapé do sanduíche, fora da
  // área rolável — inteira e clicável na base do card sem precisar rolar,
  // mesmo quando o viewport dinâmico do Chrome Android muda de altura.
  // (No Playwright lvh == dvh; quem valida a barra recolhendo é o
  // aparelho real. Aqui vale o contrato geométrico do sanduíche.)
  await expect(page.locator("#bookingCareNav")).toBeVisible();
  const navBeforeScroll = await page.evaluate(() => {
    const nav = document.querySelector("#bookingCareNav").getBoundingClientRect();
    const card = document.querySelector("#bookingModal .modal-card").getBoundingClientRect();
    const body = document.querySelector("#bookingModal .modal-body").getBoundingClientRect();
    return { navTop: nav.top, navBottom: nav.bottom, cardBottom: card.bottom, bodyBottom: body.bottom, viewport: window.innerHeight };
  });
  expect(Math.abs(navBeforeScroll.navBottom - navBeforeScroll.cardBottom)).toBeLessThanOrEqual(1);
  expect(Math.abs(navBeforeScroll.cardBottom - navBeforeScroll.viewport)).toBeLessThanOrEqual(1);
  expect(Math.abs(navBeforeScroll.bodyBottom - navBeforeScroll.navTop)).toBeLessThanOrEqual(1);

  // Rola a área rolável até o fim: o aviso final precisa ficar inteiro
  // acima do rodapé, com o respiro normal do .modal-body (28px).
  const measureAtScrollEnd = () => page.evaluate(() => {
    const body = document.querySelector("#bookingModal .modal-body");
    body.scrollTop = body.scrollHeight;
    const rect = selector => document.querySelector(selector).getBoundingClientRect();
    const bodyRect = body.getBoundingClientRect();
    const helpRect = rect("#intakeNotesHelp");
    const navRect = rect("#bookingCareNav");
    const hitAt = (x, y) => document.elementFromPoint(x, y)?.id || null;
    return {
      scrollTop: body.scrollTop,
      maxScrollTop: body.scrollHeight - body.clientHeight,
      bodyTop: bodyRect.top,
      bodyBottom: bodyRect.bottom,
      helpTop: helpRect.top,
      helpBottom: helpRect.bottom,
      navTop: navRect.top,
      navBottom: navRect.bottom,
      actionsDisplay: getComputedStyle(document.querySelector("#bookingModalActions")).display,
      stickyBarDisplay: getComputedStyle(document.querySelector("#scheduleStickyBar")).display,
      hitHelp: hitAt(helpRect.left + helpRect.width / 2, helpRect.top + helpRect.height / 2),
      hitContinue: hitAt(rect("#careContinueBtn").left + 20, navRect.top + navRect.height / 2)
    };
  });

  await expect.poll(async () => {
    const m = await measureAtScrollEnd();
    return Math.abs(m.scrollTop - m.maxScrollTop) <= 1;
  }, { message: "a rolagem do Passo 2 deve alcançar o fim do conteúdo" }).toBe(true);

  const metrics = await measureAtScrollEnd();
  expect(metrics.maxScrollTop, "o Passo 2 deve exceder a altura visível neste viewport").toBeGreaterThan(0);
  expect(metrics.actionsDisplay).toBe("none");
  expect(metrics.stickyBarDisplay).toBe("none");
  // Aviso final inteiro visível, acima do rodapé.
  expect(metrics.helpTop).toBeGreaterThanOrEqual(metrics.bodyTop);
  expect(metrics.helpBottom).toBeLessThanOrEqual(metrics.bodyBottom);
  expect(metrics.helpBottom).toBeLessThanOrEqual(metrics.navTop);
  expect(metrics.hitHelp).toBe("intakeNotesHelp");
  expect(metrics.hitContinue).toBe("careContinueBtn");
  const finalGap = metrics.bodyBottom - metrics.helpBottom;
  expect(finalGap).toBeGreaterThanOrEqual(20);
  expect(finalGap).toBeLessThanOrEqual(40);
});

test("waitlist contact validation blocks invalid data and keeps external WhatsApp unopened", async ({ page }) => {
  await isolateExternalServices(page);
  await page.goto("/");
  await page.locator('#procedureGrid [data-proc-card="fio-a-fio"]').click();
  await expect(page.locator("#waitlistSheetModal")).toBeVisible();

  await page.locator("#waitlistPhone").fill("123");
  await page.locator("#waitlistSubmitBtn").click();
  await expect(page.locator("#waitlistPhone")).toHaveAttribute("aria-invalid", "true");
  await expect(page.locator("#waitlistPhoneError")).toBeVisible();
  await expect(page.locator("#waitlistSheetModal")).toBeVisible();
  await expect(page.locator("#waitlistPhone")).toBeFocused();
});

for (const width of [360, 390, 1280]) {
  test(`layout at ${width}px has no horizontal document overflow`, async ({ page }) => {
    await isolateExternalServices(page);
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    await expect(page.locator("#catalogo")).toBeVisible();

    const dimensions = await page.evaluate(() => ({
      documentWidth: document.documentElement.scrollWidth,
      viewportWidth: document.documentElement.clientWidth
    }));
    expect(dimensions.documentWidth).toBeLessThanOrEqual(dimensions.viewportWidth);
    await expect(page.locator("#catalogContinueBtn")).toBeVisible();
    await expect(page.locator("#catalogContinueBtn")).toBeEnabled();
  });
}


test("booking modal traps keyboard focus within the active dialog", async ({ page }) => {
  await isolateExternalServices(page);
  await page.goto("/");
  await page.locator('#procedureGrid [data-proc-card="volume-brasileiro"]').click();
  await page.locator("#detailsBookBtn").click();

  const closeButton = page.locator("#closeModalBtn");
  const lastFocusable = page.locator("#slotGrid .slot-btn:not(:disabled)").last();
  await expect(page.locator("#bookingModal")).toBeVisible();
  await expect(closeButton).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(lastFocusable).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(closeButton).toBeFocused();
});

test("homologation page exposes noindex and test warning without production calls", async ({ page }) => {
  const observed = await isolateExternalServices(page, { allowProductionReads: false });
  await page.goto("/homologacao.html");

  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
  await expect(page.getByRole("alert")).toContainText(/HOMOLOGAÇÃO.*pagamentos de teste/i);
  await expect(page.locator("#catalogo")).toBeVisible();
  expect(observed.unsafeProductionRequests).toEqual([]);
});
