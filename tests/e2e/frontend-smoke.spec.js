import { test, expect } from "@playwright/test";

const productionApi = "https://agendamento-cilios-freebusy-72i374rkrq-rj.a.run.app";

const observationsByPage = new WeakMap();

test.beforeEach(async ({ page }) => {
  // 09:00 em America/Sao_Paulo (12:00 UTC), antes do limite de antecedência
  // dos horários matinais. O relógio é instalado antes de qualquer navegação.
  await page.clock.install({ time: new Date("2026-12-23T12:00:00.000Z") });
});

test.afterEach(async ({ page }) => {
  const observed = observationsByPage.get(page);
  if (!observed) return;
  expect(observed.pageErrors, "erros JavaScript no browser").toEqual([]);
  expect(observed.localAssetFailures, "falhas ao carregar assets locais").toEqual([]);
  expect(observed.unsafeProductionRequests, "requisições inseguras ao backend de produção").toEqual([]);
  observationsByPage.delete(page);
});

async function isolateExternalServices(page, { allowProductionReads = true, onFreebusy } = {}) {
  const unsafeProductionRequests = [];
  const pageErrors = [];
  const localAssetFailures = [];

  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("requestfailed", request => {
    if (!request.url().startsWith("http://127.0.0.1:4173/")) return;

    const failureText = request.failure()?.errorText || "unknown request failure";
    const isAbortedImage = request.resourceType() === "image"
      && /(?:net::)?ERR_ABORTED|NS_BINDING_ABORTED/i.test(failureText);

    // O navegador pode cancelar uma imagem lazy durante navegação/teardown.
    // Cancelamentos não são assets quebrados; falhas reais continuam bloqueando.
    if (!isAbortedImage) {
      localAssetFailures.push({
        url: request.url(),
        resourceType: request.resourceType(),
        failureText
      });
    }
  });
  const productionOrigin = new URL(productionApi).origin;
  page.on("request", request => {
    const requestUrl = new URL(request.url());
    if (requestUrl.origin !== productionOrigin) return;
    const pathname = requestUrl.pathname;
    if (!allowProductionReads || request.method() !== "GET" || pathname === "/book" || pathname.includes("/orders")) {
      unsafeProductionRequests.push(request.url());
    }
  });

  await page.route("**/*", async route => {
    const url = route.request().url();
    if (url.startsWith("http://127.0.0.1:4173/")) {
      await route.continue();
      return;
    }
    const parsedUrl = new URL(url);
    if (parsedUrl.origin === productionOrigin) {
      const pathname = parsedUrl.pathname;
      if (pathname === "/catalog") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true, procedures: [] })
        });
      } else if (pathname === "/freebusy") {
        if (onFreebusy) {
          await onFreebusy(route, parsedUrl);
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ busy: [] })
        });
      } else {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ ok: false })
        });
      }
      return;
    }

    // External identity, font and payment providers stay inert in E2E.
    const type = route.request().resourceType();
    const contentType = type === "stylesheet"
      ? "text/css"
      : type === "script"
        ? "text/javascript"
        : "text/plain";
    await route.fulfill({ status: 200, contentType, body: "" }).catch(() => {});
  });

  const observed = { unsafeProductionRequests, pageErrors, localAssetFailures };
  observationsByPage.set(page, observed);
  return observed;
}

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
  await expect.poll(() => page.locator("body").evaluate(element => getComputedStyle(element).overflow)).toBe("hidden");

  const initial = await modal.evaluate(element => {
    const rect = element.getBoundingClientRect();
    return { position: getComputedStyle(element).position, top: rect.top, bottom: rect.bottom, height: rect.height, viewport: window.innerHeight };
  });
  expect(initial.position).toBe("fixed");
  expect(initial.top).toBe(0);
  expect(Math.abs(initial.bottom - initial.viewport)).toBeLessThanOrEqual(1);
  expect(Math.abs(initial.height - initial.viewport)).toBeLessThanOrEqual(1);

  await page.setViewportSize({ width: 390, height: 600 });
  await expect.poll(() => modal.evaluate(element => Math.round(element.getBoundingClientRect().height))).toBe(600);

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

  await page.locator("#careContinueBtn").click();
  await expect(page.locator("#bookingContactFields")).toBeVisible();
  await page.locator("#clientName").fill("Maria Silva");
  await page.locator("#clientPhone").fill("123");
  await page.locator("#confirmBookingBtn").click();
  await expect(page.locator("#clientPhone")).toHaveAttribute("aria-invalid", "true");
  await expect(page.locator("#clientPhoneError")).toContainText(/celular brasileiro válido|faltam dígitos/i);

  await page.locator("#clientPhone").fill("21999999999");
  await page.locator("#confirmBookingBtn").click();
  await expect(page.locator("#bookingReviewPanel")).toBeVisible();
  await expect(page.locator("#bookingReviewSummary")).toContainText("Volume Brasileiro");
  await expect(page.locator("#bookingReviewSummary")).toContainText(/R\$/);
  await expect(page.locator("#bookingReviewSummary")).toContainText(/\d{2}:\d{2}/);

  await page.locator("#reviewBackBtn").click();
  await expect(page.locator("#bookingContactFields")).toBeVisible();
  await page.locator("#bookingDateBackBtn").click();
  await expect(page.locator("#bookingCareStep")).toBeVisible();
  await page.locator("#careBackBtn").click();
  await expect(page.locator("#bookingDateStep")).toBeVisible();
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
