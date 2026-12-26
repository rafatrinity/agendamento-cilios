import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { BASE_SLOTS, PROCEDURES, getUpcomingDays } from "../js/data.js";
import {
  getShortestAvailableDurationMin,
  findNextAvailableSlot,
  formatHomeDayLabel,
  getCheapestMaintenancePrice
} from "../js/home-v1.js";

test("findNextAvailableSlot respeita antecedência de 1h e menor duração disponível", async () => {
  // Sábado 2026-12-19 às 13:45 BRT: 14:00 está dentro de 1h, 16:00 livre
  const nowMs = Date.parse("2026-12-19T13:45:00-03:00");
  const days = getUpcomingDays(5, new Date(nowMs));
  const calls = [];

  const result = await findNextAvailableSlot({
    days,
    slots: BASE_SLOTS,
    nowMs,
    minDurationMin: getShortestAvailableDurationMin(),
    getBusyIntervals: async (dateIso) => {
      calls.push(dateIso);
      return [];
    }
  });

  assert.equal(result.status, "found");
  assert.equal(result.slot.dateIso, "2026-12-19");
  assert.equal(result.slot.time, "16:00");
  assert.equal(result.slot.isToday, true);
  assert.equal(result.slot.label, "Hoje, 16:00");
  assert.deepEqual(calls, ["2026-12-19"]);
});

test("findNextAvailableSlot considera conflito parcial dentro da menor duração disponível", async () => {
  const nowMs = Date.parse("2026-12-19T11:00:00-03:00");
  const days = getUpcomingDays(5, new Date(nowMs));

  const result = await findNextAvailableSlot({
    days,
    slots: BASE_SLOTS,
    nowMs,
    getBusyIntervals: async (dateIso) => {
      if (dateIso === "2026-12-19") {
        return [
          {
            start: "2026-12-19T12:15:00-03:00",
            end: "2026-12-19T12:30:00-03:00"
          }
        ];
      }
      return [];
    }
  });

  assert.equal(result.status, "found");
  assert.equal(result.slot.dateIso, "2026-12-19");
  assert.equal(result.slot.time, "14:00");
  assert.equal(result.slot.label, "Hoje, 14:00");
});

test("findNextAvailableSlot pula domingo fechado e avança para o próximo dia real", async () => {
  // Sábado 2026-12-19 às 17:30 BRT: 18:00 está dentro de 1h de antecedência
  const nowMs = Date.parse("2026-12-19T17:30:00-03:00");
  const days = getUpcomingDays(5, new Date(nowMs));
  const calls = [];

  const result = await findNextAvailableSlot({
    days,
    slots: BASE_SLOTS,
    nowMs,
    getBusyIntervals: async (dateIso) => {
      calls.push(dateIso);
      return [];
    }
  });

  assert.equal(result.status, "found");
  assert.equal(result.slot.dateIso, "2026-12-21");
  assert.equal(result.slot.time, "08:00");
  assert.equal(result.slot.isToday, false);
  assert.match(result.slot.label, /^Seg 21\/12, 08:00$/i);
  // Não consulta sábado (sem slots elegíveis) nem domingo (fechado)
  assert.deepEqual(calls, ["2026-12-21"]);
});

test("findNextAvailableSlot exibe 'Amanhã' quando o próximo dia civil é livre", async () => {
  // Segunda 2026-12-21 às 18:30 BRT: sem slots hoje, próxima é terça 22/12
  const nowMs = Date.parse("2026-12-21T18:30:00-03:00");
  const days = getUpcomingDays(5, new Date(nowMs));

  const result = await findNextAvailableSlot({
    days,
    slots: BASE_SLOTS,
    nowMs,
    getBusyIntervals: async () => []
  });

  assert.equal(result.status, "found");
  assert.equal(result.slot.dateIso, "2026-12-22");
  assert.equal(result.slot.label, "Amanhã, 08:00");
});

test("findNextAvailableSlot não inventa horário quando a API falha ou retorna nulo", async () => {
  const nowMs = Date.parse("2026-12-19T08:00:00-03:00");
  const days = getUpcomingDays(5, new Date(nowMs));

  const rejected = await findNextAvailableSlot({
    days,
    slots: BASE_SLOTS,
    nowMs,
    getBusyIntervals: async () => {
      throw new Error("network down");
    }
  });
  assert.deepEqual(rejected, { status: "unavailable", slot: null });

  const nullResp = await findNextAvailableSlot({
    days,
    slots: BASE_SLOTS,
    nowMs,
    getBusyIntervals: async () => null
  });
  assert.deepEqual(nullResp, { status: "unavailable", slot: null });
});

test("findNextAvailableSlot retorna empty quando todos os dias verificados estão lotados", async () => {
  const nowMs = Date.parse("2026-12-21T08:00:00-03:00");
  const days = getUpcomingDays(3, new Date(nowMs));

  const result = await findNextAvailableSlot({
    days,
    slots: BASE_SLOTS,
    nowMs,
    maxDays: 2,
    getBusyIntervals: async (dateIso) => [
      {
        start: `${dateIso}T08:00:00-03:00`,
        end: `${dateIso}T20:00:00-03:00`
      }
    ]
  });

  assert.deepEqual(result, { status: "empty", slot: null });
});

test("formatHomeDayLabel usa data civil de America/Sao_Paulo", () => {
  // 2026-12-20T01:30:00Z = 2026-12-19 22:30 BRT
  const nowMs = Date.parse("2026-12-20T01:30:00Z");
  assert.deepEqual(formatHomeDayLabel("2026-12-19", null, nowMs), {
    dayLabel: "Hoje",
    isToday: true
  });
  assert.deepEqual(formatHomeDayLabel("2026-12-20", null, nowMs), {
    dayLabel: "Amanhã",
    isToday: false
  });
});

test("getCheapestMaintenancePrice usa catálogo disponível e ignora indisponíveis/bloqueados", () => {
  assert.equal(getCheapestMaintenancePrice(PROCEDURES), 100);

  const nowMs = Date.parse("2026-12-19T11:00:00-03:00");
  const custom = [
    { id: "m1", category: "manutencao", available: false, price: 50 },
    { id: "m2", category: "manutencao", available: true, price: 60, blockedUntil: "2026-12-25T00:00:00.000Z" },
    { id: "m3", category: "manutencao", available: true, price: 110 },
    { id: "m4", category: "manutencao", available: true, price: 90, blockedUntil: "2026-12-01T00:00:00.000Z" },
    { id: "p1", category: "natural", available: true, price: 40 }
  ];
  assert.equal(getCheapestMaintenancePrice(custom, nowMs), 90);
  assert.equal(getCheapestMaintenancePrice([{ id: "m1", category: "manutencao", available: false, price: 100 }], nowMs), null);
});

test("contratos de index.html, js/auth.js e css/home-v1.css seguem as decisões das issues #114 e #121", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const auth = await readFile(new URL("../js/auth.js", import.meta.url), "utf8");
  const css = await readFile(new URL("../css/home-v1.css", import.meta.url), "utf8");

  // Copy e sem dados inventados
  assert.match(html, /sem senha · confirmação no WhatsApp/i);
  assert.doesNotMatch(html, /sem cadastro/i);
  assert.doesNotMatch(html, /Hoje,\s*15:30/i);
  assert.doesNotMatch(html, /R\$\s*100\s*·\s*manutenção/i);
  assert.doesNotMatch(html, /ver comentário original/i);
  assert.match(html, /css\/home-v1\.css/);
  assert.match(html, /js\/home-v1\.js/);
  assert.match(html, /images\/volume-brasileiro-400\.webp/);
  assert.match(html, /width="1152" height="864"/);
  assert.match(html, /display=swap/);

  // Auth sem login persistente; o header reflete o estado da sessão:
  // após o login, G + primeiro nome; sem login, "Entrar" (#235)
  assert.doesNotMatch(auth, /localStorage|sessionStorage/);
  assert.match(auth, /headerLabel\.textContent\s*=\s*firstName \|\| "Entrar"/);
  assert.match(auth, /setAttribute\("data-signed-in", "true"\)/);
  assert.match(auth, /getElementById\("clientEmail"\)/);

  // Tokens visuais e acessibilidade
  assert.match(css, /#C9973F/i);
  assert.match(css, /translate\(12px,\s*12px\)/);
  assert.match(css, /width:\s*190px/);
  assert.match(css, /height:\s*64px/);
  assert.match(css, /height:\s*56px/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /rgba\(217,\s*164,\s*65,\s*0\.22\)/);
});


test('revisão cruzada: barra some na consultoria e catálogo tem catch', async () => {
  const css = await readFile(new URL('../css/home-v1.css', import.meta.url), 'utf8');
  const js = await readFile(new URL('../js/home-v1.js', import.meta.url), 'utf8');
  assert.match(css, /body:has\(#consultPanel:not\(\.hidden\)\) \.home-mobile-bar/);
  assert.match(js, /fetchCatalog\(\)[\s\S]*?\.catch\(\(\) =>/);
});


test('janela de 45 min respeita menor duração disponível e Remoção de 30', async () => {
  assert.equal(getShortestAvailableDurationMin(), 30);
  assert.equal(getShortestAvailableDurationMin([
    { available: true, durationMin: 30 },
    { available: true, durationMin: 60 },
    { available: false, durationMin: 15 }
  ]), 60 - 30);
  const nowMs = Date.parse('2026-12-19T11:00:00-03:00');
  const result = await findNextAvailableSlot({
    days: getUpcomingDays(5, new Date(nowMs)),
    slots: BASE_SLOTS,
    nowMs,
    minDurationMin: 60,
    getBusyIntervals: async (dateIso) => dateIso === '2026-12-19' ? [
      { start: '2026-12-19T12:00:00-03:00', end: '2026-12-19T14:00:00-03:00' },
      { start: '2026-12-19T14:45:00-03:00', end: '2026-12-19T16:00:00-03:00' }
    ] : []
  });
  assert.equal(result.slot.time, '16:00');
});


test("issue #185: home termina no catálogo e mantém apenas a consultoria independente", async () => {
  const [index, homolog, homeCss, catalogCss, mainJs] = await Promise.all([
    readFile(new URL("../index.html", import.meta.url), "utf8"),
    readFile(new URL("../homologacao.html", import.meta.url), "utf8"),
    readFile(new URL("../css/home-v1.css", import.meta.url), "utf8"),
    readFile(new URL("../css/catalog-v1.css", import.meta.url), "utf8"),
    readFile(new URL("../js/main.js", import.meta.url), "utf8"),
  ]);

  for (const html of [index, homolog]) {
    assert.match(html, /id="procedureGrid" class="catalog-v1-grid"/);
    assert.doesNotMatch(html, /A experiência Atelier|experience-section|experience-v1|id="avaliacoes"|id="estudio"/i);
    assert.doesNotMatch(html, /href="#avaliacoes"|href="#estudio"/);
    assert.doesNotMatch(html, /<footer\b/i);
    assert.match(html, /id="consultFloatingBtn"/);
    assert.match(html, /id="consultPanel"/);
  }

  assert.doesNotMatch(homeCss, /experience-section|experience-v1/);
  assert.match(catalogCss, /\.catalog-v1\s*\{[^}]*padding-bottom:\s*calc\(112px \+ env\(safe-area-inset-bottom\)\)/s);
  assert.match(catalogCss, /body:has\(\.catalog-bottom-bar\.hidden\) \.catalog-v1\s*\{[^}]*padding-bottom:\s*calc\(var\(--v1-mobile-bar-h\) \+ env\(safe-area-inset-bottom, 0px\)\)/s);
  assert.doesNotMatch(homeCss, /^body\s*\{[^}]*padding-bottom:/m);
  assert.match(mainJs, /consultFloatingBtn/);
  assert.match(mainJs, /consultPanel/);
});


test("issue #195: busca compartilhada mantém bloqueios locais da agenda sem alterar o contrato da Home", async () => {
  const { findNextAvailableSlot: search } = await import("../js/availability.js");
  const nowMs = Date.parse("2026-12-19T11:00:00-03:00");
  const days = getUpcomingDays(5, new Date(nowMs));
  const localConflict = await search({
    days,
    slots: BASE_SLOTS,
    durationMin: 60,
    nowMs,
    localBookings: [{ dateIso: "2026-12-19", time: "12:00" }],
    getBusyIntervals: async () => []
  });
  assert.equal(localConflict.status, "found");
  assert.notEqual(localConflict.slot.time, "12:00");

  const homeResult = await findNextAvailableSlot({
    days,
    slots: BASE_SLOTS,
    nowMs,
    getBusyIntervals: async () => []
  });
  assert.equal(homeResult.status, "found");
  assert.equal(homeResult.slot.dateIso, "2026-12-19");
  assert.equal(homeResult.slot.time, "12:00");
  assert.equal(homeResult.slot.label, "Hoje, 12:00");
});
