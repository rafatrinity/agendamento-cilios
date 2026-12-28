import { test, expect } from "@playwright/test";
import {
  assertNoObservedFailures,
  isolateExternalServices
} from "./support/isolate-external-services.js";

// Issue #227: comportamento observável do modal de procedimento.
// Estes cenários substituem asserções textuais sobre js/main.js/CSS por
// interação real, estilos computados e estado final no navegador. Renomear
// funções/variáveis ou reformatar o código não deve quebrá-los.

test.afterEach(async ({ page }) => {
  assertNoObservedFailures(page, expect);
});

async function gotoHome(page) {
  await isolateExternalServices(page);
  await page.goto("/");
  await expect(page.locator('#procedureGrid [data-proc-card="volume-brasileiro"]')).toBeVisible();
}

async function openDetails(page, procId = "volume-brasileiro", { settle = false } = {}) {
  const card = page.locator(`#procedureGrid [data-proc-card="${procId}"]`);
  await card.scrollIntoViewIfNeeded();
  await card.click();
  const modal = page.locator("#procedureDetailsModal");
  await expect(modal).toBeVisible();
  if (settle) {
    // Gestos só são medidos depois das animações de entrada, para não
    // confundir a abertura com o arraste. Condição determinística, sem
    // espera fixa dependente de carga do runner.
    await waitForAnimationsFinished(modal);
  }
  return modal;
}

async function waitForAnimationsFinished(locator) {
  await locator.evaluate(async element => {
    await Promise.all(
      element.getAnimations({ subtree: true }).map(animation => animation.finished.catch(() => {}))
    );
  });
}

async function computed(locator, properties) {
  return locator.evaluate((element, props) => {
    const style = getComputedStyle(element);
    return Object.fromEntries(props.map(prop => [prop, style[prop]]));
  }, properties);
}

async function backdropAlpha(modal) {
  const backgroundColor = await modal.evaluate(element => getComputedStyle(element).backgroundColor);
  // rgb(...) é opaco (alfa 1); rgba(...) traz o alfa como 4º componente.
  const components = backgroundColor.match(/[\d.]+/g)?.map(Number) || [];
  return components.length >= 4 ? components[3] : 1;
}

async function translateY(locator) {
  const transform = await locator.evaluate(element => getComputedStyle(element).transform);
  if (transform === "none") return 0;
  const values = transform.match(/-?[\d.]+(?:e-?\d+)?/g)?.map(Number) || [];
  // matrix(a, b, c, d, tx, ty) ou matrix3d(..., tx, ty, tz) nos índices 12/13.
  return transform.startsWith("matrix3d") ? values[13] : values[5];
}

async function centerOf(locator) {
  const box = await locator.boundingBox();
  expect(box, "elemento deve ter caixa visível para o gesto").toBeTruthy();
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
}

// Arraste de toque real via CDP, em etapas, para observar o estado
// intermediário (parallax/backdrop) antes de soltar o dedo.
async function startTouchDrag(page, start) {
  const client = await page.context().newCDPSession(page);
  const point = (x, y) => [{ x, y, id: 1 }];
  await client.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: point(start.x, start.y)
  });
  return {
    async moveTo(x, y, { steps = 8, stepDelayMs = 40 } = {}) {
      for (let step = 1; step <= steps; step += 1) {
        const currentX = start.x + ((x - start.x) * step) / steps;
        const currentY = start.y + ((y - start.y) * step) / steps;
        await client.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: point(currentX, currentY)
        });
        if (stepDelayMs) await page.waitForTimeout(stepDelayMs);
      }
      start = { x, y };
    },
    async end() {
      await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await client.detach().catch(() => {});
    }
  };
}

test.describe("mobile", () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true
  });

  test("conteúdo, layout computado, reset de scroll e CTA do procedimento", async ({ page }) => {
    await gotoHome(page);
    const modal = await openDetails(page);
    const sheet = modal.locator(".details-v1-sheet");
    const body = modal.locator(".details-v1-body");

    await expect(page.locator("#detailsTitle")).toHaveText("Volume Brasileiro");
    await expect(page.locator("#detailsDuration")).toHaveText("2h00");
    await expect(page.locator("#detailsMaintenanceLabel")).toHaveText("MANUT. 15–21D");
    await expect(page.locator("#detailsMaintenance")).toContainText("100");
    await expect(page.locator("#detailsPrice")).toContainText("130");
    await expect(page.locator("#detailsPixPill")).toContainText("123,50");
    await expect(page.locator("#detailsPixPill")).toContainText("5%");
    await expect(page.locator("#detailsHighlights li")).toHaveCount(3);
    for (const item of await page.locator("#detailsHighlights li").all()) {
      await expect(item).not.toBeEmpty();
    }
    const hero = page.locator("#detailsHeroImage");
    await expect(hero).toHaveAttribute("alt", "Volume Brasileiro");
    expect(await hero.evaluate(image => image.getAttribute("src"))).toContain("volume-brasileiro");

    const sheetStyle = await computed(sheet, [
      "animationName", "animationDuration", "marginTop",
      "borderTopLeftRadius", "borderTopRightRadius", "display",
      "flexDirection", "overflowY"
    ]);
    // Issue #237: a entrada é da shell inteira (hero + sheet), não da
    // sheet sozinha — sem movimento duplicado.
    expect(sheetStyle.animationName).toBe("none");
    const shellStyle = await computed(modal.locator(".details-v1-shell"), [
      "animationName", "animationDuration"
    ]);
    expect(shellStyle.animationName).toBe("detailsShellRiseFromFloor");
    expect(shellStyle.animationDuration).toBe("0.65s");
    const heroStyle = await computed(hero, ["animationName", "animationDuration"]);
    expect(heroStyle.animationName).toBe("detailsHeroParallaxIn");
    expect(heroStyle.animationDuration).toBe("0.65s");
    const backdropStyle = await computed(modal, ["animationName", "animationDuration"]);
    expect(backdropStyle.animationName).toBe("detailsBackdropFade");
    expect(backdropStyle.animationDuration).toBe("0.65s");
    expect(sheetStyle.marginTop).toBe("-28px");
    expect(sheetStyle.borderTopLeftRadius).toBe("28px");
    expect(sheetStyle.borderTopRightRadius).toBe("28px");
    expect(sheetStyle.display).toBe("flex");
    expect(sheetStyle.flexDirection).toBe("column");
    expect(sheetStyle.overflowY).toBe("hidden");

    const bodyStyle = await computed(body, [
      "display", "flexDirection", "overflowY", "rowGap",
      "paddingTop", "paddingLeft", "paddingRight"
    ]);
    expect(bodyStyle.display).toBe("flex");
    expect(bodyStyle.flexDirection).toBe("column");
    expect(bodyStyle.overflowY).toBe("auto");
    expect(bodyStyle.rowGap).toBe("16px");
    expect(bodyStyle.paddingTop).toBe("12px");
    expect(bodyStyle.paddingLeft).toBe("22px");
    expect(bodyStyle.paddingRight).toBe("22px");

    const statsStyle = await computed(modal.locator(".details-v1-stats"), ["gridTemplateColumns"]);
    expect(statsStyle.gridTemplateColumns.trim().split(/\s+/)).toHaveLength(3);
    expect((await computed(modal.locator(".details-v1-handle"), ["flexShrink"])).flexShrink).toBe("0");
    expect((await computed(modal.locator(".details-v1-shell"), ["backgroundColor"])).backgroundColor)
      .toBe("rgba(0, 0, 0, 0)");

    // Rolar, fechar e reabrir: o sheet sempre volta ao topo.
    await page.setViewportSize({ width: 390, height: 560 });
    await expect.poll(() => body.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
    await body.evaluate(element => { element.scrollTop = element.scrollHeight; });
    expect(await body.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    await page.locator("#closeDetailsModalBtn").click();
    await expect(modal).toBeHidden();

    await openDetails(page);
    expect(await body.evaluate(element => element.scrollTop)).toBe(0);

    // O CTA abre o agendamento do procedimento exibido.
    await page.locator("#detailsBookBtn").click();
    await expect(page.locator("#bookingModal")).toBeVisible();
    await expect(page.locator("#modalTitle")).toContainText("Volume Brasileiro");
    await page.keyboard.press("Escape");
    await expect(page.locator("#bookingModal")).toBeHidden();
  });

  test("abertura (#237): card nasce abaixo da borda inferior e sobe com parallax", async ({ page }) => {
    await gotoHome(page);
    const card = page.locator('#procedureGrid [data-proc-card="volume-brasileiro"]');
    await card.scrollIntoViewIfNeeded();

    // Pausa as animações de entrada no primeiro frame para medir o estado
    // inicial sem depender de timing do runner.
    await page.evaluate(() => {
      const modal = document.getElementById("procedureDetailsModal");
      window.__openingSample = new Promise(resolve => {
        const observer = new MutationObserver(() => {
          if (modal.classList.contains("hidden")) return;
          observer.disconnect();
          const animations = modal.getAnimations({ subtree: true });
          for (const animation of animations) {
            animation.pause();
            animation.currentTime = 0;
          }
          const shell = modal.querySelector(".details-v1-shell");
          const heroImg = modal.querySelector("#detailsHeroImage");
          resolve({
            animationNames: animations.map(animation => animation.animationName),
            shellTop: shell.getBoundingClientRect().top,
            shellHeight: shell.getBoundingClientRect().height,
            shellOpacity: getComputedStyle(shell).opacity,
            heroOpacity: getComputedStyle(heroImg).opacity,
            heroTransform: getComputedStyle(heroImg).transform,
            backdropColor: getComputedStyle(modal).backgroundColor
          });
        });
        observer.observe(modal, { attributes: true, attributeFilter: ["class"] });
      });
    });

    await card.click();
    const modal = page.locator("#procedureDetailsModal");
    await expect(modal).toBeVisible();
    const sample = await page.evaluate(() => window.__openingSample);

    // O card inteiro começa fora da tela, abaixo da borda inferior.
    expect(sample.animationNames).toContain("detailsShellRiseFromFloor");
    expect(sample.animationNames).toContain("detailsHeroParallaxIn");
    expect(sample.animationNames).toContain("detailsBackdropFade");
    expect(sample.shellTop).toBeGreaterThan(sample.shellHeight * 0.9);
    // Card sólido desde o primeiro frame: sem fade na shell nem na foto.
    expect(sample.shellOpacity).toBe("1");
    expect(sample.heroOpacity).toBe("1");
    // Parallax: foto ampliada e deslocada dentro da moldura no início.
    const heroMatrix = sample.heroTransform.match(/-?[\d.]+(?:e-?\d+)?/g)?.map(Number) || [];
    expect(heroMatrix[0]).toBeGreaterThan(1.1);
    expect(heroMatrix[5]).toBeGreaterThan(0);
    // Scrim ainda transparente no primeiro frame (fade só do fundo).
    const alpha = sample.backdropColor.match(/[\d.]+/g)?.map(Number) || [];
    expect(alpha.length >= 4 ? alpha[3] : 1).toBeLessThan(0.05);

    // Meio do tempo ≈ meio do trajeto: o easing não pode completar a
    // subida nos primeiros frames (regressão percebida no aparelho,
    // onde o ease-out-quint fazia a abertura parecer instantânea).
    const midTop = await modal.evaluate(async element => {
      for (const animation of element.getAnimations({ subtree: true })) {
        animation.currentTime = 325;
      }
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const shell = element.querySelector(".details-v1-shell");
      const transform = getComputedStyle(shell).transform;
      const ty = Number(transform.match(/-?[\d.]+(?:e-?\d+)?/g)?.[5] || 0);
      return ty / shell.getBoundingClientRect().height;
    });
    expect(midTop).toBeGreaterThan(0.35);
    expect(midTop).toBeLessThan(0.65);

    // Ao fim da subida: card assentado no topo, scrim no alfa final.
    await modal.evaluate(element => {
      for (const animation of element.getAnimations({ subtree: true })) animation.play();
    });
    await waitForAnimationsFinished(modal);
    const shellBox = await modal.locator(".details-v1-shell").boundingBox();
    expect(Math.abs(shellBox.y)).toBeLessThanOrEqual(1);
    expect(await backdropAlpha(modal)).toBeCloseTo(0.55, 2);
    expect(await translateY(modal.locator("#detailsHeroImage"))).toBeLessThanOrEqual(1);
  });

  test("swipe durante a abertura (#237): gesto cancela a entrada e assume o card", async ({ page }) => {
    await gotoHome(page);
    const card = page.locator('#procedureGrid [data-proc-card="volume-brasileiro"]');
    await card.scrollIntoViewIfNeeded();
    await card.click();
    const modal = page.locator("#procedureDetailsModal");
    await expect(modal).toBeVisible();

    // Toque sintético imediato, ainda dentro dos 650ms de abertura:
    // o arraste deve cancelar shell/parallax/scrim e seguir o dedo.
    const during = await modal.evaluate(element => {
      const sheet = element.querySelector(".details-v1-sheet");
      const handle = element.querySelector(".details-v1-handle");
      const touch = (y) => new Touch({ identifier: 1, target: handle, clientX: 195, clientY: y });
      handle.dispatchEvent(new TouchEvent("touchstart", {
        touches: [touch(400)], changedTouches: [touch(400)], bubbles: true, cancelable: true
      }));
      handle.dispatchEvent(new TouchEvent("touchmove", {
        touches: [touch(480)], changedTouches: [touch(480)], bubbles: true, cancelable: true
      }));
      return {
        shellAnimation: getComputedStyle(element.querySelector(".details-v1-shell")).animationName,
        heroAnimation: getComputedStyle(element.querySelector("#detailsHeroImage")).animationName,
        backdropAnimation: getComputedStyle(element).animationName,
        sheetTransform: getComputedStyle(sheet).transform,
        backdropColor: getComputedStyle(element).backgroundColor
      };
    });
    expect(during.shellAnimation).toBe("none");
    expect(during.heroAnimation).toBe("none");
    expect(during.backdropAnimation).toBe("none");
    const sheetTy = Number(during.sheetTransform.match(/-?[\d.]+(?:e-?\d+)?/g)?.[5] || 0);
    expect(sheetTy).toBeGreaterThan(70);
    const alpha = during.backdropColor.match(/[\d.]+/g)?.map(Number) || [];
    expect(alpha.length >= 4 ? alpha[3] : 1).toBeLessThan(0.55);

    // Soltar abaixo do limiar: sheet volta e o modal segue aberto e
    // utilizável, sem a entrada reiniciar por cima do gesto.
    await modal.evaluate(element => {
      const handle = element.querySelector(".details-v1-handle");
      handle.dispatchEvent(new TouchEvent("touchend", {
        touches: [], changedTouches: [], bubbles: true, cancelable: true
      }));
    });
    await expect(modal).toBeVisible();
    await expect.poll(() => translateY(modal.locator(".details-v1-sheet"))).toBeLessThanOrEqual(1);
    await page.keyboard.press("Escape");
    await expect(modal).toBeHidden();

    // Reabrir depois disso toca a entrada normalmente de novo.
    await openDetails(page, "volume-brasileiro", { settle: true });
    await expect(modal).toBeVisible();
  });

  test("Remoção mostra fallback próprio de destaques e preço Pix", async ({ page }) => {
    await gotoHome(page);
    await openDetails(page, "remocao");

    await expect(page.locator("#detailsTitle")).toHaveText("Remoção");
    await expect(page.locator("#detailsMaintenanceLabel")).toHaveText("TIPO");
    await expect(page.locator("#detailsMaintenance")).toHaveText("Avulso");
    await expect(page.locator("#detailsHighlights li")).toHaveCount(3);
    await expect(page.locator("#detailsPrice")).toContainText("30");
    await expect(page.locator("#detailsPixPill")).toContainText("28,50");

    await page.keyboard.press("Escape");
    await expect(page.locator("#procedureDetailsModal")).toBeHidden();
  });

  test("cascata efetiva: animação de saída vence a entrada mobile e reabertura cancela o fechamento", async ({ page }) => {
    await gotoHome(page);
    const card = page.locator('#procedureGrid [data-proc-card="volume-brasileiro"]');
    const modal = await openDetails(page, "volume-brasileiro", { settle: true });
    const sheet = modal.locator(".details-v1-sheet");

    await page.locator("#closeDetailsModalBtn").click();
    // Resultado efetivo da cascata, sem contar pontos no seletor.
    // Issue #237: quem sai é o card inteiro (shell), com parallax na
    // foto — a sheet sozinha não anima mais (hero não fica pregado).
    const shell = modal.locator(".details-v1-shell");
    await expect.poll(() => shell.evaluate(element => getComputedStyle(element).animationName))
      .toBe("detailsShellExitToFloor");
    expect((await computed(shell, ["animationDuration"])).animationDuration).toBe("0.65s");
    expect((await computed(sheet, ["animationName"])).animationName).toBe("none");
    await expect.poll(() => modal.locator("#detailsHeroImage")
      .evaluate(element => getComputedStyle(element).animationName))
      .toBe("detailsHeroParallaxOut");
    expect((await computed(modal.locator("#detailsHeroImage"), ["animationDuration"])).animationDuration)
      .toBe("0.65s");
    await expect.poll(() => modal.evaluate(element => getComputedStyle(element).animationName))
      .toBe("detailsBackdropFadeOut");
    expect((await computed(modal, ["animationDuration"])).animationDuration).toBe("0.65s");

    // Meio da saída: shell já desceu metade do trajeto e a foto está em
    // parallax — nada pregado no topo (regressão do aparelho).
    const midExit = await modal.evaluate(async element => {
      for (const animation of element.getAnimations({ subtree: true })) {
        animation.pause();
        animation.currentTime = 325;
      }
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const shellEl = element.querySelector(".details-v1-shell");
      const shellTy = Number(getComputedStyle(shellEl).transform.match(/-?[\d.]+(?:e-?\d+)?/g)?.[5] || 0);
      const heroScale = Number(
        getComputedStyle(element.querySelector("#detailsHeroImage")).transform
          .match(/-?[\d.]+(?:e-?\d+)?/g)?.[0] || 1
      );
      const sample = { ratio: shellTy / shellEl.getBoundingClientRect().height, heroScale };
      for (const animation of element.getAnimations({ subtree: true })) animation.play();
      return sample;
    });
    expect(midExit.ratio).toBeGreaterThan(0.35);
    expect(midExit.ratio).toBeLessThan(0.65);
    expect(midExit.heroScale).toBeGreaterThan(1.05);

    // Reabrir durante o fechamento cancela o fechamento pendente: passado
    // o tempo da animação de saída, o modal continua aberto e interativo.
    await card.evaluate(element => element.click());
    await expect(modal).toBeVisible();
    // Issue #237: a entrada reinicia de verdade (shell sobe de novo),
    // não só o fade do scrim com a sheet saltando de volta.
    await expect.poll(() => modal.locator(".details-v1-shell")
      .evaluate(element => getComputedStyle(element).animationName))
      .toBe("detailsShellRiseFromFloor");
    // A entrada reiniciada dura mais que o restante da saída cancelada:
    // se o cancelamento falhasse, o modal já teria escondido ao fim dela.
    await waitForAnimationsFinished(modal);
    await expect(modal).toBeVisible();
    expect(await sheet.evaluate(element => element.classList.contains("is-closing"))).toBe(false);
    expect((await computed(page.locator("body"), ["overscrollBehavior"])).overscrollBehavior).toBe("none");
    expect(await page.evaluate(() => document.documentElement.classList.contains("modal-open"))).toBe(true);

    await page.keyboard.press("Escape");
    await expect(modal).toBeHidden();
    await expect(card).toBeFocused();
    expect((await computed(page.locator("body"), ["overscrollBehavior"])).overscrollBehavior).not.toBe("none");
    expect(await page.evaluate(() => document.documentElement.classList.contains("modal-open"))).toBe(false);
  });

  test("swipe curto: parallax inverso, backdrop clareia e o sheet volta ao lugar", async ({ page }) => {
    await gotoHome(page);
    const modal = await openDetails(page, "volume-brasileiro", { settle: true });
    const sheet = modal.locator(".details-v1-sheet");
    const hero = modal.locator(".details-v1-hero");
    const handle = await centerOf(modal.locator(".details-v1-handle"));

    const drag = await startTouchDrag(page, handle);
    await drag.moveTo(handle.x, handle.y + 70);

    const sheetY = await translateY(sheet);
    const heroY = await translateY(hero);
    expect(sheetY).toBeGreaterThan(40);
    expect(heroY, "hero acompanha mais rápido que o sheet (parallax inverso)").toBeGreaterThan(sheetY);
    const alpha = await backdropAlpha(modal);
    expect(alpha).toBeLessThan(0.55);
    expect(alpha).toBeGreaterThan(0);

    await drag.end();
    // Abaixo do limiar, o gesto é desfeito por completo.
    await expect.poll(() => translateY(sheet)).toBeLessThanOrEqual(1);
    await expect.poll(() => backdropAlpha(modal)).toBeCloseTo(0.55, 2);
    await expect(modal).toBeVisible();
    await expect(page.locator("#closeDetailsModalBtn")).toBeEnabled();
  });

  test("swipe longo fecha sem segunda animação e reabre limpo", async ({ page }) => {
    await gotoHome(page);
    const modal = await openDetails(page, "volume-brasileiro", { settle: true });
    const sheet = modal.locator(".details-v1-sheet");
    const sheetHeight = (await sheet.boundingBox()).height;
    const handle = await centerOf(modal.locator(".details-v1-handle"));

    const drag = await startTouchDrag(page, handle);
    await drag.moveTo(handle.x, handle.y + sheetHeight * 0.4, { stepDelayMs: 25 });
    await drag.end();

    // A saída do swipe é a transição do próprio gesto: nenhuma animação
    // CSS de saída roda por cima dela.
    await expect.poll(() => sheet.evaluate(element => getComputedStyle(element).animationName))
      .toBe("none");
    await expect(modal).toBeHidden({ timeout: 2_000 });
    const residue = await sheet.evaluate(element => ({
      dragging: element.classList.contains("is-dragging"),
      closing: element.classList.contains("is-closing"),
      transform: element.style.transform
    }));
    expect(residue).toEqual({ dragging: false, closing: false, transform: "" });

    await openDetails(page, "volume-brasileiro", { settle: true });
    await expect(modal).toBeVisible();
    await page.locator("#closeDetailsModalBtn").click();
    await expect(modal).toBeHidden();
  });

  test("guardas do swipe: corpo rolado não arrasta, handle arrasta e botão não inicia gesto", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 560 });
    await gotoHome(page);
    const modal = await openDetails(page, "volume-brasileiro", { settle: true });
    const sheet = modal.locator(".details-v1-sheet");
    const body = modal.locator(".details-v1-body");

    await expect.poll(() => body.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
    await body.evaluate(element => { element.scrollTop = 120; });

    // Com o conteúdo rolado, arrastar o corpo rola o conteúdo, não o sheet.
    const title = await centerOf(page.locator("#detailsTitle"));
    const bodyDrag = await startTouchDrag(page, title);
    await bodyDrag.moveTo(title.x, title.y + 80);
    expect(await translateY(sheet)).toBeLessThanOrEqual(1);
    await bodyDrag.end();
    await expect(modal).toBeVisible();

    // Pelo handle, o gesto vale mesmo com o corpo rolado.
    const handle = await centerOf(modal.locator(".details-v1-handle"));
    const handleDrag = await startTouchDrag(page, handle);
    await handleDrag.moveTo(handle.x, handle.y + 60);
    expect(await translateY(sheet)).toBeGreaterThan(30);
    await handleDrag.end();
    await expect(modal).toBeVisible();

    // Sem esperar o settle (240ms) de propósito: o toque sobre o botão
    // logo após o touchend não pode herdar o gesto anterior (race que
    // o CI da promoção 2.0.4 expôs). Começar sobre um controle
    // interativo não inicia o gesto. Evento
    // sintético aqui: um toque real terminando sobre o CTA geraria o
    // clique e abriria o agendamento, mascarando o guarda testado.
    const beforeButtonTouch = await translateY(sheet);
    await page.locator("#detailsBookBtn").evaluate(element => {
      const rect = element.getBoundingClientRect();
      const x = rect.x + rect.width / 2;
      const y = rect.y + rect.height / 2;
      const touch = new Touch({ identifier: 1, target: element, clientX: x, clientY: y });
      element.dispatchEvent(new TouchEvent("touchstart", {
        bubbles: true, cancelable: true, touches: [touch]
      }));
      const moved = new Touch({ identifier: 1, target: element, clientX: x, clientY: y + 90 });
      element.dispatchEvent(new TouchEvent("touchmove", {
        bubbles: true, cancelable: true, touches: [moved]
      }));
      element.dispatchEvent(new TouchEvent("touchend", {
        bubbles: true, cancelable: true, touches: []
      }));
    });
    // O toque no botão não pode ter arrastado a sheet além do settle
    // em curso (herdar o gesto anterior jogaria o translateY para
    // centenas de px). Depois, o settle termina em repouso.
    expect(await translateY(sheet)).toBeLessThanOrEqual(beforeButtonTouch + 1);
    await expect.poll(() => translateY(sheet)).toBeLessThanOrEqual(1);
    await expect(modal).toBeVisible();
  });

  test("prefers-reduced-motion: sem animação espacial, sem swipe e fechamento imediato", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await gotoHome(page);

    const stars = page.locator(".hero-proof-stars span").first();
    if (await stars.count()) {
      expect((await computed(stars, ["animationName"])).animationName).toBe("none");
    }

    const modal = await openDetails(page);
    const sheet = modal.locator(".details-v1-sheet");
    expect((await computed(sheet, ["animationName"])).animationName).toBe("none");
    expect((await computed(modal, ["animationName"])).animationName).toBe("none");
    // Issue #237: shell e hero também abrem direto, sem subida/parallax.
    expect((await computed(modal.locator(".details-v1-shell"), ["animationName"])).animationName).toBe("none");
    expect((await computed(modal.locator("#detailsHeroImage"), ["animationName"])).animationName).toBe("none");

    const handle = await centerOf(modal.locator(".details-v1-handle"));
    const drag = await startTouchDrag(page, handle);
    await drag.moveTo(handle.x, handle.y + 120);
    expect(await translateY(sheet)).toBeLessThanOrEqual(1);
    await drag.end();
    await expect(modal).toBeVisible();

    await page.locator("#closeDetailsModalBtn").click();
    await expect(modal).toBeHidden({ timeout: 1_000 });
    expect(await sheet.evaluate(element => element.classList.contains("is-closing"))).toBe(false);
  });

  test("waitlist: layout computado, swipe fecha e reduced motion prevalece", async ({ page }) => {
    await gotoHome(page);
    const unavailable = page.locator('#procedureGrid [data-proc-card="fio-a-fio"]');
    await unavailable.scrollIntoViewIfNeeded();
    await unavailable.click();

    const modal = page.locator("#waitlistSheetModal");
    await expect(modal).toBeVisible();
    await waitForAnimationsFinished(modal);
    const modalBox = await modal.boundingBox();
    expect(Math.round(modalBox.height)).toBe(844);

    const cardStyle = await computed(modal.locator(".waitlist-sheet-card"), ["display", "flexDirection"]);
    expect(cardStyle).toEqual({ display: "flex", flexDirection: "column" });
    const bodyStyle = await computed(modal.locator(".waitlist-sheet-body"), [
      "display", "flexDirection", "flexGrow", "minHeight", "overflowY"
    ]);
    expect(bodyStyle.display).toBe("flex");
    expect(bodyStyle.flexDirection).toBe("column");
    expect(bodyStyle.flexGrow).toBe("1");
    expect(bodyStyle.minHeight).toBe("0px");
    expect(bodyStyle.overflowY).toBe("auto");

    const card = modal.locator(".waitlist-sheet-card");
    const cardHeight = (await card.boundingBox()).height;
    const handle = await centerOf(modal.locator(".pix-sheet-handle"));
    const drag = await startTouchDrag(page, handle);
    await drag.moveTo(handle.x, handle.y + cardHeight * 0.4, { stepDelayMs: 25 });
    await drag.end();
    await expect(modal).toBeHidden({ timeout: 2_000 });

    await page.emulateMedia({ reducedMotion: "reduce" });
    await unavailable.click();
    await expect(modal).toBeVisible();
    expect((await computed(card, ["animationName"])).animationName).toBe("none");
    await page.locator("#closeWaitlistSheetBtn").click();
    await expect(modal).toBeHidden();
  });
});

test.describe("desktop", () => {
  test.use({
    viewport: { width: 1280, height: 900 },
    hasTouch: false,
    isMobile: false
  });

  test("backdrop, Escape e botão fecham; sheet fica contido no viewport", async ({ page }) => {
    await gotoHome(page);
    const modal = await openDetails(page, "volume-brasileiro", { settle: true });
    const shellBox = await modal.locator(".details-v1-shell").boundingBox();
    expect(shellBox.width).toBeLessThanOrEqual(480);
    expect(shellBox.x).toBeGreaterThan(0);
    const sheetBox = await modal.locator(".details-v1-sheet").boundingBox();
    expect(sheetBox.x).toBeGreaterThanOrEqual(0);
    expect(sheetBox.x + sheetBox.width).toBeLessThanOrEqual(1280);
    expect(sheetBox.y + sheetBox.height).toBeLessThanOrEqual(901);

    // Fora do shell centralizado, o clique cai no backdrop e fecha.
    await page.mouse.click(12, 450);
    await expect(modal).toBeHidden();

    await openDetails(page);
    await page.keyboard.press("Escape");
    await expect(modal).toBeHidden();

    await openDetails(page);
    await page.locator("#closeDetailsModalBtn").click();
    await expect(modal).toBeHidden();
  });
});
