import { core } from "./core.js";
import { inboxMetricPrefix } from "./state.js";
import { dayModel, dayPrefix, legacyGoals, legacyPlanKey as planKey, shiftDay, timeOnDay } from "./my-day-data.js";

const dayMs = 86400000;
const recordPrefix = "localstorage/tb-record%2Fr-";
const repetitionKeys = [planKey, "localstorage/tb-log", "localstorage/tb-meta"];

export function affectsStatistics(app, keys) {
  if (app === "hub") return !keys?.length || keys.some(key => [dayPrefix, "inbox/", "deliveries/", inboxMetricPrefix].some(prefix => key.startsWith(prefix)));
  if (app === "calendar") return !keys?.length || keys.some(key => key.startsWith("events/"));
  if (app === "nine-lists") return !keys?.length || keys.some(key => key === "organization" || key.startsWith("records/") || key.startsWith("project-steps/"));
  if (app === "knowledge") return !keys?.length || keys.some(key => key.startsWith("notes/"));
  if (app === "books") return !keys?.length || keys.some(key => /^(books|evaluation|reading)\//.test(key));
  return app === "repetition" && (!keys?.length || keys.some(key => repetitionKeys.includes(key) || key === "localstorage/tb-records" || key.startsWith(recordPrefix)));
}

function reportDates(first, after, cap = 366) {
  const { validDate } = window.HubCalendar;
  if (!validDate(first) || !validDate(after)) throw new Error("Проверьте даты отчёта");
  const start = Date.parse(first), days = (Date.parse(after) - start) / dayMs;
  if (days < 1 || days > cap) throw new Error(`Выберите период до ${cap} дней`);
  return Array.from({ length: days }, (_, i) => new Date(start + i * dayMs).toISOString().slice(0, 10));
}

const readData = (builtIn, app, keys) => builtIn(app)
  ? (keys ? core.dumpKeys(app, keys) : core.dump(app)) : { json: {} };

// The card, goals and mosaic share one session-scoped read. Only full app
// requests need the complete timeline, including historical assignments.
let homeHistory, fullHistory;
const factsByTimeline = new WeakMap();

// Aggregate against local midnights. An open timer continues in the UI without
// a query every second. Future records expire the projection automatically.
export function homeTotals(rows, date, now = Date.now()) {
  const snapshot = factsByTimeline.get(rows);
  if (!snapshot || snapshot.date !== date) return null;
  const { facts } = snapshot;
  const today = new Map(Object.entries(facts.days[1]));
  const current = snapshot.current;
  if (current && now > facts.at) today.set(current.name,(today.get(current.name) || 0) + now - facts.at);
  const sum = values => [...values].reduce((a,b)=>a+b,0);
  return {current, previous:facts.previous, today, total:sum(today.values()), yesterday:sum(Object.values(facts.days[0]))};
}

function dayBounds(dates) {
  return [...dates, shiftDay(dates.at(-1),1)].map(date=>+new Date(date+"T00:00"));
}

async function nativeDays(builtIn, dates, settings, reviews, compare=false) {
  if (!core.historyReport || !builtIn("chronos")) return null;
  const bounds = dayBounds(dates);
  if (bounds[0] < 0 || !bounds.every(Number.isSafeInteger)) return null;
  const [{json:stats},{json:repetition}] = await Promise.all([settings,reviews]);
  const now = new Date();
  const M = window.HubStatisticsModel;
  const legacy = Object.fromEntries(Object.entries(stats).filter(([k])=>k.startsWith(M.legacyAssignments)));
  const allowed = ["blocks", ...diaryEntries([],repetition[planKey]).blocks.map(b => b.id)];
  const assignments = Object.create(null);
  for (const [k,v] of Object.entries(stats)) {
    if (k.startsWith("categories/") && typeof v === "string" && v.trim()) allowed.push(k.slice(11));
    if (k.startsWith(M.namedAssignments) && v && typeof v === "object") {
      for (const [name,id] of Object.entries(v)) if (M.activityKey(name) === k) assignments[name] = typeof id === "string" ? id : "";
    }
  }
  const previous = +new Date(shiftDay(dates[0],-dates.length)+"T00:00");
  let stop = bounds[0];
  if (+now < bounds.at(-1)) {
    const elapsed = bounds.slice(1).filter(t=>t<=+now).length;
    const through = new Date(previous);
    through.setDate(through.getDate()+elapsed);
    through.setHours(now.getHours(),now.getMinutes(),now.getSeconds(),now.getMilliseconds());
    stop = Math.min(stop,+through);
  }
  const {diary,diaryColumns} = diaryEntries(dates,repetition[planKey]);
  const chart = {allowed,assignments,legacy,details:compare,diary:{dates,diary,diaryColumns},previous:compare && previous < stop ? [previous,stop] : null};
  return (await core.historyReport(bounds,false,+now,chart)).facts;
}

export function invalidateHistory() { homeHistory = fullHistory = undefined; }
window.addEventListener("hub-records-written", ({detail:{ns}}) => {
  if (ns === "chronos") invalidateHistory();
});

export async function homeActivity(builtIn, settings = {}) {
  if (!builtIn("chronos")) return [];
  if (Object.keys(settings).some(k => k.startsWith("assignments/"))) return history(false);
  return history(true);
}

function history(home) {
  const now = Date.now();
  const since = home ? +new Date(shiftDay(localDate(new Date(now)), -1) + "T00:00") : 0;
  let cache = home ? homeHistory : fullHistory;
  if (!cache || since !== cache.since || now < cache.at || now >= cache.expires) {
    cache = {since, at:now, expires:Infinity};
    if (home) homeHistory = cache;
    else fullHistory = cache;
    cache.rows = loadHistory(cache).catch(error => { cache.expires = 0; throw error; });
  }
  return cache.rows;
}

export async function readChronosActivity(builtIn, includeTask = false) {
  if (!builtIn("chronos")) return [];
  const rows = await history(false);
  // Never send task references to sandboxes that did not have them before.
  return includeTask ? rows : rows.map(row => {
    if (!("taskId" in row)) return row;
    const copy = {...row};
    delete copy.taskId;
    return copy;
  });
}

async function loadHistory(cache) {
  const date = localDate(new Date(cache.at));
  let json, facts;
  if (cache.since && core.historyReport) {
    ({json,facts} = await core.historyReport(dayBounds([shiftDay(date,-1),date]),true,cache.at));
  } else if (core.homeHistory) {
    const [records, colors] = await Promise.all([core.homeHistory(0),core.dump("chronos","activity-colors")]);
    json = Object.assign(records.json, colors.json);
  } else ({json} = await core.dump("chronos"));
  if (cache !== (cache.since ? homeHistory : fullHistory)) throw Error("История изменилась во время чтения");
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
    for (const t of [startedAt, endedAt, record.openedAt]) {
      if (Number.isSafeInteger(t) && t > cache.at) cache.expires = Math.min(cache.expires, t);
    }
    entries.push({ id, name, startedAt, endedAt, color, timer: record.timer === true, openedAt: record.openedAt,
      seriesId: record.seriesId, bookId: record.bookId, ...(record.taskId ? {taskId: record.taskId} : {}) });
  }
  const rows = window.HubChronosTime.timeline(entries,cache.at);
  if (facts) factsByTimeline.set(rows,{date,facts,current:rows.find(r=>r.id===facts.current)});
  return rows;
}

export async function chronosTodayCard(builtIn, now = Date.now()) {
  const rows = await homeActivity(builtIn);
  const { duration } = window.HubStatisticsModel;
  const current = rows.find(row => row.endedAt === null);
  const date = localDate(new Date(now)), start = +new Date(`${date}T00:00`), end = +new Date(`${shiftDay(date, 1)}T00:00`);
  const summary = homeTotals(rows,date,now);
  let tracked = summary?.total || 0;
  if (!summary) for (const part of window.HubStatisticsModel.intervals(rows, start, end, now)) tracked += part.end - part.start;
  const earlier = summary ? summary.previous : current?.seriesId ? rows.filter(row => row.endedAt !== null && (row.id === current.seriesId || row.seriesId === current.seriesId))
    .reduce((ms, row) => ms + row.endedAt - row.startedAt, 0) : 0;
  return { main: current?.name || (tracked ? `Сегодня: ${duration(tracked)}` : "Таймер свободен"),
    note: current ? `${current.seriesId ? "Всего" : "Идёт"} ${duration(earlier + now - current.startedAt)}` : "",
    timer: current?.id ?? null, action: { label: "Открыть", open: "journal" } };
}

function calendarRange(builtIn, dates) {
  return builtIn("calendar") && core.dashboard
    ? core.dashboard("calendar",dates) : readData(builtIn,"calendar");
}

export async function statisticsReport(first, after, builtIn, state, withTopics = false) {
  const { validDate, occursOn, interval } = window.HubCalendar;
  const dates = reportDates(first, after), start = Date.parse(first);
  const read = (app, keys) => readData(builtIn, app, keys);
  const settings = read("statistics"), reviewData = read("repetition", repetitionKeys);
  const native = nativeDays(builtIn,dates,settings,reviewData,true);
  const [{ json: calendar, occurrences }, { json: repetition }, { json: lists }, { json: knowledge }, { json: day }, { json: books }, activity, { json: statistics }, facts] = await Promise.all([
    calendarRange(builtIn,dates), reviewData, read("nine-lists"),
    builtIn("knowledge") ? core.knowledgeNoteMetadata().then(json=>({json:Object.fromEntries(Object.entries(json).filter(([,n])=>
      !n.private && !n.hidden && !n.conflict && !n.purged && !n.purging))})) : { json: {} },
    core.dump("hub", "day"),
    read("books"), native.then(f=>f?.records ?? readChronosActivity(builtIn)), settings, native,
  ]);

  const plans = [];
  for (const [key, event] of Object.entries(calendar)) {
    if (!key.startsWith("events/") || !event || !validDate(event.date) || typeof event.title !== "string") continue;
    const match = interval({ time: event.time, endTime: event.endTime });
    const minutes = match ? match[1] - match[0] : null;
    const repeats = event.repeat && typeof event.repeat === "object";
    for (const date of occurrences?.[key] ?? (repeats ? dates : [event.date])) {
      if (date < first || date >= after || (!occurrences && !occursOn(event, date))) continue;
      plans.push({ date, title: event.title, note: typeof event.note === "string" ? event.note : "",
        time: match ? event.time : "", minutes, category: event.category });
    }
  }

  const plan = repetition[planKey];
  const series=core.reportSeries && await core.reportSeries(seriesInput(dates,lists,books,activity,repetition,withTopics,facts));
  const reviews = series?.reviews ?? dates.map(date => ({ date, answers: 0, remembered: 0, graded: 0, sessions: 0, seconds: 0 }));
  const log = repetition["localstorage/tb-log"];
  const questions = new Map(series?.questions);
  if (!series && Array.isArray(log)) for (const entry of log) {
    if (!Array.isArray(entry) || !Number.isInteger(entry[0])) continue;
    const day = reviews[entry[0] - start / dayMs];
    if (!day) continue;
    day.answers++;
    if (entry[2] === 0 || entry[2] === 1) {
      day.graded++;
      day.remembered += entry[2];
      if (!withTopics) continue;
      const count = questions.get(entry[1]) || { graded: 0, remembered: 0 };
      count.graded++;
      count.remembered += entry[2];
      questions.set(entry[1], count);
    }
  }
  const old = repetition["localstorage/tb-meta"]?.legacyByDay;
  if (!series) for (const day of reviews) {
    day.answers += positive(old?.[day.date]);
    day.sessions = positive(plan?.sessions?.[day.date]);
    day.seconds = positive(plan?.timed?.[day.date]);
  }
  const inbox = await inboxReport(dates, state, lists, knowledge);
  const myDay = dayModel(day, plan, activity, statistics);
  await myDay.project(dates,false,facts?.at);
  const diary = buildDiary(dates, plan, statistics, activity, facts);
  return { plans, reviews, ...(facts?.grouped && {chart:{records:facts.records,at:facts.at,days:facts.days,totals:facts.totals,comparison:facts.comparison,diary:diary.days}}), ...diaryEntries(dates, plan), inbox,
    studyDays: diary.days.map(row => ({
      date: row.date, minutes: row.cells.some((cell, index) => diary.columns[index].type === "blocks" && cell.text !== "—")
        ? row.study / 60000 : null,
      filled: row.cells.some(cell => cell.text !== "—"),
    })),
    goals: dates.map(date => myDay.summary(date)),
    ...(series ? {tasks:series.tasks,openTasks:series.openTasks} : taskReport(dates, lists)),
    ...(withTopics && { reviewTopics: questions.size ? await reviewTopics(questions) : [] }),
    books: series?.books ?? bookReport(dates, books, activity,facts?.trackedBooks),
    available: { lists: builtIn("nine-lists"), knowledge: builtIn("knowledge") },
    creations: creationReport(inbox.days, lists, knowledge, state.inboxMetrics) };
}

// Merge the original array with later per-record writes and tombstones, as in
// Repetition.loadRecords. Only aggregated counts leave the host.
async function reviewTopics(questions) {
  const { json } = await core.dump("repetition", "localstorage");
  const unpack = value => {
    if (typeof value !== "string") return value;
    try { return JSON.parse(value); } catch { return null; }
  };
  const legacy = unpack(json["localstorage/tb-records"]);
  const records = new Map();
  const path = id => recordPrefix + encodeURIComponent(encodeURIComponent(id));
  if (Array.isArray(legacy)) legacy.forEach((row,i) => {
    if (row) records.set(path(row.id || "legacy-"+i), row);
  });
  for (const [key, value] of Object.entries(json)) {
    if (!key.startsWith(recordPrefix)) continue;
    const item = unpack(value);
    if (item?.deleted) records.delete(key);
    else if (item?.record?.id && key === path(item.record.id)) records.set(key, item.record);
  }
  const totals = new Map();
  function add(topic, count) {
    const row = totals.get(topic) || { topic, graded: 0, remembered: 0 };
    row.graded += count.graded;
    row.remembered += count.remembered;
    totals.set(topic,row);
  }
  for (const { topics, questions: cards } of records.values()) {
    if (!Array.isArray(cards)) continue;
    const topic = Array.isArray(topics) && topics.find(t=>typeof t==="string" && t.trim());
    for (const card of cards) {
      if (!card?.id || !questions.has(card.id)) continue;
      add(topic ? topic.trim() : null, questions.get(card.id));
      questions.delete(card.id);
    }
  }
  for (const count of questions.values()) add(null,count);
  return [...totals.values()];
}

function seriesInput(dates,lists,store,activity,repetition,topics,facts) {
  const civil=value=>{
    const d=new Date(value??NaN);
    return Number.isFinite(+d)?localDate(d):null;
  };
  const tasks=listRecords(lists).map(r=>{
    const link=r.projectStep,step=link && lists[`project-steps/${link.projectId}/${link.stepId}`];
    const linked=step && !step.deleted && step.id===link.stepId && step.projectId===link.projectId;
    const end=linked?step.completedAt:r.completedAt;
    return {created:civil(r.created),completed:civil(end),elapsed:new Date(end??NaN)-new Date(r.created??NaN),
      done:linked?!!step.completed:r.list==="done"||!!end,list:r.list==="done"?r.completedFrom?.list||"backlog":r.list};
  });
  const steps=Object.entries(lists).filter(([k])=>k.startsWith("project-steps/")).map(([,s])=>civil(s?.completedAt));
  const books=[],reading=[];
  for(const [k,b] of Object.entries(store)){
    if(b?.v===1 && k==="books/"+b.id){
      const {id,status,finished,genres,pages,wordsPerPage}=b;
      books.push({id,status,finished,genres,pages,wordsPerPage,evaluation:store["evaluation/"+id]});
    } else if(k.startsWith("reading/")) reading.push([k.split("/")[1],b?.finished,b?.minutes]);
  }
  const plan=repetition[planKey];
  return {dates,bounds:dayBounds(dates),today:localDate(new Date()),tasks,steps,books,reading,trackedBooks:facts?.trackedBooks,
    intervals:activity.filter(r=>r.bookId).map(r=>[r.bookId,r.startedAt,r.endedAt]),
    log:repetition["localstorage/tb-log"],legacy:repetition["localstorage/tb-meta"]?.legacyByDay,
    sessions:plan?.sessions,timed:plan?.timed,topics};
}

function bookReport(dates, store, activity,trackedBooks=[]) {
  const days = new Map(dates.map(date => [date, { date, read: null, minutes: null, difficulty: null, value: null,
    pairedDifficulty: null, pairedValue: null, genres: Object.create(null) }]));
  const bookIds = new Set();
  const add = (day, key, value) => { if (day && Number.isFinite(value)) day[key] = (day[key] ?? 0) + value; };
  for (const [key, book] of Object.entries(store)) {
    if (!key.startsWith("books/") || key !== `books/${book?.id}` || book?.v !== 1) continue;
    bookIds.add(book.id);
    if (book.status !== "read") continue;
    const day = days.get(book.finished);
    if (!day) continue;
    add(day, "read", 1);
    const genres = Array.isArray(book.genres) ? book.genres.filter(genre => typeof genre === "string" && genre.trim() && genre.length <= 60) : [];
    for (const genre of new Set(genres.length ? genres : ["Без жанра"])) {
      day.genres[genre] = (day.genres[genre] ?? 0) + 1;
    }
    const scale = values => Object.fromEntries(Object.entries(values || {}).filter(([, value]) => Number.isInteger(value) && value >= 1 && value <= 5));
    const score = window.HubBookScore(scale(store[`evaluation/${book.id}`]), book.pages, book.wordsPerPage);
    add(day, "difficulty", score.difficulty?.index);
    add(day, "value", score.value?.index);
    if (score.difficulty && score.value) {
      add(day, "pairedDifficulty", score.difficulty.index);
      add(day, "pairedValue", score.value.index);
    }
  }
  const tracked = new Set(trackedBooks.filter(id=>bookIds.has(id)));
  for (const row of activity) if (bookIds.has(row.bookId) && row.endedAt != null) tracked.add(row.bookId);
  for (const [key, reading] of Object.entries(store)) if (key.startsWith("reading/")) {
    const book = key.split("/")[1];
    if (bookIds.has(book) && !tracked.has(book)) add(days.get(reading?.finished), "minutes", reading?.minutes);
  }
  const intervals = activity.filter(row => tracked.has(row.bookId) && row.endedAt != null)
    .sort((a, b) => a.startedAt - b.startedAt);
  for (const [date, day] of days) {
    const begin = +new Date(date + "T00:00"), end = +new Date(shiftDay(date, 1) + "T00:00");
    let tail = begin;
    for (const row of intervals) {
      const start = Math.max(row.startedAt, tail), finish = Math.min(row.endedAt, end);
      if (finish <= start) continue;
      add(day, "minutes", (finish - start) / 60000);
      tail = finish;
    }
  }
  return [...days.values()];
}

function listRecords(lists) {
  const placements = lists.organization?.placements;
  return Object.entries(lists).flatMap(([key, record]) => {
    if (!record?.id || key !== `records/${record.id}` || record.trashedAt || ["incubating","archived"].includes(record.list)) return [];
    const placement = placements?.[record.id];
    if (!placement || (placement.recordRevision ?? null) !== (record.placementRevision ?? null)) return [record];
    // Moving a completed item back to an active list clears its completion
    // even if the placement JSON omits the optional completion fields.
    return [{ ...record, list:placement.list, completedAt:placement.completedAt, completedFrom:placement.completedFrom }];
  });
}

function taskReport(dates, lists) {
  const days = new Map(dates.map(date => [date, { date, created: 0, completed: 0, steps: 0, leadTimes: [] }]));
  const lookup = value => {
    const d = new Date(value ?? NaN);
    return Number.isFinite(+d) ? days.get(localDate(d)) : null;
  };
  const today = localDate(new Date());
  const openTasks = { date: today, count: 0, age: [0,0,0,0,0], lists: { backlog:0, projects:0, waiting:0, someday:0 } };
  for (const record of listRecords(lists)) {
    const link = record.projectStep;
    const step = link && lists[`project-steps/${link.projectId}/${link.stepId}`];
    const linked = step && !step.deleted && step.id===link.stepId && step.projectId===link.projectId;
    const done = linked ? step.completed : record.list==="done" || !!record.completedAt;
    const completedAt = linked ? step.completedAt : record.completedAt;
    const created = lookup(record.created), completed = done && lookup(completedAt);
    const list = record.list==="done" ? record.completedFrom?.list || "backlog" : record.list;
    if (!done && Object.hasOwn(openTasks.lists, list)) {
      const start = new Date(record.created ?? NaN);
      const age = Number.isFinite(+start) ? (Date.parse(today)-Date.parse(localDate(start)))/dayMs : NaN;
      openTasks.count++;
      openTasks.lists[list]++;
      openTasks.age[!(age>=0) ? 4 : age<=7 ? 0 : age<=14 ? 1 : age<=30 ? 2 : 3]++;
    }
    if (created) created.created++;
    if (completed) {
      completed.completed++;
      const daysToComplete = (new Date(completedAt) - new Date(record.created ?? NaN)) / dayMs;
      if (Number.isFinite(daysToComplete) && daysToComplete >= 0) completed.leadTimes.push(daysToComplete);
    }
  }
  for (const [key, record] of Object.entries(lists)) if (key.startsWith("project-steps/")) {
    const day = lookup(record?.completedAt);
    if (day) day.steps++;
  }
  return { tasks:[...days.values()], openTasks };
}

export async function dayReviewSources(date, builtIn) {
  const next = shiftDay(date, 1);
  const [{ json: lists }, { json: calendar }, records] = await Promise.all([
    readData(builtIn, "nine-lists"), calendarRange(builtIn,[next]), readChronosActivity(builtIn),
  ]);
  const { occursOn } = window.HubCalendar;
  const all = listRecords(lists), title = record => record.text || record.title || "Без названия";
  const tasks = all.filter(record => record.list === "backlog");
  const projects = all.filter(record => record.list === "projects");
  const openSteps = new Set(Object.entries(lists).flatMap(([key, row]) =>
    key.startsWith("project-steps/") && row?.projectId && !row.completedAt ? [row.projectId] : []));
  const start = +new Date(date + "T00:00"), end = +new Date(next + "T00:00");
  const tracked = records.filter(record => record.startedAt < end && (record.endedAt ?? Date.now()) > start);
  const duration = window.HubStatisticsModel.duration;
  const sessions = new Map();
  for (const record of tracked) {
    const group = sessions.get(record.name) || [];
    group.push(record);
    sessions.set(record.name, group);
  }
  return {
    totalTasks: tasks.length,
    lists: tasks.slice(0, 12).map(record => ({ title: title(record) })),
    projects: projects.map(record => ({ title: title(record), detail: openSteps.has(record.id) ? "Есть следующий шаг" : "Проверьте следующий шаг" })),
    chronos: [...sessions].map(([title, entries]) => ({ title, detail: duration(timeOnDay(entries, date)) })),
    calendar: Object.entries(calendar).filter(([key, event]) => key.startsWith("events/") && event?.date && occursOn(event, next) && event.time)
      .sort(([, a], [, b]) => a.time.localeCompare(b.time)).map(([, event]) => ({ title: event.title, detail: event.time })),
    ms: timeOnDay(records, date),
    completed: taskReport([date], lists).tasks[0].completed,
  };
}

function creationReport(inboxDays, lists, knowledge, metrics) {
  const days = new Map(inboxDays.map(({ date, added }) => [date, { date, thoughts: added, listNotes: 0, knowledgeNotes: 0, knowledgeEdited: 0 }]));
  const noteTransfers = new Map();
  for (const metric of metrics.values()) {
    if (metric.appId !== "nine-lists" || metric.type !== "notes" || !metric.movedAt) continue;
    const previous = noteTransfers.get(metric.itemId);
    if (!previous || metric.movedAt < previous) noteTransfers.set(metric.itemId, metric.movedAt);
  }
  const increment = (value, field) => {
    const created = new Date(value ?? NaN);
    if (!Number.isFinite(+created) || +created < 1) return;
    const day = days.get(typeof value==="string" && /^\d{4}-\d\d-\d\d$/.test(value) ? value : localDate(created));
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
    if (typeof note?.id === "string" && key === `notes/${note.id}`) {
      increment(note.createdAt, "knowledgeNotes");
      if (note.updatedAt!=null && note.createdAt!=null && new Date(note.updatedAt)>new Date(note.createdAt)) increment(note.updatedAt, "knowledgeEdited");
    }
  }
  return [...days.values()];
}

function diaryEntries(dates, plan) {
  const acts = Array.isArray(plan?.acts) ? plan.acts.filter(a =>
    typeof a?.name === "string" && typeof a.id === "string" && ["check", "minutes", "blocks", "choice"].includes(a.type)) : legacyGoals;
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

export async function chronosCategories(builtIn, first, after, includeTask = false) {
  const settings = Promise.resolve(readData(builtIn, "statistics"));
  const dates = first && after ? reportDates(first, after, 31) : [];
  const native = !includeTask && core.categoryRange && dates.length <= 7 && builtIn("chronos");
  const [{ json }, { json: repetition }, records] = await Promise.all([
    settings, readData(builtIn, "repetition", [planKey]),
    includeTask ? settings.then(({json}) => homeActivity(builtIn, json)) : native ? [] : readChronosActivity(builtIn),
  ]);
  const { blocks, diary } = diaryEntries(dates, repetition[planKey]);
  const manual = Object.create(null);
  for (const entry of diary) if (entry.type === "blocks") manual[entry.id] = (manual[entry.id] || 0) + entry.minutes * 60000;
  const prefs = Object.fromEntries(Object.entries(json).filter(([key]) => /^(categories|category-display|activity-categories|assignments)\//.test(key)));
  if (native && dates.length) {
    const allowed = ["blocks","unassigned",...blocks.map(b=>b.id)];
    for (const [k,v] of Object.entries(prefs)) if (k.startsWith("categories/") && typeof v === "string" && v.trim()) allowed.push(k.slice(11));
    const grouped = await core.categoryRange(dayBounds(dates),prefs,allowed);
    return {records,blocks,manual,grouped,settings:Object.fromEntries(Object.entries(prefs).filter(([k])=>/^(categories|category-display)\//.test(k)))};
  }
  return {records,blocks,manual,settings:prefs};
}

export async function statisticsDiary(first, after, builtIn) {
  const dates = reportDates(first, after, 31);
  const reviewData = readData(builtIn, "repetition", [planKey]), settings = readData(builtIn, "statistics");
  const [{ json: repetition }, { json: statistics }, facts] = await Promise.all([
    reviewData, settings, nativeDays(builtIn,dates,settings,reviewData),
  ]);
  const records = !facts ? await readChronosActivity(builtIn) : [];
  return buildDiary(dates, repetition[planKey], statistics, records, facts);
}

function buildDiary(dates, plan, statistics, records, facts) {
  const { diary, diaryColumns, blocks, diarySince } = diaryEntries(dates, plan);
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
  if (facts) {
    for (const [name,at] of Object.entries(facts.oldest)) {
      if (!studyColumns.has(facts.grouped ? name : categoryFor(activityName(name)))) continue;
      const date = localDate(new Date(at));
      if (!oldest || date < oldest) oldest = date;
    }
    if (facts.diary) {
      for (const row of facts.diary) for (const cell of row.cells) cell.text ??= window.HubStatisticsModel.duration(cell.ms);
      return {columns:diaryColumns,days:facts.diary,oldest};
    }
    for (const [i,day] of days.entries()) {
      for (const [name,ms] of Object.entries(facts.days[i])) {
        const category = facts.grouped ? name : categoryFor(activityName(name));
        if (studyColumns.has(category)) day.tracked.set(category,(day.tracked.get(category)||0)+ms);
      }
    }
    return { columns:diaryColumns, days:diaryDays(days,diary,diaryColumns,now), oldest };
  }
  for (const { record, start, end } of window.HubStatisticsModel.intervals(records, 0, now, now)) {
    if (start >= end) continue;
    const category = categoryFor(activityName(record.name));
    if (!studyColumns.has(category) || record.startedAt >= now) continue;
    const date = localDate(new Date(record.startedAt));
    if (!oldest || date < oldest) oldest = date;
    if (end <= days[0].start || start >= days.at(-1).end) continue;
    for (const day of days) {
      const ms = Math.min(day.end, end) - Math.max(day.start, start);
      if (ms > 0) day.tracked.set(category, (day.tracked.get(category) || 0) + ms);
    }
  }
  return { columns: diaryColumns, days: diaryDays(days, diary, diaryColumns, now), oldest };
}

function localDate(date) {
  const pad = number => String(number).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

async function inboxReport(dates, state, lists, knowledge) {
  const { items, trashItems, deliveries, inboxMetrics } = state;
  const now = Date.now(), handled = new Map();
  function mark(id, iso) {
    const time = Date.parse(iso);
    if (Number.isFinite(time) && time <= now) handled.set(id, Math.min(time, handled.get(id) ?? Infinity));
  }
  const days = new Map(dates.map(date => [date, { date, added: 0, moved: 0, trashed: 0, eligible: 0, quick: 0 }]));
  const dayFor = iso => {
    const date = new Date(Date.parse(iso));
    if (!Number.isFinite(+date)) return undefined;
    return days.get(localDate(date));
  };
  const captures = new Map(), trash = new Map(), destinations = new Map(), destinationDays = new Map();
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
    mark(item.id, item.trashedAt);
    if (item.trashedAt) trash.set(`${item.id}/${item.trashedAt}`, item.trashedAt);
  }
  const moved=[];
  for (const metric of inboxMetrics.values()) {
    if (typeof metric.itemId !== "string") continue;
    mark(metric.itemId, metric.trashedAt);
    mark(metric.itemId, metric.movedAt);
    if (metric.capturedAt) captures.set(metric.itemId, metric.capturedAt);
    if (metric.trashedAt) trash.set(`${metric.itemId}/${metric.trashedAt}`, metric.trashedAt);
    const day = dayFor(metric.movedAt);
    if (!day || typeof metric.appId !== "string" || typeof metric.type !== "string") continue;
    if (core.reportSeries) { moved.push([day.date,metric.appId,metric.type,metric.target]); continue; }
    const key = JSON.stringify([metric.appId, metric.type]);
    const title = typeof metric.target === "string" && metric.target ? metric.target : metric.appId;
    if (!destinations.has(key)) destinations.set(key, { appId: metric.appId, type: metric.type, title, count: 0 });
    destinations.get(key).count++;
    const dailyKey = JSON.stringify([day.date, key]);
    if (!destinationDays.has(dailyKey)) destinationDays.set(dailyKey, { date: day.date, title, count: 0 });
    destinationDays.get(dailyKey).count++;
    day.moved++;
  }
  if (core.reportSeries) {
    const report=await core.reportSeries({kind:"inbox",dates,now,moved,
      captures:[...captures].map(([id,t])=>[dayFor(t)?.date,Date.parse(t),handled.get(id)]),
      trash:[...trash.values()].map(t=>dayFor(t)?.date),open:state.openItems().map(item=>Date.parse(item.created))});
    report.destinations.sort((a,b)=>b.count-a.count || a.title.localeCompare(b.title,"ru"));
    return report;
  }
  for (const [id, capturedAt] of captures) {
    const day = dayFor(capturedAt);
    if (!day) continue;
    day.added++;
    const created = Date.parse(capturedAt);
    if (created + dayMs > now) continue;
    day.eligible++;
    const first = handled.get(id);
    if (first >= created && first <= created + dayMs) day.quick++;
  }
  for (const trashedAt of trash.values()) {
    const day = dayFor(trashedAt);
    if (day) day.trashed++;
  }
  const open = state.openItems();
  let oldest = now;
  for (const item of open) {
    const time = Date.parse(item.created);
    if (Number.isFinite(time)) oldest = Math.min(oldest, time);
  }
  return { open: open.length, oldestHours: open.length ? Math.floor((now - oldest) / 3600000) : null,
    days: [...days.values()], destinationDays: [...destinationDays.values()],
    destinations: [...destinations.values()].sort((a, b) => b.count - a.count || a.title.localeCompare(b.title, "ru")) };
}

function positive(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}
