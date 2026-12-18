"use strict";

// Persistência dos pedidos Pix Mercado Pago (issue #90).
//
// Em produção/sandbox publicado o registro precisa ser durável: a memória
// do Cloud Run não é ledger financeiro. O backend só habilita o Pix com
// MERCADOPAGO_PIX_PAYMENT_STORE=firestore com FIRESTORE_PROJECT_ID
// explícito, ou com uma store injetada nos testes. O Cloud Run injeta automaticamente só
// PORT/K_SERVICE/K_REVISION/K_CONFIGURATION — GOOGLE_CLOUD_PROJECT NÃO é
// injetada pelo runtime; ela só vale como fallback se for configurada
// manualmente no serviço. Sem projeto, a criação da store falha de forma
// explícita e o endpoint Pix responde 503 (reserva segue válida).
//
// O registro guarda apenas dados sanitizados do pedido (referência,
// agendamento, procedimento, valores, status, QR e expiração). CPF e
// e-mail da cliente nunca são persistidos nem logados aqui.

function createMemoryPixStore() {
  const records = new Map();
  return {
    kind: "memory",
    async getByReference(referenceId) {
      const record = records.get(referenceId);
      return record ? { ...record } : null;
    },
    async getByOrderId(orderId) {
      for (const record of records.values()) {
        if (record.orderId === orderId) return { ...record };
      }
      return null;
    },
    // Reconciliação no servidor: lista registros num status pendente
    // (ex.: WAITING) para reconfirmar na API sem depender da página
    // aberta nem do webhook. Quem chama filtra a janela de idade.
    async listByStatus(status, limit = 100) {
      const max = Number.isInteger(limit) && limit > 0 ? limit : 100;
      const found = [];
      for (const record of records.values()) {
        if (record.status === status) found.push({ ...record });
        if (found.length >= max) break;
      }
      return found;
    },
    // Cria somente se ainda não existir (idempotência por referência):
    // retorna { record, created }.
    async create(record) {
      const existing = records.get(record.referenceId);
      if (existing) return { record: { ...existing }, created: false };
      records.set(record.referenceId, { ...record });
      return { record: { ...record }, created: true };
    },
    async update(referenceId, patch) {
      const existing = records.get(referenceId);
      if (!existing) return null;
      const updated = { ...existing, ...patch };
      records.set(referenceId, updated);
      return { ...updated };
    },
  };
}

function encodeFirestoreFields(record) {
  const fields = {};
  for (const [key, value] of Object.entries(record)) {
    if (value === null || value === undefined) continue;
    if (typeof value === "number" && Number.isInteger(value)) {
      fields[key] = { integerValue: String(value) };
    } else if (typeof value === "boolean") {
      fields[key] = { booleanValue: value };
    } else {
      fields[key] = { stringValue: String(value) };
    }
  }
  return fields;
}

function decodeFirestoreFields(fields) {
  const record = {};
  for (const [key, value] of Object.entries(fields || {})) {
    if (!value || typeof value !== "object") continue;
    if ("stringValue" in value) record[key] = value.stringValue;
    else if ("integerValue" in value) record[key] = Number(value.integerValue);
    else if ("booleanValue" in value) record[key] = value.booleanValue;
  }
  return record;
}

// Store durável via API REST do Firestore, autenticada com as credenciais
// padrão do Cloud Run (service account do serviço). Sem dependência nova:
// usa fetch e google-auth-library, já presente no backend.
const DEFAULT_TIMEOUT_MS = 8_000;

function createFirestorePixStore(options = {}) {
  const projectId = String(options.projectId || "").trim();
  if (!projectId) {
    throw new Error(
      "FIRESTORE_PROJECT_ID não configurado: defina a variável explicitamente "
      + "no serviço (o Cloud Run não injeta GOOGLE_CLOUD_PROJECT automaticamente)."
    );
  }
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const collection = String(options.collection || "mercadopago_pix_orders").trim();
  const fetchImpl = options.fetchImpl || fetch;
  const database = String(options.database || "(default)").trim();
  const baseUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}`
    + `/databases/${encodeURIComponent(database)}/documents`;
  let authClientPromise = null;

  async function accessToken() {
    if (typeof options.tokenFn === "function") return options.tokenFn();
    if (!authClientPromise) {
      const { GoogleAuth } = require("google-auth-library");
      const auth = new GoogleAuth({
        scopes: ["https://www.googleapis.com/auth/datastore"],
      });
      authClientPromise = auth.getClient();
    }
    const client = await authClientPromise;
    const { token } = await client.getAccessToken();
    return token;
  }

  async function request(path, { method = "GET", body } = {}) {
    const token = await accessToken();
    // Sem timeout, uma API travada
    // prenderia a requisição até o timeout da instância.
    const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    return { ok: response.ok, status: response.status, payload };
  }

  function docPath(referenceId) {
    return `/${encodeURIComponent(collection)}/${encodeURIComponent(referenceId)}`;
  }

  const store = {
    kind: "firestore",
    collection,
    async getByReference(referenceId) {
      const { ok, status, payload } = await request(docPath(referenceId));
      if (status === 404) return null;
      if (!ok) throw new Error(`Firestore respondeu HTTP ${status} ao ler pedido Pix.`);
      return decodeFirestoreFields(payload && payload.fields);
    },
    async getByOrderId(orderId) {
      const { ok, status, payload } = await request(":runQuery", {
        method: "POST",
        body: {
          structuredQuery: {
            from: [{ collectionId: collection }],
            where: {
              fieldFilter: {
                field: { fieldPath: "orderId" },
                op: "EQUAL",
                value: { stringValue: String(orderId) },
              },
            },
            limit: 1,
          },
        },
      });
      if (!ok) throw new Error(`Firestore respondeu HTTP ${status} ao buscar pedido Pix.`);
      const rows = Array.isArray(payload) ? payload : [];
      const found = rows.find((row) => row && row.document);
      return found ? decodeFirestoreFields(found.document.fields) : null;
    },
    // Idem memória, via runQuery por status. Sem orderBy para não
    // exigir índice composto; a janela de idade é filtrada por quem
    // chama, e o limite protege a varredura de crescer sem teto.
    async listByStatus(status, limit = 100) {
      const max = Number.isInteger(limit) && limit > 0 ? limit : 100;
      const { ok, status: httpStatus, payload } = await request(":runQuery", {
        method: "POST",
        body: {
          structuredQuery: {
            from: [{ collectionId: collection }],
            where: {
              fieldFilter: {
                field: { fieldPath: "status" },
                op: "EQUAL",
                value: { stringValue: String(status) },
              },
            },
            limit: max,
          },
        },
      });
      if (!ok) throw new Error(`Firestore respondeu HTTP ${httpStatus} ao listar pedidos por status.`);
      const rows = Array.isArray(payload) ? payload : [];
      return rows
        .filter((row) => row && row.document)
        .map((row) => decodeFirestoreFields(row.document.fields));
    },
    async create(record) {
      // documentId = referenceId: a criação falha com 409 se já existir,
      // o que torna clique duplo/reentrega idempotentes entre instâncias.
      const { ok, status } = await request(
        `/${encodeURIComponent(collection)}?documentId=${encodeURIComponent(record.referenceId)}`,
        { method: "POST", body: { fields: encodeFirestoreFields(record) } }
      );
      if (status === 409) {
        return { record: await store.getByReference(record.referenceId), created: false };
      }
      if (!ok) throw new Error(`Firestore respondeu HTTP ${status} ao criar pedido Pix.`);
      return { record: { ...record }, created: true };
    },
    async update(referenceId, patch) {
      const mask = Object.keys(patch)
        .map((key) => `updateMask.fieldPaths=${encodeURIComponent(key)}`)
        .join("&");
      const { ok, status, payload } = await request(`${docPath(referenceId)}?${mask}&currentDocument.exists=true`, {
        method: "PATCH",
        body: { fields: encodeFirestoreFields(patch) },
      });
      if (status === 404) return null;
      if (!ok) throw new Error(`Firestore respondeu HTTP ${status} ao atualizar pedido Pix.`);
      return decodeFirestoreFields(payload && payload.fields);
    },
  };
  return store;
}

// Coleção separada por ambiente do Mercado Pago (#90): o padrão de
// produção é distinto do de teste para um pedido de teste nunca se
// misturar ao ledger real (nem a reconciliação de produção varrer
// pedidos de teste). FIRESTORE_MERCADOPAGO_PIX_COLLECTION explícita
// continua valendo como override.
function paymentCollectionName(env = process.env) {
  const production = String(env.MERCADOPAGO_ENVIRONMENT || "").trim().toLowerCase() === "production";
  return String(env.FIRESTORE_MERCADOPAGO_PIX_COLLECTION || "").trim()
    || (production ? "mercadopago_pix_orders_production" : "mercadopago_pix_orders");
}

// Retorna a store durável configurada ou null quando nenhuma foi
// configurada. Memória nunca é escolhida implicitamente aqui: quem chama
// decide (testes injetam a store de memória explicitamente). O registro
// guarda só dados sanitizados (referência, agendamento, valores, status,
// QR e expiração). CPF e e-mail nunca são persistidos.
function createConfiguredMercadoPagoPixStore(env = process.env, options = {}) {
  const mode = String(env.MERCADOPAGO_PIX_PAYMENT_STORE || "").trim().toLowerCase();
  if (mode !== "firestore") return null;
  return createFirestorePixStore({
    projectId: env.FIRESTORE_PROJECT_ID || env.GOOGLE_CLOUD_PROJECT,
    collection: paymentCollectionName(env),
    fetchImpl: options.fetchImpl,
    tokenFn: options.tokenFn,
    timeoutMs: options.timeoutMs,
  });
}

// Store do cartão Mercado Pago (#100): mesma implementação durável,
// coleção própria separada por ambiente para nunca misturar com o
// ledger do Pix. Só com MERCADOPAGO_CARD_PAYMENT_STORE=firestore.
function cardPaymentCollectionName(env = process.env) {
  const production = String(env.MERCADOPAGO_ENVIRONMENT || "").trim().toLowerCase() === "production";
  return String(env.FIRESTORE_MERCADOPAGO_CARD_COLLECTION || "").trim()
    || (production ? "mercadopago_card_orders_production" : "mercadopago_card_orders");
}

function createConfiguredMercadoPagoCardStore(env = process.env, options = {}) {
  const mode = String(env.MERCADOPAGO_CARD_PAYMENT_STORE || "").trim().toLowerCase();
  if (mode !== "firestore") return null;
  return createFirestorePixStore({
    projectId: env.FIRESTORE_PROJECT_ID || env.GOOGLE_CLOUD_PROJECT,
    collection: cardPaymentCollectionName(env),
    fetchImpl: options.fetchImpl,
    tokenFn: options.tokenFn,
    timeoutMs: options.timeoutMs,
  });
}

// Store do Google Pay Mercado Pago (#101): coleção própria separada
// por ambiente. Só com MERCADOPAGO_GOOGLE_PAY_PAYMENT_STORE=firestore.
function googlePayPaymentCollectionName(env = process.env) {
  const production = String(env.MERCADOPAGO_ENVIRONMENT || "").trim().toLowerCase() === "production";
  return String(env.FIRESTORE_MERCADOPAGO_GOOGLE_PAY_COLLECTION || "").trim()
    || (production ? "mercadopago_google_pay_orders_production" : "mercadopago_google_pay_orders");
}

function createConfiguredMercadoPagoGooglePayStore(env = process.env, options = {}) {
  const mode = String(env.MERCADOPAGO_GOOGLE_PAY_PAYMENT_STORE || "").trim().toLowerCase();
  if (mode !== "firestore") return null;
  return createFirestorePixStore({
    projectId: env.FIRESTORE_PROJECT_ID || env.GOOGLE_CLOUD_PROJECT,
    collection: googlePayPaymentCollectionName(env),
    fetchImpl: options.fetchImpl,
    tokenFn: options.tokenFn,
    timeoutMs: options.timeoutMs,
  });
}

module.exports = {
  paymentCollectionName,
  cardPaymentCollectionName,
  googlePayPaymentCollectionName,
  createConfiguredMercadoPagoCardStore,
  createConfiguredMercadoPagoGooglePayStore,
  createConfiguredMercadoPagoPixStore,
  createFirestorePixStore,
  createMemoryPixStore,
};
