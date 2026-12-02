"use strict";

const $ = id => document.getElementById(id);
const H = window.HubUI;
const dateFormat = new Intl.DateTimeFormat("ru", { day: "numeric", month: "long", year: "numeric" });
const shortDate = new Intl.DateTimeFormat("ru", { day: "numeric", month: "short" });
const sessionCount = new Intl.PluralRules("ru");
const nameEncoder = new TextEncoder();
const esc = value => String(value).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pad = n => String(n).padStart(2, "0");
const dateKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const startOfDay = date => new Date(date + "T00:00");
const nextDate = (date, offset) => { const out = new Date(date); out.setDate(out.getDate() + offset); return out; };
const minute = 60000;
const unassigned = "unassigned";
const namedAssignments = "activity-categories/";
const legacyAssignments = "assignments/";
const calendarCategories = { study: "Учёба", work: "Работа", personal: "Личное" };
const colors = ["var(--accent)", "var(--success)", "color-mix(in srgb, var(--accent) 45%, var(--success))", "var(--warning)", "var(--danger)"];
let selected = dateKey(new Date()), period = "week", screen = "overview";
let records = [], report = null, reportPeriod = "", activityDirty = true, dataDirty = true, loading = false;
let visibleRecords = [], visibleActivities = [], categories = new Map(), customKeys = [], filter = "all", limit = 30;
const activityName = name => name.trim().replace(/\s+/g, " ").normalize("NFC");

function duration(ms) {
  const minutes = Math.floor(ms / minute);
  if (minutes < 1) return ms > 0 ? "< 1 мин" : "0 мин";
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours} ч${minutes % 60 ? ` ${minutes % 60} мин` : ""}` : `${minutes} мин`;
}

function range() {
  let start = startOfDay(selected);
  if (period === "month") start.setDate(1);
  if (period === "week") start = nextDate(start, -((start.getDay() + 6) % 7));
  const after = new Date(start);
  if (period === "month") after.setMonth(after.getMonth() + 1);
  else after.setDate(after.getDate() + (period === "week" ? 7 : 1));
  return { start, after, key: dateKey(start) + "/" + dateKey(after) };
}

function activityKey(name) {
  // Короткое имя файла и на ПК, и на телефоне. В значении хранится само название.
  let hash = 0xcbf29ce484222325n;
  for (const byte of nameEncoder.encode(name)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return namedAssignments + hash.toString(16);
}

function activityCategories() {
  const legacy = new Map();
  for (const { id, name, startedAt } of records) {
    const category = hub.data.peek(legacyAssignments + id);
    if (!categories.has(category)) continue;
    const label = activityName(name);
    const previous = legacy.get(label);
    if (!previous || startedAt > previous.startedAt || (startedAt === previous.startedAt && id > previous.id)) {
      legacy.set(label, { category, startedAt, id });
    }
  }
  const lookup = new Map();
  return name => {
    if (!lookup.has(name)) {
      const saved = hub.data.peek(activityKey(name));
      const id = saved && Object.hasOwn(saved, name) ? saved[name] : legacy.get(name)?.category;
      lookup.set(name, categories.has(id) ? id : unassigned);
    }
    return lookup.get(name);
  };
}

function categoryOptions(all = false) {
  return (all ? '<option value="all">Все категории</option>' : "") +
    `<option value="${unassigned}">Без категории</option>` +
    [...categories].map(([id, name]) => `<option value="${esc(id)}">${esc(name)}</option>`).join("");
}

function categoryColor(category) {
  if (category === unassigned) return "var(--text-muted)";
  if (category === "blocks") return colors[0];
  const hash = [...category].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) >>> 0, 0);
  return colors[1 + hash % (colors.length - 1)];
}

async function loadCategories() {
  customKeys = await hub.data.keys("categories/");
}

function buildCategories(blocks) {
  categories = new Map([["blocks", "Учебные блоки"], ...blocks.map(({ id, name }) => [id, name])]);
  for (const key of customKeys) {
    const name = hub.data.peek(key);
    if (typeof name === "string" && name.trim()) categories.set(key.slice("categories/".length), name);
  }
  if (filter !== "all" && filter !== unassigned && !categories.has(filter)) filter = "all";
}

function makeDays({ start, after }, plans, reviews) {
  const days = new Map();
  for (let d = start; d < after; d = nextDate(d, 1)) {
    const date = dateKey(d);
    days.set(date, { date, start: +d, after: +nextDate(d, 1), plan: 0, actual: 0, answers: 0 });
  }
  for (const plan of plans) days.get(plan.date).plan += (plan.minutes || 0) * minute;
  for (const review of reviews) days.get(review.date).answers = review.answers;
  const now = Date.now(), categoryFor = activityCategories(), activities = new Map();
  visibleRecords = [];
  for (const record of records) {
    const from = Math.max(record.startedAt, +start);
    const to = Math.min(record.endedAt ?? now, +after);
    if (from >= to) continue;
    const name = activityName(record.name), category = categoryFor(name);
    visibleRecords.push({ ...record, from, to, category });
    if (!activities.has(name)) activities.set(name, { name, category, ms: 0, sessions: 0, latest: 0 });
    const activity = activities.get(name);
    activity.ms += to - from;
    activity.sessions++;
    activity.latest = Math.max(activity.latest, from);
    for (let position = from; position < to;) {
      const day = days.get(dateKey(new Date(position)));
      const end = Math.min(to, day.after);
      day.actual += end - position;
      position = end;
    }
  }
  visibleActivities = [...activities.values()];
  return [...days.values()];
}

function renderTimeChart(days) {
  $("time-heading").textContent = period === "month" ? "План и факт по неделям" : "План и факт по дням";
  const columns = [];
  for (const day of days) {
    if (period === "month" && columns.length && columns.at(-1).length < 7 && new Date(day.start).getDay() !== 1) columns.at(-1).push(day);
    else columns.push([day]);
  }
  const buckets = columns.map(column => ({
    label: column.length > 1 ? `${column[0].date.slice(-2)}–${column.at(-1).date.slice(-2)}` : column[0].date.slice(-2),
    plan: column.reduce((n, d) => n + d.plan, 0), actual: column.reduce((n, d) => n + d.actual, 0),
  }));
  const peak = Math.max(0, ...buckets.map(({ plan, actual }) => Math.max(plan, actual))) / minute;
  const step = peak > 240 ? Math.ceil(peak / 240) * 60 : (peak > 60 ? Math.ceil(peak / 60) * 15 : 15);
  const ceiling = step * 4 * minute;
  const ticks = Array.from({ length: 5 }, (_, i) => duration((4 - i) * step * minute));
  const bar = (value, css) => `<span class="${css}" style="--bar-height:${100 * value / ceiling}%"></span>`;
  $("time-chart").innerHTML = `<div class="chart-grid" aria-hidden="true">
    <div class="chart-axis">${ticks.map(tick => `<span>${tick}</span>`).join("")}</div>
    <div class="chart-bars">${buckets.map(d => `<div class="chart-pair" title="${d.label} · План ${esc(duration(d.plan))} · Факт ${esc(duration(d.actual))}">${bar(d.plan, "planned")}${bar(d.actual, "actual")}</div>`).join("")}</div>
    <div class="chart-labels">${buckets.map(d => `<span>${d.label}</span>`).join("")}</div>
  </div>`;
  $("time-table").innerHTML = `<table class="stats-table"><thead><tr><th>Дата</th><th>План</th><th>Факт</th></tr></thead><tbody>${
    days.map(d => `<tr><th scope="row">${shortDate.format(d.start)}</th><td>${esc(duration(d.plan))}</td><td>${esc(duration(d.actual))}</td></tr>`).join("")
  }</tbody></table>`;
}

function categoryDistribution() {
  const groups = new Map();
  for (const { category, ms } of visibleActivities) {
    groups.set(category, (groups.get(category) || 0) + ms);
  }
  return [...groups].sort((a, b) => b[1] - a[1]);
}

function renderCategoryChart(distributed, total) {
  if (!total) return '<p class="hub-muted">Нет записанного времени за этот период.</p>';
  let from = 0;
  const segments = distributed.map(([id, ms]) => {
    const to = from + 100 * ms / total;
    const segment = `${categoryColor(id)} ${from}% ${Math.min(100, to)}%`;
    from = to;
    return segment;
  });
  const rows = distributed.map(([id, ms]) => `<li class="stat-line"><span><i class="swatch" style="--swatch:${categoryColor(id)}"></i>${
    esc(categories.get(id) || "Без категории")
  }</span><b>${esc(duration(ms))} · ${Math.round(100 * ms / total)}%</b></li>`);
  return `<div class="donut" style="--segments:conic-gradient(${segments.join(",")})" aria-hidden="true"><b>Хронос</b></div>
    <ul class="category-legend">${rows.join("")}</ul>`;
}

function renderOverview(days, plans, reviews) {
  const total = days.reduce((sum, d) => sum + d.actual, 0);
  const plan = days.reduce((sum, d) => sum + d.plan, 0);
  const answers = reviews.reduce((sum, day) => sum + day.answers, 0);
  const graded = reviews.reduce((sum, day) => sum + day.graded, 0);
  const remembered = reviews.reduce((sum, day) => sum + day.remembered, 0);
  $("stats-total").textContent = duration(total);
  $("stats-count").textContent = visibleRecords.length;
  $("stats-plan").textContent = plan || report ? duration(plan) : "—";
  $("stats-plan-info").textContent = `Событий в календаре · ${plans.length}`;
  $("stats-reviews").textContent = report ? answers : "—";
  $("stats-reviews-info").textContent = graded ? `Ответов · ${Math.round(100 * remembered / graded)}% «помню»` : "Ответов за период";
  $("stats-empty").hidden = !!total;
  $("stats-groups").innerHTML = [...visibleActivities].sort((a, b) => b.ms - a.ms).map(({ name, ms }) =>
    `<li><div class="stat-line"><span>${esc(name)}</span><b>${esc(duration(ms))} · ${Math.round(100 * ms / total)}%</b></div>
    <progress value="${ms}" max="${total}" aria-label="${esc(name)}"></progress></li>`).join("");
  renderTimeChart(days);
  $("category-chart").innerHTML = renderCategoryChart(categoryDistribution(), total);
  const max = Math.max(1, ...days.map(d => d.answers));
  $("review-chart").innerHTML = answers ? `<ul class="reviews-list">${days.filter(d => d.answers).map(d =>
    `<li><span>${shortDate.format(d.start)}</span><progress aria-label="Ответы за ${shortDate.format(d.start)}" value="${d.answers}" max="${max}"></progress><b>${d.answers}</b></li>`).join("")}</ul>`
    : '<p class="hub-muted">За этот период ответов пока нет.</p>';
}

function renderCategoryScreen(diary) {
  const distributed = categoryDistribution();
  const manual = new Map();
  for (const entry of diary) {
    if (entry.type === "blocks" && categories.has(entry.id)) manual.set(entry.id, (manual.get(entry.id) || 0) + entry.minutes * minute);
  }
  const tracked = new Map(distributed);
  $("category-totals").innerHTML = `<table class="stats-table"><thead><tr><th>Категория</th><th>Хронос</th><th>Дневник плана</th></tr></thead><tbody>${
    [[unassigned, "Без категории"], ...categories].map(([id, name]) => `<tr><th scope="row"><i class="swatch" style="--swatch:${categoryColor(id)}"></i> ${esc(name)}</th>
    <td>${esc(duration(tracked.get(id) || 0))}</td><td>${manual.has(id) ? esc(duration(manual.get(id))) : "—"}</td></tr>`).join("")
  }</tbody></table>`;
  $("category-filter").innerHTML = categoryOptions(true);
  $("category-filter").value = filter;
  renderCategoryRecords();
}

function renderCategoryRecords() {
  const matches = visibleActivities.filter(a => filter === "all" || a.category === filter)
    .sort((a, b) => b.latest - a.latest || a.name.localeCompare(b.name, "ru"));
  const shown = matches.slice(0, limit);
  $("category-records").innerHTML = shown.map(({ name, ms, sessions }) => {
    const count = { one: "запись", few: "записи", many: "записей" }[sessionCount.select(sessions)] || "записей";
    return `<li><div><strong>${esc(name)}</strong><small>${esc(duration(ms))} · ${sessions} ${count}</small></div>
      <select class="hub-input" aria-label="Категория: ${esc(name)}" data-activity="${esc(name)}">${categoryOptions()}</select></li>`;
  }).join("") || '<li class="hub-muted">За этот период нет занятий с выбранной категорией.</li>';
  $("category-records").querySelectorAll("select").forEach((select, i) => { select.value = shown[i].category; });
  $("category-more").hidden = matches.length <= limit;
}

function render() {
  const dates = range(), current = reportPeriod === dates.key;
  $("period-label").textContent = period === "day" ? dateFormat.format(dates.start) :
    `${shortDate.format(dates.start)} — ${dateFormat.format(+dates.after - 1)}`;
  $("stats-state").hidden = current || !loading;
  $("stats-retry").hidden = loading || $("stats-error").hidden || !(dataDirty || activityDirty);
  $("stats-export").disabled = !current || loading;
  const { plans = [], reviews = [], diary = [], blocks = [] } = (current ? report : null) || {};
  buildCategories(report?.blocks || blocks);
  const days = makeDays(dates, plans, reviews);
  $("stats-overview").hidden = screen !== "overview" || (!report && !records.length && loading);
  $("stats-categories").hidden = screen !== "categories";
  if (screen === "overview") renderOverview(days, plans, reviews);
  else renderCategoryScreen(diary);
}

async function refresh() {
  if (!hub.visible || loading || !(dataDirty || activityDirty)) return;
  const dates = range();
  const readActivity = activityDirty, readData = dataDirty;
  activityDirty = dataDirty = false;
  loading = true;
  render();
  try {
    const [activity, stats] = await Promise.all([
      readActivity ? hub.stats.activity() : records,
      readData ? hub.stats.report(dateKey(dates.start), dateKey(dates.after)) : report,
    ]);
    records = activity;
    if (dates.key === range().key) {
      report = stats;
      reportPeriod = dates.key;
    }
    $("stats-error").hidden = true;
  } catch (error) {
    activityDirty ||= readActivity;
    dataDirty ||= readData;
    if (hub.visible && dates.key === range().key) {
      $("stats-error").textContent = `Не удалось загрузить статистику. ${error.message || ""}`.trim();
      $("stats-error").hidden = false;
      return;
    }
  } finally {
    loading = false;
    render();
  }
  void refresh();
}

function changePeriod() {
  limit = 30;
  dataDirty = true;
  void refresh();
}

function shiftPeriod(offset) {
  const { start } = range();
  if (period === "month") start.setMonth(start.getMonth() + offset);
  else start.setDate(start.getDate() + offset * (period === "week" ? 7 : 1));
  const next = dateKey(start);
  if (!/^2\d{3}-/.test(next)) return;
  selected = next;
  changePeriod();
}

function showScreen(value) {
  screen = value;
  document.querySelectorAll(".stats-nav [data-screen]").forEach(button => {
    if (button.dataset.screen !== "planner") button.setAttribute("aria-pressed", String(button.dataset.screen === value));
  });
  $("category-message").hidden = true;
  render();
  window.scrollTo(0, 0);
}

function showError(error) {
  $("stats-error").textContent = error.message || "Не удалось выполнить действие";
  $("stats-error").hidden = false;
}

$("stats-retry").onclick = () => { void refresh(); };
$("stats-prev").onclick = () => shiftPeriod(-1);
$("stats-next").onclick = () => shiftPeriod(1);
for (const button of document.querySelectorAll("[data-period]")) button.onclick = () => {
  period = button.dataset.period;
  document.querySelectorAll("[data-period]").forEach(el => el.setAttribute("aria-pressed", String(el === button)));
  changePeriod();
};

for (const button of document.querySelectorAll("[data-screen]")) button.onclick = () => {
  const value = button.dataset.screen;
  if (value !== "planner") showScreen(value);
  hub.stats.screen(value).catch(showError);
};
$("review-details").onclick = () => hub.stats.screen("review").catch(showError);
hub.apps.onOpen(action => {
  const target = action.open === "categories" ? "categories" : "overview";
  if (target !== screen) showScreen(target);
});

$("category-filter").onchange = e => { filter = e.target.value; limit = 30; renderCategoryRecords(); };
$("category-more").onclick = () => { limit += 30; renderCategoryRecords(); };
$("category-form").onsubmit = async e => {
  e.preventDefault();
  const input = $("category-name"), name = input.value.trim();
  if (!name) return;
  if ([...categories.values()].some(value => value.toLocaleLowerCase("ru") === name.toLocaleLowerCase("ru"))
    || name.toLocaleLowerCase("ru") === "без категории") {
    categoryMessage("Такая категория уже есть.");
    return;
  }
  const button = e.submitter || e.target.querySelector("button");
  button.disabled = true;
  try {
    const id = Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, "0")).join("");
    await hub.data.set(`categories/custom-${id}`, name);
    input.value = "";
    categoryMessage(`Категория «${name}» добавлена.`);
  } catch (error) { categoryMessage(`Не удалось добавить категорию. ${error.message}`); }
  finally { button.disabled = false; }
};
$("category-records").onchange = async e => {
  const select = e.target.closest("select[data-activity]");
  if (!select) return;
  const name = select.dataset.activity, key = activityKey(name);
  select.disabled = true;
  try {
    await hub.data.set(key, { ...hub.data.peek(key), [name]: select.value });
    categoryMessage("Категория занятия сохранена.");
  } catch (error) { categoryMessage(`Не удалось сохранить категорию. ${error.message}`); }
  finally { select.disabled = false; }
};

function categoryMessage(message) {
  $("category-message").textContent = message;
  $("category-message").hidden = false;
}

const csvFields = {
  source: "Источник", date: "Дата", title: "Название", note: "Заметка", category: "Категория", start: "Начало",
  end: "Конец", minutes: "Минуты", answers: "Ответы", graded: "Оценено", remembered: "Помню", sessions: "Сессии", value: "Отметка",
};
function csvCell(value) {
  if (value === undefined || value === null) return "";
  const text = typeof value === "string" && /^[\s\u0000-\u001f]*[=+@\-]/u.test(value) ? "'" + value : String(value);
  return '"' + text.replaceAll('"', '""') + '"';
}

function exportRows(data) {
  const sources = new Set(data.getAll("source"));
  const chosen = $("export-category").value;
  const rows = [];
  if (sources.has("calendar")) for (const event of report.plans) {
    rows.push({ source: "Календарь", date: event.date, title: event.title, note: event.note,
      category: Object.hasOwn(calendarCategories, event.category) ? calendarCategories[event.category] : "", start: event.time, minutes: event.minutes });
  }
  if (sources.has("chronos")) for (const record of visibleRecords) {
    if (chosen !== "all" && record.category !== chosen) continue;
    rows.push({ source: "Хронос", date: dateKey(new Date(record.from)), title: record.name,
      category: categories.get(record.category) || "Без категории", start: new Date(record.from).toISOString(),
      end: new Date(record.to).toISOString(), minutes: Math.round(100 * (record.to - record.from) / minute) / 100 });
  }
  if (sources.has("repetition")) for (const { date, answers, graded, remembered, sessions, seconds } of report.reviews) {
    rows.push({ source: "Повторение", date, answers, graded, remembered, sessions, minutes: Math.round(100 * seconds / 60) / 100 });
  }
  if (sources.has("diary")) for (const { date, title, minutes, value } of report.diary) {
    rows.push({ source: "Дневник плана", date, title, minutes, value });
  }
  for (const row of rows) {
    if (!data.has("notes")) delete row.note;
    if (!data.has("titles")) delete row.title;
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date));
}

function exportState() {
  const form = $("export-form");
  const sources = new FormData(form).getAll("source");
  $("export-category-field").hidden = !sources.includes("chronos");
  form.elements.notes.disabled = !sources.includes("calendar");
  $("export-save").disabled = !sources.length;
}

$("stats-export").onclick = () => {
  $("export-category").innerHTML = categoryOptions(true);
  $("export-category").value = screen === "categories" ? filter : "all";
  $("export-dates").textContent = $("period-label").textContent;
  exportState();
  $("export-dialog").showModal();
};
$("export-form").onchange = exportState;
$("export-cancel").onclick = () => $("export-dialog").close();
$("export-form").onsubmit = e => {
  e.preventDefault();
  if (!report || reportPeriod !== range().key) return;
  const data = new FormData(e.target);
  const rows = exportRows(data);
  const { start, after } = range();
  const period = { from: dateKey(start), through: dateKey(new Date(+after - 1)) };
  const format = data.get("format");
  const fields = Object.keys(csvFields).filter(key => key === "source" || key === "date" || rows.some(row => Object.hasOwn(row, key)));
  const csv = () => "\uFEFF" + [fields.map(key => csvCell(csvFields[key])).join(","),
    ...rows.map(row => fields.map(key => csvCell(row[key])).join(","))].join("\r\n");
  const json = () => JSON.stringify({ period, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, rows }, null, 2);
  const file = new Blob([format === "json" ? json() : csv()], { type: format === "json" ? "application/json" : "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(file), link = document.createElement("a");
  link.href = url;
  link.download = `hub-statistics-${period.from}_${period.through}.${format}`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  $("export-dialog").close();
};

hub.on("stats.activity-changed", () => { activityDirty = true; void refresh(); });
hub.on("stats.report-changed", () => { dataDirty = true; void refresh(); });
hub.on("app.visibility", visible => { if (visible) { render(); void refresh(); } });
hub.data.watch("categories/", () => { void loadCategories().then(render).catch(showError); });
hub.data.watch(legacyAssignments, render);
hub.data.watch(namedAssignments, render);
setInterval(() => { if (hub.visible && records.some(record => record.endedAt === null)) render(); }, 60000);
H.icons(document.body);
void loadCategories().then(() => { showScreen(hub.stats.initialScreen === "categories" ? "categories" : "overview"); void refresh(); }).catch(showError);
