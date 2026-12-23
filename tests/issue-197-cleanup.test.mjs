import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("issue #197: remove referências DOM e seletores V1 órfãos", async () => {
  const [main, catalogCss, scheduleCss] = await Promise.all([
    read("../js/main.js"),
    read("../css/catalog-v1.css"),
    read("../css/schedule-v1.css")
  ]);

  assert.doesNotMatch(main, /cancelModalBtn|meusAgendamentos/);
  assert.match(main, /function getClientBookingSection\(\)\s*\{\s*return document\.getElementById\("seuAgendamento"\);\s*\}/);
  assert.doesNotMatch(catalogCss, /\.catalog-v1-actions|\.catalog-v1-waitlist-btn/);
  assert.doesNotMatch(scheduleCss, /\.intake-fieldset/);
});

test("issue #197: restringe exports de home-v1 aos contratos usados externamente", async () => {
  const home = await read("../js/home-v1.js");

  for (const name of [
    "MAX_NEXT_SLOT_DAYS_CHECKED",
    "applyNextSlotCardState",
    "initHomeV1",
    "updateBottomBarPrice"
  ]) {
    assert.doesNotMatch(home, new RegExp("\\bexport\\s+(?:const|function)\\s+" + name + "\\b"));
  }

  assert.match(home, /function updateBottomBarPrice\(/);
  assert.match(home, /function applyNextSlotCardState\(/);
  assert.match(home, /function initHomeV1\(/);
  assert.match(home, /updateBottomBarPrice\(PROCEDURES\)/);
  assert.match(home, /void refreshHomeNextSlotCard\(\)/);
  assert.match(home, /applyNextSlotCardState\(result\)/);
});
