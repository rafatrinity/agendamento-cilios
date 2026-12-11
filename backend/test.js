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
