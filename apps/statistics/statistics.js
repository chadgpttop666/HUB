"use strict";

const $ = id => document.getElementById(id);
const H = window.HubUI;
const dateFormat = new Intl.DateTimeFormat("ru", { day: "numeric", month: "long", year: "numeric" });
const shortDate = new Intl.DateTimeFormat("ru", { day: "numeric", month: "short" });
const weekdayName = new Intl.DateTimeFormat("ru", { weekday: "long" });
const esc = value => String(value).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pad = n => String(n).padStart(2, "0");
const dateKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const startOfDay = date => new Date(date + "T00:00");
const nextDate = (date, offset) => { const out = new Date(date); out.setDate(out.getDate() + offset); return out; };
const minute = 60000;
const { unassigned, namedAssignments, legacyAssignments, activityName, activityCategories, duration, diaryDays } = window.HubStatisticsModel;
const calendarCategories = { study: "Учёба", work: "Работа", personal: "Личное" };
const palette = ["#f0b46a", "#70cfe7", "#ad99e7", "#8dcc93", "#ee8b91", "#ddd164", "#69bfae", "#d997e0",
  "#a7bded", "#bacc7d", "#e7a18a", "#7bb3ee"];
const colors = palette.slice(0, 5);
const categoryDisplayKey = "category-display/";
const validColor = value => typeof value === "string" && /^#[\da-f]{6}$/i.test(value);
const categoryDisplay = id => hub.data.peek(categoryDisplayKey + id) || {};
let selected = dateKey(new Date()), period = "week", screen = "dashboard", distribution = "category";
let records = [], report = null, reportPeriod = "", activityDirty = true, dataDirty = true, loading = false;
let visibleRecords = [], visibleActivities = [], categories = new Map(), customKeys = [];
let visibleDays = [];
let olderHistory = [], historyCursor = "", historyLoading = false, historyDone = false, historyRequest = 0;
function periodDays() { return {day:1, week:7, month:30}[period]; }
function range() {
  const after = nextDate(startOfDay(selected), 1);
  const start = nextDate(after, -periodDays());
  return { start, after, key: dateKey(start) + "/" + dateKey(after) };
}

function categoryOptions(all = false) {
  return (all ? '<option value="all">Все категории</option>' : "") +
    `<option value="${unassigned}">Без категории</option>` +
    [...categories].map(([id, name]) => `<option value="${esc(id)}">${esc(name)}</option>`).join("");
}

function categoryColor(category) {
  const { color } = categoryDisplay(category);
  if (validColor(color)) return color;
  if (category === unassigned) return "#a0a49e";
  const index = [...categories.keys()].indexOf(category);
  if (index < palette.length) return palette[Math.max(0, index)];
  const hue = (index * 0.61803398875) % 1;
  const channel = shift => {
    const value = (hue * 6 + shift) % 6;
    return Math.round(112 + 111 * Math.max(0, Math.min(1, value, 4 - value))).toString(16).padStart(2, "0");
  };
  return `#${channel(5)}${channel(3)}${channel(1)}`;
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
}

// Keep detail rows for the ledger and export. Use precomputed daily series
// only while they match the displayed period at the same instant, including the running timer.
function currentChart() {
  if (activityDirty || dataDirty || loading || reportPeriod !== range().key || !report?.chart) return null;
  return report.chart;
}
function makeDays({ start, after }, plans, reviews) {
  const days = new Map();
  for (let d = start; d < after; d = nextDate(d, 1)) {
    const date = dateKey(d);
    days.set(date, { date, start: +d, after: +nextDate(d, 1), plan: 0, actual: 0, answers: 0, tracked: new Map(), activities: new Map() });
  }
  const chart = currentChart();
  if (chart) for (const [index,day] of [...days.values()].entries()) {
    day.actual = chart.totals[index];
    day.tracked = new Map(Object.entries(chart.days[index]));
  }
  for (const plan of plans) days.get(plan.date).plan += (plan.minutes || 0) * minute;
  for (const review of reviews) days.get(review.date).answers = review.answers;
  const now = chart?.at ?? Date.now(), categoryFor = activityCategories(records, categories, key => hub.data.peek(key)), activities = new Map();
  visibleRecords = [];
  const parts=chart?.records ? chart.records.map(record=>({record,start:Math.max(record.from,+start),end:Math.min(record.endedAt??now,+after)}))
    : window.HubStatisticsModel.intervals(records, +start, +after, now);
  for (const { record, start: from, end: to } of parts) {
    if (from >= to) continue;
    const name = activityName(record.name), category = record.category ?? categoryFor(name);
    visibleRecords.push({ ...record, from, to, category });
    if (!activities.has(name)) activities.set(name, { name, category, ms: 0, sessions: 0, latest: 0 });
    const activity = activities.get(name);
    activity.ms += to - from;
    activity.sessions++;
    activity.latest = Math.max(activity.latest, from);
    for (let position = from; position < to;) {
      const day = days.get(dateKey(new Date(position)));
      const end = Math.min(to, day.after);
      if (!chart) day.actual += end - position;
      day.activities.set(name, (day.activities.get(name) || 0) + end - position);
      if (!chart) day.tracked.set(category, (day.tracked.get(category) || 0) + end - position);
      position = end;
    }
  }
  visibleActivities = [...activities.values()];
  return [...days.values()];
}

function chartColumns(days) {
  const columns = [];
  for (const day of days) {
    if (period === "month" && columns.length && startOfDay(day.date).getDay() !== 1) columns.at(-1).push(day);
    else columns.push([day]);
  }
  return columns;
}

function barChart(days, series, tick, stepFor, stacked = false) {
  const buckets = chartColumns(days).map(column => ({
    label: column.length > 1 ? `${column[0].date.slice(-2)}–${column.at(-1).date.slice(-2)}` : column[0].date.slice(-2),
    values: series.map(([, , prop]) => column.reduce((n, d) => n + d[prop], 0)),
  }));
  const peak = stacked ? Math.max(0, ...buckets.map(bucket => bucket.values.reduce((sum, value) => sum + value, 0)))
    : Math.max(0, ...buckets.flatMap(bucket => bucket.values));
  const step = stepFor(peak);
  const ceiling = step * 4;
  const ticks = Array.from({ length: 5 }, (_, i) => tick((4 - i) * step));
  const bar = (value, css, color) => value
    ? `<span class="${css}" style="--bar-height:${100 * value / ceiling}%${color ? `;--swatch:${color}` : ""}"></span>`
    : '<span class="chart-zero"></span>';
  return `<div class="chart-grid" aria-hidden="true">
    <div class="chart-axis">${ticks.map(tick => `<span>${tick}</span>`).join("")}</div>
    <div class="chart-bars">${buckets.map(d => {
      const caption = series.flatMap(([label], i) => d.values[i] ? [`${label} ${tick(d.values[i])}`] : []).join(" · ");
      return `<div class="chart-pair${stacked ? " chart-stack" : ""}" title="${d.label}${caption ? " · " + esc(caption) : ""}">${series.map(([, css, , color], i) => bar(d.values[i], css, color)).join("")}</div>`;
    }).join("")}</div>
    <div class="chart-labels">${buckets.map(d => `<span>${d.label}</span>`).join("")}</div>
  </div>`;
}

function timeStep(peak) {
  const minutes = peak / minute;
  return minute * (minutes > 240 ? Math.ceil(minutes / 240) * 60 : Math.max(1, Math.ceil(minutes / 60)) * 15);
}

let showPlan = true;
function renderTimeChart(days, entries) {
  $("time-heading").textContent = period === "month" ? "Время по неделям" : "Время по дням";
  const series = entries.map(({name,color},i)=>[name,"actual",i,color]);
  const values = days.map(day=>{
    const tracked = distribution==="activity" ? day.activities : day.tracked;
    const row = {date:day.date};
    entries.forEach(({keys},i)=>{ row[i] = keys.reduce((sum,key)=>sum+(tracked.get(key)||0),0); });
    return row;
  });
  $("time-legend").hidden = !showPlan;
  $("time-chart").innerHTML = showPlan ? barChart(days,[["Календарь","planned","plan"],["Хронос","actual","actual"]],duration,timeStep)
    : series.length ? barChart(values, series, duration, timeStep, true)
    : '<p class="hub-muted">За этот период записей нет.</p>';
  $("time-table").innerHTML = `<table class="stats-table"><thead><tr><th>Дата</th><th>Календарь</th><th>Хронос</th></tr></thead><tbody>${
    days.map(d => `<tr><th scope="row">${shortDate.format(d.start)}</th><td>${duration(d.plan)}</td><td>${esc(duration(d.actual))}</td></tr>`).join("")
  }</tbody></table>`;
}

function renderPriorityChart(days) {
  const priorities = [...categories.keys()].filter(id => categoryDisplay(id).priority === true);
  const selectedIds = priorities.length ? priorities : [...categories.keys(), unassigned];
  const tracked = new Map(categoryDistribution());
  const ids = selectedIds.filter(id => tracked.has(id));
  const sum = ids.reduce((total, id) => total + tracked.get(id), 0);
  $("priority-heading").textContent = priorities.length ? "Приоритетные категории" : "Время по категориям";
  $("priority-time").textContent = duration(sum);
  if (!sum) {
    $("priority-days").innerHTML = '<p class="hub-muted">За этот период записей по этим категориям пока нет.</p>';
    return;
  }
  const label = id => categories.get(id) || "Без категории";
  const series = [["Время", "actual", "tracked"]];
  const values = days.map(day => ({ date: day.date, tracked: ids.reduce((minutes, id) => minutes + (day.tracked.get(id) || 0), 0) }));
  const detail = `<details class="chart-data"><summary>Значения по дням</summary><div class="stats-overflow"><table class="stats-table">
    <thead><tr><th>Дата</th>${ids.map(id => `<th>${esc(label(id))}</th>`).join("")}</tr></thead><tbody>
    ${days.map(day => `<tr><th scope="row">${shortDate.format(day.start)}</th>${ids.map(id => `<td>${esc(duration(day.tracked.get(id) || 0))}</td>`).join("")}</tr>`).join("")}
    </tbody></table></div></details>`;
  $("priority-days").innerHTML = barChart(values, series, duration, timeStep) + detail;
}

function categoryDistribution() {
  const groups = new Map();
  for (const { category, ms } of visibleActivities) {
    groups.set(category, (groups.get(category) || 0) + ms);
  }
  return [...groups].sort((a, b) => Number(categoryDisplay(b[0]).priority === true) - Number(categoryDisplay(a[0]).priority === true) || b[1] - a[1]);
}

function renderDistributionChart(entries, total, details = "") {
  if (!total) return '<p class="hub-muted">Нет записанного времени за этот период.</p>';
  let from = 0;
  const segments = entries.map(({ ms, color }) => {
    const to = from + 100 * ms / total;
    const segment = `${color} ${from}% ${Math.min(100, to)}%`;
    from = to;
    return segment;
  });
  const rows = entries.map(({ name, color, ms, count }) => `<li class="stat-line"><span><i class="swatch" style="--swatch:${color}"></i>${
    esc(name)
  }</span><b>${esc(duration(ms))} · ${Math.round(100 * ms / total)}%${count ? ` · ${esc(count)}` : ""}</b></li>`);
  return `<div class="donut" style="--segments:conic-gradient(${segments.join(",")})" aria-hidden="true"><b>Хронос</b></div>
    <ul class="category-legend">${rows.join("")}</ul>${details}`;
}

function barList(entries, max) {
  return `<ul class="stats-groups">${entries.map(({ name, value, label }) =>
    `<li><div class="stat-line"><span>${esc(name)}</span><b>${esc(label)}</b></div>
      <progress value="${value}" max="${max}" aria-label="${esc(name)}"></progress></li>`).join("")}</ul>`;
}

function renderDistribution(total) {
  $("distribution-title").textContent = distribution === "activity" ? "Время по делам" : "Доли по категориям";
  if (distribution === "category") {
    const entries = categoryDistribution().map(([id, ms]) => ({ keys:[id], name: categories.get(id) || "Без категории", ms, color: categoryColor(id) }));
    renderTimeChart(visibleDays, entries);
    $("category-chart").innerHTML = renderDistributionChart(entries, total);
    return;
  }
  const entries = [...visibleActivities].sort((a, b) => b.ms - a.ms || a.name.localeCompare(b.name, "ru"));
  const count = sessions => H.plural(sessions, ["запись", "записи", "записей"]);
  const shown = entries.slice(0, colors.length).map((entry, i) => ({ ...entry, keys:[entry.name], color: colors[i], count: count(entry.sessions) }));
  const other = entries.slice(shown.length);
  if (other.length) shown.push({ keys:other.map(item=>item.name), name: "Остальные дела", color: "var(--text-muted)", ms: other.reduce((sum, entry) => sum + entry.ms, 0) });
  const details = other.length ? `<details class="chart-data"><summary>Ещё ${H.plural(other.length, ["дело", "дела", "дел"])}</summary>${
    barList(other.map(({ name, ms, sessions }) => ({ name, value: ms, label: `${duration(ms)} · ${count(sessions)}` })), total)
  }</details>` : "";
  renderTimeChart(visibleDays, shown);
  $("category-chart").innerHTML = renderDistributionChart(shown, total, details);
}

function renderRhythm(days, total) {
  if (!total) { $("activity-rhythm").innerHTML = '<p class="hub-muted">Нет записанного времени за этот период.</p>'; return; }
  const best = days.reduce((peak, day) => day.actual > peak.actual ? day : peak);
  const active = days.filter(day => day.actual).length;
  const average = total / active;
  const ordered = [...days].filter(day => day.actual).sort((a, b) => b.actual - a.actual).slice(0, 5);
  $("activity-rhythm").innerHTML = `<p class="hub-muted stats-footnote">Дней с занятиями · ${active}. Среднее в такой день · ${esc(duration(average))}.</p>
    ${barList(ordered.map(day => ({ name: shortDate.format(day.start), value: day.actual, label: duration(day.actual) })), best.actual)}`;
}

const inboxSeries = [["Добавлено", "planned", "added"], ["Перенесено", "actual", "moved"], ["В мусор", "discarded", "trashed"]];
function inboxTile(name, value, note = "") {
  return `<div><dt>${esc(name)}</dt><dd>${esc(value)}</dd>${note ? `<dd class="stats-note"><small>${esc(note)}</small></dd>` : ""}</div>`;
}

function renderInbox(inbox) {
  const days = inbox?.days || [], destinations = inbox?.destinations || [];
  const totals = inboxSeries.map(([, , prop]) => days.reduce((sum, day) => sum + day[prop], 0));
  $("inbox-timeline-title").textContent = period === "month" ? "Движение по неделям" : "Движение по дням";
  $("inbox-summary").innerHTML = inboxSeries.map(([name], i) => inboxTile(i === 0 ? "Добавлено в Корзину" : name, totals[i])).join("");
  const legend = `<div class="chart-legend">${inboxSeries.map(([name, css]) => `<span><i class="swatch ${css}"></i> ${name}</span>`).join("")}</div>`;
  $("inbox-timeline").innerHTML = totals.some(Boolean)
    ? legend + barChart(days, inboxSeries, String, max => Math.max(1, Math.ceil(max / 4))) +
      `<details class="chart-data"><summary>Значения по дням</summary><table class="stats-table"><thead><tr><th>Дата</th>${
        inboxSeries.map(([name]) => `<th>${name}</th>`).join("")}</tr></thead><tbody>${days.map(day =>
          `<tr><th scope="row">${shortDate.format(startOfDay(day.date))}</th>${inboxSeries.map(([, , prop]) => `<td>${day[prop]}</td>`).join("")}</tr>`
        ).join("")}</tbody></table></details>`
    : '<p class="hub-muted">За этот период данных о движении нет.</p>';
  $("inbox-destinations").innerHTML = destinations.length ? barList(destinations.map(({ title, count }) => ({
    name: title, value: count, label: H.plural(count, ["запись", "записи", "записей"]),
  })), totals[1]) : '<p class="hub-muted">За этот период принятых перемещений нет.</p>';
}

function renderDiary(days, diary, columns) {
  const history = currentChart()?.diary ?? diaryDays(days, diary, columns);
  const filled = history.filter(day => day.cells.some(cell => cell.text !== "—")).length;
  $("diary-summary").innerHTML = inboxTile("Дни с записями", `${filled} из ${history.length}`) + columns.map(({ name, type, rest }, i) => {
    const cells = history.map(day => day.cells[i]);
    const time = type === "blocks" || type === "minutes";
    return inboxTile(name, time ? duration(cells.reduce((sum, cell) => sum + (cell.ms || 0), 0)) : cells.filter(cell => cell.active).length,
      time ? "" : rest ? "Тренировок" : "Дней с отметкой");
  }).join("");
  const weekdays = new Map();
  for (const day of history) {
    if (!day.cells.some((cell, i) => columns[i].type === "blocks" && cell.text !== "—")) continue;
    const weekday = (new Date(day.start).getDay() + 6) % 7;
    if (!weekdays.has(weekday)) weekdays.set(weekday, { name: weekdayName.format(day.start), ms: 0, days: 0 });
    const entry = weekdays.get(weekday);
    entry.ms += day.study;
    entry.days++;
  }
  const averages = [...weekdays].sort(([a], [b]) => a - b).map(([, day]) => ({
    name: day.name, value: day.ms / day.days, label: duration(day.ms / day.days),
  }));
  $("study-chart").innerHTML = history.some(day => day.study) ? `<div class="stats-charts">
    <div><h3 class="hub-section-title">Учёба ${period === "month" ? "по неделям" : "по дням"}</h3>
      ${barChart(history, [["Учёба", "actual", "study"]], duration, timeStep)}</div>
    ${history.length > 1 ? `<div><h3 class="hub-section-title">Учёба по дням недели · среднее за дни с данными</h3>
      ${barList(averages, Math.max(...averages.map(day => day.value)))}</div>` : ""}</div>` : "";
  renderDiaryTable([...history].reverse().concat(olderHistory), columns);
}

function renderDiaryTable(history, columns) {
  $("diary-history").innerHTML = history.length ? `<table class="stats-table"><thead><tr><th scope="col">День</th>${
    columns.map(column => `<th scope="col">${esc(column.name)}</th>`).join("")
  }</tr></thead><tbody>${history.map(day => `<tr><th scope="row">
    <button type="button" class="hub-btn hub-btn--sm hub-btn--quiet" data-diary-date="${day.date}">${dateFormat.format(day.start)}</button></th>${
    day.cells.map(cell => `<td>${esc(cell.text)}${cell.source ? `<small>${cell.source}</small>` : ""}</td>`).join("")
  }</tr>`).join("")}</tbody></table>` : '<p class="hub-muted">За этот период записей пока нет.</p>';
}

function resetDiaryHistory() {
  historyRequest++;
  olderHistory = [];
  historyCursor = "";
  historyLoading = historyDone = false;
  $("diary-status").hidden = true;
}

async function loadOlderDiary() {
  if (historyLoading || historyDone) return;
  const after = historyCursor || dateKey(range().start);
  const first = dateKey(nextDate(startOfDay(after), -14));
  if (first < "2000-01-01") return;
  const request = ++historyRequest;
  historyLoading = true;
  $("diary-more").disabled = true;
  $("diary-status").hidden = true;
  try {
    const page = await hub.stats.diary(first, after);
    if (historyRequest !== request) return;
    if (page.oldest && page.oldest < after) {
      olderHistory.push(...page.days.filter(day => day.date >= page.oldest).reverse());
      historyCursor = first;
    }
    historyDone = !page.oldest || page.oldest >= first;
    if (historyDone) {
      $("diary-status").textContent = "Начало истории";
      $("diary-status").hidden = false;
    }
  } catch (error) {
    if (historyRequest !== request) return;
    $("diary-status").textContent = error.message || "Не удалось загрузить дни. Повторите ещё раз.";
    $("diary-status").hidden = false;
  } finally {
    if (historyRequest === request) {
      historyLoading = false;
      render();
    }
  }
}

function renderCreations(creations) {
  const days = creations.map(day => ({ ...day, notes: day.listNotes + day.knowledgeNotes }));
  const series = [["Мысли в Корзине", "planned", "thoughts"], ["Заметки", "actual", "notes"]];
  $("creation-summary").innerHTML = series.map(([label, , key]) =>
    inboxTile(label, days.reduce((sum, day) => sum + day[key], 0))).join("");
  const legend = `<div class="chart-legend">${series.map(([name, css]) => `<span><i class="swatch ${css}"></i>${name}</span>`).join("")}</div>`;
  const details = `<details class="chart-data"><summary>Значения по дням</summary><div class="stats-overflow"><table class="stats-table">
    <thead><tr><th>Дата</th>${series.map(([label]) => `<th>${label}</th>`).join("")}</tr></thead><tbody>${days.map(day =>
      `<tr><th scope="row">${shortDate.format(startOfDay(day.date))}</th>${series.map(([, , key]) => `<td>${day[key]}</td>`).join("")}</tr>`).join("")}
    </tbody></table></div></details>`;
  $("creation-chart").innerHTML = days.some(day => day.thoughts || day.notes)
    ? legend + barChart(days, series, String, max => Math.max(1, Math.ceil(max / 4))) + details
    : '<p class="hub-muted">Созданных записей за этот период пока нет.</p>';
}

// Compare calendar periods in local time, including DST and shorter months.
function renderTrend(days,total){
  const {start,after}=range(), now=new Date(currentChart()?.at ?? Date.now());
  const previous=nextDate(start,-days.length);
  let stop=+start;
  if(now<after){
    const elapsed=days.filter(day=>day.after<=+now).length;
    const through=nextDate(previous,elapsed);
    through.setHours(now.getHours(),now.getMinutes(),now.getSeconds(),now.getMilliseconds());
    stop=Math.min(stop,+through);
  }
  const comparison = currentChart()?.comparison;
  const match = comparison?.until === stop;
  let baseline = match ? comparison.baseline : 0;
  if (!match) for (const part of window.HubStatisticsModel.intervals(records, +previous, stop, +now)) {
    baseline += part.end - part.start;
  }
  const title=$("trend-title"), note=$("trend-note"), chart=$("trend-days");
  const periodName={day:"вчера",week:"неделей ранее",month:"30 днями ранее"}[period];
  const difference=match ? comparison.deltaMinutes : Math.floor(total/minute)-Math.floor(baseline/minute);
  const peak=Math.max(...days.map(day=>day.actual));
  if(now<start){
    title.textContent="Период ещё не начался";
    note.textContent="Календарь показывает запланированные события.";
  }else if(!total&&!baseline){
    title.textContent="В Хроносе пока нет занятий";
    note.textContent="Запустите таймер или добавьте занятие вручную.";
  }else{
    title.textContent=difference===0?"Столько же времени, что и "+periodName:
      "На "+duration(Math.abs(difference)*minute)+(difference>0?" больше":" меньше")+", чем "+periodName;
    const cutoff=new Date(stop-1);
    const interval=shortDate.format(previous)+(period==="day"?"":" — "+shortDate.format(cutoff));
    const time=stop<+start?" до "+pad(new Date(stop).getHours())+":"+pad(new Date(stop).getMinutes()):"";
    note.textContent=interval+time+" · "+duration(baseline)+" в Хроносе";
    if(days.length>1&&peak)note.textContent+=" · Максимум "+shortDate.format(days.find(d=>d.actual===peak).start)+" ("+duration(peak)+")";
  }
  chart.hidden=days.length===1||!peak;
  chart.replaceChildren();
  if(chart.hidden)return;
  for(const [i,d] of days.entries()){
    const button=document.createElement("button");
    button.type="button";button.dataset.date=d.date;
    const label=dateFormat.format(d.start)+" · "+duration(d.actual);
    button.title=label;
    const bar=document.createElement("i");
    bar.style.setProperty("--level",100*d.actual/peak+"%");
    if(d.actual===peak)button.dataset.peak="";
    button.append(bar,days.length===7?["Пн","Вт","Ср","Чт","Пт","Сб","Вс"][(new Date(d.start).getDay()+6)%7]:(i===0||(i+1)%5===0?String(i+1):""));
    button.setAttribute("aria-label",[button.textContent,label].filter(Boolean).join(" · "));
    chart.append(button);
  }
}

let ledgerTopic = "all", orderBy = 0, descending = true;
function renderLedger() {
  const box = $("daily-ledger");
  box.hidden = !report || reportPeriod!==range().key;
  if (box.hidden) return;
  const rows = window.HubPanels.daily(report,visibleDays,dateKey(new Date()));
  const ratio = (a,b) => b ? a/b : null;
  const tracked = ["Хронос", d=>d.actual, duration];
  const goals = ["Цели", d=>ratio(d.goals.done,d.goals.total), (_,d)=>d.goals.done+" из "+d.goals.total];
  const tasks = ["Завершено задач", d=>d.lists ? d.tasks.completed : null];
  const answers = ["Ответы", d=>d.answers];
  const added = ["Добавлено", d=>d.inbox.added];
  const columns = [["Дата",d=>d.start],...{
    all:[tracked,goals,tasks,added,answers],
    time:[["Календарь",d=>d.plan,duration],tracked,["Факт − план",d=>d.today ? null : d.actual-d.plan,
      v=>(v>0?"+":v<0?"−":"")+duration(Math.abs(v))],["Занятия",d=>d.activities.size]],
    inbox:[added,["Перенесено",d=>d.inbox.moved],["Удалено",d=>d.inbox.trashed],
      ["За сутки",d=>ratio(d.inbox.quick,d.inbox.eligible),(_,d)=>d.inbox.quick+" из "+d.inbox.eligible],tasks],
    study:[["Блоки",d=>d.study.minutes,v=>duration(v*minute)],answers,
      ["Помню",d=>ratio(d.reviews.remembered,d.reviews.graded),(_,d)=>d.reviews.remembered+" из "+d.reviews.graded],goals],
  }[ledgerTopic]];
  const value = columns[orderBy][1];
  rows.sort((a,b)=>{
    const x=value(a), y=value(b);
    if (x==null || y==null) return Number(x==null)-Number(y==null);
    return (descending ? y-x : x-y) || b.start-a.start;
  });
  const note = {all:"Пропущенные цели исключены.",time:"Разница только за полные дни.",
    inbox:"Разбор за сутки по дате добавления. Учтены записи старше суток.",study:"«Помню» среди ответов с оценкой."};
  box.innerHTML = `<div class="stats-heading"><h2 class="hub-section-title">Сводка по дням</h2>
    <small class="hub-muted">${note[ledgerTopic]} Прочерк означает отсутствие данных.</small></div>
    <div tabindex="0" role="region" aria-label="Сводка по дням" class="stats-overflow">
      <table class="stats-table"><thead><tr>${columns.map(([label],i)=>`<th scope="col" aria-sort="${orderBy!==i?"none":descending?"descending":"ascending"}">
        <button class="hub-btn hub-btn--sm hub-btn--quiet" type="button" data-ledger-sort="${i}">${label}${orderBy===i ? descending?" ↓":" ↑":""}</button></th>`).join("")}</tr></thead>
      <tbody>${rows.map(d=>`<tr><th scope="row"><button class="hub-btn hub-btn--sm hub-btn--quiet" type="button" data-date="${d.date}">${shortDate.format(d.start)}${d.today?" · сегодня":""}</button></th>
        ${columns.slice(1).map(([,get,fmt])=>{
          const v=get(d);
          return `<td>${v==null?"—":fmt?fmt(v,d):v}</td>`;
        }).join("")}</tr>`).join("")}</tbody></table>
    </div>`;
}

function renderOverview(days, plans, reviews, diary, diaryColumns, inbox, creations) {
  const total = days.reduce((sum, d) => sum + d.actual, 0);
  const answers = reviews.reduce((sum, day) => sum + day.answers, 0);
  const graded = reviews.reduce((sum, day) => sum + day.graded, 0);
  const remembered = reviews.reduce((sum, day) => sum + day.remembered, 0);
  renderLedger();
  renderTrend(days,total);
  const available=reportPeriod===range().key&&report;
  $("stats-plan-time").textContent=available?"События со временем · "+duration(days.reduce((n,d)=>n+d.plan,0)):"Загрузка…";
  $("stats-total").textContent = duration(total);
  $("stats-count").textContent = visibleRecords.length;
  $("stats-plan").textContent = available ? plans.filter(event => event.time).length : "—";
  $("stats-reviews").textContent = available ? answers : "—";
  $("stats-reviews-info").textContent = graded ? `Ответов · ${Math.round(100 * remembered / graded)}% «помню»` : "Ответов за период";
  renderPriorityChart(days);
  renderCreations(creations);
  renderDistribution(total);
  renderRhythm(days, total);
  renderInbox(inbox);
  renderDiary(days, diary, diaryColumns);
  const max = Math.max(1, ...days.map(d => d.answers));
  $("review-chart").innerHTML = answers ? `<ul class="reviews-list">${days.filter(d => d.answers).map(d =>
    `<li><span>${shortDate.format(d.start)}</span><progress aria-label="Ответы за ${shortDate.format(d.start)}" value="${d.answers}" max="${max}"></progress><b>${d.answers}</b></li>`).join("")}</ul>`
    : '<p class="hub-muted">За этот период ответов пока нет.</p>';
}

function render() {
  const dashboard = screen === "dashboard";
  window.HubDashboard.show(dashboard);
  document.querySelectorAll(".stats-view [data-screen]").forEach(button => {
    button.hidden = button.dataset.screen === screen;
  });
  document.querySelector(".stats-report-nav").hidden = dashboard;
  $("legacy-stats-controls").hidden = dashboard;
  $("stats-export").hidden = dashboard;
  if (dashboard) {
    for (const id of ["stats-overview", "stats-state", "stats-error", "stats-retry"]) $(id).hidden = true;
    return;
  }
  const dates = range(), current = reportPeriod === dates.key;
  if(document.activeElement!==$("stats-date"))$("stats-date").value=selected;
  $("period-label").textContent = period === "day" ? dateFormat.format(dates.start) :
    `${shortDate.format(dates.start)} — ${dateFormat.format(+dates.after - 1)}`;
  $("stats-state").hidden = current || !loading;
  $("stats-retry").hidden = loading || $("stats-error").hidden || !(dataDirty || activityDirty);
  $("stats-export").disabled = !current || loading;
  const { plans = [], reviews = [], diary = [], blocks = [], diaryColumns = [], inbox, creations = [] } = (current ? report : null) || {};
  buildCategories(report?.blocks || blocks);
  const days = makeDays(dates, plans, reviews);
  visibleDays = days;
  $("stats-overview").hidden = screen !== "overview" || (!report && !records.length && loading);
  $("diary-more").disabled = !current || historyLoading;
  $("diary-more").hidden = historyDone;
  if (screen === "overview") renderOverview(days, plans, reviews, diary, diaryColumns, inbox, creations);
}

async function refresh() {
  if (screen === "dashboard" || !hub.visible || loading || !(dataDirty || activityDirty)) return;
  const dates = range();
  const readActivity = activityDirty, readData = dataDirty;
  activityDirty = dataDirty = false;
  loading = true;
  render();
  try {
    const stats = readData || readActivity ? await hub.stats.report(dateKey(dates.start), dateKey(dates.after)) : report;
    records = stats.chart?.records ?? await hub.stats.activity();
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
  resetDiaryHistory();
  dataDirty = true;
  if(loading)render();
  void refresh();
}

function shiftPeriod(offset) {
  const next = dateKey(nextDate(startOfDay(selected), offset * periodDays()));
  if (!/^2\d{3}-/.test(next)) return;
  selected = next;
  changePeriod();
}

function showScreen(value) {
  screen = value;
  render();
  void refresh();
  window.scrollTo(0, 0);
}

function showError(error) {
  $("stats-error").textContent = error.message || "Не удалось выполнить действие";
  $("stats-error").hidden = false;
}

$("stats-retry").onclick = () => { void refresh(); };
$("stats-now").onclick=()=>{selected=dateKey(new Date());changePeriod();};
$("stats-date").onchange=event=>{
  const field=event.target;
  if(!field.value||!field.validity.valid){field.value=selected;return;}
  selected=field.value;changePeriod();
};
$("daily-ledger").onclick=$("trend-days").onclick=event=>{
  const sort=event.target.closest("[data-ledger-sort]");
  if (sort) {
    const next=Number(sort.dataset.ledgerSort);
    descending=next===orderBy ? !descending : true;
    orderBy=next;
    renderLedger();
    $("daily-ledger").querySelector(`[data-ledger-sort="${next}"]`).focus({preventScroll:true});
    return;
  }
  const date=event.target.closest("[data-date]")?.dataset.date;
  if(!date)return;
  selected=date;
  const day=document.querySelector('[data-period="day"]');
  day.click();day.focus();
};
$("stats-prev").onclick = () => shiftPeriod(-1);
$("stats-next").onclick = () => shiftPeriod(1);
for (const button of document.querySelectorAll("[data-period]")) button.onclick = () => {
  period = button.dataset.period;
  document.querySelectorAll("[data-period]").forEach(el => el.setAttribute("aria-pressed", String(el === button)));
  changePeriod();
};
for (const button of document.querySelectorAll("[data-report-filter]")) button.onclick = () => {
  const selected = button.dataset.reportFilter;
  ledgerTopic=selected;
  orderBy=0;
  descending=true;
  renderLedger();
  for (const filter of document.querySelectorAll("[data-report-filter]")) filter.setAttribute("aria-pressed", String(filter === button));
  for (const group of document.querySelectorAll("[data-report-group]")) group.hidden = selected !== "all" && group.dataset.reportGroup !== selected;
};
for (const button of document.querySelectorAll("[data-time-view]")) button.onclick = () => {
  showPlan = button.dataset.timeView==="plan";
  for (const option of document.querySelectorAll("[data-time-view]")) option.setAttribute("aria-pressed",String(option===button));
  renderDistribution(visibleActivities.reduce((sum,item)=>sum+item.ms,0));
};
for (const button of document.querySelectorAll("[data-distribution]")) button.onclick = () => {
  distribution = button.dataset.distribution;
  document.querySelectorAll("[data-distribution]").forEach(el => el.setAttribute("aria-pressed", String(el === button)));
  renderDistribution(visibleActivities.reduce((sum, item) => sum + item.ms, 0));
};
$("diary-more").onclick = () => { void loadOlderDiary(); };
$("diary-history").onclick = event => {
  const date = event.target.closest("[data-diary-date]")?.dataset.diaryDate;
  if (date) hub.stats.screen("my-day", date).catch(showError);
};

for (const button of document.querySelectorAll("[data-screen]")) button.onclick = () => {
  const value = button.dataset.screen;
  if (["dashboard", "overview"].includes(value)) showScreen(value);
  hub.stats.screen(value).catch(showError);
};
$("review-details").onclick = () => hub.stats.screen("review").catch(showError);
hub.apps.onOpen(action => {
  const target = action.open === "overview" ? "overview" : "dashboard";
  if (target === "overview" && action.date && action.date !== selected) { selected = action.date; changePeriod(); }
  if (target !== screen) showScreen(target);
  if(action.open==="dashboard"&&action.id)void window.HubDashboard.open(action.panel||action.id,action.card);
});

const csvFields = {
  source: "Источник", date: "Дата", title: "Название", note: "Заметка", category: "Категория", start: "Начало",
  end: "Конец", minutes: "Минуты", milliseconds: "Миллисекунды", answers: "Ответы", graded: "Оценено", remembered: "Помню", sessions: "Сессии", value: "Отметка",
  eligible: "Прошло 24 часа", quick: "Разобрано за 24 часа", added: "Добавлено", moved: "Перенесено", trashed: "В мусор", destination: "Назначение", count: "Количество", recordedIn: "Где записано",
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
      end: new Date(record.to).toISOString(), milliseconds: record.to - record.from, minutes: (record.to - record.from) / minute });
  }
  if (sources.has("repetition")) for (const { date, answers, graded, remembered, sessions, seconds } of report.reviews) {
    rows.push({ source: "Повторение", date, answers, graded, remembered, sessions, minutes: Math.round(100 * seconds / 60) / 100 });
  }
  if (sources.has("diary")) {
    const blocks = report.diaryColumns.filter(column => column.type === "blocks");
    for (const { date, tracked } of visibleDays) for (const { id, name } of blocks) {
      if (tracked.get(id)) rows.push({ source: "Дневник плана", date, title: name,
        milliseconds: tracked.get(id), minutes: tracked.get(id) / minute, recordedIn: "Хронос" });
    }
    const tracked = new Map(visibleDays.map(day => [day.date, day.tracked]));
    const automatic = new Set(blocks.map(column => column.id));
    for (const { date, id, type, title, minutes, value } of report.diary) {
      if (type === "blocks" && automatic.has(id) && tracked.get(date)?.get(id)) continue;
      rows.push({ source: "Дневник плана", date, title, minutes, milliseconds: minutes == null ? undefined : minutes * minute, value });
    }
  }
  if (sources.has("inbox")) {
    for (const day of report.inbox.days) rows.push({ source: "Корзина", ...day });
    for (const { title, count } of report.inbox.destinations) rows.push({
      source: "Корзина за период", date: dateKey(range().start), destination: title, count,
    });
  }
  for (const row of rows) {
    if (!data.has("notes")) delete row.note;
    if (!data.has("titles")) delete row.title;
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date) || a.source.localeCompare(b.source, "ru") ||
    (a.start || "").localeCompare(b.start || ""));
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
  $("export-category").value = "all";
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
  const json = format === "json";
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const parts = [json ? JSON.stringify({period,timeZone}).slice(0,-1) + ',"rows":[' :
    "\uFEFF" + fields.map(key => csvCell(csvFields[key])).join(",")];
  for (let i=0; i<rows.length; i+=256) {
    const chunk = rows.slice(i,i+256);
    parts.push(json ? (i ? "," : "") + chunk.map(row=>JSON.stringify(row)).join(",") :
      "\r\n" + chunk.map(row => fields.map(key => csvCell(row[key])).join(",")).join("\r\n"));
  }
  if (json) parts.push("]}");
  const file = new Blob(parts, { type: json ? "application/json" : "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(file), link = document.createElement("a");
  link.href = url;
  link.download = `hub-statistics-${period.from}_${period.through}.${format}`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  $("export-dialog").close();
};

hub.on("stats.activity-changed", () => { resetDiaryHistory(); activityDirty = true; if (report) delete report.chart; void refresh(); });
hub.on("stats.report-changed", () => { resetDiaryHistory(); dataDirty = true; void refresh(); });
hub.on("app.visibility", visible => { if (visible) { render(); void refresh(); } });
hub.data.watch(categoryDisplayKey, render);
hub.data.watch("categories/", () => { dataDirty=true; void loadCategories().then(refresh).catch(showError); });
hub.data.watch(legacyAssignments, () => { dataDirty=true; void refresh(); });
hub.data.watch(namedAssignments, () => { dataDirty=true; void refresh(); });
setInterval(() => { if (hub.visible && records.some(record => record.endedAt === null)) { if (report?.chart) { dataDirty=true; void refresh(); } else render(); } }, 60000);
H.icons(document.body);
void loadCategories().then(() => { showScreen(hub.stats.initialScreen === "overview" ? "overview" : "dashboard"); }).catch(showError);
