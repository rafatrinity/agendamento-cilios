import { test, expect } from "@playwright/test";

const productionApi = "https://agendamento-cilios-freebusy-72i374rkrq-rj.a.run.app";

async function isolateExternalServices(page, { allowProductionReads = true } = {}) {
  const unsafeProductionRequests = [];
  const pageErrors = [];
  const localAssetFailures = [];

  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("requestfailed", request => {
    if (request.url().startsWith("http://127.0.0.1:4173/")) {
      localAssetFailures.push(request.url());
    }
  });
  page.on("request", request => {
    if (!request.url().startsWith(productionApi)) return;
    const pathname = new URL(request.url()).pathname;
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
    if (url.startsWith(productionApi)) {
      const pathname = new URL(url).pathname;
      if (pathname === "/catalog") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true, procedures: [] })
        });
      } else if (pathname === "/freebusy") {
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

  return { unsafeProductionRequests, pageErrors, localAssetFailures };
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
  await availableProcedure.focus();
  await availableProcedure.click();
  await expect(page.locator("#procedureDetailsModal")).toBeVisible();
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

for (const width of [360, 390, 1280]) {
  test(\`layout at \${width}px has no horizontal document overflow\`, async ({ page }) => {
    await isolateExternalServices(page);
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    await expect(page.locator("#catalogo")).toBeVisible();

    const dimensions = await page.evaluate(() => ({
      documentWidth: document.documentElement.scrollWidth,
      viewportWidth: document.documentElement.clientWidth
    }));
    expect(dimensions.documentWidth).toBeLessThanOrEqual(dimensions.viewportWidth);
    await expect(page.locator("#catalogContinueBtn")).toBeAttached();
  });
}

test("homologation page exposes noindex and test warning without production calls", async ({ page }) => {
  const observed = await isolateExternalServices(page, { allowProductionReads: false });
  await page.goto("/homologacao.html");

  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
  await expect(page.getByRole("alert")).toContainText(/HOMOLOGAÇÃO.*pagamentos de teste/i);
  await expect(page.locator("#catalogo")).toBeVisible();
  expect(observed.unsafeProductionRequests).toEqual([]);
});
