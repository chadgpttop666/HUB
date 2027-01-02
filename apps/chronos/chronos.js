"use strict";

const $ = id => document.getElementById(id);
const H = window.HubUI;
const activityColors = window.HubActivityColors;
const { canResume, timeline } = window.HubChronosTime;
const prefix = "records/";
const pinsKey = "settings/pinned";
const records = new Map();
const idPattern = /^[a-zA-Z0-9._-]{1,90}$/;
const validColor = color => typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color);
const dateFormat = new Intl.DateTimeFormat("ru", { day: "numeric", month: "long", year: "numeric" });
const clock = new Intl.DateTimeFormat("ru", { hour: "2-digit", minute: "2-digit" });
const esc = value => String(value).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pad = n => String(n).padStart(2, "0");
const dateKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const localInput = value => {
  const d = new Date(value);
  return `${dateKey(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};
const today = () => dateKey(new Date());
const newId = () => crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
const key = id => prefix + "r-" + id;
const startOfDay = date => new Date(date + "T00:00");
// A tick needs only timestamps. Invalidate the ordering on edits or when
// a record from a device with a faster clock becomes visible.
let projection, requestId = 0;
const nativeJournal = hub.chronos?.journal;
function invalidate() {
  requestId++;
  projection = null;
}
function historyIndex() {
  const now = Date.now();
  if (projection && now >= projection.at && now < projection.until) return projection;
  if (nativeJournal) return projection || {names:[],series:new Map(),days:new Map(),ordered:[]};
  const ordered = timeline(records.values(), now).sort((a,b) => b.startedAt-a.startedAt || a.id.localeCompare(b.id));
  const names = new Set(), series = new Map(), days = new Map();
  let latest, until = Infinity;
  for (const row of records.values()) {
    for (const time of [row.startedAt,row.endedAt,row.openedAt]) if (time > now) until = Math.min(until,time);
    if (row.endedAt === null) continue;
    if (canResume(row, now) && (!latest || row.endedAt > latest.endedAt || row.endedAt === latest.endedAt && row.id < latest.id)) latest = row;
    for (const id of new Set([row.id,row.seriesId])) if (id) series.set(id,(series.get(id)||0)+row.endedAt-row.startedAt);
  }
  for (const row of ordered) if (row.endedAt !== null && names.size < 6) names.add(row.name);
  projection = {at:now, until, ordered, latest, names:[...names], series, days, current:ordered.find(r=>r.endedAt===null)};
  return projection;
}
const recent = () => historyIndex().ordered;
const active = () => historyIndex().current;
function lastActivity() {
  const latest = historyIndex().latest;
  return canResume(latest) ? latest : undefined;
}
let selected = hub.resume?.selected || today(), pinned = [];
function suggest(query) {
  if (hub.chronos?.suggest) return hub.chronos.suggest(query);
  const snapshot = historyIndex();
  if (snapshot.pins !== pinned) {
    snapshot.pins = pinned;
    snapshot.lookup = window.HubActivitySuggestions.index(snapshot.ordered,pinned);
  }
  return snapshot.lookup(query);
}
const suggestions = [$("activity"), $("quick-input"), $("record-form").elements.name]
  .map(input => window.HubActivitySuggestions.bind(input,suggest));
let weekly = false;
let editing = null, startOnly = false, importBatch = [], busy = false, importBusy = false, loaded = false;
let displayedTimer, precedingTime = 0;
let bookTarget = null;
const quick = $("quick-dialog");

function shiftDay(day, offset) {
  const d = new Date(day + "T12:00");
  d.setDate(d.getDate() + offset);
  return dateKey(d);
}
function showMessage(id, message) {
  const element = $(id);
  element.textContent = message;
  element.hidden = !message;
}
function normalize(raw, now = Date.now()) {
  const name = typeof raw?.name === "string" ? raw.name.trim() : "";
  const { id, startedAt, endedAt, seriesId, color, timer, openedAt, bookId } = raw || {};
  if (typeof id !== "string" || !idPattern.test(id) || !name || name.length > 180) throw Error("Проверьте название занятия");
  if (!Number.isSafeInteger(startedAt) || startedAt <= 0 || startedAt > now) throw Error("Укажите время начала в прошлом");
  if (endedAt !== null && (!Number.isSafeInteger(endedAt) || endedAt <= startedAt || endedAt > now)) {
    throw Error("Время окончания должно быть позже начала и уже наступить");
  }
  return { id, name, startedAt, endedAt,
    ...(typeof raw.taskId === "string" && idPattern.test(raw.taskId) ? {taskId:raw.taskId} : {}),
    ...(timer === true ? { timer: true } : {}),
    ...(Number.isSafeInteger(openedAt) && openedAt > 0 ? { openedAt } : {}),
    ...(typeof bookId === "string" && idPattern.test(bookId) ? { bookId } : {}),
    ...(typeof seriesId === "string" && idPattern.test(seriesId) ? { seriesId } : {}),
    ...(validColor(color) ? { color: color.toLowerCase() } : {}) };
}

async function save(record) {
  await hub.data.set(key(record.id), record);
  records.set(record.id, record);
  invalidate();
}
async function run(action, errorId) {
  if (busy || !loaded) return;
  busy = true;
  showMessage(errorId, "");
  try { await action(); }
  catch (error) { showMessage(errorId, error.message || String(error)); }
  finally { await render(); busy = false; }
}
function duration(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return ms > 0 ? "< 1 мин" : "0 мин";
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours} ч${minutes % 60 ? ` ${minutes % 60} мин` : ""}` : `${minutes} мин`;
}
function elapsed(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
}
function inRange(record, start, end, now) {
  return Math.max(0, Math.min(record.endedAt ?? now, end) - Math.max(record.startedAt, start));
}

function earlierTime(record) {
  if (!record?.seriesId) return 0;
  return (historyIndex().series.get(record.seriesId) || 0) - (record.endedAt === null ? 0 : record.endedAt-record.startedAt);
}

function tick() {
  if (!displayedTimer) return;
  const time = elapsed(precedingTime + Date.now() - displayedTimer.startedAt);
  $("timer").textContent = time;
  if (quick.open) $("quick-elapsed").textContent = time;
}

function renderTimer(current, latest) {
  $("activity-title").textContent = current?.name || "Чем сейчас занят?";
  $("timer").hidden = !current;
  if (current) tick(); else $("timer").textContent = "";
  $("started").textContent = current ? `${current.seriesId ? "Этот отрезок с" : "С"} ${clock.format(current.startedAt)}` : "";
  $("running-info").hidden = !current;
  $("start").textContent = current ? "Следующее" : "Старт";
  $("activity").placeholder = current ? "Следующее занятие" : "Например, чтение книги";
  $("stop").hidden = !current;
  $("continue-row").hidden = !!current || !latest;
  $("continue-name").textContent = latest?.name || "";
  const names = historyIndex().names.filter(name => name !== current?.name).slice(0, 5);
  $("recents").innerHTML = names.map(name => `<button class="hub-btn hub-btn--sm hub-btn--quiet" type="button" data-recent="${esc(name)}" title="${esc(name)}">${esc(name)}</button>`).join("");
  $("recents").hidden = !names.length;
}
async function renderJournal() {
  const first = weekly ? shiftDay(selected, -((startOfDay(selected).getDay() + 6) % 7)) : selected;
  const dates = Array.from({ length: weekly ? 7 : 1 }, (_, index) => shiftDay(first, index));
  const now = Date.now();
  if (nativeJournal) {
    const request = ++requestId;
    const bounds = [...dates,shiftDay(dates.at(-1),1)].map(date=>+startOfDay(date));
    try {
      const result = await nativeJournal(bounds, now);
      if (request !== requestId) return;
      const days = new Map(), series = new Map(Object.entries(result.series));
      const remember = row => {
        if (!row) return undefined;
        if (!records.has(row.id)) applyRecord(key(row.id), row);
        return records.get(row.id);
      };
      for (const row of result.timers) remember(row);
      result.days.forEach((rows,i) => {
        days.set(bounds[i],rows.map(row=>{
          const source = remember(row);
          return row.superseded ? normalize(row,Infinity) : source;
        }).filter(Boolean));
      });
      projection = {at:now,until:Infinity,days,series,names:result.recent,current:remember(result.current),latest:remember(result.latest)};
      renderControls();
    } catch (error) {
      if (request === requestId) showMessage("timer-error",error.message || String(error));
      return;
    }
  }
  const {ordered:recordsInOrder, days} = historyIndex();
  $("journal-date").value = selected;
  $("selected-title").textContent = weekly ? `${dateFormat.format(startOfDay(first))} — ${dateFormat.format(startOfDay(dates.at(-1)))}`
    : selected === today() ? "Сегодня" : dateFormat.format(startOfDay(selected));
  const content = [];
  for (const date of dates) {
    const start = +startOfDay(date), end = +startOfDay(shiftDay(date, 1));
    if (!days.has(start)) {
      if (days.size >= 62) days.clear();
      days.set(start, recordsInOrder.filter(r => r.startedAt < end && (r.endedAt ?? Infinity) > start));
    }
    const items = days.get(start).filter(r => inRange(r, start, end, now) > 0 || r.endedAt === null && r.startedAt >= start && r.startedAt < end);
    if (!items.length) continue;
    if (weekly) content.push({start});
    for (const r of items) content.push({r,start,end});
  }
  $("journal-empty").hidden = content.length > 0;
  $("journal-empty").textContent = weekly ? "На этой неделе пока нет записей." : "В этот день пока нет записей.";
  window.HubRows($("log"),content,({r,start,end})=>{
      if (!r) return `<li class="hub-muted">${dateFormat.format(start)}</li>`;
      const from = r.startedAt < start ? "00:00" : clock.format(r.startedAt);
      const until = r.endedAt === null ? (now >= end ? "24:00" : "идёт") : r.endedAt >= end ? "24:00" : clock.format(r.endedAt);
      return `<li><button class="log-row" type="button" data-record="${esc(r.id)}"><span><strong>${esc(r.name)}</strong><small>${from} — ${until}</small></span><span class="duration">${esc(duration(inRange(r, start, end, now)))}</span></button></li>`;
  });
}
$("journal-week").onclick = () => {
  weekly = !weekly;
  $("journal-week").setAttribute("aria-pressed", String(weekly));
  $("previous-day").setAttribute("aria-label", weekly ? "Предыдущая неделя" : "Предыдущий день");
  $("next-day").setAttribute("aria-label", weekly ? "Следующая неделя" : "Следующий день");
  renderJournal();
};
function render() {
  if (!nativeJournal) renderControls();
  return renderJournal();
}
function renderControls() {
  const current = active(), latest = lastActivity();
  displayedTimer = current;
  precedingTime = earlierTime(current);
  updatePhoneWidget(current, precedingTime);
  renderTimer(current, latest);
  if (quick.open) renderQuick(current, latest);
}

let widgetState = "", widgetWrites = Promise.resolve();
function updatePhoneWidget(current, precedingMs) {
  if (!hub.chronos?.widget) return;
  const timer = current ? { startedAt: current.startedAt, precedingMs } : null;
  const signature = JSON.stringify(timer);
  if (signature === widgetState) return;
  widgetState = signature;
  widgetWrites = widgetWrites.then(() => hub.chronos.widget(timer)).catch(error => {
    if (widgetState === signature) widgetState = "";
    console.warn("Не удалось обновить виджет Хроноса", error);
  });
}

async function finish(record, now = Date.now()) {
  if (record) await save({ ...record, timer: true, endedAt: Math.max(now, record.startedAt + 1) });
}
async function begin(name, resume, taskId) {
  const now = Date.now(), previous = active();
  const bookId = resume?.bookId ?? (bookTarget?.name === name.trim() ? bookTarget.id : undefined);
  const record = normalize({ id: newId(), name, startedAt: now, openedAt: now, endedAt: null, timer: true, taskId, seriesId: resume?.seriesId || resume?.id, color: resume?.color, bookId }, now);
  if (previous?.name === record.name) return;
  await finish(previous, now);
  await save(record);
  bookTarget = null;
  selected = today();
}
$("timer-form").onsubmit = event => {
  event.preventDefault();
  void run(async () => {
    await begin($("activity").value);
    $("activity").value = "";
  }, "timer-error");
};
$("stop").onclick = () => void run(() => finish(active()), "timer-error");

function resume(errorId, close = false) {
  void run(async () => {
    const previous = lastActivity();
    if (active() || !previous) return;
    await begin(previous.name, previous);
    if (close) quick.close();
  }, errorId);
}
$("continue").onclick = () => resume("timer-error");
$("quick-continue").onclick = () => resume("quick-error", true);
$("quick-pause").onclick = () => void run(() => finish(active()), "quick-error");
$("quick-stop").onclick = () => void run(async () => {
  await finish(active());
  quick.close();
}, "quick-error");

function readPins(value) {
  return Array.isArray(value) ? value.filter(name => typeof name === "string" && name.trim() && name.length <= 180) : [];
}
async function savePins(next) {
  await hub.data.set(pinsKey, next);
  pinned = next;
}
function sameName(a, b) { return a.toLocaleLowerCase("ru") === b?.toLocaleLowerCase("ru"); }
function renderQuick(current, latest) {
  const shown = current || latest;
  $("quick-name").textContent = shown?.name || "Таймер свободен";
  $("quick-elapsed").textContent = shown ? elapsed(earlierTime(shown) + (shown.endedAt ?? Date.now()) - shown.startedAt) : "";
  $("quick-pause").hidden = !current;
  $("quick-stop").hidden = !current;
  $("quick-adjust-start").hidden = !current;
  $("quick-continue").hidden = !!current || !latest;
  $("quick-start").textContent = current ? "Следующее" : "Старт";
  $("pins-empty").hidden = !!pinned.length;
  const list = $("pinned");
  list.innerHTML = pinned.map((name, index) => {
    const running = sameName(name, current?.name);
    return `<li data-active="${running}"><button type="button" class="quick-choice" data-quick-start="${index}"><i data-icon="${running ? "timer" : "play"}"></i><span>${esc(name)}</span></button>
      <button type="button" class="hub-btn hub-btn--sm hub-btn--quiet hub-btn--icon" data-quick-remove="${index}" aria-label="Открепить ${esc(name)}" title="Открепить"><i data-icon="x"></i></button></li>`;
  }).join("");
  H.icons(list);
}
function openQuick() {
  if (document.querySelector("dialog[open]")) return;
  const current = active(), latest = lastActivity();
  const suggestion = current?.name || latest?.name;
  $("quick-input").value = suggestion && !pinned.some(name => sameName(name, suggestion)) ? suggestion : "";
  showMessage("quick-error", "");
  renderQuick(current, latest);
  quick.showModal();
  ($("pinned").querySelector("button") || $("quick-input")).focus();
}
$("quick").onclick = openQuick;
$("quick-form").onsubmit = event => {
  event.preventDefault();
  const action = event.submitter?.value;
  void run(async () => {
    const input = $("quick-input"), name = input.value.trim();
    if (action === "pin") {
      if (!name || pinned.some(existing => sameName(existing, name))) throw Error("Это занятие уже закреплено или название пустое");
      await savePins([...pinned, name]);
    } else {
      await begin(name);
      quick.close();
    }
    input.value = "";
  }, "quick-error");
};
$("pinned").onclick = event => {
  const button = event.target.closest("button");
  if (!button) return;
  if (button.hasAttribute("data-quick-remove")) {
    const index = Number(button.dataset.quickRemove);
    void run(() => savePins(pinned.filter((_, i) => i !== index)), "quick-error");
  }
  if (button.hasAttribute("data-quick-start")) {
    const name = pinned[Number(button.dataset.quickStart)];
    void run(async () => {
      const previous = lastActivity();
      const resume = !active() && sameName(name, previous?.name) ? previous : undefined;
      await begin(name, resume);
      quick.close();
    }, "quick-error");
  }
};
quick.addEventListener("keydown", event => {
  if (!["ArrowDown", "ArrowUp"].includes(event.key) || event.target === $("quick-input")) return;
  const choices = [...$("pinned").querySelectorAll(".quick-choice")];
  if (!choices.length) return;
  event.preventDefault();
  const found = choices.indexOf(document.activeElement);
  const next = found < 0 ? (event.key === "ArrowDown" ? 0 : choices.length - 1) : (found + (event.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length;
  choices[next].focus();
});

function edit(record, mode) {
  if ($("record-dialog").open) return;
  editing = record || null;
  startOnly = mode === "start";
  const now = Date.now(), currentDay = selected === today();
  const finish = record?.endedAt ?? (record || currentDay ? now : +startOfDay(selected) + 12 * 3600000);
  const start = record?.startedAt ?? Math.max(+startOfDay(selected), finish - 30 * 60000);
  const form = $("record-form");
  if (startOnly) $("record-title").textContent = "Время занятия";
  else if (mode === "finish") $("record-title").textContent = "Завершить занятие";
  else $("record-title").textContent = record ? "Изменить занятие" : "Добавить занятие";
  form.elements.name.value = record?.name || "";
  form.elements.name.readOnly = startOnly;
  form.elements.startedAt.value = localInput(start);
  form.elements.endedAt.value = startOnly && record?.endedAt == null ? "" : localInput(finish);
  form.elements.endedAt.required = !startOnly;
  form.elements.endedAt.title = startOnly ? "Оставьте пустым, чтобы таймер продолжал идти" : "";
  $("record-color").hidden = startOnly;
  const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim();
  const commonColor = activityColors.get(record?.name, hub.data.peek);
  form.elements.colorScope.value = commonColor ? "name" : "entry";
  form.elements.customColor.checked = validColor(commonColor || record?.color);
  form.elements.color.disabled = !form.elements.customColor.checked;
  form.elements.color.value = commonColor || record?.color || (validColor(accent) ? accent : form.elements.color.defaultValue);
  $("delete").hidden = !record || !!mode;
  showMessage("record-error", "");
  $("record-dialog").showModal();
}
function verifyEditing() {
  if (editing && records.get(editing.id) !== editing) throw Error("Запись изменилась на другом устройстве. Откройте её снова");
}
$("record-form").elements.customColor.onchange = event => {
  const input = $("record-form").elements.color;
  input.disabled = !event.target.checked;
  if (!input.disabled) input.focus();
};
$("record-form").onsubmit = event => {
  event.preventDefault();
  void run(async () => {
    verifyEditing();
    const f = $("record-form").elements;
    const startedAt = +new Date(f.startedAt.value);
    if (startOnly && editing.seriesId && [...records.values()].some(part => part.id !== editing.id &&
      (part.id === editing.seriesId || part.seriesId === editing.seriesId) && part.endedAt > startedAt)) {
      throw Error("Начало пересекается с предыдущим отрезком занятия");
    }
    const record = normalize({ id: editing?.id ?? newId(), name: f.name.value, startedAt,
      endedAt: startOnly && !f.endedAt.value ? null : +new Date(f.endedAt.value), seriesId: editing?.seriesId, timer: editing?.timer || editing?.endedAt === null,
      openedAt: editing?.openedAt ?? (editing?.timer || editing?.endedAt === null ? editing.startedAt : undefined),
      bookId: editing?.bookId,
      color: startOnly || f.colorScope.value === "name" ? editing?.color : f.customColor.checked ? f.color.value : undefined });
    await save(record);
    if (!startOnly && f.colorScope.value === "name") await activityColors.set(hub.data, record.name, f.customColor.checked ? f.color.value : undefined);
    selected = dateKey(new Date(record.startedAt));
    $("record-dialog").close();
  }, "record-error");
};
$("delete").onclick = () => void run(async () => {
  verifyEditing();
  if (!editing || !confirm(`Удалить «${editing.name}»?`)) return;
  await hub.data.remove(key(editing.id));
  records.delete(editing.id);
  invalidate();
  $("record-dialog").close();
}, "record-error");
$("correct").onclick = () => { const current = active(); if (current) edit(current, "finish"); };
for (const id of ["adjust-start", "quick-adjust-start"]) {
  $(id).onclick = () => { const current = active(); if (current) edit(current, "start"); };
}
$("add").onclick = () => edit();
$("journal-date").onchange = e => { if (e.target.value) { selected = e.target.value; renderJournal(); } };
$("previous-day").onclick = () => { selected = shiftDay(selected, weekly ? -7 : -1); renderJournal(); };
$("next-day").onclick = () => { selected = shiftDay(selected, weekly ? 7 : 1); renderJournal(); };
document.addEventListener("click", e => {
  const button = e.target.closest("button");
  if (!button) return;
  const d = button.dataset;
  if (d.record && records.has(d.record)) edit(records.get(d.record));
  if (d.recent) { $("activity").value = d.recent; $("timer-form").requestSubmit(); }
  if (button.hasAttribute("data-close") && !busy && !importBusy) button.closest("dialog").close();
});

async function prepareImport(file) {
  let data;
  try { data = JSON.parse(await file.text()); }
  catch { throw Error("Выберите JSON-файл, экспортированный из Хроноса"); }
  if (!Array.isArray(data?.entries)) throw Error("В файле нет журнала Хроноса");
  const known = new Set(await hub.data.keys(prefix));
  const accepted = new Map();
  let skipped = 0;
  let duplicates = 0;
  const read = (raw, live) => {
    try {
      const startedAt = Number(raw?.startedAt), endedAt = live ? null : Number(raw?.endedAt);
      if (raw?.deletedAt) { skipped++; return; }
      const id = raw?.id || `old-${startedAt}-${endedAt ?? "active"}`;
      const entry = normalize({ id, name: raw?.name, startedAt, endedAt, seriesId: raw?.seriesId,
        color: raw?.color, timer: raw?.timer, openedAt: raw?.openedAt, bookId: raw?.bookId });
      if (known.has(key(id)) || accepted.has(id)) { duplicates++; return; }
      accepted.set(id, entry);
    } catch { skipped++; }
  };
  for (const entry of data.entries) read(entry, false);
  if (data.current) read(data.current, true);
  if (Array.isArray(data.running)) for (const entry of data.running) read(entry, true);
  importBatch = [...accepted.values()];
  $("import-summary").textContent = `Добавится ${importBatch.length}. Уже есть ${duplicates}. Пропущено ${skipped}.`;
  $("apply-import").disabled = !importBatch.length;
  showMessage("import-error", "");
  $("import-dialog").showModal();
}
$("import").onclick = async () => {
  showMessage("status", "");
  $("import").disabled = true;
  try {
    const [file] = await hub.files.pick({ accept: ".json,application/json" });
    if (file) await prepareImport(file);
  } catch (error) { showMessage("status", error.message); }
  finally { $("import").disabled = false; }
};
$("apply-import").onclick = async () => {
  if (importBusy) return;
  importBusy = true;
  $("apply-import").disabled = true;
  showMessage("import-error", "");
  let added = 0;
  try {
    for (const entry of importBatch) {
      if (!records.has(entry.id) && !await hub.data.get(key(entry.id))) { await save(entry); added++; }
    }
    $("import-dialog").close();
    showMessage("status", `Импортировано записей: ${added}`);
  } catch (error) { showMessage("import-error", `Добавлено ${added}. ${error.message}`); }
  finally { importBusy = false; $("apply-import").disabled = false; render(); }
};
$("import-dialog").addEventListener("cancel", e => { if (importBusy) e.preventDefault(); });
$("record-dialog").addEventListener("cancel", e => { if (busy) e.preventDefault(); });
quick.addEventListener("cancel", e => { if (busy) e.preventDefault(); });
$("export").onclick = async () => {
  if (nativeJournal) {
    try {
      const keys = await hub.data.keys(prefix);
      for (let i=0;i<keys.length;i+=64) {
        await Promise.all(keys.slice(i,i+64).map(async k=>{
          if (!records.has(k.slice((prefix+"r-").length))) applyRecord(k,await hub.data.get(k));
        }));
      }
    } catch (error) { showMessage("status",error.message); return; }
  }
  const all = nativeJournal ? timeline(records.values()).sort((a,b)=>b.startedAt-a.startedAt || a.id.localeCompare(b.id)) : recent();
  const entries = all.filter(r => r.endedAt !== null);
  const current = all.find(r=>r.endedAt===null) || null;
  const data = JSON.stringify({ version: 2, exportedAt: new Date().toISOString(), entries, current, running: all.filter(r => r.endedAt === null && r !== current) }, null, 2);
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([data], { type: "application/json" }));
  link.download = `chronos-${today()}.json`;
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
};

function applyRecord(storageKey, value) {
  if (!value || storageKey !== key(value.id) || !idPattern.test(value.id)) return;
  try { records.set(value.id, normalize(value, Infinity)); }
  catch { /* Повреждённая запись не участвует в таймере и статистике. */ }
}
const ready = (async () => {
  if (!nativeJournal) for (const storageKey of await hub.data.keys(prefix)) {
    applyRecord(storageKey, hub.data.peek(storageKey));
  }
  pinned = readPins(hub.data.peek(pinsKey));
  loaded = !nativeJournal;
  if (hub.resume?.weekly) $("journal-week").click();
  if (hub.resume?.expanded) $("journal-more").setAttribute("aria-expanded","true");
  hub.onSuspend?.(()=>busy || importBusy || $("import").disabled || $("activity").value || bookTarget ? null : {
    selected, weekly, expanded: $("journal-more").getAttribute("aria-expanded")==="true"
  });
  H.icons(document.body);
  await render();
  loaded = true;
})();
hub.data.watch(prefix, async (changes, { source }) => {
  if (source !== "external") return;
  await ready;
  invalidate();
  for (const change of changes) {
    if (change.deleted) records.delete(change.key.slice((prefix + "r-").length));
    else applyRecord(change.key, change.value);
  }
  render();
  for (const box of suggestions) box.update();
});
hub.data.watch(pinsKey, async (_, { source }) => {
  if (source !== "external") return;
  await ready;
  pinned = readPins(hub.data.peek(pinsKey));
  if (quick.open) renderQuick(active(), lastActivity());
  for (const box of suggestions) box.update();
});
hub.today.onAction(() => { selected = today(); render(); });
hub.apps.onOpen(async action => {
  await ready;
  if(action.open==="proposal" && typeof action.title==="string"){
    bookTarget=null;
    $("activity").value=action.title.slice(0,180);
    $("activity").focus();
    return;
  }
  if (action.open === "categories") { window.HubChronosCategories.open(action.date || selected); return; }
  if (action.open === "book-reading" && action.sourceApp === "books" && typeof action.title === "string" && idPattern.test(action.id || "")) {
    bookTarget = { id: action.id, name: "Чтение · " + action.title.trim() };
    $("activity").value = bookTarget.name;
    $("activity").focus();
    return;
  }
  if (action.open === "quick") { openQuick(); return; }
  if (action.open === "journal" && typeof action.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(action.date) && Number.isFinite(+startOfDay(action.date))) {
    selected = action.date; render(); return;
  }
  if (nativeJournal && action.open === "record" && idPattern.test(action.id) && !records.has(action.id)) applyRecord(key(action.id),await hub.data.get(key(action.id)));
  const record = action.open === "record" && records.get(action.id);
  if (record) { selected = dateKey(new Date(record.startedAt)); render(); edit(record); }
});
hub.on("chronos.today-start", async ({name,category,taskId}) => {
  await ready;
  await run(async () => {
    await begin(name, undefined, taskId);
    if (category) await hub.chronos.setCategory({kind:"assign",name:window.HubStatisticsModel.activityName(name),category});
  }, "timer-error");
});
hub.on("chronos.today-stop", async ({ id }) => {
  await ready;
  const timer = active();
  if (timer?.id === id) await run(() => finish(timer), "timer-error");
});
hub.on("app.visibility", visible => { if (visible && loaded) render(); });
setInterval(() => {
  if (hub.visible) {
    tick();
    const available = !!lastActivity();
    if (!$("continue-row").hidden && !available || quick.open && !$("quick-continue").hidden && !available) render();
  }
}, 1000);
