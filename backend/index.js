const http = require("http");
const { GoogleAuth } = require("google-auth-library");

const CALENDAR_ID = process.env.CALENDAR_ID || "ap6673043@gmail.com";
const TIME_ZONE = "America/Sao_Paulo";

const auth = new GoogleAuth({
  scopes: ["https://www.googleapis.com/auth/calendar.readonly"],
});

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    return sendJson(res, 204, {});
  }

  const url = new URL(req.url, `http://${req.headers.host}`);
  if (req.method !== "GET" || url.pathname !== "/freebusy") {
    return sendJson(res, 404, { error: "Rota não encontrada. Use GET /freebusy?date=YYYY-MM-DD" });
  }

  const date = url.searchParams.get("date");
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return sendJson(res, 400, { error: "Parâmetro 'date' inválido. Use YYYY-MM-DD." });
  }

  try {
    const client = await auth.getClient();
    const { token } = await client.getAccessToken();

    const timeMin = `${date}T00:00:00-03:00`;
    const timeMax = `${date}T23:59:59-03:00`;

    const fbRes = await fetch("https://www.googleapis.com/calendar/v3/freeBusy", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        timeMin,
        timeMax,
        timeZone: TIME_ZONE,
        items: [{ id: CALENDAR_ID }],
      }),
    });

    if (!fbRes.ok) {
      const errText = await fbRes.text();
      return sendJson(res, fbRes.status, { error: "Erro na API freeBusy", details: errText });
    }

    const fbData = await fbRes.json();
    const calInfo = fbData.calendars?.[CALENDAR_ID] || {};
    if (calInfo.errors?.length) {
      return sendJson(res, 403, { error: "Sem acesso à agenda", details: calInfo.errors });
    }

    return sendJson(res, 200, {
      date,
      calendarId: CALENDAR_ID,
      busy: calInfo.busy || [],
    });
  } catch (err) {
    return sendJson(res, 500, { error: "Erro interno ao consultar agenda", details: err.message });
  }
});

const port = process.env.PORT || 8080;
server.listen(port, () => console.log(`FreeBusy API rodando na porta ${port}`));
