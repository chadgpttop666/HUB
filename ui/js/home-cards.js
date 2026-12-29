import { dayDate, shiftDay } from "./my-day-data.js";

const plural = (n, labels) => window.HubUI.plural(n, labels);
const parse = value => {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return null; }
};

// Same precedence as loadRecords: the old array is a base for edits and tombstones.
export function repetitionCard(json, now = Date.now()) {
  const today = dayDate(new Date(now - 4 * 3600000));
  const meta = parse(json["localstorage/tb-meta"]) || {};
  const settings = meta.settings || {};
  const log = parse(json["localstorage/tb-log"]) || [];
  const records = new Map(), prefix = "localstorage/tb-record%2Fr-";
  const path = id => prefix + encodeURIComponent(encodeURIComponent(id));
  const legacy = parse(json["localstorage/tb-records"]);
  if (Array.isArray(legacy)) legacy.forEach((r,i) => { if (r) records.set(path(r.id || "legacy-"+i), r); });
  for (const [k,v] of Object.entries(json)) {
    if (!k.startsWith(prefix)) continue;
    const item = parse(v);
    if (item?.deleted) records.delete(k);
    else if (item?.record && path(item.record.id) === k) records.set(k,item.record);
  }
  const weights = settings.fsrsW;
  const decay = -(Array.isArray(weights) && weights.length === 21 && weights.every(Number.isFinite) ? weights[20] : 0.1542);
  const factor = Math.pow(.9, 1 / decay) - 1;
  const topics = settings.mode !== "questions";
  let active = false;
  function due(day) {
    let count = 0;
    for (const r of records.values()) {
      const questions = r.questions?.filter(q => !q.bad);
      if (!questions?.length) continue;
      active = true;
      if (r.snooze > day) continue;
      if (!topics) count += questions.filter(q => q.s == null || !q.due || q.due <= day).length;
      else if (questions.some(q => q.s == null) || questions.reduce((sum,q) => {
        const elapsed = Math.max(0, (Date.parse(day) - Date.parse(q.last)) / 86400000);
        return sum + Math.pow(1 + factor * elapsed / q.s, decay);
      },0) / questions.length <= (r.retention || settings.retention || .9) + 1e-9) count++;
    }
    return count;
  }
  const n = due(today);
  const days = new Set(log.map(row => row[0]));
  for (const [date,count] of Object.entries(meta.legacyByDay || {})) if (count) days.add(Date.parse(date)/86400000);
  let d = Date.parse(today)/86400000, streak = 0;
  if (!days.has(d)) d--;
  while (days.has(d--)) streak++;
  return reviewHeader({active,topics,count:records.size,due:[n,n ? 0 : due(shiftDay(today,1))],
    total:log.length, remembered:log.filter(row => row[2] === 1).length, streak});
}

export function reviewHeader({active,topics,count,due:[n,tomorrow],streak,total,remembered}) {
  const labels = topics ? ["тема","темы","тем"] : ["вопрос","вопроса","вопросов"];
  if (!active) return {main:count ? "Нет вопросов к повторению" : "База пуста",
    note:count ? "записей в базе: "+count : "добавьте первую запись", action:{label:"Открыть",open:"base"}};
  if (!n) {
    return {main:"Всё повторено",note:tomorrow ? "завтра — "+plural(tomorrow,labels) : "завтра ничего",done:true};
  }
  const percent = Math.round(100 * remembered / (total || 1));
  return {main:plural(n,labels)+" к повторению",
    note:streak ? `серия ${streak} дн. · помню ${percent}%` : total ? `помню ${percent}%` : "первая сессия",
    action:{label:"Начать",open:"rep"}};
}

function nextOccasion(rows, date) {
  const dates = [];
  for (const row of rows) {
    if (row.v !== 1 || !row.title || !row.month || !row.day) continue;
    const first = row.repeat === "once" ? row.year : Math.max(Number(date.slice(0,4)),row.year || 1);
    for (const year of row.repeat === "once" ? [first] : [first,first+1]) {
      const day = new Date(year,row.month-1,row.day,12);
      if (day.getDate() !== row.day && row.leap !== "mar1") day.setDate(day.getDate()-1);
      if (dayDate(day) >= date) { dates.push({day,title:row.title}); break; }
    }
  }
  const next = dates.sort((a,b) => a.day-b.day || a.title.localeCompare(b.title,"ru"))[0];
  return next ? " · "+next.day.toLocaleDateString("ru",{day:"numeric",month:"short"})+" — "+next.title : "";
}

export function header(id, json) {
  const rows = prefix => Object.entries(json).filter(([k,v])=>v && k.startsWith(prefix+"/")).map(([,v])=>v);
  if (id === "books") {
    const books = rows("books"), read = books.filter(b=>b.status==="read").length;
    return {main:plural(books.length,["книга","книги","книг"]),note:read ? "прочитано: "+read : "",
      action:{label:"Библиотека",open:"book"}};
  }
  if (id === "challenges") {
    const active = rows("attempts").filter(a=>!a.finishedAt).sort((a,b)=>a.endsAt-b.endsAt || a.startedAt-b.startedAt);
    const running = active.filter(a=>a.endsAt>Date.now()), pending = active.length-running.length;
    const plans = rows("challenges").filter(t=>!active.some(a=>a.challengeId===t.id) && (!t.launched || t.scheduledStart));
    const first = running[0];
    return {main:"Активных · "+running.length,note:pending ? "Подвести итог · "+pending : first ?
      first.snapshot.title+" · "+new Date(first.endsAt).toLocaleString("ru-RU",{day:"numeric",month:"short",year:"numeric",hour:"2-digit",minute:"2-digit",timeZone:first.timeZone}) :
      "В планах · "+plans.length,action:{label:"К ленте",open:"feed"}};
  }
  if (id === "calendar") {
    const today = dayDate(), now = new Date().toTimeString().slice(0,5);
    const events = rows("events");
    const on = day => events.filter(e=>window.HubCalendar.occursOn(e,day)).sort((a,b)=>(a.time||"99").localeCompare(b.time||"99"));
    const day = on(today), next = day.find(e=>!e.time || (e.endTime || e.time)>=now), tomorrow = on(shiftDay(today,1))[0];
    const later = tomorrow ? "завтра — "+tomorrow.title.toLowerCase()+(tomorrow.time ? " в "+tomorrow.time : "") : "завтра ничего";
    const note = nextOccasion(rows("occasions"),today);
    return day.length ? {main:plural(day.length,["событие сегодня","события сегодня","событий сегодня"]),
      note:(next ? "ближайшее: "+(next.time ? next.time+" " : "")+next.title.toLowerCase() : "на сегодня всё · "+later)+note,
      action:{label:"Открыть",open:"today"}} : {main:"Сегодня событий нет",note:later+note,done:true};
  }
}
