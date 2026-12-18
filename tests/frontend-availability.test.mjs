import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import {
  fetchProBusyIntervals,
  hasBusyOverlap,
  syncToGoogleCalendarAPI,
  createPixOrder,
  fetchPixOrderStatus,
  fetchCardPublicKey,
  createCardOrder,
  fetchCardOrderStatus,
  createGooglePayOrder,
  fetchGooglePayOrderStatus,
} from "../js/api.js";
import { state } from "../js/state.js";
import { maskPhone } from "../js/ui.js";
import { CONFIG, getUpcomingDays, getSlotUnavailableReason, PROCEDURES } from "../js/data.js";

const originalFetch = globalThis.fetch;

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
            start: "2026-12-11T12:00:00Z",
            end: "2026-12-11T13:00:00Z",
          },
        ],
      };
    },
  });

  const intervals = await fetchProBusyIntervals("2026-12-11");

  // 09:00 em America/Sao_Paulo equivale a 12:00 UTC.
  assert.equal(hasBusyOverlap("2026-12-11", "09:00", 90, intervals), true);
  assert.equal(hasBusyOverlap("2026-12-11", "10:30", 90, intervals), false);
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

test("sem seletor de canal nem campo de e-mail; WhatsApp é o contato principal", async () => {
  const [indexSource, mainSource, apiSource] = await Promise.all([
    readFile(new URL("../index.html", import.meta.url), "utf8"),
    readFile(new URL("../js/main.js", import.meta.url), "utf8"),
    readFile(new URL("../js/api.js", import.meta.url), "utf8"),
  ]);

  assert.doesNotMatch(indexSource, /notificationPreference|notificationSwitch|id="clientEmail"/);
  assert.doesNotMatch(mainSource, /notificationPreference|updateNotificationFields/);
  assert.doesNotMatch(apiSource, /notificationPreference|clientEmail/);
  assert.match(indexSource, /<label for="clientPhone">Telefone \/ WhatsApp \*<\/label>/);
  assert.match(mainSource, /profissional confirmará pelo WhatsApp/);
});

test("calendário cobre 30 dias em America/Sao_Paulo sem domingos nem virada UTC", () => {
  // 02:30 UTC ainda é 23:30 do dia anterior em São Paulo.
  const days = getUpcomingDays(30, new Date("2026-12-11T02:30:00Z"));

  assert.equal(days[0].iso, "2026-12-10");
  assert.equal(days.at(-1).iso, "2027-01-09");
  assert.equal(days.length, 27);
  assert.ok(days.every((day) => day.dateObj.getUTCDay() !== 0));
});

test("frontend bloqueia passado, antecedência e fechamento sem pausa fixa", () => {
  const now = Date.parse("2026-12-10T08:30:00-03:00");

  assert.equal(getSlotUnavailableReason("2026-12-10", "09:00", 60, now), "lead");
  assert.equal(getSlotUnavailableReason("2026-12-10", "09:30", 60, now), null);
  assert.equal(getSlotUnavailableReason("2026-12-11", "10:30", 90, now), null);
  assert.equal(getSlotUnavailableReason("2026-12-11", "10:30", 120, now), null);
  assert.equal(getSlotUnavailableReason("2026-12-11", "10:30", 150, now), null);
  assert.equal(getSlotUnavailableReason("2026-12-11", "17:30", 90, now), null);
  assert.equal(getSlotUnavailableReason("2026-12-11", "17:30", 150, now), "closing");
});

test("interface oferece navegação de 30 dias e busca do próximo horário", async () => {
  const [indexSource, mainSource] = await Promise.all([
    readFile(new URL("../index.html", import.meta.url), "utf8"),
    readFile(new URL("../js/main.js", import.meta.url), "utf8"),
  ]);

  assert.match(indexSource, /id="calendarPrevBtn"/);
  assert.match(indexSource, /id="calendarNextBtn"/);
  assert.match(indexSource, /id="nextAvailableBtn"/);
  assert.match(mainSource, /async function findNextAvailableSlot/);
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
  assert.match(indexSource, /Há extensão atual para remover/);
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
  const removalListener = mainSource.match(
    /document\.querySelectorAll\('input\[name="intakeRemoval"\]'\)\.forEach\(\(radio\) => \{([\s\S]*?)\n  \}\);/
  )?.[1] || "";

  assert.doesNotMatch(openBooking, /intakeVisit|Primeira vez|Manutenção/);
  assert.match(removalListener, /state\.selectedTime = null/);
  assert.match(removalListener, /setBookingReviewStage\(false\)/);
  assert.doesNotMatch(removalListener, /delete state\.proBusyCache/);
});

test("trocar procedimento limpa seleção temporal e preserva contato", async () => {
  const mainSource = await readFile(new URL("../js/main.js", import.meta.url), "utf8");
  const block = mainSource.match(/function openBookingModal\(procId\) \{([\s\S]*?)\n\}\n\nfunction closeBookingModal/)?.[1] || "";
  assert.match(block, /state\.selectedDateIdx = 0/);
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


test("layout responsivo preserva grade desktop, coluna mobile e alvos de toque", async () => {
  const [indexSource, styleSource] = await Promise.all([
    readFile(new URL("../index.html", import.meta.url), "utf8"),
    readFile(new URL("../styles.css", import.meta.url), "utf8"),
  ]);

  assert.match(indexSource, /href="#estudio">Localização<\/a>/);
  assert.match(styleSource, /--anchor-offset:\s*132px/);
  assert.match(styleSource, /scroll-padding-top:\s*var\(--anchor-offset\)/);
  assert.match(styleSource, /\.hero-visual\s*\{[^}]*padding:\s*0 0 116px 22px/s);
  assert.match(styleSource, /\.procedure-grid\s*\{[^}]*grid-template-columns:\s*repeat\(4, minmax\(0, 1fr\)\)/s);
  assert.match(styleSource, /@media \(max-width: 520px\)[\s\S]*?\.filter-btn \{[\s\S]*?min-height:\s*44px;[\s\S]*?\.procedure-grid \{\s*grid-template-columns:\s*minmax\(0, 1fr\)/);
  assert.match(styleSource, /\.nav-links a\s*\{[^}]*min-height:\s*44px/s);
  assert.match(styleSource, /\.filter-btn\s*\{[^}]*min-height:\s*44px/s);
  assert.match(styleSource, /\.product-actions \.btn\s*\{[^}]*min-height:\s*44px/s);
  assert.match(styleSource, /\.product-desc\s*\{\s*min-height:\s*0/);
  assert.match(styleSource, /\.card-mode-btn\s*\{[^}]*min-height:\s*44px/s);
  assert.doesNotMatch(styleSource, /scroll-margin-top:\s*var\(--anchor-offset\)/);
});


test("revisão oculta etapa de dados e distribui as três ações", async () => {
  const [indexSource, mainSource, styleSource] = await Promise.all([
    readFile(new URL("../index.html", import.meta.url), "utf8"),
    readFile(new URL("../js/main.js", import.meta.url), "utf8"),
    readFile(new URL("../styles.css", import.meta.url), "utf8"),
  ]);
  assert.match(indexSource, /id="bookingContactStepTitle"/);
  assert.match(indexSource, /id="bookingModalActions"/);
  assert.match(mainSource, /bookingContactStepTitle.*classList\.toggle\("hidden", isReview\)/);
  assert.match(mainSource, /bookingModalActions.*classList\.toggle\("is-review", isReview\)/);
  assert.match(styleSource, /\.modal-actions\.is-review\s*\{[^}]*grid-template-columns:[^}]*1\.2fr/s);
});

test("modais mobile cobrem o viewport sem esconder ações atrás da barra do navegador", async () => {
  const styleSource = await readFile(new URL("../styles.css", import.meta.url), "utf8");
  assert.match(styleSource, /@media \(max-width: 780px\)[\s\S]*\.modal-backdrop\s*\{[^}]*height:\s*100lvh/);
  assert.match(styleSource, /#bookingModal\s*\{[^}]*padding:\s*0 0 max\(0px, 100lvh - 100dvh\)/s);
  assert.match(styleSource, /#bookingModal \.modal-card\s*\{[^}]*height:\s*auto/s);
  assert.match(styleSource, /#procedureDetailsModal \.details-modal-card\s*\{[^}]*max-height:\s*min\(91dvh, 920px\)/s);
});

test("catálogo: só Brasileiro e Russo disponíveis, com preços promocionais", () => {
  const byId = Object.fromEntries(PROCEDURES.map((proc) => [proc.id, proc]));
  assert.deepEqual(
    ["volume-brasileiro", "manutencao-brasileiro", "volume-russo", "manutencao-russo"].map(
      (id) => [byId[id].available, byId[id].originalPrice, byId[id].price]
    ),
    [[true, 180, 130], [true, 120, 100], [true, 230, 180], [true, 150, 130]]
  );
  for (const id of ["fio-a-fio", "volume-egipcio", "manutencao-fio-a-fio", "manutencao-egipcio"]) {
    assert.equal(byId[id].available, false, id);
  }
  const base = PROCEDURES.filter((proc) => proc.category !== "manutencao");
  assert.deepEqual(base.map((proc) => proc.id),
    ["volume-brasileiro", "volume-russo", "fio-a-fio", "volume-egipcio"]);
});

test("Pix transparente: flag booleana (janela temporária de teste sandbox) e desconto/janela configurados", () => {
  // Padrão de produção é false; durante a janela de teste sandbox do
  // Rafael a flag fica true na master. A trava real é a flag do backend.
  assert.equal(typeof CONFIG.PIX_TRANSPARENT_ENABLED, "boolean");
  assert.equal(CONFIG.PIX_DISCOUNT_PERCENT, 5);
  assert.equal(CONFIG.PIX_PAYMENT_WINDOW_MINUTES, 30);
});

test("Pix transparente: api cria e consulta pedido na nossa página, sem redirect", async () => {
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
            orderId: "ORDE_11111111-2222-4333-8444-555555555555",
            status: "WAITING",
            amountCents: 12350,
            qrCodeText: "pix-copia-e-cola",
          },
        };
      },
    };
  };
  const order = await createPixOrder({
    bookingEventId: "evento-57",
    procId: "volume-brasileiro",
    clientName: "Maria Silva",
    clientEmail: "maria.teste@example.com",
    clientTaxId: "52998224725",
  });
  assert.equal(order.qrCodeText, "pix-copia-e-cola");
  assert.match(calls[0].url, /\/pagbank\/pix\/orders$/);
  assert.equal(JSON.parse(calls[0].options.body).bookingEventId, "evento-57");

  const status = await fetchPixOrderStatus(order.orderId);
  assert.equal(status.orderId, order.orderId);
  assert.match(calls[1].url, /\/pagbank\/pix\/orders\/ORDE_/);

  globalThis.fetch = async () => ({
    ok: false,
    status: 410,
    async json() {
      return { ok: false, error: "Janela expirada. Sua reserva segue válida." };
    },
  });
  await assert.rejects(
    () => createPixOrder({ bookingEventId: "evento-57" }),
    /reserva segue válida/
  );
});

test("Pix redesign: dados primeiro, cartão de desconto e bottom sheet, sem cancelamento automático", async () => {
  const [mainSource, styleSource, indexSource] = await Promise.all([
    readFile(new URL("../js/main.js", import.meta.url), "utf8"),
    readFile(new URL("../styles.css", import.meta.url), "utf8"),
    readFile(new URL("../index.html", import.meta.url), "utf8"),
  ]);
  // Cartão de desconto na revisão (dados já preenchidos) + dois CTAs.
  assert.match(indexSource, /id="pixOfferCard"/);
  assert.match(indexSource, /id="payAdvanceBtn"[^>]*>Pagar antecipado com Pix/);
  assert.match(mainSource, /Pague antecipado no \$\{methods\} e economize/);
  assert.match(mainSource, /Pagar antecipado com Pix · /);
  assert.match(mainSource, /confirmBtn\.textContent = "Concluir agendamento"/);
  assert.match(indexSource, /nada é cancelado automaticamente/);
  // Ambos os CTAs confirmam uma única vez.
  assert.match(mainSource, /bookingSubmissionInFlight/);
  assert.match(mainSource, /confirmedBookingAttemptKey === attemptKey/);
  assert.match(mainSource, /handleBookingSubmit\(event, "pix"\)/);
  assert.match(mainSource, /fromPixField && bookingReviewStage \? advanceMethod : "salon"/);
  assert.match(mainSource, /paymentIntent: intent === "pix"/);
  // Sheet sobe como detalhes, fecha sem cancelar, reabre o mesmo Pix.
  assert.match(indexSource, /id="pixSheetModal"[^>]*role="dialog" aria-modal="true"/);
  assert.match(mainSource, /openPixSheet\(booking, apiResult, null/);
  assert.match(mainSource, /Fechar o sheet não cancela agendamento nem Pix/);
  assert.match(mainSource, /Reabrir Pix com desconto/);
  assert.match(styleSource, /#pixSheetModal \.pix-sheet-card \{[^}]*animation: detailsSheetRise/s);
  assert.match(styleSource, /prefers-reduced-motion/);
  // Não pago mantém reserva e valor cheio; nenhum cancelamento automático.
  assert.match(mainSource, /ficou como não pago/);
  assert.match(mainSource, /continua reservado pelo valor cheio/);
  assert.doesNotMatch(mainSource, /horário foi liberado|liberar o horário|cancelar o agendamento automaticamente/i);
  assert.match(mainSource, /pix-copy-text/);
  assert.match(mainSource, /setInterval\(pollStatus, 5000\)/);
  assert.doesNotMatch(mainSource, /checkout\.pagseguro|pagbank\.com\.br\/checkout/);
  assert.match(styleSource, /\.pix-copy\s*\{[^}]*min-height:\s*48px/s);
  // Escape no sheet usa o mesmo caminho do botão/backdrop (foco no
  // botão de reabrir), não o fechamento genérico de modal.
  assert.match(mainSource, /activeModalId === "pixSheetModal"\) closePixSheet\(\);/);
  // Hierarquia: oferta Pix visível => concluir secundário; sem oferta
  // (flag desligada/fora da revisão) => concluir primário de novo.
  assert.match(styleSource, /\.btn-secondary\s*\{/);
  assert.match(mainSource, /confirmBtn\?\.classList\.toggle\("btn-secondary", offerVisible\)/);
  assert.match(mainSource, /confirmBtn\?\.classList\.toggle\("btn-primary", !offerVisible\)/);
  // Reabrir após falha reaproveita e-mail/CPF só da memória da página,
  // sem auto-gerar e sem persistir PII.
  assert.match(mainSource, /options\.clientEmail = emailInput\.value\.trim\(\)/);
  assert.match(mainSource, /options\.clientTaxId = taxIdInput\.value\.replace/);
  assert.match(mainSource, /\.\.\.\(pixSheetState\?\.options \|\| \{\}\), autoGenerate: false/);
  assert.doesNotMatch(mainSource, /sessionStorage\.setItem\([^)]*(clientEmail|clientTaxId)/);
  assert.doesNotMatch(mainSource, /localStorage\.setItem\([^)]*(clientEmail|clientTaxId|pixCredentials)/);
});

test("Pix transparente: validação local de e-mail/CPF com dígito verificador e máscara", async () => {
  const mainSource = await readFile(new URL("../js/main.js", import.meta.url), "utf8");
  assert.match(mainSource, /function isValidPixEmail/);
  assert.match(mainSource, /function isValidPixCpf/);
  assert.match(mainSource, /\(sum \* 10\) % 11 % 10/);
  assert.match(mainSource, /Informe um e-mail válido para o pagamento antecipado/);
  assert.match(mainSource, /Informe um CPF válido para o pagamento antecipado/);
  assert.match(mainSource, /taxIdInput\.value = maskPixCpf\(taxIdInput\.value\)/);
  assert.match(mainSource, /maxlength="14"/);
  // Envio continua só com dígitos, sem a máscara.
  assert.match(mainSource, /replace\(\/\\D\/g, ""\)/);
});

test("Pix transparente: fallback da imagem do QR e restauração após reload sem dados sensíveis", async () => {
  const mainSource = await readFile(new URL("../js/main.js", import.meta.url), "utf8");
  assert.match(mainSource, /image\.onerror = \(\) => image\.classList\.add\("hidden"\)/);
  assert.match(mainSource, /sessionStorage\.setItem\(PIX_SESSION_KEY/);
  assert.match(mainSource, /restorePixPaymentSection\(\);/);
  // Sessão não some ao expirar: graça de 24h após o expiresAt.
  assert.match(mainSource, /PIX_SESSION_GRACE_MS = 24 \* 60 \* 60_000/);
  assert.match(mainSource, /expiresAtMs \+ PIX_SESSION_GRACE_MS <= Date\.now\(\)/);
  assert.match(mainSource, /clearPixSession\(\);/);
  const saveBlock = mainSource.slice(
    mainSource.indexOf("function savePixSession"),
    mainSource.indexOf("function clearPixSession")
  );
  assert.doesNotMatch(saveBlock, /clientTaxId|clientEmail|clientName|clientPhone|cpf/i);
});


// --- Cartão transparente (issue #58) ---
test("Cartão transparente: flag booleana (janela temporária de teste sandbox)", () => {
  // Idem Pix: padrão false, true só na janela de teste; backend é a trava.
  assert.equal(typeof CONFIG.CARD_TRANSPARENT_ENABLED, "boolean");
});

test("Cartão transparente: api busca chave pública e só envia cartão criptografado", async () => {
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (String(url).endsWith("/public-key")) {
      return { ok: true, status: 200, async json() { return { ok: true, publicKey: "chave-publica-teste" }; } };
    }
    return {
      ok: true,
      status: 201,
      async json() {
        return {
          ok: true,
          order: {
            orderId: "ORDE_22222222-3333-4444-8555-666666666666",
            status: "PAID",
            amountCents: 12350,
            installments: 1,
          },
        };
      },
    };
  };
  assert.equal(await fetchCardPublicKey(), "chave-publica-teste");
  const order = await createCardOrder({
    bookingEventId: "evento-58",
    procId: "volume-brasileiro",
    encryptedCard: "cartao-criptografado-teste",
    cardType: "CREDIT_CARD",
  });
  assert.equal(order.status, "PAID");
  assert.match(calls[0].url, /\/pagbank\/card\/public-key$/);
  assert.match(calls[1].url, /\/pagbank\/card\/orders$/);
  const sent = JSON.parse(calls[1].options.body);
  assert.equal(sent.encryptedCard, "cartao-criptografado-teste");
  assert.doesNotMatch(JSON.stringify(sent), /cardNumber|"cvv"|securityCode/);
  const status = await fetchCardOrderStatus(order.orderId);
  assert.equal(status.orderId, order.orderId);
  assert.match(calls[2].url, /\/pagbank\/card\/orders\/ORDE_/);
});

test("Cartão transparente: bottom sheet, PagBank.js, validação e estados sem dado bruto", async () => {
  const [mainSource, styleSource, indexSource] = await Promise.all([
    readFile(new URL("../js/main.js", import.meta.url), "utf8"),
    readFile(new URL("../styles.css", import.meta.url), "utf8"),
    readFile(new URL("../index.html", import.meta.url), "utf8"),
  ]);
  assert.match(indexSource, /id="payCardBtn"[^>]*>Pagar antecipado com cartão/);
  assert.match(indexSource, /id="cardSheetModal"[^>]*role="dialog" aria-modal="true"/);
  assert.match(mainSource, /Pagar antecipado com cartão · /);
  assert.match(mainSource, /handleBookingSubmit\(event, "card"\)/);
  assert.match(mainSource, /"card_advance"/);
  assert.match(mainSource, /openCardSheet\(booking, apiResult, null/);
  assert.match(mainSource, /Fechar o sheet não cancela agendamento nem pagamento/);
  assert.match(styleSource, /#cardSheetModal \.pix-sheet-card \{[^}]*animation: detailsSheetRise/s);
  // Criptografia no navegador via PagBank.js com chave pública.
  assert.match(mainSource, /assets\.pagseguro\.com\.br\/checkout-sdk-js\/rc\/dist\/browser\/pagseguro\.min\.js/);
  assert.match(mainSource, /pagbank\.encryptCard\(\{/);
  assert.match(mainSource, /fetchCardPublicKey\(\)/);
  assert.match(mainSource, /encryptedCard: encrypted\.encryptedCard/);
  // Validação local: Luhn, validade, CVV, máscaras; campos limpos após uso.
  assert.match(mainSource, /function isValidCardNumber/);
  assert.match(mainSource, /function parseCardExpiry/);
  assert.match(mainSource, /maskCardNumber/);
  assert.match(mainSource, /clearSensitiveFields\(\)/);
  assert.match(mainSource, /autocomplete="cc-number"/);
  assert.match(mainSource, /autocomplete="cc-csc"/);
  // Estados: aprovado, recusado com nova tentativa, IN_ANALYSIS aguardando.
  assert.match(mainSource, /Pagamento com cartão confirmado com desconto/);
  assert.match(mainSource, /Tentar outro cartão/);
  assert.match(mainSource, /Pagamento em análise pelo banco emissor/);
  // Reload IN_ANALYSIS->DECLINED: sem eventId/campos, botão não reaparece.
  assert.match(mainSource, /payBtn\.classList\.toggle\("hidden", paid \|\| !apiResult\?\.eventId\)/);
  assert.match(mainSource, /continua reservado pelo valor cheio/);
  // Nada de cartão persistido; sessão só guarda estado IN_ANALYSIS.
  assert.doesNotMatch(mainSource, /(localStorage|sessionStorage)\.setItem\([^)]*(cardNumber|cvv|encryptedCard)/i);
  const saveBlock = mainSource.slice(
    mainSource.indexOf("function saveCardSession"),
    mainSource.indexOf("function clearCardSession")
  );
  assert.doesNotMatch(saveBlock, /encrypted|clientTaxId|clientEmail|cpf/i);
  // Escape fecha pelo mesmo caminho do botão/backdrop.
  assert.match(mainSource, /activeModalId === "cardSheetModal"\) closeCardSheet\(\);/);
});

test("pagamento confirmado mostra sucesso animado no sheet (Pix e cartão)", async () => {
  const mainSource = await readFile(new URL("../js/main.js", import.meta.url), "utf8");
  const styleSource = await readFile(new URL("../styles.css", import.meta.url), "utf8");
  // Polling detecta PAID e o finish pago exibe o painel de sucesso,
  // escondendo QR/campos: estado final inequívoco, não só texto pequeno.
  assert.match(mainSource, /function showPaymentSuccess/);
  assert.match(mainSource, /title: "Pix recebido com sucesso"/);
  assert.match(mainSource, /title: "Pagamento aprovado"/);
  assert.match(mainSource, /section\.querySelector\("\.pix-qr"\)\?\.classList\.add\("hidden"\)/);
  assert.match(mainSource, /amountFormatted: order\?\.amountFormatted/);
  assert.match(mainSource, /amountFormatted: currentOrder\?\.amountFormatted/);
  // Círculo/check verdes subindo, sem animação para quem reduz movimento.
  assert.match(styleSource, /\.payment-success \{[^}]*animation: paymentSuccessRise/s);
  assert.match(styleSource, /@keyframes paymentSuccessRise/);
  assert.match(styleSource, /prefers-reduced-motion: reduce\) \{\s*\.payment-success,/s);
});

test("Pix expirado dentro da graça restaura consultando status antes do QR; PAID mostra sucesso sem QR", async () => {
  const mainSource = await readFile(new URL("../js/main.js", import.meta.url), "utf8");

  // loadPixSession mantém sessão vencida dentro da graça (inclusive
  // marcada EXPIRED): quem decide o estado é o backend, não o relógio.
  const loadBlock = mainSource.slice(
    mainSource.indexOf("function loadPixSession"),
    mainSource.indexOf("function restorePixPaymentSection")
  );
  assert.match(loadBlock, /expiresAtMs \+ PIX_SESSION_GRACE_MS <= Date\.now\(\)/);
  assert.doesNotMatch(loadBlock, /"PAID", "EXPIRED"/);
  assert.doesNotMatch(loadBlock, /expiresAtMs <= Date\.now\(\)/);

  // Expirar no sheet não apaga a sessão: finish guarda EXPIRED para
  // reabrir/reload reconsultar; pago continua limpando.
  assert.match(mainSource, /keepSession && order\?\.orderId/);
  assert.match(mainSource, /savePixSession\(\{ \.\.\.order, status: "EXPIRED" \}, booking\)/);
  assert.match(mainSource, /keepSession: true/);

  // Restauração já vencida: consulta em segundo plano, sem abrir QR;
  // PAID vira painel de sucesso + nota paga, senão nota não pago com
  // botão de verificar.
  const restoreBlock = mainSource.slice(
    mainSource.indexOf("function restorePixPaymentSection"),
    mainSource.indexOf("function setupPixPaymentSection")
  );
  assert.match(restoreBlock, /fetchPixOrderStatus\(saved\.orderId, saved\.provider\)/);
  assert.match(restoreBlock, /updated\.status === "PAID"/);
  assert.match(restoreBlock, /showPaymentSuccess\(card, \{/);
  assert.match(restoreBlock, /title: "Pix recebido com sucesso"/);
  assert.match(restoreBlock, /Pix não pago/);
  assert.match(restoreBlock, /Verificar se o Pix foi pago/);
  assert.doesNotMatch(restoreBlock, /showOrderQr/);

  // Sheet restaurado/reaberto consulta antes de mostrar o QR: o ramo
  // restoredOrder não chama showOrderQr, só pollStatus.
  const restoredBranch = mainSource.slice(
    mainSource.indexOf('statusEl.textContent = "Consultando o status do pagamento Pix…"'),
    mainSource.indexOf("} else if (options.autoGenerate)")
  );
  assert.match(restoredBranch, /void pollStatus\(\);/);
  assert.doesNotMatch(restoredBranch, /showOrderQr/);

  // pollStatus: PAID sucesso sem QR, EXPIRED não pago sem QR e com
  // sessão guardada; QR só no WAITING dentro do prazo.
  const pollBlock = mainSource.slice(
    mainSource.indexOf("const pollStatus = () => {"),
    mainSource.indexOf("const taxIdInput")
  );
  assert.match(pollBlock, /updated\.status === "PAID"[\s\S]*finish\([^)]*, true\)/);
  assert.match(pollBlock, /updated\.status === "EXPIRED" \|\| locallyExpired[\s\S]*keepSession: true/);
  assert.match(pollBlock, /Só mostra o QR depois de confirmar[\s\S]*showOrderQr\(order\)/);

  // Nota de não pago mantém botão de verificar (não some ao expirar).
  assert.match(mainSource, /button\.textContent = "Verificar se o Pix foi pago"/);

  // Restauração reflete o status atualizado na UI: PAID salvo mostra
  // sucesso de imediato sem QR/fetch; consulta vencida atualiza todos
  // os textos e guarda a sessão como EXPIRED; WAITING no polling
  // atualiza a sessão salva com status/expiração frescos.
  assert.match(restoreBlock, /saved\.status === "PAID"[\s\S]*showPaymentSuccess\(card/);
  assert.match(restoreBlock, /statusText\.textContent =[\s\S]*já foi confirmado/);
  assert.match(restoreBlock, /savePixSession\(\{[\s\S]*status: "EXPIRED"/);
  assert.match(restoreBlock, /\["DECLINED", "CANCELED"\]\.includes\(updated\.status\)/);
  assert.match(pollBlock, /savePixSession\(order, booking\);[\s\S]*showOrderQr\(order\)/);

  // Cartão: mesmo cuidado mínimo ao restaurar IN_ANALYSIS.
  assert.match(mainSource, /Consultando o status do pagamento com cartão…/);
});

// --- Catálogo dinâmico (issue #67) ---
import { applyRemoteCatalog } from "../js/data.js";
import { fetchCatalog } from "../js/api.js";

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

test("frontend fetchCatalog retorna null em falha e mantém o estático", async () => {
  globalThis.fetch = async () => { throw new Error("rede fora"); };
  assert.equal(await fetchCatalog(), null);
  globalThis.fetch = async () => ({ ok: true, status: 200, async json() { return { procedures: [{ id: "volume-brasileiro", price: 120 }] }; } });
  const remote = await fetchCatalog();
  assert.equal(remote[0].price, 120);
});

// --- Google Pay (issue #49, slice sandbox) ---
test("Google Pay: flag desligada, gateway pagbank confirmado e IDs vazios (fail-closed)", () => {
  assert.equal(CONFIG.GOOGLE_PAY_ENABLED, false);
  assert.equal(CONFIG.GOOGLE_PAY_MERCHANT_ID, "");
  // Gateway doméstico confirmado na tabela oficial da Google Pay API;
  // sozinho ele não habilita nada: flag desligada e IDs vazios mantêm
  // o botão oculto (fail-closed).
  assert.equal(CONFIG.GOOGLE_PAY_GATEWAY, "pagbank");
  assert.equal(CONFIG.GOOGLE_PAY_GATEWAY_MERCHANT_ID, "");
});

test("Google Pay: api cria e consulta pedido na nossa página, sem redirect", async () => {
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
            orderId: "ORDE_33333333-4444-4555-8666-777777777777",
            status: "PAID",
            amountCents: 12350,
            walletType: "GOOGLE_PAY",
          },
        };
      },
    };
  };
  const order = await createGooglePayOrder({
    bookingEventId: "evento-49",
    procId: "volume-brasileiro",
    credential: "credencial-google-pay-teste",
  });
  assert.equal(order.status, "PAID");
  assert.match(calls[0].url, /\/pagbank\/google-pay\/orders$/);
  const sent = JSON.parse(calls[0].options.body);
  assert.equal(sent.credential, "credencial-google-pay-teste");
  assert.doesNotMatch(JSON.stringify(sent), /cardNumber|"cvv"|securityCode/);
  const status = await fetchGooglePayOrderStatus(order.orderId);
  assert.equal(status.orderId, order.orderId);
  assert.match(calls[1].url, /\/pagbank\/google-pay\/orders\/ORDE_/);
});

test("Google Pay: botão oficial em TEST, isReadyToPay, sheet e credencial nunca persistida", async () => {
  const [mainSource, styleSource, indexSource] = await Promise.all([
    readFile(new URL("../js/main.js", import.meta.url), "utf8"),
    readFile(new URL("../styles.css", import.meta.url), "utf8"),
    readFile(new URL("../index.html", import.meta.url), "utf8"),
  ]);
  assert.match(indexSource, /id="payGooglePayBtn"[^>]*>Pagar antecipado com Google Pay/);
  assert.match(indexSource, /id="googlePaySheetModal"[^>]*role="dialog" aria-modal="true"/);
  assert.match(mainSource, /Pagar antecipado com Google Pay · /);
  assert.match(mainSource, /handleBookingSubmit\(event, "google_pay"\)/);
  assert.match(mainSource, /"google_pay_advance"/);
  assert.match(mainSource, /openGooglePaySheet\(booking, apiResult, null/);
  assert.match(mainSource, /Fechar o sheet não cancela agendamento nem pagamento/);
  assert.match(styleSource, /#googlePaySheetModal \.pix-sheet-card \{[^}]*animation: detailsSheetRise/s);
  // Ambiente TEST neste slice; nunca PRODUCTION hardcoded.
  assert.match(mainSource, /const GOOGLE_PAY_ENVIRONMENT = "TEST";/);
  assert.doesNotMatch(mainSource, /environment:\s*"PRODUCTION"/);
  // pay.js oficial, botão oficial e isReadyToPay antes de exibir.
  assert.match(mainSource, /https:\/\/pay\.google\.com\/gp\/p\/js\/pay\.js/);
  assert.match(mainSource, /isReadyToPay\(googlePayBaseRequest\(\)\)/);
  assert.match(mainSource, /\.createButton\(\{/);
  assert.match(mainSource, /loadPaymentData\(\{/);
  assert.match(mainSource, /tokenizationSpecification: \{/);
  assert.match(mainSource, /type: "PAYMENT_GATEWAY"/);
  // Configuração completa é obrigatória; parâmetros vêm do CONFIG.
  assert.match(mainSource, /function isGooglePayConfigured\(\)/);
  assert.match(mainSource, /CONFIG\.GOOGLE_PAY_GATEWAY_MERCHANT_ID/);
  assert.doesNotMatch(mainSource, /pagsegurointernational/i);
  // Estados: aprovado, recusado, em análise; sucesso animado.
  assert.match(mainSource, /title: "Google Pay aprovado"/);
  assert.match(mainSource, /Pagamento com Google Pay confirmado com desconto/);
  assert.match(mainSource, /continua reservado pelo valor cheio/);
  // Credencial nunca persistida/logada; sessão só guarda estado pendente.
  assert.doesNotMatch(mainSource, /(localStorage|sessionStorage)\.setItem\([^)]*credential/i);
  assert.doesNotMatch(mainSource, /console\.(log|error|warn)\([^)]*credential/);
  const saveBlock = mainSource.slice(
    mainSource.indexOf("function saveGooglePaySession"),
    mainSource.indexOf("function clearGooglePaySession")
  );
  assert.doesNotMatch(saveBlock, /credential|clientTaxId|clientEmail|cpf/i);
  // Escape fecha pelo mesmo caminho do botão/backdrop.
  assert.match(mainSource, /activeModalId === "googlePaySheetModal"\) closeGooglePaySheet\(\);/);
});

test("Google Pay: oferta só menciona o método após isReadyToPay e totalPrice usa centavos inteiros", async () => {
  const mainSource = await readFile(new URL("../js/main.js", import.meta.url), "utf8");
  const renderBlock = mainSource.slice(
    mainSource.indexOf("function renderPixOffer"),
    mainSource.indexOf("function renderLastBooking")
  );
  // Card/texto/botão dependem do estado resolvido, não só da config.
  assert.match(renderBlock, /const googlePayVisible = googlePayConfigured && googlePayReadyState === true;/);
  assert.match(renderBlock, /offerVisible = \(pixEnabled \|\| cardEnabled \|\| googlePayVisible\)/);
  assert.match(renderBlock, /googlePayVisible \? "Google Pay" : null/);
  assert.doesNotMatch(renderBlock, /googlePayConfigured \? "Google Pay"/);
  // Três métodos com vírgula: "Pix, cartão ou Google Pay".
  assert.match(renderBlock, /methodNames\.slice\(0, -1\)\.join\(", "\)/);
  // Re-render quando o isReadyToPay resolve.
  assert.match(renderBlock, /checkGooglePayReady\(\)\.then\(\(\) => \{\s*if \(bookingReviewStage\) renderPixOffer\(state\.selectedProc\);/);
  // totalPrice derivado de centavos inteiros (mesma fórmula do backend).
  assert.match(mainSource, /totalPrice: discounted\.toFixed\(2\)/);
  assert.match(mainSource, /const discounted = discountedAmountCents\(booking\.proc\.price\) \/ 100;/);
  const helper = mainSource.match(
    /function discountedAmountCents\(price\) \{([\s\S]*?)\n\}/
  );
  assert.ok(helper, "discountedAmountCents presente");
  const discountedAmountCents = new Function("CONFIG", "price", helper[1]);
  const config = { PIX_DISCOUNT_PERCENT: 5 };
  assert.equal(discountedAmountCents(config, 130), 12350);
  assert.equal(discountedAmountCents(config, 10.10), 960); // 959,5 -> 960, igual ao backend
  assert.equal((discountedAmountCents(config, 10.10) / 100).toFixed(2), "9.60");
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
  }, "mercadopago");
  assert.equal(order.provider, "mercadopago");
  assert.match(calls[0].url, /\/mercadopago\/pix\/orders$/);
  const status = await fetchPixOrderStatus(order.orderId, "mercadopago");
  assert.equal(status.orderId, order.orderId);
  assert.match(calls[1].url, /\/mercadopago\/pix\/orders\/ORDTST/);
  // Padrão continua PagBank.
  await createPixOrder({ bookingEventId: "evento-57" });
  assert.match(calls[2].url, /\/pagbank\/pix\/orders$/);
});

test("Mercado Pago: um único fluxo Pix, prioridade ao Mercado Pago e sessão com provedor", async () => {
  const mainSource = await readFile(new URL("../js/main.js", import.meta.url), "utf8");
  assert.match(mainSource, /function pixProvider\(\)/);
  assert.match(mainSource, /if \(CONFIG\.MERCADOPAGO_PIX_ENABLED\) return "mercadopago";/);
  assert.match(mainSource, /"mercadopago_pix_advance"/);
  assert.match(mainSource, /provider: order\.provider \|\| pixProvider\(\)/);
  assert.doesNotMatch(mainSource, /mercadopago\.com\.br\/.*ticket/);
});
