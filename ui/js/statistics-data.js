import { core } from "./core.js";

const dayMs = 86400000;
const planKey = "localstorage/tb-plan";
const repetitionKeys = [planKey, "localstorage/tb-log", "localstorage/tb-meta"];
const defaultActs = [
  { id: "balcony", name: "Прогулка", type: "check" },
  { id: "cards", name: "Карточки", type: "minutes", auto: "cards" },
  { id: "blocks", name: "Учебные блоки", type: "blocks" },
  { id: "sport", name: "Спорт", type: "choice" },
];

export function affectsStatistics(app, keys) {
  if (app === "calendar") return !keys?.length || keys.some(key => key.startsWith("events/"));
  return app === "repetition" && (!keys?.length || keys.some(key => repetitionKeys.includes(key)));
}

export async function statisticsReport(first, after, builtIn) {
  const { validDate, occursOn, interval } = window.HubCalendar;
  if (!validDate(first) || !validDate(after)) throw new Error("Проверьте даты отчёта");
  const start = Date.parse(first), days = (Date.parse(after) - start) / dayMs;
  if (days < 1 || days > 31) throw new Error("Выберите период до 31 дня");
  const dates = Array.from({ length: days }, (_, i) => new Date(start + i * dayMs).toISOString().slice(0, 10));
  const read = (app, keys) => builtIn(app) ? (keys ? core.dumpKeys(app, keys) : core.dump(app)) : { json: {} };
  const [{ json: calendar }, { json: repetition }] = await Promise.all([
    read("calendar"), read("repetition", repetitionKeys),
  ]);

  const plans = [];
  for (const [key, event] of Object.entries(calendar)) {
    if (!key.startsWith("events/") || !event || !validDate(event.date) || typeof event.title !== "string") continue;
    const match = interval({ time: event.time, endTime: event.endTime });
    const minutes = match ? match[1] - match[0] : null;
    const repeats = event.repeat && typeof event.repeat === "object";
    for (const date of repeats ? dates : [event.date]) {
      if (date < first || date >= after || !occursOn(event, date)) continue;
      plans.push({ date, title: event.title, note: typeof event.note === "string" ? event.note : "",
        time: match ? event.time : "", minutes, category: event.category });
    }
  }

  const reviews = dates.map(date => ({ date, answers: 0, remembered: 0, graded: 0, sessions: 0, seconds: 0 }));
  const log = repetition["localstorage/tb-log"];
  if (Array.isArray(log)) for (const entry of log) {
    if (!Array.isArray(entry) || !Number.isInteger(entry[0])) continue;
    const day = reviews[entry[0] - start / dayMs];
    if (!day) continue;
    day.answers++;
    if (entry[2] === 0 || entry[2] === 1) {
      day.graded++;
      day.remembered += entry[2];
    }
  }
  const plan = repetition[planKey];
  const old = repetition["localstorage/tb-meta"]?.legacyByDay;
  const acts = Array.isArray(plan?.acts) && plan.acts.length ? plan.acts.filter(a =>
    typeof a?.name === "string" && typeof a.id === "string" && ["check", "minutes", "blocks", "choice"].includes(a.type)) : defaultActs;
  const diary = [];
  for (const day of reviews) {
    const { date } = day;
    day.answers += positive(old?.[date]);
    day.sessions = positive(plan?.sessions?.[date]);
    day.seconds = positive(plan?.timed?.[date]);
    const values = plan?.days?.[date];
    for (const { id, name, type, auto } of acts) {
      const raw = values && Object.hasOwn(values, id) ? values[id] : undefined;
      const title = id === "balcony" && name === "Балкон" ? "Прогулка" : name;
      if (type === "minutes" || type === "blocks") {
        const manual = typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
        const minutes = Math.max(0, manual + (auto === "cards" ? Math.round(day.seconds / 60) : 0));
        if (minutes) diary.push({ date, id, title, type, minutes });
      } else if (type === "check" && raw) {
        diary.push({ date, id, title, type, value: true });
      } else if (type === "choice" && typeof raw === "string" && raw) {
        diary.push({ date, id, title, type, value: raw });
      }
    }
  }
  return { plans, reviews, diary, blocks: acts.filter(act => act.type === "blocks").map(({ id, name }) => ({ id, name })) };
}

function positive(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}
