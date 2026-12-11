import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import {
  fetchProBusyIntervals,
  hasBusyOverlap,
  syncToGoogleCalendarAPI,
} from "../js/api.js";
import { state } from "../js/state.js";
import { maskPhone } from "../js/ui.js";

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
    clientEmail: "",
    notificationPreference: "whatsapp",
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

test("troca de canal revalida telefone e e-mail já tocados", async () => {
  const mainSource = await readFile(new URL("../js/main.js", import.meta.url), "utf8");
  const updateFields = mainSource.match(
    /function updateNotificationFields\(\) \{([\s\S]*?)\n\}\n\nfunction renderLastBooking/
  )?.[1] || "";

  assert.match(updateFields, /\["clientPhone", "clientEmail"\]/);
  assert.match(updateFields, /dataset\.touched === "true"/);
  assert.match(updateFields, /validateContactField\(fieldName\)/);
});
