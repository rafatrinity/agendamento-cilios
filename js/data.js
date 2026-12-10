export const CONFIG = {
  GOOGLE_CLIENT_ID: "153262784424-qmprmu3hornmml3rqugm80619j7imkgo.apps.googleusercontent.com", // Ex.: "1234567890-abc.apps.googleusercontent.com"
  PROFESSIONAL_CALENDAR_ID: "5c8714c84c638cf37e3879178c4837c0d911431ff6ec11b02c9d59acad1b9a3d@group.calendar.google.com",
  STUDIO_NAME: "Atelier Cílios",
  STUDIO_ADDRESS: "RG Mall - Engenho do Mato, Região Oceânica, Niterói - RJ",
  FREEBUSY_API_URL: "https://agendamento-cilios-freebusy-72i374rkrq-rj.a.run.app",
  SCOPES: "https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/userinfo.email"
};

export const PROCEDURES = [
  {
    id: "fio-a-fio",
    name: "Fio a Fio Clássico",
    category: "natural",
    badge: "Mais Natural",
    price: 150,
    durationMin: 90,
    durationLabel: "1h30",
    description: "Um fio sintético ultrafino aplicado sobre cada fio natural. Efeito rímel elegante para o dia a dia.",
    image: "images/fio-a-fio-classico.jpg"
  },
  {
    id: "volume-brasileiro",
    name: "Volume Brasileiro",
    category: "natural",
    badge: "Favorito",
    price: 180,
    durationMin: 120,
    durationLabel: "2h00",
    description: "Fios em formato Y que entregam preenchimento leve, maciez e excelente retenção.",
    image: "images/volume-brasileiro.jpg"
  },
  {
    id: "volume-egipcio",
    name: "Volume Egípcio",
    category: "volume",
    badge: "Efeito Pluma",
    price: 200,
    durationMin: 120,
    durationLabel: "2h00",
    description: "Fios tecnológicos em W (3D) para um olhar marcante, texturizado e com acabamento aveludado.",
    image: "images/volume-egipcio.jpg"
  },
  {
    id: "volume-russo",
    name: "Volume Russo",
    category: "volume",
    badge: "Máximo Volume",
    price: 230,
    durationMin: 150,
    durationLabel: "2h30",
    description: "Fans artesanais de alta densidade para cílios encorpados, linha bem definida e visual glamouroso.",
    image: "images/volume-russo.jpg"
  },
  {
    id: "manutencao-fio-a-fio",
    name: "Manutenção Fio a Fio",
    category: "manutencao",
    badge: "Retoque 15–21d",
    price: 100,
    durationMin: 60,
    durationLabel: "1h00",
    description: "Reposição dos fios que caíram naturalmente entre 15 e 21 dias, mantendo o efeito clássico alinhado.",
    image: "images/fio-a-fio-classico.jpg"
  },
  {
    id: "manutencao-brasileiro",
    name: "Manutenção Volume Brasileiro",
    category: "manutencao",
    badge: "Retoque 15–21d",
    price: 120,
    durationMin: 60,
    durationLabel: "1h00",
    description: "Retoque para preencher as falhas do ciclo natural e preservar a maciez e a definição em Y.",
    image: "images/volume-brasileiro.jpg"
  },
  {
    id: "manutencao-egipcio",
    name: "Manutenção Volume Egípcio",
    category: "manutencao",
    badge: "Retoque 15–21d",
    price: 135,
    durationMin: 75,
    durationLabel: "1h15",
    description: "Manutenção dos fios em W (3D) para devolver a textura leve e o efeito pluma sem refazer do zero.",
    image: "images/volume-egipcio.jpg"
  },
  {
    id: "manutencao-russo",
    name: "Manutenção Volume Russo",
    category: "manutencao",
    badge: "Retoque 15–21d",
    price: 150,
    durationMin: 90,
    durationLabel: "1h30",
    description: "Reposição dos fans artesanais para recuperar a densidade e o volume marcante dentro do prazo de retoque.",
    image: "images/volume-russo.jpg"
  }
];

export const BASE_SLOTS = ["09:00", "10:30", "13:30", "15:30", "17:30"];

// Horários indisponíveis (agenda da profissional + conflitos da cliente em segundo plano)
export const PRO_BUSY_BY_OFFSET = {
  0: ["10:30", "15:30"],
  1: ["09:00"],
  2: ["13:30", "17:30"],
  3: ["10:30"],
  4: []
};

export const CLIENT_CONFLICT_OFFSET = {
  0: ["17:30"],
  1: ["15:30"]
};

export function formatBRL(value) {
  return value.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

export function getUpcomingDays(count = 5) {
  const days = [];
  const base = new Date();
  let added = 0;
  let offset = 0;
  while (added < count) {
    const d = new Date(base);
    d.setDate(base.getDate() + offset);
    if (d.getDay() !== 0) {
      days.push({
        offset: added,
        dateObj: d,
        iso: d.toISOString().split("T")[0],
        weekday: d.toLocaleDateString("pt-BR", { weekday: "short" }).replace(".", ""),
        dayMonth: d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" })
      });
      added++;
    }
    offset++;
  }
  return days;
}

export const UPCOMING_DAYS = getUpcomingDays(5);

