const http = require("http");
const { GoogleAuth } = require("google-auth-library");

const CALENDAR_ID = process.env.CALENDAR_ID || "5c8714c84c638cf37e3879178c4837c0d911431ff6ec11b02c9d59acad1b9a3d@group.calendar.google.com";
const STUDIO_ADDRESS = process.env.STUDIO_ADDRESS || "RG Mall - Engenho do Mato, Região Oceânica, Niterói - RJ";
const TIME_ZONE = "America/Sao_Paulo";

const auth = new GoogleAuth({
  scopes: [
    "https://www.googleapis.com/auth/calendar.readonly",
    "https://www.googleapis.com/auth/calendar.events",
  ],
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

function formatDateBR(dateIso) {
  const [year, month, day] = dateIso.split("-").map(Number);
  return new Date(year, month - 1, day).toLocaleDateString("pt-BR");
}

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}

function formatWhatsAppNumber(phone) {
  let digits = String(phone || "").replace(/\D/g, "");
  const countryCode = process.env.WHATSAPP_DEFAULT_COUNTRY_CODE || "55";
  if (digits.length === 10 || digits.length === 11) digits = countryCode + digits;
  return digits;
}

async function sendEmailConfirmation(booking) {
  if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM) {
    return { channel: "email", status: "not_configured" };
  }

  const safe = {
    name: escapeHtml(booking.clientName),
    procedure: escapeHtml(booking.procName),
    date: escapeHtml(formatDateBR(booking.dateIso)),
    time: escapeHtml(booking.time),
    address: escapeHtml(STUDIO_ADDRESS),
  };
  const html = `
    <div style="font-family:Arial,sans-serif;line-height:1.6;color:#342b28">
      <h2>Agendamento confirmado — Atelier Cílios</h2>
      <p>Olá, <strong>${safe.name}</strong>! Seu horário foi registrado.</p>
      <p><strong>Procedimento:</strong> ${safe.procedure}<br>
      <strong>Data:</strong> ${safe.date}<br>
      <strong>Horário:</strong> ${safe.time}<br>
      <strong>Local:</strong> ${safe.address}</p>
      <p>Em caso de necessidade, entre em contato com o Atelier.</p>
    </div>`;

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: process.env.EMAIL_FROM,
      to: [booking.clientEmail],
      subject: "Confirmação do seu agendamento — Atelier Cílios",
      html,
    }),
  });
  if (!response.ok) {
    const detail = await response.text();
    console.error("Falha no envio de e-mail:", response.status, detail);
    return { channel: "email", status: "failed" };
  }
  return { channel: "email", status: "sent" };
}

async function sendWhatsAppConfirmation(booking) {
  const { META_ACCESS_TOKEN, META_PHONE_NUMBER_ID } = process.env;
  if (!META_ACCESS_TOKEN || !META_PHONE_NUMBER_ID || !process.env.META_TEMPLATE_NAME) {
    return { channel: "whatsapp", status: "not_configured" };
  }

  const to = formatWhatsAppNumber(booking.clientPhone);
  if (!/^\d{12,13}$/.test(to)) {
    return { channel: "whatsapp", status: "failed", reason: "invalid_phone" };
  }

  const apiVersion = process.env.META_API_VERSION || "v27.0";
  const templateName = process.env.META_TEMPLATE_NAME || "confirmacao_cilios";
  const language = process.env.META_TEMPLATE_LANGUAGE || "pt_BR";
  const parameters = [
    booking.clientName,
    booking.procName,
    formatDateBR(booking.dateIso),
    booking.time,
    STUDIO_ADDRESS,
  ].map((text) => ({ type: "text", text: String(text) }));

  const response = await fetch(
    `https://graph.facebook.com/${apiVersion}/${META_PHONE_NUMBER_ID}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${META_ACCESS_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to,
        type: "template",
        template: {
          name: templateName,
          language: { code: language },
          components: [{ type: "body", parameters }],
        },
      }),
    }
  );

  if (!response.ok) {
    const detail = await response.text();
    console.error("Falha no envio de WhatsApp:", response.status, detail);
    return { channel: "whatsapp", status: "failed" };
  }
  return { channel: "whatsapp", status: "sent" };
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    return res.end();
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
      console.error("Erro ao consultar agenda:", err);
      return sendJson(res, 500, { error: "Erro interno ao consultar agenda" });
    }
  }

  if (req.method === "POST" && url.pathname === "/book") {
    try {
      const data = await readJsonBody(req);
      const {
        procName,
        durationMin = 90,
        priceFormatted = "",
        dateIso,
        time,
        clientName,
        clientPhone = "",
        clientEmail = "",
        notificationPreference = "whatsapp",
      } = data;

      if (!procName || !dateIso || !/^\d{4}-\d{2}-\d{2}$/.test(dateIso) ||
          !time || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) ||
          !clientName || String(clientName).trim().length < 3) {
        return sendJson(res, 400, { error: "Dados obrigatórios do agendamento inválidos." });
      }
      if (!["whatsapp", "email", "both"].includes(notificationPreference)) {
        return sendJson(res, 400, { error: "Preferência de confirmação inválida." });
      }
      if ((notificationPreference === "email" || notificationPreference === "both") &&
          !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail)) {
        return sendJson(res, 400, { error: "Informe um e-mail válido para receber a confirmação." });
      }
      if ((notificationPreference === "whatsapp" || notificationPreference === "both") &&
          !/^\d{10,13}$/.test(String(clientPhone).replace(/\D/g, ""))) {
        return sendJson(res, 400, { error: "Informe um telefone/WhatsApp válido com DDD." });
      }

      const start = new Date(`${dateIso}T${time}:00-03:00`);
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
            description: `Cliente: ${clientName}\nWhatsApp: ${clientPhone}\nE-mail: ${clientEmail}\nValor: ${priceFormatted}\nConfirmação: ${notificationPreference}`,
            start: { dateTime: start.toISOString(), timeZone: TIME_ZONE },
            end: { dateTime: end.toISOString(), timeZone: TIME_ZONE },
          }),
        }
      );

      if (!eventRes.ok) {
        console.error("Erro ao criar evento:", eventRes.status, await eventRes.text());
        return sendJson(res, eventRes.status, { error: "Erro ao criar evento no Google Agenda." });
      }

      const created = await eventRes.json();
      const booking = { ...data, procName, dateIso, time, clientName, clientPhone, clientEmail };
      const notificationTasks = [];
      if (notificationPreference === "whatsapp" || notificationPreference === "both") {
        notificationTasks.push(sendWhatsAppConfirmation(booking));
      }
      if (notificationPreference === "email" || notificationPreference === "both") {
        notificationTasks.push(sendEmailConfirmation(booking));
      }
      const notifications = await Promise.all(notificationTasks.map(async (task) => {
        try {
          return await task;
        } catch (error) {
          console.error("Erro inesperado na notificação:", error);
          return { channel: "unknown", status: "failed" };
        }
      }));

      return sendJson(res, 201, {
        ok: true,
        eventId: created.id,
        htmlLink: created.htmlLink,
        notifications,
      });
    } catch (err) {
      console.error("Erro interno ao agendar:", err);
      return sendJson(res, 500, { error: "Erro interno ao agendar." });
    }
  }

  return sendJson(res, 404, { error: "Rota não encontrada." });
});

const port = process.env.PORT || 8080;
server.listen(port, () => console.log(`API rodando na porta ${port}`));
