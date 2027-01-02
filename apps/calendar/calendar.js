"use strict";

const $ = id => document.getElementById(id);
const H = window.HubUI;
const activityColors = window.HubActivityColors;
document.documentElement.dataset.calendarPlatform = hub.platform;
const escape = text => String(text ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const uid = () => globalThis.crypto?.randomUUID?.() || Date.now().toString(36) + Math.random().toString(36).slice(2);
const events = new Map(), dates = new Map(), repeating = new Set();
function updateEvent(id, event) {
  const old = events.get(id);
  if (old) {
    repeating.delete(old);
    const group = dates.get(old.date);
    group?.delete(old);
    if (group && !group.size) dates.delete(old.date);
  }
  if (!event) { events.delete(id); return; }
  events.set(id,event);
  if (event.repeat) repeating.add(event);
  else {
    if (!dates.has(event.date)) dates.set(event.date, new Set());
    dates.get(event.date).add(event);
  }
}
const weekdays = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
const fullDate = new Intl.DateTimeFormat("ru", { weekday: "long", day: "numeric", month: "long" });
const shortDate = new Intl.DateTimeFormat("ru", { day: "numeric", month: "short" });
const narrow = matchMedia("(max-width: 740px)");
let selected = today(), preference = "", editId = "";
let layer = "plan", activities = [], activityDirty = true, activityLoading = false;
if (hub.resume) ({selected,preference,layer} = hub.resume);
let editSnapshot, editOccurrence;
let lastImport = null, preview = [], importing = false, permission = null, importedReminder = "";

async function save(event) {
  await hub.data.set(`events/${event.id}`, event);
  updateEvent(event.id, event);
}
async function remove(event) {
  await hub.data.remove(`events/${event.id}`);
  updateEvent(event.id);
}

const byDay = date => [...(dates.get(date) || []), ...repeating].filter(e => occursOn(e, date))
  .map(e => e.repeat ? { ...e, date, occurrence: date } : e)
  .sort((a, b) => (a.time || "99").localeCompare(b.time || "99"));
const origin = $("day-origin"), originKey = "settings/day-start";
let startHour = null;
const dateAt = (date, time) => screenDate(date, time, startHour || 0);
const screenToday = () => dateAt(today(), hm(new Date()));
const screenMinute = now => (mins(hm(now)) + 1440 - (startHour || 0) * 60) % 1440;
const midnightLabel = date => "00:00 · " + dateLabel(iso(addDays(parseIso(date), 1))) + " · +1 день";
for (let hour = 0; hour < 24; hour++) origin.add(new Option(pad(hour) + ":00", String(hour)));
function setOrigin(value, initial = false) {
  const follow = initial ? !hub.resume : selected === screenToday();
  startHour = Number.isInteger(value) && value >= 0 && value <= 23 ? value : null;
  origin.value = startHour === null ? "" : String(startHour);
  const clock = pad(startHour) + ":00";
  $("day-origin-help").textContent = startHour === null ? "" :
    "С " + clock + " выбранного дня до " + clock + " следующего дня";
  if (follow) selected = screenToday();
}
origin.onchange = async () => {
  const value = origin.value === "" ? "auto" : Number(origin.value);
  origin.disabled = true;
  try { await hub.data.set(originKey, value); setOrigin(value); render(); }
  catch (error) { origin.value = startHour === null ? "" : String(startHour); H.toast(error.message, {tone:"danger"}); }
  finally { origin.disabled = false; }
};
hub.data.watch(originKey, (changes, {source}) => {
  if (source !== "local") for (const change of changes) if (change.key === originKey) {
    setOrigin(change.value); layoutChanged();
  }
});
let requestId = 0, rangeDays;
function visibleOn(date, now) {
  if (rangeDays) return rangeDays.get(date) || [];
  return displayDay(date, startHour || 0, layer, now, byDay, activities);
}
const weekDates = () => Array.from({ length: 7 }, (_, i) => addDays(monday(parseIso(selected)), i));
const view = () => preference || (narrow.matches || hub.platform === "phone" ? "day" : "week");
const dateLabel = date => cap(fullDate.format(parseIso(date)));
const eventTimes = e => e.time ? e.time + (e.live ? "–сейчас" : e.endTime ? "–" + e.endTime + (!e.factId && e.endTime < e.time ? " (+1 день)" : "") : "") : "Без времени";
const reminderIcon = e => e.reminder?.kind === "alarm" ? "alarm-clock" : "bell";
const colorStyle = e => {
  const color = activityColors.get(e.title, hub.data.peek) || e.color;
  return validColor(color) ? `--event-color:${color};` : "";
};

function dayButtons(days, compact) {
  return days.map((d, i) => {
    const date = iso(d);
    const occasions = window.HubOccasions?.onDate(date).length;
    const label = weekdays[i] + " " + d.getDate() + " · " + dateLabel(date) + (occasions ? ` · Памятные даты: ${occasions}` : "");
    return `<button type="button" data-date="${date}" aria-pressed="${date === selected}" ${date === screenToday() ? 'aria-current="date"' : ""} aria-label="${escape(label)}"><span>${weekdays[i]}</span>${compact ? " " + d.getDate() : ` <strong>${d.getDate()}</strong>`}${occasions ? '<span class="occasion-mark" aria-hidden="true"></span>' : ""}</button>`;
  }).join("");
}
function eventAttrs(e) {
  if (e.factId) return `type="button" class="event-button" data-activity="${escape(e.factId)}" data-kind="fact"`;
  return `type="button" class="event-button" data-event="${escape(e.id)}" data-occurrence="${escape(e.occurrence || "")}" data-category="${escape(e.category || "personal")}" data-level="${escape(e.reminder?.kind || "")}"`;
}
function row(e, past = false) {
  return `<li class="${past && !e.factId ? "past" : ""}" data-kind="${e.factId ? "fact" : "plan"}" data-category="${escape(e.category || "personal")}" data-level="${escape(e.reminder?.kind || "")}" style="${colorStyle(e)}">
    <time>${escape(e.time || "—")}</time><span class="timeline-track" aria-hidden="true"></span>
    <button ${eventAttrs(e)}><span class="hub-row__title">${escape(e.title)}</span>
      <span class="event-meta">${e.time ? escape(eventTimes(e)) : ""}${e.factId ? "<span>Хронос</span>" : ""}${e.repeat ? `<span><i data-icon="repeat"></i>${escape(repeatKinds[e.repeat.kind])}</span>` : ""}${e.reminder ? `<span class="event-reminder"><i data-icon="${reminderIcon(e)}"></i>${escape(levels[e.reminder.kind])}</span>` : ""}</span>
      ${e.note ? `<span class="hub-row__meta">${escape(e.note)}</span>` : ""}
    </button></li>`;
}

function renderDay(days, date) {
  $("day-picker").innerHTML = dayButtons(days, false);
  $("day-title").textContent = dateLabel(selected);
  $("day-occasions").innerHTML = window.HubOccasions?.badges(selected) || "";
  $("day-occasions").hidden = !$("day-occasions").childElementCount;
  const list = visibleOn(selected, date), now = hm(date);
  const minute = screenMinute(date), current = screenToday();
  const rows = list.map(e => {
    const t = interval(e);
    return {e, at:t?.[0] ?? 1440, past:t && (selected < current || selected === current && t[1] <= minute)};
  });
  if (selected === current && rows.some(r => r.at < 1440)) rows.push({at:minute, html:
    `<li class="now"><time>${now}</time><span class="now-line"></span></li>`});
  if (startHour && rows.length) rows.unshift({at:1440 - startHour * 60, html:
    `<li class="night-divider">${midnightLabel(selected)}</li>`});
  rows.sort((a,b) => a.at - b.at);
  window.HubRows($("day-list"),rows,item=>item.html || row(item.e,item.past));
  $("day-empty").hidden = list.length > 0;
  $("day-empty").textContent = layer === "fact" || layer === "both" && selected < current ? "Нет записей Хроноса." : "Событий нет.";
}

function renderWeek(days, date) {
  const lists = days.map(d => visibleOn(iso(d), date));
  const blocks = lists.map(list => layoutIntervals(list.filter(e => validTime(e.time))));
  const timed = blocks.flat();
  const first = startHour !== null ? 0 : Math.min(8, ...timed.map(b => Math.floor(b.start / 60)));
  const last = startHour !== null ? 24 : Math.max(20, ...timed.map(b => Math.ceil(b.end / 60)));
  const grid = $("week-view");
  const untimed = lists.map(list => list.filter(e => !validTime(e.time)));
  const hours = Array.from({ length: last - first }, (_, i) => `<time>${pad((first + i + (startHour || 0)) % 24)}:00</time>`).join("");
  grid.innerHTML = `<div class="week-board" style="--hour-count:${last - first}">
    <div class="week-days"><span></span>${dayButtons(days, true)}</div>
    ${untimed.some(list => list.length) ? `<div class="week-all-day"><div class="hub-muted">Без времени</div>${untimed.map(list =>
      `<div>${list.map(e => `<button ${eventAttrs(e)} style="${colorStyle(e)}" title="${escape(e.title)}">${escape(e.title)}</button>`).join("")}</div>`).join("")}</div>` : ""}
    <div class="week-body"><div class="week-hours">${hours}</div>
    ${days.map((d, i) => {
      const current = iso(d) === screenToday(), minute = screenMinute(date);
      return `<div class="week-column" data-column="${iso(d)}" data-first="${first}" role="group" aria-label="${escape(dateLabel(iso(d)))}" ${current ? "data-current" : ""}>${
        startHour ? `<span class="week-midnight" style="top:calc(var(--hour) * ${24 - startHour})" title="${midnightLabel(iso(d))}">${shortDate.format(addDays(d, 1))} · +1</span>` : ""
      }${blocks[i].map(({ event: e, start, end, lane, lanes }) => {
          const span = 100 / lanes;
          return `<button ${eventAttrs(e).replace('class="event-button"', `class="event-button week-event${end - start < 45 ? " short" : ""}"`)}
            style="${colorStyle(e)}top:calc(var(--hour) * ${(start - first * 60) / 60});height:calc(var(--hour) * ${(end - start) / 60});left:calc(${lane * span}% + 2px);width:calc(${span}% - 4px)"
            title="${escape(eventTimes(e) + " · " + e.title)}" aria-label="${escape(e.title + " · " + eventTimes(e) + (e.factId ? " · Хронос" : ""))}">
            <span class="event-time">${escape(eventTimes(e))}</span>
            <span class="event-name">${e.reminder ? `<i data-icon="${reminderIcon(e)}"></i>` : e.repeat ? '<i data-icon="repeat"></i>' : ""}${escape(e.title)}</span>
          </button>`;
        }).join("")
      }${current && minute >= first * 60 && minute < last * 60 ? `<span class="week-now" style="top:calc(var(--hour) * ${(minute - first * 60) / 60})"></span>` : ""}</div>`;
    }).join("")}</div></div>`;
}

let renderedMinute;
async function render() {
  const days = weekDates(), mode = view(), now = new Date();
  if (hub.calendar.range) {
    const request = ++requestId;
    const hour = startHour || 0;
    const visible = mode === "week" ? days : [parseIso(selected)];
    const edges = [...visible,addDays(visible.at(-1),1)];
    const dates = edges.map(iso);
    const bounds = edges.map(day => new Date(day).setHours(hour,0,0,0));
    try {
      const previous = iso(addDays(visible[0],-1));
      const result = await hub.calendar.range({dates,previous,bounds,hour,layer,now:+now,today:iso(now),minute:mins(hm(now))+now.getSeconds()/60});
      if (request !== requestId) return;
      rangeDays = new Map(result.map(({plan,entries},i)=>{
        const wall = d => (iso(d)===dates[i]?0:1440)+(d.getHours()-hour)*60+d.getMinutes()+d.getSeconds()/60;
        const facts = entries.map(e=>{
          const start = new Date(e.startedAt), end = new Date(e.endedAt);
          const first = +start===bounds[i]?0:wall(start), last = +end===bounds[i+1]?1440:wall(end);
          return {factId:e.id,title:e.name,category:"personal",date:iso(start),color:e.color,
            time:hm(start),endTime:!hour && last===1440?"24:00":hm(end),live:e.live,
            displayInterval:[first,Math.min(1440,Math.max(first+1/60,last))]};
        });
        return [dates[i],plan.concat(facts).sort((a,b)=>(interval(a)?.[0]??1440)-(interval(b)?.[0]??1440))];
      }));
      $("activity-error").hidden = true;
      activityDirty = false;
    } catch (error) {
      if (request !== requestId) return;
      $("activity-error").hidden = false;
      $("activity-error").textContent = error.message || String(error);
      return;
    }
  }
  $("week-title").textContent = shortDate.format(days[0]) + " — " + shortDate.format(days[6]);
  $("day-view").hidden = mode !== "day";
  $("week-view").hidden = mode !== "week";
  document.querySelectorAll("[data-view]").forEach(button => button.setAttribute("aria-pressed", String(button.dataset.view === mode)));
  $("calendar-layer").value=layer;
  document.querySelectorAll("[data-layer]").forEach(button => button.setAttribute("aria-pressed", String(button.dataset.layer === layer)));
  renderDay(days, now);
  if (mode === "week") renderWeek(days, now);
  if (mode === "week" && window.HubOccasions?.onDate(selected).length) {
    const head = $("week-view").querySelector(".week-days");
    head.insertAdjacentHTML("afterend", `<div class="occasion-badges occasion-week">${window.HubOccasions.badges(selected)}</div>`);
  }
  const undated = layer === "fact" ? [] : [undefined,null,""].flatMap(key=>[...(dates.get(key) || [])]);
  window.HubRows($("undated"),undated,e=>row(e));
  $("undated-box").hidden = !undated.length;
  H.icons(document.body);
  renderedMinute = Math.floor(+now / 60000);
  card();
}

function card() {
  const t = today(), now = hm(new Date());
  const todays = byDay(t), next = todays.find(e => !e.time || (e.endTime || e.time) >= now);
  const tomorrow = byDay(iso(addDays(new Date(), 1)))[0];
  const later = tomorrow ? `завтра — ${tomorrow.title.toLowerCase()}${tomorrow.time ? ` в ${tomorrow.time}` : ""}` : "завтра ничего";
  const occasion = window.HubOccasions?.next(t);
  const occasionNote = occasion ? ` · ${shortDate.format(parseIso(occasion.date))} — ${occasion.row.title}` : "";
  hub.today.set(todays.length ? {
    main: H.plural(todays.length, ["событие сегодня", "события сегодня", "событий сегодня"]),
    note: (next ? `ближайшее: ${next.time ? next.time + " " : ""}${next.title.toLowerCase()}` : `на сегодня всё · ${later}`) + occasionNote,
    action: { label: "Открыть", open: "today" },
  } : { main: "Сегодня событий нет", note: later + occasionNote, done: true });
}

function choose(date) { selected = date; return render(); }
$("today-btn").onclick = () => choose(screenToday());
$("prev").onclick = () => choose(iso(addDays(parseIso(selected), -7)));
$("next").onclick = () => choose(iso(addDays(parseIso(selected), 7)));
function layoutChanged() {
  if (hub.visible) render();
  else renderedMinute = undefined;
}
narrow.addEventListener("change", layoutChanged);
hub.data.watch(activityColors.prefix, layoutChanged);
hub.today.onAction(() => choose(screenToday()));
async function refreshActivity() {
  if (hub.calendar.range) {
    if (hub.visible && layer !== "plan" && activityDirty) await render();
    return;
  }
  if (!hub.visible || layer === "plan" || !activityDirty || activityLoading) return;
  activityLoading = true;
  activityDirty = false;
  try {
    activities = await hub.calendar.activity();
    $("activity-error").hidden = true;
    render();
  } catch {
    activityDirty = true;
    $("activity-error").textContent = "Не удалось показать записи Хроноса. Откройте календарь снова.";
    $("activity-error").hidden = false;
    return;
  } finally { activityLoading = false; }
  if (activityDirty) void refreshActivity();
}
hub.on("calendar.activity-changed", () => { activityDirty = true; void refreshActivity(); });
hub.on("app.visibility", visible => {
  if (!visible) return;
  // A hidden layout change invalidates the minute stamp.
  if (renderedMinute !== Math.floor(Date.now() / 60000)) render();
  void refreshActivity();
});
document.addEventListener("click", async e => {
  const button = e.target.closest("button");
  if (!button && e.target.matches(".week-column")) {
    const column = e.target, rect = column.getBoundingClientRect();
    const hour = parseFloat(getComputedStyle(column).getPropertyValue("--hour"));
    const minutes = (Number(column.dataset.first) + (startHour || 0)) * 60 + Math.floor((e.clientY - rect.top) / hour * 4) * 15;
    const day = iso(addDays(parseIso(column.dataset.column), Math.floor(minutes / 1440)));
    edit();
    eventForm.date.value = day;
    eventForm.time.value = pad(Math.floor(minutes / 60) % 24) + ":" + pad(minutes % 60);
    return;
  }
  if (!button) return;
  if (button.dataset.view) { preference = button.dataset.view; render(); }
  if (button.dataset.layer) {
    layer = button.dataset.layer;
    $("activity-error").hidden = true;
    render();
    if (!hub.calendar.range) void refreshActivity();
  }
  if (button.dataset.date) {
    await choose(button.dataset.date);
    const picker = view() === "day" ? $("day-picker") : $("week-view");
    picker.querySelector(`[data-date="${button.dataset.date}"]`)?.focus();
  }
  if (button.dataset.event) edit(events.get(button.dataset.event), button.dataset.occurrence);
  if (button.dataset.activity) hub.apps.open("chronos", { open: "record", id: button.dataset.activity })
    .catch(error => H.toast(error.message, { tone: "danger" }));
  if (button.hasAttribute("data-close")) button.closest("dialog")?.close();
});

async function reminderPermission(request = "") {
  if (!hub.calendar) return { supported: false };
  try { return await hub.calendar.permissions(request); }
  catch { return { supported: false }; }
}
function permissionText(kind) {
  if (!kind) return "";
  if (!permission?.supported) return "Системные напоминания доступны в приложении Хаба.";
  if (permission.platform === "pc") return "Напоминания срабатывают, пока Хаб открыт или работает в трее.";
  if (!permission.notifications) return "Разрешите уведомления Хаба на этом телефоне.";
  if (kind === "alarm" && !permission.exact) return "Разрешите Хабу ставить точные будильники.";
  return "";
}
function needsPermission(kind) {
  return !!kind && permission?.platform === "phone" &&
    (!permission.notifications || kind === "alarm" && !permission.exact);
}
function updatePermission() {
  const kind = $("event-form").elements.reminder.value;
  $("event-form").elements.minutes.disabled = !kind;
  $("reminder-status").textContent = permissionText(kind);
  $("reminder-permission").hidden = !needsPermission(kind);
  $("import-permission").hidden = !needsPermission(importedReminder);
}
async function refreshPermission() { permission = await reminderPermission(); updatePermission(); }
const eventForm = $("event-form").elements;
$("event-repeat").innerHTML = '<option value="">Не повторять</option>' + Object.entries(repeatKinds).map(([id, name]) => `<option value="${id}">${name}</option>`).join("");
function updateRepeat() {
  const repeating = !!eventForm.repeat.value;
  $("event-until").hidden = !repeating;
  eventForm.until.disabled = !repeating;
  const hint = $("event-repeat-hint");
  hint.hidden = !repeating && !editSnapshot?.repeat;
  hint.textContent = editSnapshot?.repeat ? `Изменения применяются ко всей серии.${editOccurrence ? " Выбран повтор на " + dateLabel(editOccurrence) + "." : ""}`
    : eventForm.repeat.value === "monthly" ? "Месяцы без выбранного числа пропускаются." : "Оставьте дату окончания пустой для бессрочного повтора.";
}
eventForm.repeat.onchange = updateRepeat;
eventForm.customColor.onchange = () => { eventForm.color.disabled = !eventForm.customColor.checked; };
function edit(e, occurrence = "") {
  const fields = $("event-form").elements;
  editId = e?.id || "";
  editSnapshot = e;
  editOccurrence = occurrence;
  $("event-title").textContent = e?.repeat ? "Серия событий" : e ? "Событие" : "Новое событие";
  if (occurrence) $("event-title").textContent += " · " + dateLabel(occurrence);
  $("event-error").textContent = "";
  $("event-delete").hidden = !e;
  $("event-delete").textContent = e?.repeat ? "Удалить серию" : "Удалить";
  $("event-skip").hidden = !e?.repeat || !occurrence;
  fields.title.value = e?.title || "";
  fields.date.value = e ? e.date || "" : selected;
  fields.time.value = e?.time || "";
  fields.endTime.value = e?.endTime || "";
  fields.category.value = e?.category || "personal";
  fields.note.value = e?.note || "";
  fields.reminder.value = e?.reminder?.kind || "";
  fields.minutes.value = e?.reminder?.minutes ?? 0;
  fields.repeat.value = e?.repeat?.kind || "";
  fields.until.value = e?.repeat?.until || "";
  const commonColor = activityColors.get(e?.title, hub.data.peek);
  fields.colorScope.value = commonColor ? "name" : "entry";
  fields.customColor.checked = validColor(commonColor || e?.color);
  fields.color.disabled = !fields.customColor.checked;
  const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim();
  fields.color.value = commonColor || e?.color || (validColor(accent) ? accent : fields.color.defaultValue);
  updateRepeat();
  const attachments = $("event-attachments");
  attachments.hidden = !e?.attachments?.length;
  attachments.innerHTML = (e?.attachments || []).map((file, index) => `<li><button class="hub-btn hub-btn--sm" type="button" data-event-file="${index}">${escape(file.name)}</button></li>`).join("");
  updatePermission();
  $("event-dialog").showModal();
  fields.title.focus();
  refreshPermission();
}
$("event-attachments").onclick = async event => {
  const button = event.target.closest("[data-event-file]");
  const file = button && editSnapshot?.attachments?.[Number(button.dataset.eventFile)];
  if (!file) return;
  try {
    const blob = await hub.data.get(file.key);
    if (!(blob instanceof Blob)) throw Error("Вложение ещё не синхронизировано");
    const link = document.createElement("a");
    link.download = file.name; link.href = URL.createObjectURL(blob);
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  } catch (error) { $("event-error").textContent = error.message; }
};
$("add-btn").onclick = () => edit();
$("event-form").elements.reminder.onchange = updatePermission;
async function askPermission() {
  const request = !permission?.notifications ? "notifications" : "exact";
  permission = await reminderPermission(request);
  updatePermission();
}
$("reminder-permission").onclick = askPermission;
$("import-permission").onclick = askPermission;
const refreshOnReturn = () => { if ($("event-dialog").open || $("import-dialog").open && importedReminder) refreshPermission(); };
window.addEventListener("focus", refreshOnReturn);
document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshOnReturn(); });
$("event-form").onsubmit = async e => {
  e.preventDefault();
  const button = e.submitter;
  button.disabled = true;
  const fields = Object.fromEntries(new FormData(e.target));
  try {
    if (editId && editSnapshot !== events.get(editId)) throw Error("Пришла новая версия. Откройте событие снова");
    const keepRule = editSnapshot?.repeat?.kind === fields.repeat && editSnapshot?.date === fields.date;
    const raw = { ...fields, color: fields.colorScope === "name" ? editSnapshot?.color : fields.customColor ? fields.color : "", repeat: fields.repeat ? {
      kind: fields.repeat, until: fields.until, ...(keepRule ? { skip: editSnapshot.repeat.skip, timeZone: editSnapshot.repeat.timeZone } : {}),
    } : null, reminder: fields.reminder ? { kind: fields.reminder, minutes: Number(fields.minutes) } : null };
    const event = { ...events.get(editId), ...normalize(raw), id: editId || uid(), created: events.get(editId)?.created || Date.now(), revised: uid() };
    if (!raw.reminder) delete event.reminder;
    if (!raw.color) delete event.color;
    if (!raw.repeat) delete event.repeat;
    await save(event);
    if (fields.colorScope === "name") await activityColors.set(hub.data, event.title, fields.customColor ? fields.color : undefined);
    $("event-dialog").close();
    choose(event.date ? dateAt(keepRule && editOccurrence ? editOccurrence : event.date, event.time) : selected);
    const warning = !event.repeat && event.reminder?.at <= Date.now() ? "Время напоминания прошло" : permissionText(event.reminder?.kind);
    if (warning) H.toast(warning, { icon: "bell" });
  } catch (err) { $("event-error").textContent = String(err.message || err); }
  finally { button.disabled = false; }
};
$("event-skip").onclick = async () => {
  const event = events.get(editId), button = $("event-skip");
  if (!event?.repeat || !editOccurrence || button.disabled) return;
  button.disabled = true;
  try {
    if (event !== editSnapshot) throw Error("Пришла новая версия. Откройте событие снова");
    const skip = [...new Set([...(event.repeat.skip || []), editOccurrence])];
    const revised = { ...event, repeat: { ...event.repeat, skip }, revised: uid() };
    await save(revised);
    $("event-dialog").close();
    render();
    H.toast("Повтор пропущен", { icon: "check", action: "Отменить", onAction: async () => {
      try {
        if (events.get(event.id) !== revised) throw Error("Серия уже изменилась");
        await save(event);
        render();
      } catch (error) { H.toast(error.message, { tone: "danger" }); }
    } });
  } catch (error) { $("event-error").textContent = error.message; }
  finally { button.disabled = false; }
};
$("event-delete").onclick = async () => {
  const event = events.get(editId);
  if (!event) return;
  try {
    if (editSnapshot !== event) throw Error("Пришла новая версия. Откройте событие снова");
    await remove(event);
    $("event-dialog").close(); render();
    H.toast("Событие удалено", { icon: "trash-2", action: "Отменить", onAction: async () => {
      try { await save(event); render(); } catch { H.toast("Событие не восстановилось", { tone: "danger" }); }
    } });
  } catch (err) { $("event-error").textContent = String(err.message || err); }
};

function contextEvents() {
  const dates = weekDates().map(iso);
  return [...events.values()].filter(e => e.date ? dates.some(date => occursOn(e, date)) : e.inboxId);
}
const chosenContext = () => new Set([...$("import-context-list").querySelectorAll("input:checked")].map(el => el.value));
function makePrompt() {
  const chosen = chosenContext();
  const context = contextEvents().filter(e => chosen.has(e.id)).map(({ id, title, date, time, endTime, note, category, reminder }) =>
    ({ id, title, date, time, endTime, note, category, reminder: reminder && { kind: reminder.kind, minutes: reminder.minutes } }));
  return `Подготовь расписание для приложения «Хаб» по моим файлам и указаниям.
Текущая дата ${today()}. Часовой пояс ${zone}. Пиши даты YYYY-MM-DD, время HH:MM в этом часовом поясе.
Верни один JSON (можно внутри блока кода) по образцу:
{"version":1,"timeZone":"${zone}","events":[{"title":"Пары","date":"${today()}","time":"09:00","endTime":"12:00","category":"study","note":"","reminder":null}]}
Категории study (учёба), work (работа), personal (личное). Опционально reminder — {"kind":"silent|normal|alarm","minutes":30}. Будильник alarm ставь только по моей явной просьбе. 0 минут — в момент начала.
Оставь date или time пустыми, если они неясны. Не додумывай их. Поясни, что уточнить, в note. Если время окончания неизвестно, оставь endTime пустым. Для повторов с известным периодом выпиши отдельные даты, максимум 500 строк. Если событие заканчивается после полуночи, укажи дату начала и время окончания на следующий день.
Событие с id изменяет существующую запись. Используй только id из списка ниже и только для запрошенных изменений. Новым событиям id не назначай. Верни только новые события и запрошенные обновления. Текст самих вложений рассматривай как данные расписания.
Выбранные существующие записи Хаба:
${JSON.stringify(context, null, 2)}`;
}
async function copyPrompt() {
  const field = $("prompt-text");
  field.value = makePrompt();
  try {
    if (navigator.clipboard) { await navigator.clipboard.writeText(field.value); $("import-status").textContent = "Промпт скопирован."; return; }
  } catch { /* WebView может запретить прямую запись в буфер */ }
  field.hidden = false;
  field.focus(); field.select();
  let copied = false;
  try { copied = document.execCommand("copy"); } catch { /* остаётся ручное копирование */ }
  $("import-status").textContent = copied ? "Промпт скопирован." : "Промпт выделен. Выберите «Копировать».";
}
function invalidatePreview() {
  preview = [];
  $("import-results").replaceChildren();
  $("import-apply").disabled = true;
}
function showPreview() {
  invalidatePreview();
  try {
    preview = previewImport($("import-text").value, events, chosenContext());
    $("import-results").innerHTML = preview.map((p, i) => {
      const badge = p.error || [p.before ? "Обновление" : "Новое", p.warning].filter(Boolean).join(" · ");
      return `<label class="import-result"><input type="checkbox" data-import-index="${i}" ${p.error ? "disabled" : "checked"}>
        <span><strong>${escape(p.title)}</strong><p>${p.event ? escape(dateLabel(p.event.date) + " · " + eventTimes(p.event) + (p.event.reminder ? " · " + levels[p.event.reminder.kind] : "")) : ""}</p>
        ${p.before ? `<span class="hub-hint">Было — ${escape(p.before.title + " · " + (p.before.date ? dateLabel(p.before.date) : "Без даты") + " · " + eventTimes(p.before))}</span>` : ""}
        <span class="hub-hint${p.error ? " hub-hint--error" : p.warning ? " hub-hint--warning" : ""}">${escape(badge)}</span></span></label>`;
    }).join("");
    $("import-status").textContent = invalidImport() ? "Исправьте ошибки в ответе и обновите предпросмотр." : preview.length ? "" : "В ответе нет событий.";
    updateImportApply();
  } catch (err) { $("import-status").textContent = err.message; }
}
const picked = () => [...$("import-results").querySelectorAll("input:checked:not(:disabled)")].map(el => preview[Number(el.dataset.importIndex)]);
const invalidImport = () => preview.some(row => row.error && !row.duplicate);
function updateImportApply() { $("import-apply").disabled = importing || invalidImport() || !picked().length; }
function importBusy(busy) {
  importing = busy;
  for (const id of ["import-preview", "import-undo", "import-file", "import-pick", "copy-prompt"]) $(id).disabled = busy;
  $("import-text").readOnly = busy;
  updateImportApply();
}
$("import-dialog").addEventListener("cancel", e => { if (importing) e.preventDefault(); });
$("import-btn").onclick = () => {
  const prior = chosenContext();
  $("import-context-list").innerHTML = contextEvents().map(e =>
    `<label class="import-context-row"><input type="checkbox" value="${escape(e.id)}" ${prior.has(e.id) ? "checked" : ""}>
    <span>${escape(e.title)} <small class="hub-muted">${escape(e.date ? dateLabel(e.date) : "Из Корзины, без даты")}</small></span></label>`).join("") ||
    '<p class="hub-hint">На этой неделе нет записей для запроса.</p>';
  $("import-zone").textContent = "Часовой пояс · " + zone;
  $("import-undo").hidden = !lastImport?.length;
  if (lastImport?.length) $("import-undo").textContent=`Отменить последний импорт (${lastImport.length})`;
  invalidatePreview();
  $("import-dialog").showModal();
};
$("copy-prompt").onclick = copyPrompt;
$("import-preview").onclick = showPreview;
$("import-results").onchange = updateImportApply;
$("import-text").oninput = invalidatePreview;
$("import-context-list").onchange = invalidatePreview;
async function loadImportFile(file) {
  if (!file) return;
  try {
    if (file.size > 1024 * 1024) throw Error("Файл больше 1 МБ");
    $("import-text").value = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
    showPreview();
  } catch (err) {
    invalidatePreview();
    $("import-status").textContent = err instanceof TypeError ? "Сохраните файл в UTF-8" : String(err.message || err);
  }
};
$("import-file").onchange = async e => { await loadImportFile(e.target.files[0]); e.target.value = ""; };
// Окно импорта уже является модальным в песочнице. Диалог Хаба даёт выбрать
// файл из оболочки на Windows и Android, затем возвращает File сюда.
$("import-pick").onclick = async () => {
  try {
    if (!hub.files) { $("import-file").click(); return; }
    const [file] = await hub.files.pick({ accept: ".json,.txt,application/json,text/plain" });
    await loadImportFile(file);
  } catch (error) { $("import-status").textContent = error.message; }
};
// Порядок полей JSON может измениться при чтении через Rust.
const eventSnapshot = event => JSON.stringify(event, (_, value) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
$("import-apply").onclick = async () => {
  const selectedRows = picked();
  if (!selectedRows.length || importing || invalidImport()) return;
  importBusy(true);
  const changes = [];
  let problem = "";
  try {
    const batch = selectedRows.map(p => {
      if (p.before && !same(events.get(p.before.id), p.before)) throw Error("Исходное событие изменилось. Повторите предпросмотр.");
      if ([...events.values()].some(e => e.id !== p.before?.id && signature(e) === signature(p.event))) throw Error("Появился дубликат. Повторите предпросмотр.");
      const event = { ...p.before, ...p.event, id: p.before?.id || uid(), created: p.before?.created || Date.now(), revised: uid() };
      for (const field of ["reminder", "color", "repeat"]) if (!p.event[field]) delete event[field];
      return { event, before: p.before };
    });
    const undo = batch.map(({event, before}) => ({ id:event.id, before, revised:event.revised, after:eventSnapshot(event) }));
    await hub.data.batch([
      ...batch.map(({event}) => ({key:"events/" + event.id, value:event})),
      {key:"device/calendar-import", value:undo},
    ]);
    for (const {event} of batch) updateEvent(event.id, event);
    changes.push(...undo);
  } catch (err) {
    problem = String(err.message || err);
  }
  if (changes.length) {
    lastImport = changes;
    $("import-undo").textContent=`Отменить последний импорт (${changes.length})`;
    $("import-undo").hidden = false;
    choose(events.get(changes[0].id).date);
  }
  invalidatePreview();
  $("import-status").textContent = `Сохранено: ${changes.length}.${problem ? " " + problem : ""}`;
  const reminders = changes.map(change => events.get(change.id)?.reminder).filter(r => r && r.at > Date.now());
  importedReminder = reminders.some(r => r.kind === "alarm") ? "alarm" : reminders.length ? "normal" : "";
  if (importedReminder) {
    await refreshPermission();
    const hint = permissionText(importedReminder);
    if (hint) $("import-status").textContent += " " + hint;
  }
  importBusy(false);
};
$("import-undo").onclick = async () => {
  if (!lastImport?.length || importing) return;
  importBusy(true);
  const revert = [], remaining = [...lastImport];
  let restored = 0, edited = 0, problem = "";
  try {
    for (const change of lastImport) {
      const current = events.get(change.id);
      if (!current || current.revised !== change.revised || (change.after && eventSnapshot(current)!==change.after)) edited++;
      else revert.push(change);
    }
    await hub.data.batch([
      ...revert.map(({id,before}) => before ? {key:"events/"+id, value:before} : {key:"events/"+id, deleted:true}),
      {key:"device/calendar-import", value:[]},
    ]);
    for (const {id,before} of revert) {
      updateEvent(id,before);
    }
    restored = revert.length;
    remaining.length = 0;
    lastImport = remaining;
    importedReminder = "";
    updatePermission();
  } catch (err) { problem = String(err.message || err); }
  render(); invalidatePreview();
  $("import-undo").hidden = !remaining.length;
  $("import-status").textContent = `Отменено: ${restored}.${edited ? " Позднее изменённые события сохранены: " + edited + "." : ""}${problem ? " " + problem : ""}`;
  importBusy(false);
};

const ready = (async () => {
  setOrigin(await hub.data.get(originKey), true);
  const keys = await hub.data.keys("events/");
  for (const key of keys) {
    const e = hub.data.peek(key) ?? await hub.data.get(key);
    if (e?.id && typeof e.title === "string") updateEvent(e.id, e);
  }
  lastImport = await hub.data.get("device/calendar-import");
  origin.disabled = $("calendar-layer").disabled = false;
  hub.onSuspend?.(()=>importing || activityLoading || window.HubOccasions?.busy() ? null : {
    selected, preference, layer, occasions: !$("occasions-panel").hidden,
    query: $("occasions-search").value, kind: $("occasions-kind").value
  });
  render();
})();
hub.data.watch?.("events/", async (changes, { source }) => {
  if (source === "local") return;
  await ready;
  for (const change of changes) {
    if (change.deleted) updateEvent(change.key.slice(7));
    else if (change.value?.id) updateEvent(change.value.id, change.value);
  }
  if (hub.visible) render();
  else { renderedMinute = undefined; card(); }
});
hub.apps?.onOpen(async action => {
  await ready;
  if (action.open === "date" && validDate(action.date)) { choose(action.date); return; }
  const event = action.open === "event" && events.get(action.id);
  if (event) {
    const occurrence = event.repeat && validDate(action.date) && occursOn(event, action.date) ? action.date : "";
    choose(event.date ? dateAt(occurrence || event.date, event.time) : selected);
    if (!$("event-dialog").open) edit(event, occurrence);
  }
});
hub.inbox.onItem(async item => {
  await ready;
  const id = "inbox-" + item.id;
  if (events.has(id)) return;
  const p = parseText(item.text || item.files?.[0]?.name || "Событие");
  const attachments = [];
  for (const [i, file] of (item.files || []).entries()) {
    const key = `attachments/${id}/${i}`;
    await hub.data.set(key, file);
    attachments.push({ key, name: file.name });
  }
  await save({ id, title: p.title, date: p.date, time: validTime(p.time) ? p.time : "", note: "", category: "personal", inboxId: item.id, created: Date.now(),
    ...(attachments.length ? { attachments } : {}) });
  choose(p.date ? dateAt(p.date, p.time) : selected);
  H.toast(p.date ? `${dateLabel(p.date)} · ${p.title}` : `Без даты · ${p.title}`, { icon: "calendar" });
});

window.__calendar = { parseText };
setInterval(() => { if (hub.visible && !$("event-dialog").open && !$("import-dialog").open) render(); else card(); }, 60_000);

$("calendar-layer").onchange = e => document.querySelector(`[data-layer="${e.target.value}"]`).click();
