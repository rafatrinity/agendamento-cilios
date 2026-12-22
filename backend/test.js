const test = require("node:test");
const assert = require("node:assert/strict");
const {
  PROCEDURES_CATALOG,
  createAppServer,
  createCalendarScheduleBlocks,
  newWhatsAppTemplatesEnabled,
  sendNewBookingWhatsAppTemplate,
  sendProfessionalWhatsAppNotification,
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
    },
    FIXED_NOW
  );

  assert.equal(result.ok, true);
  assert.equal(result.booking.procName, PROCEDURES_CATALOG["volume-russo"].name);
  assert.equal(result.booking.durationMin, 150);
  assert.equal(result.booking.priceFormatted, "R$ 180,00");
});


test("duração efetiva aceita Russo às 18h até 21h e não duplica remoção avulsa", () => {
  const russian = validateAndResolveBooking({
    procId: "volume-russo",
    dateIso: "2026-12-11",
    time: "18:00",
    clientName: "Maria Silva",
    clientPhone: "21999998888",
    intakeRemoval: "yes",
  }, FIXED_NOW);
  assert.equal(russian.ok, true);
  assert.equal(russian.booking.durationMin, 180);
  assert.equal(russian.booking.basePrice, 180);
  assert.equal(russian.booking.removalAddonPrice, 30);
  assert.equal(russian.booking.price, 210);
  assert.equal(russian.booking.end.toISOString(), "2026-12-12T00:00:00.000Z");

  const catalog = {
    ...PROCEDURES_CATALOG,
    "remocao-cilios": {
      id: "remocao-cilios", name: "Remoção de extensão", available: true,
      durationMin: 45, price: 50,
    },
  };
  const removalOnly = validateAndResolveBooking({
    procId: "remocao-cilios",
    dateIso: "2026-12-11",
    time: "18:00",
    clientName: "Maria Silva",
    clientPhone: "21999998888",
    intakeRemoval: "yes",
  }, FIXED_NOW, catalog);
  assert.equal(removalOnly.ok, true);
  assert.equal(removalOnly.booking.durationMin, 45);
  assert.equal(removalOnly.booking.price, 50);
  assert.equal(removalOnly.booking.removalAddonPrice, 0);
  assert.equal(removalOnly.booking.intakeRemoval, "no");
  const remoteAddon = validateAndResolveBooking({
    procId: "volume-russo", dateIso: "2026-12-11", time: "14:00",
    clientName: "Maria Silva", clientPhone: "21999998888", intakeRemoval: "yes",
  }, FIXED_NOW, { ...PROCEDURES_CATALOG, remocao: { ...PROCEDURES_CATALOG.remocao, price: 40, durationMin: 45 } });
  assert.equal(remoteAddon.booking.durationMin, 195);
  assert.equal(remoteAddon.booking.price, 220);
});

test("backend aceita somente os seis horários de início publicados", () => {
  for (const time of ["09:00", "18:30", "07:30", "19:00"]) {
    const result = validateAndResolveBooking({
      procId: "volume-brasileiro",
      dateIso: "2026-12-11",
      time,
      clientName: "Maria Silva",
      clientPhone: "21999998888",
    }, FIXED_NOW);
    assert.equal(result.ok, false, `Horário não permitido: ${time}`);
  }
});

test("intake mínimo aceita sensibilidade e remoção e limita observações", () => {
  const result = validateAndResolveBooking(
    {
      procId: "volume-brasileiro",
      dateIso: "2026-12-11",
      time: "10:00",
      clientName: "Maria Silva",
      clientPhone: "21999998888",
      intakeSensitivity: "yes",
      intakeRemoval: "yes",
      intakeNotes: "Prefiro um efeito discreto.",
    },
    FIXED_NOW
  );

  assert.equal(result.ok, true);
  assert.equal(result.booking.intakeSensitivity, "yes");
  assert.equal(result.booking.intakeRemoval, "yes");
  assert.equal(result.booking.durationMin, 150);
  assert.equal(result.booking.end.toISOString(), "2026-12-11T15:30:00.000Z");
  assert.equal(result.booking.intakeNotes, "Prefiro um efeito discreto.");
});

test("intake sanitiza respostas fora das opções e trunca observações acima de 300 caracteres", () => {
  const result = validateAndResolveBooking(
    {
      procId: "volume-brasileiro",
      dateIso: "2026-12-11",
      time: "10:00",
      clientName: "Maria Silva",
      clientPhone: "21999998888",
      intakeSensitivity: "allergic",
      intakeRemoval: "maybe",
      intakeNotes: "x".repeat(350),
    },
    FIXED_NOW
  );

  assert.equal(result.ok, true);
  assert.equal(result.booking.intakeSensitivity, "");
  assert.equal(result.booking.intakeRemoval, "no");
  assert.equal(result.booking.intakeNotes.length, 300);
  assert.equal(result.booking.intakeNotes, "x".repeat(300));
});

test("rejeita procedimento inexistente, data inválida, passado, domingo e pós-fechamento", () => {
  const cases = [
    { procId: "inexistente", dateIso: "2026-12-11", time: "10:00" },
    { procId: "volume-brasileiro", dateIso: "2026-02-30", time: "10:00" },
    { procId: "volume-brasileiro", dateIso: "2026-12-10", time: "10:00" }, // passado
    { procId: "volume-brasileiro", dateIso: "2026-12-13", time: "10:00" }, // domingo
    { procId: "volume-brasileiro", dateIso: "2026-12-11", time: "07:30" }, // antes das 08:00
    { procId: "volume-russo", dateIso: "2026-12-11", time: "19:00" }, // início após 18:00
  ];

  for (const overrides of cases) {
    const res = validateAndResolveBooking(
      {
        clientName: "Maria Silva",
        clientPhone: "21999998888",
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
        procId: "volume-brasileiro",
        dateIso: "2026-12-11",
        time: "10:00",
        clientName: "Maria Silva",
        clientPhone: "21999998888",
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
      procId: "volume-brasileiro",
      durationMin: 5, // tentativa de adulteração
      priceFormatted: "R$ 0,01",
      dateIso: "2026-12-12",
      time: "12:00",
      clientName: "Ana Paula",
      clientPhone: "21988887777",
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
    assert.match(capturedEventBody.summary, /^Volume Brasileiro - Ana Paula$/);
    assert.match(capturedEventBody.description, /R\$ 130,00/);
    assert.doesNotMatch(capturedEventBody.description, /Primeira vez\/manutenção/);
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
        procId: "volume-brasileiro",
        dateIso: "2026-12-11",
        time: "10:00",
        clientName: "Maria Silva",
        clientPhone: "21999998888",
      }),
    });

    assert.equal(res.status, 502);
    assert.equal(createEventCalled, false);
  });
});

test("POST /book alerta calendar_freebusy_failed quando freeBusy falha com 403/5xx, sem alertar em 4xx comum", async () => {
  for (const status of [403, 503, 400]) {
    const alerts = [];
    let createEventCalled = false;
    const fetchMock = async (url) => {
      if (String(url).includes("/freeBusy")) {
        return {
          ok: false,
          status,
          async text() { return "erro freeBusy"; },
          async json() { return {}; },
        };
      }
      if (String(url).includes("/events")) createEventCalled = true;
      throw new Error(`URL inesperada: ${url}`);
    };
    const alerter = {
      async report(type, details) { alerts.push({ type, details }); },
    };

    await withServer({ fetchImpl: fetchMock, alerter }, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/book`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          procId: "volume-brasileiro",
          dateIso: "2026-12-11",
          time: "10:00",
          clientName: "Maria Silva",
          clientPhone: "21999998888",
        }),
      });

      assert.equal(res.status, status);
      assert.equal(createEventCalled, false);
      if (status === 400) {
        assert.deepEqual(alerts, []);
      } else {
        assert.deepEqual(alerts, [
          { type: "calendar_freebusy_failed", details: { status } },
        ]);
      }
    });
  }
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
        procId: "volume-brasileiro",
        dateIso: "2026-12-12",
        time: "08:00",
        clientName: "Ana Paula",
        clientPhone: "21988887777",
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
    procId: "volume-brasileiro",
    dateIso: "2026-12-11",
    time: "10:00",
    clientName: "Maria Silva",
    clientPhone: "21999998888",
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
      "volume-brasileiro": [130, 120],
      "volume-russo": [180, 150],
      "remocao": [30, 30],
      "fio-a-fio": [150, 90],
      "volume-egipcio": [200, 120],
      "manutencao-brasileiro": [100, 60],
      "manutencao-russo": [130, 90],
      "manutencao-fio-a-fio": [100, 60],
      "manutencao-egipcio": [135, 75],
    }
  );
});

test("rejeita procedimentos indisponíveis no momento", () => {
  for (const procId of ["fio-a-fio", "volume-egipcio", "manutencao-fio-a-fio", "manutencao-egipcio"]) {
    const res = validateAndResolveBooking(
      { procId, dateIso: "2026-12-11", time: "10:00", clientName: "Maria Silva", clientPhone: "21999998888" },
      FIXED_NOW
    );
    assert.equal(res.ok, false, procId);
    assert.equal(res.status, 400);
    assert.match(res.error, /indisponível/i);
  }
});

test("regras de passado respeitam America/Sao_Paulo na virada do dia em UTC", () => {
  // 02:30 UTC de 11/12 ainda é 23:30 de 10/12 em São Paulo.
  const nowMs = Date.parse("2026-12-11T02:30:00Z");
  const payload = {
    procId: "volume-brasileiro",
    clientName: "Maria Silva",
    clientPhone: "21999998888",
  };

  const nextLocalDay = validateAndResolveBooking(
    { ...payload, dateIso: "2026-12-11", time: "08:00" },
    nowMs
  );
  assert.equal(nextLocalDay.ok, true);
  assert.equal(nextLocalDay.booking.start.toISOString(), "2026-12-11T11:00:00.000Z");

  const previousLocalDay = validateAndResolveBooking(
    { ...payload, dateIso: "2026-12-10", time: "18:00" },
    nowMs
  );
  assert.equal(previousLocalDay.ok, false);

  const exactlyNow = validateAndResolveBooking(
    { ...payload, dateIso: "2026-12-11", time: "08:00" },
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

test("issue #179: novo template preserva procId e verifyPixBooking aceita eventos novos e legados", async () => {
  const previousFlag = process.env.WHATSAPP_NEW_TEMPLATES_ENABLED;
  process.env.WHATSAPP_NEW_TEMPLATES_ENABLED = "true";
  let eventDescription = "";
  let eventDescriptionForVerification = "";
  const fetchMock = async (url, options = {}) => {
    const target = String(url);
    if (target.includes("/freeBusy")) return freeBusyResponse();
    if (target.includes("/events") && options.method === "POST") {
      eventDescription = JSON.parse(options.body).description;
      return {
        ok: true, status: 200,
        async json() { return { id: "evt-template-proc-id", htmlLink: "https://example.com/event" }; },
      };
    }
    if (target.includes("/events/evt-template-proc-id") || target.includes("/events/evt-legacy-proc-id")) {
      const requestedEventId = target.endsWith("/evt-legacy-proc-id")
        ? "evt-legacy-proc-id"
        : "evt-template-proc-id";
      return {
        ok: true, status: 200,
        async json() {
          return {
            id: requestedEventId,
            status: "confirmed",
            created: new Date(FIXED_NOW - 60_000).toISOString(),
            description: eventDescriptionForVerification,
          };
        },
      };
    }
    throw new Error(`URL inesperada: ${url}`);
  };

  try {
    await withServer({ fetchImpl: fetchMock }, async (baseUrl) => {
      const booked = await postBooking(baseUrl, validBookingPayload());
      assert.equal(booked.status, 201);
      assert.match(eventDescription, /Procedimento: Volume Brasileiro \(volume-brasileiro\)\nCliente: Maria Silva/);

      const paymentOptions = pixServerOptions({
        fetchImpl: fetchMock,
        pixBookingVerifyFn: undefined,
        mercadopagoPixCreateFn: async (payload) => pixRawOrder(payload.referenceId),
      });
      await withServer(paymentOptions, async (paymentUrl) => {
        // Exercita o GET real do Calendar dentro de verifyPixBooking.
        eventDescriptionForVerification = eventDescription;
        const current = await postPixOrder(paymentUrl, { ...PIX_PAYLOAD, bookingEventId: "evt-template-proc-id" });
        assert.equal(current.status, 201, JSON.stringify(current.body));

        // Evento antigo: mesmo procedimento, mas sem o procId entre parênteses.
        eventDescriptionForVerification = eventDescription
          .replace(" (volume-brasileiro)", "");
        const legacy = await postPixOrder(paymentUrl, {
          ...PIX_PAYLOAD,
          bookingEventId: "evt-legacy-proc-id",
        });
        assert.equal(legacy.status, 201, JSON.stringify(legacy.body));
      });
    });
  } finally {
    if (previousFlag === undefined) delete process.env.WHATSAPP_NEW_TEMPLATES_ENABLED;
    else process.env.WHATSAPP_NEW_TEMPLATES_ENABLED = previousFlag;
  }
});

test("notificação vai só à profissional com os 7 parâmetros do template", async () => {
  const envKeys = [
    "META_ACCESS_TOKEN", "META_PHONE_NUMBER_ID",
    "META_PROFESSIONAL_TEMPLATE_NAME", "META_PROFESSIONAL_RECIPIENTS",
  ];
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    META_ACCESS_TOKEN: "meta-token-test",
    META_PHONE_NUMBER_ID: "1534197203101565",
  });
  delete process.env.META_PROFESSIONAL_TEMPLATE_NAME;
  delete process.env.META_PROFESSIONAL_RECIPIENTS;

  const whatsappCalls = [];
  const fetchMock = async (url, options) => {
    const target = String(url);
    if (target.includes("/freeBusy")) return freeBusyResponse();
    if (target.includes("/events")) {
      return { ok: true, status: 200,
        async json() { return { id: "evt-profissional", htmlLink: "https://example.com/event" }; } };
    }
    if (target.includes("graph.facebook.com")) {
      whatsappCalls.push(JSON.parse(options.body));
      return { ok: true, status: 200, async json() { return {}; } };
    }
    throw new Error(`URL inesperada: ${url}`);
  };

  try {
    await withServer({ fetchImpl: fetchMock }, async (baseUrl) => {
      const res = await postBooking(baseUrl, validBookingPayload({
        intakeNotes: "  Prefiro   efeito\ndiscreto. ",
      }));
      const body = await res.json();
      assert.equal(res.status, 201);
      assert.deepEqual(body.notifications, [
        { channel: "whatsapp", recipient: "***7006", status: "sent" },
        { channel: "whatsapp", recipient: "***4875", status: "sent" },
      ]);
    });
  } finally {
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
  }

  assert.deepEqual(whatsappCalls.map((call) => call.to),
    ["5521974527006", "5521973844875"]);
  assert.ok(!whatsappCalls.some((call) => call.to === "5521999998888"));
  for (const call of whatsappCalls) {
    assert.equal(call.template.name, "notificacao_profissional");
    assert.equal(call.template.language.code, "pt_BR");
    assert.deepEqual(
      call.template.components[0].parameters.map((param) => param.text),
      [
        "Maria Silva",
        PROCEDURES_CATALOG["volume-brasileiro"].name,
        "11/12/2026",
        "10:00",
        "5521999998888",
        "Prefiro efeito discreto.",
        encodeURIComponent(
          "Oi, Maria Silva! Aqui é a Amanda, do Atelier Cílios ✨ Posso confirmar seu agendamento? 😊"
        ),
      ]
    );
  }
});

test("falha de WhatsApp à profissional não desfaz reserva e usa Sem observações", async () => {
  const envKeys = [
    "META_ACCESS_TOKEN", "META_PHONE_NUMBER_ID",
    "META_PROFESSIONAL_TEMPLATE_NAME", "META_PROFESSIONAL_RECIPIENTS",
  ];
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    META_ACCESS_TOKEN: "meta-token-test",
    META_PHONE_NUMBER_ID: "1534197203101565",
    META_PROFESSIONAL_RECIPIENTS: "5521974527006",
  });
  delete process.env.META_PROFESSIONAL_TEMPLATE_NAME;

  let templateParams;
  const fetchMock = async (url, options) => {
    const target = String(url);
    if (target.includes("/freeBusy")) return freeBusyResponse();
    if (target.includes("/events")) {
      return { ok: true, status: 200,
        async json() { return { id: "evt-falha-notificacao", htmlLink: "https://example.com/event" }; } };
    }
    if (target.includes("graph.facebook.com")) {
      templateParams = JSON.parse(options.body).template.components[0].parameters;
      return { ok: false, status: 502, async text() { return "provider unavailable"; } };
    }
    throw new Error(`URL inesperada: ${url}`);
  };

  try {
    await withServer({ fetchImpl: fetchMock }, async (baseUrl) => {
      const res = await postBooking(baseUrl, validBookingPayload());
      const body = await res.json();
      assert.equal(res.status, 201);
      assert.equal(body.ok, true);
      assert.deepEqual(body.notifications, [
        { channel: "whatsapp", recipient: "***7006", status: "failed" },
      ]);
    });
  } finally {
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
  }
  assert.equal(templateParams[5].text, "Sem observações");
});

test("sem credenciais Meta a notificação retorna not_configured por destinatário", async () => {
  const envKeys = ["META_ACCESS_TOKEN", "META_PHONE_NUMBER_ID", "META_PROFESSIONAL_RECIPIENTS"];
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  for (const key of envKeys) delete process.env[key];

  const fetchMock = async (url) => {
    const target = String(url);
    if (target.includes("/freeBusy")) return freeBusyResponse();
    if (target.includes("/events")) {
      return { ok: true, status: 200,
        async json() { return { id: "evt-sem-meta", htmlLink: "https://example.com/event" }; } };
    }
    throw new Error(`URL inesperada: ${url}`);
  };

  try {
    await withServer({ fetchImpl: fetchMock }, async (baseUrl) => {
      const res = await postBooking(baseUrl, validBookingPayload());
      const body = await res.json();
      assert.equal(res.status, 201);
      assert.deepEqual(body.notifications.map((item) => item.status),
        ["not_configured", "not_configured"]);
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
    procId: "volume-brasileiro", dateIso: "2026-12-11", time: "14:00",
    clientName: "Maria Silva",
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
    procId: "volume-brasileiro", dateIso: "2026-12-11", time: "14:00",
    clientName: "Maria Silva",
  };
  for (const clientPhone of ["2133334444", "999998888", "2199998888", "00999998888"]) {
    assert.equal(validateAndResolveBooking({ ...base, clientPhone }, FIXED_NOW).ok, false);
  }
});

test("telefone é sempre obrigatório e campos legados de canal são ignorados", () => {
  const base = {
    procId: "volume-brasileiro", dateIso: "2026-12-11", time: "14:00",
    clientName: "Maria Silva", notificationPreference: "email",
    clientEmail: "maria@example.com",
  };
  assert.equal(validateAndResolveBooking({ ...base, clientPhone: "" }, FIXED_NOW).ok, false);
  const ok = validateAndResolveBooking({ ...base, clientPhone: "21999998888" }, FIXED_NOW);
  assert.equal(ok.ok, true);
  assert.equal(ok.booking.clientEmail, undefined);
  assert.equal(ok.booking.notificationPreference, undefined);
});

test("backend aplica janela de 30 dias e antecedência mínima sem pausa fixa", () => {
  const base = {
    clientName: "Maria Silva",
    clientPhone: "21999998888",
  };

  assert.equal(validateAndResolveBooking({
    ...base, procId: "volume-brasileiro", dateIso: "2027-01-09", time: "08:00",
  }, FIXED_NOW).ok, true);
  assert.equal(validateAndResolveBooking({
    ...base, procId: "volume-brasileiro", dateIso: "2027-01-11", time: "08:00",
  }, FIXED_NOW).ok, false);

  const oneHourBefore = Date.parse("2026-12-11T07:00:00-03:00");
  assert.equal(validateAndResolveBooking({
    ...base, procId: "manutencao-brasileiro", dateIso: "2026-12-11", time: "08:00",
  }, oneHourBefore).ok, true);
  assert.equal(validateAndResolveBooking({
    ...base, procId: "manutencao-brasileiro", dateIso: "2026-12-11", time: "08:00",
  }, oneHourBefore + 60_000).ok, false);

  assert.equal(validateAndResolveBooking({
    ...base, procId: "volume-brasileiro", dateIso: "2026-12-11", time: "10:00",
  }, FIXED_NOW).ok, true);
  assert.equal(validateAndResolveBooking({
    ...base, procId: "volume-brasileiro", dateIso: "2026-12-11", time: "10:00",
  }, FIXED_NOW).ok, true);
  assert.equal(validateAndResolveBooking({
    ...base, procId: "volume-russo", dateIso: "2026-12-11", time: "10:00",
  }, FIXED_NOW).ok, true);
});

// --- Pix Mercado Pago (#90): helpers compartilhados ------------------------
const { createMemoryPixStore } = require("./pix-store");
const { mercadoPagoPixReferenceId: pixReferenceId, pixPaymentState } = require("./index");

const PIX_ORDER_ID = "ORDTST11111111222243338444555555555555";
const PIX_PAYLOAD = {
  bookingEventId: "evento-calendario-90",
  procId: "volume-brasileiro",
  clientName: "Maria Silva",
  clientEmail: "maria.teste@example.com",
  amountCents: 1, // deve ser ignorado: valor vem do catálogo do servidor
};

function pixRawOrder(referenceId, status = "WAITING", orderId = PIX_ORDER_ID) {
  const mapped = {
    WAITING: ["action_required", "waiting_transfer"],
    PAID: ["processed", "accredited"],
    EXPIRED: ["canceled", "expired"],
    DECLINED: ["failed", "failed"],
    CANCELED: ["canceled", "canceled"],
  }[status] || ["action_required", "waiting_transfer"];
  return {
    id: orderId,
    type: "online",
    status: mapped[0],
    status_detail: mapped[1],
    total_amount: "123.50",
    external_reference: referenceId,
    payer: { email: "maria.teste@example.com" },
    transactions: {
      payments: [{
        id: "PAYTST11111111222243338444555555555555",
        status: mapped[0],
        status_detail: mapped[1],
        amount: "123.50",
        payment_method: {
          id: "pix",
          type: "bank_transfer",
          qr_code: "pix-copia-e-cola-teste",
          qr_code_base64: "aVZCT1J3MEtHZ28=",
          ticket_url: "https://www.mercadopago.com.br/payments/teste/ticket",
        },
      }],
    },
  };
}

function pixServerOptions(overrides = {}) {
  const store = overrides.pixStore || overrides.mercadopagoPixStore || createMemoryPixStore();
  return {
    mercadopagoEnv: {
      MERCADOPAGO_PIX_ENABLED: "true",
      MERCADOPAGO_ENVIRONMENT: "test",
      MERCADOPAGO_TEST_ACCESS_TOKEN: "token-de-teste",
    },
    paidFollowUpFn: async () => {},
    pixBookingVerifyFn: async () => ({ procId: "volume-brasileiro", createdAtMs: FIXED_NOW }),
    mercadopagoPixCreateFn: async (payload) => pixRawOrder(payload.referenceId),
    mercadopagoPixGetFn: async () => pixRawOrder(pixReferenceId(PIX_PAYLOAD.bookingEventId), "PAID"),
    ...overrides,
    pixStore: store,
    mercadopagoPixStore: store,
  };
}

async function postPixOrder(baseUrl, payload = PIX_PAYLOAD) {
  const res = await fetch(`${baseUrl}/mercadopago/pix/orders`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: await res.json() };
}

// --- Store Firestore do Pix: unidade com fetch mockado (#90) ----------------
const { createConfiguredMercadoPagoPixStore, createFirestorePixStore } = require("./pix-store");

function firestoreMockFetch(responses) {
  const calls = [];
  const queue = [...responses];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    const next = queue.shift() || { status: 200, payload: {} };
    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      async json() { return next.payload; },
    };
  };
  return { calls, fetchImpl };
}

const FIRESTORE_RECORD = {
  referenceId: "mp90-abc",
  orderId: PIX_ORDER_ID,
  status: "WAITING",
  amountCents: 12350,
};


// --- Acompanhamento de pagamento confirmado (Pix PAID) --------------
function paidFollowUpFetchMock({ whatsappStatus = 200, description = null } = {}) {
  const calls = { calendarPatch: [], whatsapp: [] };
  const event = {
    id: "evento-pago",
    summary: "Volume Brasileiro - Maria Silva",
    description: description || "Procedimento: Volume Brasileiro (volume-brasileiro)\n"
      + "Cliente: Maria Silva\nWhatsApp: 21999998888\nValor: R$ 130,00\n"
      + "Pagamento: cliente clicou em pagar antecipado — aguardando pagamento; "
      + "se não pagar, agendamento NÃO PAGO pelo valor cheio R$ 130,00\n"
      + "Intake mínimo:\nObservações: nenhuma",
    start: { dateTime: "2026-12-11T13:00:00.000Z", timeZone: "America/Sao_Paulo" },
    end: { dateTime: "2026-12-11T15:00:00.000Z", timeZone: "America/Sao_Paulo" },
    extendedProperties: { private: {} },
  };
  const fetchImpl = async (url, options = {}) => {
    const text = String(url);
    if (text.includes("graph.facebook.com")) {
      calls.whatsapp.push(JSON.parse(options.body));
      return {
        ok: whatsappStatus < 300, status: whatsappStatus,
        async json() { return {}; }, async text() { return ""; },
      };
    }
    if (text.includes("/events/")) {
      if ((options.method || "GET") === "PATCH") {
        calls.calendarPatch.push(JSON.parse(options.body));
        return { ok: true, status: 200, async json() { return event; } };
      }
      return { ok: true, status: 200, async json() { return event; } };
    }
    throw new Error(`URL inesperada: ${url}`);
  };
  return { calls, fetchImpl };
}

function withMetaEnv(fn) {
  const keys = ["META_ACCESS_TOKEN", "META_PHONE_NUMBER_ID", "META_PROFESSIONAL_RECIPIENTS"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.META_ACCESS_TOKEN = "meta-token-test";
  process.env.META_PHONE_NUMBER_ID = "1534197203101565";
  process.env.META_PROFESSIONAL_RECIPIENTS = "5521974527006";
  return Promise.resolve().then(fn).finally(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
}

test("Pix PAID: atualiza Calendar como pago e avisa profissional uma única vez", async () => {
  await withMetaEnv(async () => {
    const { calls, fetchImpl } = paidFollowUpFetchMock();
    const options = pixServerOptions({ fetchImpl, paidFollowUpFn: undefined });
    await withServer(options, async (baseUrl) => {
      await postPixOrder(baseUrl);
      const paid = await fetch(`${baseUrl}/mercadopago/pix/orders/${PIX_ORDER_ID}`);
      assert.equal((await paid.json()).order.status, "PAID");
      // Polling repetido não duplica mensagem nem PATCH.
      const again = await fetch(`${baseUrl}/mercadopago/pix/orders/${PIX_ORDER_ID}`);
      assert.equal((await again.json()).order.status, "PAID");

      assert.equal(calls.whatsapp.length, 1);
      assert.equal(calls.whatsapp[0].to, "5521974527006");
      assert.match(calls.whatsapp[0].text.body, /Pagamento confirmado/);
      assert.match(calls.whatsapp[0].text.body, /Maria Silva pagou antecipado no Pix/);
      assert.match(calls.whatsapp[0].text.body, /R\$ 123,50/);
      assert.doesNotMatch(calls.whatsapp[0].text.body, /52998224725|maria\.teste/);
      assert.equal(calls.calendarPatch.length, 1);
      assert.match(calls.calendarPatch[0].description, /Pagamento: PAGO antecipado no Pix/);
      assert.doesNotMatch(calls.calendarPatch[0].description, /NÃO PAGO/);
      assert.equal(
        calls.calendarPatch[0].extendedProperties.private.paymentState, "paid_discount"
      );
      const stored = await options.pixStore.getByOrderId(PIX_ORDER_ID);
      assert.ok(stored.paidFollowUpSentAt);
      assert.ok(stored.paidCalendarUpdatedAt);
    });
  });
});

test("Falha do aviso de pago gera alerta e não quebra o polling PAID", async () => {
  await withMetaEnv(async () => {
    const { fetchImpl } = paidFollowUpFetchMock({ whatsappStatus: 500 });
    const alerts = [];
    const options = pixServerOptions({
      fetchImpl,
      paidFollowUpFn: undefined,
      alerter: { report: async (type, details) => { alerts.push({ type, details }); } },
    });
    await withServer(options, async (baseUrl) => {
      await postPixOrder(baseUrl);
      const paid = await fetch(`${baseUrl}/mercadopago/pix/orders/${PIX_ORDER_ID}`);
      assert.equal(paid.status, 200);
      assert.equal((await paid.json()).order.status, "PAID");
      assert.ok(alerts.some((a) => a.type === "paid_notification_failed"));
      const stored = await options.pixStore.getByOrderId(PIX_ORDER_ID);
      assert.equal(stored.status, "PAID");
      assert.equal(stored.paidFollowUpSentAt, undefined);
      assert.equal(stored.paidFollowUpClaimedAt, "");
    });
  });
});

// --- Reconciliação de pagamentos pendentes no servidor ---------------------
// Pix transparente pode ficar WAITING até expirar sem webhook (nunca
// houve pagamento) e pagamento confirmado com página fechada/webhook
// perdido precisa de follow-up mesmo assim: a varredura interna
// reconfirma pendentes recentes na API, sem depender do navegador.
const RECONCILE_SECRET = "segredo-reconcile-teste";

async function postReconcile(baseUrl, secret) {
  const headers = { "Content-Type": "application/json" };
  if (secret !== undefined) headers["x-reconcile-secret"] = secret;
  const res = await fetch(`${baseUrl}/internal/reconcile-payments`, {
    method: "POST",
    headers,
    body: "{}",
  });
  return { status: res.status, body: await res.json() };
}

test("Reconciliação: Pix WAITING vira PAID e dispara follow-up uma única vez", async () => {
  const followUps = [];
  const options = pixServerOptions({
    reconcileEnv: { PAYMENT_RECONCILE_SECRET: RECONCILE_SECRET },
    paidFollowUpFn: async (record, method) => { followUps.push({ record, method }); },
  });
  await withServer(options, async (baseUrl) => {
    const created = await postPixOrder(baseUrl);
    assert.equal(created.body.order.status, "WAITING");
    assert.equal(followUps.length, 0);

    const first = await postReconcile(baseUrl, RECONCILE_SECRET);
    assert.equal(first.status, 200);
    assert.equal(first.body.ok, true);
    assert.deepEqual(first.body.reconcile.mercadoPagoPix, {
      checked: 1, updated: 1, paid: 1, expired: 0, errors: 0, skipped: 0,
      followUpRetried: 0,
      unpaidFollowUpSent: 0,
    });
    assert.equal(first.body.reconcile.checked, 1);
    assert.equal(first.body.reconcile.paid, 1);
    // Resposta só com contagens: nenhum dado de pedido/cliente.
    assert.doesNotMatch(JSON.stringify(first.body), /ORDTST|maria\.teste|52998224725|pix-copia/);
    assert.equal((await options.pixStore.getByOrderId(PIX_ORDER_ID)).status, "PAID");
    assert.equal(followUps.length, 1);
    assert.equal(followUps[0].method, "mercadopago_pix");
    assert.equal(followUps[0].record.status, "PAID");

    // Segunda varredura não encontra pendente nem repete o follow-up.
    const second = await postReconcile(baseUrl, RECONCILE_SECRET);
    assert.equal(second.body.reconcile.checked, 0);
    assert.equal(second.body.reconcile.paid, 0);
    assert.equal(followUps.length, 1);
  });
});

test("Reconciliação: sem segredo configurado 503 fail-closed, segredo errado 401", async () => {
  let getCalls = 0;
  const countingGet = async () => { getCalls += 1; };
  // Sem PAYMENT_RECONCILE_SECRET: 503 mesmo mandando header.
  await withServer(
    pixServerOptions({ mercadopagoPixGetFn: countingGet }),
    async (baseUrl) => {
      assert.equal((await postReconcile(baseUrl)).status, 503);
      assert.equal((await postReconcile(baseUrl, RECONCILE_SECRET)).status, 503);
    }
  );
  // Com segredo: ausente/errado é 401 e nada é varrido; certo é 200.
  await withServer(
    pixServerOptions({
      reconcileEnv: { PAYMENT_RECONCILE_SECRET: RECONCILE_SECRET },
      mercadopagoPixGetFn: countingGet,
    }),
    async (baseUrl) => {
      assert.equal((await postReconcile(baseUrl)).status, 401);
      assert.equal((await postReconcile(baseUrl, "segredo-errado")).status, 401);
      assert.equal((await postReconcile(baseUrl, `${RECONCILE_SECRET}x`)).status, 401);
      const ok = await postReconcile(baseUrl, RECONCILE_SECRET);
      assert.equal(ok.status, 200);
      assert.equal(ok.body.reconcile.checked, 0);
    }
  );
  assert.equal(getCalls, 0);
});

test("Reconciliação: erro isolado com alerta, órfão >48h expira após última reconfirmação e vencido vira EXPIRED", async () => {
  const pixStore = createMemoryPixStore();
  const recent = new Date(FIXED_NOW - 10 * 60_000).toISOString();
  const seed = async (suffix, orderId, createdAt, expiresAt) => {
    await pixStore.create({
      referenceId: `mp90-${suffix}`,
      bookingEventId: `evento-${suffix}`,
      procId: "volume-brasileiro",
      orderId,
      status: "WAITING",
      amountCents: 12350,
      originalAmountCents: 13000,
      paymentState: "awaiting_payment",
      expiresAt,
      createdAt,
      updatedAt: createdAt,
    });
  };
  const futureExpiry = new Date(FIXED_NOW + 5 * 60_000).toISOString();
  await seed("erro", "ORDAAAAAAAAA111141118111111111111111", recent, futureExpiry);
  await seed("pago", PIX_ORDER_ID, recent, futureExpiry);
  await seed("velho", "ORDCCCCCCCCC333343338333333333333333",
    new Date(FIXED_NOW - 49 * 60 * 60_000).toISOString(), futureExpiry);
  await seed("vencido", "ORDDDDDDDDDD444444448444444444444444",
    recent, new Date(FIXED_NOW - 60_000).toISOString());

  const followUps = [];
  const alerts = [];
  const options = pixServerOptions({
    reconcileEnv: { PAYMENT_RECONCILE_SECRET: RECONCILE_SECRET },
    pixStore,
    paidFollowUpFn: async (record, method) => { followUps.push({ record, method }); },
    alerter: { report: async (type, details) => { alerts.push({ type, details }); } },
    mercadopagoPixGetFn: async (orderId) => {
      if (orderId.startsWith("ORDAAAA")) {
        const err = new Error("Mercado Pago respondeu HTTP 502.");
        err.status = 502;
        throw err;
      }
      if (orderId === PIX_ORDER_ID) return pixRawOrder("mp90-pago", "PAID");
      if (orderId.startsWith("ORDCCCC")) {
        // Órfão velho: última reconfirmação segue WAITING.
        return pixRawOrder("mp90-velho", "WAITING", orderId);
      }
      if (orderId.startsWith("ORDDDDD")) {
        return pixRawOrder("mp90-vencido", "WAITING", orderId);
      }
      throw new Error("pedido inesperado na reconciliação");
    },
  });
  await withServer(options, async (baseUrl) => {
    const result = await postReconcile(baseUrl, RECONCILE_SECRET);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.reconcile.mercadoPagoPix, {
      checked: 4, updated: 2, paid: 1, expired: 1, errors: 1, skipped: 0,
      followUpRetried: 0,
      unpaidFollowUpSent: 0,
    });
    assert.equal((await pixStore.getByReference("mp90-pago")).status, "PAID");
    assert.equal((await pixStore.getByReference("mp90-vencido")).status, "WAITING");
    assert.equal((await pixStore.getByReference("mp90-erro")).status, "WAITING");
    // Órfão >48h saiu do WAITING: não satura mais o listByStatus.
    const velho = await pixStore.getByReference("mp90-velho");
    assert.equal(velho.status, "EXPIRED");
    assert.ok(velho.reconcileOrphanedAt);
    assert.equal(followUps.length, 1);
    assert.equal(followUps[0].record.referenceId, "mp90-pago");
    assert.equal(alerts.filter((a) => a.type === "payment_reconcile_failed").length, 1);
    // listByStatus da memória respeita status e limite.
    assert.equal((await pixStore.listByStatus("WAITING", 1)).length, 1);
    assert.equal((await pixStore.listByStatus("WAITING", 100)).length, 2);
  });
});

test("Store Firestore: listByStatus usa runQuery por status com limite", async () => {
  const { calls, fetchImpl } = firestoreMockFetch([{
    status: 200,
    payload: [
      { document: { fields: {
        referenceId: { stringValue: "mp90-abc" },
        status: { stringValue: "WAITING" },
        amountCents: { integerValue: "12350" },
      } } },
      { readTime: "2026-12-10T15:00:00Z" },
    ],
  }]);
  const store = createFirestorePixStore({
    projectId: "projeto-teste",
    tokenFn: async () => "token-teste",
    fetchImpl,
  });
  const records = await store.listByStatus("WAITING", 5);
  assert.equal(records.length, 1);
  assert.equal(records[0].referenceId, "mp90-abc");
  assert.equal(records[0].amountCents, 12350);
  assert.match(calls[0].url, /:runQuery$/);
  const query = JSON.parse(calls[0].options.body).structuredQuery;
  assert.equal(query.where.fieldFilter.field.fieldPath, "status");
  assert.equal(query.where.fieldFilter.value.stringValue, "WAITING");
  assert.equal(query.limit, 5);
});


test("Reconciliação: órfãos velhos não saturam a varredura de pedidos novos", async () => {
  const pixStore = createMemoryPixStore();
  const seed = async (suffix, orderId, createdAtMs) => {
    await pixStore.create({
      referenceId: `mp90-${suffix}`,
      bookingEventId: `evento-${suffix}`,
      procId: "volume-brasileiro",
      orderId,
      status: "WAITING",
      amountCents: 12350,
      originalAmountCents: 13000,
      paymentState: "awaiting_payment",
      expiresAt: new Date(createdAtMs + 5 * 60_000).toISOString(),
      createdAt: new Date(createdAtMs).toISOString(),
      updatedAt: new Date(createdAtMs).toISOString(),
    });
  };
  // Três órfãos >48h inseridos antes do pedido novo: com limite 2 por
  // varredura, a primeira página é só de órfãos.
  await seed("orfao1", "ORD11111111AAAA41118111111111111111", FIXED_NOW - 72 * 60 * 60_000);
  await seed("orfao2", "ORD22222222AAAA42228222222222222222", FIXED_NOW - 71 * 60 * 60_000);
  await seed("orfao3", "ORD33333333AAAA43338333333333333333", FIXED_NOW - 70 * 60 * 60_000);
  await seed("novo", PIX_ORDER_ID, FIXED_NOW - 10 * 60_000);
  const followUps = [];
  const options = pixServerOptions({
    reconcileEnv: { PAYMENT_RECONCILE_SECRET: RECONCILE_SECRET },
    pixStore,
    reconcileLimitPerStatus: 2,
    paidFollowUpFn: async (record, method) => { followUps.push({ record, method }); },
    mercadopagoPixGetFn: async (orderId) => (orderId === PIX_ORDER_ID
      ? pixRawOrder("mp90-novo", "PAID")
      : pixRawOrder(`mp90-orfao${orderId[3]}`, "WAITING", orderId)),
  });
  await withServer(options, async (baseUrl) => {
    // Varreduras repetidas drenam os órfãos e alcançam o pedido novo.
    for (let i = 0; i < 4; i += 1) {
      const result = await postReconcile(baseUrl, RECONCILE_SECRET);
      assert.equal(result.status, 200);
    }
    assert.equal((await pixStore.getByReference("mp90-novo")).status, "PAID");
    assert.equal(followUps.length, 1);
    for (const suffix of ["orfao1", "orfao2", "orfao3"]) {
      assert.equal((await pixStore.getByReference(`mp90-${suffix}`)).status, "EXPIRED");
    }
    assert.equal((await pixStore.listByStatus("WAITING", 100)).length, 0);
  });
});

test("Reconciliação: retry do follow-up de PAID sem duplicar já enviado (#86)", async () => {
  const pixStore = createMemoryPixStore();
  const recent = new Date(FIXED_NOW - 10 * 60_000).toISOString();
  const seedPaid = async (suffix, extra = {}) => {
    await pixStore.create({
      referenceId: `mp90-${suffix}`,
      bookingEventId: `evento-${suffix}`,
      procId: "volume-brasileiro",
      orderId: `ORD${suffix.toUpperCase()}0000111141118111111111111111`,
      status: "PAID",
      amountCents: 12350,
      originalAmountCents: 13000,
      paymentState: "paid_discount",
      expiresAt: recent,
      createdAt: recent,
      updatedAt: recent,
      ...extra,
    });
  };
  // PAID cujo WhatsApp falhou na confirmação: sem paidFollowUpSentAt.
  await seedPaid("retry");
  // PAID já avisado: dedupe durável impede repetir.
  await seedPaid("avisado", { paidFollowUpSentAt: recent });
  let attempts = 0;
  const sent = [];
  const options = pixServerOptions({
    reconcileEnv: { PAYMENT_RECONCILE_SECRET: RECONCILE_SECRET },
    pixStore,
    paidFollowUpFn: async (record) => {
      attempts += 1;
      if (attempts === 1) throw new Error("WhatsApp indisponível");
      sent.push(record.referenceId);
    },
    mercadopagoPixGetFn: async () => { throw new Error("PAID não deve ser reconfirmado"); },
  });
  await withServer(options, async (baseUrl) => {
    const first = await postReconcile(baseUrl, RECONCILE_SECRET);
    assert.equal(first.body.reconcile.mercadoPagoPix.followUpRetried, 1);
    assert.equal(sent.length, 0);
    assert.equal(
      (await pixStore.getByReference("mp90-retry")).paidFollowUpSentAt, undefined
    );
    const second = await postReconcile(baseUrl, RECONCILE_SECRET);
    assert.equal(second.body.reconcile.mercadoPagoPix.followUpRetried, 1);
    assert.deepEqual(sent, ["mp90-retry"]);
    assert.ok((await pixStore.getByReference("mp90-retry")).paidFollowUpSentAt);
    // Terceira varredura: já enviado não repete.
    const third = await postReconcile(baseUrl, RECONCILE_SECRET);
    assert.equal(third.body.reconcile.mercadoPagoPix.followUpRetried, 0);
    assert.equal(attempts, 2);
  });
});

test("Pix PAID: 2ª mensagem identifica cliente pelo nome mesmo sem linha Cliente (#86)", async () => {
  await withMetaEnv(async () => {
    const { calls, fetchImpl } = paidFollowUpFetchMock({
      description: "Procedimento: Volume Brasileiro (volume-brasileiro)\n"
        + "Valor: R$ 130,00\n"
        + "Pagamento: reserva feita; pagamento antecipado no Pix pendente/aguardando confirmação\n",
    });
    const options = pixServerOptions({ fetchImpl, paidFollowUpFn: undefined });
    await withServer(options, async (baseUrl) => {
      await postPixOrder(baseUrl);
      const paid = await fetch(`${baseUrl}/mercadopago/pix/orders/${PIX_ORDER_ID}`);
      assert.equal((await paid.json()).order.status, "PAID");
      assert.equal(calls.whatsapp.length, 1);
      assert.match(
        calls.whatsapp[0].text.body,
        /Maria Silva pagou antecipado no Pix com 5% de desconto/
      );
      assert.match(calls.whatsapp[0].text.body, /Não cobrar de novo no salão/);
      assert.equal(calls.calendarPatch.length, 1);
      assert.match(calls.calendarPatch[0].description, /Pagamento: PAGO antecipado no Pix/);
    });
  });
});

test("Pix store: createConfiguredMercadoPagoPixStore exige projeto explícito e não usa memória implícita", () => {
  assert.equal(createConfiguredMercadoPagoPixStore({}), null);
  assert.equal(createConfiguredMercadoPagoPixStore({ MERCADOPAGO_PIX_PAYMENT_STORE: "memory" }), null);
  assert.throws(
    () => createConfiguredMercadoPagoPixStore({ MERCADOPAGO_PIX_PAYMENT_STORE: "firestore" }),
    /FIRESTORE_PROJECT_ID não configurado.*Cloud Run não injeta GOOGLE_CLOUD_PROJECT/
  );
  const explicit = createConfiguredMercadoPagoPixStore(
    { MERCADOPAGO_PIX_PAYMENT_STORE: "firestore", FIRESTORE_PROJECT_ID: "beauty-amanda-souza" },
    { tokenFn: async () => "token" }
  );
  assert.equal(explicit.kind, "firestore");
  // Fallback só quando GOOGLE_CLOUD_PROJECT foi setada manualmente.
  const manual = createConfiguredMercadoPagoPixStore(
    { MERCADOPAGO_PIX_PAYMENT_STORE: "firestore", GOOGLE_CLOUD_PROJECT: "projeto-manual" },
    { tokenFn: async () => "token" }
  );
  assert.equal(manual.kind, "firestore");
});

test("Pix store Firestore: criação com documentId, timeout e campos codificados", async () => {
  const { calls, fetchImpl } = firestoreMockFetch([{ status: 200, payload: {} }]);
  const store = createFirestorePixStore({
    projectId: "beauty-amanda-souza",
    fetchImpl,
    tokenFn: async () => "token-de-teste",
  });
  const created = await store.create(FIRESTORE_RECORD);
  assert.equal(created.created, true);
  assert.match(calls[0].url, /projects\/beauty-amanda-souza\/databases\/\(default\)\/documents\/mercadopago_pix_orders\?documentId=mp90-abc$/);
  assert.equal(calls[0].options.method, "POST");
  assert.ok(calls[0].options.signal instanceof AbortSignal, "fetch do Firestore deve ter timeout");
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.fields.amountCents.integerValue, "12350");
  assert.equal(body.fields.status.stringValue, "WAITING");
});

test("Pix store Firestore: conflito 409 devolve o registro existente sem duplicar", async () => {
  const { calls, fetchImpl } = firestoreMockFetch([
    { status: 409, payload: {} },
    {
      status: 200,
      payload: {
        fields: {
          referenceId: { stringValue: "mp90-abc" },
          orderId: { stringValue: PIX_ORDER_ID },
          status: { stringValue: "WAITING" },
          amountCents: { integerValue: "12350" },
        },
      },
    },
  ]);
  const store = createFirestorePixStore({
    projectId: "beauty-amanda-souza",
    fetchImpl,
    tokenFn: async () => "token-de-teste",
  });
  const result = await store.create(FIRESTORE_RECORD);
  assert.equal(result.created, false);
  assert.equal(result.record.amountCents, 12350);
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /\/mercadopago_pix_orders\/mp90-abc$/);
});

test("Pix store Firestore: getByOrderId usa :runQuery e update usa PATCH com updateMask", async () => {
  const { calls, fetchImpl } = firestoreMockFetch([
    {
      status: 200,
      payload: [{
        document: {
          fields: {
            referenceId: { stringValue: "mp90-abc" },
            orderId: { stringValue: PIX_ORDER_ID },
            status: { stringValue: "WAITING" },
          },
        },
      }],
    },
    {
      status: 200,
      payload: {
        fields: {
          referenceId: { stringValue: "mp90-abc" },
          status: { stringValue: "PAID" },
        },
      },
    },
  ]);
  const store = createFirestorePixStore({
    projectId: "beauty-amanda-souza",
    fetchImpl,
    tokenFn: async () => "token-de-teste",
  });
  const found = await store.getByOrderId(PIX_ORDER_ID);
  assert.equal(found.referenceId, "mp90-abc");
  assert.match(calls[0].url, /:runQuery$/);
  const query = JSON.parse(calls[0].options.body).structuredQuery;
  assert.equal(query.where.fieldFilter.field.fieldPath, "orderId");
  assert.equal(query.where.fieldFilter.value.stringValue, PIX_ORDER_ID);

  const updated = await store.update("mp90-abc", { status: "PAID", updatedAt: "2026-12-13T00:00:00.000Z" });
  assert.equal(updated.status, "PAID");
  assert.equal(calls[1].options.method, "PATCH");
  assert.match(calls[1].url, /updateMask\.fieldPaths=status/);
  assert.match(calls[1].url, /updateMask\.fieldPaths=updatedAt/);
  assert.match(calls[1].url, /currentDocument\.exists=true/);
  assert.ok(calls[1].options.signal instanceof AbortSignal);
});

test("Pix: verifyPixBooking chama o Calendar com timeout (AbortSignal)", async () => {
  const calls = [];
  const options = pixServerOptions({
    pixBookingVerifyFn: undefined,
    fetchImpl: async (url, fetchOptions = {}) => {
      calls.push({ url, options: fetchOptions });
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            status: "confirmed",
            created: new Date(FIXED_NOW).toISOString(),
            description: "Procedimento (volume-brasileiro)\nCliente: Maria Silva",
          };
        },
      };
    },
  });
  await withServer(options, async (baseUrl) => {
    const created = await postPixOrder(baseUrl);
    assert.equal(created.status, 201);
  });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /googleapis\.com\/calendar\/v3\/calendars\//);
  assert.ok(calls[0].options.signal instanceof AbortSignal);
});

test("Pix Mercado Pago: pagar antecipado confirma e profissional vê aguardando/não pago, sem cancelamento automático", async () => {
  assert.equal(pixPaymentState("PAID"), "paid_discount");
  assert.equal(pixPaymentState("EXPIRED"), "unpaid_full_price");
  assert.equal(pixPaymentState("WAITING"), "awaiting_payment");
  const validated = validateAndResolveBooking(
    validBookingPayload({ paymentIntent: "mercadopago_pix_advance" }), FIXED_NOW);
  assert.equal(validated.ok, true);
  assert.equal(validated.booking.paymentIntent, "mercadopago_pix_advance");
  assert.equal(validateAndResolveBooking(
    validBookingPayload({ paymentIntent: "qualquer" }), FIXED_NOW).booking.paymentIntent, "");

  const envKeys = ["META_ACCESS_TOKEN", "META_PHONE_NUMBER_ID", "META_PROFESSIONAL_RECIPIENTS"];
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    META_ACCESS_TOKEN: "token-meta-teste",
    META_PHONE_NUMBER_ID: "1534197203101565",
    META_PROFESSIONAL_RECIPIENTS: "5521974527006",
  });
  let eventCreates = 0;
  let eventDescription = "";
  const whatsappNotes = [];
  const fetchMock = async (url, options) => {
    const target = String(url);
    if (target.includes("/freeBusy")) return freeBusyResponse();
    if (target.includes("/events")) {
      eventCreates += 1;
      eventDescription = JSON.parse(options.body).description;
      return { ok: true, status: 200,
        async json() { return { id: "evt-mp-90", htmlLink: "https://example.com/event" }; } };
    }
    if (target.includes("graph.facebook.com")) {
      const body = JSON.parse(options.body);
      whatsappNotes.push(body.template.components[0].parameters[5].text);
      return { ok: true, status: 200, async json() { return {}; } };
    }
    throw new Error(`URL inesperada: ${url}`);
  };
  try {
    await withServer({ fetchImpl: fetchMock }, async (baseUrl) => {
      const payload = validBookingPayload({ paymentIntent: "mercadopago_pix_advance" });
      const first = await postBooking(baseUrl, payload);
      const firstBody = await first.json();
      assert.equal(first.status, 201);
      assert.equal(firstBody.paymentIntent, "mercadopago_pix_advance");
      assert.equal(firstBody.paymentState, "awaiting_payment");
      // Clique duplo / repetir a mesma solicitação não duplica a reserva.
      const duplicate = await postBooking(baseUrl, payload);
      assert.equal(duplicate.status, 200);
      assert.equal(eventCreates, 1);
    });
  } finally {
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
  }
  // Regra das duas mensagens (#86): 1ª só reserva + pendente/aguardando,
  // sem afirmar "NÃO PAGO" como fato final (Calendar idem).
  assert.match(eventDescription, /reserva feita; pagamento antecipado no Pix pendente\/aguardando confirmação/);
  assert.match(eventDescription, /valor cheio R\$ 130,00/);
  assert.match(eventDescription, /sem cancelamento automático/);
  assert.doesNotMatch(eventDescription, /NÃO PAGO/);
  assert.match(whatsappNotes[0], /reserva feita; pagamento antecipado no Pix pendente\/aguardando confirmação/);
  assert.match(whatsappNotes[0], /5% de desconto se confirmar/);
  assert.doesNotMatch(whatsappNotes[0], /NÃO PAGO/);
});

// --- Catálogo dinâmico no Firestore (issue #67) ---
const {
  STATIC_CATALOG,
  createCatalogService,
  isEffectivelyAvailable,
  normalizeProcedure,
  createFirestoreCatalogStore,
} = require("./catalog");

test("catálogo dinâmico: seed automático quando a coleção está vazia", async () => {
  const docs = new Map();
  const store = {
    async list() { return [...docs.values()]; },
    async create(proc) { if (!docs.has(proc.id)) docs.set(proc.id, { ...proc }); return true; },
  };
  const service = createCatalogService({ store, nowFn: () => FIXED_NOW });
  const { procedures, source } = await service.getCatalog();
  assert.equal(source, "firestore");
  assert.equal(docs.size, STATIC_CATALOG.length);
  assert.equal(procedures.find((p) => p.id === "volume-brasileiro").price, 130);
  assert.equal(procedures.find((p) => p.id === "fio-a-fio").available, false);
});

test("catálogo dinâmico: migra sortOrder antigo sem tocar preço/disponibilidade", async () => {
  const oldOrder = { "volume-brasileiro": 1, "volume-russo": 2, "fio-a-fio": 3, "volume-egipcio": 4, "manutencao-brasileiro": 5, "manutencao-russo": 6, "manutencao-fio-a-fio": 7, "manutencao-egipcio": 8 };
  const docs = new Map(Object.entries(oldOrder).map(([id, sortOrder]) => [id, { id, sortOrder, price: id === "fio-a-fio" ? 151 : undefined, available: id === "fio-a-fio" ? false : undefined }]));
  const updates = [];
  const store = {
    async list() { return [...docs.values()]; },
    async create(proc) { if (!docs.has(proc.id)) docs.set(proc.id, { ...proc }); return true; },
    async update(id, patch) { updates.push([id, patch]); Object.assign(docs.get(id), patch); return true; },
  };
  const service = createCatalogService({ store, nowFn: () => FIXED_NOW });
  const { procedures } = await service.getCatalog();
  assert.deepEqual(procedures.map((p) => p.id), STATIC_CATALOG.map((p) => p.id));
  assert.equal(docs.get("fio-a-fio").price, 151);
  assert.equal(docs.get("fio-a-fio").available, false);
  assert.ok(updates.every(([, patch]) => Object.keys(patch).join() === "sortOrder"));
});

test("catálogo dinâmico: preço alterado no Firestore reflete sem deploy, com cache curto", async () => {
  let listCalls = 0;
  const store = {
    async list() {
      listCalls += 1;
      return [{ id: "volume-brasileiro", price: 120, originalPrice: 180, available: true }];
    },
    async create() { return true; },
  };
  let now = FIXED_NOW;
  const service = createCatalogService({ store, cacheTtlMs: 30_000, nowFn: () => now });
  const first = await service.getCatalog();
  assert.equal(first.procedures.find((p) => p.id === "volume-brasileiro").price, 120);
  const second = await service.getCatalog();
  assert.equal(second.source, "cache");
  assert.equal(listCalls, 2); // list + relistagem após seed dos faltantes
  now += 31_000;
  await service.getCatalog();
  assert.equal(listCalls, 4);
});

test("catálogo dinâmico: falha do Firestore cai para último conhecido e depois estático", async () => {
  let fail = false;
  const store = {
    async list() {
      if (fail) throw new Error("Firestore fora");
      return [{ id: "volume-russo", price: 170, originalPrice: 230, available: true }];
    },
    async create() { return true; },
  };
  let now = FIXED_NOW;
  const service = createCatalogService({ store, cacheTtlMs: 1, nowFn: () => now });
  await service.getCatalog();
  fail = true;
  now += 20_000;
  const fallback = await service.getCatalog();
  assert.equal(fallback.source, "last-known");
  assert.equal(fallback.procedures.find((p) => p.id === "volume-russo").price, 170);

  const noStore = createCatalogService({ store: null, nowFn: () => FIXED_NOW });
  const staticResult = await noStore.getCatalog();
  assert.equal(staticResult.source, "static");
  assert.equal(staticResult.procedures.find((p) => p.id === "volume-brasileiro").price, 130);
});

test("catálogo dinâmico: bloqueio temporário vigente indisponibiliza e vencido volta sozinho", () => {
  const base = { available: true, blockedUntil: "2026-12-13T12:00:00.000Z" };
  assert.equal(isEffectivelyAvailable(base, FIXED_NOW), false);
  assert.equal(isEffectivelyAvailable(base, Date.parse("2026-12-14T12:00:00-03:00")), true);
  assert.equal(isEffectivelyAvailable({ available: false, blockedUntil: null }, FIXED_NOW), false);
  const normalized = normalizeProcedure({ id: "volume-brasileiro", price: -5, originalPrice: 100, available: "sim" });
  assert.equal(normalized.price, 130); // inválido volta ao estático
  assert.equal(normalized.originalPrice, null); // original <= preço some
  assert.equal(normalizeProcedure({ id: "desconhecido", price: 10 }), null);
});

test("GET /catalog serve o catálogo dinâmico e /book valida preço dele", async () => {
  const catalogService = createCatalogService({
    store: {
      async list() {
        return [
          { id: "volume-brasileiro", price: 120, originalPrice: 180, available: true, blockedUntil: null },
          { id: "volume-russo", price: 180, originalPrice: 230, available: true, blockedUntil: "2026-12-20T00:00:00.000Z" },
        ];
      },
      async create() { return true; },
    },
    nowFn: () => FIXED_NOW,
  });
  await withServer({ catalogService }, async (baseUrl) => {
    const catalogRes = await fetch(`${baseUrl}/catalog`);
    assert.equal(catalogRes.status, 200);
    const catalog = await catalogRes.json();
    assert.equal(catalog.procedures.find((p) => p.id === "volume-brasileiro").price, 120);
    assert.equal(catalog.procedures.find((p) => p.id === "volume-russo").available, false);

    const blocked = validateAndResolveBooking(
      { procId: "volume-russo", dateIso: "2026-12-11", time: "10:00", clientName: "Maria Silva", clientPhone: "21999998888" },
      FIXED_NOW,
      Object.fromEntries(catalog.procedures.map((p) => [p.id, p]))
    );
    assert.equal(blocked.ok, false);
    const priced = validateAndResolveBooking(
      { procId: "volume-brasileiro", dateIso: "2026-12-11", time: "10:00", clientName: "Maria Silva", clientPhone: "21999998888" },
      FIXED_NOW,
      Object.fromEntries(catalog.procedures.map((p) => [p.id, p]))
    );
    assert.equal(priced.ok, true);
    assert.equal(priced.booking.priceFormatted, "R$ 120,00"); // snapshot do preço da época
  });
});


test("revisão Gemini: durationLabel recalculado, nome sanitizado, seed parcial e coalescência", async () => {
  const normalized = normalizeProcedure({ id: "volume-brasileiro", durationMin: 75, name: "<script>alert(1)</script>" });
  assert.equal(normalized.durationLabel, "1h15");
  assert.ok(!/[<>]/.test(normalized.name));

  const docs = new Map([["volume-brasileiro", { id: "volume-brasileiro", price: 120, available: true }]]);
  let listCalls = 0;
  const store = {
    async list() { listCalls += 1; await new Promise((r) => setTimeout(r, 10)); return [...docs.values()]; },
    async create(proc) { if (!docs.has(proc.id)) docs.set(proc.id, { ...proc }); return true; },
  };
  const service = createCatalogService({ store, cacheTtlMs: 0, nowFn: () => FIXED_NOW });
  const [a, b] = await Promise.all([service.getCatalog(), service.getCatalog()]);
  assert.equal(a.procedures.length, STATIC_CATALOG.length);
  assert.equal(b.procedures.find((proc) => proc.id === "volume-brasileiro").price, 120);
  assert.equal(docs.size, STATIC_CATALOG.length); // seed completou os faltantes
  assert.ok(listCalls <= 2); // uma carga coalescida (+ relistagem pós-seed)
});

test("revisão Gemini: store Firestore REST encode/decode, 409 no create e 404 no update", async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (options.method === "POST") return { ok: false, status: 409, json: async () => ({}) };
    if (options.method === "PATCH") return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ documents: [{ name: "projects/p/databases/(default)/documents/catalog/volume-brasileiro", fields: { id: { stringValue: "volume-brasileiro" }, price: { integerValue: "120" }, available: { booleanValue: true }, originalPrice: { nullValue: null } } }] }) };
  };
  const store = createFirestoreCatalogStore({ projectId: "p", fetchImpl, tokenFn: async () => "tok" });
  const listed = await store.list();
  assert.deepEqual(listed, [{ id: "volume-brasileiro", price: 120, available: true, originalPrice: null }]);
  assert.equal(await store.create({ id: "volume-brasileiro", price: 120, available: true }), false);
  const createBody = JSON.parse(calls[1].options.body);
  assert.equal(createBody.fields.price.integerValue, "120");
  assert.equal(createBody.fields.available.booleanValue, true);
  assert.equal(await store.update("volume-brasileiro", { price: 110 }), null);
  assert.match(calls[2].url, /updateMask\.fieldPaths=price/);
});

test("revisão Gemini: Pix usa snapshot da reserva e não bloqueia por indisponibilidade posterior", async () => {
  let seenPayload = null;
  const options = pixServerOptions({
    catalogService: createCatalogService({
      store: {
        async list() { return [{ id: "volume-brasileiro", price: 999, originalPrice: null, available: false }]; },
        async create() { return true; },
      },
      nowFn: () => FIXED_NOW,
    }),
    pixBookingVerifyFn: async () => ({ procId: "volume-brasileiro", price: 130, createdAtMs: FIXED_NOW }),
    mercadopagoPixCreateFn: async (payload) => { seenPayload = payload; return pixRawOrder(payload.referenceId); },
  });
  await withServer(options, async (baseUrl) => {
    const created = await postPixOrder(baseUrl);
    assert.equal(created.status, 201);
    assert.equal(seenPayload.amountCents, 12350); // 130 snapshot - 5%, não 999 do catálogo
    const stored = await options.pixStore.getByReference(seenPayload.referenceId);
    assert.equal(stored.originalAmountCents, 13000);
  });
});

// Webhook de entrada do WhatsApp (#68): verificação, assinatura,
// autorização, dedupe e resposta só para números autorizados.
const whatsappWebhookCrypto = require("crypto");
const {
  extractIncomingMessages,
  parseAuthorizedNumbers,
  verifyWebhookSignature,
} = require("./whatsapp-webhook");

const WHATSAPP_WEBHOOK_ENV = {
  META_WEBHOOK_VERIFY_TOKEN: "verify-token-de-teste",
  META_APP_SECRET: "app-secret-de-teste",
  META_ACCESS_TOKEN: "meta-token-test",
  META_PHONE_NUMBER_ID: "1534197203101565",
  META_WEBHOOK_AUTHORIZED_NUMBERS: "5521973844875,5521974527006",
};

function whatsappIncomingPayload({ from = "5521973844875", id = "wamid.teste-1", text = "oi" } = {}) {
  return {
    object: "whatsapp_business_account",
    entry: [{
      id: "1821300612483921",
      changes: [{
        field: "messages",
        value: {
          messaging_product: "whatsapp",
          metadata: {
            display_phone_number: "15551399670",
            phone_number_id: "1534197203101565",
          },
          messages: [{
            from,
            id,
            timestamp: "1765632000",
            type: "text",
            text: { body: text },
          }],
        },
      }],
    }],
  };
}

function signWhatsAppPayload(rawBody, secret = WHATSAPP_WEBHOOK_ENV.META_APP_SECRET) {
  return "sha256=" + whatsappWebhookCrypto
    .createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
}

async function postWhatsAppWebhook(baseUrl, payload, { secret, signature } = {}) {
  const rawBody = JSON.stringify(payload);
  return fetch(`${baseUrl}/whatsapp/webhook`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Hub-Signature-256": signature !== undefined
        ? signature
        : signWhatsAppPayload(rawBody, secret),
    },
    body: rawBody,
  });
}

test("WhatsApp webhook: verificação devolve o challenge só com o token certo", async () => {
  await withServer({ whatsappWebhookEnv: WHATSAPP_WEBHOOK_ENV }, async (baseUrl) => {
    const ok = await fetch(
      `${baseUrl}/whatsapp/webhook?hub.mode=subscribe`
      + "&hub.verify_token=verify-token-de-teste&hub.challenge=desafio-123"
    );
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), "desafio-123");

    const wrong = await fetch(
      `${baseUrl}/whatsapp/webhook?hub.mode=subscribe`
      + "&hub.verify_token=errado&hub.challenge=desafio-123"
    );
    assert.equal(wrong.status, 403);
  });
  // Sem token configurado, fail-closed: nada é verificado.
  await withServer({ whatsappWebhookEnv: {} }, async (baseUrl) => {
    const res = await fetch(
      `${baseUrl}/whatsapp/webhook?hub.mode=subscribe`
      + "&hub.verify_token=qualquer&hub.challenge=desafio-123"
    );
    assert.equal(res.status, 503);
  });
});

test("WhatsApp webhook: mensagem autorizada recebe resposta e reentrega deduplica", async () => {
  const sent = [];
  const fetchMock = async (url, options) => {
    sent.push({ url: String(url), body: JSON.parse(options.body), signal: options.signal });
    return { ok: true, status: 200, async text() { return "{}"; } };
  };
  await withServer(
    { whatsappWebhookEnv: WHATSAPP_WEBHOOK_ENV, fetchImpl: fetchMock },
    async (baseUrl) => {
      const payload = whatsappIncomingPayload({ text: "volume brasileiro agora é 120" });
      const first = await postWhatsAppWebhook(baseUrl, payload);
      assert.equal(first.status, 200);
      assert.deepEqual(await first.json(), { ok: true, processed: 1, duplicates: 0, ignored: 0 });
      assert.equal(sent.length, 1);
      assert.match(sent[0].url, /graph\.facebook\.com\/v27\.0\/1534197203101565\/messages/);
      assert.equal(sent[0].body.to, "5521973844875");
      assert.equal(sent[0].body.type, "text");
      assert.match(sent[0].body.text.body, /Recebi sua mensagem/);
      assert.equal(sent[0].body.context.message_id, "wamid.teste-1");
      assert.ok(sent[0].signal instanceof AbortSignal, "resposta deve ter timeout");

      const duplicate = await postWhatsAppWebhook(baseUrl, payload);
      assert.equal(duplicate.status, 200);
      assert.deepEqual(await duplicate.json(), { ok: true, processed: 0, duplicates: 1, ignored: 0 });
      assert.equal(sent.length, 1); // sem segunda resposta
    }
  );
});

test("WhatsApp webhook: terceiro é ignorado sem resposta e assinatura inválida é recusada", async () => {
  const sent = [];
  const fetchMock = async (url, options) => {
    sent.push({ url: String(url), body: JSON.parse(options.body) });
    return { ok: true, status: 200, async text() { return "{}"; } };
  };
  await withServer(
    { whatsappWebhookEnv: WHATSAPP_WEBHOOK_ENV, fetchImpl: fetchMock },
    async (baseUrl) => {
      const thirdParty = await postWhatsAppWebhook(
        baseUrl, whatsappIncomingPayload({ from: "5521999998888", id: "wamid.terceiro" })
      );
      assert.equal(thirdParty.status, 200);
      assert.deepEqual(await thirdParty.json(), { ok: true, processed: 0, duplicates: 0, ignored: 1 });
      assert.equal(sent.length, 0);

      const forged = await postWhatsAppWebhook(
        baseUrl, whatsappIncomingPayload({ id: "wamid.forjado" }), { secret: "segredo-errado" }
      );
      assert.equal(forged.status, 401);
      assert.equal(sent.length, 0);

      const unsigned = await postWhatsAppWebhook(
        baseUrl, whatsappIncomingPayload({ id: "wamid.sem-assinatura" }), { signature: "" }
      );
      assert.equal(unsigned.status, 401);
      assert.equal(sent.length, 0);
    }
  );
  // Sem META_APP_SECRET, fail-closed mesmo com assinatura presente,
  // e antes de ler o corpo: payload gigante também recebe 503, não 400.
  await withServer(
    { whatsappWebhookEnv: { META_WEBHOOK_VERIFY_TOKEN: "verify-token-de-teste" } },
    async (baseUrl) => {
      const res = await postWhatsAppWebhook(baseUrl, whatsappIncomingPayload());
      assert.equal(res.status, 503);
      const huge = await fetch(`${baseUrl}/whatsapp/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "x".repeat(1_100_000),
      });
      assert.equal(huge.status, 503);
    }
  );
});

test("WhatsApp webhook: payload de status não processa nada e gancho de comando responde", async () => {
  const sent = [];
  const fetchMock = async (url, options) => {
    sent.push({ url: String(url), body: JSON.parse(options.body) });
    return { ok: true, status: 200, async text() { return "{}"; } };
  };
  const commands = [];
  await withServer(
    {
      whatsappWebhookEnv: WHATSAPP_WEBHOOK_ENV,
      fetchImpl: fetchMock,
      whatsappCommandHandler: async (message) => {
        commands.push(message);
        return "Entendi: Volume Brasileiro de R$ 130 para R$ 120. Confirma? Responda sim ou não.";
      },
    },
    async (baseUrl) => {
      const statusPayload = {
        object: "whatsapp_business_account",
        entry: [{
          id: "1821300612483921",
          changes: [{
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { phone_number_id: "1534197203101565" },
              statuses: [{ id: "wamid.status", status: "delivered", recipient_id: "5521973844875" }],
            },
          }],
        }],
      };
      const statusRes = await postWhatsAppWebhook(baseUrl, statusPayload);
      assert.equal(statusRes.status, 200);
      assert.deepEqual(await statusRes.json(), { ok: true, processed: 0, duplicates: 0, ignored: 0 });
      assert.equal(sent.length, 0);
      assert.equal(commands.length, 0);

      const commandRes = await postWhatsAppWebhook(
        baseUrl, whatsappIncomingPayload({ id: "wamid.comando", text: "brasileiro 120" })
      );
      assert.equal(commandRes.status, 200);
      assert.equal(commands.length, 1);
      assert.equal(commands[0].from, "5521973844875");
      assert.equal(commands[0].text, "brasileiro 120");
      assert.equal(sent.length, 1);
      assert.match(sent[0].body.text.body, /Confirma\?/);
    }
  );
});

test("WhatsApp webhook: números autorizados configuráveis e extração de mensagens", () => {
  // Sem variável de ambiente, ninguém é autorizado (fail-closed):
  // nenhum número real fica como padrão no código.
  assert.deepEqual([...parseAuthorizedNumbers({})], []);
  // Com o 9º dígito configurado, a forma sem o 9 também é aceita
  // (contas brasileiras antigas chegam assim no webhook), e vice-versa.
  assert.deepEqual(
    [...parseAuthorizedNumbers({ META_WEBHOOK_AUTHORIZED_NUMBERS: "+55 21 97384-4875, lixo" })].sort(),
    ["552173844875", "5521973844875"]
  );
  assert.deepEqual(
    [...parseAuthorizedNumbers({ META_PROFESSIONAL_RECIPIENTS: "552174527006" })].sort(),
    ["552174527006", "5521974527006"]
  );
  const messages = extractIncomingMessages(whatsappIncomingPayload({ text: "  oi  " }));
  assert.equal(messages.length, 1);
  assert.equal(messages[0].from, "5521973844875");
  assert.equal(messages[0].text, "oi");
  assert.deepEqual(extractIncomingMessages({ entry: [] }), []);
  assert.deepEqual(extractIncomingMessages(null), []);
  // Só object whatsapp_business_account e field messages são processados.
  const wrongObject = whatsappIncomingPayload();
  wrongObject.object = "page";
  assert.deepEqual(extractIncomingMessages(wrongObject), []);
  const wrongField = whatsappIncomingPayload();
  wrongField.entry[0].changes[0].field = "message_template_status_update";
  assert.deepEqual(extractIncomingMessages(wrongField), []);
  // HMAC sobre os bytes brutos, inclusive bytes não-UTF8.
  const rawBytes = Buffer.from([0x7b, 0xff, 0xfe, 0x7d]);
  const signature = "sha256=" + whatsappWebhookCrypto
    .createHmac("sha256", WHATSAPP_WEBHOOK_ENV.META_APP_SECRET)
    .update(rawBytes).digest("hex");
  assert.equal(
    verifyWebhookSignature(rawBytes, signature, WHATSAPP_WEBHOOK_ENV),
    "valid"
  );
});

test("WhatsApp webhook: limite só consome mensagem autenticada e aceita número sem o 9", async () => {
  const sent = [];
  const fetchMock = async (url, options) => {
    sent.push({ url: String(url), body: JSON.parse(options.body) });
    return { ok: true, status: 200, async text() { return "{}"; } };
  };
  await withServer(
    {
      whatsappWebhookEnv: WHATSAPP_WEBHOOK_ENV,
      fetchImpl: fetchMock,
      whatsappWebhookMaxPerMin: 1,
    },
    async (baseUrl) => {
      // Statuses e assinaturas inválidas não consomem a cota de 1/min.
      const statusPayload = whatsappIncomingPayload({ id: "wamid.status-limite" });
      delete statusPayload.entry[0].changes[0].value.messages;
      statusPayload.entry[0].changes[0].value.statuses = [
        { id: "wamid.status-limite", status: "read" },
      ];
      for (let i = 0; i < 3; i += 1) {
        assert.equal((await postWhatsAppWebhook(baseUrl, statusPayload)).status, 200);
        const forged = await postWhatsAppWebhook(
          baseUrl,
          whatsappIncomingPayload({ id: `wamid.forjado-limite-${i}` }),
          { secret: "segredo-errado" }
        );
        assert.equal(forged.status, 401);
      }
      // Número autorizado chegando sem o 9º dígito é reconhecido.
      const first = await postWhatsAppWebhook(
        baseUrl,
        whatsappIncomingPayload({ from: "552173844875", id: "wamid.sem-nove" })
      );
      assert.equal(first.status, 200);
      assert.deepEqual(await first.json(), { ok: true, processed: 1, duplicates: 0, ignored: 0 });
      assert.equal(sent.length, 1);
      assert.equal(sent[0].body.to, "552173844875");
      // A próxima mensagem real no mesmo minuto bate no limite.
      const second = await postWhatsAppWebhook(
        baseUrl,
        whatsappIncomingPayload({ id: "wamid.limite-excedido" })
      );
      assert.equal(second.status, 429);
      assert.equal(sent.length, 1);
    }
  );
});

// --- Comandos pelo WhatsApp (issues #69/#70) ---
const {
  changeNotifyConfig,
  createMemoryCommandStore,
  createWhatsAppCommandService,
  parseCommand,
  sendChangeNotification,
} = require("./whatsapp-commands");

function makeCommandHarness(options = {}) {
  const docs = new Map(STATIC_CATALOG.map((proc) => [proc.id, { ...proc }]));
  const catalogStore = {
    async list() { return [...docs.values()].map((doc) => ({ ...doc })); },
    async create(proc) { if (!docs.has(proc.id)) docs.set(proc.id, { ...proc }); return true; },
    async update(id, patch) {
      if (!docs.has(id)) return null;
      docs.set(id, { ...docs.get(id), ...patch });
      return { ...docs.get(id) };
    },
  };
  let now = FIXED_NOW;
  const catalogService = createCatalogService({
    store: catalogStore, cacheTtlMs: 0, nowFn: () => now,
  });
  const store = createMemoryCommandStore();
  const service = createWhatsAppCommandService({
    catalogService, store, env: options.env || {}, nowFn: () => now,
    onChangeApplied: options.onChangeApplied,
    scheduleBlocks: options.scheduleBlocks,
    fetchImpl: options.fetchImpl,
    logger: options.logger,
  });
  let seq = 0;
  const say = (text, from = "5521973844875") => service.handleMessage({
    id: `wamid.cmd-${seq += 1}`, from, type: "text", text,
  });
  return { docs, store, service, say, advance: (ms) => { now += ms; } };
}

test("comandos WhatsApp: parser entende os exemplos da issue e pede esclarecimento no ambíguo", () => {
  assert.deepEqual(parseCommand("volume brasileiro agora é 120", FIXED_NOW),
    { kind: "price", procedureId: "volume-brasileiro", price: 120 });
  assert.equal(parseCommand("manutenção do brasileiro 90", FIXED_NOW).procedureId,
    "manutencao-brasileiro");
  assert.equal(parseCommand("desbloqueia o fio a fio", FIXED_NOW).kind, "unblock");
  const block = parseCommand(
    "acabou o material, deixa o volume brasileiro bloqueado por três dias", FIXED_NOW
  );
  assert.equal(block.kind, "block");
  assert.equal(block.days, 3);
  const promo = parseCommand("Black Friday: russo 150 até domingo", FIXED_NOW);
  assert.equal(promo.kind, "promo");
  assert.equal(promo.price, 150);
  assert.ok(Date.parse(promo.promoUntil) > FIXED_NOW);
  assert.equal(parseCommand("quais são os preços?", FIXED_NOW).kind, "query");
  assert.equal(parseCommand("desfaz", FIXED_NOW).kind, "undo");
  assert.equal(parseCommand("muda o preço aí", FIXED_NOW).kind, "clarify");
  assert.equal(parseCommand("brasileiro e russo 120", FIXED_NOW).kind, "clarify");
});

test("comandos WhatsApp: ajuda em linguagem natural não captura comando real", () => {
  for (const phrase of [
    "o que eu posso fazer?",
    "o que posso fazer",
    "o que dá pra fazer",
    "quais comandos",
    "me ajuda",
    "ajuda",
    "menu",
    "comandos",
    "o que você faz",
    "como funciona",
  ]) {
    assert.equal(parseCommand(phrase, FIXED_NOW).kind, "help", phrase);
  }
  // Com procedimento, valor, dia ou ação junto, é comando real.
  assert.equal(
    parseCommand("me ajuda a bloquear o brasileiro por 3 dias", FIXED_NOW).kind,
    "block"
  );
  assert.equal(
    parseCommand("me ajuda, volume brasileiro agora é 120", FIXED_NOW).kind,
    "price"
  );
  assert.equal(
    parseCommand("o que eu posso fazer sexta?", FIXED_NOW).kind,
    "clarify"
  );
  assert.notEqual(
    parseCommand("quais comandos de bloqueio dia 25/12", FIXED_NOW).kind,
    "help"
  );
  // Pedido de consulta junto da ajuda continua consulta, não ajuda.
  for (const phrase of [
    "me ajuda, quais os preços?",
    "me ajuda, quanto custa?",
    "me ajuda, manda o catálogo",
    "me ajuda, manda o cardápio",
    "me ajuda, manda a lista",
  ]) {
    assert.equal(parseCommand(phrase, FIXED_NOW).kind, "query", phrase);
  }
  // "voltar atrás" é desfazer, inclusive com ajuda/pedido junto.
  for (const phrase of [
    "voltar atrás",
    "volta atrás",
    "quero voltar atrás",
    "me ajuda a voltar atrás",
  ]) {
    assert.equal(parseCommand(phrase, FIXED_NOW).kind, "undo", phrase);
  }
  // Com complemento, não desfaz outra coisa: esclarece.
  assert.equal(
    parseCommand("voltar atrás no bloqueio de sexta", FIXED_NOW).kind,
    "clarify"
  );
});

test("guia da Amanda: todos os exemplos do texto pronto são entendidos pelo parser", () => {
  // Espelha docs/guia-comandos-whatsapp-amanda.md (#75): nenhum
  // comando inventado no guia; se um exemplo mudar lá, mudar aqui.
  const expected = [
    ["quais são os preços?", "query", null],
    ["o que está disponível?", "query", null],
    ["volume brasileiro agora é 120", "price", "volume-brasileiro"],
    ["manutenção do brasileiro 90", "price", "manutencao-brasileiro"],
    ["promoção: russo 150 até domingo", "promo", "volume-russo"],
    ["20% de desconto no brasileiro até dia 30/12", "promo", "volume-brasileiro"],
    ["encerra a promoção do brasileiro", "end_promo", "volume-brasileiro"],
    ["acabou o material, bloqueia o brasileiro por 3 dias", "block", "volume-brasileiro"],
    ["chegou material, desbloqueia o fio a fio", "unblock", "fio-a-fio"],
    ["amanhã não trabalho", "schedule_block", null],
    ["bloqueia dia 25/12", "schedule_block", null],
    ["sexta trabalho até as 15h", "schedule_block", null],
    ["sexta só a partir das 11h", "schedule_block", null],
    ["bloqueia sexta das 14h às 16h", "schedule_block", null],
    ["sexta não trabalho à tarde", "schedule_block", null],
    ["próxima sexta não trabalho", "schedule_block", null],
    ["tira o bloqueio de sexta", "schedule_unblock", null],
    ["desbloqueia dia 25/12", "schedule_unblock", null],
    ["quais dias estão bloqueados?", "schedule_query", null],
    ["desfaz", "undo", null],
    ["o que eu posso fazer?", "help", null],
    ["ajuda", "help", null],
    ["sim", "confirm", null],
    ["não", "cancel", null],
  ];
  for (const [example, kind, procedureId] of expected) {
    const command = parseCommand(example, FIXED_NOW);
    assert.equal(command.kind, kind, `"${example}" deveria ser ${kind}`);
    if (procedureId) assert.equal(command.procedureId, procedureId, example);
  }
  const percent = parseCommand("20% de desconto no brasileiro até dia 30/12", FIXED_NOW);
  assert.equal(percent.percent, 20);
  assert.ok(Date.parse(percent.promoUntil) > FIXED_NOW);
  const block = parseCommand(
    "acabou o material, bloqueia o brasileiro por 3 dias", FIXED_NOW
  );
  assert.equal(block.days, 3);
});

test("comandos WhatsApp: conversa completa de preço só aplica após o sim, com auditoria", async () => {
  const { docs, store, say } = makeCommandHarness();
  const ask = await say("volume brasileiro agora é 120");
  assert.match(ask, /Entendi: Volume Brasileiro de R\$ 130 para R\$ 120\. Confirma\?/);
  assert.equal(docs.get("volume-brasileiro").price, 130); // nada antes do sim
  const done = await say("sim");
  assert.match(done, /Pronto! Volume Brasileiro agora é R\$ 120/);
  assert.equal(docs.get("volume-brasileiro").price, 120);
  assert.equal(store.audits.length, 1);
  assert.equal(store.audits[0].who, "***4875");
  assert.match(store.audits[0].beforeJson, /"price":130/);
  assert.match(store.audits[0].afterJson, /"price":120/);
});

test("comandos WhatsApp: não cancela, confirmação vencida não aplica, desfaz volta", async () => {
  const { docs, say, advance } = makeCommandHarness();
  await say("russo agora é 200");
  assert.match(await say("não"), /cancelei/);
  assert.equal(docs.get("volume-russo").price, 180);

  await say("russo agora é 200");
  advance(11 * 60_000); // confirmação expira em 10 min
  assert.match(await say("sim"), /nenhuma alteração esperando/);
  assert.equal(docs.get("volume-russo").price, 180);

  await say("russo agora é 200");
  await say("sim");
  assert.equal(docs.get("volume-russo").price, 200);
  assert.match(await say("desfaz"), /desfazer a última alteração/);
  assert.match(await say("sim"), /Desfiz/);
  assert.equal(docs.get("volume-russo").price, 180);
});

test("comandos WhatsApp: promoção com validade, bloqueio temporário e desbloqueio", async () => {
  const { docs, say } = makeCommandHarness();
  assert.match(await say("promoção: russo 150 até domingo"), /promoção do Volume Russo/);
  await say("sim");
  assert.equal(docs.get("volume-russo").price, 150);
  assert.equal(docs.get("volume-russo").originalPrice, 230);
  assert.ok(docs.get("volume-russo").promoUntil);

  assert.match(await say("bloqueia o brasileiro por 3 dias"), /bloquear Volume Brasileiro por 3 dias/);
  await say("sim");
  assert.ok(Date.parse(docs.get("volume-brasileiro").blockedUntil) > FIXED_NOW);

  assert.match(await say("chegou material, desbloqueia o egípcio"), /desbloquear Volume Egípcio/);
  await say("sim");
  assert.equal(docs.get("volume-egipcio").available, true);
});

test("comandos WhatsApp: consulta lista preços e limites recusam sem aplicar", async () => {
  const { docs, say } = makeCommandHarness();
  const list = await say("quais são os preços?");
  assert.match(list, /Volume Brasileiro: R\$ 130/);
  assert.match(list, /Fio a Fio Clássico: R\$ 150.*indisponível/);

  assert.match(await say("brasileiro agora é 10"), /precisa ficar entre R\$ 30 e R\$ 1000/);
  assert.match(await say("promoção: russo 50"), /desconto é maior/);
  assert.equal(docs.get("volume-brasileiro").price, 130);
  assert.equal(docs.get("volume-russo").price, 180);
});

test("comandos WhatsApp: reentrega da mesma mensagem não repete comando nem resposta", async () => {
  const { service } = makeCommandHarness();
  const message = {
    id: "wamid.reentrega", from: "5521973844875", type: "text",
    text: "brasileiro agora é 120",
  };
  assert.match(await service.handleMessage(message), /Confirma\?/);
  assert.equal(await service.handleMessage(message), null);
});

test("comandos WhatsApp: conversa pelo webhook altera o catálogo após confirmação", async () => {
  const sent = [];
  const fetchMock = async (url, options) => {
    sent.push(JSON.parse(options.body));
    return { ok: true, status: 200, async text() { return "{}"; } };
  };
  const { docs, store } = makeCommandHarness();
  const catalogService = createCatalogService({
    store: {
      async list() { return [...docs.values()].map((doc) => ({ ...doc })); },
      async create() { return true; },
      async update(id, patch) {
        docs.set(id, { ...docs.get(id), ...patch });
        return { ...docs.get(id) };
      },
    },
    cacheTtlMs: 0,
    nowFn: () => FIXED_NOW,
  });
  await withServer(
    {
      whatsappWebhookEnv: WHATSAPP_WEBHOOK_ENV,
      fetchImpl: fetchMock,
      catalogService,
      whatsappCommandStore: store,
      whatsappCommandEnv: {},
    },
    async (baseUrl) => {
      const ask = await postWhatsAppWebhook(
        baseUrl,
        whatsappIncomingPayload({ id: "wamid.conv-1", text: "volume brasileiro agora é 120" })
      );
      assert.equal(ask.status, 200);
      assert.match(sent[0].text.body, /Confirma\? Responda sim ou não/);
      assert.equal(docs.get("volume-brasileiro").price, 130);

      const confirm = await postWhatsAppWebhook(
        baseUrl, whatsappIncomingPayload({ id: "wamid.conv-2", text: "sim" })
      );
      assert.equal(confirm.status, 200);
      assert.match(sent[1].text.body, /Pronto! Volume Brasileiro agora é R\$ 120/);
      assert.equal(docs.get("volume-brasileiro").price, 120);

      // Terceiro não comanda nada.
      const third = await postWhatsAppWebhook(
        baseUrl,
        whatsappIncomingPayload({ from: "5521999998888", id: "wamid.conv-3", text: "brasileiro 50" })
      );
      assert.equal(third.status, 200);
      assert.equal(sent.length, 2);
      assert.equal(docs.get("volume-brasileiro").price, 120);
    }
  );
});

test("comandos WhatsApp: revisão Gemini — volta não inverte bloqueio nem preço", () => {
  const block = parseCommand("bloqueia o brasileiro por 3 dias, depois volta", FIXED_NOW);
  assert.equal(block.kind, "block");
  assert.equal(block.days, 3);
  assert.equal(
    parseCommand("acabou o material do egípcio, quando voltar eu aviso", FIXED_NOW).kind,
    "block"
  );
  const price = parseCommand("volta o preço do brasileiro para 150", FIXED_NOW);
  assert.equal(price.kind, "price");
  assert.equal(price.price, 150);
  assert.equal(parseCommand("bloqueia e desbloqueia o russo", FIXED_NOW).kind, "clarify");
  assert.equal(parseCommand("desbloqueia o egípcio", FIXED_NOW).kind, "unblock");
});

test("comandos WhatsApp: revisão Gemini — limite de 90 dias e datas inválidas", () => {
  for (const phrase of [
    "bloqueia o brasileiro por 1000 dias",
    "bloqueia o brasileiro por 91 dias",
    "bloqueia o brasileiro até 20/12/2027",
  ]) {
    const command = parseCommand(phrase, FIXED_NOW);
    assert.equal(command.kind, "clarify", phrase);
    assert.match(command.text, /no máximo 90 dias/);
  }
  assert.equal(parseCommand("bloqueia o brasileiro por 90 dias", FIXED_NOW).kind, "block");
  const badDate = parseCommand("bloqueia o brasileiro até 31/02", FIXED_NOW);
  assert.equal(badDate.kind, "clarify");
  assert.match(badDate.text, /não existe no calendário/);
  const past = parseCommand("bloqueia o brasileiro até 09/12/2026", FIXED_NOW);
  assert.equal(past.kind, "clarify");
  assert.match(past.text, /já passou/);
});

test("comandos WhatsApp: revisão Gemini — valores ambíguos e formatos brasileiros", () => {
  assert.equal(parseCommand("muda o brasileiro de 130 para 150", FIXED_NOW).price, 150);
  const promo = parseCommand("promoção: russo de 180 por 150", FIXED_NOW);
  assert.equal(promo.kind, "promo");
  assert.equal(promo.price, 150);
  assert.equal(parseCommand("volume brasileiro agora é 120,50", FIXED_NOW).price, 120.5);
  assert.equal(parseCommand("russo agora é 1.000", FIXED_NOW).price, 1000);
  assert.equal(parseCommand("promoção: russo 150 dia 30/12", FIXED_NOW).price, 150);
  assert.equal(parseCommand("brasileiro 120 e manutenção 90", FIXED_NOW).kind, "clarify");
  assert.equal(parseCommand("brasileiro 120 ou 130", FIXED_NOW).kind, "clarify");
  const discount = parseCommand("desconto de 80 reais no egípcio", FIXED_NOW);
  assert.equal(discount.kind, "promo");
  assert.equal(discount.delta, -80);
  const increase = parseCommand("aumenta 60 reais no brasileiro", FIXED_NOW);
  assert.equal(increase.kind, "price");
  assert.equal(increase.delta, 60);
  assert.equal(parseCommand("aumenta o brasileiro para 150", FIXED_NOW).price, 150);
  const undoSpecific = parseCommand("desfaz a promoção do russo", FIXED_NOW);
  assert.equal(undoSpecific.kind, "clarify");
  assert.match(undoSpecific.text, /encerra a promoção do russo/);
});

test("comandos WhatsApp: revisão Gemini — conversa com delta, selo e percentual no limite", async () => {
  const { docs, say } = makeCommandHarness();
  // "desconto de 80 reais" sobre o egípcio (R$ 200) = promoção por R$ 120.
  assert.match(await say("desconto de 80 reais no egípcio"), /de R\$ 200 por R\$ 120/);
  await say("sim");
  assert.equal(docs.get("volume-egipcio").price, 120);
  // "aumenta 60 reais" sobre o brasileiro (R$ 130) = R$ 190, não R$ 60.
  assert.match(await say("aumenta 60 reais no brasileiro"), /de R\$ 130 para R\$ 190/);
  await say("não");
  assert.equal(docs.get("volume-brasileiro").price, 130);
  // Mesmo preço com selo de promoção: encerra o selo, não recusa.
  assert.match(
    await say("volume brasileiro agora é 130"),
    /encerrar o selo de promoção \(era R\$ 180\)/
  );
  await say("sim");
  assert.equal(docs.get("volume-brasileiro").price, 130);
  assert.equal(docs.get("volume-brasileiro").originalPrice, null);
  // 60% de R$ 101 arredonda para cima (R$ 41) e não é barrado.
  docs.set("volume-russo", {
    ...docs.get("volume-russo"), price: 101, originalPrice: null, promoUntil: null,
  });
  assert.match(await say("promoção: russo 60% de desconto"), /por R\$ 41/);
  await say("não");
  assert.match(await say("promoção: russo 70% de desconto"), /maior do que o permitido/);
});

test("comandos WhatsApp: revisão Gemini — bloqueio temporário volta sozinho e vira permanente", async () => {
  const { docs, say, advance } = makeCommandHarness();
  // Fio a fio já nasce indisponível: bloqueio por 3 dias volta sozinho.
  const ask = await say("bloqueia o fio a fio por 3 dias");
  assert.match(ask, /volta sozinho/);
  await say("sim");
  assert.equal(docs.get("fio-a-fio").available, true);
  assert.ok(Date.parse(docs.get("fio-a-fio").blockedUntil) > FIXED_NOW);
  advance(4 * 24 * 60 * 60_000);
  const list = await say("quais são os preços?");
  assert.match(list, /Fio a Fio Clássico: R\$ 150 — disponível/);

  // Bloqueio temporário vigente pode virar permanente.
  const second = makeCommandHarness();
  await second.say("bloqueia o brasileiro por 3 dias");
  await second.say("sim");
  assert.match(await second.say("bloqueia o brasileiro"), /indisponível de vez/);
  await second.say("sim");
  assert.equal(second.docs.get("volume-brasileiro").available, false);
  assert.equal(second.docs.get("volume-brasileiro").blockedUntil, null);
  // Já indisponível permanente: nada para mudar.
  assert.match(await second.say("bloqueia o brasileiro"), /já está indisponível/);
});

test("comandos WhatsApp: revisão Gemini — áudio pede escrita e reentrega não consome flood", async () => {
  const { service, say } = makeCommandHarness();
  const audio = await service.handleMessage({
    id: "wamid.audio-1", from: "5521973844875", type: "audio", text: "",
  });
  assert.match(audio, /só entendo mensagem escrita/);
  const sticker = await service.handleMessage({
    id: "wamid.figurinha-1", from: "5521973844875", type: "sticker", text: "",
  });
  assert.match(sticker, /áudio e foto ainda não/);
  // Reentregas da mesma mensagem retornam null sem gastar a cota de
  // flood: depois de 25 reentregas, uma mensagem nova ainda responde.
  const message = {
    id: "wamid.reentrega-flood", from: "5521973844875", type: "text",
    text: "quais são os preços?",
  };
  assert.match(await service.handleMessage(message), /Preços e disponibilidade/);
  for (let i = 0; i < 25; i += 1) {
    assert.equal(await service.handleMessage(message), null);
  }
  assert.match(await say("quais são os preços?"), /Preços e disponibilidade/);
});

test("comandos WhatsApp: reavaliação Gemini — \"dia DD/MM\" é prazo igual a \"até DD/MM\"", async () => {
  // Promoção: "dia 30/12" gera promoUntil (antes só o preço era lido).
  const promo = parseCommand("promoção russo 150 dia 30/12", FIXED_NOW);
  assert.equal(promo.kind, "promo");
  assert.equal(promo.price, 150);
  assert.equal(
    promo.promoUntil,
    parseCommand("promoção russo 150 até 30/12", FIXED_NOW).promoUntil
  );
  assert.ok(Date.parse(promo.promoUntil) > FIXED_NOW);
  // Bloqueio: "dia 30/12" gera blockedUntil, igual ao "até".
  const block = parseCommand("bloqueia o egípcio dia 30/12", FIXED_NOW);
  assert.equal(block.kind, "block");
  assert.equal(
    block.blockedUntil,
    parseCommand("bloqueia o egípcio até 30/12", FIXED_NOW).blockedUntil
  );
  // Validações valem também para o "dia": data inexistente, passado
  // com ano explícito e limite de 90 dias no bloqueio.
  const badDate = parseCommand("bloqueia o egípcio dia 31/02", FIXED_NOW);
  assert.equal(badDate.kind, "clarify");
  assert.match(badDate.text, /não existe no calendário/);
  const past = parseCommand("bloqueia o egípcio dia 09/12/2026", FIXED_NOW);
  assert.equal(past.kind, "clarify");
  assert.match(past.text, /já passou/);
  const tooLong = parseCommand("bloqueia o egípcio dia 20/12/2027", FIXED_NOW);
  assert.equal(tooLong.kind, "clarify");
  assert.match(tooLong.text, /no máximo 90 dias/);

  // Conversa completa: promoção e bloqueio com "dia" aplicam o prazo.
  const { docs, say } = makeCommandHarness();
  assert.match(await say("promoção russo 150 dia 30/12"), /até 30\/12/);
  await say("sim");
  assert.equal(docs.get("volume-russo").price, 150);
  assert.equal(docs.get("volume-russo").promoUntil, promo.promoUntil);
  assert.match(await say("bloqueia o egípcio dia 30/12"), /30\/12/);
  await say("sim");
  assert.equal(docs.get("volume-egipcio").blockedUntil, block.blockedUntil);
});

test("aviso de alteração (#76): Amanda confirma, Rafael é avisado com antes/depois", async () => {
  const notices = [];
  const { docs, say } = makeCommandHarness({
    env: {
      WHATSAPP_CHANGE_NOTIFY_NUMBER: "5521974527006",
      META_PROFESSIONAL_RECIPIENTS: "5521974527006,5521973844875",
    },
    onChangeApplied: async (notice) => { notices.push(notice); },
  });
  await say("quais são os preços?");
  await say("volume brasileiro agora é 120");
  await say("não");
  assert.equal(notices.length, 0, "consulta e cancelamento não avisam");
  await say("volume brasileiro agora é 120");
  const done = await say("sim");
  assert.match(done, /agora é R\$ 120/);
  assert.equal(docs.get("volume-brasileiro").price, 120);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].to, "5521974527006");
  assert.match(notices[0].body, /Quem: Amanda/);
  assert.match(notices[0].body, /Volume Brasileiro de R\$ 130 para R\$ 120/);
  assert.match(notices[0].body, /Preço: R\$ 130 → R\$ 120/);
  assert.doesNotMatch(notices[0].body, /5521973844875/);
});

test("aviso de alteração (#76): falha no aviso não afeta alteração nem resposta", async () => {
  const errors = [];
  const { docs, say } = makeCommandHarness({
    env: { WHATSAPP_CHANGE_NOTIFY_NUMBER: "5521974527006" },
    onChangeApplied: async () => { throw new Error("Graph API respondeu HTTP 400"); },
    logger: { log() {}, error(...args) { errors.push(args.join(" ")); } },
  });
  await say("bloqueia o egípcio por 3 dias");
  const done = await say("sim");
  assert.match(done, /ficou indisponível/);
  assert.ok(docs.get("volume-egipcio").blockedUntil, "alteração aplicada apesar da falha");
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Falha ao avisar alteração/);
  assert.doesNotMatch(errors[0], /5521974527006/, "log sem número completo");
});

test("aviso de alteração (#76): desligável e Rafael não avisa ele mesmo", async () => {
  const notices = [];
  const off = makeCommandHarness({
    env: {
      WHATSAPP_CHANGE_NOTIFY_NUMBER: "5521974527006",
      WHATSAPP_CHANGE_NOTIFY_ENABLED: "off",
    },
    onChangeApplied: async (notice) => { notices.push(notice); },
  });
  await off.say("volume brasileiro agora é 120");
  await off.say("sim");
  assert.equal(notices.length, 0, "desligado por configuração");

  const own = makeCommandHarness({
    env: { WHATSAPP_CHANGE_NOTIFY_NUMBER: "5521974527006" },
    onChangeApplied: async (notice) => { notices.push(notice); },
  });
  // Rafael comanda do próprio número (forma sem o 9 também é ele).
  await own.say("volume brasileiro agora é 120", "552174527006");
  await own.say("sim", "552174527006");
  assert.equal(own.docs.get("volume-brasileiro").price, 120);
  assert.equal(notices.length, 0, "alteração do próprio Rafael não gera aviso");
});

test("aviso de alteração (#76): envio via Graph API e código de erro sanitizado", async () => {
  const calls = [];
  const okFetch = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, status: 200, json: async () => ({}) };
  };
  await sendChangeNotification(
    { META_ACCESS_TOKEN: "token-teste", META_PHONE_NUMBER_ID: "123" },
    okFetch, "5521974527006", "texto do aviso"
  );
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /graph\.facebook\.com\/v27\.0\/123\/messages$/);
  const sent = JSON.parse(calls[0].options.body);
  assert.equal(sent.to, "5521974527006");
  assert.equal(sent.type, "text");
  assert.equal(sent.text.body, "texto do aviso");

  const failFetch = async () => ({
    ok: false,
    status: 400,
    json: async () => ({
      error: { code: 131047, error_subcode: 2494010, message: "detalhe com dado" },
    }),
  });
  await assert.rejects(
    sendChangeNotification(
      { META_ACCESS_TOKEN: "token-teste", META_PHONE_NUMBER_ID: "123" },
      failFetch, "5521974527006", "texto"
    ),
    (error) => {
      assert.match(error.message, /HTTP 400 código 131047 subcódigo 2494010/);
      assert.doesNotMatch(error.message, /detalhe com dado/);
      return true;
    }
  );
});

test("aviso de alteração (#76): número inválido/ausente avisa e não envia; quem desconhecido é neutro", async () => {
  assert.equal(changeNotifyConfig({}).enabled, false);
  assert.equal(changeNotifyConfig({}).warning, null, "sem configuração, sem ruído");
  assert.match(
    changeNotifyConfig({ WHATSAPP_CHANGE_NOTIFY_ENABLED: "on" }).warning,
    /ausente/
  );
  const invalid = changeNotifyConfig({ WHATSAPP_CHANGE_NOTIFY_NUMBER: "123" });
  assert.equal(invalid.enabled, false);
  assert.match(invalid.warning, /inválido \(3 dígitos/);
  assert.equal(
    changeNotifyConfig({
      WHATSAPP_CHANGE_NOTIFY_NUMBER: "123",
      WHATSAPP_CHANGE_NOTIFY_ENABLED: "off",
    }).warning,
    null,
    "desligado de propósito não gera aviso"
  );

  const warnings = [];
  const notices = [];
  const { say } = makeCommandHarness({
    env: {
      WHATSAPP_CHANGE_NOTIFY_NUMBER: "5521974527006",
      META_PROFESSIONAL_RECIPIENTS: "5521974527006,5521973844875",
    },
    onChangeApplied: async (notice) => { notices.push(notice); },
    logger: { log() {}, warn(...args) { warnings.push(args.join(" ")); }, error() {} },
  });
  // Outro número autorizado que não é o da Amanda nem o do Rafael.
  await say("volume brasileiro agora é 120", "5521988887777");
  await say("sim", "5521988887777");
  assert.equal(notices.length, 1);
  assert.match(notices[0].body, /Quem: número autorizado \*\*\*7777/);
  assert.doesNotMatch(notices[0].body, /Quem: Amanda/);
  assert.equal(warnings.length, 0);
});

// --- Bloqueio de horário/dia pelo WhatsApp (#77) ---
function makeScheduleBlocksFake(conflicts = 0) {
  const blocks = [];
  let seq = 0;
  return {
    blocks,
    async listFuture() { return blocks.map((block) => ({ ...block })); },
    async create(block) {
      const created = { ...block, id: `block-${seq += 1}` };
      blocks.push(created);
      return { id: created.id };
    },
    async remove(id) {
      const index = blocks.findIndex((block) => block.id === id);
      if (index >= 0) blocks.splice(index, 1);
    },
    async countConflicts() { return conflicts; },
  };
}

test("agenda (#77): parser resolve datas relativas e horários no fuso do salão", () => {
  // FIXED_NOW: quinta 10/12/2026 12:00 BRT.
  assert.deepEqual(parseCommand("amanhã não trabalho", FIXED_NOW), {
    kind: "schedule_block",
    block: { dateIso: "2026-12-11", startMin: 480, endMin: 1260 },
    summary: "sexta-feira, 11/12/2026: sem atendimento o dia todo",
  });
  assert.equal(parseCommand("bloqueia dia 25/12", FIXED_NOW).block.dateIso, "2026-12-25");
  const until = parseCommand("sexta só até as 15h", FIXED_NOW);
  assert.deepEqual(until.block, { dateIso: "2026-12-11", startMin: 900, endMin: 1260 });
  assert.match(until.summary, /sexta-feira, 11\/12\/2026: atendimento só até as 15h/);
  const from = parseCommand("sexta começo às 11h", FIXED_NOW);
  assert.deepEqual(from.block, { dateIso: "2026-12-11", startMin: 480, endMin: 660 });
  assert.equal(parseCommand("desbloqueia dia 25/12", FIXED_NOW).kind, "schedule_unblock");
  assert.equal(parseCommand("quais dias estão bloqueados?", FIXED_NOW).kind, "schedule_query");
  // Com procedimento, continua sendo bloqueio de procedimento (#69).
  assert.equal(parseCommand("bloqueia o egípcio dia 30/12", FIXED_NOW).kind, "block");
  // Ambíguos/fora das regras: esclarece, nunca chuta.
  assert.equal(parseCommand("só até as 15h", FIXED_NOW).kind, "clarify");
  assert.match(parseCommand("sexta só até as 21h", FIXED_NOW).text, /8h e 21h/);
  assert.match(parseCommand("bloqueia dia 13/12", FIXED_NOW).text, /já não atende/);
  assert.match(parseCommand("bloqueia dia 31/02", FIXED_NOW).text, /não existe/);
  assert.match(parseCommand("bloqueia dia 01/12/2026", FIXED_NOW).text, /já passou/);
});

test("agenda (#77): bloquear com confirmação, conflito avisado, consultar, desbloquear e desfazer", async () => {
  const scheduleBlocks = makeScheduleBlocksFake(2);
  const notices = [];
  const { store, say } = makeCommandHarness({
    env: {
      WHATSAPP_CHANGE_NOTIFY_NUMBER: "5521974527006",
      META_PROFESSIONAL_RECIPIENTS: "5521974527006,5521973844875",
    },
    onChangeApplied: async (notice) => { notices.push(notice); },
    scheduleBlocks,
  });
  assert.match(await say("quais dias estão bloqueados?"), /Nenhum dia/);
  const confirm = await say("amanhã não trabalho");
  assert.match(confirm, /sexta-feira, 11\/12\/2026/);
  assert.match(confirm, /já tem 2 agendamentos/);
  assert.match(confirm, /NÃO serão cancelados/);
  assert.equal(scheduleBlocks.blocks.length, 0, "nada sem o sim");
  assert.match(await say("sim"), /Pronto!/);
  assert.equal(scheduleBlocks.blocks.length, 1);
  assert.equal(store.audits.length, 1);
  assert.match(notices[0].body, /sem atendimento o dia todo/);
  assert.match(await say("quais dias estão bloqueados?"), /11\/12\/2026/);

  assert.match(await say("desbloqueia dia 11/12"), /desbloquear/);
  assert.match(await say("não"), /cancelei/);
  assert.equal(scheduleBlocks.blocks.length, 1, "não cancela o desbloqueio");
  await say("desbloqueia dia 11/12");
  assert.match(await say("sim"), /desbloqueado/);
  assert.equal(scheduleBlocks.blocks.length, 0);
  assert.match(await say("desbloqueia dia 11/12"), /Não encontrei bloqueio/);

  // Desfaz volta o bloqueio removido; desfaz de novo remove.
  await say("desfaz");
  await say("sim");
  assert.equal(scheduleBlocks.blocks.length, 1, "desfazer o desbloqueio rebloqueia");
});

test("agenda (#77) revisão Gemini: remoção, turno/janela, próxima semana e vários dias", () => {
  // FIXED_NOW: quinta 10/12/2026 12:00 BRT.
  // 1. Tirar/remover/cancelar bloqueio é desbloquear, nunca inverter.
  for (const phrase of [
    "tira o bloqueio de sexta",
    "remove o bloqueio de sexta",
    "cancela o bloqueio de sexta",
  ]) {
    const command = parseCommand(phrase, FIXED_NOW);
    assert.equal(command.kind, "schedule_unblock", phrase);
    assert.equal(command.block.dateIso, "2026-12-11", phrase);
  }
  assert.equal(
    parseCommand("tira o bloqueio dia 25/12", FIXED_NOW).kind,
    "schedule_unblock"
  );
  assert.equal(parseCommand("tira o bloqueio do egípcio", FIXED_NOW).kind, "unblock");

  // 2. Turno/janela não vira dia inteiro em silêncio.
  assert.deepEqual(parseCommand("sexta não trabalho à tarde", FIXED_NOW).block,
    { dateIso: "2026-12-11", startMin: 720, endMin: 1260 });
  assert.deepEqual(parseCommand("bloqueia dia 25/12 de manhã", FIXED_NOW).block,
    { dateIso: "2026-12-25", startMin: 480, endMin: 720 });
  assert.deepEqual(parseCommand("bloqueia sexta das 14h às 16h", FIXED_NOW).block,
    { dateIso: "2026-12-11", startMin: 840, endMin: 960 });
  assert.deepEqual(parseCommand("sexta só trabalho de manhã", FIXED_NOW).block,
    { dateIso: "2026-12-11", startMin: 720, endMin: 1260 });
  assert.equal(parseCommand("sexta trabalho à tarde", FIXED_NOW).kind, "clarify");
  assert.equal(parseCommand("sexta das 14h às 16h", FIXED_NOW).kind, "clarify");
  assert.equal(
    parseCommand("bloqueia sexta das 16h às 14h", FIXED_NOW).kind, "clarify"
  );

  // 3. "próxima sexta"/"sexta que vem" é a semana seguinte, nunca hoje
  // nem a sexta imediata.
  assert.equal(
    parseCommand("próxima sexta não trabalho", FIXED_NOW).block.dateIso,
    "2026-12-18"
  );
  assert.equal(
    parseCommand("sexta que vem não trabalho", FIXED_NOW).block.dateIso,
    "2026-12-18"
  );
  const fridayNow = Date.parse("2026-12-11T12:00:00-03:00");
  assert.equal(
    parseCommand("sexta não trabalho", fridayNow).block.dateIso, "2026-12-11"
  );
  assert.equal(
    parseCommand("próxima sexta não trabalho", fridayNow).block.dateIso,
    "2026-12-18"
  );
  assert.equal(
    parseCommand("sexta que vem não trabalho", fridayNow).block.dateIso,
    "2026-12-18"
  );

  // 4. Vários dias: esclarece um de cada vez, nunca só a primeira data.
  for (const phrase of [
    "bloqueia de 25/12 até 28/12",
    "bloqueia dias 25/12 e 26/12",
    "bloqueia sexta e sábado",
    "bloqueia sexta por 3 dias",
  ]) {
    const command = parseCommand(phrase, FIXED_NOW);
    assert.equal(command.kind, "clarify", phrase);
    assert.match(command.text, /um dia de cada vez/, phrase);
  }

  // 5. "desfaz" com complemento não desfaz alteração genérica.
  const specificUndo = parseCommand("desfaz o bloqueio de sexta", FIXED_NOW);
  assert.equal(specificUndo.kind, "clarify");
  assert.match(specificUndo.text, /tira o bloqueio de sexta/);
  assert.equal(parseCommand("desfaz", FIXED_NOW).kind, "undo");
  assert.equal(parseCommand("desfaz por favor", FIXED_NOW).kind, "undo");

  // 6. Limites de atendimento sem pedir procedimento.
  assert.deepEqual(parseCommand("sexta trabalho até as 15h", FIXED_NOW).block,
    { dateIso: "2026-12-11", startMin: 900, endMin: 1260 });
  assert.deepEqual(parseCommand("sexta só a partir das 11h", FIXED_NOW).block,
    { dateIso: "2026-12-11", startMin: 480, endMin: 660 });
  // E o sentido inverso continua distinto, sem inverter.
  assert.deepEqual(
    parseCommand("sexta não trabalho até as 15h", FIXED_NOW).block,
    { dateIso: "2026-12-11", startMin: 480, endMin: 900 }
  );
  assert.equal(parseCommand("bloqueia sexta até as 15h", FIXED_NOW).kind, "clarify");
});

test("agenda (#77) revisão Gemini: duplicado não cria e desfaz múltiplo remove todos", async () => {
  const scheduleBlocks = makeScheduleBlocksFake(0);
  const { say } = makeCommandHarness({ scheduleBlocks });

  // Dois bloqueios no mesmo dia, sem sobreposição.
  await say("bloqueia sexta das 9h às 12h");
  assert.match(await say("sim"), /Pronto!/);
  await say("bloqueia sexta das 14h às 16h");
  assert.match(await say("sim"), /Pronto!/);
  assert.equal(scheduleBlocks.blocks.length, 2);

  // 7a. Mesmo período de novo: avisa, não duplica, não deixa pendente.
  assert.match(
    await say("bloqueia sexta das 14h às 16h"), /já está bloqueado/
  );
  assert.equal(scheduleBlocks.blocks.length, 2, "não duplicou");
  assert.match(await say("sim"), /nenhuma alteração esperando/);
  // Sobreposição parcial também não duplica.
  assert.match(
    await say("bloqueia sexta das 15h às 17h"), /já está bloqueado/
  );
  assert.equal(scheduleBlocks.blocks.length, 2, "parcial não duplicou");

  // Desbloquear o dia remove os dois; desfazer rebloqueia os dois;
  // desfazer de novo remove os dois (todos os ids guardados).
  await say("tira o bloqueio de sexta");
  assert.match(await say("sim"), /desbloqueado/);
  assert.equal(scheduleBlocks.blocks.length, 0);
  await say("desfaz");
  assert.match(await say("sim"), /bloqueio voltou/);
  assert.equal(scheduleBlocks.blocks.length, 2, "reblock recriou os dois");
  await say("desfaz");
  assert.match(await say("sim"), /Desfiz o bloqueio/);
  assert.equal(scheduleBlocks.blocks.length, 0, "desfaz removeu todos os ids");
});

test("agenda (#77): adaptador Calendar cria evento marcado e conta só cliente", async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if ((options.method || "GET") === "POST") {
      return { ok: true, status: 200, json: async () => ({ id: "evt-block-1" }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        items: [
          {
            id: "evt-cliente", status: "confirmed",
            start: { dateTime: "2026-12-11T10:00:00-03:00" },
            end: { dateTime: "2026-12-11T12:00:00-03:00" },
          },
          {
            id: "evt-block-1", status: "confirmed",
            start: { dateTime: "2026-12-11T09:00:00-03:00" },
            end: { dateTime: "2026-12-11T19:00:00-03:00" },
            extendedProperties: {
              private: {
                museScheduleBlock: "1", dateIso: "2026-12-11",
                startMin: "540", endMin: "1140",
              },
            },
          },
        ],
      }),
    };
  };
  const blocks = createCalendarScheduleBlocks({
    auth: makeAuthMock(), fetchImpl, calendarId: "cal-teste",
  });
  const created = await blocks.create({ dateIso: "2026-12-11", startMin: 540, endMin: 1140 });
  assert.equal(created.id, "evt-block-1");
  const createBody = JSON.parse(calls[0].options.body);
  assert.equal(createBody.extendedProperties.private.museScheduleBlock, "1");
  assert.equal(createBody.start.dateTime, "2026-12-11T09:00:00-03:00");
  assert.equal(createBody.transparency, "opaque");
  const future = await blocks.listFuture(FIXED_NOW);
  assert.deepEqual(future, [{
    id: "evt-block-1", dateIso: "2026-12-11", startMin: 540, endMin: 1140,
  }]);
  assert.equal(
    await blocks.countConflicts({ dateIso: "2026-12-11", startMin: 540, endMin: 1140 }),
    1,
    "só o agendamento da cliente conta como conflito"
  );
});

// --- Alertas de falha silenciosa (#61) ---
const { createAlerter, withTransientRetry, sanitizeDetails } = require("./alerts");

test("#61: alerta sanitiza detalhes e nunca leva dado de cliente", async () => {
  const logs = [];
  const alerter = createAlerter({
    env: {},
    logger: { error: (line) => logs.push(String(line)) },
    nowFn: () => FIXED_NOW,
  });
  const result = await alerter.report("whatsapp_notification_failed", {
    status: 500, clientName: "Maria", clientPhone: "21999998888",
  });
  assert.equal(result.whatsapp, "disabled"); // sem número/token: só log
  const parsed = JSON.parse(logs[0]);
  assert.equal(parsed.alert, true);
  assert.equal(parsed.alertType, "whatsapp_notification_failed");
  assert.equal(parsed.status, 500);
  assert.ok(!logs[0].includes("Maria") && !logs[0].includes("99999"));
  assert.deepEqual(sanitizeDetails({ status: "500", code: 131047 }), { code: 131047 });
});

test("#61: cooldown suprime spam e conta ocorrências", async () => {
  let now = FIXED_NOW;
  const sent = [];
  const alerter = createAlerter({
    env: {
      ALERT_WHATSAPP_NUMBER: "5521974527006",
      META_ACCESS_TOKEN: "token-teste",
      META_PHONE_NUMBER_ID: "123",
    },
    fetchImpl: async (url, options) => {
      sent.push(JSON.parse(options.body).text.body);
      return { ok: true, status: 200 };
    },
    logger: { error: () => {} },
    nowFn: () => now,
  });
  assert.equal((await alerter.report("calendar_create_failed", { status: 503 })).whatsapp, "sent");
  assert.equal((await alerter.report("calendar_create_failed", { status: 503 })).whatsapp, "suppressed");
  assert.equal((await alerter.report("calendar_create_failed", { status: 503 })).whatsapp, "suppressed");
  now += 16 * 60_000; // passou o cooldown de 15 min
  assert.equal((await alerter.report("calendar_create_failed", { status: 503 })).whatsapp, "sent");
  assert.equal(sent.length, 2);
  assert.match(sent[1], /\+2 ocorrência/);
});

test("#61: falha ao alertar não lança nem quebra o fluxo", async () => {
  const alerter = createAlerter({
    env: {
      ALERT_WHATSAPP_NUMBER: "5521974527006",
      META_ACCESS_TOKEN: "token-teste",
      META_PHONE_NUMBER_ID: "123",
    },
    fetchImpl: async () => { throw new Error("rede fora"); },
    logger: { error: () => {} },
    nowFn: () => FIXED_NOW,
  });
  const result = await alerter.report("mercadopago_pix_create_failed", { status: 502 });
  assert.equal(result.whatsapp, "failed");
});

test("#61: retry só em falha transitória", async () => {
  let calls = 0;
  const ok = await withTransientRetry(async () => {
    calls += 1;
    return { status: calls === 1 ? 503 : 200 };
  }, { sleep: async () => {} });
  assert.equal(ok.status, 200);
  assert.equal(calls, 2);

  calls = 0;
  const badRequest = await withTransientRetry(async () => {
    calls += 1;
    return { status: 400 };
  }, { sleep: async () => {} });
  assert.equal(badRequest.status, 400);
  assert.equal(calls, 1); // 4xx não repete
});

// --- Pix Mercado Pago (#90) ------------------------------------------------
const crypto90 = require("crypto");
const { mercadoPagoPixReferenceId } = require("./index");
const {
  applyMercadoPagoExtraHeaders,
  createMercadoPagoClient,
  getMercadoPagoConfig,
  mapMercadoPagoStatus,
  sanitizeMercadoPagoPixOrder,
  verifyMercadoPagoWebhookSignature,
} = require("./mercadopago");
const MP_ORDER_ID = "ORDTST01MA3K410ZAYM0EK28N1EQA0HD";
const MP_PAYLOAD = {
  bookingEventId: "evento-calendario-90",
  procId: "volume-brasileiro",
  clientName: "Maria Silva",
  clientEmail: "maria.teste@example.com",
  amountCents: 1, // ignorado: valor vem do catálogo/snapshot do servidor
};

function mpRawOrder(referenceId, status = "action_required", detail = "waiting_transfer") {
  return {
    id: MP_ORDER_ID,
    type: "online",
    status,
    status_detail: detail,
    total_amount: "123.50",
    external_reference: referenceId,
    payer: { email: "maria.teste@example.com" },
    transactions: {
      payments: [{
        id: "PAY01MA3K411BFSPANTWNVQ8HHQ1K",
        status,
        status_detail: detail,
        amount: "123.50",
        payment_method: {
          id: "pix",
          type: "bank_transfer",
          qr_code: "000201pix-copia-e-cola-teste",
          qr_code_base64: "aVZCT1J3MEtHZ28=",
          ticket_url: "https://www.mercadopago.com.br/payments/teste/ticket",
        },
      }],
    },
  };
}

function mpServerOptions(overrides = {}) {
  return {
    mercadopagoEnv: {
      MERCADOPAGO_PIX_ENABLED: "true",
      MERCADOPAGO_ENVIRONMENT: "test",
      MERCADOPAGO_TEST_ACCESS_TOKEN: "token-teste-mp",
    },
    mercadopagoPixStore: createMemoryPixStore(),
    paidFollowUpFn: async () => {},
    pixBookingVerifyFn: async () => ({ procId: "volume-brasileiro", createdAtMs: FIXED_NOW }),
    mercadopagoPixCreateFn: async (payload) => mpRawOrder(payload.referenceId),
    mercadopagoPixGetFn: async () => mpRawOrder(
      mercadoPagoPixReferenceId(MP_PAYLOAD.bookingEventId), "processed", "accredited"
    ),
    ...overrides,
  };
}

async function postMpOrder(baseUrl, payload = MP_PAYLOAD) {
  const res = await fetch(`${baseUrl}/mercadopago/pix/orders`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: await res.json() };
}

test("Mercado Pago: config fail-closed sem flag, ambiente ou token; produção exige chaves próprias", () => {
  assert.equal(getMercadoPagoConfig({}).configured, false);
  assert.equal(getMercadoPagoConfig({
    MERCADOPAGO_PIX_ENABLED: "true", MERCADOPAGO_TEST_ACCESS_TOKEN: "t",
  }).configured, false); // sem ambiente explícito
  assert.equal(getMercadoPagoConfig({
    MERCADOPAGO_PIX_ENABLED: "true", MERCADOPAGO_ENVIRONMENT: "test",
  }).configured, false); // sem token
  assert.equal(getMercadoPagoConfig({
    MERCADOPAGO_PIX_ENABLED: "true", MERCADOPAGO_ENVIRONMENT: "production",
    MERCADOPAGO_PRODUCTION_ACCESS_TOKEN: "p",
  }).configured, false); // produção sem habilitação explícita
  assert.equal(getMercadoPagoConfig({
    MERCADOPAGO_PIX_ENABLED: "true", MERCADOPAGO_ENVIRONMENT: "production",
    MERCADOPAGO_PRODUCTION_ENABLED: "true",
    MERCADOPAGO_PRODUCTION_ACCESS_TOKEN: "igual",
    MERCADOPAGO_TEST_ACCESS_TOKEN: "igual",
  }).configured, false); // token produção igual ao de teste
  assert.equal(getMercadoPagoConfig({
    MERCADOPAGO_PIX_ENABLED: "true", MERCADOPAGO_ENVIRONMENT: "test",
    MERCADOPAGO_TEST_ACCESS_TOKEN: "t",
  }).configured, true);
});

test("Mercado Pago: tradução de status nunca inventa PAID", () => {
  assert.equal(mapMercadoPagoStatus("processed", "accredited"), "PAID");
  assert.equal(mapMercadoPagoStatus("action_required", "waiting_transfer"), "WAITING");
  assert.equal(mapMercadoPagoStatus("canceled", "expired"), "EXPIRED");
  assert.equal(mapMercadoPagoStatus("failed", "expired"), "EXPIRED");
  assert.equal(mapMercadoPagoStatus("canceled", "canceled"), "CANCELED");
  assert.equal(mapMercadoPagoStatus("failed", "failed"), "DECLINED");
  assert.equal(mapMercadoPagoStatus("desconhecido", "novo"), "WAITING");
  const sanitized = sanitizeMercadoPagoPixOrder(mpRawOrder("mp90-x"));
  assert.equal(sanitized.status, "WAITING");
  assert.equal(sanitized.amountCents, 12350);
  assert.match(sanitized.qrCodeImageUrl, /^data:image\/png;base64,/);
  assert.doesNotMatch(JSON.stringify(sanitized), /maria\.teste|ticket/);
});

test("Mercado Pago: flag desligada retorna 403 sem chamar a API", async () => {
  let calls = 0;
  await withServer(
    mpServerOptions({
      mercadopagoEnv: { MERCADOPAGO_ENVIRONMENT: "test", MERCADOPAGO_TEST_ACCESS_TOKEN: "t" },
      mercadopagoPixCreateFn: async () => { calls += 1; },
      mercadopagoPixGetFn: async () => { calls += 1; },
    }),
    async (baseUrl) => {
      assert.equal((await postMpOrder(baseUrl)).status, 403);
      assert.equal((await fetch(`${baseUrl}/mercadopago/pix/orders/${MP_ORDER_ID}`)).status, 403);
      assert.equal(calls, 0);
    }
  );
});

test("Mercado Pago: cria Pix com 5% do servidor, persiste sanitizado e deduplica", async () => {
  const options = mpServerOptions();
  let seenPayload = null;
  let createCalls = 0;
  options.mercadopagoPixCreateFn = async (payload) => {
    createCalls += 1;
    seenPayload = payload;
    return mpRawOrder(payload.referenceId);
  };
  await withServer(options, async (baseUrl) => {
    const first = await postMpOrder(baseUrl);
    assert.equal(first.status, 201);
    assert.equal(first.body.order.provider, "mercadopago");
    assert.equal(first.body.order.status, "WAITING");
    assert.equal(first.body.order.amountCents, 12350); // 130 com 5% de desconto
    assert.equal(first.body.order.originalAmountCents, 13000);
    assert.equal(first.body.order.paymentState, "awaiting_payment");
    assert.ok(first.body.order.qrCodeText);
    assert.doesNotMatch(JSON.stringify(first.body), /maria\.teste|52998224725|ticket/);
    assert.equal(seenPayload.amountCents, 12350);
    assert.equal(seenPayload.customerEmail, "maria.teste@example.com");
    assert.equal("customerTaxId" in seenPayload, false);
    const stored = await options.mercadopagoPixStore.getByReference(
      mercadoPagoPixReferenceId(MP_PAYLOAD.bookingEventId)
    );
    assert.doesNotMatch(JSON.stringify(stored), /maria\.teste|52998224725/);
    const duplicate = await postMpOrder(baseUrl);
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.body.duplicate, true);
    assert.equal(createCalls, 1);
    // Polling reconfirma na API e vira PAID com follow-up deduplicado.
    const statusRes = await fetch(`${baseUrl}/mercadopago/pix/orders/${MP_ORDER_ID}`);
    const statusBody = await statusRes.json();
    assert.equal(statusBody.order.status, "PAID");
    assert.equal(statusBody.order.paymentState, "paid_discount");
  });
});

test("Mercado Pago: Pix expirado regenera nova cobrança com nova janela", async () => {
  let now = FIXED_NOW;
  let calls = 0;
  const options = mpServerOptions({
    nowFn: () => now,
    mercadopagoPixCreateFn: async (payload) => {
      calls += 1;
      const raw = mpRawOrder(payload.referenceId);
      raw.id = calls === 1 ? MP_ORDER_ID : "ORDTST02MA3K410ZAYM0EK28N1EQA0HD";
      return raw;
    },
    mercadopagoPixGetFn: async () => mpRawOrder(
      mercadoPagoPixReferenceId(MP_PAYLOAD.bookingEventId), "canceled", "expired"
    ),
  });
  await withServer(options, async (baseUrl) => {
    const first = await postMpOrder(baseUrl);
    assert.equal(first.status, 201);
    now += 31 * 60_000;
    const second = await postMpOrder(baseUrl);
    assert.equal(second.status, 201);
    assert.equal(second.body.duplicate, false);
    assert.notEqual(second.body.order.orderId, first.body.order.orderId);
    assert.equal(Date.parse(second.body.order.expiresAt), now + 30 * 60_000);
    assert.equal(calls, 2);
    const duplicate = await postMpOrder(baseUrl);
    assert.equal(duplicate.body.duplicate, true);
    assert.equal(calls, 2);
  });
});

test("Mercado Pago: Pix vencido pago remoto bloqueia regeneração", async () => {
  let now = FIXED_NOW;
  let calls = 0;
  const options = mpServerOptions({
    nowFn: () => now,
    mercadopagoPixCreateFn: async (payload) => {
      calls += 1;
      return mpRawOrder(payload.referenceId);
    },
    mercadopagoPixGetFn: async () => mpRawOrder(
      mercadoPagoPixReferenceId(MP_PAYLOAD.bookingEventId), "processed", "accredited"
    ),
  });
  await withServer(options, async (baseUrl) => {
    assert.equal((await postMpOrder(baseUrl)).status, 201);
    now += 31 * 60_000;
    const second = await postMpOrder(baseUrl);
    assert.equal(second.status, 200);
    assert.equal(second.body.duplicate, true);
    assert.equal(second.body.order.status, "PAID");
    assert.equal(calls, 1);
  });
});

test("Mercado Pago: Pix vencido inconclusivo bloqueia regeneração", async () => {
  let now = FIXED_NOW;
  let calls = 0;
  const options = mpServerOptions({
    nowFn: () => now,
    mercadopagoPixCreateFn: async (payload) => { calls += 1; return mpRawOrder(payload.referenceId); },
    mercadopagoPixGetFn: async () => mpRawOrder(
      mercadoPagoPixReferenceId(MP_PAYLOAD.bookingEventId), "processing", "pending_review_manual"
    ),
  });
  await withServer(options, async (baseUrl) => {
    assert.equal((await postMpOrder(baseUrl)).status, 201);
    now += 31 * 60_000;
    const second = await postMpOrder(baseUrl);
    assert.equal(second.status, 502);
    assert.equal(calls, 1);
  });
});

test("Mercado Pago: webhook valida x-signature e reconfirma na API, sem confiar no payload", async () => {
  const secret = "segredo-webhook-teste";
  const options = mpServerOptions({
    mercadopagoEnv: {
      MERCADOPAGO_PIX_ENABLED: "true",
      MERCADOPAGO_ENVIRONMENT: "test",
      MERCADOPAGO_TEST_ACCESS_TOKEN: "token-teste-mp",
      MERCADOPAGO_WEBHOOK_SECRET: secret,
    },
  });
  await withServer(options, async (baseUrl) => {
    await postMpOrder(baseUrl);
    const ts = "1742505638683";
    const requestId = "req-teste-90";
    // Manifest oficial usa data.id em minúsculas, mesmo com o ID da
    // order em maiúsculas (ORDTST...) na URL da notificação.
    const manifest = `id:${MP_ORDER_ID.toLowerCase()};request-id:${requestId};ts:${ts};`;
    const v1 = crypto90.createHmac("sha256", secret).update(manifest).digest("hex");
    assert.equal(verifyMercadoPagoWebhookSignature(
      { dataId: MP_ORDER_ID, requestId, signatureHeader: `ts=${ts},v1=${v1}` },
      { secret }
    ), true);
    const send = (signature) => fetch(
      `${baseUrl}/mercadopago/webhook?data.id=${MP_ORDER_ID}&type=order`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-signature": signature,
          "x-request-id": requestId,
        },
        // Payload mente dizendo cancelado; quem decide é a reconfirmação.
        body: JSON.stringify({ type: "order", data: { id: MP_ORDER_ID, status: "canceled" } }),
      }
    );
    assert.equal((await send(`ts=${ts},v1=${"0".repeat(64)}`)).status, 401);
    const ok = await send(`ts=${ts},v1=${v1}`);
    assert.equal(ok.status, 200);
    const stored = await options.mercadopagoPixStore.getByOrderId(MP_ORDER_ID);
    assert.equal(stored.status, "PAID"); // reconfirmado processed/accredited
    // Reentrega idempotente.
    assert.equal((await send(`ts=${ts},v1=${v1}`)).status, 200);
  });
});

test("Mercado Pago: reconciliação varre WAITING e confirma PAID", async () => {
  const options = mpServerOptions();
  let followUps = 0;
  options.paidFollowUpFn = async () => { followUps += 1; };
  const { createAppServer: createServer90 } = require("./index");
  const server = createServer90({
    auth: makeAuthMock(), nowFn: () => FIXED_NOW, ...options,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    await postMpOrder(`http://127.0.0.1:${port}`);
    const counts = await server.reconcilePendingPayments();
    assert.equal(counts.mercadoPagoPix.checked, 1);
    assert.equal(counts.mercadoPagoPix.paid, 1);
    assert.equal(followUps, 1);
    const stored = await options.mercadopagoPixStore.getByOrderId(MP_ORDER_ID);
    assert.equal(stored.status, "PAID");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Mercado Pago: paymentIntent mercadopago_pix_advance reserva e profissional vê pendente/aguardando", async () => {
  const validated = validateAndResolveBooking(
    validBookingPayload({ paymentIntent: "mercadopago_pix_advance" }), FIXED_NOW);
  assert.equal(validated.ok, true);
  assert.equal(validated.booking.paymentIntent, "mercadopago_pix_advance");

  const envKeys = ["META_ACCESS_TOKEN", "META_PHONE_NUMBER_ID", "META_PROFESSIONAL_RECIPIENTS"];
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    META_ACCESS_TOKEN: "token-meta-teste",
    META_PHONE_NUMBER_ID: "1534197203101565",
    META_PROFESSIONAL_RECIPIENTS: "5521974527006",
  });
  let eventDescription = "";
  const whatsappNotes = [];
  const fetchMock = async (url, options) => {
    const target = String(url);
    if (target.includes("/freeBusy")) return freeBusyResponse();
    if (target.includes("/events")) {
      eventDescription = JSON.parse(options.body).description;
      return { ok: true, status: 200,
        async json() { return { id: "evt-mp-90", htmlLink: "https://example.com/event" }; } };
    }
    if (target.includes("graph.facebook.com")) {
      const body = JSON.parse(options.body);
      whatsappNotes.push(body.template.components[0].parameters[5].text);
      return { ok: true, status: 200, async json() { return {}; } };
    }
    throw new Error(`URL inesperada: ${url}`);
  };
  try {
    await withServer({ fetchImpl: fetchMock }, async (baseUrl) => {
      const res = await postBooking(
        baseUrl, validBookingPayload({ paymentIntent: "mercadopago_pix_advance" }));
      const body = await res.json();
      assert.equal(res.status, 201);
      assert.equal(body.paymentIntent, "mercadopago_pix_advance");
      assert.equal(body.paymentState, "awaiting_payment");
    });
  } finally {
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
  }
  assert.match(eventDescription, /pagamento antecipado no Pix pendente\/aguardando confirmação/);
  assert.match(eventDescription, /sem cancelamento automático/);
  assert.doesNotMatch(eventDescription, /NÃO PAGO|não informado/);
  assert.match(whatsappNotes[0], /pagamento antecipado no Pix pendente\/aguardando confirmação/);
});

test("Mercado Pago: janela de 30 minutos expirada retorna 410 sem criar cobrança", async () => {
  let calls = 0;
  const options = mpServerOptions({
    pixBookingVerifyFn: async () => ({
      procId: "volume-brasileiro", createdAtMs: FIXED_NOW - 31 * 60_000,
    }),
    mercadopagoPixCreateFn: async () => { calls += 1; },
  });
  await withServer(options, async (baseUrl) => {
    const res = await postMpOrder(baseUrl);
    assert.equal(res.status, 410);
    assert.match(res.body.error, /janela de 30 minutos/);
    assert.equal(calls, 0);
  });
});

test("Mercado Pago: status PAID não regride por polling fora de ordem", async () => {
  const options = mpServerOptions();
  await withServer(options, async (baseUrl) => {
    await postMpOrder(baseUrl);
    const paid = await fetch(`${baseUrl}/mercadopago/pix/orders/${MP_ORDER_ID}`);
    assert.equal((await paid.json()).order.status, "PAID");
    // Polling atrasado dizendo WAITING não desfaz o PAID.
    options.mercadopagoPixGetFn = async () => mpRawOrder(
      mercadoPagoPixReferenceId(MP_PAYLOAD.bookingEventId)
    );
    const again = await fetch(`${baseUrl}/mercadopago/pix/orders/${MP_ORDER_ID}`);
    assert.equal((await again.json()).order.status, "PAID");
    const stored = await options.mercadopagoPixStore.getByOrderId(MP_ORDER_ID);
    assert.equal(stored.status, "PAID");
    assert.equal(stored.paymentState, "paid_discount");
  });
});

test("Mercado Pago: idempotency key é a própria referência, sem prefixo duplicado", async () => {
  let seenHeaders = null;
  let seenBody = null;
  const client = createMercadoPagoClient({
    env: {
      MERCADOPAGO_PIX_ENABLED: "true",
      MERCADOPAGO_ENVIRONMENT: "test",
      MERCADOPAGO_TEST_ACCESS_TOKEN: "token-teste-mp",
    },
    fetchImpl: async (url, options) => {
      seenHeaders = options.headers;
      seenBody = JSON.parse(options.body);
      return { ok: true, status: 201, async json() { return mpRawOrder("mp90-abc"); } };
    },
  });
  await client.createPixOrder({
    referenceId: "mp90-abc",
    customerEmail: "maria.teste@example.com",
    itemName: "Volume Brasileiro",
    amountCents: 12350,
    expiresAt: "2026-12-18T03:35:00.000Z",
  });
  assert.equal(seenHeaders["X-Idempotency-Key"], "mp90-abc");
  // A API de Orders não aceita date_of_expiration
  // (400 unsupported_properties): o campo não pode ir no corpo.
  assert.equal(
    "date_of_expiration" in seenBody.transactions.payments[0],
    false
  );
  assert.equal(
    seenBody.transactions.payments[0].expiration_time,
    "PT30M"
  );
});

// --- Cartão Mercado Pago (#100) ---------------------------------------------
const { mercadoPagoCardReferenceId: cardReferenceId } = require("./index");
const { sanitizeMercadoPagoCardOrder } = require("./mercadopago");
const { createConfiguredMercadoPagoCardStore } = require("./pix-store");

const CARD_ORDER_ID = "ORDTST99999999888847776666555555555555";
const CARD_PAYLOAD = {
  bookingEventId: "evento-calendario-100",
  procId: "volume-brasileiro",
  clientName: "Maria Silva",
  clientEmail: "maria.teste@example.com",
  clientTaxId: "529.982.247-25",
  cardToken: "token-cartao-teste-123",
  paymentMethodId: "visa",
  paymentType: "credit_card",
  amountCents: 1, // ignorado: valor vem do servidor
};

function cardRawOrder(referenceId, status = "PAID", orderId = CARD_ORDER_ID) {
  const mapped = {
    PAID: ["processed", "accredited"],
    DECLINED: ["failed", "rejected_by_issuer"],
    IN_ANALYSIS: ["processing", "pending_review_manual"],
    WAITING: ["created", "created"],
    EXPIRED: ["canceled", "expired"],
  }[status] || ["processed", "accredited"];
  return {
    id: orderId,
    type: "online",
    status: mapped[0],
    status_detail: mapped[1],
    total_amount: "123.50",
    external_reference: referenceId,
    payer: { email: "maria.teste@example.com", identification: { type: "CPF", number: "52998224725" } },
    transactions: {
      payments: [{
        id: "PAYTST99999999888847776666555555555555",
        status: mapped[0],
        status_detail: mapped[1],
        amount: "123.50",
        payment_method: {
          id: "visa", type: "credit_card",
          token: "token-ecoado-nunca-expor", installments: 1,
        },
      }],
    },
  };
}

function cardServerOptions(overrides = {}) {
  const cardStore = overrides.mercadopagoCardStore || createMemoryPixStore();
  const pixStore = overrides.mercadopagoPixStore || createMemoryPixStore();
  return {
    mercadopagoEnv: {
      MERCADOPAGO_PIX_ENABLED: "true",
      MERCADOPAGO_CARD_ENABLED: "true",
      MERCADOPAGO_ENVIRONMENT: "test",
      MERCADOPAGO_TEST_ACCESS_TOKEN: "token-de-teste",
    },
    paidFollowUpFn: async () => {},
    pixBookingVerifyFn: async () => ({ procId: "volume-brasileiro", createdAtMs: FIXED_NOW }),
    mercadopagoPixCreateFn: async (payload) => pixRawOrder(payload.referenceId),
    mercadopagoPixGetFn: async () => pixRawOrder(pixReferenceId(CARD_PAYLOAD.bookingEventId), "PAID"),
    mercadopagoCardCreateFn: async (payload) => cardRawOrder(payload.referenceId),
    mercadopagoCardGetFn: async () => cardRawOrder(cardReferenceId(CARD_PAYLOAD.bookingEventId, 1), "PAID"),
    ...overrides,
    mercadopagoCardStore: cardStore,
    mercadopagoPixStore: pixStore,
  };
}

async function postCardOrder(baseUrl, payload = CARD_PAYLOAD) {
  const res = await fetch(`${baseUrl}/mercadopago/card/orders`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: await res.json() };
}

test("Cartão MP #148: rejeita débito no backend sem chamar Mercado Pago", async () => {
  let calls = 0;
  const options = cardServerOptions({
    mercadopagoCardCreateFn: async () => { calls += 1; },
  });
  await withServer(options, async (baseUrl) => {
    const { status, body } = await postCardOrder(baseUrl, {
      ...CARD_PAYLOAD,
      paymentType: "debit_card",
    });
    assert.equal(status, 400);
    assert.equal(body.ok, false);
    assert.equal(calls, 0);
  });
});

test("Cartão MP: flag desligada responde 403 e não cobra", async () => {
  let calls = 0;
  const options = cardServerOptions({
    mercadopagoCardCreateFn: async () => { calls += 1; },
  });
  options.mercadopagoEnv = { ...options.mercadopagoEnv, MERCADOPAGO_CARD_ENABLED: "false" };
  await withServer(options, async (baseUrl) => {
    const { status } = await postCardOrder(baseUrl);
    assert.equal(status, 403);
    assert.equal(calls, 0);
  });
});

test("Cartão MP: aprovação cobra preço cheio do servidor (5% só no Pix), sem token/CPF persistidos", async () => {
  let seen = null;
  const options = cardServerOptions({
    mercadopagoCardCreateFn: async (payload) => {
      seen = payload;
      return cardRawOrder(payload.referenceId, "PAID");
    },
  });
  await withServer(options, async (baseUrl) => {
    const { status, body } = await postCardOrder(baseUrl);
    assert.equal(status, 201);
    assert.equal(body.order.status, "PAID");
    assert.equal(body.order.amountCents, 13000);
    assert.equal(body.order.discountPercent, 0);
    assert.equal(body.order.paymentState, "paid");
    assert.equal(body.order.brand, "visa");
    assert.equal(JSON.stringify(body).includes("token"), false);
    assert.equal(seen.amountCents, 13000);
    assert.equal(seen.referenceId, cardReferenceId(CARD_PAYLOAD.bookingEventId, 1));
    const stored = await options.mercadopagoCardStore.getByReference(seen.referenceId);
    assert.equal(stored.status, "PAID");
    assert.equal(stored.discountPercent, 0);
    assert.equal(stored.paymentState, "paid");
    assert.equal(JSON.stringify(stored).includes("52998224725"), false);
    assert.equal(JSON.stringify(stored).includes("token-cartao"), false);
    assert.equal(JSON.stringify(stored).includes("maria.teste"), false);
  });
});

test("Cartão MP: recusa permite nova tentativa com referência nova, até o teto", async () => {
  const refs = [];
  const options = cardServerOptions({
    mercadopagoCardCreateFn: async (payload) => {
      refs.push(payload.referenceId);
      return cardRawOrder(payload.referenceId, "DECLINED",
        `ORDTST${String(refs.length).padStart(28, "0")}`);
    },
  });
  await withServer(options, async (baseUrl) => {
    for (let i = 1; i <= 5; i += 1) {
      const { status, body } = await postCardOrder(baseUrl);
      assert.equal(status, 200); // recusa registrada responde 200 (#143)
      assert.equal(body.order.status, "DECLINED");
      assert.equal(body.order.attempt, i);
    }
    const sixth = await postCardOrder(baseUrl);
    assert.equal(sixth.status, 409);
    assert.equal(new Set(refs).size, 5);
  });
});

test("Cartão MP: em análise não vira PAID e polling confirma depois", async () => {
  const options = cardServerOptions({
    mercadopagoCardCreateFn: async (payload) => cardRawOrder(payload.referenceId, "IN_ANALYSIS"),
    mercadopagoCardGetFn: async () => cardRawOrder(cardReferenceId(CARD_PAYLOAD.bookingEventId, 1), "PAID"),
  });
  await withServer(options, async (baseUrl) => {
    const created = await postCardOrder(baseUrl);
    assert.equal(created.body.order.status, "IN_ANALYSIS");
    const res = await fetch(`${baseUrl}/mercadopago/card/orders/${CARD_ORDER_ID}`);
    const body = await res.json();
    assert.equal(body.order.status, "PAID");
  });
});

test("Cartão MP: anti-dupla-cobrança com Pix pago e vice-versa", async () => {
  const options = cardServerOptions();
  await options.mercadopagoPixStore.create({
    referenceId: pixReferenceId(CARD_PAYLOAD.bookingEventId),
    bookingEventId: CARD_PAYLOAD.bookingEventId,
    orderId: PIX_ORDER_ID, status: "PAID", amountCents: 12350,
    createdAt: new Date(FIXED_NOW).toISOString(),
  });
  await withServer(options, async (baseUrl) => {
    const { status } = await postCardOrder(baseUrl);
    assert.equal(status, 409);
  });

  const options2 = cardServerOptions();
  await options2.mercadopagoCardStore.create({
    referenceId: cardReferenceId(PIX_PAYLOAD.bookingEventId, 1),
    bookingEventId: PIX_PAYLOAD.bookingEventId,
    orderId: CARD_ORDER_ID, status: "PAID", amountCents: 12350,
    createdAt: new Date(FIXED_NOW).toISOString(),
  });
  await withServer(options2, async (baseUrl) => {
    const { status } = await postPixOrder(baseUrl);
    assert.equal(status, 409);
  });
});

test("Cartão MP: janela expirada responde 410 sem cobrar", async () => {
  let calls = 0;
  const options = cardServerOptions({
    pixBookingVerifyFn: async () => ({
      procId: "volume-brasileiro", createdAtMs: FIXED_NOW - 31 * 60_000,
    }),
    mercadopagoCardCreateFn: async () => { calls += 1; },
  });
  await withServer(options, async (baseUrl) => {
    const { status } = await postCardOrder(baseUrl);
    assert.equal(status, 410);
    assert.equal(calls, 0);
  });
});

test("Cartão MP: webhook reconfirma na API e duplicado não repete follow-up", async () => {
  let followUps = 0;
  const options = cardServerOptions({
    paidFollowUpFn: async () => { followUps += 1; },
    mercadopagoCardCreateFn: async (payload) => cardRawOrder(payload.referenceId, "IN_ANALYSIS"),
    mercadopagoCardGetFn: async () => cardRawOrder(cardReferenceId(CARD_PAYLOAD.bookingEventId, 1), "PAID"),
  });
  await withServer(options, async (baseUrl) => {
    await postCardOrder(baseUrl);
    for (let i = 0; i < 2; i += 1) {
      const res = await fetch(`${baseUrl}/mercadopago/webhook?data.id=${CARD_ORDER_ID}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "order", action: "order.processed", data: { id: CARD_ORDER_ID } }),
      });
      assert.equal(res.status, 200);
    }
    const stored = await options.mercadopagoCardStore.getByOrderId(CARD_ORDER_ID);
    assert.equal(stored.status, "PAID");
    assert.equal(followUps, 1);
  });
});

test("Cartão MP: reconciliação confirma IN_ANALYSIS pendente", async () => {
  const options = cardServerOptions({
    mercadopagoCardCreateFn: async (payload) => cardRawOrder(payload.referenceId, "IN_ANALYSIS"),
    mercadopagoCardGetFn: async () => cardRawOrder(cardReferenceId(CARD_PAYLOAD.bookingEventId, 1), "PAID"),
  });
  const server = createAppServer({ auth: makeAuthMock(), nowFn: () => FIXED_NOW, ...options });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    await postCardOrder(`http://127.0.0.1:${port}`);
    const counts = await server.reconcilePendingPayments();
    assert.equal(counts.mercadoPagoCard.paid, 1);
    const stored = await options.mercadopagoCardStore.getByOrderId(CARD_ORDER_ID);
    assert.equal(stored.status, "PAID");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Cartão MP: cliente monta payload Orders 1x com idempotency da tentativa", async () => {
  let seenHeaders = null;
  let seenBody = null;
  const client = createMercadoPagoClient({
    env: {
      MERCADOPAGO_CARD_ENABLED: "true",
      MERCADOPAGO_ENVIRONMENT: "test",
      MERCADOPAGO_TEST_ACCESS_TOKEN: "token-de-teste",
    },
    flagEnvName: "MERCADOPAGO_CARD_ENABLED",
    fetchImpl: async (url, options) => {
      seenHeaders = options.headers;
      seenBody = JSON.parse(options.body);
      return { ok: true, status: 201, async json() { return cardRawOrder("mp100-abc-1"); } };
    },
  });
  await client.createCardOrder({
    referenceId: "mp100-abc-1",
    customerName: "Maria Clara Silva",
    customerEmail: "maria.teste@example.com",
    customerTaxId: "529.982.247-25",
    itemName: "Volume Brasileiro",
    amountCents: 12350,
    cardToken: "token-cartao-teste-123",
    paymentMethodId: "visa",
    paymentType: "credit_card",
    deviceId: "device-session-teste_123",
  });
  assert.equal(seenHeaders["X-Idempotency-Key"], "mp100-abc-1");
  // Enriquecimento #143: device ID vai no header recomendado.
  assert.equal(seenHeaders["X-meli-session-id"], "device-session-teste_123");
  assert.equal(seenBody.total_amount, "123.50");
  assert.equal(seenBody.capture_mode, "automatic_async");
  assert.deepEqual(seenBody.items, [{
    title: "Volume Brasileiro", unit_price: "123.50", quantity: 1,
  }]);
  assert.deepEqual(seenBody.payer, {
    entity_type: "individual",
    email: "maria.teste@example.com",
    first_name: "Maria",
    last_name: "Clara Silva",
    identification: { type: "CPF", number: "52998224725" },
  });
  assert.deepEqual(seenBody.transactions.payments[0].payment_method, {
    id: "visa", type: "credit_card", token: "token-cartao-teste-123", installments: 1,
  });
  assert.equal(mapMercadoPagoStatus("processing", "pending_review_manual"), "IN_ANALYSIS");
  assert.equal(mapMercadoPagoStatus("in_review", "pending_review_manual"), "IN_ANALYSIS");
  assert.equal(mapMercadoPagoStatus("in_review", "in_review"), "IN_ANALYSIS");
  assert.equal(mapMercadoPagoStatus("desconhecido", "novo"), "WAITING");
  const sanitized = sanitizeMercadoPagoCardOrder(cardRawOrder("mp100-abc-1"));
  assert.equal(JSON.stringify(sanitized).includes("token"), false);
  assert.equal(createConfiguredMercadoPagoCardStore({ MERCADOPAGO_CARD_PAYMENT_STORE: "memory" }), null);
  assert.equal(
    createConfiguredMercadoPagoCardStore({
      MERCADOPAGO_CARD_PAYMENT_STORE: "firestore",
      FIRESTORE_PROJECT_ID: "beauty-amanda-souza",
      MERCADOPAGO_ENVIRONMENT: "production",
    }).collection,
    "mercadopago_card_orders_production"
  );
});

test("Cartão MP #143: nome único sem sobrenome inventado e device inválido/ausente sem header", async () => {
  const seen = [];
  const client = createMercadoPagoClient({
    env: {
      MERCADOPAGO_CARD_ENABLED: "true",
      MERCADOPAGO_ENVIRONMENT: "test",
      MERCADOPAGO_TEST_ACCESS_TOKEN: "TEST-token-cartao",
    },
    flagEnvName: "MERCADOPAGO_CARD_ENABLED",
    fetchImpl: async (url, options) => {
      seen.push({ headers: options.headers, body: JSON.parse(options.body) });
      return { ok: true, status: 201, async json() { return cardRawOrder("mp100-abc-1"); } };
    },
  });
  const base = {
    referenceId: "mp100-abc-1",
    customerEmail: "maria.teste@example.com",
    itemName: "Volume Brasileiro",
    amountCents: 13000,
    cardToken: "token-cartao-teste-123",
    paymentMethodId: "visa",
    paymentType: "credit_card",
  };
  // Nome único + device inválido: sem last_name, sem header.
  await client.createCardOrder({ ...base, customerName: "Maria", deviceId: "inválido com espaços!" });
  assert.equal(seen[0].body.payer.first_name, "Maria");
  assert.equal("last_name" in seen[0].body.payer, false);
  assert.equal("identification" in seen[0].body.payer, false);
  assert.equal("X-meli-session-id" in seen[0].headers, false);
  // Sem nome e sem device: payer mínimo, sem header, sem falhar.
  await client.createCardOrder({ ...base });
  assert.equal("first_name" in seen[1].body.payer, false);
  assert.equal("X-meli-session-id" in seen[1].headers, false);
  assert.equal(seen[1].body.capture_mode, "automatic_async");
  assert.deepEqual(seen[1].body.items, [{
    title: "Volume Brasileiro", unit_price: "130.00", quantity: 1,
  }]);
});

test("Cartão MP #143: header extra não sobrescreve reservado com outra caixa", () => {
  // Revisão Gemini do PR #144: nomes de header são case-insensitive,
  // então "authorization"/"content-type" em minúsculas também são
  // barrados; X-meli-session-id segue passando.
  const headers = {
    Authorization: "Bearer token-interno",
    "Content-Type": "application/json",
    "X-Idempotency-Key": "mp100-abc-1",
  };
  applyMercadoPagoExtraHeaders(headers, {
    authorization: "Bearer token-injetado",
    "content-type": "text/plain",
    "x-idempotency-key": "outra-chave",
    "X-meli-session-id": "device-session-teste_123",
    "x-meli-session-id": "device-duplicado",
  });
  assert.equal(headers.Authorization, "Bearer token-interno");
  assert.equal(headers["Content-Type"], "application/json");
  assert.equal(headers["X-Idempotency-Key"], "mp100-abc-1");
  assert.equal("authorization" in headers, false);
  assert.equal("content-type" in headers, false);
  assert.equal(headers["X-meli-session-id"], "device-session-teste_123");
  assert.equal("x-meli-session-id" in headers, false);
});

test("Cartão MP #143: HTTP 402 com order failed vira recusa; sem order mantém erro", async () => {
  // Homologação 2026-12-19: APRO voltou 402 com order
  // failed/high_risk e o client descartava a order, então a
  // recusa não era registrada. 402 = order criada, transação
  // falhou (detalhe em errors).
  const failedOrder = {
    ...cardRawOrder("mp100-abc-1", "DECLINED"),
    status_detail: "failed",
    errors: [{ code: "failed", message: "high_risk" }],
  };
  failedOrder.transactions.payments[0].status_detail = "high_risk";
  const makeClient = (fetchImpl) => createMercadoPagoClient({
    env: {
      MERCADOPAGO_CARD_ENABLED: "true",
      MERCADOPAGO_ENVIRONMENT: "test",
      MERCADOPAGO_TEST_ACCESS_TOKEN: "TEST-token-cartao",
    },
    flagEnvName: "MERCADOPAGO_CARD_ENABLED",
    fetchImpl,
  });
  const base = {
    referenceId: "mp100-abc-1",
    customerName: "Maria Silva",
    customerEmail: "maria.teste@example.com",
    itemName: "Volume Brasileiro",
    amountCents: 13000,
    cardToken: "token-cartao-teste-123",
    paymentMethodId: "master",
    paymentType: "credit_card",
  };
  // 402 com order no topo: devolve a order, sanitiza DECLINED.
  const client402 = makeClient(async () => ({
    ok: false, status: 402, async json() { return failedOrder; },
  }));
  const created = await client402.createCardOrder(base);
  assert.equal(created.id, CARD_ORDER_ID);
  assert.equal(sanitizeMercadoPagoCardOrder(created).status, "DECLINED");
  // 402 sem order identificável: mantém exceção (erro genérico).
  const client402SemOrder = makeClient(async () => ({
    ok: false,
    status: 402,
    async json() { return { errors: [{ code: "failed", message: "sem order" }] }; },
  }));
  await assert.rejects(
    () => client402SemOrder.createCardOrder(base),
    (err) => err.status === 402
  );
  // Order aninhada em payload.order / payload.data também recupera,
  // e status de falha com espaços é aceito após trim.
  const cloneOrder = (status, statusDetail) => {
    const order = JSON.parse(JSON.stringify(failedOrder));
    order.status = status;
    order.status_detail = statusDetail;
    order.transactions.payments[0].status = status.trim().toLowerCase();
    order.transactions.payments[0].status_detail = statusDetail;
    return order;
  };
  const client402Aninhada = makeClient(async () => ({
    ok: false, status: 402,
    async json() { return { order: cloneOrder(" failed ", "failed") }; },
  }));
  const aninhada = await client402Aninhada.createCardOrder(base);
  assert.equal(aninhada.id, CARD_ORDER_ID);
  assert.equal(sanitizeMercadoPagoCardOrder(aninhada).status, "DECLINED");
  const client402Data = makeClient(async () => ({
    ok: false, status: 402,
    async json() { return { data: cloneOrder("canceled", "expired") }; },
  }));
  const viaData = await client402Data.createCardOrder(base);
  assert.equal(sanitizeMercadoPagoCardOrder(viaData).status, "EXPIRED");
  const client402Expirada = makeClient(async () => ({
    ok: false, status: 402,
    async json() { return cloneOrder("expired", "expired"); },
  }));
  const expirada = await client402Expirada.createCardOrder(base);
  assert.equal(sanitizeMercadoPagoCardOrder(expirada).status, "EXPIRED");
  // Endurecimento: 402 com status que não é falha (processed,
  // desconhecido, em análise ou só espaços) NÃO vira order
  // recuperável — mantém a exceção 402 e nada é registrado.
  for (const [status, detail] of [
    ["processed", "accredited"],
    ["created", "created"],
    ["in_review", "pending_review_manual"],
    ["   ", "failed"],
    ["desconhecido", "failed"],
  ]) {
    const client = makeClient(async () => ({
      ok: false, status: 402,
      async json() { return cloneOrder(status, detail); },
    }));
    await assert.rejects(
      () => client.createCardOrder(base),
      (err) => err.status === 402,
      `402 com status ${JSON.stringify(status)} deveria manter exceção`
    );
  }
  // Order failed mas pagamento accredited também não recupera:
  // 402 nunca pode ser convertido em PAID.
  const divergente = cloneOrder("failed", "failed");
  divergente.transactions.payments[0].status = "processed";
  divergente.transactions.payments[0].status_detail = "accredited";
  const client402Divergente = makeClient(async () => ({
    ok: false, status: 402, async json() { return divergente; },
  }));
  await assert.rejects(
    () => client402Divergente.createCardOrder(base),
    (err) => err.status === 402
  );
  // Escopo: Pix não pede returnOrderOn402 e segue lançando no 402.
  const pixClient = createMercadoPagoClient({
    env: {
      MERCADOPAGO_PIX_ENABLED: "true",
      MERCADOPAGO_ENVIRONMENT: "test",
      MERCADOPAGO_TEST_ACCESS_TOKEN: "TEST-token-pix",
    },
    flagEnvName: "MERCADOPAGO_PIX_ENABLED",
    fetchImpl: async () => ({
      ok: false, status: 402, async json() { return failedOrder; },
    }),
  });
  await assert.rejects(
    () => pixClient.createPixOrder({
      referenceId: "mp90-abc-1",
      customerEmail: "maria.teste@example.com",
      itemName: "Volume Brasileiro",
      amountCents: 12350,
    }),
    (err) => err.status === 402
  );
});

test("Cartão MP #143: rota registra recusa DECLINED e responde 200", async () => {
  const options = cardServerOptions({
    mercadopagoCardCreateFn: async (payload) => {
      const order = cardRawOrder(payload.referenceId, "DECLINED");
      order.transactions.payments[0].status_detail = "high_risk";
      return order;
    },
  });
  await withServer(options, async (baseUrl) => {
    const created = await postCardOrder(baseUrl);
    assert.equal(created.status, 200);
    assert.equal(created.body.ok, true);
    assert.equal(created.body.order.status, "DECLINED");
    const stored = await options.mercadopagoCardStore.getByReference(
      cardReferenceId(CARD_PAYLOAD.bookingEventId, 1)
    );
    assert.equal(stored.status, "DECLINED");
    assert.equal(stored.orderId, CARD_ORDER_ID);
  });
});

test("Cartão MP #143: rota repassa nome e device válido, ignora inválido sem persistir", async () => {
  const seenPayloads = [];
  const options = cardServerOptions({
    mercadopagoCardCreateFn: async (payload) => {
      seenPayloads.push(payload);
      return cardRawOrder(payload.referenceId, "IN_ANALYSIS");
    },
  });
  await withServer(options, async (baseUrl) => {
    const created = await postCardOrder(baseUrl, {
      ...CARD_PAYLOAD, deviceId: "device-session-teste_123",
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.order.status, "IN_ANALYSIS");
    assert.equal(seenPayloads[0].customerName, "Maria Silva");
    assert.equal(seenPayloads[0].deviceId, "device-session-teste_123");
    const stored = await options.mercadopagoCardStore.getByReference(seenPayloads[0].referenceId);
    assert.equal(JSON.stringify(stored).includes("device-session"), false);
    assert.equal(JSON.stringify(created.body).includes("device-session"), false);
  });
  // Device inválido não falha o pagamento: chega vazio ao cliente MP.
  const options2 = cardServerOptions({
    mercadopagoCardCreateFn: async (payload) => {
      seenPayloads.push(payload);
      return cardRawOrder(payload.referenceId, "PAID");
    },
  });
  await withServer(options2, async (baseUrl) => {
    const created = await postCardOrder(baseUrl, {
      ...CARD_PAYLOAD, deviceId: "inválido com espaços!",
    });
    assert.equal(created.status, 201);
    assert.equal(seenPayloads[1].deviceId, "");
  });
});

test("Pix MP: store configurada por env inicializa sem injeção (regressão import)", async () => {
  // Sem mercadopagoPixStore injetada: a store Firestore configurada
  // por env precisa ser criada pelo servidor (fetch mockado).
  const firestoreCalls = [];
  const options = pixServerOptions({
    fetchImpl: async (url, opts = {}) => {
      firestoreCalls.push({ url, method: opts.method || "GET" });
      if ((opts.method || "GET") === "GET") {
        return { ok: false, status: 404, async json() { return {}; } };
      }
      return { ok: true, status: 200, async json() { return {}; } };
    },
  });
  delete options.mercadopagoPixStore;
  delete options.pixStore;
  options.mercadopagoEnv = {
    ...options.mercadopagoEnv,
    MERCADOPAGO_PIX_PAYMENT_STORE: "firestore",
    FIRESTORE_PROJECT_ID: "beauty-amanda-souza",
  };
  // tokenFn via fetch mock não cobre google-auth; a store usa
  // GoogleAuth real sem credencial neste ambiente, então o endpoint
  // pode falhar na chamada Firestore — o que importa é NÃO ser o
  // 503 de store ausente/mal configurada por import faltando.
  await withServer(options, async (baseUrl) => {
    const { status, body } = await postPixOrder(baseUrl);
    assert.notEqual(body.error, "Pagamento Pix indisponível no momento. Sua reserva segue válida para pagamento no salão.");
    assert.ok([201, 502].includes(status));
  });
});

// --- Google Pay via Mercado Pago (#101) -------------------------------------
const { mercadoPagoGooglePayReferenceId: googlePayReferenceId } = require("./index");
const { sanitizeMercadoPagoGooglePayOrder } = require("./mercadopago");
const { createConfiguredMercadoPagoGooglePayStore } = require("./pix-store");

const GOOGLE_PAY_ORDER_ID = "ORDTST11111111222243334444555555555555";
const GOOGLE_PAY_PAYLOAD = {
  bookingEventId: "evento-calendario-101",
  procId: "volume-brasileiro",
  clientName: "Maria Silva",
  clientEmail: "maria.teste@example.com",
  clientTaxId: "529.982.247-25",
  googlePayToken: "token-google-pay-teste-123",
  paymentMethodId: "visa",
  amountCents: 1, // ignorado: valor vem do servidor
};

function googlePayRawOrder(referenceId, status = "PAID", orderId = GOOGLE_PAY_ORDER_ID) {
  const raw = cardRawOrder(referenceId, status, orderId);
  raw.total_amount = "130.00";
  raw.transactions.payments[0].amount = "130.00";
  return raw;
}

function googlePayServerOptions(overrides = {}) {
  const googlePayStore = overrides.mercadopagoGooglePayStore || createMemoryPixStore();
  const options = cardServerOptions(overrides);
  options.mercadopagoEnv = {
    ...options.mercadopagoEnv,
    MERCADOPAGO_GOOGLE_PAY_ENABLED: "true",
  };
  options.mercadopagoGooglePayCreateFn = overrides.mercadopagoGooglePayCreateFn
    || (async (payload) => googlePayRawOrder(payload.referenceId));
  options.mercadopagoGooglePayGetFn = overrides.mercadopagoGooglePayGetFn
    || (async () => googlePayRawOrder(
      googlePayReferenceId(GOOGLE_PAY_PAYLOAD.bookingEventId, 1), "PAID"
    ));
  options.mercadopagoGooglePayStore = googlePayStore;
  return options;
}

async function postGooglePayOrder(baseUrl, payload = GOOGLE_PAY_PAYLOAD) {
  const res = await fetch(`${baseUrl}/mercadopago/google-pay/orders`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: await res.json() };
}

test("Google Pay MP: flag desligada responde 403 e não cobra", async () => {
  let calls = 0;
  const options = googlePayServerOptions({
    mercadopagoGooglePayCreateFn: async () => { calls += 1; },
  });
  options.mercadopagoEnv = {
    ...options.mercadopagoEnv, MERCADOPAGO_GOOGLE_PAY_ENABLED: "false",
  };
  await withServer(options, async (baseUrl) => {
    const { status } = await postGooglePayOrder(baseUrl);
    assert.equal(status, 403);
    assert.equal(calls, 0);
  });
});

test("Google Pay MP: aprovação cobra preço cheio, sem token/CPF persistidos", async () => {
  let seen = null;
  const options = googlePayServerOptions({
    mercadopagoGooglePayCreateFn: async (payload) => {
      seen = payload;
      return googlePayRawOrder(payload.referenceId, "PAID");
    },
  });
  await withServer(options, async (baseUrl) => {
    const { status, body } = await postGooglePayOrder(baseUrl);
    assert.equal(status, 201);
    assert.equal(body.order.status, "PAID");
    assert.equal(body.order.amountCents, 13000);
    assert.equal(body.order.discountPercent, 0);
    assert.equal(body.order.paymentState, "paid");
    assert.equal(JSON.stringify(body).includes("token-google"), false);
    assert.equal(seen.amountCents, 13000);
    assert.equal(seen.referenceId, googlePayReferenceId(GOOGLE_PAY_PAYLOAD.bookingEventId, 1));
    const stored = await options.mercadopagoGooglePayStore.getByReference(seen.referenceId);
    assert.equal(stored.status, "PAID");
    assert.equal(stored.discountPercent, 0);
    assert.equal(stored.paymentState, "paid");
    assert.equal(JSON.stringify(stored).includes("52998224725"), false);
    assert.equal(JSON.stringify(stored).includes("token-google"), false);
    assert.equal(JSON.stringify(stored).includes("maria.teste"), false);
  });
});

test("Google Pay MP: recusa permite nova tentativa até o teto; bandeira inválida 400", async () => {
  const refs = [];
  const options = googlePayServerOptions({
    mercadopagoGooglePayCreateFn: async (payload) => {
      refs.push(payload.referenceId);
      return googlePayRawOrder(payload.referenceId, "DECLINED",
        `ORDTST${String(refs.length).padStart(28, "0")}`);
    },
  });
  await withServer(options, async (baseUrl) => {
    const invalid = await postGooglePayOrder(baseUrl, {
      ...GOOGLE_PAY_PAYLOAD, paymentMethodId: "amex",
    });
    assert.equal(invalid.status, 400);
    for (let i = 1; i <= 5; i += 1) {
      const { status, body } = await postGooglePayOrder(baseUrl);
      assert.equal(status, 201);
      assert.equal(body.order.status, "DECLINED");
      assert.equal(body.order.attempt, i);
    }
    const sixth = await postGooglePayOrder(baseUrl);
    assert.equal(sixth.status, 409);
    assert.equal(new Set(refs).size, 5);
  });
});

test("Google Pay MP: em análise não vira PAID e polling confirma depois", async () => {
  const options = googlePayServerOptions({
    mercadopagoGooglePayCreateFn: async (payload) => googlePayRawOrder(payload.referenceId, "IN_ANALYSIS"),
  });
  await withServer(options, async (baseUrl) => {
    const created = await postGooglePayOrder(baseUrl);
    assert.equal(created.body.order.status, "IN_ANALYSIS");
    const res = await fetch(`${baseUrl}/mercadopago/google-pay/orders/${GOOGLE_PAY_ORDER_ID}`);
    const body = await res.json();
    assert.equal(body.order.status, "PAID");
  });
});

test("Google Pay MP: anti-dupla-cobrança com Pix e cartão pagos", async () => {
  const options = googlePayServerOptions();
  await options.mercadopagoPixStore.create({
    referenceId: pixReferenceId(GOOGLE_PAY_PAYLOAD.bookingEventId),
    bookingEventId: GOOGLE_PAY_PAYLOAD.bookingEventId,
    orderId: PIX_ORDER_ID, status: "PAID", amountCents: 12350,
    createdAt: new Date(FIXED_NOW).toISOString(),
  });
  await withServer(options, async (baseUrl) => {
    assert.equal((await postGooglePayOrder(baseUrl)).status, 409);
  });

  const options2 = googlePayServerOptions();
  await options2.mercadopagoCardStore.create({
    referenceId: cardReferenceId(GOOGLE_PAY_PAYLOAD.bookingEventId, 1),
    bookingEventId: GOOGLE_PAY_PAYLOAD.bookingEventId,
    orderId: CARD_ORDER_ID, status: "PAID", amountCents: 12350,
    createdAt: new Date(FIXED_NOW).toISOString(),
  });
  await withServer(options2, async (baseUrl) => {
    assert.equal((await postGooglePayOrder(baseUrl)).status, 409);
  });

  const options3 = googlePayServerOptions();
  await options3.mercadopagoGooglePayStore.create({
    referenceId: googlePayReferenceId(PIX_PAYLOAD.bookingEventId, 1),
    bookingEventId: PIX_PAYLOAD.bookingEventId,
    orderId: GOOGLE_PAY_ORDER_ID, status: "PAID", amountCents: 13000,
    createdAt: new Date(FIXED_NOW).toISOString(),
  });
  await withServer(options3, async (baseUrl) => {
    assert.equal((await postPixOrder(baseUrl)).status, 409);
    assert.equal((await postCardOrder(baseUrl, {
      ...CARD_PAYLOAD, bookingEventId: PIX_PAYLOAD.bookingEventId,
    })).status, 409);
  });
});

test("Google Pay MP: janela expirada responde 410 sem cobrar", async () => {
  let calls = 0;
  const options = googlePayServerOptions({
    pixBookingVerifyFn: async () => ({
      procId: "volume-brasileiro", createdAtMs: FIXED_NOW - 31 * 60_000,
    }),
    mercadopagoGooglePayCreateFn: async () => { calls += 1; },
  });
  await withServer(options, async (baseUrl) => {
    assert.equal((await postGooglePayOrder(baseUrl)).status, 410);
    assert.equal(calls, 0);
  });
});

test("Google Pay MP: webhook reconfirma na API e duplicado não repete follow-up", async () => {
  let followUps = 0;
  const options = googlePayServerOptions({
    paidFollowUpFn: async () => { followUps += 1; },
    mercadopagoGooglePayCreateFn: async (payload) => googlePayRawOrder(payload.referenceId, "IN_ANALYSIS"),
  });
  await withServer(options, async (baseUrl) => {
    await postGooglePayOrder(baseUrl);
    for (let i = 0; i < 2; i += 1) {
      const res = await fetch(`${baseUrl}/mercadopago/webhook?data.id=${GOOGLE_PAY_ORDER_ID}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "order", action: "order.processed", data: { id: GOOGLE_PAY_ORDER_ID } }),
      });
      assert.equal(res.status, 200);
    }
    const stored = await options.mercadopagoGooglePayStore.getByOrderId(GOOGLE_PAY_ORDER_ID);
    assert.equal(stored.status, "PAID");
    assert.equal(followUps, 1);
  });
});

test("Google Pay MP: reconciliação confirma IN_ANALYSIS pendente", async () => {
  const options = googlePayServerOptions({
    mercadopagoGooglePayCreateFn: async (payload) => googlePayRawOrder(payload.referenceId, "IN_ANALYSIS"),
  });
  const server = createAppServer({ auth: makeAuthMock(), nowFn: () => FIXED_NOW, ...options });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    await postGooglePayOrder(`http://127.0.0.1:${port}`);
    const counts = await server.reconcilePendingPayments();
    assert.equal(counts.mercadoPagoGooglePay.paid, 1);
    const stored = await options.mercadopagoGooglePayStore.getByOrderId(GOOGLE_PAY_ORDER_ID);
    assert.equal(stored.status, "PAID");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Google Pay MP: cliente monta payload Orders 1x com idempotency da tentativa", async () => {
  let seenHeaders = null;
  let seenBody = null;
  const client = createMercadoPagoClient({
    env: {
      MERCADOPAGO_GOOGLE_PAY_ENABLED: "true",
      MERCADOPAGO_ENVIRONMENT: "test",
      MERCADOPAGO_TEST_ACCESS_TOKEN: "TEST-token",
    },
    flagEnvName: "MERCADOPAGO_GOOGLE_PAY_ENABLED",
    fetchImpl: async (url, options) => {
      seenHeaders = options.headers;
      seenBody = JSON.parse(options.body);
      return { ok: true, status: 201, async json() { return googlePayRawOrder("mp101-abc-1"); } };
    },
  });
  await client.createGooglePayOrder({
    referenceId: "mp101-abc-1",
    customerEmail: "maria.teste@example.com",
    customerTaxId: "529.982.247-25",
    itemName: "Volume Brasileiro",
    amountCents: 13000,
    googlePayToken: "token-google-pay-teste-123",
    paymentMethodId: "visa",
  });
  assert.equal(seenHeaders["X-Idempotency-Key"], "mp101-abc-1");
  assert.equal(seenBody.total_amount, "130.00");
  assert.deepEqual(seenBody.transactions.payments[0].payment_method, {
    id: "visa", type: "credit_card",
    token: "token-google-pay-teste-123", installments: 1,
  });
  const sanitized = sanitizeMercadoPagoGooglePayOrder(googlePayRawOrder("mp101-abc-1"));
  assert.equal(JSON.stringify(sanitized).includes("token"), false);
  assert.equal(
    createConfiguredMercadoPagoGooglePayStore({ MERCADOPAGO_GOOGLE_PAY_PAYMENT_STORE: "memory" }),
    null
  );
  assert.equal(
    createConfiguredMercadoPagoGooglePayStore({
      MERCADOPAGO_GOOGLE_PAY_PAYMENT_STORE: "firestore",
      FIRESTORE_PROJECT_ID: "beauty-amanda-souza",
      MERCADOPAGO_ENVIRONMENT: "production",
    }).collection,
    "mercadopago_google_pay_orders_production"
  );
});

test("homologação (#98): booking bloqueado sem Calendar de teste", () => {
  const { homologationBookingBlocked } = require("./index");
  assert.equal(homologationBookingBlocked({}), false);
  assert.equal(homologationBookingBlocked({ APP_ENVIRONMENT: "homologacao" }), true);
  assert.equal(homologationBookingBlocked({
    APP_ENVIRONMENT: "homologacao",
    CALENDAR_ID: "5c8714c84c638cf37e3879178c4837c0d911431ff6ec11b02c9d59acad1b9a3d@group.calendar.google.com",
  }), true);
  assert.equal(homologationBookingBlocked({
    APP_ENVIRONMENT: "homologacao",
    CALENDAR_ID: "calendario-teste@group.calendar.google.com",
  }), false);
});

test("homologação (#98): Calendar sem fallback e MP production recusado", async () => {
  const {
    resolveCalendarId, homologationMercadoPagoBlocked,
    createCalendarScheduleBlocks,
  } = require("./index");
  const prod = "5c8714c84c638cf37e3879178c4837c0d911431ff6ec11b02c9d59acad1b9a3d@group.calendar.google.com";
  assert.equal(resolveCalendarId({}), prod);
  assert.equal(resolveCalendarId({ APP_ENVIRONMENT: "homologacao" }), "");
  assert.equal(resolveCalendarId({
    APP_ENVIRONMENT: "homologacao", CALENDAR_ID: prod,
  }), "");
  assert.equal(resolveCalendarId({
    APP_ENVIRONMENT: "homologacao", CALENDAR_ID: "teste@group.calendar.google.com",
  }), "teste@group.calendar.google.com");
  assert.equal(homologationMercadoPagoBlocked({
    APP_ENVIRONMENT: "homologacao", MERCADOPAGO_ENVIRONMENT: "production",
  }), true);
  assert.equal(homologationMercadoPagoBlocked({
    APP_ENVIRONMENT: "homologacao", MERCADOPAGO_PRODUCTION_ENABLED: "true",
  }), true);
  assert.equal(homologationMercadoPagoBlocked({
    APP_ENVIRONMENT: "homologacao", MERCADOPAGO_ENVIRONMENT: "test",
  }), false);
  assert.equal(homologationMercadoPagoBlocked({
    MERCADOPAGO_ENVIRONMENT: "production",
  }), false);
  const blocks = createCalendarScheduleBlocks({
    auth: { getClient: async () => { throw new Error("não deveria chamar"); } },
    calendarId: "",
  });
  await assert.rejects(() => blocks.listFuture(Date.now()), /Calendar de teste/);
  await assert.rejects(() => blocks.create({}), /Calendar de teste/);
});

test("homologação (#98): prefixo só em homologação, produção intacta", () => {
  const { homologationPrefix } = require("./index");
  assert.equal(homologationPrefix({}), "");
  assert.equal(homologationPrefix({ APP_ENVIRONMENT: "production" }), "");
  assert.equal(
    homologationPrefix({ APP_ENVIRONMENT: "homologacao" }),
    "[HOMOLOGAÇÃO] "
  );
  assert.equal(
    homologationPrefix({ APP_ENVIRONMENT: " Homologacao " }),
    "[HOMOLOGAÇÃO] "
  );
});

// --- Issue #146: novos templates WhatsApp UTILITY ---
test("issue #146 (a): flag off mantém template antigo na 1ª mensagem", async () => {
  const savedFlag = process.env.WHATSAPP_NEW_TEMPLATES_ENABLED;
  delete process.env.WHATSAPP_NEW_TEMPLATES_ENABLED;
  try {
    assert.equal(newWhatsAppTemplatesEnabled(), false);
    await withMetaEnv(async () => {
      const calls = [];
      const fetchMock = async (url, options) => {
        const target = String(url);
        if (target.includes("/freeBusy")) return freeBusyResponse();
        if (target.includes("/events")) {
          return { ok: true, status: 200, async json() { return { id: "evt-a", htmlLink: "https://www.google.com/calendar/event?eid=123" }; } };
        }
        if (target.includes("graph.facebook.com")) {
          calls.push(JSON.parse(options.body));
          return { ok: true, status: 200, async json() { return {}; } };
        }
        throw new Error(`URL inesperada: ${url}`);
      };
      await withServer({ fetchImpl: fetchMock }, async (baseUrl) => {
        const res = await postBooking(baseUrl, validBookingPayload());
        assert.equal(res.status, 201);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].template.name, "notificacao_profissional");
      });
    });
  } finally {
    if (savedFlag === undefined) delete process.env.WHATSAPP_NEW_TEMPLATES_ENABLED;
    else process.env.WHATSAPP_NEW_TEMPLATES_ENABLED = savedFlag;
  }
});

test("issue #146 (b): flag on 1ª mensagem usa novo_agendamento_atelier sem pagamento, com +Remoção e botão url suffix correto", async () => {
  const savedFlag = process.env.WHATSAPP_NEW_TEMPLATES_ENABLED;
  process.env.WHATSAPP_NEW_TEMPLATES_ENABLED = "true";
  try {
    assert.equal(newWhatsAppTemplatesEnabled(), true);
    await withMetaEnv(async () => {
      const whatsappCalls = [];
      let createdEvent = null;
      const fetchMock = async (url, options) => {
        const target = String(url);
        if (target.includes("/freeBusy")) return freeBusyResponse();
        if (target.includes("/events")) {
          createdEvent = JSON.parse(options.body);
          return {
            ok: true, status: 200,
            async json() {
              return {
                id: "evt-b",
                htmlLink: "https://www.google.com/calendar/event?eid=abc123xyz",
              };
            },
          };
        }
        if (target.includes("graph.facebook.com")) {
          whatsappCalls.push(JSON.parse(options.body));
          return { ok: true, status: 200, async json() { return {}; } };
        }
        throw new Error(`URL inesperada: ${url}`);
      };

      await withServer({ fetchImpl: fetchMock }, async (baseUrl) => {
        const res = await postBooking(baseUrl, validBookingPayload({
          procId: "volume-brasileiro",
          intakeRemoval: "yes",
          intakeNotes: "Apenas alinhamento",
          paymentIntent: "mercadopago_pix_advance",
        }));
        assert.equal(res.status, 201);
        assert.equal(whatsappCalls.length, 1);
        const call = whatsappCalls[0];
        assert.equal(call.template.name, "novo_agendamento_atelier");
        assert.equal(call.template.components.length, 2);
        const bodyParams = call.template.components[0].parameters.map((p) => p.text);
        assert.equal(bodyParams[0], "Maria Silva");
        assert.equal(bodyParams[1], "Volume Brasileiro + Remoção");
        assert.equal(bodyParams[2], "11/12/2026");
        assert.equal(bodyParams[3], "10:00");
        assert.equal(bodyParams[4], "Apenas alinhamento");
        assert.doesNotMatch(bodyParams[4], /pagamento|Pix|desconto|salão/i);
        assert.equal(bodyParams[5], "5521999998888");
        assert.equal(
          bodyParams[6],
          encodeURIComponent("Oi, Maria Silva! Aqui é a Amanda (Atelier Cílios). Posso confirmar seu agendamento?")
        );

        const button = call.template.components[1];
        assert.equal(button.type, "button");
        assert.equal(button.sub_type, "url");
        assert.equal(button.index, "0");
        assert.deepEqual(button.parameters, [{ type: "text", text: "event?eid=abc123xyz" }]);

        assert.equal(createdEvent.summary, "Volume Brasileiro + Remoção - Maria Silva");
      });
    });
  } finally {
    if (savedFlag === undefined) delete process.env.WHATSAPP_NEW_TEMPLATES_ENABLED;
    else process.env.WHATSAPP_NEW_TEMPLATES_ENABLED = savedFlag;
  }
});

test("issue #146 (c): flag on pago usa pagamento_confirmado_atelier", async () => {
  const savedFlag = process.env.WHATSAPP_NEW_TEMPLATES_ENABLED;
  process.env.WHATSAPP_NEW_TEMPLATES_ENABLED = "true";
  try {
    await withMetaEnv(async () => {
      const { calls, fetchImpl } = paidFollowUpFetchMock({
        description: "Procedimento: Volume Brasileiro + Remoção\n"
          + "Cliente: Maria Silva\n"
          + '<a href="https://wa.me/5521999998888?text=teste">Chamar cliente no WhatsApp</a>\n'
          + "Valor: R$ 130,00\n",
      });
      const options = pixServerOptions({ fetchImpl, paidFollowUpFn: undefined });
      await withServer(options, async (baseUrl) => {
        await postPixOrder(baseUrl);
        const paid = await fetch(`${baseUrl}/mercadopago/pix/orders/${PIX_ORDER_ID}`);
        assert.equal((await paid.json()).order.status, "PAID");

        assert.equal(calls.whatsapp.length, 1);
        const call = calls.whatsapp[0];
        assert.equal(call.type, "template");
        assert.equal(call.template.name, "pagamento_confirmado_atelier");
        const params = call.template.components[0].parameters.map((p) => p.text);
        assert.equal(params[0], "Maria Silva");
        assert.equal(params[1], "Volume Brasileiro + Remoção");
        assert.equal(params[2], "11/12/2026");
        assert.equal(params[3], "10:00");
        assert.equal(params[4], "Pix");
        assert.equal(params[5], "R$ 123,50");
        assert.equal(params[6], "5521999998888");
        assert.equal(
          params[7],
          encodeURIComponent(
            "Oi, Maria Silva! Seu pagamento foi confirmado e seu horário no Atelier Cílios está reservado 💖✨ Nos vemos em 11/12/2026 às 10:00!"
          )
        );
        assert.equal(calls.calendarPatch.length, 1);
        assert.match(calls.calendarPatch[0].description, /Avisar cliente: pagamento confirmado<\/a>/);
        assert.doesNotMatch(calls.calendarPatch[0].description, /Chamar cliente no WhatsApp<\/a>/);
      });
    });
  } finally {
    if (savedFlag === undefined) delete process.env.WHATSAPP_NEW_TEMPLATES_ENABLED;
    else process.env.WHATSAPP_NEW_TEMPLATES_ENABLED = savedFlag;
  }
});

test("issue #146 (d): flag on pendente após 30min envia uma única vez (idempotente) e não envia se PAID", async () => {
  const savedFlag = process.env.WHATSAPP_NEW_TEMPLATES_ENABLED;
  process.env.WHATSAPP_NEW_TEMPLATES_ENABLED = "true";
  try {
    await withMetaEnv(async () => {
      const pixStore = createMemoryPixStore();
      const createdAt = new Date(FIXED_NOW - 40 * 60_000).toISOString();
      const expiresAt = new Date(FIXED_NOW + 10 * 60_000).toISOString();
      await pixStore.create({
        referenceId: "mp90-pendente",
        bookingEventId: "evento-pendente-30",
        procId: "volume-brasileiro",
        orderId: PIX_ORDER_ID,
        status: "WAITING",
        amountCents: 12350,
        originalAmountCents: 13000,
        paymentState: "awaiting_payment",
        expiresAt,
        createdAt,
        updatedAt: createdAt,
      });

      const eventObj = {
        id: "evento-pendente-30",
        summary: "Volume Brasileiro - Maria Silva",
        description: "Procedimento: Volume Brasileiro\nCliente: Maria Silva\nWhatsApp: 21999998888\nValor: R$ 130,00",
        start: { dateTime: "2026-12-11T13:00:00.000Z", timeZone: "America/Sao_Paulo" },
        end: { dateTime: "2026-12-11T15:00:00.000Z", timeZone: "America/Sao_Paulo" },
      };

      const whatsappCalls = [];
      const calendarPatches = [];
      const fetchMock = async (url, options = {}) => {
        const target = String(url);
        if (target.includes("graph.facebook.com")) {
          whatsappCalls.push(JSON.parse(options.body));
          return { ok: true, status: 200, async json() { return {}; } };
        }
        if (target.includes("/events/")) {
          if ((options.method || "GET") === "PATCH") {
            calendarPatches.push(JSON.parse(options.body));
            return { ok: true, status: 200, async json() { return eventObj; } };
          }
          return { ok: true, status: 200, async json() { return eventObj; } };
        }
        throw new Error(`URL inesperada: ${url}`);
      };

      const options = pixServerOptions({
        reconcileEnv: { PAYMENT_RECONCILE_SECRET: RECONCILE_SECRET },
        pixStore,
        fetchImpl: fetchMock,
        paidFollowUpFn: async () => {},
        mercadopagoPixGetFn: async (orderId) => pixRawOrder("mp90-pendente", "WAITING", orderId),
      });

      await withServer(options, async (baseUrl) => {
        const first = await postReconcile(baseUrl, RECONCILE_SECRET);
        assert.equal(first.status, 200);
        assert.equal(first.body.reconcile.mercadoPagoPix.unpaidFollowUpSent, 1);
        assert.equal(whatsappCalls.length, 1);
        assert.equal(whatsappCalls[0].template.name, "pagamento_pendente_atelier");
        const params = whatsappCalls[0].template.components[0].parameters.map((p) => p.text);
        assert.equal(params[0], "Maria Silva");
        assert.equal(params[1], "Volume Brasileiro");
        assert.equal(params[2], "11/12/2026");
        assert.equal(params[3], "10:00");
        assert.equal(params[4], "5521999998888");
        assert.equal(
          params[5],
          encodeURIComponent(
            "Oi, Maria Silva! Seu horário de 11/12/2026 às 10:00 no Atelier Cílios continua reservado normalmente ✨ Caso prefira pagar antecipado no Pix, você garante 5% de desconto. Se quiser, me avisa que eu te envio o código 😊"
          )
        );

        assert.equal(calendarPatches.length, 1);
        assert.match(calendarPatches[0].description, /Chamar cliente: pagamento pendente<\/a>/);

        // Segunda reconciliação não envia de novo (idempotente)
        const second = await postReconcile(baseUrl, RECONCILE_SECRET);
        assert.equal(second.body.reconcile.mercadoPagoPix.unpaidFollowUpSent, 0);
        assert.equal(whatsappCalls.length, 1);
      });
    });
  } finally {
    if (savedFlag === undefined) delete process.env.WHATSAPP_NEW_TEMPLATES_ENABLED;
    else process.env.WHATSAPP_NEW_TEMPLATES_ENABLED = savedFlag;
  }
});

test("issue #146 (e): description nova com procId/sem frase final/com link HTML, e link muda ao pagar", async () => {
  const savedFlag = process.env.WHATSAPP_NEW_TEMPLATES_ENABLED;
  process.env.WHATSAPP_NEW_TEMPLATES_ENABLED = "true";
  try {
    await withMetaEnv(async () => {
      let createdDesc = "";
      const { calls, fetchImpl } = paidFollowUpFetchMock();
      const customFetch = async (url, opts) => {
        const target = String(url);
        if (target.includes("/freeBusy")) return freeBusyResponse();
        if (target.includes("/events") && (opts.method || "GET") === "POST") {
          createdDesc = JSON.parse(opts.body).description;
          return {
            ok: true, status: 200,
            async json() { return { id: "evt-desc-146", htmlLink: "https://www.google.com/calendar/event?eid=999" }; },
          };
        }
        return fetchImpl(url, opts);
      };

      await withServer({ fetchImpl: customFetch }, async (baseUrl) => {
        const res = await postBooking(baseUrl, validBookingPayload({
          procId: "volume-brasileiro",
          intakeRemoval: "yes",
        }));
        assert.equal(res.status, 201);
        assert.match(createdDesc, /Procedimento: Volume Brasileiro \+ Remoção \(volume-brasileiro\)$/m);
        assert.match(createdDesc, /Cliente: Maria Silva/);
        assert.doesNotMatch(createdDesc, /Uso: preparo do atendimento/);
        assert.match(createdDesc, /<a href="https:\/\/wa\.me\/5521999998888\?text=.*?">Chamar cliente no WhatsApp<\/a>/);
      });
    });
  } finally {
    if (savedFlag === undefined) delete process.env.WHATSAPP_NEW_TEMPLATES_ENABLED;
    else process.env.WHATSAPP_NEW_TEMPLATES_ENABLED = savedFlag;
  }
});

test.skip("issue #146 (f): webhook loga statuses failed sanitizado", async () => {
  const loggedErrors = [];
  const { createWhatsAppWebhookProcessor } = require("./whatsapp-webhook");
  const processor = createWhatsAppWebhookProcessor({
    env: WHATSAPP_WEBHOOK_ENV,
    logger: {
      log() {},
      error(...args) { loggedErrors.push(args.join(" ")); },
    },
  });

  const payload = {
    object: "whatsapp_business_account",
    entry: [{
      id: "12345",
      changes: [{
        field: "messages",
        value: {
          messaging_product: "whatsapp",
          statuses: [{
            id: "wamid.HBgLMTE...",
            status: "failed",
            recipient_id: "5521999998888",
            errors: [{ code: 131047, title: "Re-engagement message" }],
          }],
        },
      }],
    }],
  };

  await processor.processPayload(payload);
  assert.equal(loggedErrors.length, 1);
  assert.match(loggedErrors[0], /131047/);
  assert.match(loggedErrors[0], /Re-engagement message/);
  assert.doesNotMatch(loggedErrors[0], /5521999998888/);
  assert.doesNotMatch(loggedErrors[0], /wamid\.HBgLMTE/);
});

test("issue #146 (g): pendente não envia se Calendar já pago nem fora da janela 30min-6h", async () => {
  const savedFlag = process.env.WHATSAPP_NEW_TEMPLATES_ENABLED;
  process.env.WHATSAPP_NEW_TEMPLATES_ENABLED = "true";
  try {
    await withMetaEnv(async () => {
      async function scenario({ ageMin, description, paymentState }) {
        const pixStore = createMemoryPixStore();
        const createdAt = new Date(FIXED_NOW - ageMin * 60_000).toISOString();
        await pixStore.create({
          referenceId: "mp90-pendente-g",
          bookingEventId: "evento-g",
          procId: "volume-brasileiro",
          orderId: PIX_ORDER_ID,
          status: "WAITING",
          amountCents: 12350,
          originalAmountCents: 13000,
          paymentState: "awaiting_payment",
          expiresAt: new Date(FIXED_NOW + 10 * 60_000).toISOString(),
          createdAt,
          updatedAt: createdAt,
        });
        const eventObj = {
          id: "evento-g",
          summary: "Volume Brasileiro - Maria Silva",
          description,
          start: { dateTime: "2026-12-11T13:00:00.000Z", timeZone: "America/Sao_Paulo" },
          end: { dateTime: "2026-12-11T15:00:00.000Z", timeZone: "America/Sao_Paulo" },
          extendedProperties: { private: paymentState ? { paymentState } : {} },
        };
        const whatsappCalls = [];
        const fetchMock = async (url, options = {}) => {
          const target = String(url);
          if (target.includes("graph.facebook.com")) {
            whatsappCalls.push(JSON.parse(options.body));
            return { ok: true, status: 200, async json() { return {}; } };
          }
          if (target.includes("/events/")) {
            return { ok: true, status: 200, async json() { return eventObj; } };
          }
          throw new Error(`URL inesperada: ${url}`);
        };
        const options = pixServerOptions({
          reconcileEnv: { PAYMENT_RECONCILE_SECRET: RECONCILE_SECRET },
          pixStore,
          fetchImpl: fetchMock,
          paidFollowUpFn: async () => {},
          mercadopagoPixGetFn: async (orderId) => pixRawOrder("mp90-pendente-g", "WAITING", orderId),
        });
        let sent = null;
        await withServer(options, async (baseUrl) => {
          const res = await postReconcile(baseUrl, RECONCILE_SECRET);
          sent = res.body.reconcile.mercadoPagoPix.unpaidFollowUpSent;
        });
        return { sent, whatsappCalls };
      }

      const baseDesc = "Procedimento: Volume Brasileiro\nCliente: Maria Silva\nWhatsApp: 21999998888\nValor: R$ 130,00";
      // Calendar já pago (corrida webhook/manual): nunca pendente.
      const paidCal = await scenario({
        ageMin: 40,
        description: `${baseDesc}\nPagamento: PAGO antecipado no Pix — R$ 123,50; não cobrar de novo no salão`,
        paymentState: "paid_discount",
      });
      assert.equal(paidCal.sent, 0);
      assert.equal(paidCal.whatsappCalls.length, 0);
      // Antes de 30min e depois de 6h: fora da janela.
      for (const ageMin of [10, 7 * 60]) {
        const out = await scenario({ ageMin, description: baseDesc });
        assert.equal(out.sent, 0);
        assert.equal(out.whatsappCalls.length, 0);
      }
    });
  } finally {
    if (savedFlag === undefined) delete process.env.WHATSAPP_NEW_TEMPLATES_ENABLED;
    else process.env.WHATSAPP_NEW_TEMPLATES_ENABLED = savedFlag;
  }
});
