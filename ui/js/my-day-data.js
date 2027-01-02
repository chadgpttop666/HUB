import { core } from "./core.js";

export const dayPrefix = "day/";
export const legacyPlanKey = "localstorage/tb-plan";
export const legacyGoals = [
  { id: "balcony", name: "Прогулка", type: "check" },
  { id: "cards", name: "Карточки", type: "minutes", auto: "cards" },
  { id: "blocks", name: "Учебные блоки", type: "blocks" },
  { id: "sport", name: "Спорт", type: "choice", rest: "O" },
];
export const goalStatuses = Object.freeze({ yes: "Выполнено", no: "Не выполнено", skip: "Пропущено", unset: "Не отмечено" });
export const sportOptions = Object.freeze({ A: "A", L: "L", A1: "A1", A2: "A2", A3: "A3", O: "Отдых" });
const pad = n => String(n).padStart(2, "0");
export const dayDate = (date = new Date()) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
export function shiftDay(date, offset) {
  const local = new Date(date + "T12:00");
  local.setDate(local.getDate() + offset);
  return dayDate(local);
}
const validId = id => /^[a-zA-Z0-9._-]{1,120}$/.test(id) && id !== "." && id !== "..";
const valid = date => window.HubCalendar.validDate(date);
const dateStart = date => +new Date(date + "T00:00");

function legacyStatus(plan, goal, date) {
  const value = plan.days?.[date]?.[goal.originalId];
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "string" && value) return value === goal.rest ? "skip" : "yes";
  if (typeof value === "number") return value + (goal.auto === "cards" ? Math.round((plan.timed?.[date] || 0) / 60) : 0) > 0 ? "yes" : "no";
  if (goal.auto === "cards" && plan.timed?.[date] > 0) return "yes";
  return "unset";
}

// Старый дневник остаётся доступен в исходном формате. Его ручные отметки
// читаются по прежнему ID, пока для цели и даты не появится новое значение.
export function dayModel(json = {}, plan = null, activity = [], statistics = {}) {
  const templates = new Map(), marks = new Map(), reviews = new Map();
  for (const [key, value] of Object.entries(json)) {
    if (!key.startsWith(dayPrefix) || value?.v !== 1) continue;
    const [, type, key1, key2] = key.split("/");
    if (type === "template" && validId(key1) && valid(key2) && typeof value.title === "string") {
      if (!templates.has(key1)) templates.set(key1, []);
      templates.get(key1).push({ ...value, id: key1, since: key2 });
    } else if (type === "goal" && valid(key1) && validId(key2) && Object.hasOwn(goalStatuses, value.status)) {
      if (!marks.has(key1)) marks.set(key1, new Map());
      marks.get(key1).set(key2, value);
    } else if (type === "review" && valid(key1) && validId(key2)) {
      if (!reviews.has(key1)) reviews.set(key1, {});
      reviews.get(key1)[key2] = value;
    }
  }
  const legacy = plan ? (Array.isArray(plan.acts) && plan.acts.length ? plan.acts : legacyGoals).flatMap((act, order) => {
    if (typeof act?.id !== "string" || !validId(`legacy-${act.id}`) || typeof act.name !== "string" || act.hidden) return [];
    return [{ id: `legacy-${act.id}`, originalId: act.id, title: act.id === "balcony" && act.name === "Балкон" ? "Прогулка" : act.name,
      days: [], order, type: act.type, rest: act.rest, auto: act.auto }];
  }) : [];
  const legacyById = new Map(legacy.map(goal => [goal.id, goal]));
  const { activityName, activityCategories } = window.HubStatisticsModel;
  const categories = new Map([["blocks", "Учебные блоки"], ...legacy.filter(goal => goal.type === "blocks").map(goal => [goal.originalId, goal.title])]);
  for (const [key, name] of Object.entries(statistics)) {
    if (key.startsWith("categories/") && typeof name === "string") categories.set(key.slice(11), name);
  }
  const categoryFor = activityCategories(activity, categories, key => statistics[key]);
  const study = new Map();
  for (const row of activity) {
    const category = row.category ?? categoryFor(activityName(row.name));
    if (!study.has(category)) study.set(category, []);
    study.get(category).push(row);
  }
  const byDate = new Map();
  function facts(goal, date) {
    if (goal.type !== "blocks" && !goal.target && !goal.originalId) return {};
    const key = `${date}/${goal.id}`;
    if (byDate.has(key)) return byDate.get(key);
    const raw = plan?.days?.[date]?.[goal.originalId];
    const manual = typeof raw === "number" ? raw : null;
    let value = manual, source = manual === null ? "" : "Дневник";
    if (goal.type === "blocks") {
      const tracked = timeOnDay(study.get(goal.originalId || "blocks") || [], date);
      if (tracked) { value = tracked / 60000; source = "Хронос"; }
    } else if (goal.auto === "cards") {
      const timed = Math.round((plan?.timed?.[date] || 0) / 60);
      if (timed) { value = (manual || 0) + timed; source = "Повторение"; }
    } else if (goal.target && (goal.type === "minutes" || goal.type === "count")) {
      const start = dateStart(date), end = dateStart(shiftDay(date, 1)), now = Date.now();
      const count = activity.filter(row => row.startedAt >= start && row.startedAt < Math.min(end, now)).length;
      const tracked = goal.type === "minutes" ? timeOnDay(activity, date, now) / 60000 : count;
      if (tracked) { value = tracked; source = "Хронос"; }
    }
    const result = { value, source, choice: typeof raw === "string" ? raw : "" };
    byDate.set(key, result);
    return result;
  }
  const legacyDates = new Set([...Object.keys(plan?.days || {}), ...Object.keys(plan?.timed || {})]);
  for (const versions of templates.values()) versions.sort((a, b) => b.since.localeCompare(a.since));
  const orderBy = (a, b) => (a.order ?? 0) - (b.order ?? 0) || a.title.localeCompare(b.title, "ru") || a.id.localeCompare(b.id);

  function regular(date, includeArchived = false) {
    const found = new Map();
    if (legacyDates.has(date) || date >= dayDate()) for (const goal of legacy) found.set(goal.id, goal);
    for (const [id, versions] of templates) {
      const version = versions.find(row => row.since <= date);
      if (version) found.set(id, { ...legacyById.get(id), ...version });
    }
    return [...found.values()].filter(goal => includeArchived || !goal.archived).sort(orderBy);
  }
  function dayGoals(date) {
    const byId = new Map();
    const weekday = new Date(date + "T12:00").getDay();
    for (const goal of regular(date)) {
      if (!goal.days?.length || goal.days.includes(weekday)) byId.set(goal.id, { ...goal, status: "unset" });
    }
    const marked = marks.get(date) || new Map();
    for (const [id, mark] of marked) {
      if (typeof mark.title === "string") byId.set(id, { ...byId.get(id), ...mark, id });
    }
    return [...byId.values()].sort(orderBy);
  }
  const projections=new Map();
  async function project(dates,details=false,now=Date.now()) {
    if (!core.reportSeries) return;
    const days=dates.map(date=>({
      date,start:dateStart(date),end:Math.min(now,dateStart(shiftDay(date,1))),
      closed:Boolean(reviews.get(date)?.done?.at),timed:plan?.timed?.[date],
      goals:dayGoals(date).map(goal=>{
        const saved=marks.get(date)?.get(goal.id);
        return {goal,raw:plan?.days?.[date]?.[goal.originalId],manual:!!saved && !saved.autoStatus,
          legacy:legacyById.has(goal.id)?legacyStatus(plan,legacyById.get(goal.id),date):undefined};
      })
    }));
    const rows=activity.map(r=>[r.startedAt,Math.min(r.endedAt??now,now),r.category??categoryFor(activityName(r.name))]);
    const result=await core.reportSeries({kind:"goals",days,details,activity:rows});
    result.forEach(({summary,goals},i)=>projections.set(dates[i],{summary,goals:details?goals:null}));
  }
  function goals(date) {
    if (projections.get(date)?.goals) return projections.get(date).goals;
    const marked = marks.get(date) || new Map();
    const list=dayGoals(date);
    for (const goal of list) {
      const saved = marked.get(goal.id);
      Object.assign(goal, facts(goal, date));
      if (saved && !saved.autoStatus) { goal.choice = saved.choice ?? goal.choice; continue; }
      if (legacyById.has(goal.id)) goal.status = legacyStatus(plan, legacyById.get(goal.id), date);
      if (goal.target && Number.isFinite(goal.value)) goal.status = goal.value >= goal.target ? "yes" : "unset";
      else if (goal.type === "blocks" && goal.value > 0) goal.status = "yes";
    }
    return list;
  }
  function summary(date) {
    if (projections.has(date)) return projections.get(date).summary;
    const list = goals(date), count = status => list.filter(goal => goal.status === status).length;
    const done = count("yes"), missed = count("no"), skipped = count("skip"), pending = count("unset");
    return { date, done, missed, skipped, pending, total: list.length - skipped, closed: Boolean(reviews.get(date)?.done?.at) };
  }
  function setReflection(date, reflection) {
    reviews.set(date, { ...reviews.get(date), reflection });
  }
  return { regular, goals, summary, project, review: date => reviews.get(date) || {}, setReflection, settings: json["day/options"] || {} };
}

export async function readDayModel(legacyAvailable = true, migrate = false, readActivity = () => [], statisticsAvailable = false, selected=dayDate()) {
  const settings = Promise.resolve(statisticsAvailable ? core.dump("statistics") : { json: {} });
  const [{ json, basis = {} }, legacy, activity, { json: statistics }] = await Promise.all([
    core.dump("hub", "day"),
    legacyAvailable ? core.dumpKeys("repetition", [legacyPlanKey]) : { json: {} },
    settings.then(({json}) => readActivity(json)),
    settings,
  ]);
  const plan = legacy.json[legacyPlanKey], today = dayDate();
  const model = dayModel(json, plan, activity, statistics);
  if (!migrate) return { ...model, basis };
  for (const goal of model.regular(today).filter(goal => goal.originalId && !goal.since)) {
    if (Object.keys(json).some(key => key.startsWith(`day/template/${goal.id}/`))) continue;
    const key = `day/template/${goal.id}/${today}`;
    const value = { v: 1, title: goal.title, days: goal.days, order: goal.order, originalId: goal.originalId,
      type: goal.type, rest: goal.rest, auto: goal.auto };
    basis[key] = await core.set("hub", key, value, basis[key] || {}) || {};
    json[key] = value;
  }
  const updated=dayModel(json,plan,activity,statistics);
  await updated.project([...new Set([today,selected])],true);
  return {...updated,basis};
}

export function timeOnDay(records, date, now = Date.now()) {
  const start = dateStart(date), end = dateStart(shiftDay(date, 1));
  const ranges = records.map(record => [Math.max(start, record.startedAt), Math.min(end, record.endedAt ?? now, now)])
    .filter(([from, to]) => to > from).sort(([a], [b]) => a - b);
  let covered = start, ms = 0;
  for (const [from, to] of ranges) {
    if (to > covered) ms += to - Math.max(from, covered);
    covered = Math.max(covered, to);
  }
  return ms;
}
