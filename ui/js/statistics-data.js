import { core } from "./core.js";
import { inboxMetricPrefix } from "./state.js";

const dayMs = 86400000;
const planKey = "localstorage/tb-plan";
const repetitionKeys = [planKey, "localstorage/tb-log", "localstorage/tb-meta"];
const defaultActs = [
  { id: "balcony", name: "Прогулка", type: "check" },
  { id: "cards", name: "Карточки", type: "minutes", auto: "cards" },
  { id: "blocks", name: "Учебные блоки", type: "blocks" },
  { id: "sport", name: "Спорт", type: "choice", rest: "O" },
];

export function affectsStatistics(app, keys) {
  if (app === "hub") return !keys?.length || keys.some(key => ["inbox/", "deliveries/", inboxMetricPrefix].some(prefix => key.startsWith(prefix)));
  if (app === "calendar") return !keys?.length || keys.some(key => key.startsWith("events/"));
  if (app === "nine-lists") return !keys?.length || keys.some(key => key.startsWith("records/"));
  return app === "repetition" && (!keys?.length || keys.some(key => repetitionKeys.includes(key)));
}

export async function statisticsReport(first, after, builtIn, state) {
  const { validDate, occursOn, interval } = window.HubCalendar;
  if (!validDate(first) || !validDate(after)) throw new Error("Проверьте даты отчёта");
  const start = Date.parse(first), days = (Date.parse(after) - start) / dayMs;
  if (days < 1 || days > 31) throw new Error("Выберите период до 31 дня");
  const dates = Array.from({ length: days }, (_, i) => new Date(start + i * dayMs).toISOString().slice(0, 10));
  const read = (app, keys) => builtIn(app) ? (keys ? core.dumpKeys(app, keys) : core.dump(app)) : { json: {} };
  const [{ json: calendar }, { json: repetition }, { json: lists }] = await Promise.all([
    read("calendar"), read("repetition", repetitionKeys), read("nine-lists"),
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
  const acts = Array.isArray(plan?.acts) ? plan.acts.filter(a =>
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
        if (minutes || typeof raw === "number") diary.push({ date, id, title, type, minutes });
      } else if (type === "check" && typeof raw === "boolean") {
        diary.push({ date, id, title, type, value: raw });
      } else if (type === "choice" && typeof raw === "string" && raw) {
        diary.push({ date, id, title, type, value: raw });
      }
    }
  }
  const diaryColumns = acts.filter(act => !act.hidden).map(({ id, name, type, rest }) =>
    ({ id, name, type, rest: typeof rest === "string" ? rest : undefined }));
  return {
    plans, reviews, diary, diaryColumns,
    blocks: acts.filter(act => act.type === "blocks").map(({ id, name }) => ({ id, name })),
    inbox: inboxReport(dates, state, lists),
  };
}

function inboxReport(dates, { items, trashItems, deliveries, inboxMetrics }, lists) {
  const days = new Map(dates.map(date => [date, { date, added: 0, moved: 0, trashed: 0 }]));
  const dayFor = iso => {
    const date = new Date(Date.parse(iso));
    if (!Number.isFinite(+date)) return undefined;
    const pad = number => String(number).padStart(2, "0");
    return days.get(`${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`);
  };
  const captures = new Map(), trash = new Map(), destinations = new Map();
  for (const [key, record] of Object.entries(lists)) {
    // Imported inbox entries carry the capture device, including after a list edit.
    if ((record?.inboxDeliveryId || typeof record?.device === "string") &&
      typeof record.id === "string" && key === `records/${record.id}`) captures.set(record.id, record.created);
  }
  for (const item of [...items, ...trashItems, ...deliveries.map(delivery => delivery.item)]) {
    if (!item?.id) continue;
    captures.set(item.id, item.created);
    if (item.trashedAt) trash.set(`${item.id}/${item.trashedAt}`, item.trashedAt);
  }
  for (const metric of inboxMetrics.values()) {
    if (typeof metric.itemId !== "string") continue;
    if (metric.capturedAt) captures.set(metric.itemId, metric.capturedAt);
    if (metric.trashedAt) trash.set(`${metric.itemId}/${metric.trashedAt}`, metric.trashedAt);
    const day = dayFor(metric.movedAt);
    if (!day || typeof metric.appId !== "string" || typeof metric.type !== "string") continue;
    const key = JSON.stringify([metric.appId, metric.type]);
    const title = typeof metric.target === "string" && metric.target ? metric.target : metric.appId;
    if (!destinations.has(key)) destinations.set(key, { appId: metric.appId, type: metric.type, title, count: 0 });
    destinations.get(key).count++;
    day.moved++;
  }
  for (const capturedAt of captures.values()) {
    const day = dayFor(capturedAt);
    if (day) day.added++;
  }
  for (const trashedAt of trash.values()) {
    const day = dayFor(trashedAt);
    if (day) day.trashed++;
  }
  return { days: [...days.values()], destinations: [...destinations.values()].sort((a, b) => b.count - a.count || a.title.localeCompare(b.title, "ru")) };
}

function positive(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}
