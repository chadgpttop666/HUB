"use strict";

const $ = id => document.getElementById(id);
const H = window.HubUI;
const prefix = "records/";
const records = new Map();
const idPattern = /^[a-zA-Z0-9._-]{1,90}$/;
const dateFormat = new Intl.DateTimeFormat("ru", { day: "numeric", month: "long", year: "numeric" });
const shortDate = new Intl.DateTimeFormat("ru", { day: "numeric", month: "short" });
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
const recent = () => [...records.values()].sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id));
function active() {
  let latest;
  for (const record of records.values()) {
    if (record.endedAt === null && (!latest || record.startedAt > latest.startedAt || record.startedAt === latest.startedAt && record.id < latest.id)) latest = record;
  }
  return latest;
}
let selected = today(), statsDate = selected, tab = "journal", period = "week";
let editing = null, importBatch = [], busy = false, importBusy = false, loaded = false;
let displayedTimer;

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
  const { id, startedAt, endedAt } = raw || {};
  if (typeof id !== "string" || !idPattern.test(id) || !name || name.length > 180) throw Error("Проверьте название занятия");
  if (!Number.isSafeInteger(startedAt) || startedAt <= 0 || startedAt > now) throw Error("Укажите время начала в прошлом");
  if (endedAt !== null && (!Number.isSafeInteger(endedAt) || endedAt <= startedAt || endedAt > now)) {
    throw Error("Время окончания должно быть позже начала и уже наступить");
  }
  return { id, name, startedAt, endedAt };
}

async function save(record) {
  await hub.data.set(key(record.id), record);
  records.set(record.id, record);
}
async function run(action, errorId) {
  if (busy || !loaded) return;
  busy = true;
  showMessage(errorId, "");
  try { await action(); }
  catch (error) { showMessage(errorId, error.message || String(error)); }
  finally { busy = false; render(); }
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

function renderTimer(current) {
  displayedTimer = current;
  $("activity-title").textContent = current?.name || "Чем сейчас занят?";
  $("timer").hidden = !current;
  $("timer").textContent = current ? elapsed(Date.now() - current.startedAt) : "";
  $("started").textContent = current ? `С ${clock.format(current.startedAt)}` : "";
  $("running-info").hidden = !current;
  $("start").textContent = current ? "Следующее" : "Старт";
  $("activity").placeholder = current ? "Следующее занятие" : "Например, чтение книги";
  $("stop").hidden = !current;
  const names = [...new Set(recent().filter(r => r.endedAt !== null && r.name !== current?.name).map(r => r.name))].slice(0, 5);
  $("recents").innerHTML = names.map(name => `<button class="hub-btn hub-btn--sm hub-btn--quiet" type="button" data-recent="${esc(name)}" title="${esc(name)}">${esc(name)}</button>`).join("");
  $("recents").hidden = !names.length;
}
function renderJournal() {
  const start = +startOfDay(selected), end = +startOfDay(shiftDay(selected, 1)), now = Date.now();
  $("journal-date").value = selected;
  $("selected-title").textContent = selected === today() ? "Сегодня" : dateFormat.format(start);
  const items = recent().filter(r => inRange(r, start, end, now) > 0 || r.endedAt === null && r.startedAt >= start && r.startedAt < end);
  $("journal-empty").hidden = !!items.length;
  $("log").innerHTML = items.map(r => {
    const from = r.startedAt < start ? "00:00" : clock.format(r.startedAt);
    const until = r.endedAt === null ? (now >= end ? "24:00" : "идёт") : r.endedAt >= end ? "24:00" : clock.format(r.endedAt);
    return `<li><button class="log-row" type="button" data-record="${esc(r.id)}"><span><strong>${esc(r.name)}</strong><small>${from} — ${until}</small></span><span class="duration">${esc(duration(inRange(r, start, end, now)))}</span></button></li>`;
  }).join("");
}
function range() {
  const d = startOfDay(statsDate);
  if (period === "month") d.setDate(1);
  if (period === "week") d.setDate(d.getDate() - (d.getDay() + 6) % 7);
  d.setHours(0, 0, 0, 0);
  const end = new Date(d);
  if (period === "month") end.setMonth(end.getMonth() + 1);
  else end.setDate(end.getDate() + (period === "week" ? 7 : 1));
  end.setHours(0, 0, 0, 0);
  return [d, end];
}
function renderStats() {
  const [start, end] = range(), now = Date.now(), groups = new Map();
  let count = 0, total = 0;
  for (const record of records.values()) {
    const ms = inRange(record, +start, +end, now);
    if (!ms) continue;
    total += ms;
    count++;
    groups.set(record.name, (groups.get(record.name) || 0) + ms);
  }
  $("period-label").textContent = period === "day" ? dateFormat.format(start) : `${shortDate.format(start)} — ${dateFormat.format(new Date(+end - 1))}`;
  $("stats-total").textContent = duration(total);
  $("stats-count").textContent = count;
  $("stats-empty").hidden = !!count;
  $("stats-groups").innerHTML = [...groups].sort((a, b) => b[1] - a[1]).map(([name, ms]) => `<li><div class="stat-line"><span>${esc(name)}</span><b>${esc(duration(ms))} · ${Math.round(100 * ms / total)}%</b></div><progress value="${ms}" max="${total}" aria-label="${esc(name)}"></progress></li>`).join("");
}
function card(current) {
  const start = +startOfDay(today()), end = +startOfDay(shiftDay(today(), 1)), now = Date.now();
  const tracked = [...records.values()].reduce((ms, r) => ms + inRange(r, start, end, now), 0);
  void hub.today.set({ main: current?.name || (tracked ? `Сегодня: ${duration(tracked)}` : "Таймер свободен"), note: current ? `Идёт ${duration(now - current.startedAt)} · с ${clock.format(current.startedAt)}` : "", action: { label: "Открыть", open: "journal" } }).catch(console.error);
}
function render() {
  const current = active();
  renderTimer(current);
  if (tab === "journal") renderJournal(); else renderStats();
  card(current);
}
function chooseTab(value) {
  tab = value;
  $("journal").hidden = value !== "journal";
  $("stats").hidden = value !== "stats";
  document.querySelectorAll("[data-tab]").forEach(button => button.setAttribute("aria-pressed", String(button.dataset.tab === value)));
  render();
}

$("timer-form").onsubmit = event => {
  event.preventDefault();
  void run(async () => {
    const now = Date.now(), previous = active();
    const record = normalize({ id: newId(), name: $("activity").value, startedAt: now, endedAt: null }, now);
    if (previous) await save({ ...previous, endedAt: Math.max(now, previous.startedAt + 1) });
    await save(record);
    $("activity").value = "";
    selected = today();
  }, "timer-error");
};
$("stop").onclick = () => void run(async () => {
  const record = active();
  if (record) await save({ ...record, endedAt: Math.max(Date.now(), record.startedAt + 1) });
}, "timer-error");

function edit(record, correction = false) {
  if ($("record-dialog").open) return;
  editing = record || null;
  const now = Date.now(), currentDay = selected === today();
  const finish = record?.endedAt ?? (record || currentDay ? now : +startOfDay(selected) + 12 * 3600000);
  const start = record?.startedAt ?? Math.max(+startOfDay(selected), finish - 30 * 60000);
  const form = $("record-form");
  if (correction) $("record-title").textContent = "Завершить занятие";
  else $("record-title").textContent = record ? "Изменить занятие" : "Добавить занятие";
  form.elements.name.value = record?.name || "";
  form.elements.startedAt.value = localInput(start);
  form.elements.endedAt.value = localInput(finish);
  $("delete").hidden = !record || correction;
  showMessage("record-error", "");
  $("record-dialog").showModal();
}
function verifyEditing() {
  if (editing && records.get(editing.id) !== editing) throw Error("Запись изменилась на другом устройстве. Откройте её снова");
}
$("record-form").onsubmit = event => {
  event.preventDefault();
  void run(async () => {
    verifyEditing();
    const f = $("record-form").elements;
    const record = normalize({ id: editing?.id ?? newId(), name: f.name.value, startedAt: +new Date(f.startedAt.value), endedAt: +new Date(f.endedAt.value) });
    await save(record);
    selected = dateKey(new Date(record.startedAt));
    $("record-dialog").close();
  }, "record-error");
};
$("delete").onclick = () => void run(async () => {
  verifyEditing();
  if (!editing || !confirm(`Удалить «${editing.name}»?`)) return;
  await hub.data.remove(key(editing.id));
  records.delete(editing.id);
  $("record-dialog").close();
}, "record-error");
$("correct").onclick = () => { const current = active(); if (current) edit(current, true); };
$("add").onclick = () => edit();
$("journal-date").onchange = e => { if (e.target.value) { selected = e.target.value; renderJournal(); } };
$("previous-day").onclick = () => { selected = shiftDay(selected, -1); renderJournal(); };
$("next-day").onclick = () => { selected = shiftDay(selected, 1); renderJournal(); };
function shiftPeriod(offset) {
  const [start] = range();
  if (period === "month") start.setMonth(start.getMonth() + offset);
  else start.setDate(start.getDate() + offset * (period === "week" ? 7 : 1));
  statsDate = dateKey(start);
  renderStats();
}
$("stats-prev").onclick = () => shiftPeriod(-1);
$("stats-next").onclick = () => shiftPeriod(1);
document.addEventListener("click", e => {
  const button = e.target.closest("button");
  if (!button) return;
  const d = button.dataset;
  if (d.tab) chooseTab(d.tab);
  if (d.record && records.has(d.record)) edit(records.get(d.record));
  if (d.recent) { $("activity").value = d.recent; $("timer-form").requestSubmit(); }
  if (d.period) {
    period = d.period;
    document.querySelectorAll("[data-period]").forEach(el => el.setAttribute("aria-pressed", String(el === button)));
    renderStats();
  }
  if (button.hasAttribute("data-close") && !busy && !importBusy) button.closest("dialog").close();
});

async function prepareImport(file) {
  let data;
  try { data = JSON.parse(await file.text()); }
  catch { throw Error("Выберите JSON-файл, экспортированный из Хроноса"); }
  if (!Array.isArray(data?.entries)) throw Error("В файле нет журнала Хроноса");
  const accepted = new Map();
  let skipped = 0;
  let duplicates = 0;
  const read = (raw, live) => {
    try {
      const startedAt = Number(raw?.startedAt), endedAt = live ? null : Number(raw?.endedAt);
      if (raw?.deletedAt) { skipped++; return; }
      const id = raw?.id || `old-${startedAt}-${endedAt ?? "active"}`;
      const entry = normalize({ id, name: raw?.name, startedAt, endedAt });
      if (records.has(id) || accepted.has(id)) { duplicates++; return; }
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
      if (!records.has(entry.id)) { await save(entry); added++; }
    }
    $("import-dialog").close();
    showMessage("status", `Импортировано записей: ${added}`);
  } catch (error) { showMessage("import-error", `Добавлено ${added}. ${error.message}`); }
  finally { importBusy = false; $("apply-import").disabled = false; render(); }
};
$("import-dialog").addEventListener("cancel", e => { if (importBusy) e.preventDefault(); });
$("record-dialog").addEventListener("cancel", e => { if (busy) e.preventDefault(); });
$("export").onclick = () => {
  const entries = recent().filter(r => r.endedAt !== null);
  const current = active() || null;
  const data = JSON.stringify({ version: 2, exportedAt: new Date().toISOString(), entries, current, running: recent().filter(r => r.endedAt === null && r !== current) }, null, 2);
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
  for (const storageKey of await hub.data.keys(prefix)) {
    applyRecord(storageKey, hub.data.peek(storageKey));
  }
  loaded = true;
  H.icons(document.body);
  render();
})();
hub.data.watch(prefix, async (changes, { source }) => {
  if (source !== "external") return;
  await ready;
  for (const change of changes) {
    if (change.deleted) records.delete(change.key.slice((prefix + "r-").length));
    else applyRecord(change.key, change.value);
  }
  render();
});
hub.today.onAction(() => { selected = today(); chooseTab("journal"); });
hub.apps.onOpen(async action => {
  await ready;
  const record = action.open === "record" && records.get(action.id);
  if (record) { selected = dateKey(new Date(record.startedAt)); chooseTab("journal"); edit(record); }
});
hub.on("app.visibility", visible => { if (visible && loaded) render(); });
setInterval(() => {
  if (hub.visible && displayedTimer) $("timer").textContent = elapsed(Date.now() - displayedTimer.startedAt);
}, 1000);
setInterval(() => { if (loaded) card(active()); }, 60000);
