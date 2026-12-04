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
  if (app === "nine-lists") return !keys?.length || keys.some(key => key === "organization" || key.startsWith("records/"));
  if (app === "knowledge") return !keys?.length || keys.some(key => key.startsWith("notes/"));
  return app === "repetition" && (!keys?.length || keys.some(key => repetitionKeys.includes(key)));
}

function reportDates(first, after) {
  const { validDate } = window.HubCalendar;
  if (!validDate(first) || !validDate(after)) throw new Error("Проверьте даты отчёта");
  const start = Date.parse(first), days = (Date.parse(after) - start) / dayMs;
  if (days < 1 || days > 31) throw new Error("Выберите период до 31 дня");
  return Array.from({ length: days }, (_, i) => new Date(start + i * dayMs).toISOString().slice(0, 10));
}

const readData = (builtIn, app, keys) => builtIn(app)
  ? (keys ? core.dumpKeys(app, keys) : core.dump(app)) : { json: {} };

export async function readChronosActivity(builtIn) {
  const { json } = await readData(builtIn, "chronos");
  const entries = [];
  for (const [key, record] of Object.entries(json)) {
    if (!key.startsWith("records/r-") || !record) continue;
    const { id, name, startedAt, endedAt } = record;
    if (typeof id !== "string" || !/^[a-zA-Z0-9._-]{1,90}$/.test(id) || key !== `records/r-${id}`
      || typeof name !== "string" || !name.trim() || name.length > 180
      || !Number.isSafeInteger(startedAt) || startedAt <= 0
      || (endedAt !== null && (!Number.isSafeInteger(endedAt) || endedAt <= startedAt))) continue;
    const color = window.HubActivityColors.get(name, key => json[key]) ||
      (window.HubCalendar.validColor(record.color) ? record.color : undefined);
    entries.push({ id, name, startedAt, endedAt, color });
  }
  return entries;
}

export async function statisticsReport(first, after, builtIn, state) {
  const { validDate, occursOn, interval } = window.HubCalendar;
  const dates = reportDates(first, after), start = Date.parse(first);
  const read = (app, keys) => readData(builtIn, app, keys);
  const [{ json: calendar }, { json: repetition }, { json: lists }, { json: knowledge }] = await Promise.all([
    read("calendar"), read("repetition", repetitionKeys), read("nine-lists"),
    builtIn("knowledge") ? core.dump("knowledge", "notes") : { json: {} },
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
  for (const day of reviews) {
    day.answers += positive(old?.[day.date]);
    day.sessions = positive(plan?.sessions?.[day.date]);
    day.seconds = positive(plan?.timed?.[day.date]);
  }
  const inbox = inboxReport(dates, state, lists, knowledge);
  return { plans, reviews, ...diaryEntries(dates, plan), inbox,
    creations: creationReport(inbox.days, lists, knowledge, state.inboxMetrics) };
}

function creationReport(inboxDays, lists, knowledge, metrics) {
  const days = new Map(inboxDays.map(({ date, added }) => [date, { date, thoughts: added, listNotes: 0, knowledgeNotes: 0 }]));
  const noteTransfers = new Map();
  for (const metric of metrics.values()) {
    if (metric.appId !== "nine-lists" || metric.type !== "notes" || !metric.movedAt) continue;
    const previous = noteTransfers.get(metric.itemId);
    if (!previous || metric.movedAt < previous) noteTransfers.set(metric.itemId, metric.movedAt);
  }
  const increment = (value, field) => {
    const created = new Date(value ?? NaN);
    if (!Number.isFinite(+created) || +created < 1) return;
    const day = days.get(localDate(created));
    if (day) day[field]++;
  };
  const placements = lists.organization?.placements;
  for (const [key, record] of Object.entries(lists)) {
    if (typeof record?.id !== "string" || key !== `records/${record.id}`) continue;
    const placement = placements?.[record.id];
    const current = placement && (placement.recordRevision ?? null) === (record.placementRevision ?? null) ? placement : record;
    const created = current.noteCreatedAt || record.noteCreatedAt || noteTransfers.get(record.id) ||
      (current.list === "notes" ? record.created : null);
    if (created) increment(created, "listNotes");
  }
  for (const [key, note] of Object.entries(knowledge)) {
    if (typeof note?.id === "string" && key === `notes/${note.id}`) increment(note.createdAt, "knowledgeNotes");
  }
  return [...days.values()];
}

function diaryEntries(dates, plan) {
  const acts = Array.isArray(plan?.acts) ? plan.acts.filter(a =>
    typeof a?.name === "string" && typeof a.id === "string" && ["check", "minutes", "blocks", "choice"].includes(a.type)) : defaultActs;
  const diary = [];
  for (const date of dates) {
    const values = plan?.days?.[date];
    for (const { id, name, type, auto } of acts) {
      const raw = values && Object.hasOwn(values, id) ? values[id] : undefined;
      const title = id === "balcony" && name === "Балкон" ? "Прогулка" : name;
      if (type === "minutes" || type === "blocks") {
        const manual = typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
        const minutes = Math.max(0, manual + (auto === "cards" ? Math.round(positive(plan?.timed?.[date]) / 60) : 0));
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
  const blocks = acts.filter(act => act.type === "blocks").map(({ id, name }) => ({ id, name }));
  const valid = window.HubCalendar.validDate;
  const diarySince = [...Object.keys(plan?.days || {}), ...Object.keys(plan?.timed || {})].filter(valid).sort()[0] || "";
  return { diary, diaryColumns, blocks, diarySince };
}

export async function statisticsDiary(first, after, builtIn) {
  const dates = reportDates(first, after);
  const [{ json: repetition }, { json: statistics }, records] = await Promise.all([
    readData(builtIn, "repetition", [planKey]),
    readData(builtIn, "statistics"),
    readChronosActivity(builtIn),
  ]);
  const { diary, diaryColumns, blocks, diarySince } = diaryEntries(dates, repetition[planKey]);
  const { activityName, activityCategories, diaryDays } = window.HubStatisticsModel;
  const categories = new Map([["blocks", "Учебные блоки"], ...blocks.map(({ id, name }) => [id, name])]);
  for (const [key, name] of Object.entries(statistics)) {
    if (key.startsWith("categories/") && typeof name === "string" && name.trim()) categories.set(key.slice("categories/".length), name);
  }
  const categoryFor = activityCategories(records, categories, key => statistics[key]);
  const studyColumns = new Set(diaryColumns.filter(column => column.type === "blocks").map(column => column.id));
  const days = dates.map(date => {
    const start = new Date(date + "T00:00"), end = new Date(start);
    end.setDate(end.getDate() + 1);
    return { date, start: +start, end: +end, tracked: new Map() };
  });
  const now = Date.now();
  let oldest = diarySince;
  for (const record of records) {
    const category = categoryFor(activityName(record.name));
    if (!studyColumns.has(category) || record.startedAt >= now) continue;
    const date = localDate(new Date(record.startedAt));
    if (!oldest || date < oldest) oldest = date;
    const end = Math.min(record.endedAt ?? now, now);
    if (end <= days[0].start || record.startedAt >= days.at(-1).end) continue;
    for (const day of days) {
      const ms = Math.min(day.end, end) - Math.max(day.start, record.startedAt);
      if (ms > 0) day.tracked.set(category, (day.tracked.get(category) || 0) + ms);
    }
  }
  return { columns: diaryColumns, days: diaryDays(days, diary, diaryColumns, now), oldest };
}

function localDate(date) {
  const pad = number => String(number).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function inboxReport(dates, { items, trashItems, deliveries, inboxMetrics }, lists, knowledge) {
  const days = new Map(dates.map(date => [date, { date, added: 0, moved: 0, trashed: 0 }]));
  const dayFor = iso => {
    const date = new Date(Date.parse(iso));
    if (!Number.isFinite(+date)) return undefined;
    return days.get(localDate(date));
  };
  const captures = new Map(), trash = new Map(), destinations = new Map();
  for (const [key, record] of Object.entries(lists)) {
    // Imported inbox entries carry the capture device, including after a list edit.
    if ((record?.inboxDeliveryId || typeof record?.device === "string") &&
      typeof record.id === "string" && key === `records/${record.id}`) captures.set(record.id, record.created);
  }
  for (const [key, note] of Object.entries(knowledge)) {
    if (note?.sourceCapturedAt && key === `notes/${note.id}` && typeof note.sourceCaptureId === "string") {
      captures.set(note.sourceCaptureId, note.sourceCapturedAt);
    }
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
