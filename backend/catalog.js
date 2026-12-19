"use strict";

// Catálogo dinâmico (issue #67, épica #66): fonte de verdade no Firestore
// para preços, promoção e disponibilidade, para a profissional poder
// alterar pelo WhatsApp (#68/#69) sem deploy. Coleção `catalog`, um
// documento por procedimento (documentId = id do procedimento).
//
// Segurança do fluxo gratuito: qualquer falha do Firestore (sem projeto,
// rede, documento inválido) cai para o último catálogo conhecido ou para
// o catálogo estático embutido abaixo (seed do PR #63). Agendamento nunca
// quebra por causa do catálogo; preço já agendado fica no snapshot do
// evento (descrição/resposta), não é recalculado depois.

const STATIC_CATALOG = Object.freeze([
  { id: "volume-brasileiro", name: "Volume Brasileiro", category: "natural", badge: "Favorito", price: 130, originalPrice: 180, available: true, blockedUntil: null, durationMin: 120, durationLabel: "2h00", description: "Fios em formato Y que entregam preenchimento leve, maciez e excelente retenção.", image: "images/volume-brasileiro.jpg", sortOrder: 1 },
  { id: "volume-russo", name: "Volume Russo", category: "volume", badge: "Máximo Volume", price: 180, originalPrice: 230, available: true, blockedUntil: null, durationMin: 150, durationLabel: "2h30", description: "Fans artesanais de alta densidade para cílios encorpados, linha bem definida e visual glamouroso.", image: "images/volume-russo.jpg", sortOrder: 2 },
  { id: "remocao", name: "Remoção", category: "remocao", badge: "Remoção", price: 30, originalPrice: null, available: true, blockedUntil: null, durationMin: 30, durationLabel: "0h30", description: "Remoção cuidadosa dos fios com produto específico para preservar a saúde dos seus cílios naturais.", image: "data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 320 240' fill='none'%3E%3Crect width='320' height='240' fill='%23F2ECE4'/%3E%3Cpath d='M92 126c22-26 48-39 68-39s46 13 68 39' stroke='%238C4F40' stroke-width='5' stroke-linecap='round'/%3E%3Cpath d='M118 124l-10-16M142 111l-5-18M168 109l2-19M194 116l10-17M214 128l14-12' stroke='%239E7B4F' stroke-width='3.5' stroke-linecap='round'/%3E%3Cpath d='M120 156h80' stroke='%23A66353' stroke-width='3' stroke-linecap='round' opacity='0.65'/%3E%3C/svg%3E", sortOrder: 3 },
  { id: "fio-a-fio", name: "Fio a Fio Clássico", category: "natural", badge: "Mais Natural", price: 150, originalPrice: null, available: false, blockedUntil: null, durationMin: 90, durationLabel: "1h30", description: "Um fio sintético ultrafino aplicado sobre cada fio natural. Efeito rímel elegante para o dia a dia.", image: "images/fio-a-fio-classico.jpg", sortOrder: 4 },
  { id: "volume-egipcio", name: "Volume Egípcio", category: "volume", badge: "Efeito Pluma", price: 200, originalPrice: null, available: false, blockedUntil: null, durationMin: 120, durationLabel: "2h00", description: "Fios tecnológicos em W (3D) para um olhar marcante, texturizado e com acabamento aveludado.", image: "images/volume-egipcio.jpg", sortOrder: 5 },
  { id: "manutencao-brasileiro", name: "Manutenção Volume Brasileiro", category: "manutencao", badge: "Retoque", price: 100, originalPrice: 120, available: true, blockedUntil: null, durationMin: 60, durationLabel: "1h00", description: "Retoque para preencher as falhas do ciclo natural e preservar a maciez e a definição em Y.", image: "images/volume-brasileiro.jpg", sortOrder: 6 },
  { id: "manutencao-russo", name: "Manutenção Volume Russo", category: "manutencao", badge: "Retoque", price: 130, originalPrice: 150, available: true, blockedUntil: null, durationMin: 90, durationLabel: "1h30", description: "Reposição dos fans artesanais para recuperar a densidade e o volume marcante.", image: "images/volume-russo.jpg", sortOrder: 7 },
  { id: "manutencao-fio-a-fio", name: "Manutenção Fio a Fio", category: "manutencao", badge: "Retoque", price: 100, originalPrice: null, available: false, blockedUntil: null, durationMin: 60, durationLabel: "1h00", description: "Reposição dos fios que caíram naturalmente, mantendo o efeito clássico alinhado.", image: "images/fio-a-fio-classico.jpg", sortOrder: 8 },
  { id: "manutencao-egipcio", name: "Manutenção Volume Egípcio", category: "manutencao", badge: "Retoque", price: 135, originalPrice: null, available: false, blockedUntil: null, durationMin: 75, durationLabel: "1h15", description: "Manutenção dos fios em W (3D) para devolver a textura leve e o efeito pluma sem refazer do zero.", image: "images/volume-egipcio.jpg", sortOrder: 9 },
].map((item) => Object.freeze(item)));

const STATIC_BY_ID = new Map(STATIC_CATALOG.map((item) => [item.id, item]));

function sanePrice(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 && number <= 100000 ? number : fallback;
}

// Mescla um documento do Firestore sobre o estático do mesmo id. Campo
// inválido nunca derruba o catálogo: volta o valor estático daquele campo.
// Id desconhecido é ignorado (procedimento novo exige código/apresentação).
function normalizeProcedure(raw) {
  if (!raw || typeof raw !== "object") return null;
  const base = STATIC_BY_ID.get(String(raw.id || ""));
  if (!base) return null;
  const price = sanePrice(raw.price, base.price);
  let originalPrice = raw.originalPrice === null || raw.originalPrice === undefined || raw.originalPrice === ""
    ? null
    : sanePrice(raw.originalPrice, null);
  if (originalPrice !== null && originalPrice <= price) originalPrice = null;
  const durationMin = Number.isInteger(Number(raw.durationMin)) && Number(raw.durationMin) >= 15 && Number(raw.durationMin) <= 600
    ? Number(raw.durationMin)
    : base.durationMin;
  const blockedUntilMs = raw.blockedUntil ? Date.parse(raw.blockedUntil) : NaN;
  const promoUntilMs = raw.promoUntil ? Date.parse(raw.promoUntil) : NaN;
  return {
    ...base,
    name: typeof raw.name === "string" && raw.name.replace(/[<>"'`]/g, "").trim()
      ? raw.name.replace(/[<>"'`]/g, "").trim().slice(0, 80)
      : base.name,
    price,
    originalPrice,
    available: typeof raw.available === "boolean" ? raw.available : base.available,
    blockedUntil: Number.isFinite(blockedUntilMs) ? new Date(blockedUntilMs).toISOString() : null,
    promoUntil: Number.isFinite(promoUntilMs) ? new Date(promoUntilMs).toISOString() : null,
    durationMin,
    durationLabel: `${Math.floor(durationMin / 60)}h${String(durationMin % 60).padStart(2, "0")}`,
    sortOrder: Number.isInteger(Number(raw.sortOrder)) && Number(raw.sortOrder) >= 1 && Number(raw.sortOrder) <= 999
      ? Number(raw.sortOrder)
      : base.sortOrder,
  };
}

function sortProcedures(procedures) {
  return [...procedures].sort((a, b) => {
    const orderA = Number.isInteger(a?.sortOrder) ? a.sortOrder : Number.MAX_SAFE_INTEGER;
    const orderB = Number.isInteger(b?.sortOrder) ? b.sortOrder : Number.MAX_SAFE_INTEGER;
    if (orderA !== orderB) return orderA - orderB;
    return String(a?.id || "").localeCompare(String(b?.id || ""));
  });
}

// Disponibilidade efetiva: desligado manualmente ou bloqueio temporário
// ainda vigente. Bloqueio vencido volta sozinho, sem ninguém precisar mexer.
function isEffectivelyAvailable(proc, nowMs = Date.now()) {
  if (!proc || proc.available === false) return false;
  if (proc.blockedUntil && Date.parse(proc.blockedUntil) > nowMs) return false;
  return true;
}

// Aplica os vencimentos automáticos: bloqueio temporário vencido volta
// a ficar disponível e promoção vencida volta ao preço cheio, sem
// ninguém precisar mexer (comandos da #69 gravam blockedUntil/promoUntil).
function withEffectiveAvailability(procedures, nowMs = Date.now()) {
  return procedures.map((proc) => {
    const effective = { ...proc, available: isEffectivelyAvailable(proc, nowMs) };
    if (effective.promoUntil && Date.parse(effective.promoUntil) <= nowMs) {
      if (effective.originalPrice && effective.originalPrice > effective.price) {
        effective.price = effective.originalPrice;
      }
      effective.originalPrice = null;
      effective.promoUntil = null;
    }
    return effective;
  });
}

function catalogMap(procedures) {
  return Object.fromEntries(procedures.map((proc) => [proc.id, proc]));
}

// Serviço com cache curto, seed automático e fallback em camadas:
// Firestore -> último catálogo conhecido -> estático embutido.
function createCatalogService(options = {}) {
  const store = options.store || null;
  const cacheTtlMs = Number(options.cacheTtlMs) >= 0 ? Number(options.cacheTtlMs) : 30_000;
  const nowFn = options.nowFn || (() => Date.now());
  let cache = null; // { procedures, expiresAt }
  let lastKnown = null;
  let seedPromise = null;

  async function loadFromStore() {
    let docs = await store.list();
    const presentIds = new Set(docs.map((doc) => String((doc && doc.id) || "")));
    const missing = STATIC_CATALOG.filter((proc) => !presentIds.has(proc.id));
    if (missing.length) {
      // Seed completa documentos faltantes (coleção vazia ou parcial).
      if (!seedPromise) {
        seedPromise = (async () => {
          for (const proc of missing) await store.create(proc);
        })().finally(() => { seedPromise = null; });
      }
      await seedPromise;
      docs = await store.list();
    }
    // Migração idempotente da ordem anterior à Remoção: só desloca
    // sortOrder conhecidos (3..8), sem tocar preço/duração/disponibilidade.
    const oldOrder = { "fio-a-fio": 3, "volume-egipcio": 4, "manutencao-brasileiro": 5, "manutencao-russo": 6, "manutencao-fio-a-fio": 7, "manutencao-egipcio": 8 };
    const docsById = new Map(docs.map((doc) => [String((doc && doc.id) || ""), doc]));
    const hasOldOrder = Object.entries(oldOrder).some(([id, order]) => Number(docsById.get(id)?.sortOrder) === order)
      && Object.entries(oldOrder).every(([id, order]) => {
        const current = Number(docsById.get(id)?.sortOrder);
        const target = STATIC_BY_ID.get(id)?.sortOrder;
        return current === order || current === target;
      });
    if (hasOldOrder && store && typeof store.update === "function") {
      for (const proc of STATIC_CATALOG) {
        const doc = docsById.get(proc.id);
        if (doc && Number(doc.sortOrder) !== proc.sortOrder) {
          await store.update(proc.id, { sortOrder: proc.sortOrder });
          doc.sortOrder = proc.sortOrder;
        }
      }
    }
    const byId = new Map();
    for (const doc of docs) {
      const normalized = normalizeProcedure(doc);
      if (normalized) byId.set(normalized.id, normalized);
    }
    if (!byId.size) throw new Error("Catálogo do Firestore sem procedimentos válidos.");
    return sortProcedures(STATIC_CATALOG.map((proc) => byId.get(proc.id) || { ...proc }));
  }

  let inFlightLoad = null;
  async function getCatalog() {
    const now = nowFn();
    if (cache && now < cache.expiresAt) {
      return { procedures: withEffectiveAvailability(cache.procedures, now), source: "cache" };
    }
    if (!inFlightLoad) {
      inFlightLoad = (async () => {
        if (store) {
          try {
            const procedures = await loadFromStore();
            cache = { procedures, expiresAt: nowFn() + cacheTtlMs };
            lastKnown = procedures;
            return { procedures, source: "firestore" };
          } catch (err) {
            console.error("Catálogo dinâmico indisponível, usando fallback:", err && err.message ? err.message : err);
          }
        }
        const fallback = sortProcedures(lastKnown || STATIC_CATALOG.map((proc) => ({ ...proc })));
        cache = { procedures: fallback, expiresAt: nowFn() + Math.min(cacheTtlMs, 10_000) };
        return { procedures: fallback, source: lastKnown ? "last-known" : "static" };
      })().finally(() => { inFlightLoad = null; });
    }
    const { procedures, source } = await inFlightLoad;
    return { procedures: withEffectiveAvailability(procedures, nowFn()), source };
  }

  // Escrita dos comandos de WhatsApp (#69): atualiza um procedimento no
  // Firestore e invalida o cache para o site refletir na próxima leitura.
  // Sem store (Firestore não configurado), retorna null e nada muda.
  async function updateProcedure(id, patch) {
    if (!store || typeof store.update !== "function") return null;
    const updated = await store.update(id, patch);
    if (!updated) return null;
    cache = null;
    if (lastKnown) {
      lastKnown = lastKnown.map((proc) => (proc.id === id
        ? normalizeProcedure({ ...proc, ...patch, id }) || proc
        : proc));
    }
    return updated;
  }

  return { getCatalog, updateProcedure, hasStore: Boolean(store) };
}

function encodeFields(record) {
  const fields = {};
  for (const [key, value] of Object.entries(record)) {
    if (value === null || value === undefined) fields[key] = { nullValue: null };
    else if (typeof value === "boolean") fields[key] = { booleanValue: value };
    else if (typeof value === "number" && Number.isInteger(value)) fields[key] = { integerValue: String(value) };
    else if (typeof value === "number") fields[key] = { doubleValue: value };
    else fields[key] = { stringValue: String(value) };
  }
  return fields;
}

function decodeFields(fields) {
  const record = {};
  for (const [key, value] of Object.entries(fields || {})) {
    if (!value || typeof value !== "object") continue;
    if ("stringValue" in value) record[key] = value.stringValue;
    else if ("integerValue" in value) record[key] = Number(value.integerValue);
    else if ("doubleValue" in value) record[key] = Number(value.doubleValue);
    else if ("booleanValue" in value) record[key] = value.booleanValue;
    else if ("nullValue" in value) record[key] = null;
    else if ("timestampValue" in value) record[key] = value.timestampValue;
  }
  return record;
}

// Store Firestore via REST, mesmo padrão do pix-store.js: sem dependência
// nova, credenciais padrão do Cloud Run.
function createFirestoreCatalogStore(options = {}) {
  const projectId = String(options.projectId || "").trim();
  if (!projectId) throw new Error("FIRESTORE_PROJECT_ID não configurado para o catálogo.");
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 5_000;
  const collection = String(options.collection || "catalog").trim();
  const fetchImpl = options.fetchImpl || fetch;
  const database = String(options.database || "(default)").trim();
  const baseUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}`
    + `/databases/${encodeURIComponent(database)}/documents`;
  let authClientPromise = null;

  async function accessToken() {
    if (typeof options.tokenFn === "function") return options.tokenFn();
    if (!authClientPromise) {
      const { GoogleAuth } = require("google-auth-library");
      authClientPromise = new GoogleAuth({
        scopes: ["https://www.googleapis.com/auth/datastore"],
      }).getClient();
    }
    const client = await authClientPromise;
    const { token } = await client.getAccessToken();
    return token;
  }

  async function request(path, { method = "GET", body } = {}) {
    const token = await accessToken();
    const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    let payload = null;
    try { payload = await response.json(); } catch { payload = null; }
    return { ok: response.ok, status: response.status, payload };
  }

  return {
    kind: "firestore",
    async list() {
      const { ok, status, payload } = await request(`/${encodeURIComponent(collection)}?pageSize=50`);
      if (!ok) throw new Error(`Firestore respondeu HTTP ${status} ao listar catálogo.`);
      const documents = payload && Array.isArray(payload.documents) ? payload.documents : [];
      return documents.map((doc) => {
        const record = decodeFields(doc.fields);
        if (!record.id && doc.name) record.id = decodeURIComponent(doc.name.split("/").pop());
        return record;
      });
    },
    async create(proc) {
      const { ok, status } = await request(
        `/${encodeURIComponent(collection)}?documentId=${encodeURIComponent(proc.id)}`,
        { method: "POST", body: { fields: encodeFields(proc) } }
      );
      if (status === 409) return false; // já existe: seed idempotente
      if (!ok) throw new Error(`Firestore respondeu HTTP ${status} ao semear catálogo.`);
      return true;
    },
    // Atualização parcial, base dos comandos de WhatsApp (#69).
    async update(id, patch) {
      const mask = Object.keys(patch)
        .map((key) => `updateMask.fieldPaths=${encodeURIComponent(key)}`)
        .join("&");
      const { ok, status, payload } = await request(
        `/${encodeURIComponent(collection)}/${encodeURIComponent(id)}?${mask}&currentDocument.exists=true`,
        { method: "PATCH", body: { fields: encodeFields(patch) } }
      );
      if (status === 404) return null;
      if (!ok) throw new Error(`Firestore respondeu HTTP ${status} ao atualizar catálogo.`);
      return decodeFields(payload && payload.fields);
    },
  };
}

// Ligado quando há projeto Firestore configurado (já é o caso do Cloud
// Run), salvo CATALOG_STORE=off/static. Sem projeto, serviço usa o
// estático e o agendamento segue igual.
function createConfiguredCatalogService(env = process.env, options = {}) {
  const mode = String(env.CATALOG_STORE || "").trim().toLowerCase();
  const projectId = env.FIRESTORE_PROJECT_ID || env.GOOGLE_CLOUD_PROJECT;
  let store = options.store || null;
  if (!store && mode !== "off" && mode !== "static" && projectId) {
    try {
      store = createFirestoreCatalogStore({
        projectId,
        collection: env.FIRESTORE_CATALOG_COLLECTION || "catalog",
        fetchImpl: options.fetchImpl,
        tokenFn: options.tokenFn,
        timeoutMs: options.timeoutMs,
      });
    } catch (err) {
      console.error("Catálogo dinâmico mal configurado, usando estático:", err.message);
      store = null;
    }
  }
  return createCatalogService({ store, cacheTtlMs: options.cacheTtlMs, nowFn: options.nowFn });
}

module.exports = {
  STATIC_CATALOG,
  decodeFields,
  encodeFields,
  catalogMap,
  createCatalogService,
  createConfiguredCatalogService,
  createFirestoreCatalogStore,
  isEffectivelyAvailable,
  normalizeProcedure,
  sortProcedures,
  withEffectiveAvailability,
};
