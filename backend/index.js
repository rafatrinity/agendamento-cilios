const http = require("http");
const { GoogleAuth } = require("google-auth-library");

const CALENDAR_ID = process.env.CALENDAR_ID || "ap6673043@gmail.com";
const STUDIO_ADDRESS = process.env.STUDIO_ADDRESS || "RG Mall - Engenho do Mato, Região Oceânica, Niterói - RJ";
const TIME_ZONE = "America/Sao_Paulo";

const auth = new GoogleAuth({
  scopes: ["https://www.googleapis.com/auth/calendar.events"],
});

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1e6) reject(new Error("Payload muito grande"));
    });
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error("JSON inválido"));
      }
    });
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    return sendJson(res, 204, {});
  }

  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === "GET" && url.pathname === "/freebusy") {
    const date = url.searchParams.get("date");
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return sendJson(res, 400, { error: "Parâmetro 'date' inválido. Use YYYY-MM-DD." });
    }

    try {
      const client = await auth.getClient();
      const { token } = await client.getAccessToken();

      const fbRes = await fetch("https://www.googleapis.com/calendar/v3/freeBusy", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          timeMin: `${date}T00:00:00-03:00`,
          timeMax: `${date}T23:59:59-03:00`,
          timeZone: TIME_ZONE,
          items: [{ id: CALENDAR_ID }],
        }),
      });

      if (!fbRes.ok) {
        return sendJson(res, fbRes.status, { error: "Erro na API freeBusy", details: await fbRes.text() });
      }

      const fbData = await fbRes.json();
      const calInfo = fbData.calendars?.[CALENDAR_ID] || {};
      if (calInfo.errors?.length) {
        return sendJson(res, 403, { error: "Sem acesso à agenda", details: calInfo.errors });
      }

      return sendJson(res, 200, { date, calendarId: CALENDAR_ID, busy: calInfo.busy || [] });
    } catch (err) {
      return sendJson(res, 500, { error: "Erro interno ao consultar agenda", details: err.message });
    }
  }

  if (req.method === "POST" && url.pathname === "/book") {
    try {
      const data = await readJsonBody(req);
      const { procName, durationMin = 90, priceFormatted = "", dateIso, time, clientName, clientPhone = "", clientEmail = "" } = data;

      if (!procName || !dateIso || !time || !clientName) {
        return sendJson(res, 400, { error: "Campos obrigatórios: procName, dateIso, time, clientName" });
      }

      const [hour, min] = time.split(":").map(Number);
      const start = new Date(`${dateIso}T00:00:00-03:00`);
      start.setHours(hour, min, 0, 0);
      const end = new Date(start.getTime() + Number(durationMin) * 60000);

      const client = await auth.getClient();
      const { token } = await client.getAccessToken();

      const eventRes = await fetch(
        `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(CALENDAR_ID)}/events`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            summary: `${procName} - ${clientName}`,
            location: STUDIO_ADDRESS,
            description: `Cliente: ${clientName}\nWhatsApp: ${clientPhone}\nE-mail: ${clientEmail}\nValor: ${priceFormatted}`,
            start: { dateTime: start.toISOString(), timeZone: TIME_ZONE },
            end: { dateTime: end.toISOString(), timeZone: TIME_ZONE },
          }),
        }
      );

      if (!eventRes.ok) {
        return sendJson(res, eventRes.status, { error: "Erro ao criar evento", details: await eventRes.text() });
      }

      const created = await eventRes.json();
      return sendJson(res, 201, { ok: true, eventId: created.id, htmlLink: created.htmlLink });
    } catch (err) {
      return sendJson(res, 500, { error: "Erro interno ao agendar", details: err.message });
    }
  }

  return sendJson(res, 404, { error: "Rota não encontrada." });
});

const port = process.env.PORT || 8080;
server.listen(port, () => console.log(`API rodando na porta ${port}`));
