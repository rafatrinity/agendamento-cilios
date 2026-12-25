import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";

import {
  fetchProBusyIntervals,
  getCachedProBusyIntervals,
  invalidateProBusyIntervals,
  fetchCatalog,
  hasBusyOverlap,
  syncToGoogleCalendarAPI,
  createPixOrder,
  fetchPixOrderStatus,
  createCardOrder,
  fetchCardOrderStatus,
  createGooglePayOrder,
  fetchGooglePayOrderStatus,
} from "../js/api.js";
import { state } from "../js/state.js";
import { maskPhone } from "../js/ui.js";
import { CONFIG, BASE_SLOTS, getUpcomingDays, getSlotUnavailableReason, getEffectiveDurationMin, PROCEDURES, applyRemoteCatalog } from "../js/data.js";

const originalFetch = globalThis.fetch;
const pixSource = await readFile(new URL("../js/payments/pix.js", import.meta.url), "utf8");
const cardSource = await readFile(new URL("../js/payments/card.js", import.meta.url), "utf8");
const googlePaySource = await readFile(new URL("../js/payments/google-pay.js", import.meta.url), "utf8");
const statusUiSource = await readFile(new URL("../js/payments/status-ui.js", import.meta.url), "utf8");
const paymentSource = `${pixSource}\n${cardSource}\n${googlePaySource}`;

test("módulos de pagamento e ponto de entrada passam na validação sintática do Node", async () => {
  const files = [
    "../js/main.js",
    "../js/payments/common.js",
    "../js/payments/pix.js",
    "../js/payments/card.js",
    "../js/payments/google-pay.js",
  ];

  for (const file of files) {
    const fileUrl = new URL(file, import.meta.url);
    const result = spawnSync(process.execPath, ["--check", fileUrl.pathname], { encoding: "utf8" });
    assert.equal(result.status, 0, `${file} falhou em node --check:\n${result.stderr}`);
  }
});

test("fetchCatalog deduplica concorrência e reutiliza somente o sucesso", async () => {
  const originalUrl = CONFIG.FREEBUSY_API_URL;
  CONFIG.FREEBUSY_API_URL = "https://catalog.example.test";
  let requests = 0;
  let resolveResponse;
  globalThis.fetch = async (url) => {
    requests += 1;
    assert.equal(url, "https://catalog.example.test/catalog");
    return new Promise((resolve) => { resolveResponse = resolve; });
  };
  try {
    const first = fetchCatalog({ force: true });
    const second = fetchCatalog();
    assert.equal(requests, 0); // execução agendada em microtask, ainda deduplicada
    await Promise.resolve();
    assert.equal(requests, 1);
    resolveResponse({ ok: true, async json() { return { procedures: [{ id: "volume-brasileiro" }] }; } });
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual(a, [{ id: "volume-brasileiro" }]);
    assert.deepEqual(b, a);
    assert.deepEqual(await fetchCatalog(), a);
    assert.equal(requests, 1);
  } finally {
    CONFIG.FREEBUSY_API_URL = "";
    await fetchCatalog({ force: true });
    CONFIG.FREEBUSY_API_URL = originalUrl;
  }
});

test("fetchCatalog mantém falha no cooldown e permite retry após expirar e via force", async () => {
  const originalUrl = CONFIG.FREEBUSY_API_URL;
  const originalNow = Date.now;
  let now = 1_000;
  Date.now = () => now;
  CONFIG.FREEBUSY_API_URL = "https://catalog.example.test";
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    if (requests === 1) throw new Error("rede fora");
    return { ok: true, async json() { return { procedures: [{ id: "volume-brasileiro", price: 121 }] }; } };
  };
  try {
    assert.equal(await fetchCatalog({ force: true }), null);
    assert.equal(await fetchCatalog(), null);
    assert.equal(requests, 1, "falha não pode disparar retry imediato no boot");
    now += 30_001;
    const retryCallerA = fetchCatalog();
    const retryCallerB = fetchCatalog();
    const [recovered, recoveredBySecondCaller] = await Promise.all([retryCallerA, retryCallerB]);
    assert.equal(recovered[0].price, 121);
    assert.deepEqual(recoveredBySecondCaller, recovered);
    assert.equal(requests, 2, "callers após o cooldown devem compartilhar a nova tentativa");

    globalThis.fetch = async () => {
      requests += 1;
      return { ok: true, async json() { return { procedures: [{ id: "volume-brasileiro", price: 122 }] }; } };
    };
    const forced = await fetchCatalog({ force: true });
    assert.equal(forced[0].price, 122);
    assert.equal(requests, 3);
  } finally {
    Date.now = originalNow;
    CONFIG.FREEBUSY_API_URL = "";
    await fetchCatalog({ force: true });
    CONFIG.FREEBUSY_API_URL = originalUrl;
  }
});

test("fetchCatalog force aborta em voo e ignora resposta antiga que chega depois da nova", async () => {
  const originalUrl = CONFIG.FREEBUSY_API_URL;
  CONFIG.FREEBUSY_API_URL = "https://catalog.example.test";
  let requests = 0;
  let oldSignal;
  let resolveOldResponse;
  globalThis.fetch = async (_url, { signal } = {}) => {
    requests += 1;
    if (requests === 1) {
      oldSignal = signal;
      // Simula transporte/mock que entrega resposta apesar do abort.
      // A camada fetchCatalog ainda precisa descartar esse resultado obsoleto.
      return new Promise((resolve) => { resolveOldResponse = resolve; });
    }
    return { ok: true, async json() { return { procedures: [{ id: "nova-geracao" }] }; } };
  };
  try {
    const oldRequest = fetchCatalog({ force: true });
    await Promise.resolve();
    const newRequest = fetchCatalog({ force: true });
    assert.equal(oldSignal.aborted, true);
    const newResult = await newRequest;
    assert.deepEqual(newResult, [{ id: "nova-geracao" }]);

    resolveOldResponse({ ok: true, async json() { return { procedures: [{ id: "resposta-obsoleta" }] }; } });
    const oldResult = await oldRequest;
    assert.equal(oldResult, null);
    assert.deepEqual(await fetchCatalog(), newResult);
    assert.equal(requests, 2);
  } finally {
    CONFIG.FREEBUSY_API_URL = "";
    await fetchCatalog({ force: true });
    CONFIG.FREEBUSY_API_URL = originalUrl;
  }
});

test("fetchCatalog aplica cooldown para HTTP não-ok e payload inválido", async () => {
  const originalUrl = CONFIG.FREEBUSY_API_URL;
  CONFIG.FREEBUSY_API_URL = "https://catalog.example.test";
  const scenarios = [
    { label: "HTTP 503", response: { ok: false, status: 503, async json() { return {}; } } },
    { label: "payload inválido", response: { ok: true, status: 200, async json() { return { procedures: "inválido" }; } } },
    { label: "JSON inválido", response: { ok: true, status: 200, async json() { throw new Error("JSON inválido"); } } },
  ];
  try {
    for (const scenario of scenarios) {
      let requests = 0;
      globalThis.fetch = async () => {
        requests += 1;
        return scenario.response;
      };
      assert.equal(await fetchCatalog({ force: true }), null, scenario.label);
      assert.equal(await fetchCatalog(), null, `${scenario.label}: cooldown deve reutilizar falha`);
      assert.equal(requests, 1, `${scenario.label}: não deve haver retry imediato`);
    }
  } finally {
    CONFIG.FREEBUSY_API_URL = "";
    await fetchCatalog({ force: true });
    CONFIG.FREEBUSY_API_URL = originalUrl;
  }
});

test("fetchCatalog trata timeout de 4000 ms como falha recuperável", async () => {
  const originalUrl = CONFIG.FREEBUSY_API_URL;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  let timeoutMs = null;
  let requests = 0;
  CONFIG.FREEBUSY_API_URL = "https://catalog.example.test";
  globalThis.setTimeout = (callback, ms) => {
    timeoutMs = ms;
    queueMicrotask(callback);
    return 99;
  };
  globalThis.clearTimeout = () => {};
  globalThis.fetch = async (_url, { signal } = {}) => {
    requests += 1;
    return new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("timeout")), { once: true });
    });
  };
  try {
    assert.equal(await fetchCatalog({ force: true }), null);
    assert.equal(timeoutMs, 4000);
    assert.equal(requests, 1);
    assert.equal(await fetchCatalog(), null, "timeout deve permanecer memoizado durante o cooldown");
    assert.equal(requests, 1);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
    CONFIG.FREEBUSY_API_URL = "";
    await fetchCatalog({ force: true });
    CONFIG.FREEBUSY_API_URL = originalUrl;
  }
});

test("applyRemoteCatalog é idempotente para a mesma referência e mantém ambos os fluxos atualizáveis", () => {
  const proc = PROCEDURES.find((item) => item.id === "volume-brasileiro");
  const original = { price: proc.price, originalPrice: proc.originalPrice, available: proc.available, blockedUntil: proc.blockedUntil };
  const sameRef = [{ id: "volume-brasileiro", price: 123, available: true }];
  const nowMs = 1_900_000_000_000;
  let homeUpdates = 0;
  let mainUpdates = 0;
  assert.equal(applyRemoteCatalog(sameRef, nowMs), true);
  if (applyRemoteCatalog(sameRef, nowMs)) homeUpdates += 1;
  // Segunda chamada deve retornar true para não impedir a atualização da UI.
  if (applyRemoteCatalog(sameRef, nowMs)) mainUpdates += 1;
  assert.equal(homeUpdates, 1);
  assert.equal(mainUpdates, 1);
  Object.assign(proc, original);
});

test("boot integrado: home-v1 e main compartilham um único GET /catalog", async () => {
  const [homeSource, mainSource] = await Promise.all([
    readFile(new URL("../js/home-v1.js", import.meta.url), "utf8"),
    readFile(new URL("../js/main.js", import.meta.url), "utf8"),
  ]);
  assert.match(homeSource, /fetchCatalog\(/);
  assert.match(mainSource, /fetchCatalog\(/);

  const originalUrl = CONFIG.FREEBUSY_API_URL;
  const proc = PROCEDURES.find((item) => item.id === "volume-brasileiro");
  const originalProc = { price: proc.price, originalPrice: proc.originalPrice, available: proc.available, blockedUntil: proc.blockedUntil };
  CONFIG.FREEBUSY_API_URL = "https://catalog.example.test";
  let requests = 0;
  let resolveResponse;
  globalThis.fetch = async (url) => {
    assert.equal(url, "https://catalog.example.test/catalog");
    requests += 1;
    return new Promise((resolve) => { resolveResponse = resolve; });
  };
  try {
    // Simula os dois consumidores executando seu fetch no mesmo ciclo de boot.
    const homeConsumer = fetchCatalog().then((remote) => {
      if (applyRemoteCatalog(remote)) return "home-updated";
      return "home-static";
    });
    const mainConsumer = fetchCatalog().then((remote) => {
      if (applyRemoteCatalog(remote)) return "main-updated";
      return "main-static";
    });
    await Promise.resolve();
    assert.equal(requests, 1);
    resolveResponse({ ok: true, async json() { return { procedures: [{ id: "volume-brasileiro", price: 124 }] }; } });
    assert.deepEqual(await Promise.all([homeConsumer, mainConsumer]), ["home-updated", "main-updated"]);
    assert.equal(requests, 1);
  } finally {
    Object.assign(proc, originalProc);
    CONFIG.FREEBUSY_API_URL = "";
    await fetchCatalog({ force: true });
    CONFIG.FREEBUSY_API_URL = originalUrl;
  }
});

function resetState() {
  state.proBusyCache = {};
}

test.afterEach(() => {
  globalThis.fetch = originalFetch;
  resetState();
});

test("frontend rejeita payload de disponibilidade malformado em vez de tratar como agenda livre", async () => {
  const responses = [
    { busy: [{ start: "inválido", end: "também-inválido" }] },
    { unexpected: true },
    null,
  ];

  for (const payload of responses) {
    resetState();
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      async json() {
        return payload;
      },
    });

    await assert.rejects(
      () => fetchProBusyIntervals("2026-12-11"),
      /Resposta inválida ao consultar disponibilidade/
    );
    assert.equal(state.proBusyCache["2026-12-11"], undefined);
  }
});

test("frontend usa somente intervalos reais para bloquear horários", async () => {
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return {
        busy: [
          {
            start: "2026-12-11T11:00:00Z",
            end: "2026-12-11T12:00:00Z",
          },
        ],
      };
    },
  });

  const intervals = await fetchProBusyIntervals("2026-12-11");

  // 08:00 em America/Sao_Paulo equivale a 11:00 UTC.
  assert.equal(hasBusyOverlap("2026-12-11", "08:00", 90, intervals), true);
  assert.equal(hasBusyOverlap("2026-12-11", "10:00", 90, intervals), false);
});

test("frontend propaga HTTP 409 e invalida o cache de disponibilidade da data", async () => {
  state.proBusyCache["2026-12-11"] = [];
  globalThis.fetch = async () => ({
    ok: false,
    status: 409,
    async json() {
      return { error: "Horário indisponível" };
    },
  });

  const result = await syncToGoogleCalendarAPI({
    proc: { name: "Fio a Fio Clássico", durationMin: 90, price: 150 },
    dateIso: "2026-12-11",
    time: "09:00",
    clientName: "Maria Silva",
    clientPhone: "21999998888",
  });

  assert.equal(result.ok, false);
  assert.equal(result.status, 409);
  assert.equal(state.proBusyCache["2026-12-11"], undefined);
});

test("frontend não contém disponibilidade ou conflitos fictícios", async () => {
  const [dataSource, mainSource] = await Promise.all([
    readFile(new URL("../js/data.js", import.meta.url), "utf8"),
    readFile(new URL("../js/main.js", import.meta.url), "utf8"),
  ]);

  assert.doesNotMatch(dataSource, /PRO_BUSY_BY_OFFSET|CLIENT_CONFLICT_OFFSET/);
  assert.doesNotMatch(mainSource, /PRO_BUSY_BY_OFFSET|CLIENT_CONFLICT_OFFSET/);
});

test("máscara de telefone normaliza código do país sem apagar DDD 55", async () => {
  assert.equal(maskPhone("+"), "+");
  assert.equal(maskPhone("+5"), "+5");
  assert.equal(maskPhone("+55"), "+55");
  assert.equal(maskPhone("+552"), "2");
  assert.equal(maskPhone("+55 21 99999-8888"), "(21) 99999-8888");
  assert.equal(maskPhone("5521999998888"), "(21) 99999-8888");
  assert.equal(maskPhone("(55) 99999-8888"), "(55) 99999-8888");

  const indexSource = await readFile(new URL("../index.html", import.meta.url), "utf8");
  assert.match(indexSource, /id="clientPhone"[^>]*maxlength="19"/);
});

test("sem seletor de canal; WhatsApp é o contato principal e e-mail segue opcional para pagamento", async () => {
  const [indexSource, mainSource, apiSource] = await Promise.all([
    readFile(new URL("../index.html", import.meta.url), "utf8"),
    readFile(new URL("../js/main.js", import.meta.url), "utf8"),
    readFile(new URL("../js/api.js", import.meta.url), "utf8"),
  ]);

  assert.doesNotMatch(indexSource, /notificationPreference|notificationSwitch/);
  assert.match(indexSource, /id="clientEmail"[^>]*type="email"/);
  assert.match(indexSource, /E-mail \(opcional\)/i);
  assert.doesNotMatch(mainSource, /notificationPreference|updateNotificationFields/);
  assert.doesNotMatch(apiSource, /notificationPreference|clientEmail/);
  assert.match(indexSource, /<label for="clientPhone">Telefone \/ WhatsApp \*<\/label>/);
  assert.match(mainSource, /profissional confirmará pelo WhatsApp/);
});

test("calendário cobre 30 dias em America/Sao_Paulo mantendo domingos visíveis e fechados", () => {
  // 02:30 UTC ainda é 23:30 do dia anterior em São Paulo.
  const days = getUpcomingDays(30, new Date("2026-12-11T02:30:00Z"));

  assert.equal(days[0].iso, "2026-12-10");
  assert.equal(days.at(-1).iso, "2027-01-09");
  assert.equal(days.length, 31);
  assert.ok(days.some((day) => day.isSunday && day.dayOfWeek === 0));
  assert.ok(days.every((day) => day.isSunday === (day.dayOfWeek === 0)));
});

test("frontend bloqueia passado, antecedência e fechamento sem pausa fixa", () => {
  const now = Date.parse("2026-12-10T07:30:00-03:00");

  assert.deepEqual(BASE_SLOTS, ["08:00", "10:00", "12:00", "14:00", "16:00", "18:00"]);
  assert.equal(getSlotUnavailableReason("2026-12-10", "08:00", 60, now), "lead");
  assert.equal(getSlotUnavailableReason("2026-12-10", "10:00", 60, now), null);
  assert.equal(getSlotUnavailableReason("2026-12-11", "10:00", 90, now), null);
  assert.equal(getSlotUnavailableReason("2026-12-11", "10:00", 120, now), null);
  assert.equal(getSlotUnavailableReason("2026-12-11", "10:00", 150, now), null);
  assert.equal(getSlotUnavailableReason("2026-12-11", "18:00", 180, now), null);
  assert.equal(getSlotUnavailableReason("2026-12-11", "18:00", 210, now), "closing");
  assert.equal(getSlotUnavailableReason("2026-12-13", "10:00", 60, now), "closed");
});

test("interface oferece navegação de 30 dias e busca do próximo horário", async () => {
  const [indexSource, mainSource] = await Promise.all([
    readFile(new URL("../index.html", import.meta.url), "utf8"),
    readFile(new URL("../js/main.js", import.meta.url), "utf8"),
  ]);

  assert.match(indexSource, /id="calendarPrevBtn"/);
  assert.match(indexSource, /id="calendarNextBtn"/);
  assert.match(indexSource, /id="nextAvailableBtn"/);
  assert.match(indexSource, /Ver próximo dia com vaga/);
  assert.match(indexSource, /id="scheduleContinueBtn"/);
  assert.match(mainSource, /async function handleFindNextAvailableSlot/);
  assert.match(mainSource, /isCurrent: \(\) => searchId === nextAvailableSearchId && state\.selectedProc === proc/);
  assert.match(mainSource, /Não há horários disponíveis nos próximos 30 dias/);
});

test("modais gerenciam foco, fechamento e consultoria flutuante", async () => {
  const [mainSource, indexSource, styleSource] = await Promise.all([
    readFile(new URL("../js/main.js", import.meta.url), "utf8"),
    readFile(new URL("../index.html", import.meta.url), "utf8"),
    readFile(new URL("../styles.css", import.meta.url), "utf8"),
  ]);
  assert.match(mainSource, /function showModal\(modalId\)/);
  assert.match(mainSource, /function closeActiveModal/);
  assert.match(mainSource, /MODAL_FOCUSABLE_SELECTOR/);
  assert.match(mainSource, /event\.key === "Escape"/);
  assert.match(mainSource, /event\.key !== "Tab"/);
  assert.match(mainSource, /modalReturnFocus/);
  assert.match(styleSource, /consult-floating-widget\.is-modal-open/);
  assert.match(indexSource, /id="bookingSelectionNotice"/);
});

test("intake mantém apenas sensibilidade, remoção e observações", async () => {
  const [indexSource, mainSource, apiSource] = await Promise.all([
    readFile(new URL("../index.html", import.meta.url), "utf8"),
    readFile(new URL("../js/main.js", import.meta.url), "utf8"),
    readFile(new URL("../js/api.js", import.meta.url), "utf8"),
  ]);

  assert.doesNotMatch(indexSource, /intakeVisit|É a sua primeira vez ou você precisa de manutenção/i);
  assert.match(indexSource, /sensibilidade ou alergia conhecida/i);
  assert.match(indexSource, /name="intakeSensitivity" value="no"/);
  assert.match(indexSource, /name="intakeSensitivity" value="yes"/);
  assert.doesNotMatch(indexSource, /name="intakeSensitivity" value="unsure"/);
  assert.match(indexSource, /id="intakeNotes"[^>]*maxlength="300"/);
  assert.match(indexSource, /Preciso remover cílios anteriores/);
  assert.match(mainSource, /intakeRemoval/);
  assert.match(mainSource, /Consulte novamente a disponibilidade/);
  assert.doesNotMatch(apiSource, /intakeVisit/);
  assert.match(apiSource, /intakeSensitivity/);
  assert.match(apiSource, /intakeRemoval/);
  assert.match(apiSource, /intakeNotes/);
});

test("modal de manutenção não depende mais de contexto redundante e remoção preserva cache", async () => {
  const mainSource = await readFile(new URL("../js/main.js", import.meta.url), "utf8");
  const openBooking = mainSource.match(
    /function openBookingModal\(procId\) \{([\s\S]*?)\n\}\n\nfunction closeBookingModal/
  )?.[1] || "";
  const removalListener = mainSource.slice(mainSource.indexOf('radio.addEventListener("change"'));

  assert.doesNotMatch(openBooking, /intakeVisit|Primeira vez|Manutenção/);
  assert.match(removalListener, /state\.selectedTime = null/);
  assert.match(removalListener, /setBookingReviewStage\(false\)/);
  assert.doesNotMatch(removalListener, /delete state\.proBusyCache/);
});

test("trocar procedimento limpa seleção temporal e preserva contato", async () => {
  const mainSource = await readFile(new URL("../js/main.js", import.meta.url), "utf8");
  const block = mainSource.match(/function openBookingModal\(procId\) \{([\s\S]*?)\n\}\n\nfunction closeBookingModal/)?.[1] || "";
  assert.match(block, /state\.selectedDateIdx = firstBookableDayIndex\(\)/);
  assert.match(block, /state\.selectedTime = null/);
  assert.match(block, /bookingSelectionNotice/);
  assert.match(block, /hadPreviousTemporalChoice/);
  assert.doesNotMatch(block, /clientName.*\.value\s*=\s*["\x27]/);
  assert.doesNotMatch(block, /clientPhone.*\.value\s*=\s*["\x27]/);
  assert.doesNotMatch(block, /clientEmail.*\.value\s*=\s*["\x27]/);
});

test("detalhes mostram preço e duração e horário selecionado é anunciado", async () => {
  const [mainSource, indexSource] = await Promise.all([
    readFile(new URL("../js/main.js", import.meta.url), "utf8"),
    readFile(new URL("../index.html", import.meta.url), "utf8"),
  ]);
  assert.match(indexSource, /id="detailsPrice"/);
  assert.match(indexSource, /id="detailsDuration"/);
  assert.match(mainSource, /button\.setAttribute\("aria-label"/);
  assert.doesNotMatch(mainSource, /timeline-slot-badge" aria-hidden="true"/);
});

test("layout responsivo usa os componentes atuais da home e do catálogo", async () => {
  const [indexSource, styleSource, homeCss, catalogCss] = await Promise.all([
    readFile(new URL("../index.html", import.meta.url), "utf8"),
    readFile(new URL("../styles.css", import.meta.url), "utf8"),
    readFile(new URL("../css/home-v1.css", import.meta.url), "utf8"),
    readFile(new URL("../css/catalog-v1.css", import.meta.url), "utf8"),
  ]);

  assert.match(indexSource, /class="hero hero-v1"/);
  assert.match(indexSource, /class="hero-v1-visual"/);
  assert.match(indexSource, /class="catalog-v1-grid"/);
  assert.match(styleSource, /--anchor-offset:\s*132px/);
  assert.match(styleSource, /scroll-padding-top:\s*var\(--anchor-offset\)/);
  assert.match(homeCss, /\.hero-v1-inner\s*\{[^}]*grid-template-columns:\s*1fr/s);
  assert.match(homeCss, /@media \(min-width:\s*900px\)[\s\S]*?\.hero-v1-inner\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1\.05fr\)\s+minmax\(0,\s*0\.95fr\)/s);
  assert.match(catalogCss, /\.catalog-v1-grid\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/s);
  assert.match(catalogCss, /@media \(max-width:\s*780px\)[\s\S]*?\.catalog-v1-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s);
  assert.match(homeCss, /\.home-mobile-bar-cta\s*\{[^}]*min-height:\s*56px/s);
  assert.match(styleSource, /:focus-visible\s*\{[^}]*outline:\s*3px/s);
  assert.doesNotMatch(styleSource, /scroll-margin-top:\s*var\(--anchor-offset\)/);
});

test("revisão oculta etapa de dados e mantém total e CTA em uma linha", async () => {
  const [indexSource, mainSource, styleSource] = await Promise.all([
    readFile(new URL("../index.html", import.meta.url), "utf8"),
    readFile(new URL("../js/main.js", import.meta.url), "utf8"),
    readFile(new URL("../styles.css", import.meta.url), "utf8"),
  ]);
  assert.match(indexSource, /id="bookingContactStepTitle"/);
  assert.match(indexSource, /id="bookingModalActions"/);
  assert.match(indexSource, /id="confirmBookingBtn"[^>]*form="bookingForm"/);
  assert.match(mainSource, /bookingContactStepTitle.*classList\.toggle\("hidden", !showContact\)/);
  assert.match(mainSource, /bookingModalActions.*classList\.toggle\("is-review", isReview\)/);
  assert.match(styleSource, /\.modal-actions\.is-review\s*\{[^}]*display:\s*flex/s);
  assert.doesNotMatch(styleSource, /\.modal-actions\.is-review\s*\{[^}]*grid-template-columns/s);
});

test("modais mobile cobrem o viewport sem esconder ações atrás da barra do navegador", async () => {
  const styleSource = await readFile(new URL("../styles.css", import.meta.url), "utf8");
  // Issue #231: backdrop fixo em height: 100%, sem compensação lvh-dvh
  // (com a raiz travada, o dvh fica no valor com barra e a compensação
  // deixava uma faixa da altura da barra abaixo do sheet).
  assert.match(styleSource, /@media \(max-width: 780px\)[\s\S]*\.modal-backdrop\s*\{[^}]*height:\s*100%/);
  assert.doesNotMatch(styleSource, /100lvh - 100dvh/);
  assert.match(styleSource, /#bookingModal \.modal-card\s*\{[^}]*height:\s*auto/s);
  assert.match(styleSource, /#procedureDetailsModal \.details-modal-card\s*\{[^}]*max-height:\s*min\(91dvh, 920px\)/s);
});

test("catálogo: Brasileiro, Russo e Remoção disponíveis, com preços promocionais e ordem explícita", () => {
  const byId = Object.fromEntries(PROCEDURES.map((proc) => [proc.id, proc]));
  assert.deepEqual(
    ["volume-brasileiro", "manutencao-brasileiro", "volume-russo", "manutencao-russo"].map(
      (id) => [byId[id].available, byId[id].originalPrice, byId[id].price]
    ),
    [[true, 180, 130], [true, 120, 100], [true, 230, 180], [true, 150, 130]]
  );
  assert.equal(byId.remocao.available, true);
  assert.equal(byId.remocao.price, 30);
  assert.equal(byId.remocao.durationMin, 30);
  assert.equal(byId.remocao.durationLabel, "0h30");
  for (const id of ["fio-a-fio", "volume-egipcio", "manutencao-fio-a-fio", "manutencao-egipcio"]) {
    assert.equal(byId[id].available, false, id);
  }
  const base = PROCEDURES.filter((proc) => proc.category !== "manutencao");
  assert.deepEqual(base.map((proc) => proc.id),
    ["volume-brasileiro", "volume-russo", "remocao", "fio-a-fio", "volume-egipcio"]);
});

test("Pix Mercado Pago: flag ligada e desconto/janela configurados", () => {
  assert.equal(CONFIG.MERCADOPAGO_PIX_ENABLED, true);
  assert.equal(CONFIG.PIX_DISCOUNT_PERCENT, 5);
  assert.equal(CONFIG.PIX_PAYMENT_WINDOW_MINUTES, 30);
});

test("Pix Mercado Pago: api cria e consulta pedido na nossa página, sem redirect", async () => {
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 201,
      async json() {
        return {
          ok: true,
          order: {
            orderId: "ORDTST11111111222243338444555555555555",
            status: "WAITING",
            amountCents: 12350,
            qrCodeText: "pix-copia-e-cola",
          },
        };
      },
    };
  };
  const order = await createPixOrder({
    bookingEventId: "evento-90",
    procId: "volume-brasileiro",
    clientName: "Maria Silva",
    clientEmail: "maria.teste@example.com",
    clientTaxId: "52998224725",
  });
  assert.equal(order.qrCodeText, "pix-copia-e-cola");
  assert.match(calls[0].url, /\/mercadopago\/pix\/orders$/);
  assert.equal(JSON.parse(calls[0].options.body).bookingEventId, "evento-90");

  const status = await fetchPixOrderStatus(order.orderId);
  assert.equal(status.orderId, order.orderId);
  assert.match(calls[1].url, /\/mercadopago\/pix\/orders\/ORDTST/);

  globalThis.fetch = async () => ({
    ok: false,
    status: 410,
    async json() {
      return { ok: false, error: "Janela expirada. Sua reserva segue válida." };
    },
  });
  await assert.rejects(
    () => createPixOrder({ bookingEventId: "evento-90" }),
    /reserva segue válida/
  );
});

test("Pix Mercado Pago: dados primeiro, cartão de desconto e bottom sheet, sem cancelamento automático", async () => {
  const [mainSource, styleSource, indexSource] = await Promise.all([
    readFile(new URL("../js/main.js", import.meta.url), "utf8"),
    readFile(new URL("../styles.css", import.meta.url), "utf8"),
    readFile(new URL("../index.html", import.meta.url), "utf8"),
  ]);
  // Métodos escolhidos nos radios; um único CTA confirma o método selecionado.
  assert.doesNotMatch(indexSource, /id="pixOfferCard"/);
  assert.doesNotMatch(indexSource, /id="payAdvanceBtn"/);
  assert.match(indexSource, /name="bookingPaymentMethod" value="pix"/);
  assert.match(mainSource, /Confirmar com Pix ·/);
  assert.match(mainSource, /Confirmar com cartão ·/);
  assert.match(mainSource, /Confirmar com Google Pay ·/);
  assert.match(indexSource, /nada é cancelado automaticamente/);
  // O CTA único confirma uma única vez para o método escolhido.
  assert.match(mainSource, /bookingSubmissionInFlight/);
  assert.match(mainSource, /confirmedBookingAttemptKey === attemptKey/);
  assert.ok(mainSource.includes('const resolvedMethod = bookingReviewStage ? selectedPaymentMethod : "salon";'));
  assert.ok(mainSource.includes("handleBookingSubmit(event, resolvedMethod);"));
  assert.match(mainSource, /paymentIntent: intent === "pix"/);
  // Sheet sobe como detalhes, fecha sem cancelar, reabre o mesmo Pix.
  assert.match(indexSource, /id="pixSheetModal"[^>]*role="dialog" aria-modal="true"/);
  assert.match(mainSource, /openPixSheet\(booking, apiResult, null/);
  assert.match(pixSource, /Fechar o sheet não cancela agendamento nem Pix/);
  assert.match(pixSource, /Reabrir Pix com desconto/);
  assert.match(styleSource, /#pixSheetModal \.pix-sheet-card \{[^}]*animation: detailsSheetRise/s);
  assert.match(styleSource, /prefers-reduced-motion/);
  // Não pago mantém reserva e valor cheio; nenhum cancelamento automático.
  assert.match(pixSource, /expirou sem confirmação/);
  assert.match(paymentSource, /continua reservado pelo valor cheio/);
  assert.doesNotMatch(mainSource, /horário foi liberado|liberar o horário|cancelar o agendamento automaticamente/i);
  assert.match(pixSource, /pix-copy-text/);
  assert.match(pixSource, /setInterval\(pollStatus, 5000\)/);
  assert.doesNotMatch(paymentSource, /mercadopago\.com\.br\/.*ticket/);
  assert.match(styleSource, /\.pix-copy\s*\{[^}]*min-height:\s*48px/s);
  // Escape no sheet usa o mesmo caminho do botão/backdrop (foco no
  // botão de reabrir), não o fechamento genérico de modal.
  assert.match(mainSource, /activeModalId === "pixSheetModal"\) closePixSheet\(\);/);
  // O CTA principal não divide espaço com botões de pagamento concorrentes.
  assert.match(mainSource, /confirmBtn\?\.classList\.add\("btn-primary"\)/);
  // Reabrir após falha reaproveita somente o e-mail do Pix em memória,
  // sem auto-gerar e sem persistir PII.
  assert.match(pixSource, /options\.clientEmail = emailInput\.value\.trim\(\)/);
  assert.match(pixSource, /\.\.\.\(pixSheetState\?\.options \|\| \{\}\), autoGenerate: false/);
  const pixSetup = pixSource.slice(
    pixSource.indexOf("function setupPixPaymentSection"),
    pixSource.indexOf("function openPixSheet")
  );
  assert.doesNotMatch(pixSetup, /clientTaxId|taxIdInput|CPF|pix-tax-id/);
  assert.doesNotMatch(paymentSource, /sessionStorage\.setItem\([^)]*(clientEmail|clientTaxId)/);
  assert.doesNotMatch(paymentSource, /localStorage\.setItem\([^)]*(clientEmail|clientTaxId|pixCredentials)/);
});

test("Pix Mercado Pago: exige e valida e-mail, sem exigir CPF", async () => {
  const mainSource = await readFile(new URL("../js/main.js", import.meta.url), "utf8");
  assert.match(pixSource, /function isValidPixEmail/);
  assert.match(pixSource, /Informe um e-mail válido para gerar o Pix/);
  const pixSetup = pixSource.slice(
    pixSource.indexOf("function setupPixPaymentSection"),
    pixSource.indexOf("function openPixSheet")
  );
  assert.doesNotMatch(pixSetup, /isValidPixCpf|maskPixCpf|taxIdInput|clientTaxId|pix-tax-id|CPF/);
  const pixMarkup = pixSetup.slice(pixSetup.indexOf("section.innerHTML"), pixSetup.indexOf("section.querySelector"));
  assert.match(pixMarkup, /pix-email/);
  assert.doesNotMatch(pixMarkup, /CPF|tax-id/);
  const generateBlock = pixSetup.slice(
    pixSetup.indexOf("const generatePixOrder"),
    pixSetup.indexOf("generateBtn.addEventListener")
  );
  assert.doesNotMatch(generateBlock, /clientTaxId|CPF/);
});

test("Pix Mercado Pago: fallback da imagem do QR e restauração após reload sem dados sensíveis", async () => {
  const mainSource = await readFile(new URL("../js/main.js", import.meta.url), "utf8");
  const sessionStoreSource = await readFile(new URL("../js/payments/session-store.js", import.meta.url), "utf8");
  assert.match(pixSource, /image\.onerror = \(\) => image\.classList\.add\("hidden"\)/);
  assert.match(sessionStoreSource, /storage\.setItem\(key, JSON\.stringify\(data\)\)/);
  assert.match(mainSource, /restorePixPaymentSection\(\);/);
  // Sessão não some ao expirar: graça de 24h após o expiresAt.
  assert.match(pixSource, /PIX_SESSION_GRACE_MS = 24 \* 60 \* 60_000/);
  assert.match(pixSource, /expiresAtMs \+ PIX_SESSION_GRACE_MS <= Date\.now\(\)/);
  assert.match(pixSource, /clearPixSession\(\);/);
  const saveBlock = pixSource.slice(
    pixSource.indexOf("function savePixSession"),
    pixSource.indexOf("function clearPixSession")
  );
  assert.doesNotMatch(saveBlock, /clientTaxId|clientEmail|clientName|clientPhone|cpf/i);
});

test("pagamento confirmado mostra sucesso animado no sheet Pix", async () => {
  const mainSource = await readFile(new URL("../js/main.js", import.meta.url), "utf8");
  const statusUiSource = await readFile(new URL("../js/payments/status-ui.js", import.meta.url), "utf8");
  const styleSource = await readFile(new URL("../styles.css", import.meta.url), "utf8");
  // Polling detecta PAID e o finish pago exibe o painel de sucesso,
  // escondendo QR/campos: estado final inequívoco, não só texto pequeno.
  assert.match(statusUiSource, /function showPaymentSuccess/);
  assert.match(statusUiSource, /title = "Pagamento confirmado"/);
  assert.match(pixSource, /qrBox\?\.classList\.add\("hidden"\)/);
  assert.match(pixSource, /amountFormatted: order\?\.amountFormatted/);
  // Círculo/check verdes subindo, sem animação para quem reduz movimento.
  assert.match(styleSource, /\.payment-success \{[^}]*animation: paymentSuccessRise/s);
  assert.match(styleSource, /@keyframes paymentSuccessRise/);
  assert.match(styleSource, /prefers-reduced-motion: reduce\) \{\s*\.payment-success,/s);
});

test("Pix expirado dentro da graça restaura consultando status antes do QR; PAID mostra sucesso sem QR", async () => {
  const mainSource = await readFile(new URL("../js/main.js", import.meta.url), "utf8");

  // loadPixSession mantém sessão vencida dentro da graça (inclusive
  // marcada EXPIRED): quem decide o estado é o backend, não o relógio.
  const loadBlock = pixSource.slice(
    pixSource.indexOf("function loadPixSession"),
    pixSource.indexOf("function restorePixPaymentSection")
  );
  assert.match(loadBlock, /expiresAtMs \+ PIX_SESSION_GRACE_MS <= Date\.now\(\)/);
  assert.doesNotMatch(loadBlock, /"PAID", "EXPIRED"/);
  assert.doesNotMatch(loadBlock, /expiresAtMs <= Date\.now\(\)/);

  // Expirar no sheet não apaga a sessão: finish guarda EXPIRED para
  // reabrir/reload reconsultar; pago continua limpando.
  assert.match(pixSource, /keepSession && order\?\.orderId/);
  assert.match(pixSource, /savePixSession\(\{ \.\.\.order, status: "EXPIRED" \}, booking\)/);
  assert.match(pixSource, /keepSession: true/);

  // Restauração já vencida: consulta em segundo plano, sem abrir QR;
  // PAID vira painel de sucesso + nota paga, senão nota não pago com
  // botão de verificar.
  const restoreBlock = pixSource.slice(
    pixSource.indexOf("function restorePixPaymentSection"),
    pixSource.indexOf("function setupPixPaymentSection")
  );
  assert.match(restoreBlock, /fetchPixOrderStatus\(saved\.orderId\)/);
  assert.match(restoreBlock, /updated\.status === "PAID"/);
  assert.match(restoreBlock, /showPaymentSuccess\(card, \{/);
  assert.match(restoreBlock, /title: "Pagamento confirmado"/);
  assert.match(restoreBlock, /Pix não pago/);
  assert.match(restoreBlock, /Verificar se o Pix foi pago/);
  assert.doesNotMatch(restoreBlock, /showOrderQr/);

  // Sheet restaurado/reaberto consulta antes de mostrar o QR: o ramo
  // restoredOrder não chama showOrderQr, só pollStatus.
  const restoredBranch = pixSource.slice(
    pixSource.indexOf('setStatus("Consultando o status do pagamento Pix…")'),
    pixSource.indexOf("} else if (options.autoGenerate)")
  );
  assert.match(restoredBranch, /void pollStatus\(\);/);
  assert.doesNotMatch(restoredBranch, /showOrderQr/);

  // pollStatus: PAID sucesso sem QR, EXPIRED não pago sem QR e com
  // sessão guardada; QR só no WAITING dentro do prazo.
  const pollBlock = pixSource.slice(
    pixSource.indexOf("const pollStatus = () => {"),
    pixSource.indexOf('const emailInput = section.querySelector(".pix-email")')
  );
  assert.match(pollBlock, /updated\.status === "PAID"[\s\S]*finish\([^)]*, true\)/);
  assert.match(pollBlock, /updated\.status === "EXPIRED" \|\| locallyExpired[\s\S]*keepSession: true/);
  assert.match(pollBlock, /showOrderQr\(order\)/);

  // Nota de não pago mantém botão de verificar (não some ao expirar).
  assert.match(pixSource, /button\.textContent = "Verificar se o Pix foi pago"/);

  // Restauração reflete o status atualizado na UI: PAID salvo mostra
  // sucesso de imediato sem QR/fetch; consulta vencida atualiza todos
  // os textos e guarda a sessão como EXPIRED; WAITING no polling
  // atualiza a sessão salva com status/expiração frescos.
  assert.match(restoreBlock, /saved\.status === "PAID"[\s\S]*showPaymentSuccess\(card/);
  assert.match(restoreBlock, /statusText\.textContent =[\s\S]*já foi confirmado/);
  assert.match(restoreBlock, /savePixSession\(\{[\s\S]*status: "EXPIRED"/);
  assert.match(restoreBlock, /\["DECLINED", "CANCELED"\]\.includes\(updated\.status\)/);
  assert.match(pollBlock, /savePixSession\(order, booking\);[\s\S]*showOrderQr\(order\)/);

});

// --- Catálogo dinâmico (issue #67) ---

test("frontend aplica catálogo remoto sobre o estático e ignora inválidos", () => {
  const brasileiro = PROCEDURES.find((p) => p.id === "volume-brasileiro");
  const original = { price: brasileiro.price, originalPrice: brasileiro.originalPrice, available: brasileiro.available };
  try {
    const changed = applyRemoteCatalog([
      { id: "volume-brasileiro", price: 120, originalPrice: 180, available: true },
      { id: "volume-russo", price: 180, originalPrice: 230, available: true, blockedUntil: "2999-01-01T00:00:00.000Z" },
      { id: "desconhecido", price: 1 },
      { id: "fio-a-fio", price: -10, available: "sim" },
    ]);
    assert.equal(changed, true);
    assert.equal(brasileiro.price, 120);
    assert.equal(brasileiro.originalPrice, 180);
    assert.equal(PROCEDURES.find((p) => p.id === "volume-russo").available, false); // bloqueio vigente
    assert.equal(PROCEDURES.find((p) => p.id === "fio-a-fio").price, 150); // inválido mantém estático
    assert.equal(applyRemoteCatalog(null), false);
  } finally {
    brasileiro.price = original.price;
    brasileiro.originalPrice = original.originalPrice;
    brasileiro.available = original.available;
    const russo = PROCEDURES.find((p) => p.id === "volume-russo");
    russo.available = true;
    russo.blockedUntil = null;
  }
});

test("frontend fetchCatalog preserva fallback após falha e permite retry explícito", async () => {
  const originalUrl = CONFIG.FREEBUSY_API_URL;
  CONFIG.FREEBUSY_API_URL = "https://catalog.example.test";
  globalThis.fetch = async () => { throw new Error("rede fora"); };
  try {
    assert.equal(await fetchCatalog({ force: true }), null);

    // A falha é memoizada durante o carregamento; não dispara outra chamada
    // implicitamente, mas uma tentativa explícita pode recuperar o catálogo.
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      async json() { return { procedures: [{ id: "volume-brasileiro", price: 120 }] }; }
    });
    assert.equal(await fetchCatalog(), null);
    const remote = await fetchCatalog({ force: true });
    assert.equal(remote[0].price, 120);
  } finally {
    CONFIG.FREEBUSY_API_URL = "";
    await fetchCatalog({ force: true });
    CONFIG.FREEBUSY_API_URL = originalUrl;
  }
});

// --- Pix Mercado Pago (issue #90) ---
test("Mercado Pago: flag ligada no site", () => {
  assert.equal(CONFIG.MERCADOPAGO_PIX_ENABLED, true);
});

test("Mercado Pago: api cria e consulta Pix nas rotas próprias, sem redirect", async () => {
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 201,
      async json() {
        return {
          ok: true,
          order: {
            orderId: "ORDTST01MA3K410ZAYM0EK28N1EQA0HD",
            provider: "mercadopago",
            status: "WAITING",
            amountCents: 12350,
            qrCodeText: "000201pix-teste",
          },
        };
      },
    };
  };
  const order = await createPixOrder({
    bookingEventId: "evento-90",
    procId: "volume-brasileiro",
    clientName: "Maria Silva",
    clientEmail: "maria.teste@example.com",
  });
  assert.equal(order.provider, "mercadopago");
  assert.match(calls[0].url, /\/mercadopago\/pix\/orders$/);
  const status = await fetchPixOrderStatus(order.orderId);
  assert.equal(status.orderId, order.orderId);
  assert.match(calls[1].url, /\/mercadopago\/pix\/orders\/ORDTST/);
});

test("Mercado Pago: único fluxo Pix e paymentIntent próprio", async () => {
  const mainSource = await readFile(new URL("../js/main.js", import.meta.url), "utf8");
  assert.match(pixSource, /function isPixEnabled\(\)/);
  assert.match(pixSource, /CONFIG\.MERCADOPAGO_PIX_ENABLED/);
  assert.match(mainSource, /"mercadopago_pix_advance"/);
  assert.doesNotMatch(mainSource, /mercadopago\.com\.br\/.*ticket/);
});

test("Cartão Mercado Pago: ligado em produção com Public Key (#100)", () => {
  assert.equal(CONFIG.MERCADOPAGO_CARD_ENABLED, true);
  assert.match(CONFIG.MERCADOPAGO_PUBLIC_KEY,
    /^APP_USR-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});

test("Cartão Mercado Pago: api envia só token e consulta status, sem redirect", async () => {
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 201,
      async json() {
        return {
          ok: true,
          order: {
            orderId: "ORDTST99999999888847776666555555555555",
            status: "PAID",
            amountCents: 12350,
            brand: "visa",
          },
        };
      },
    };
  };
  const order = await createCardOrder({
    bookingEventId: "evento-100",
    procId: "volume-brasileiro",
    clientName: "Maria Silva",
    clientEmail: "maria.teste@example.com",
    clientTaxId: "52998224725",
    cardToken: "token-cartao-teste-123",
    paymentMethodId: "visa",
    paymentType: "credit_card",
    deviceId: "device-session-teste_123",
  });
  assert.equal(order.status, "PAID");
  assert.match(calls[0].url, /\/mercadopago\/card\/orders$/);
  const sent = JSON.parse(calls[0].options.body);
  assert.equal(sent.cardToken, "token-cartao-teste-123");
  assert.equal(sent.deviceId, "device-session-teste_123");
  assert.equal("cardNumber" in sent, false);
  const status = await fetchCardOrderStatus(order.orderId);
  assert.equal(status.orderId, order.orderId);
  assert.match(calls[1].url, /\/mercadopago\/card\/orders\/ORDTST/);
});

test("Cartão Mercado Pago: Brick tokeniza no navegador, 1x, sem dado bruto", async () => {
  const [mainSource, indexSource] = await Promise.all([
    readFile(new URL("../js/main.js", import.meta.url), "utf8"),
    readFile(new URL("../index.html", import.meta.url), "utf8"),
  ]);
  assert.doesNotMatch(indexSource, /id="payCardBtn"/);
  assert.match(indexSource, /id="cardSheetModal"/);
  assert.match(cardSource, /function isCardEnabled\(\)/);
  assert.match(cardSource, /MERCADOPAGO_PUBLIC_KEY/);
  assert.match(cardSource, /sdk\.mercadopago\.com\/js\/v2/);
  assert.match(cardSource, /bricksBuilder\.create\("cardPayment", "cardBrickContainer"/);
  assert.match(cardSource, /included: \["credit_card"\]/);
  assert.match(cardSource, /maxInstallments: 1/);
  assert.match(cardSource, /paymentType: "credit_card"/);
  assert.match(cardSource, /baseColor: "#A66252"/);
  assert.match(cardSource, /cardToken: formData\?\.token/);
  // Device ID do SDK (#143): capturado no submit, sem persistir.
  assert.match(cardSource, /window\.MP_DEVICE_SESSION_ID/);
  assert.match(cardSource, /\.\.\.\(deviceId \? \{ deviceId \} : \{\}\)/);
  assert.doesNotMatch(cardSource, /(localStorage|sessionStorage)\.setItem\([^)]*device/i);
  assert.match(mainSource, /mercadopago_card_advance/);
  // Cartão é preço cheio: desconto de 5% só no Pix.
  assert.match(indexSource, /id="cardSheetTitle">Pagar com cartão</);
  assert.doesNotMatch(indexSource, /Cartão com 5% de desconto/);
  assert.doesNotMatch(cardSource, /Pagar no cartão com desconto|cartão confirmado com desconto/);
  assert.match(mainSource, /Confirmar com cartão · \$\{formatBRL\(effectivePrice\)\}/);
  assert.match(cardSource, /Fechar o sheet não cancela agendamento nem pagamento/);
  assert.doesNotMatch(cardSource, /cardNumber|securityCode|expirationDate/);
});

test("Cartão Mercado Pago: reabertura restaura IN_ANALYSIS/PAID sem Brick novo", async () => {
  const mainSource = await readFile(new URL("../js/main.js", import.meta.url), "utf8");
  assert.match(cardSource, /setupCardPaymentSection\(content, booking, apiResult, options, restoredOrder\)/);
  assert.match(cardSource, /restoredOrder\?\.orderId[\s\S]*?não é preciso pagar de novo/);
  assert.match(cardSource, /saved\.bookingEventId === apiResult\?\.eventId/);
});

test("Cartão Mercado Pago: restauração pós-refresh faz polling com teto", async () => {
  const mainSource = await readFile(new URL("../js/main.js", import.meta.url), "utf8");
  const restoreBlock = cardSource.slice(
    cardSource.indexOf("function restoreCardPaymentSection()"),
    cardSource.length
  );
  assert.match(restoreBlock, /setInterval\(\(\) => \{[\s\S]*?attempts > 120/);
  assert.match(restoreBlock, /applyStatus\(updated\)/);
  assert.match(cardSource, /CARD_POLL_MAX_ATTEMPTS = 120/);
});

test("Google Pay Mercado Pago: flag desligada, Merchant ID vazio, TEST (fail-closed)", () => {
  assert.equal(CONFIG.MERCADOPAGO_GOOGLE_PAY_ENABLED, false);
  assert.equal(CONFIG.GOOGLE_PAY_MERCHANT_ID, "");
  assert.equal(CONFIG.GOOGLE_PAY_ENVIRONMENT, "TEST");
});

test("Google Pay Mercado Pago: api envia só token e consulta status, sem redirect", async () => {
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 201,
      async json() {
        return {
          ok: true,
          order: {
            orderId: "ORDTST11111111222243334444555555555555",
            status: "PAID",
            amountCents: 13000,
            discountPercent: 0,
            brand: "visa",
          },
        };
      },
    };
  };
  const order = await createGooglePayOrder({
    bookingEventId: "evento-101",
    procId: "volume-brasileiro",
    clientName: "Maria Silva",
    clientEmail: "maria.teste@example.com",
    clientTaxId: "52998224725",
    googlePayToken: "token-google-pay-teste-123",
    paymentMethodId: "visa",
  });
  assert.equal(order.status, "PAID");
  assert.match(calls[0].url, /\/mercadopago\/google-pay\/orders$/);
  const sent = JSON.parse(calls[0].options.body);
  assert.equal(sent.googlePayToken, "token-google-pay-teste-123");
  assert.equal("cardNumber" in sent, false);
  const status = await fetchGooglePayOrderStatus(order.orderId);
  assert.equal(status.orderId, order.orderId);
  assert.match(calls[1].url, /\/mercadopago\/google-pay\/orders\/ORDTST/);
});

test("Google Pay Mercado Pago: SDK exibe botão, preço cheio, sem dado bruto", async () => {
  const [mainSource, indexSource] = await Promise.all([
    readFile(new URL("../js/main.js", import.meta.url), "utf8"),
    readFile(new URL("../index.html", import.meta.url), "utf8"),
  ]);
  assert.doesNotMatch(indexSource, /id="payGooglePayBtn"/);
  assert.match(indexSource, /id="googlePaySheetModal"/);
  assert.match(googlePaySource, /function isGooglePayEnabled\(\)/);
  assert.match(googlePaySource, /GOOGLE_PAY_MERCHANT_ID/);
  assert.match(googlePaySource, /bricksBuilder\.create\("googlePay", "googlePayContainer"/);
  assert.match(mainSource, /mercadopago_google_pay_advance/);
  assert.match(mainSource, /Confirmar com Google Pay · \$\{formatBRL\(effectivePrice\)\}/);
  assert.doesNotMatch(googlePaySource, /Google Pay com desconto|Google Pay confirmado com desconto/);
  assert.doesNotMatch(googlePaySource, /cardNumber|securityCode|expirationDate/);
 });

test("Sucesso restaurado: Pix menciona desconto de 5%, cartão preço cheio não", async () => {
  const mainSource = await readFile(new URL("../js/main.js", import.meta.url), "utf8");
  const pixRestore = pixSource.slice(
    pixSource.indexOf("function restorePixPaymentSection()"),
    pixSource.indexOf("function setupPixPaymentSection")
  );
  const cardRestore = cardSource.slice(
    cardSource.indexOf("function restoreCardPaymentSection()"),
    cardSource.length
  );
  assert.match(pixRestore, /note: "Seu horário está reservado e pago com desconto de 5%/);
  assert.doesNotMatch(cardRestore, /pago com desconto/);
  assert.match(cardRestore, /note: "Seu horário está reservado e pago\./);
  // Fallback do sucesso é neutro: desconto só via note explícito do Pix.
  assert.doesNotMatch(statusUiSource, /\|\| "Seu horário está reservado e pago com desconto/);
});

// --- Homologação (#98) ---
test("homologação: config de teste só com api de homologação e Public Key válida", async () => {
  const { applyHomologationConfig } = await import("../js/data.js");
  const base = () => ({ ...CONFIG });
  const api = "https://agendamento-cilios-homologacao-abc-rj.a.run.app";
  const ok = applyHomologationConfig(base(),
    { search: `?api=${api}&pk=TEST-123` }, null);
  assert.equal(ok.HOMOLOGATION, true);
  assert.equal(ok.MERCADOPAGO_CARD_ENABLED, true);
  assert.equal(ok.MERCADOPAGO_PUBLIC_KEY, "TEST-123");
  assert.match(ok.FREEBUSY_API_URL, /run\.app$/);
  // Public Key de teste real da aplicação: APP_USR-<uuid>.
  const appUsr = "APP_USR-123e4567-e89b-12d3-a456-426614174000";
  const okAppUsr = applyHomologationConfig(base(),
    { search: `?api=${api}&pk=${appUsr}` }, null);
  assert.equal(okAppUsr.MERCADOPAGO_PUBLIC_KEY, appUsr);
  assert.equal(okAppUsr.FREEBUSY_API_URL, api);
  const bad = applyHomologationConfig(base(),
    { search: "?api=https://evil.example.com&pk=APP_USR-prod" }, null);
  assert.equal(bad.FREEBUSY_API_URL, "");
  assert.equal(bad.MERCADOPAGO_PUBLIC_KEY, "");
  // Formatos inválidos continuam fail-closed mesmo com api válida.
  for (const pk of ["APP_USR-prod", "APP_USR-123e4567-e89b-12d3-a456",
    "APP_USR-123e4567-e89b-12d3-a456-426614174000-extra", "TEST-", "qualquer"]) {
    const invalid = applyHomologationConfig(base(),
      { search: `?api=${api}&pk=${pk}` }, null);
    assert.equal(invalid.MERCADOPAGO_PUBLIC_KEY, "", pk);
  }
  // Produção: cartão ligado com Public Key APP_USR-<uuid> (#100).
  assert.equal(CONFIG.MERCADOPAGO_CARD_ENABLED, true);
  assert.match(CONFIG.MERCADOPAGO_PUBLIC_KEY,
    /^APP_USR-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(CONFIG.HOMOLOGATION, false);
});

test("homologação: ?api= de produção recusado e sessão limpa", async () => {
  const { applyHomologationConfig } = await import("../js/data.js");
  const store = new Map([
    ["homologacao_api", "https://agendamento-cilios-homologacao-abc-rj.a.run.app"],
    ["homologacao_pk", "TEST-123"],
  ]);
  const storage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
  };
  const prod = applyHomologationConfig({ ...CONFIG },
    { search: "?api=https://agendamento-cilios-freebusy-72i374rkrq-rj.a.run.app&pk=TEST-123" },
    storage);
  assert.equal(prod.FREEBUSY_API_URL, "");
  assert.equal(store.has("homologacao_api"), false);
  const other = applyHomologationConfig({ ...CONFIG },
    { search: "?api=https://outro-servico-abc-rj.a.run.app" }, storage);
  assert.equal(other.FREEBUSY_API_URL, "");
  assert.equal(store.has("homologacao_api"), false);
});

test("homologação: página gerada tem banner, noindex e está em sincronia", async () => {
  const { buildHomologationHtml } = await import("../scripts/build-homologacao.mjs");
  const index = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const page = await readFile(new URL("../homologacao.html", import.meta.url), "utf8");
  assert.equal(page, buildHomologationHtml(index));
  assert.match(page, /HOMOLOGAÇÃO — pagamentos de teste/);
  assert.match(page, /noindex, nofollow/);
  assert.doesNotMatch(page, /rel="canonical"/);
});

test("duração efetiva inclui 30 minutos de remoção e preserva procedimento de remoção", () => {
  const russian = PROCEDURES.find((proc) => proc.id === "volume-russo");
  assert.equal(getEffectiveDurationMin(russian, "no"), 150);
  assert.equal(getEffectiveDurationMin(russian, "yes"), 180);
  assert.equal(getEffectiveDurationMin({ id: "remocao-cilios", name: "Remoção de extensão", durationMin: 45 }, "yes"), 45);
  const remote = PROCEDURES.map((proc) => proc.id === "remocao" ? { ...proc, durationMin: 45, price: 40 } : proc);
  assert.equal(getEffectiveDurationMin(russian, "yes", remote), 195);
});

test("issue 116: datas e seleção têm estados acessíveis e layout dedicado", async () => {
  const [indexSource, mainSource, cssSource] = await Promise.all([
    readFile(new URL("../index.html", import.meta.url), "utf8"),
    readFile(new URL("../js/main.js", import.meta.url), "utf8"),
    readFile(new URL("../css/schedule-v1.css", import.meta.url), "utf8"),
  ]);
  assert.match(indexSource, /schedule-v1\.css/);
  assert.match(mainSource, /aria-disabled="\$\{closed\}"/);
  assert.match(mainSource, /Falar com a Amanda/);
  assert.match(mainSource, /scheduleContinueBtn/);
  assert.match(mainSource, /bookingDateBackBtn/);
  assert.match(mainSource, /bindBottomSheetSwipe/);
  assert.match(cssSource, /schedule-sticky-bar/);
  assert.match(cssSource, /text-decoration: line-through/);
  assert.match(cssSource, /min-height: 44px/);
});

test('revisão Gemini #116: contraste, especificidade, sheet e gesto', async () => {
  const css = await readFile(new URL('../css/schedule-v1.css', import.meta.url), 'utf8');
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const main = await readFile(new URL('../js/main.js', import.meta.url), 'utf8');
  assert.match(css, /\.date-chip\.active \{[\s\S]*?color: var\(--text\);/);
  assert.match(css, /#slotGrid \.slot-btn\.active \{[\s\S]*?background: var\(--v1-terracotta-dark/);
  assert.match(css, /#procedureDetailsModal \{[\s\S]*?padding: 0;/);
  assert.match(css, /scheduleSheetRise 280ms[^;]*backwards;/);
  assert.match(main, /event\.touches\.length !== 1/);
  assert.match(main, /scrollContainer\.scrollTop/);
  assert.match(main, /touchcancel/);
  assert.match(html, /Seg a sáb · horários flexíveis · reserve com 1h de antecedência/);
  assert.match(main, /Adiciona \$\{addon\.durationMin\} min e \$\{formatBRL\(addon\.price\)\}/);
});

test("Google Identity pré-preenche o e-mail no campo atual sem sobrescrever valor digitado", async () => {
  const authSource = await readFile(new URL("../js/auth.js", import.meta.url), "utf8");
  assert.match(authSource, /getElementById\("clientEmail"\)/);
  assert.match(authSource, /if \(emailInput && !emailInput\.value\.trim\(\) && user\.email\)/);
  assert.match(authSource, /prefillSessionFields\(state\.googleUser\)/);
  assert.doesNotMatch(authSource, /pixOfferEmail/);
});

test("issue #195: agenda e Home delegam a busca à implementação compartilhada", async () => {
  const [mainSource, homeSource] = await Promise.all([
    readFile(new URL("../js/main.js", import.meta.url), "utf8"),
    readFile(new URL("../js/home-v1.js", import.meta.url), "utf8"),
  ]);
  assert.match(mainSource, /findNextAvailableSlot as searchAvailableSlot/);
  assert.match(homeSource, /findNextAvailableSlot as searchAvailableSlot/);
  assert.doesNotMatch(mainSource, /async function findNextAvailableSlot\(/);
  assert.doesNotMatch(homeSource, /export async function findNextAvailableSlot\(/);
  assert.match(mainSource, /localBookings: state\.bookings/);
  assert.match(mainSource, /maxDays: 30/);
  assert.match(homeSource, /maxDays = MAX_NEXT_SLOT_DAYS_CHECKED/);
});

test("issue #195: busca compartilhada interrompe consultas quando fica obsoleta", async () => {
  const { findNextAvailableSlot: search } = await import("../js/availability.js");
  const nowMs = Date.parse("2026-12-19T11:00:00-03:00");
  const days = getUpcomingDays(5, new Date(nowMs));
  let current = true;
  const calls = [];

  const result = await search({
    days,
    slots: ["16:00"],
    durationMin: 60,
    nowMs,
    isCurrent: () => current,
    getBusyIntervals: async (dateIso) => {
      calls.push(dateIso);
      current = false;
      throw new Error("busca ficou obsoleta durante a consulta");
    }
  });

  assert.equal(result.status, "cancelled");
  assert.equal(result.slot, null);
  assert.deepEqual(calls, ["2026-12-19"]);
});

test("issue #195: busca compartilhada mantém indisponibilidade quando a API falha", async () => {
  const { findNextAvailableSlot: search } = await import("../js/availability.js");
  const nowMs = Date.parse("2026-12-19T11:00:00-03:00");
  const days = getUpcomingDays(5, new Date(nowMs));

  const result = await search({
    days,
    slots: ["16:00"],
    durationMin: 60,
    nowMs,
    getBusyIntervals: async () => { throw new Error("falha simulada"); }
  });

  assert.equal(result.status, "unavailable");
  assert.equal(result.slot, null);
});

test("issue #195: limite de dias inválido não consulta a agenda e limite fracionário é truncado", async () => {
  const { findNextAvailableSlot: search } = await import("../js/availability.js");
  const nowMs = Date.parse("2026-12-19T11:00:00-03:00");
  const days = getUpcomingDays(5, new Date(nowMs));

  for (const maxDays of [-1, 0, NaN, Infinity]) {
    let calls = 0;
    const result = await search({
      days,
      slots: ["16:00"],
      durationMin: 60,
      nowMs,
      maxDays,
      getBusyIntervals: async () => {
        calls += 1;
        return [];
      }
    });

    assert.equal(result.status, "empty", `maxDays=${String(maxDays)}`);
    assert.equal(calls, 0, `maxDays=${String(maxDays)} não deve consultar a API`);
  }

  let calls = 0;
  const fractionalResult = await search({
    days,
    slots: ["16:00"],
    durationMin: 60,
    nowMs,
    maxDays: 1.9,
    getBusyIntervals: async () => {
      calls += 1;
      return [];
    }
  });

  assert.equal(fractionalResult.status, "found");
  assert.equal(calls, 1, "maxDays=1.9 deve considerar apenas o primeiro dia");
});

test("issue #195: busca compartilhada interrompe ao ficar obsoleta mesmo quando a consulta resolve", async () => {
  const { findNextAvailableSlot: search } = await import("../js/availability.js");
  const nowMs = Date.parse("2026-12-19T11:00:00-03:00");
  const days = getUpcomingDays(5, new Date(nowMs));
  let current = true;
  const calls = [];

  const result = await search({
    days,
    slots: ["16:00"],
    durationMin: 60,
    nowMs,
    isCurrent: () => current,
    getBusyIntervals: async (dateIso) => {
      calls.push(dateIso);
      current = false;
      return [];
    }
  });

  assert.equal(result.status, "cancelled");
  assert.equal(result.slot, null);
  assert.deepEqual(calls, ["2026-12-19"]);
});

test("issue #196: auth não importa main e injeta atualização dos slots", async () => {
  const [authSource, mainSource] = await Promise.all([
    readFile(new URL("../js/auth.js", import.meta.url), "utf8"),
    readFile(new URL("../js/main.js", import.meta.url), "utf8"),
  ]);

  const jsEntries = await readdir(new URL("../js/", import.meta.url), { withFileTypes: true });
  const jsSources = await Promise.all(jsEntries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
    .map((entry) => readFile(new URL(`../js/${entry.name}`, import.meta.url), "utf8")));
  for (const source of jsSources) {
    assert.doesNotMatch(source, /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?)(["'])\.\/main\.js\1/);
  }

  assert.doesNotMatch(authSource, /export function parseJwt/);
  assert.match(authSource, /export function initGoogleIdentity\(\{ onAuthChange \} = \{\}\)/);
  assert.match(authSource, /export function connectGoogleAccount\(\{ onAuthChange \} = \{\}\)/);
  assert.match(authSource, /export function disconnectGoogleAccount\(\{ onAuthChange \} = \{\}\)/);
  assert.match(authSource, /if \(typeof onAuthChange === "function"\) onAuthChangeCallback = onAuthChange/);
  assert.match(authSource, /updateGoogleUI\(\{ onRenderSlots: onAuthChangeCallback \}\)/);
  assert.match(authSource, /updateGoogleUI\(\{ onRenderSlots: onAuthChange \?\? onAuthChangeCallback \}\)/);
  assert.match(authSource, /onRenderSlots\?\.\(\)/);
  assert.match(mainSource, /updateGoogleUI\(\{ onRenderSlots: renderSlots \}\)/);
  assert.match(mainSource, /connectGoogleAccount\(\{ onAuthChange: renderSlots \}\)/);
  assert.match(mainSource, /disconnectGoogleAccount\(\{ onAuthChange: renderSlots \}\)/);
  assert.doesNotMatch(authSource, /(localStorage|sessionStorage)\.(getItem|setItem)\(/);
});

test("issue #196: desconectar sem argumentos executa callback registrado na inicialização", async () => {
  const { initGoogleIdentity, disconnectGoogleAccount } = await import("../js/auth.js");
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const originalGoogleUser = state.googleUser;
  const originalAccessToken = state.accessToken;
  let callbackCalls = 0;
  const toast = {
    textContent: "",
    classList: {
      add() {},
      remove() {},
    },
  };

  globalThis.document = {
    getElementById(id) {
      return id === "toast" ? toast : null;
    },
  };
  globalThis.window = {
    dispatchEvent() {},
  };
  globalThis.setTimeout = () => 1;
  globalThis.clearTimeout = () => {};

  try {
    state.googleUser = { name: "Cliente", email: "cliente@example.com" };
    state.accessToken = "token-temporario";

    initGoogleIdentity({
      onAuthChange() {
        callbackCalls += 1;
      },
    });

    disconnectGoogleAccount();

    assert.equal(callbackCalls, 1, "o callback registrado deve atualizar os slots");
    assert.equal(state.googleUser, null);
    assert.equal(state.accessToken, null);
    assert.equal(toast.textContent, "Dados Google removidos desta sessão.");
  } finally {
    state.googleUser = originalGoogleUser;
    state.accessToken = originalAccessToken;
    globalThis.document = originalDocument;
    globalThis.window = originalWindow;
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});

test("issue #196: login GSI usa callback atualizado mesmo após inicialização única", async () => {
  const { initGoogleIdentity } = await import("../js/auth.js");
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  const originalGoogle = globalThis.google;
  const originalEvent = globalThis.Event;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const originalClientId = CONFIG.GOOGLE_CLIENT_ID;
  const originalGoogleUser = state.googleUser;
  const hadGsiInitialized = Object.hasOwn(state, "gsiInitialized");
  const originalGsiInitialized = state.gsiInitialized;
  let initializeCalls = 0;
  let gsiCallback;
  let firstCallbackCalls = 0;
  let secondCallbackCalls = 0;
  const toast = {
    textContent: "",
    classList: { add() {}, remove() {} },
  };
  const googleMock = {
    accounts: {
      id: {
        initialize(options) {
          initializeCalls += 1;
          gsiCallback = options.callback;
        },
      },
    },
  };

  CONFIG.GOOGLE_CLIENT_ID = "client-id.test";
  state.gsiInitialized = false;
  globalThis.google = googleMock;
  globalThis.window = {
    google: googleMock,
    dispatchEvent() {},
  };
  globalThis.Event = class TestEvent {};
  globalThis.document = {
    getElementById(id) {
      return id === "toast" ? toast : null;
    },
  };
  globalThis.setTimeout = () => 1;
  globalThis.clearTimeout = () => {};

  try {
    initGoogleIdentity({
      onAuthChange() {
        firstCallbackCalls += 1;
      },
    });
    initGoogleIdentity({
      onAuthChange() {
        secondCallbackCalls += 1;
      },
    });

    assert.equal(initializeCalls, 1, "GSI deve ser inicializado somente uma vez");
    assert.equal(typeof gsiCallback, "function");

    const payload = btoa(JSON.stringify({
      name: "Cliente Atual",
      email: "cliente@example.com",
    }));
    gsiCallback({ credential: `header.${payload}.signature` });

    assert.equal(firstCallbackCalls, 0, "callback antigo não deve permanecer ativo");
    assert.equal(secondCallbackCalls, 1, "callback da segunda chamada deve ser usado no login");
    assert.equal(state.googleUser.email, "cliente@example.com");
  } finally {
    CONFIG.GOOGLE_CLIENT_ID = originalClientId;
    state.googleUser = originalGoogleUser;
    if (hadGsiInitialized) state.gsiInitialized = originalGsiInitialized;
    else delete state.gsiInitialized;
    globalThis.document = originalDocument;
    globalThis.window = originalWindow;
    globalThis.google = originalGoogle;
    globalThis.Event = originalEvent;
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});

test("issue #196: callback explícito da desconexão tem precedência sobre o registrado", async () => {
  const { initGoogleIdentity, disconnectGoogleAccount } = await import("../js/auth.js");
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const originalGoogleUser = state.googleUser;
  const originalAccessToken = state.accessToken;
  let registeredCallbackCalls = 0;
  let explicitCallbackCalls = 0;
  const toast = {
    textContent: "",
    classList: { add() {}, remove() {} },
  };

  globalThis.document = {
    getElementById(id) {
      return id === "toast" ? toast : null;
    },
  };
  globalThis.window = {
    dispatchEvent() {},
  };
  globalThis.setTimeout = () => 1;
  globalThis.clearTimeout = () => {};

  try {
    initGoogleIdentity({
      onAuthChange() {
        registeredCallbackCalls += 1;
      },
    });
    state.googleUser = { name: "Cliente", email: "cliente@example.com" };
    state.accessToken = "token-temporario";

    disconnectGoogleAccount({
      onAuthChange() {
        explicitCallbackCalls += 1;
      },
    });

    assert.equal(explicitCallbackCalls, 1, "callback explícito deve ser executado");
    assert.equal(registeredCallbackCalls, 0, "callback registrado não deve substituir o explícito");
    assert.equal(state.googleUser, null);
    assert.equal(state.accessToken, null);
    assert.equal(toast.textContent, "Dados Google removidos desta sessão.");
  } finally {
    state.googleUser = originalGoogleUser;
    state.accessToken = originalAccessToken;
    globalThis.document = originalDocument;
    globalThis.window = originalWindow;
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});

test("issue #201: links de navegação mantêm alvo de toque mínimo de 44px", async () => {
  const css = await readFile(new URL("../styles.css", import.meta.url), "utf8");
  assert.match(css, /\.nav-links a\s*\{[^}]*min-height:\s*44px/s);
});

test("FreeBusy reutiliza cache válido por 45s e consulta novamente após expirar", async () => {
  const originalUrl = CONFIG.FREEBUSY_API_URL;
  const savedFetch = globalThis.fetch;
  const originalNow = Date.now;
  let now = 10_000;
  let requests = 0;
  Date.now = () => now;
  CONFIG.FREEBUSY_API_URL = "https://freebusy.example.test";
  globalThis.fetch = async () => {
    requests += 1;
    return { ok: true, async json() { return { busy: [] }; } };
  };
  try {
    await fetchProBusyIntervals("2026-12-11");
    await fetchProBusyIntervals("2026-12-11");
    assert.equal(requests, 1);
    now += 45_001;
    await fetchProBusyIntervals("2026-12-11");
    assert.equal(requests, 2);
  } finally {
    Date.now = originalNow;
    CONFIG.FREEBUSY_API_URL = originalUrl;
    globalThis.fetch = savedFetch;
  }
});

test("FreeBusy deduplica chamadas concorrentes por data", async () => {
  const originalUrl = CONFIG.FREEBUSY_API_URL;
  const savedFetch = globalThis.fetch;
  CONFIG.FREEBUSY_API_URL = "https://freebusy.example.test";
  let requests = 0;
  let resolveResponse;
  globalThis.fetch = async () => {
    requests += 1;
    return new Promise((resolve) => { resolveResponse = resolve; });
  };
  try {
    const first = fetchProBusyIntervals("2026-12-12");
    const second = fetchProBusyIntervals("2026-12-12");
    await Promise.resolve();
    assert.equal(requests, 1);
    resolveResponse({ ok: true, async json() { return { busy: [] }; } });
    assert.deepEqual(await Promise.all([first, second]), [[], []]);
  } finally {
    CONFIG.FREEBUSY_API_URL = originalUrl;
    globalThis.fetch = savedFetch;
  }
});

test("FreeBusy não armazena falhas HTTP, de rede ou JSON/payload inválido", async () => {
  const originalUrl = CONFIG.FREEBUSY_API_URL;
  const savedFetch = globalThis.fetch;
  CONFIG.FREEBUSY_API_URL = "https://freebusy.example.test";
  const scenarios = [
    async () => ({ ok: false, status: 503, async json() { return {}; } }),
    async () => { throw new Error("offline"); },
    async () => ({ ok: true, async json() { throw new Error("bad json"); } }),
    async () => ({ ok: true, async json() { return { busy: [{ start: "bad", end: "bad" }] }; } }),
    async () => ({ ok: true, async json() { return { busy: [{ start: 1790000000000, end: "2026-12-13T11:00:00Z" }] }; } }),
    async () => ({ ok: true, async json() { return { busy: [{ start: "2026-12-13T10:00:00Z", end: null }] }; } }),
    async () => ({ ok: true, async json() { return { busy: [{ start: "2026-12-13 10:00", end: "2026-12-13 11:00" }] }; } }),
  ];
  try {
    for (const scenario of scenarios) {
      resetState();
      globalThis.fetch = scenario;
      await assert.rejects(() => fetchProBusyIntervals("2026-12-13"));
      assert.equal(state.proBusyCache["2026-12-13"], undefined);
    }
  } finally {
    CONFIG.FREEBUSY_API_URL = originalUrl;
    globalThis.fetch = savedFetch;
  }
});

test("FreeBusy invalida consultas em voo ao entrar em background", async () => {
  const originalUrl = CONFIG.FREEBUSY_API_URL;
  const savedFetch = globalThis.fetch;
  const originalDocument = globalThis.document;
  const listeners = {};
  globalThis.document = {
    visibilityState: "visible",
    addEventListener(name, callback) { listeners[name] = callback; },
  };
  try {
    CONFIG.FREEBUSY_API_URL = "https://freebusy.example.test";
    const api = await import("../js/api.js?background-invalidation-test");
    let requests = 0;
    let resolveOld;
    globalThis.fetch = async () => {
      requests += 1;
      if (requests === 1) return new Promise((resolve) => { resolveOld = resolve; });
      return { ok: true, async json() {
        return { busy: [{ start: "2026-12-22T10:00:00Z", end: "2026-12-22T11:00:00Z" }] };
      } };
    };

    const oldRequest = api.fetchProBusyIntervals("2026-12-22");
    await Promise.resolve();
    globalThis.document.visibilityState = "hidden";
    listeners.visibilitychange();
    globalThis.document.visibilityState = "visible";
    listeners.visibilitychange();

    const fresh = await api.fetchProBusyIntervals("2026-12-22");
    resolveOld({ ok: true, async json() { return { busy: [] }; } });
    await oldRequest;
    assert.equal(requests, 2);
    assert.deepEqual(api.getCachedProBusyIntervals("2026-12-22"), fresh);
    assert.equal(fresh.length, 1);
  } finally {
    CONFIG.FREEBUSY_API_URL = originalUrl;
    globalThis.fetch = savedFetch;
    globalThis.document = originalDocument;
  }
});

test("resposta antiga após invalidação não restaura o cache", async () => {
  const originalUrl = CONFIG.FREEBUSY_API_URL;
  const savedFetch = globalThis.fetch;
  CONFIG.FREEBUSY_API_URL = "https://freebusy.example.test";
  let resolveOld;
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    if (requests === 1) return new Promise((resolve) => { resolveOld = resolve; });
    return { ok: true, async json() { return { busy: [{ start: "2026-12-14T10:00:00Z", end: "2026-12-14T11:00:00Z" }] }; } };
  };
  try {
    const oldRequest = fetchProBusyIntervals("2026-12-14");
    await Promise.resolve();
    invalidateProBusyIntervals("2026-12-14");
    const fresh = await fetchProBusyIntervals("2026-12-14");
    resolveOld({ ok: true, async json() { return { busy: [] }; } });
    await oldRequest;
    assert.deepEqual(getCachedProBusyIntervals("2026-12-14"), fresh);
    assert.equal(fresh.length, 1);
    assert.equal(requests, 2);
  } finally {
    CONFIG.FREEBUSY_API_URL = originalUrl;
    globalThis.fetch = savedFetch;
  }
});

test("sucesso e HTTP 409 invalidam FreeBusy e forçam uma nova consulta", async () => {
  const originalUrl = CONFIG.FREEBUSY_API_URL;
  const savedFetch = globalThis.fetch;
  CONFIG.FREEBUSY_API_URL = "https://freebusy.example.test";
  try {
    for (const status of [200, 409]) {
      resetState();
      let freeBusyRequests = 0;
      globalThis.fetch = async (url) => {
        if (url.includes("/freebusy?")) {
          freeBusyRequests += 1;
          return { ok: true, async json() { return { busy: [] }; } };
        }
        return { ok: status === 200, status, async json() { return {}; } };
      };
      await fetchProBusyIntervals("2026-12-15");
      assert.equal(freeBusyRequests, 1);
      await syncToGoogleCalendarAPI({
        proc: { id: "fio-a-fio", name: "Fio a Fio", durationMin: 90, price: 150 },
        dateIso: "2026-12-15", time: "09:00", clientName: "Teste", clientPhone: "21999998888",
      });
      assert.equal(getCachedProBusyIntervals("2026-12-15"), null);
      await fetchProBusyIntervals("2026-12-15");
      assert.equal(freeBusyRequests, 2, `status ${status}: deve consultar novamente após invalidar`);
    }
  } finally {
    CONFIG.FREEBUSY_API_URL = originalUrl;
    globalThis.fetch = savedFetch;
  }
});

test("modal de agendamento revalida slots pelo evento real de visibilidade somente quando está aberto", async () => {
  const { bindBookingModalVisibilityRefresh } = await import("../js/availability.js");
  const listeners = new Map();
  const documentRef = {
    visibilityState: "hidden",
    addEventListener(type, callback) { listeners.set(type, callback); },
    dispatch(type) { listeners.get(type)?.(); },
  };
  let activeModalId = null;
  let refreshCalls = 0;
  bindBookingModalVisibilityRefresh({
    documentRef,
    getActiveModalId: () => activeModalId,
    refreshSlots: () => { refreshCalls += 1; }
  });

  assert.equal(typeof listeners.get("visibilitychange"), "function");
  activeModalId = "bookingModal";
  documentRef.visibilityState = "hidden";
  documentRef.dispatch("visibilitychange");
  assert.equal(refreshCalls, 0, "não revalida enquanto a aba está oculta");

  documentRef.visibilityState = "visible";
  documentRef.dispatch("visibilitychange");
  assert.equal(refreshCalls, 1, "revalida quando a aba volta com o modal de agendamento aberto");

  activeModalId = "pixSheetModal";
  documentRef.dispatch("visibilitychange");
  assert.equal(refreshCalls, 1, "não revalida quando outro modal está aberto");

  activeModalId = null;
  documentRef.dispatch("visibilitychange");
  assert.equal(refreshCalls, 1, "não revalida quando nenhum modal está aberto");
});

test("Home revalida o card ao retornar à aba e oculta horário antigo durante a consulta", async () => {
  const savedFetch = globalThis.fetch;
  const originalUrl = CONFIG.FREEBUSY_API_URL;
  const originalDocument = globalThis.document;
  const listeners = {};
  const card = {
    dataset: { status: "ready", dateIso: "2026-12-01", time: "10:00" },
    attributes: {},
    classList: {
      add(name) { this.hidden = name === "hidden"; },
      remove(name) { if (name === "hidden") this.hidden = false; },
    },
    setAttribute(name, value) { this.attributes[name] = value; },
    getAttribute(name) { return this.attributes[name]; },
  };
  globalThis.document = {
    readyState: "loading",
    visibilityState: "visible",
    addEventListener(name, callback) { listeners[name] = callback; },
    getElementById(id) {
      if (id === "heroNextSlotCard") return card;
      if (id === "heroNextSlotValue") return { textContent: "" };
      return null;
    },
  };
  try {
    resetState();
    CONFIG.FREEBUSY_API_URL = "https://freebusy.example.test";
    let requests = 0;
    globalThis.fetch = async () => {
      requests += 1;
      return { ok: true, async json() { return { busy: [] }; } };
    };
    await import("../js/home-v1.js?visibility-revalidation-test");
    assert.equal(typeof listeners.visibilitychange, "function");
    listeners.visibilitychange();
    assert.equal(card.classList.hidden, true, "o horário anterior deve sumir durante a revalidação");
    for (let i = 0; i < 20 && card.getAttribute("aria-busy") !== "false"; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(requests > 0, true, "a Home deve consultar FreeBusy ao voltar à aba");
    assert.equal(card.getAttribute("aria-busy"), "false");
    assert.equal(card.dataset.status, "ready");
  } finally {
    CONFIG.FREEBUSY_API_URL = originalUrl;
    globalThis.fetch = savedFetch;
    globalThis.document = originalDocument;
  }
});

test("Home e modal usam a API/cache FreeBusy compartilhados em execução", async () => {
  const savedFetch = globalThis.fetch;
  const originalUrl = CONFIG.FREEBUSY_API_URL;
  const [homeSource, mainSource] = await Promise.all([
    readFile(new URL("../js/home-v1.js", import.meta.url), "utf8"),
    readFile(new URL("../js/main.js", import.meta.url), "utf8"),
  ]);
  assert.match(homeSource, /getBusyIntervals = fetchProBusyIntervals/);
  assert.match(mainSource, /await fetchProBusyIntervals\(day\.iso\)/);
  assert.match(mainSource, /getCachedProBusyIntervals\(day\.iso\)/);
  assert.match(mainSource, /bindBookingModalVisibilityRefresh\([\s\S]*?getActiveModalId: \(\) => activeModalId[\s\S]*?refreshSlots: renderSlots/);
  try {
    resetState();
    CONFIG.FREEBUSY_API_URL = "https://freebusy.example.test";
    let requests = 0;
    globalThis.fetch = async () => {
      requests += 1;
      return { ok: true, async json() { return { busy: [] }; } };
    };
    const { findNextAvailableSlot: findHomeSlot } = await import("../js/home-v1.js");
    const nowMs = Date.parse("2026-12-19T11:00:00-03:00");
    const days = getUpcomingDays(1, new Date(nowMs));
    const result = await findHomeSlot({ days, slots: ["16:00"], minDurationMin: 60, nowMs });
    assert.equal(result.status, "found");
    assert.equal(requests, 1, "Home deve consultar a API compartilhada");
    await fetchProBusyIntervals(days[0].iso);
    assert.equal(requests, 1, "consulta subsequente deve reutilizar o cache comum");
  } finally {
    CONFIG.FREEBUSY_API_URL = originalUrl;
    globalThis.fetch = savedFetch;
  }
});
