"use strict";

const pad = n => String(n).padStart(2, "0");
const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseIso = s => new Date(s + "T12:00:00");
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const today = () => iso(new Date());
const monday = d => addDays(d, -(d.getDay() + 6) % 7);
const hm = d => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const validDate = d => typeof d === "string" && /^[2][0-9]{3}-[0-9]{2}-[0-9]{2}$/.test(d) && Number.isFinite(+parseIso(d)) && iso(parseIso(d)) === d;
const validTime = t => typeof t === "string" && /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(t);
const mins = t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
const stamp = (d, t) => {
  const instant = new Date(d + "T" + t + ":00");
  return iso(instant) === d && hm(instant) === t ? +instant : NaN;
};
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const levels = { silent: "Тихое", normal: "Обычное", alarm: "Будильник" };
const colors = { study: "Учёба", work: "Работа", personal: "Личное" };
const repeatKinds = { daily: "Каждый день", weekdays: "По будням", weekly: "Каждую неделю", monthly: "Каждый месяц", yearly: "Каждый год" };
const validColor = color => typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color);

function occursOn(event, date) {
  const { repeat } = event;
  if (!repeat) return event.date === date;
  if (date < event.date || (repeat.until && date > repeat.until) || repeat.skip?.includes(date)) return false;
  const day = parseIso(date), weekday = day.getDay();
  switch (repeat.kind) {
    case "daily": return true;
    case "weekdays": return weekday >= 1 && weekday <= 5;
    case "weekly": return weekday === parseIso(event.date).getDay();
    case "monthly": return date.slice(8) === event.date.slice(8);
    case "yearly": return date.slice(5) === event.date.slice(5);
    default: return event.date === date;
  }
}

const MONTHS = ["январ", "феврал", "март", "апрел", "ма", "июн", "июл", "август", "сентябр", "октябр", "ноябр", "декабр"];
const WEEK = { "понедельник": 1, "вторник": 2, "сред": 3, "четверг": 4, "пятниц": 5, "суббот": 6, "воскресень": 0 };
function parseText(text, base = new Date()) {
  let t = " " + text.replace(/(^|\s)#[\p{L}\p{N}_-]+/gu, " ") + " ", date = null, time = "";
  const take = re => { const m = t.match(re); if (m) t = t.replace(m[0], " "); return m; };
  let m;
  // время: «16:00», «в 16.30», «в 9»; «12.01» без «в» — это дата
  if ((m = take(/\s(?:в\s)?(\d{1,2}):(\d{2})(?=\s)/)) || (m = take(/\sв\s(\d{1,2})\.(\d{2})(?=\s)/))) time = `${pad(+m[1])}:${m[2]}`;
  else if ((m = take(/\sв\s(\d{1,2})(?:\s?ч(?:ас(?:а|ов)?)?)?(?=\s)/))) time = `${pad(+m[1])}:00`;
  if (take(/\sпослезавтра(?=\s)/i)) date = addDays(base, 2);
  else if (take(/\sзавтра(?=\s)/i)) date = addDays(base, 1);
  else if (take(/\sсегодня(?=\s)/i)) date = new Date(base);
  else if ((m = take(/\s(\d{1,2})\.(\d{1,2})(?:\.(\d{2,4}))?(?=\s)/))) {
    date = new Date(m[3] ? (+m[3] < 100 ? 2000 + +m[3] : +m[3]) : base.getFullYear(), +m[2] - 1, +m[1]);
    if (!m[3] && date < addDays(base, -1)) date.setFullYear(date.getFullYear() + 1);   // «12.01» в ноябре — следующий январь
  }
  else if ((m = take(/\s(\d{1,2})\s([а-яё]+)(?=\s)/i)) && MONTHS.some(x => m[2].toLowerCase().startsWith(x))) {
    const mon = MONTHS.findIndex(x => m[2].toLowerCase().startsWith(x));
    date = new Date(base.getFullYear(), mon, +m[1]);
    if (date < addDays(base, -1)) date.setFullYear(date.getFullYear() + 1);
  } else if (m) { t = t + " " + m[0]; }   // «5 яблок» — не дата, вернуть в текст
  if (!date) for (const [w, n] of Object.entries(WEEK)) {
    const re = new RegExp(`\\s(?:в|во)\\s${w}[а-яё]*(?=\\s)`, "i");
    if (take(re)) { const d = new Date(base); d.setDate(d.getDate() + ((n - d.getDay() + 7) % 7 || 7)); date = d; break; }
  }
  const title = t.replace(/\s+/g, " ").trim().replace(/^[,.—-]\s*/, "");
  return { title: title ? cap(title) : "Событие", date: date ? iso(date) : null, time };
}


function normalize(raw) {
  const e = {
    title: typeof raw.title === "string" ? raw.title.trim() : "",
    date: raw.date ?? "",
    time: raw.time ?? "",
    endTime: raw.endTime ?? "",
    note: typeof raw.note === "string" ? raw.note.trim() : "",
    category: raw.category ?? "personal",
  };
  if (!e.title || e.title.length > 180 || e.note.length > 4000) throw Error("Укажите название до 180 знаков и заметку до 4000 знаков");
  if (e.date && !validDate(e.date)) throw Error("Уточните дату");
  if (e.time && !validTime(e.time)) throw Error("Уточните время начала");
  if (e.date && e.time && !Number.isFinite(stamp(e.date, e.time))) throw Error("Это время отсутствует в часовом поясе");
  const finishDate = e.date && e.endTime < e.time ? iso(addDays(parseIso(e.date),1)) : e.date;
  if (e.endTime && (!validTime(e.endTime) || !e.time || e.endTime === e.time || (e.date && !Number.isFinite(stamp(finishDate, e.endTime))))) {
    throw Error("Проверьте время окончания. Оно должно отличаться от начала");
  }
  if (!Object.hasOwn(colors, e.category)) throw Error("Укажите категорию study, work или personal");
  if (raw.color) {
    if (!validColor(raw.color)) throw Error("Выберите цвет занятия");
    e.color = raw.color.toLowerCase();
  }
  if (raw.repeat) {
    const { kind, until = "", skip = [], timeZone = zone } = raw.repeat;
    if (!e.date || !Object.hasOwn(repeatKinds, kind)) throw Error("Укажите дату начала и правило повтора");
    if (until && (!validDate(until) || until < e.date)) throw Error("Дата окончания должна быть не раньше начала");
    if (typeof timeZone !== "string" || timeZone.length > 64 || !Array.isArray(skip) || !skip.every(validDate)) throw Error("Проверьте параметры повтора");
    e.repeat = { kind, ...(until ? { until } : {}), timeZone, ...(skip.length ? { skip: [...new Set(skip)] } : {}) };
  }
  if (raw.reminder != null) {
    const { kind, minutes } = raw.reminder;
    if (!Object.hasOwn(levels, kind) || !Number.isInteger(minutes) || minutes < 0 || minutes > 10080) throw Error("Проверьте уровень и время напоминания");
    if (!e.date || !e.time) throw Error("Для напоминания нужны дата и время");
    e.reminder = { kind, minutes, at: stamp(e.date, e.time) - minutes * 60000 };
  }
  return e;
}

function interval(e) {
  if (e.displayInterval) return e.displayInterval;
  if (!validTime(e.time)) return null;
  const start = mins(e.time);
  const end = validTime(e.endTime) ? mins(e.endTime) : Math.min(1440, start + 30);
  return [start, end < start ? end + 1440 : end];
}

function combinedPlan(event, date, now) {
  const day = iso(now);
  const slot = interval(event);
  if (!slot) return date < day ? null : event;
  if (date > day) return event;
  if (date < day && iso(addDays(parseIso(date),1)) !== day) return null;
  const minute = (date < day ? 1440 : 0) + mins(hm(now)) + now.getSeconds() / 60;
  if (slot[1] <= minute) return null;
  return slot[0] < minute ? { ...event, displayInterval: [minute, slot[1]] } : event;
}

// Display coordinates are wall-clock minutes from the chosen local hour.
// Keep actual dates and occurrence IDs independent from these coordinates.
function screenDate(date, time, hour) {
  return hour && validTime(time) && mins(time) < hour * 60 ? iso(addDays(parseIso(date), -1)) : date;
}

function displayDay(date, hour, layer, now, byDay, entries) {
  const offset = hour * 60;
  const rows = [];
  if (layer !== "fact") {
    for (let i = -1; i <= (hour ? 1 : 0); i++) {
      const actual = iso(addDays(parseIso(date), i));
      for (const raw of byDay(actual)) {
        const e = layer === "both" ? combinedPlan(raw, actual, now) : raw;
        if (!e) continue;
        const slot = interval(e);
        if (!slot) { if (!i) rows.push(e); continue; }
        const shift = i * 1440 - offset;
        const start = Math.max(0, slot[0] + shift), end = Math.min(1440, slot[1] + shift);
        if (start < end) rows.push({...e, displayInterval: [start, end]});
      }
    }
  }
  if (layer !== "plan") rows.push(...activityForDay(entries, date, +now, hour));
  return rows.sort((a,b) => (interval(a)?.[0] ?? 1440) - (interval(b)?.[0] ?? 1440));
}

function activityForDay(entries, date, now, hour = 0) {
  const day = parseIso(date), next = addDays(day, 1);
  const dayStart = day.setHours(hour, 0, 0, 0), dayEnd = next.setHours(hour, 0, 0, 0);
  const minute = time => {
    const d = new Date(time);
    return (iso(d) === date ? 0 : 1440) + (d.getHours() - hour) * 60 + d.getMinutes() + d.getSeconds() / 60;
  };
  return entries.flatMap(entry => {
    const start = Math.max(entry.startedAt, dayStart), end = Math.min(entry.endedAt ?? now, dayEnd, now);
    if (end <= start) return [];
    const first = start === dayStart ? 0 : minute(start), last = end === dayEnd ? 1440 : minute(end);
    return [{
      factId: entry.id, title: entry.name, category: "personal", date: iso(new Date(start)), color: entry.color,
      time: hm(new Date(start)), endTime: !hour && end === dayEnd ? "24:00" : hm(new Date(end)),
      live: entry.endedAt === null && end < dayEnd,
      displayInterval: [first, Math.min(1440, Math.max(first + 1 / 60, last))],
    }];
  });
}

function layoutIntervals(events) {
  const blocks = events.map(event => {
    const [start, end] = interval(event);
    return { event, start, end };
  }).sort((a, b) => a.start - b.start || b.end - a.end);
  let group = [], lanes = [], groupEnd = 0;
  const finish = () => { for (const block of group) block.lanes = lanes.length; };
  for (const block of blocks) {
    if (block.start >= groupEnd) {
      finish();
      group = [];
      lanes = [];
    }
    const open = lanes.findIndex(end => end <= block.start);
    block.lane = open < 0 ? lanes.length : open;
    lanes[block.lane] = block.end;
    groupEnd = group.length ? Math.max(groupEnd, block.end) : block.end;
    group.push(block);
  }
  finish();
  return blocks;
}

const signature = e => JSON.stringify([e.date || "", e.time || "", e.title.trim().toLocaleLowerCase("ru")]);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function previewImport(text, events, allowedUpdates) {
  const trimmed = text.trim();
  if (new TextEncoder().encode(trimmed).length > 1024 * 1024) throw Error("Максимальный размер ответа — 1 МБ");
  let payload;
  try { payload = JSON.parse(trimmed); }
  catch {
    const blocks = [...trimmed.matchAll(/^ {0,3}(`{3,}|~{3,})[\t ]*([\w-]*)[\t ]*\r?\n([\s\S]*?)^ {0,3}\1[\t ]*(?:\r?$)/gm)];
    const json = blocks.filter(block => block[2].toLowerCase() === "json" || !block[2]);
    if (json.length !== 1) throw Error(json.length ? "Вставьте один блок JSON" : "Вставьте JSON целиком или один блок JSON из ответа");
    try { payload = JSON.parse(json[0][3].trim()); }
    catch { throw Error("JSON в блоке повреждён. Проверьте скобки и запятые"); }
  }
  if (!payload || payload.version !== 1 || !Array.isArray(payload.events) || payload.events.length > 500) throw Error("Нужен ответ для Хаба формата 1, до 500 событий");
  if (payload.timeZone !== zone) throw Error(`В ответе нужен часовой пояс ${zone}. Скопируйте запрос снова`);
  const signatures = new Map([...events.values()].map(e => [signature(e), e.id]));
  const available = new Map(events);
  const updated = new Set();
  return payload.events.map((raw, index) => {
    const title = typeof raw?.title === "string" ? raw.title.slice(0, 180) : `Строка ${index + 1}`;
    try {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error("Ожидалось событие");
      const id = raw.id ?? "";
      if (typeof id !== "string" || id && (!allowedUpdates.has(id) || !events.has(id) || updated.has(id))) throw Error("Выберите исходную запись для обновления");
      const before = id ? events.get(id) : null;
      const event = normalize({ color: before?.color, repeat: before?.repeat, ...raw });
      if (!event.date) throw Error("Уточните дату перед добавлением");
      if (!event.time) throw Error("Уточните время начала перед добавлением");
      const sig = signature(event);
      if (signatures.has(sig) && signatures.get(sig) !== id) return { title, event, duplicate: true, error: "Такое событие уже есть" };
      const time = interval(event);
      const overlaps = time && [...available.values()].some(other => {
        const overlap = interval(other);
        return other.id !== id && overlap && [-1,0,1].some(offset =>
          time[0] < overlap[1]+offset*1440 && time[1] > overlap[0]+offset*1440 &&
          occursOn(other,iso(addDays(parseIso(event.date),offset))));
      });
      if (id) {
        updated.add(id);
        signatures.delete(signature(before));
      }
      signatures.set(sig, id || `import-${index}`);
      available.set(id || `import-${index}`, { ...event, id: id || `import-${index}` });
      const past = event.reminder?.at <= Date.now();
      return { title, event, before, warning: [overlaps && "Пересечение по времени", past && "Время напоминания прошло"].filter(Boolean).join(" · ") };
    } catch (err) { return { title, error: err.message }; }
  });
}

window.HubCalendar = Object.freeze({ normalize, validDate, validColor, occursOn, interval });
