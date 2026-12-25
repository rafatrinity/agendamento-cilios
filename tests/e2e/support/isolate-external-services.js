const productionApi = "https://agendamento-cilios-freebusy-72i374rkrq-rj.a.run.app";

const observationsByPage = new WeakMap();

export function assertNoObservedFailures(page, expect) {
  const observed = observationsByPage.get(page);
  if (!observed) return;
  expect(observed.pageErrors, "erros JavaScript no browser").toEqual([]);
  expect(observed.localAssetFailures, "falhas ao carregar assets locais").toEqual([]);
  expect(observed.unsafeProductionRequests, "requisições inseguras ao backend de produção").toEqual([]);
  observationsByPage.delete(page);
}

export async function isolateExternalServices(page, { allowProductionReads = true, onFreebusy } = {}) {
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
