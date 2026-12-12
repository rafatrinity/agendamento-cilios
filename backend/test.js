const test = require("node:test");
const assert = require("node:assert/strict");
const {
  PROCEDURES_CATALOG,
  createAppServer,
  validateAndResolveBooking,
} = require("./index");

const FIXED_NOW = Date.parse("2026-12-10T12:00:00-03:00"); // Quinta-feira, 12:00 BRT

function makeAuthMock() {
  return {
    async getClient() {
      return {
        async getAccessToken() {
          return { token: "mock-token" };
        },
      };
    },
  };
}

async function withServer(options, fn) {
  const server = createAppServer({
    auth: makeAuthMock(),
    nowFn: () => FIXED_NOW,
    ...options,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("deriva nome, preço e duração do catálogo do servidor ignorando valores do cliente", () => {
  const result = validateAndResolveBooking(
    {
      procId: "volume-russo",
      procName: "Fio Adulterado",
      durationMin: 1,
      priceFormatted: "R$ 1,00",
      dateIso: "2026-12-11",
      time: "14:00",
      clientName: "Maria Silva",
      clientPhone: "(21) 99999-8888",
      notificationPreference: "whatsapp",
    },
    FIXED_NOW
  );

  assert.equal(result.ok, true);
  assert.equal(result.booking.procName, PROCEDURES_CATALOG["volume-russo"].name);
  assert.equal(result.booking.durationMin, 150);
  assert.equal(result.booking.priceFormatted, "R$ 230,00");
});

test("intake mínimo aceita respostas fechadas e limita observações", () => {
  const result = validateAndResolveBooking(
    {
      procId: "fio-a-fio",
      dateIso: "2026-12-11",
      time: "10:00",
      clientName: "Maria Silva",
      clientPhone: "21999998888",
      notificationPreference: "whatsapp",
      intakeVisit: "first",
      intakeSensitivity: "yes",
      intakeRemoval: "yes",
      intakeNotes: "Prefiro um efeito discreto.",
    },
    FIXED_NOW
  );

  assert.equal(result.ok, true);
  assert.equal(result.booking.intakeVisit, "first");
  assert.equal(result.booking.intakeSensitivity, "yes");
  assert.equal(result.booking.intakeRemoval, "yes");
  assert.equal(result.booking.intakeNotes, "Prefiro um efeito discreto.");
});

test("intake sanitiza respostas fora das opções e trunca observações acima de 300 caracteres", () => {
  const result = validateAndResolveBooking(
    {
      procId: "fio-a-fio",
      dateIso: "2026-12-11",
      time: "10:00",
      clientName: "Maria Silva",
      clientPhone: "21999998888",
      notificationPreference: "whatsapp",
      intakeVisit: "other",
      intakeSensitivity: "allergic",
      intakeRemoval: "maybe",
      intakeNotes: "x".repeat(350),
    },
    FIXED_NOW
  );

  assert.equal(result.ok, true);
  assert.equal(result.booking.intakeVisit, "");
  assert.equal(result.booking.intakeSensitivity, "");
  assert.equal(result.booking.intakeRemoval, "no");
  assert.equal(result.booking.intakeNotes.length, 300);
  assert.equal(result.booking.intakeNotes, "x".repeat(300));
});

test("rejeita procedimento inexistente, data inválida, passado, domingo e pós-fechamento", () => {
  const cases = [
    { procId: "inexistente", dateIso: "2026-12-11", time: "10:00" },
    { procId: "fio-a-fio", dateIso: "2026-02-30", time: "10:00" },
    { procId: "fio-a-fio", dateIso: "2026-12-10", time: "10:00" }, // passado
    { procId: "fio-a-fio", dateIso: "2026-12-13", time: "10:00" }, // domingo
    { procId: "fio-a-fio", dateIso: "2026-12-11", time: "08:30" }, // antes das 09:00
    { procId: "volume-russo", dateIso: "2026-12-11", time: "17:30" }, // 17:30 + 2h30 = 20:00 > 19:00
  ];

  for (const overrides of cases) {
    const res = validateAndResolveBooking(
      {
        clientName: "Maria Silva",
        clientPhone: "21999998888",
        notificationPreference: "whatsapp",
        ...overrides,
      },
      FIXED_NOW
    );
    assert.equal(res.ok, false, `Esperava erro para ${JSON.stringify(overrides)}`);
    assert.equal(res.status, 400);
  }
});

test("POST /book reconsulta freeBusy e retorna 409 quando horário está ocupado sem criar evento", async () => {
  let createEventCalled = false;
  const fetchMock = async (url) => {
    if (String(url).includes("/freeBusy")) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            calendars: {
              [process.env.CALENDAR_ID || "5c8714c84c638cf37e3879178c4837c0d911431ff6ec11b02c9d59acad1b9a3d@group.calendar.google.com"]: {
                busy: [
                  {
                    start: "2026-12-11T10:00:00-03:00",
                    end: "2026-12-11T12:00:00-03:00",
                  },
                ],
              },
            },
          };
        },
      };
    }
    if (String(url).includes("/events")) {
      createEventCalled = true;
    }
    throw new Error(`URL inesperada: ${url}`);
  };

  await withServer({ fetchImpl: fetchMock }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/book`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://rafatrinity.github.io",
      },
      body: JSON.stringify({
        procId: "fio-a-fio",
        dateIso: "2026-12-11",
        time: "10:30",
        clientName: "Maria Silva",
        clientPhone: "21999998888",
        notificationPreference: "whatsapp",
      }),
    });

    assert.equal(res.status, 409);
    assert.equal(res.headers.get("access-control-allow-origin"), "https://rafatrinity.github.io");
    assert.equal(createEventCalled, false);
  });
});

test("POST /book cria evento com dados do catálogo e evita duplicação no reenvio com mesmo requestId", async () => {
  let eventInsertCount = 0;
  let capturedEventBody = null;

  const fetchMock = async (url, init) => {
    if (String(url).includes("/freeBusy")) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { calendars: { [process.env.CALENDAR_ID || "5c8714c84c638cf37e3879178c4837c0d911431ff6ec11b02c9d59acad1b9a3d@group.calendar.google.com"]: { busy: [] } } };
        },
      };
    }
    if (String(url).includes("/events")) {
      eventInsertCount += 1;
      capturedEventBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        async json() {
          return { id: "evt-123", htmlLink: "https://calendar.google.com/event?eid=123" };
        },
      };
    }
    throw new Error(`URL inesperada: ${url}`);
  };

  await withServer({ fetchImpl: fetchMock }, async (baseUrl) => {
    const payload = {
      requestId: "req-abc-123",
      procId: "volume-egipcio",
      durationMin: 5, // tentativa de adulteração
      priceFormatted: "R$ 0,01",
      dateIso: "2026-12-12",
      time: "13:30",
      clientName: "Ana Paula",
      clientPhone: "21988887777",
      notificationPreference: "whatsapp",
      intakeVisit: "maintenance",
      intakeSensitivity: "yes",
      intakeRemoval: "no",
      intakeNotes: "Prefiro\n  efeito discreto.",
    };

    const first = await fetch(`${baseUrl}/book`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    assert.equal(first.status, 201);
    const firstJson = await first.json();
    assert.equal(firstJson.ok, true);
    assert.equal(firstJson.eventId, "evt-123");
    assert.match(capturedEventBody.summary, /^Volume Egípcio - Ana Paula$/);
    assert.match(capturedEventBody.description, /R\$ 200,00/);
    assert.match(capturedEventBody.description, /Primeira vez\/manutenção: Manutenção/);
    assert.match(capturedEventBody.description, /Sensibilidade\/alergia conhecida: Sim/);
    assert.match(capturedEventBody.description, /Remoção de extensão: Não/);
    assert.match(capturedEventBody.description, /Observações: Prefiro efeito discreto\.\nUso:/);
    assert.equal(
      Date.parse(capturedEventBody.end.dateTime) - Date.parse(capturedEventBody.start.dateTime),
      120 * 60000
    );

    const retry = await fetch(`${baseUrl}/book`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    assert.equal(retry.status, 200);
    assert.equal(eventInsertCount, 1);
  });
});

test("CORS bloqueia origem não autorizada e rate limit retorna 429", async () => {
  const fetchMock = async () => ({
    ok: true,
    status: 200,
    async json() {
      return { calendars: { [process.env.CALENDAR_ID || "5c8714c84c638cf37e3879178c4837c0d911431ff6ec11b02c9d59acad1b9a3d@group.calendar.google.com"]: { busy: [] } } };
    },
  });

  await withServer({ fetchImpl: fetchMock, freebusyMaxPerMin: 2 }, async (baseUrl) => {
    const r1 = await fetch(`${baseUrl}/freebusy?date=2026-12-11`, {
      headers: { Origin: "https://evil.example" },
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get("access-control-allow-origin"), null);

    const r2 = await fetch(`${baseUrl}/freebusy?date=2026-12-11`);
    assert.equal(r2.status, 200);

    const r3 = await fetch(`${baseUrl}/freebusy?date=2026-12-11`);
    assert.equal(r3.status, 429);
    assert.ok(Number(r3.headers.get("retry-after")) >= 1);
  });
});

test("POST /book bloqueia criação quando freeBusy retorna calendário ausente ou malformado", async () => {
  let createEventCalled = false;
  const fetchMock = async (url) => {
    if (String(url).includes("/freeBusy")) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { calendars: {} };
        },
      };
    }
    if (String(url).includes("/events")) {
      createEventCalled = true;
    }
    throw new Error(`URL inesperada: ${url}`);
  };

  await withServer({ fetchImpl: fetchMock }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/book`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        procId: "fio-a-fio",
        dateIso: "2026-12-11",
        time: "10:30",
        clientName: "Maria Silva",
        clientPhone: "21999998888",
        notificationPreference: "whatsapp",
      }),
    });

    assert.equal(res.status, 502);
    assert.equal(createEventCalled, false);
  });
});

test("POST /book rejeita com 409 quando o mesmo requestId é reutilizado com dados diferentes", async () => {
  let eventInsertCount = 0;
  const fetchMock = async (url) => {
    if (String(url).includes("/freeBusy")) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { calendars: { [process.env.CALENDAR_ID || "5c8714c84c638cf37e3879178c4837c0d911431ff6ec11b02c9d59acad1b9a3d@group.calendar.google.com"]: { busy: [] } } };
        },
      };
    }
    if (String(url).includes("/events")) {
      eventInsertCount += 1;
      return {
        ok: true,
        status: 200,
        async json() {
          return { id: "evt-999", htmlLink: "https://calendar.google.com/event?eid=999" };
        },
      };
    }
    throw new Error(`URL inesperada: ${url}`);
  };

  await withServer({ fetchImpl: fetchMock }, async (baseUrl) => {
    const first = await fetch(`${baseUrl}/book`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requestId: "req-reused-1",
        procId: "fio-a-fio",
        dateIso: "2026-12-12",
        time: "09:00",
        clientName: "Ana Paula",
        clientPhone: "21988887777",
        notificationPreference: "whatsapp",
      }),
    });
    assert.equal(first.status, 201);

    const reusedWithDifferentPayload = await fetch(`${baseUrl}/book`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requestId: "req-reused-1",
        procId: "volume-russo",
        dateIso: "2026-12-12",
        time: "14:00",
        clientName: "Ana Paula",
        clientPhone: "21988887777",
        notificationPreference: "whatsapp",
      }),
    });
    assert.equal(reusedWithDifferentPayload.status, 409);
    assert.equal(eventInsertCount, 1);
  });
});

const CALENDAR_ID_FOR_TESTS =
  process.env.CALENDAR_ID ||
  "5c8714c84c638cf37e3879178c4837c0d911431ff6ec11b02c9d59acad1b9a3d@group.calendar.google.com";

function freeBusyResponse(busy = []) {
  return {
    ok: true,
    status: 200,
    async json() {
      return { calendars: { [CALENDAR_ID_FOR_TESTS]: { busy } } };
    },
  };
}

function validBookingPayload(overrides = {}) {
  return {
    requestId: "req-test-30",
    procId: "fio-a-fio",
    dateIso: "2026-12-11",
    time: "10:30",
    clientName: "Maria Silva",
    clientPhone: "21999998888",
    notificationPreference: "whatsapp",
    ...overrides,
  };
}

async function postBooking(baseUrl, payload) {
  return fetch(`${baseUrl}/book`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

test("catálogo do servidor contém preço e duração esperados para todos os procedimentos", () => {
  assert.deepEqual(
    Object.fromEntries(
      Object.values(PROCEDURES_CATALOG).map((proc) => [
        proc.id,
        [proc.price, proc.durationMin],
      ])
    ),
    {
      "fio-a-fio": [150, 90],
      "volume-brasileiro": [180, 120],
      "volume-egipcio": [200, 120],
      "volume-russo": [230, 150],
      "manutencao-fio-a-fio": [100, 60],
      "manutencao-brasileiro": [120, 60],
      "manutencao-egipcio": [135, 75],
      "manutencao-russo": [150, 90],
    }
  );
});

test("regras de passado respeitam America/Sao_Paulo na virada do dia em UTC", () => {
  // 02:30 UTC de 11/12 ainda é 23:30 de 10/12 em São Paulo.
  const nowMs = Date.parse("2026-12-11T02:30:00Z");
  const payload = {
    procId: "fio-a-fio",
    clientName: "Maria Silva",
    clientPhone: "21999998888",
    notificationPreference: "whatsapp",
  };

  const nextLocalDay = validateAndResolveBooking(
    { ...payload, dateIso: "2026-12-11", time: "09:00" },
    nowMs
  );
  assert.equal(nextLocalDay.ok, true);
  assert.equal(nextLocalDay.booking.start.toISOString(), "2026-12-11T12:00:00.000Z");

  const previousLocalDay = validateAndResolveBooking(
    { ...payload, dateIso: "2026-12-10", time: "17:30" },
    nowMs
  );
  assert.equal(previousLocalDay.ok, false);

  const exactlyNow = validateAndResolveBooking(
    { ...payload, dateIso: "2026-12-11", time: "09:00" },
    Date.parse("2026-12-11T12:00:00Z")
  );
  assert.equal(exactlyNow.ok, false);
});

test("falha HTTP do freeBusy impede criação do evento", async () => {
  let createEventCalled = false;
  const fetchMock = async (url) => {
    if (String(url).includes("/freeBusy")) {
      return {
        ok: false,
        status: 503,
        async text() {
          return "calendar unavailable";
        },
      };
    }
    if (String(url).includes("/events")) createEventCalled = true;
    throw new Error(`URL inesperada: ${url}`);
  };

  await withServer({ fetchImpl: fetchMock }, async (baseUrl) => {
    const res = await postBooking(baseUrl, validBookingPayload());
    assert.equal(res.status, 503);
    assert.equal(createEventCalled, false);
  });
});

test("falha ao criar evento não é apresentada como reserva confirmada", async () => {
  const fetchMock = async (url) => {
    if (String(url).includes("/freeBusy")) return freeBusyResponse();
    if (String(url).includes("/events")) {
      return {
        ok: false,
        status: 500,
        async text() {
          return "calendar insert failed";
        },
      };
    }
    throw new Error(`URL inesperada: ${url}`);
  };

  await withServer({ fetchImpl: fetchMock }, async (baseUrl) => {
    const res = await postBooking(baseUrl, validBookingPayload());
    const body = await res.json();
    assert.equal(res.status, 500);
    assert.notEqual(body.ok, true);
    assert.equal(body.eventId, undefined);
  });
});

test("falhas de WhatsApp e e-mail não desfazem uma reserva já criada", async () => {
  const envKeys = [
    "RESEND_API_KEY",
    "EMAIL_FROM",
    "META_ACCESS_TOKEN",
    "META_PHONE_NUMBER_ID",
    "META_TEMPLATE_NAME",
  ];
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    RESEND_API_KEY: "test-resend-key",
    EMAIL_FROM: "Atelier Cílios <teste@example.com>",
    META_ACCESS_TOKEN: "test-meta-token",
    META_PHONE_NUMBER_ID: "123456789",
    META_TEMPLATE_NAME: "confirmacao_cilios",
  });

  const fetchMock = async (url) => {
    const target = String(url);
    if (target.includes("/freeBusy")) return freeBusyResponse();
    if (target.includes("/events")) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { id: "evt-notifications-failed", htmlLink: "https://example.com/event" };
        },
      };
    }
    if (target.includes("api.resend.com") || target.includes("graph.facebook.com")) {
      return {
        ok: false,
        status: 502,
        async text() {
          return "provider unavailable";
        },
      };
    }
    throw new Error(`URL inesperada: ${url}`);
  };

  try {
    await withServer({ fetchImpl: fetchMock }, async (baseUrl) => {
      const res = await postBooking(
        baseUrl,
        validBookingPayload({
          notificationPreference: "both",
          clientEmail: "maria@example.com",
        })
      );
      const body = await res.json();

      assert.equal(res.status, 201);
      assert.equal(body.ok, true);
      assert.equal(body.eventId, "evt-notifications-failed");
      assert.deepEqual(
        body.notifications.map((item) => [item.channel, item.status]).sort(),
        [
          ["email", "failed"],
          ["whatsapp", "failed"],
        ]
      );
    });
  } finally {
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
  }
});

test("reenvio simultâneo com o mesmo requestId cria no máximo um evento", async () => {
  let eventInsertCount = 0;
  let releaseFreeBusy;
  const freeBusyGate = new Promise((resolve) => {
    releaseFreeBusy = resolve;
  });

  const fetchMock = async (url) => {
    if (String(url).includes("/freeBusy")) {
      await freeBusyGate;
      return freeBusyResponse();
    }
    if (String(url).includes("/events")) {
      eventInsertCount += 1;
      return {
        ok: true,
        status: 200,
        async json() {
          return { id: "evt-concurrent", htmlLink: "https://example.com/event" };
        },
      };
    }
    throw new Error(`URL inesperada: ${url}`);
  };

  await withServer({ fetchImpl: fetchMock }, async (baseUrl) => {
    const payload = validBookingPayload({ requestId: "req-concurrent-30" });
    const firstPromise = postBooking(baseUrl, payload);

    // Dá tempo para a primeira requisição registrar o requestId em andamento.
    await new Promise((resolve) => setTimeout(resolve, 25));
    const second = await postBooking(baseUrl, payload);
    assert.equal(second.status, 409);

    releaseFreeBusy();
    const first = await firstPromise;
    assert.equal(first.status, 201);
    assert.equal(eventInsertCount, 1);
  });
});


test("valida celular brasileiro com DDD e normaliza o código do país", () => {
  const base = {
    procId: "fio-a-fio", dateIso: "2026-12-11", time: "14:00",
    clientName: "Maria Silva", notificationPreference: "whatsapp",
  };
  const national = validateAndResolveBooking({ ...base, clientPhone: "(21) 99999-8888" }, FIXED_NOW);
  assert.equal(national.ok, true);
  assert.equal(national.booking.clientPhone, "21999998888");
  const international = validateAndResolveBooking({ ...base, clientPhone: "+55 21 99999-8888" }, FIXED_NOW);
  assert.equal(international.ok, true);
  assert.equal(international.booking.clientPhone, "21999998888");
});

test("rejeita telefone fixo, celular sem DDD e número móvel inválido para WhatsApp", () => {
  const base = {
    procId: "fio-a-fio", dateIso: "2026-12-11", time: "14:00",
    clientName: "Maria Silva", notificationPreference: "whatsapp",
  };
  for (const clientPhone of ["2133334444", "999998888", "2199998888", "00999998888"]) {
    assert.equal(validateAndResolveBooking({ ...base, clientPhone }, FIXED_NOW).ok, false);
  }
});

test("e-mail é obrigatório e validado quando a preferência é e-mail", () => {
  const base = {
    procId: "fio-a-fio", dateIso: "2026-12-11", time: "14:00",
    clientName: "Maria Silva", clientPhone: "", notificationPreference: "email",
  };
  assert.equal(validateAndResolveBooking({ ...base, clientEmail: "maria@" }, FIXED_NOW).ok, false);
  assert.equal(validateAndResolveBooking({ ...base, clientEmail: "maria@example.com" }, FIXED_NOW).ok, true);
});

test("backend aplica janela de 30 dias e antecedência mínima sem pausa fixa", () => {
  const base = {
    clientName: "Maria Silva",
    clientPhone: "21999998888",
    notificationPreference: "whatsapp",
  };

  assert.equal(validateAndResolveBooking({
    ...base, procId: "fio-a-fio", dateIso: "2027-01-09", time: "09:00",
  }, FIXED_NOW).ok, true);
  assert.equal(validateAndResolveBooking({
    ...base, procId: "fio-a-fio", dateIso: "2027-01-11", time: "09:00",
  }, FIXED_NOW).ok, false);

  const oneHourBefore = Date.parse("2026-12-11T08:00:00-03:00");
  assert.equal(validateAndResolveBooking({
    ...base, procId: "manutencao-fio-a-fio", dateIso: "2026-12-11", time: "09:00",
  }, oneHourBefore).ok, true);
  assert.equal(validateAndResolveBooking({
    ...base, procId: "manutencao-fio-a-fio", dateIso: "2026-12-11", time: "09:00",
  }, oneHourBefore + 60_000).ok, false);

  assert.equal(validateAndResolveBooking({
    ...base, procId: "fio-a-fio", dateIso: "2026-12-11", time: "10:30",
  }, FIXED_NOW).ok, true);
  assert.equal(validateAndResolveBooking({
    ...base, procId: "volume-brasileiro", dateIso: "2026-12-11", time: "10:30",
  }, FIXED_NOW).ok, true);
  assert.equal(validateAndResolveBooking({
    ...base, procId: "volume-russo", dateIso: "2026-12-11", time: "10:30",
  }, FIXED_NOW).ok, true);
});

const {
  PAGBANK_SANDBOX_BASE_URL,
  createPagBankClient,
  getPagBankConfig,
  getPagBankSandboxStatus,
} = require("./pagbank");

test("PagBank: configuração é exclusiva do Sandbox e exige token", () => {
  assert.equal(getPagBankConfig({}).configured, false);
  assert.equal(getPagBankConfig({}).reason, "missing_access_token");

  const production = getPagBankConfig({
    PAGBANK_ENVIRONMENT: "production",
    PAGBANK_ACCESS_TOKEN: "token-de-teste",
  });
  assert.equal(production.configured, false);
  assert.equal(production.baseUrl, null);
  assert.equal(production.reason, "unsupported_environment");

  const sandbox = getPagBankConfig({
    PAGBANK_ENVIRONMENT: "sandbox",
    PAGBANK_ACCESS_TOKEN: "token-de-teste",
  });
  assert.equal(sandbox.configured, true);
  assert.equal(sandbox.baseUrl, PAGBANK_SANDBOX_BASE_URL);
});

test("PagBank: verifyAuthentication usa leitura inofensiva e não expõe o token", async () => {
  const calls = [];
  const fetchMock = async (url, options) => {
    calls.push({ url: String(url), options });
    return {
      ok: false,
      status: 404,
      async json() {
        return { error_messages: [{ code: "NOT_FOUND", description: "Not Found" }] };
      },
    };
  };

  const status = await getPagBankSandboxStatus({
    fetchImpl: fetchMock,
    env: { PAGBANK_ENVIRONMENT: "sandbox", PAGBANK_ACCESS_TOKEN: "token-secreto-de-teste" },
  });

  assert.equal(status.configured, true);
  assert.equal(status.environment, "sandbox");
  assert.equal(status.authenticated, true);
  assert.equal(status.httpStatus, 404);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.startsWith(`${PAGBANK_SANDBOX_BASE_URL}/orders/ORDE_`), true);
  assert.equal(calls[0].options.method, "GET");
  assert.equal(calls[0].options.headers.Authorization, "Bearer token-secreto-de-teste");
  assert.equal(JSON.stringify(status).includes("token-secreto-de-teste"), false);
});

test("PagBank: token recusado retorna authenticated=false sem vazar credencial", async () => {
  const fetchMock = async () => ({
    ok: false,
    status: 401,
    async json() {
      return { error_messages: [{ code: "UNAUTHORIZED", description: "token-secreto-de-teste" }] };
    },
  });

  const status = await getPagBankSandboxStatus({
    fetchImpl: fetchMock,
    env: { PAGBANK_ENVIRONMENT: "sandbox", PAGBANK_ACCESS_TOKEN: "token-secreto-de-teste" },
  });

  assert.equal(status.authenticated, false);
  assert.equal(status.httpStatus, 401);
  assert.equal(JSON.stringify(status).includes("token-secreto-de-teste"), false);
});

test("PagBank: cliente rejeita URL base fora do Sandbox e pedido inválido", async () => {
  assert.throws(
    () => createPagBankClient({
      config: {
        configured: true,
        environment: "production",
        baseUrl: "https://api.pagseguro.com",
        accessToken: "token-de-teste",
        reason: null,
      },
    }),
    /restrito ao Sandbox/
  );

  const client = createPagBankClient({
    fetchImpl: async () => { throw new Error("não deveria chamar a rede"); },
    env: { PAGBANK_ENVIRONMENT: "sandbox", PAGBANK_ACCESS_TOKEN: "token-de-teste" },
  });
  await assert.rejects(() => client.getOrder("pedido-invalido"), /inválido/);
});

test("GET /pagbank/sandbox/status retorna diagnóstico sanitizado", async () => {
  await withServer(
    {
      pagbankStatusFn: async () => ({
        configured: true,
        environment: "sandbox",
        reason: null,
        authenticated: true,
        httpStatus: 404,
      }),
    },
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/pagbank/sandbox/status`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.pagbank.configured, true);
      assert.equal(body.pagbank.environment, "sandbox");
      assert.equal(body.pagbank.authenticated, true);
      assert.equal(JSON.stringify(body).toLowerCase().includes("token"), false);
    }
  );
});

test("PagBank: cliente envia AbortSignal de timeout para fetchImpl", async () => {
  let receivedSignal = null;
  const fetchMock = async (_url, options) => {
    receivedSignal = options.signal;
    return {
      ok: false,
      status: 404,
      async json() {
        return { error_messages: [{ code: "NOT_FOUND" }] };
      },
    };
  };

  const status = await getPagBankSandboxStatus({
    fetchImpl: fetchMock,
    env: { PAGBANK_ENVIRONMENT: "sandbox", PAGBANK_ACCESS_TOKEN: "token-de-teste" },
    timeoutMs: 2500,
  });

  assert.equal(status.authenticated, true);
  assert.equal(receivedSignal instanceof AbortSignal, true);
});

test("GET /pagbank/sandbox/status não cacheia authenticated=false e usa config no erro 502", async () => {
  let calls = 0;
  let authResult = false;

  await withServer(
    {
      pagbankEnv: { PAGBANK_ENVIRONMENT: "sandbox", PAGBANK_ACCESS_TOKEN: "token-de-teste" },
      pagbankStatusFn: async () => {
        calls += 1;
        return {
          configured: true,
          environment: "sandbox",
          reason: null,
          authenticated: authResult,
          httpStatus: authResult ? 404 : 401,
        };
      },
    },
    async (baseUrl) => {
      const r1 = await fetch(`${baseUrl}/pagbank/sandbox/status`);
      assert.equal(r1.status, 200);
      assert.equal((await r1.json()).pagbank.authenticated, false);

      const r2 = await fetch(`${baseUrl}/pagbank/sandbox/status`);
      assert.equal(r2.status, 200);
      assert.equal((await r2.json()).pagbank.authenticated, false);
      assert.equal(calls, 2);

      authResult = true;
      const r3 = await fetch(`${baseUrl}/pagbank/sandbox/status`);
      assert.equal((await r3.json()).pagbank.authenticated, true);
      const r4 = await fetch(`${baseUrl}/pagbank/sandbox/status`);
      assert.equal((await r4.json()).pagbank.authenticated, true);
      assert.equal(calls, 3);
    }
  );

  await withServer(
    {
      pagbankEnv: {},
      pagbankStatusFn: async () => {
        throw new Error("timeout simulado");
      },
    },
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/pagbank/sandbox/status`);
      assert.equal(res.status, 502);
      const body = await res.json();
      assert.equal(body.ok, false);
      assert.equal(body.pagbank.configured, false);
      assert.equal(body.pagbank.authenticated, false);
    }
  );
});

test("POST /pagbank/sandbox/webhook valida autenticidade, reconfirma e deduplica", async () => {
  const crypto = require("crypto");
  const token = "token-de-teste";
  const payload = {
    id: "ORDE_0964CDBB-5641-4309-8EC5-DECE2903BB34",
    reference_id: "teste-webhook",
    customer: { name: "Cliente Teste", email: "cliente.teste@example.com" },
    charges: [{
      id: "CHAR_A0F4E9AF-A140-45E9-8098-CC9D5AB22BD3",
      status: "PAID",
      amount: { value: 1000, currency: "BRL" },
      payment_method: { type: "CREDIT_CARD" },
    }],
  };
  const rawBody = JSON.stringify(payload);
  const authenticity = crypto.createHash("sha256").update(`${token}-${rawBody}`).digest("hex");
  let orderLookups = 0;

  await withServer(
    {
      pagbankEnv: { PAGBANK_ENVIRONMENT: "sandbox", PAGBANK_ACCESS_TOKEN: token },
      pagbankWebhookOrderFn: async (orderId) => {
        orderLookups += 1;
        assert.equal(orderId, payload.id);
        return payload;
      },
    },
    async (baseUrl) => {
      const post = (headers) => fetch(`${baseUrl}/pagbank/sandbox/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: rawBody,
      });

      const forged = await post({ "x-authenticity-token": "0".repeat(64) });
      assert.equal(forged.status, 401);

      // Sandbox nem sempre assina: sem header, o pedido é aceito somente
      // após reconfirmação na API, e a reentrega assinada deduplica.
      const missing = await post({});
      assert.equal(missing.status, 200);
      const missingBody = await missing.json();
      assert.equal(missingBody.duplicate, false);
      assert.equal(missingBody.charges[0].status, "PAID");
      assert.equal(JSON.stringify(missingBody).includes("cliente.teste@example.com"), false);
      assert.equal(orderLookups, 1);

      const first = await post({ "x-authenticity-token": authenticity });
      assert.equal(first.status, 200);
      const firstBody = await first.json();
      assert.equal(firstBody.ok, true);
      assert.equal(firstBody.duplicate, true);
      assert.equal(orderLookups, 1);

      const redelivery = await post({ "x-authenticity-token": authenticity });
      assert.equal(redelivery.status, 200);
      assert.equal((await redelivery.json()).duplicate, true);
      assert.equal(orderLookups, 1);
    }
  );
});

test("POST /pagbank/sandbox/webhook sem configuração retorna 503", async () => {
  await withServer({ pagbankEnv: {} }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/pagbank/sandbox/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(res.status, 503);
  });
});

test("POST /pagbank/sandbox/webhook resume notificação avulsa CHAR_ com campos na raiz", async () => {
  const crypto = require("crypto");
  const token = "token-de-teste";
  const payload = {
    id: "CHAR_A0F4E9AF-A140-45E9-8098-CC9D5AB22BD3",
    reference_id: "teste-webhook-charge",
    status: "PAID",
    amount: { value: 1000, currency: "BRL" },
    payment_method: { type: "CREDIT_CARD" },
    customer: { name: "Cliente Teste", email: "cliente.teste@example.com" },
  };
  const rawBody = JSON.stringify(payload);
  const authenticity = crypto.createHash("sha256").update(`${token}-${rawBody}`).digest("hex");

  await withServer(
    { pagbankEnv: { PAGBANK_ENVIRONMENT: "sandbox", PAGBANK_ACCESS_TOKEN: token } },
    async (baseUrl) => {
      const unsigned = await fetch(`${baseUrl}/pagbank/sandbox/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: rawBody,
      });
      assert.equal(unsigned.status, 401);

      const res = await fetch(`${baseUrl}/pagbank/sandbox/webhook`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-authenticity-token": authenticity,
        },
        body: rawBody,
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.charges.length, 1);
      assert.equal(body.charges[0].id, payload.id);
      assert.equal(body.charges[0].status, "PAID");
      assert.equal(body.charges[0].amountCents, 1000);
      assert.equal(body.charges[0].method, "CREDIT_CARD");
      assert.equal(JSON.stringify(body).includes("cliente.teste@example.com"), false);
    }
  );
});
