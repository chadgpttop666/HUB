"use strict";

(() => {
  const H = window.HubUI, M = window.HubDashboardModel, C = window.HubDashboardChart;
  const { activityName, activityCategories } = window.HubStatisticsModel;
  const root = document.getElementById("stats-dashboard");
  const prefix = "dashboards/", cardPrefix = "dashboard-cards/";
  const esc = value => String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
  const validId = id => /^[a-z0-9-]{1,60}$/.test(id);
  const own = (map, key) => Object.hasOwn(map, key);
  const defaults = [
    { id: "time", title: "Учтено времени", metric: "minutes", chart: "number" },
    { id: "learning", title: "Учёба", metric: "studyDiary", chart: "number" },
    { id: "goals", title: "Цели дня", metric: "goalRate", chart: "number" },
    { id: "tasks", title: "Задачи", metric: "completed", chart: "number" },
    { id: "time-series", title: "Динамика времени", metric: "minutes", chart: "bars", size: "eight", group: "day" },
    { id: "time-share", title: "Доли по категориям", metric: "minutes", chart: "ring", size: "four", group: "category" },
  ];
  const expanded = [...defaults.map(card=>card.id==="time-series"?{...card,title:"Время по дням",chart:"bars"}:card),
    {id:"rhythm",title:"В какие часы я занимаюсь",metric:"minutes",chart:"heat",size:"eight",color:"--success"},
    {id:"ranking",title:"Топ занятий",metric:"minutes",chart:"rank",group:"activity",size:"four",color:"--info"},
    {id:"session-length",title:"Длительность занятий",metric:"minutes",chart:"histogram",size:"wide"},
    {id:"review-rate",title:"Ответы по дням",metric:"answers",chart:"bars",size:"wide",color:"--success"},
    {id:"activity-grid",title:"Календарь занятий",metric:"minutes",chart:"calendar",size:"large",color:"--info"}
  ];
  const defaultPanel = { id: "main", title: "Общая", period: "recent", recent: 14, compare: "off", v: 1 };
  const analysis = window.HubAnalysis.bind(root,esc);
  const analysisCards = window.HubAnalysis.presets;
  const overview = { ...defaultPanel, id: "overview", title: "Обзор", period: "week", compare: "previous" };
  const reportPanels = {
    "time-report": { title: "Время и календарь", cards: [
      ["sessions", "number"], ["activeDays", "number"], ["activeAverage", "number"], ["obligations", "number"],
      ["minutes", "stacked", "day", null, "Чем заняты дни"], ["plannedTime", "bars"], ["priorityMinutes", "line"], ["minutes", "rank", "activity", null, "Рейтинг занятий"],
      ["minutes", "ring", "category", null, "Время по категориям"], ["minutes", "rank", "day", null, "Самые насыщенные дни"],
    ] },
    "inbox-report": { title: "Дела и записи", cards: [
      ["captured", "number"], ["moved", "number"], ["discarded", "number"], ["inboxDestination", "rank", "activity"],
      ["notesCreated", "number"], ["editedNotes", "bars"], ["built", "bars"], ["completed", "bars"],
      ["captured", "line", "day", null, "Новые мысли по дням"],
      ["taskDelta","bars"], ["processedDay","number"],
    ] },
    "study-report": { title: "Учёба", cards: [
      ["diaryDays", "number"], ["graded", "number"], ["remembered", "number"], ["reviewSessions", "number"],
      ["answers", "bars"], ["study", "line"], ["studyDiary", "bars"], ["studyAverage", "bars", "weekday", "avg", "Учёба по дням недели · среднее за дни с данными"],
      ["diaryMinutes", "rank", "activity", null, "На что ушло время учёбы"], ["diaryMarks", "table", "activity"],
      ["remembered", "line", "day", null, "Как менялась доля «Помню»"], ["studyDiary", "calendar", "day", null, "Регулярность учёбы"],
      ["diaryCoverage","number"], ["goalRate","bars","seven",null,"Цели за 4 недели · по 7 дней"],
    ] },
  };
  const reportCards = id => (reportPanels[id]?.cards || []).map(([metric, chart, group = "day", op, title], order) => ({
    id: `report-${order}`, metric, chart, group, title: title || M.measures[metric].title,
    ...(group === "seven" ? {period:"recent",recent:28} : {}),
    size: chart === "number" ? "small" : "wide", ...(op ? { op } : {}),
    // Keep saved card IDs stable when rearranging the built-in reports.
    order: ({
      "time-report":[0,1,2,3,4,9,8,5,6,7],
      "inbox-report":[0,1,2,5,3,6,7,8,4,9,10],
      "study-report":[0,1,2,3,5,9,6,7,10,11,4,8,12,13],
    })[id][order],
  }));
  const legacyDefaults = [defaults[0], defaults[2],
    { ...defaults[4], chart: "bars", size: "wide", trend: "avg7" }, { ...defaults[3], chart: "bars" }];
  const periods = { day: "День", week: "7 дней", recent: "14 дней", month: "30 дней", quarter: "90 дней", year: "365 дней", custom: "Диапазон" };
  const dateText = new Intl.DateTimeFormat("ru", { day: "numeric", month: "short" });
  const dateLabel = value => dateText.format(new Date(`${value}T12:00`));
  const fullDate = new Intl.DateTimeFormat("ru", { day: "numeric", month: "short", year: "numeric" });
  const spanDates = span => [span.first, ...(span.first === span.through ? [] : [span.through])]
    .map(value => fullDate.format(new Date(`${value}T12:00`))).join(" — ");
  const sizes = { small: "3 колонки", four: "4 колонки", wide: "6 колонок", eight: "8 колонок", large: "12 колонок" };
  const button = (action, label, cls = "") => `<button class="hub-btn ${cls}" type="button" data-dashboard-action="${action}">${label}</button>`;
  const option = (id, label, key) => `<option value="${esc(id)}"${id === key ? " selected" : ""}>${esc(label)}</option>`;
  const select = (name, label, options, value) => `<label class="hub-field"><span class="hub-label">${label}</span>
    <select name="${name}" aria-label="${esc(label)}" class="hub-input">${Object.entries(options).map(([id, title]) => option(id, title, value)).join("")}</select></label>`;
  const field = (name, label, value, type = "text", attrs = "") => `<label class="hub-field"><span class="hub-label">${label}</span>
    <input name="${name}" class="hub-input" type="${type}" value="${esc(value)}" ${attrs}></label>`;
  const timeRange = (config, inherit = false) => select("period", "Период", {
    ...(inherit ? { inherit: "Как на панели" } : {}), day: "Сегодня", week: "Последние 7 дней",
    month: "Последние 30 дней", quarter: "Последние 90 дней", year: "Последние 365 дней", recent: "Последние N дней", custom: "Свой диапазон",
  }, config.period || (inherit ? "inherit" : "recent")) + `
    <div data-period-fields="recent">${field("recent", "Дней", config.recent || 14, "number", 'min="1" max="366"')}</div>
    <div data-period-fields="custom" class="dashboard-fields">${field("first", "Начало", config.first, "date")}${field("through", "Конец", config.through, "date")}</div>`;
  let panelId = "overview", panels = [], cards = [], drawn = new Map(), shown = false, editing = false, busy = false, request = 0;
  let activities, categoryList = {}, activityList = new Set(), message = "", sorting = "";
  let newDefaults = false, expandedLayout = false;
  const reports = new Map();
  const anchors = new Map();
  const primary = ["overview","inbox-report","study-report"];
  const expandedCards = new Set();
  try {
    const saved = localStorage.getItem("dashboard-selected");
    if (validId(saved || "")) panelId = saved;
  } catch { /* синхронизация настроек панели не зависит от выбора вкладки */ }

  const panel = () => panels.find(row => row.id === panelId) || defaultPanel;
  const key = card => `${cardPrefix}${panelId}/${card.id}`;
  function baseCard(card) {
    return { title: "", metric: "minutes", chart: "number", group: "day", size: "small", period: "inherit", color: "--accent", ...card, v: 1 };
  }

  async function loadOptions() {
    const panelKeys = await hub.data.keys(prefix);
    panels = panelKeys.map(path => {
      const row = hub.data.peek(path), id = path.slice(prefix.length);
      return row?.v === 1 && validId(id) && typeof row.title === "string" ? { ...row, id } : null;
    }).filter(Boolean).slice(0, 20);
    if (!panels.some(row => row.id === "main")) panels.unshift(defaultPanel);
    for (const [id, { title }] of Object.entries(reportPanels)) {
      if (!panels.some(row => row.id === id)) panels.push({ ...defaultPanel, id, title, ...(primary.includes(id) ? {period:"week"} : {}) });
    }
    if (!panels.some(row => row.id === overview.id)) panels.push(overview);
    const position = id => primary.includes(id) ? primary.indexOf(id) : primary.length;
    panels.sort((a,b)=>position(a.id)-position(b.id) || a.title.localeCompare(b.title,"ru"));
    if (!panels.some(row => row.id === panelId)) panelId = overview.id;
    const dir = cardPrefix + panelId + "/";
    const data = await hub.data.keys(dir);
    const entries = new Map();
    expandedLayout = panelId === "main" && (!data.length || panel().layout === 3);
    newDefaults = expandedLayout || (panelId === "main" && panel().layout === 2);
    if (panelId === "main") for (const [order, card] of (expandedLayout ? expanded : newDefaults ? defaults : legacyDefaults).entries()) entries.set(card.id, baseCard({ ...card, order }));
    if (panelId !== "main" && panel().template === "overview-v1") {
      for (const [order, card] of expanded.entries()) entries.set(card.id, baseCard({ ...card, order }));
    }
    if (panelId === overview.id) {
      for (const [order, card] of analysisCards.entries()) entries.set(card.id, baseCard({ ...card, order }));
    }
    if (panelId === "time-report") {
      // The heatmap uses the same timezone boundaries as the reports.
      entries.set("hour-map", baseCard({ ...expanded.find(c=>c.id==="rhythm"), id:"hour-map", size:"large", order:7.5 }));
    }
    for (const card of reportCards(panelId)) entries.set(card.id, baseCard(card));
    for (const path of data) {
      const id = path.slice(dir.length);
      let row = hub.data.peek(path);
      if (row?.v !== 1 || !validId(id)) continue;
      if (row.deleted) entries.delete(id);
      else if (own(M.measures, row.metric) || row.metric === "formula" || /^ext_[a-f0-9]+_[a-z0-9_]+$/.test(row.metric)) {
        if (row.analysis === "plan") {
          row = { ...row, analysis:"rhythm", metric:"minutes", title:row.title === "План и факт" ? "Ритм занятий" : row.title };
        }
        const chart = panelId === "main" && id === "time-series" && row.title === "Динамика времени" && row.chart === "stacked" ? "bars" : row.chart;
        entries.set(id, baseCard({ ...row, id, chart }));
      }
    }
    cards = [...entries.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)).slice(0, 30);
  }

  function table(result, card, span) {
    const rows = result.points || [];
    if (!rows.length) return '<p class="hub-muted">Нет данных за этот период.</p>';
    return `<div class="stats-overflow" tabindex="0" role="region" aria-label="Значения графика"><table class="stats-table">
      <thead><tr><th scope="col">Группа</th><th scope="col"><button type="button" class="hub-btn hub-btn--sm hub-btn--quiet" data-sort-card="${esc(card.id)}">Значение</button></th></tr></thead>
      <tbody>${rows.slice(0, 366).map(row => `<tr><th scope="row">${esc(row.label)}</th><td>${
        result.source ? `<button type="button" class="hub-btn hub-btn--sm hub-btn--quiet" data-dashboard-source="${esc(result.source)}" data-date="${esc(row.date || span.first)}">${esc(M.format(row.value, row.unit || result.unit))}</button>`
          : esc(M.format(row.value, row.unit || result.unit))}</td></tr>`).join("")}</tbody></table></div>`;
  }

  async function dataFor(span, topics = false) {
    const id = (topics ? "topics/" : "") + span.first + "/" + span.after + "/" + Math.floor(Date.now()/60000);
    if (!reports.has(id)) {
      if (reports.size >= 24) reports.delete(reports.keys().next().value);
      reports.set(id, hub.stats.report(span.first, span.after, { topics }).catch(error => { reports.delete(id); throw error; }));
    }
    const [report, categoryKeys] = await Promise.all([reports.get(id), hub.data.keys("categories/")]);
    if (!report.chart?.records && !activities) activities = hub.stats.activity().catch(error => { activities = null; throw error; });
    const records=report.chart?.records ?? await activities;
    const nativeCategories=new Map(records.map(row=>[row.name,row.category]));
    M.registerMetrics(report.metrics);
    const categories = new Map([["blocks", "Учебные блоки"], ...report.blocks.map(({ id, name }) => [id, name])]);
    for (const path of categoryKeys) {
      const name = hub.data.peek(path);
      if (typeof name === "string" && name.trim()) categories.set(path.slice("categories/".length), name);
    }
    categoryList = Object.fromEntries([...categories, ["unassigned", "Без категории"]]);
    activityList = new Set(records.map(record => record.name));
    const categoryFor = activityCategories(records, categories, key => hub.data.peek(key));
    const paint = getComputedStyle(document.documentElement);
    const palette = ["--accent","--success","--warning","--danger","--text-muted","--text"];
    const categoryColors = Object.fromEntries([...categories, ["unassigned","Без категории"]].flatMap(([id, name], index) => {
      const color = hub.data.peek(`category-display/${id}`)?.color;
      const themed = paint.getPropertyValue(palette[index % palette.length]).trim();
      return [[name, /^#[\da-f]{6}$/i.test(color || "") ? color : themed || paint.color]];
    }));
    const priorityCategories = new Set([...categories.keys()].filter(id => hub.data.peek(`category-display/${id}`)?.priority === true));
    return { report, records, categories, categoryColors, priorityCategories, categoryFor: name => nativeCategories.get(name) ?? categoryFor(activityName(name)) };
  }

  async function runCard(card, config = panel(), now = new Date()) {
    const settings = { ...config, ...(card.period !== "inherit" ? { ...card, anchor: undefined } : {}), utc: card.utc };
    if (card.group === "seven" && card.period === "recent" && settings.compare && settings.compare !== "off") {
      settings.anchor = M.shift(M.localDate(now), -1);
    }
    const selected = M.range(settings, now);
    let span = selected;
    let against = null, reference = null, cutoff = "", compareError = "", completeOnly = false;
    const compare = settings.compare && settings.compare !== "off";
    const aligned = span.partial && M.timeOnly(card);
    if (compare && span.partial && !aligned) {
      if (span.first === span.through) compareError = "Сравнение появится после завершения дня.";
      else {
        span = { ...span, partial: false, after: span.through, through: M.shift(span.through, -1) };
        completeOnly = true;
      }
    }
    const data = await dataFor(span), result = M.series(card, data, span, +now);
    if (card.metric === "minutes" && card.group !== "activity") result.categoryColors = data.categoryColors;
    if (compare && !compareError) {
      try {
        reference = M.comparison(settings, selected, now);
        // Drop the corresponding day too, keeping the same weekdays for weekly comparisons.
        if (completeOnly) reference = { ...reference, after: reference.through, through: M.shift(reference.through, -1) };
        const until = aligned ? M.cutoff(reference.through, now, card.utc) : +now;
        if (aligned) cutoff = new Intl.DateTimeFormat("ru", { hour:"2-digit", minute:"2-digit",
          timeZone: card.utc ? "UTC" : undefined }).format(now) + (card.utc ? " UTC" : "");
        against = M.series(card, await dataFor(reference), reference, until);
      } catch (error) { compareError = error.message || String(error); }
    }
    return { card, result, span, against, reference, cutoff, compareError, completeOnly,
      unsetPriority:card.metric === "priorityMinutes" && !data.priorityCategories.size };
  }

  function spark(result){
    const daily=result.daily||[];
    if(daily.length<2)return "";
    const values=daily.slice(-30);
    const peak=Math.max(0,...values.map(d=>d.value||0));
    if(!peak)return "";
    return `<div class="dash-spark" aria-label="Последние дни выбранного периода" role="img">${values.map(d=>
      `<i style="--pct:${Math.max(3,100*(d.value||0)/peak)}%" title="${esc(d.date)} · ${esc(M.format(d.value,result.unit))}"></i>`).join("")}</div>`;
  }

  function insight(card,result,span){
    if(card.chart==="number")return spark(result);
    const active=(result.daily||[]).filter(d=>Number.isFinite(d.value)&&d.value>0);
    const peak=active.reduce((a,b)=>a&&a.value>=b.value?a:b,null);
    const value=n=>M.format(n,result.unit);
    let note="";
    if (peak && (card.chart==="stacked" || (card.group==="day" && ["line","bars"].includes(card.chart)))) {
      note=`За период · ${value(result.value)}. Максимум ${dateLabel(peak.date)} · ${value(peak.value)}`;
    }
    if(card.id==="time-series"&&peak)note=`Активных дней · ${active.length} из ${result.daily.length}. Максимум ${dateLabel(peak.date)} · ${value(peak.value)}`;
    if(card.chart==="calendar")note=spanDates(span)+" · активных дней "+active.length;
    if(card.chart==="heat")note="Строки — дни недели. Ярче всего часы, на которые пришлось больше времени.";
    if(card.chart==="histogram"&&result.samples.length){
      const samples=[...result.samples].sort((a,b)=>a-b);
      const n=samples.length;
      note="Завершённых занятий · "+n+" · медиана "+M.format((samples[Math.floor(n/2)]+samples[Math.floor((n-1)/2)])/2,"time");
    }
    if(card.chart==="rank"&&result.points.length)note=result.points[0].label+" · "+value(result.points[0].value);
    if(card.chart==="ring"&&result.points.length&&result.value>0&&(!card.op||card.op==="sum")&&result.unit!=="percent"){
      const top=result.points.reduce((best,p)=>p.value>best.value?p:best);
      note=`${top.label} · ${value(top.value)} (${Math.round(100*top.value/result.value)}%)`;
    }
    return note?`<p class="hub-muted dash-note">${esc(note)}</p>`:"";
  }

  function chartResult(box, entry, compact = false) {
    releaseCharts(box.closest("dialog") ? dialogCharts : dashboardCharts, box);
    const { card, result, span, against, reference, cutoff, compareError } = entry;
    if (entry.unsetPriority) {
      box.innerHTML = '<p class="hub-muted">Выберите приоритетные категории в «Категориях».</p>';
      return;
    }
    const graphic = !["number", "table"].includes(card.chart);
    const delta = Number.isFinite(result.value) && Number.isFinite(against?.value) ? result.value - against.value : null;
    const change = delta == null ? "—" : (delta > 0 ? "+" : delta < 0 ? "−" : "") +
      (result.unit === "percent" ? `${M.format(Math.abs(delta), "number")} п. п.` : M.format(Math.abs(delta), result.unit));
    const comparison = against ? `<dl class="dashboard-comparison">
      <div><dt><i class="swatch" style="--swatch:${esc(card.color ? `var(${card.color})` : "var(--accent)")}"></i>${entry.completeOnly ? "Завершённые дни" : "Выбранный период"}</dt><dd>${esc(M.format(result.value, result.unit))}</dd><small>${esc(spanDates(span))}${span.partial && !cutoff ? " · сегодня ещё идёт" : ""}</small></div>
      <div><dt><i class="swatch" style="--swatch:var(--success)"></i>Период сравнения</dt><dd>${esc(M.format(against.value, result.unit))}</dd><small>${esc(spanDates(reference))}</small></div>
      <div><dt>Изменение</dt><dd>${esc(change)}</dd>${cutoff ? `<small>Последний день до ${esc(cutoff)} в обоих периодах</small>` : ""}</div></dl>`
      : compareError ? `<p class="hub-hint">${esc(compareError)}</p>` : "";
    const caption = card.group === "seven" ? `<p class="hub-muted">${esc(spanDates(span))} · по 7 дней</p>`
      : card.metric === "studyAverage" ? `<p class="hub-muted">Дней с данными · ${result.rows.length} из ${result.daily.length}</p>`
      : result.denominator ? `<p class="hub-muted">${M.format(result.numerator, "number")} из ${M.format(result.denominator, "number")}</p>`
      : card.metric === "bookGenres" ? '<p class="hub-muted">Книга может относиться к нескольким жанрам.</p>'
      : card.chart === "ring" && ["category", "activity"].includes(card.group)
        ? `<p class="hub-muted">Доли от суммы после фильтра · ${esc(M.format(result.value, result.unit))}</p>` : "";
    const stacked = ["stacked", "percent"].includes(card.chart);
    const rows = stacked ? [...result.rows, ...(against?.rows || [])] : [];
    const names = [...new Set(rows.map(row => card.group==="activity" ? row.activity : row.category))];
    if (stacked && card.group==="activity") result.categoryColors = M.activityColors(rows);
    const legend = names.length ? `<ul class="dashboard-legend">${names.map(name =>
      `<li><i class="swatch" style="--swatch:${esc(result.categoryColors?.[name] || "var(--accent)")}"></i>${esc(name)}</li>`).join("")}</ul>` : "";
    const paired = against && ["stacked", "percent"].includes(card.chart)
      ? '<p class="hub-hint">Слева выбранный день, справа день сравнения</p>' : "";
    const chart = graphic ? `<canvas width="720" height="300" role="img" aria-label="${esc(card.title)}"></canvas>${legend}${paired}<p class="hub-hint dashboard-tooltip" aria-live="polite" hidden></p>` : "";
    if(compact && graphic && !against && !result.value && ["minutes","answers"].includes(card.metric) && !result.rows.length){
      const review=card.metric==="answers";
      const hints={
        heat:"После первых занятий здесь будут видны самые активные часы недели.",
        rank:"Сравните, на какие занятия уходит больше времени.",
        histogram:"Завершите занятие, чтобы увидеть распределение по длительности.",
        calendar:"Цвет каждого дня покажет, сколько времени вы занимались.",
        ring:"Добавьте занятия с категориями, чтобы сравнить их доли."
      };
      const hint=review?"Повторите карточки, чтобы увидеть число ответов по дням.":hints[card.chart]||"Запишите занятие, чтобы увидеть динамику времени.";
      box.innerHTML='<div class="dash-start"><p>'+hint+'</p><button class="hub-btn hub-btn--sm" data-dashboard-source="'+(review?"review":"chronos")+'" data-date="'+span.through+'">'+(review?"Открыть Повторение":"Открыть Хронос")+'</button></div>';
      return;
    }
    const values = table(result, card, span);
    box.innerHTML = `${card.chart === "number" ? `<strong class="dashboard-value">${esc(M.format(result.value, result.unit))}</strong>` : ""}
      ${insight(card,result,span)}${chart}${caption}${comparison}${card.chart === "table" ? values : graphic && !compact ? `<details class="chart-data"><summary>Значения и исходные записи</summary>${values}</details>` : ""}
      ${result.source && !compact ? `<button class="hub-btn hub-btn--sm hub-btn--quiet" type="button" data-dashboard-source="${esc(result.source)}" data-date="${span.through}">Исходные записи</button>` : ""}`;
    const canvas = box.querySelector("canvas");
    if (!canvas) return;
    const height = compact ? 240 : 280;
    let hits = [];
    const paint = () => {
      if (!canvas.getClientRects().length) return;
      const width = Math.max(260, Math.round(canvas.getBoundingClientRect().width));
      const scale = Math.min(3, devicePixelRatio || 1);
      canvas.width = width * scale; canvas.height = height * scale;
      hits = C.draw(canvas, card, result, span, { width, height, scale, against, reference });
    };
    paint();
    void document.fonts?.ready.then(() => { if (canvas.isConnected) paint(); });
    const observer = new ResizeObserver(paint);
    observer.observe(box);
    (box.closest("dialog") ? dialogCharts : dashboardCharts).set(box, observer);
    const tip = box.querySelector(".dashboard-tooltip");
    canvas.addEventListener("pointermove", e => {
      const bounds = canvas.getBoundingClientRect();
      const x = (e.clientX - bounds.left) * Math.max(260, Math.round(bounds.width)) / bounds.width;
      const y = (e.clientY - bounds.top) * height / bounds.height;
      const hit = hits.find(row => x >= row.x && x <= row.x + row.width && y >= row.y && y <= row.y + row.height);
      tip.textContent = hit?.tip || "";
      tip.hidden = !hit;
    });
    canvas.addEventListener("pointerleave", () => { tip.hidden = true; });
  }

  const dashboardCharts = new Map(), dialogCharts = new Map();
  function releaseCharts(charts, within) {
    for (const [box, observer] of charts) if (within.contains(box)) { observer.disconnect(); charts.delete(box); }
  }

  function markup(config, range) {
    const choices = { ...periods, recent: config.recent && config.recent !== 14 ? config.recent + " дн." : periods.recent };
    const compact = !editing && window.HubPanels.supports(panelId);
    const tabs = panels.filter(row=>primary.includes(row.id) || row.id===panelId);
    const others = panels.filter(row=>!tabs.includes(row));
    const label = row => primary.includes(row.id) && panels.some(p=>!primary.includes(p.id) && p.title===row.title)
      ? row.title+" · встроенная" : row.title;
    const tab = (row,style) => `<button class="${style}" type="button" data-dashboard-panel="${row.id}" aria-pressed="${row.id===panelId}">${esc(label(row))}</button>`;
    return `<div class="dashboard-header panel-nav">
      <select class="hub-input panel-choose" aria-label="Выбрать панель">${tabs.map(row=>option(row.id,label(row),panelId)).join("")}<optgroup label="Другие панели">${others.map(row=>option(row.id,row.title,panelId)).join("")}</optgroup></select>
      <div class="hub-btn-row panel-tabs" role="group" aria-label="Панели статистики">${tabs.map(row=>tab(row,"hub-btn hub-btn--sm")).join("")}</div>
      <div class="hub-btn-row panel-actions">
        ${button("edit-mode", editing ? "Готово" : "Настроить", "hub-btn--sm")}
        <details class="dashboard-menu panel-more"><summary class="hub-btn hub-btn--sm hub-btn--icon" aria-label="Действия панели">${H.icon("ellipsis")}</summary>
          <div class="hub-menu">
            ${button("compare", config.compare==="off" ? "Сравнить с…" : "Настроить сравнение", "hub-menu__item")}
            ${button("new-panel", "+ Панель", "hub-menu__item")}
            ${others.length ? `<div class="other-panels"><span class="an-caption">Другие панели</span>${others.map(row=>tab(row,"hub-menu__item")).join("")}</div>` : ""}
            ${button("demo","Пример панели","hub-menu__item")}
            ${button("library", "Библиотека карточек", "hub-menu__item")}
            ${button("export", "Выгрузить панель", "hub-menu__item")}
          </div>
        </details>
      </div>
    </div>
    <div class="dashboard-header">
      <select class="hub-input period-choose" aria-label="Период">${Object.entries(choices).map(([id,label]) => option(id,label,config.period)).join("")}</select>
      <div class="hub-segmented dashboard-period" role="group" aria-label="Период панели">${Object.entries(choices).map(([id, label]) =>
        `<button type="button" data-dashboard-period="${id}" aria-pressed="${id === config.period}">${label}</button>`).join("")}</div>
      <div class="period-nav"><button type="button" class="hub-btn hub-btn--icon hub-btn--quiet" data-dashboard-action="previous" aria-label="Предыдущий период">${H.icon("chevron-left")}</button>
        <span>${esc(dateLabel(range.first))}${range.first === range.through ? "" : ` — ${esc(dateLabel(range.through))}`}</span>
        <button type="button" class="hub-btn hub-btn--icon hub-btn--quiet" data-dashboard-action="next" aria-label="Следующий период" ${range.partial ? "disabled" : ""}>${H.icon("chevron-right")}</button>
        <button type="button" class="hub-btn hub-btn--sm hub-btn--quiet" data-dashboard-action="compare" aria-pressed="${config.compare !== "off"}">${config.compare === "off" ? "Сравнить с…" : "Настроить сравнение"}</button>
      </div>
      ${range.partial ? '<p class="hub-muted dashboard-incomplete">Текущий день ещё не завершён</p>' : ""}
      ${editing ? `<div class="hub-btn-row">${button("panel-settings", "Параметры панели", "hub-btn--sm")}
      ${button("library","Библиотека карточек","hub-btn--sm")}${button("new-card", "Добавить карточку", "hub-btn--sm hub-btn--primary")}</div>` : ""}
    </div>
    ${root.hasAttribute("data-brief") ? '<dl class="stats-panel brief-values" aria-label="Основные показатели"></dl>' : ""}
    <p class="hub-hint hub-hint--error" id="dashboard-message" role="status"${message ? "" : " hidden"}>${esc(message)}</p>
    ${compact ? `<section class="dashboard-grid pair" aria-label="Разбор периода"></section>
    <details class="extra-cards"${expandedCards.has(panelId) ? " open" : ""}>
      <summary>Дополнительные карточки · ${cards.length}</summary>
      <div class="hub-segmented card-filter" role="group" aria-label="Показать карточки">
      ${[["all","Все"],["number","Итоги"],["charts","Графики и таблицы"]].map(([key,title])=>
        `<button type="button" data-card-filter="${key}" aria-pressed="${key==="all"}">${title}</button>`).join("")}</div>` : ""}
    <div class="dashboard-guide" hidden></div>
    <div class="dashboard-grid">${cards.map((card, index) => `<article class="stats-panel dashboard-card" ${analysisCards.some(a=>a.analysis===card.analysis)?`data-analysis="${card.analysis}"`:""} data-card="${card.id}" data-size="${esc(card.size)}" data-kind="${esc(card.chart)}">
      <div class="dashboard-card-head">
        <button type="button" class="hub-btn hub-btn--sm hub-btn--icon hub-btn--quiet dashboard-grip" title="Перетащите карточку или нажмите ↑ / ↓" aria-label="Переместить карточку ${esc(card.title)}">${H.icon("ellipsis-vertical")}</button>
        <h2 class="hub-section-title">${esc(card.title || "Показатель")}</h2>
        <details class="dashboard-menu"><summary class="hub-btn hub-btn--sm hub-btn--icon hub-btn--quiet" aria-label="Действия карточки">${H.icon("ellipsis")}</summary>
        <div class="hub-menu">${button("zoom", "Подробнее", "hub-menu__item")}
          ${button("edit-card", "Изменить", "hub-menu__item")}
          ${index ? button("card-up", "Выше", "hub-menu__item") : ""}
          ${index + 1 < cards.length ? button("card-down", "Ниже", "hub-menu__item") : ""}
          ${button("resize", "Изменить размер", "hub-menu__item")}
          ${button("copy-card", "Дублировать", "hub-menu__item")}${button("delete-card", "Удалить", "hub-menu__item")}
        </div></details>
      </div>
      <div class="dashboard-chart" data-chart="${card.id}"><p class="hub-muted">Загружаем данные…</p></div>
      ${editing ? '<button type="button" class="hub-btn hub-btn--sm hub-btn--quiet dashboard-resize" data-dashboard-action="resize" title="Потяните на ПК или нажмите, чтобы изменить размер">Размер</button>' : ""}
    </article>`).join("")}</div>${cards.length ? "" : '<p class="hub-muted">На панели пока нет карточек.</p>'}${compact?"</details>":""}`;
  }

  async function refresh() {
    if (!shown || !hub.visible) return;
    const ownRequest = ++request;
    try {
      await loadOptions();
      if (ownRequest !== request || !shown) return;
      drawn = new Map();
      releaseCharts(dashboardCharts, root);
      const now = new Date();
      let config = { ...panel(), anchor: anchors.get(panelId) }, range;
      try { range = M.range(config, now); }
      catch {
        showAlert("Проверьте даты в параметрах панели");
        config = { ...config, period: "recent" };
        range = M.range(config, now);
      }
      root.dataset.panel = panelId;
      root.toggleAttribute("data-editing",editing);
      root.toggleAttribute("data-brief",!editing && primary.includes(panelId));
      root.innerHTML = markup(config, range);
      const extra = root.querySelector(".extra-cards");
      if (extra) extra.ontoggle = () => {
        if (!extra.isConnected) return;
        if (extra.open) expandedCards.add(panelId);
        else expandedCards.delete(panelId);
      };
      const pair = root.querySelector(".pair");
      if (pair || root.querySelector("[data-analysis],.brief-values")) {
        const data = await dataFor(range, !!pair && panelId==="study-report");
        let reference, previous, until = +now, issue;
        try {
          reference = M.comparison(config,range,now);
          if (reference) {
            previous = await dataFor(reference);
            if (range.partial) {
              until = M.cutoff(reference.through, now);
            }
          }
        } catch (e) { issue = e.message; }
        if (ownRequest !== request || !shown) return;
        if (root.hasAttribute("data-brief")) window.HubBrief.summary(root,panelId,data,range,now,previous,reference,until);
        if (pair) window.HubPanels.draw(pair,panelId,data,range,now,previous,reference,drawn);
        analysis.draw(data,previous,+now,until,range,reference,issue,cards,drawn);
      }
      if (!cards.length) await dataFor(range);
      await Promise.all(cards.map(async card => {
        try {
          if (analysisCards.some(a=>a.analysis===card.analysis)) return;
          const entry = await runCard(card, config, now);
          if (ownRequest !== request || !shown) return;
          drawn.set(card.id, entry);
          if(panelId==="main"&&card.id==="time"&&!entry.result.value){
            const guide=root.querySelector(".dashboard-guide");
            guide.hidden=false;
            guide.innerHTML="За выбранные дни нет времени в Хроносе. Запишите занятие или посмотрите, как выглядят графики. "+button("demo","Посмотреть пример","hub-btn--sm");
          }
          chartResult(root.querySelector(`[data-chart="${card.id}"]`), entry, true);
        } catch (error) {
          if (ownRequest === request) root.querySelector(`[data-chart="${card.id}"]`).textContent = error.message || error;
        }
      }));
    } catch (error) {
      if (ownRequest === request) showAlert(error.message || error);
    }
  }

  function showAlert(value) {
    message = value;
    const el = root.querySelector("#dashboard-message");
    if (el) { el.hidden = !value; el.textContent = value; }
  }
  async function act(work) {
    if (busy) return;
    busy = true;
    showAlert("");
    try { await work(); }
    catch (error) { showAlert(String(error.message || error)); }
    finally { busy = false; }
  }

  function dialog(title, html) {
    const el = document.createElement("dialog");
    el.className = "hub-dialog dashboard-dialog";
    el.setAttribute("aria-label", title);
    el.innerHTML = `<h2 class="hub-dialog__title">${esc(title)}</h2>${html}`;
    document.body.append(el);
    el.addEventListener("close", () => { releaseCharts(dialogCharts, el); el.remove(); });
    el.addEventListener("click", event => { if (event.target.closest("[data-dialog-close]")) el.close(); });
    el.showModal();
    return el;
  }

  const dismiss = '<button class="hub-btn hub-btn--quiet" type="button" data-dialog-close>Закрыть</button>';
  const save = '<button class="hub-btn hub-btn--primary" type="submit">Сохранить</button>';
  const errorOutput = '<p class="hub-hint hub-hint--error" role="alert" data-dialog-error></p>';
  const showError = (el, error) => { el.querySelector("[data-dialog-error]").textContent = String(error.message || error); };

  function readForm(form) {
    const payload = Object.fromEntries(new FormData(form));
    payload.recent = Number(payload.recent) || 14;
    if (payload.target != null) payload.target = payload.target === "" ? null : Number(payload.target);
    return payload;
  }

  function updatePeriodFields(form) {
    const period = form.elements.period?.value;
    for (const section of form.querySelectorAll("[data-period-fields]")) section.hidden = section.dataset.periodFields !== period;
    const compare = form.querySelector("[data-custom-compare]");
    if (compare) compare.hidden = form.elements.compare.value !== "custom";
  }

  function editPanel(original, period = null) {
    const current = { ...(original || defaultPanel), ...(period ? { period } : {}) };
    const el = dialog(original ? "Параметры панели" : "Новая панель",
      `<form class="dashboard-editor">${field("title", "Название панели", original?.title, "text", 'maxlength="80" required')}
      ${timeRange(current)}${select("compare", "Сравнение", { off: "Выключено", previous: "Предыдущий равный период", custom: "Свой диапазон" }, current.compare)}
      <div data-custom-compare>${field("compareFrom", "Начало периода сравнения", current.compareFrom, "date")}</div>
      ${errorOutput}<div class="hub-btn-row">${save}${dismiss}${original && original.id !== "main" && original.id !== overview.id && !own(reportPanels, original.id) ? button("delete-panel", "Удалить панель", "hub-btn--quiet") : ""}</div></form>`);
    const form = el.querySelector("form");
    updatePeriodFields(form);
    form.onchange = () => updatePeriodFields(form);
    form.onsubmit = event => {
      event.preventDefault();
      void act(async () => {
        const payload = readForm(form);
        try {
          payload.title = payload.title.trim();
          if (!payload.title) throw Error("Укажите название панели");
          M.comparison(payload, M.range(payload));
          if (!original && panels.length >= 20) throw Error("Можно сохранить до 20 панелей");
          const id = original?.id || crypto.randomUUID();
          await hub.data.set(prefix + id, { ...current, ...payload, id, v: 1 });
          anchors.delete(id);
          panelId = id; editing = true; el.close(); await refresh();
        } catch (error) { showError(el, error); }
      });
    };
    const deletePanel = el.querySelector('[data-dashboard-action="delete-panel"]');
    if (deletePanel) deletePanel.onclick = () => void act(async () => {
      deletePanel.remove();
      const confirm = document.createElement("button");
      confirm.className = "hub-btn"; confirm.type = "button"; confirm.textContent = "Подтвердить удаление панели";
      el.querySelector(".hub-btn-row").append(confirm);
      confirm.onclick = () => void act(async () => {
        await hub.data.remove(prefix + original.id);
        panelId = "main"; el.close(); await refresh();
        for (const path of await hub.data.keys(cardPrefix + original.id + "/")) {
          try { await hub.data.remove(path); } catch { /* карточки исключены удалённой панелью */ }
        }
      });
    });
  }

  function editComparison() {
    const config = { ...panel(), anchor: anchors.get(panelId) };
    const span = M.range(config);
    const choices = { off: "Без сравнения", previous: "Предыдущий равный период", custom: "Другой период" };
    const el = dialog("Сравнение периодов", `<form class="dashboard-editor">
      <p class="hub-dialog__body">Выбранный период · ${esc(spanDates(span))}</p>
      ${select("compare", "Сравнить с", choices, config.compare)}
      <div data-custom-compare>${field("compareFrom", "Первый день второго периода", config.compareFrom, "date")}</div>
      <p class="hub-muted" data-reference></p>${errorOutput}
      <div class="hub-btn-row">${save}${dismiss}</div></form>`);
    const form = el.querySelector("form");
    const values = () => ({ compare: form.elements.compare.value, compareFrom: form.elements.compareFrom.value });
    const describe = () => {
      updatePeriodFields(form);
      let reference = null;
      try { reference = M.comparison(values(), span); } catch { /* поле ещё заполняется */ }
      form.querySelector("[data-reference]").textContent = reference ? `Период сравнения · ${spanDates(reference)}`
        : values().compare === "custom" ? "Длительность второго периода совпадёт с выбранным периодом." : "";
    };
    form.oninput = describe;
    form.onsubmit = event => {
      event.preventDefault();
      void act(async () => {
        try { M.comparison(values(), span); await updatePanel(values()); el.close(); }
        catch (error) { showError(el, error); }
      });
    };
    describe();
  }

  function optionsFor(card) {
    const metric = own(M.measures, card.metric) ? M.measures[card.metric] : null;
    const chronos = metric?.source === "chronos", time = card.metric === "minutes", formula = card.metric === "formula";
    if (card.metric === "bookGenres") return {
      chartOptions: { table: M.charts.table, rank: M.charts.rank, bars: M.charts.bars }, op: { sum: "Сумма" },
      groups: { genre: "По жанрам" }, chronos: false, formula: false,
    };
    const chartOptions = Object.fromEntries(Object.entries(M.charts).filter(([id]) =>
      !["heat", "histogram", "box", "stacked", "percent", "ring", "rank"].includes(id)
      || time && ["ring", "rank", "heat", "stacked", "percent"].includes(id) || chronos && ["histogram", "box"].includes(id)));
    const timeCharts = { day: "По дням", week: "По неделям", seven: "По 7 дней", month: "По месяцам", weekday: "По дням недели" };
    const labels = chronos && !["activeDays", "activeAverage"].includes(card.metric) ? { category: "По категориям", activity: "По занятиям" }
      : ["inboxDestination", "diaryMinutes", "diaryMarks"].includes(card.metric) ? { activity: "По названию" } : {};
    const automatic = ["heat", "histogram", "box", "stacked", "percent", "calendar"].includes(card.chart);
    const groups = ["stacked","percent"].includes(card.chart) ? {day:"По дням · категории",activity:"По дням · дела"} : automatic ? { day: "По дням" } : card.chart === "ring" ? labels : { ...timeCharts, ...labels };
    return { chartOptions, chronos, formula, op: automatic || metric?.ratio || formula ? { sum: "По показателю" } : M.operations, groups };
  }

  function openLibrary() {
    const presets = [...analysisCards, defaults[4], defaults[5], ...Object.keys(reportPanels).flatMap(reportCards),
      { metric: "goalRate", title: M.measures.goalRate.title, chart: "bars" }];
    const el = dialog("Библиотека карточек", `<ul class="dashboard-library hub-list">${presets.map((card, i) =>
      `<li><button type="button" class="hub-btn" data-preset="${i}">${esc(card.title)}</button></li>`).join("")}</ul>
      <div class="hub-btn-row">${button("history", "История учёта", "hub-btn--quiet")}${dismiss}</div>`);
    el.querySelector('[data-dashboard-action="history"]').onclick = () => {
      const { through } = M.range({ ...panel(), anchor: anchors.get(panelId) });
      el.close(); void act(() => hub.stats.screen("overview", through));
    };
    el.addEventListener("click", event => {
      const preset = event.target.closest("[data-preset]");
      if (!preset) return;
      const { id, ...card } = presets[Number(preset.dataset.preset)];
      el.close(); editCard(null, card);
    });
  }

  function editCard(original, preset) {
    const linked = original || preset;
    if (analysisCards.some(a => a.analysis === linked?.analysis)) {
      const current = baseCard(linked);
      const el = dialog(original ? "Настроить карточку" : "Добавить карточку",
        `<form class="dashboard-editor">${field("title","Название",current.title,"text",'required maxlength="80"')}
        ${select("size","Размер",sizes,current.size)}<p>Период и сравнение берутся из панели.</p>
        ${errorOutput}<div class="hub-btn-row">${save}${dismiss}</div></form>`);
      el.querySelector("form").onsubmit = e => {
        e.preventDefault();
        const payload = Object.fromEntries(new FormData(e.target));
        void act(async () => {
          if (!payload.title.trim() || (!original && cards.length>=30)) {
            showError(el, Error(!payload.title.trim() ? "Укажите название" : "На панели уже 30 карточек")); return;
          }
          const card = {...current,...payload, id:original?.id || crypto.randomUUID(), order:original?.order ?? cards.length};
          await writeCard(card, card);
          el.close(); await refresh();
        });
      };
      return;
    }
    const current = baseCard(original ?? { title: "", chart: "bars", size: "wide", ...preset });
    const dropdown = Object.entries(M.sourceNames).map(([src, label]) => `<optgroup label="${esc(label)}">${Object.entries(M.measures)
      .filter(([, metric]) => metric.source === src).map(([id, metric]) => option(id, metric.title, current.metric)).join("")}</optgroup>`).join("");
    const el = dialog(original ? "Настроить карточку" : "Новая карточка",
      `<form class="dashboard-editor dashboard-card-editor">
      <div class="dashboard-editor-settings">
      ${field("title", "Название", current.title, "text", 'maxlength="100"')}
      <label class="hub-field"><span class="hub-label">Источники и показатели</span><select name="metric" class="hub-input" aria-label="Источники и показатели">
      ${dropdown}${option("formula", "Формула из показателей", current.metric)}</select></label>
      <div class="dashboard-fields" data-filters hidden>
        ${select("category", "Категория", { "": "Все", ...categoryList }, current.category || "")}
        <label class="hub-field"><span class="hub-label">Занятие</span><select name="activity" class="hub-input">${option("", "Все", current.activity || "")}
        ${[...activityList].sort().map(name => option(name, name, current.activity)).join("")}</select></label>
      </div>
      ${timeRange(current, true)}
      <div class="dashboard-fields" data-config></div>
      <details class="dashboard-extra"><summary>Дополнительно</summary>
      <div data-formula hidden>${field("formula", "Формула", current.formula, "text", 'maxlength="200"')}
      <details class="chart-data"><summary>Имена показателей</summary><p class="hub-hint">${Object.entries(M.measures).map(([id, metric]) => `${id} — ${esc(metric.title)}`).join(" · ")}</p></details></div>
      <label data-utc class="hub-check"><input name="utc" type="checkbox"${current.utc ? " checked" : ""}><span>Границы дня по UTC</span></label>
      <div class="dashboard-fields">
        ${select("size", "Размер", sizes, current.size)}
        ${select("color", "Цвет", Object.fromEntries(C.colors.map((id, i) => [id, ["Акцент", "Текст", "Предупреждение", "Успех", "Информация", "Приглушённый"][i]])), current.color)}
        ${select("trend", "Дополнительная серия", { off: "Выключена", avg7: "Среднее за 7 дней", avg30: "Среднее за 30 дней", cumulative: "Накопительная сумма" }, current.trend || "off")}
        ${field("target", "Целевая линия", current.target, "number", 'step="any"')}
      </div></details></div>
      <div class="dashboard-editor-visual">
      <fieldset class="dashboard-chart-types"><legend>Вид графика</legend><div data-chart-types></div></fieldset>
      <h3 class="hub-section-title">Живой предпросмотр</h3>
      <div class="stats-panel" data-chart-preview><p class="hub-muted">Загружаем данные…</p></div></div>
      <footer class="dashboard-editor-footer">${errorOutput}<div class="hub-btn-row"><button class="hub-btn hub-btn--quiet" type="button" data-dialog-close>Отмена</button>${save}</div></footer></form>`);
    const form = el.querySelector("form");
    let previewVersion = 0, previewTimer;
    const payload = () => {
      const draft = readForm(form);
      draft.utc = Boolean(draft.utc);
      draft.title = draft.title.trim() || M.measures[draft.metric]?.title || "Формула";
      const available = optionsFor(draft);
      if (!own(available.chartOptions, draft.chart) || !own(available.groups, draft.group)) throw Error("Выберите совместимые параметры карточки");
      if (!available.chronos) { draft.category = ""; draft.activity = ""; draft.utc = false; }
      if (draft.chart === "ring" && !["category", "activity", "genre"].includes(draft.group)) draft.group = "category";
      if (draft.trend !== "off" && (draft.group !== "day" || !["line", "bars"].includes(draft.chart))) draft.trend = "off";
      if (draft.trend === "cumulative" && !["sum","count"].includes(draft.op)) throw Error("Накопление доступно для суммы, количества и доли.");
      if (available.formula) {
        M.parseFormula(draft.formula);
        if (draft.trend !== "off") throw Error("Для формулы отключите дополнительную серию.");
      }
      return draft;
    };
    function configureGroup(metric, chart, from) {
      const { groups, op } = optionsFor({ metric, chart });
      const pick = (options, preferred) => own(options, preferred) ? preferred : Object.keys(options)[0];
      form.querySelector("[data-config]").innerHTML =
        select("group", "Группировка", groups, pick(groups, from.group)) +
        select("op", "Расчёт", op, pick(op, from.op || M.measures[metric]?.default));
    }
    function configure(metric, from) {
      const available = optionsFor({ metric });
      const preferred = (options, value, fallback) => own(options, value) ? value : own(options, fallback) ? fallback : Object.keys(options)[0];
      const icons = { number: "type", table: "list-checks", line: "arrow-big-up", ring: "timer", calendar: "calendar",
        heat: "layout-grid", rank: "list-todo", stacked: "layers", percent: "layers", box: "git-compare-arrows" };
      const chart = preferred(available.chartOptions, from.chart, "bars");
      form.querySelector("[data-chart-types]").innerHTML = Object.entries(available.chartOptions).map(([id, label]) =>
        `<label><input type="radio" name="chart" value="${id}"${id === chart ? " checked" : ""}>${H.icon(icons[id] || "chart-column")}
          <span>${esc(label)}</span></label>`).join("");
      configureGroup(metric, chart, from);
      form.querySelector("[data-formula]").hidden = !available.formula;
      form.querySelector("[data-filters]").hidden = !available.chronos;
      form.querySelector("[data-utc]").hidden = !available.chronos;
      if (available.formula) form.querySelector(".dashboard-extra").open = true;
    }
    function preview() {
      updatePeriodFields(form);
      clearTimeout(previewTimer);
      const version = ++previewVersion;
      previewTimer = setTimeout(async () => {
        try {
          const draft = { ...payload(), id: "preview" };
          const entry = await runCard(draft);
          if (version === previewVersion && el.open) chartResult(form.querySelector("[data-chart-preview]"), entry);
        } catch (error) {
          if (version === previewVersion && el.open) form.querySelector("[data-chart-preview]").textContent = error.message;
        }
      }, 100);
    }
    el.addEventListener("close", () => clearTimeout(previewTimer));
    configure(current.metric, current);
    form.addEventListener("input", event => {
      const from = { chart: form.elements.chart?.value, group: form.elements.group?.value, op: form.elements.op?.value };
      if (event.target.name === "metric") configure(event.target.value, from);
      if (event.target.name === "chart") configureGroup(form.elements.metric.value, from.chart, from);
      preview();
    });
    form.onsubmit = event => {
      event.preventDefault();
      void act(async () => {
        try {
          if (!original && cards.length >= 30) throw Error("На панели можно сохранить до 30 карточек");
          const draft = payload();
          M.range(draft.period === "inherit" ? panel() : draft);
          const card = baseCard({ ...draft, id: original?.id || crypto.randomUUID(), order: original?.order ?? cards.length });
          await writeCard(card, card);
          el.close();
          await refresh();
        } catch (error) { showError(el, error); }
      });
    };
    preview();
  }

  async function writeCard(card, value) {
    if (newDefaults && panel().layout !== (expandedLayout ? 3 : 2)) {
      const next = { ...panel(), layout: expandedLayout ? 3 : 2 };
      await hub.data.set(prefix + panelId, next);
      panels = panels.map(row => row.id === panelId ? next : row);
    }
    await hub.data.set(key(card), value);
  }

  async function reorder(from, to) {
    if (to < 0 || from < 0 || to === from || to >= cards.length) return;
    const next = [...cards];
    next.splice(to, 0, next.splice(from, 1)[0]);
    for (const [order, card] of next.entries()) if (card.order !== order) await writeCard(card, { ...card, order });
    await refresh();
  }

  async function resizeCard(card, size) {
    if (card && card.size !== size) {
      await writeCard(card, { ...card, size });
      await refresh();
    }
  }

  function exportDialog(entries) {
    if (!entries.length) { showAlert("Дождитесь загрузки карточек"); return; }
    const el = dialog("Выгрузить статистику",
      `<form class="dashboard-editor"><p class="hub-dialog__body">Файл содержит статистику в открытом виде. Сохраните его там, где он будет доступен только вам.</p>
      ${select("format", "Формат", { pdf: "PDF · панель", xlsx: "Excel · значения", csv: "CSV · значения",
      ...(entries.length === 1 ? { png: "PNG · карточка" } : {}) }, entries.length === 1 ? "png" : "pdf")}
      <label class="hub-check"><input type="checkbox" required><span>Подтверждаю выгрузку открытого файла</span></label>
      ${errorOutput}<div class="hub-btn-row"><button type="submit" class="hub-btn hub-btn--primary">Выгрузить</button>${dismiss}</div></form>`);
    el.querySelector("form").onsubmit = event => {
      event.preventDefault();
      void act(async () => {
        try { if (await window.HubDashboardExport.save(event.target.elements.format.value, entries)) el.close(); }
        catch (error) { showError(el, error); }
      });
    };
  }

  function openSource(source, date) {
    const open = source === "review" ? "review" : source;
    return hub.stats.screen(open, date);
  }

  async function updatePanel(patch) {
    await hub.data.set(prefix + panelId, { ...panel(), ...patch });
    await refresh();
  }

  function movePeriod(direction) {
    const config = panel(), range = M.range({ ...config, anchor: anchors.get(panelId) });
    const length = Math.round((Date.parse(range.after) - Date.parse(range.first)) / 86400000);
    if (config.period === "custom") {
      const last = config.through || range.through;
      void act(() => updatePanel({ first: M.shift(range.first, direction * length), through: M.shift(last, direction * length) }));
    } else {
      const forward = M.shift(range.through, length);
      anchors.set(panelId, direction < 0 ? M.shift(range.first, -1) : forward);
      void refresh();
    }
  }

  // Build a fully isolated example through the same aggregators as a personal dashboard.
  function showExample(){
    const example=dialog("Пример панели",`<p class="hub-muted">Демонстрационные данные за 14 дней. При создании панели перенесётся только расположение графиков.</p>
      <div class="dashboard-grid"></div><div class="hub-btn-row">${errorOutput}
        <button type="button" class="hub-btn hub-btn--sm hub-btn--primary" data-use-template>Создать со своими данными</button>${dismiss}</div>`);
    example.classList.add("dashboard-example");
    example.querySelector("[data-use-template]").onclick=()=>act(async()=>{
      try{
        if(panels.length>=20)throw Error("Можно сохранить до 20 панелей");
        let title="Пример обзора", n=1;
        while(panels.some(p=>p.title===title))title="Пример обзора "+(++n);
        const id=crypto.randomUUID();
        await hub.data.set(prefix+id,{...defaultPanel,id,title,template:"overview-v1"});
        panelId=id;editing=false;example.close();
        try{localStorage.setItem("dashboard-selected",id);}catch{ /* локальный выбор необязателен */ }
        await refresh();
      }catch(error){showError(example,error);}
    });
    const span=M.range({period:"recent",recent:14});
    const names=["Чтение","Исследование","Проект","Прогулка","Музыка"];
    const report={goals:[],tasks:[],reviews:[],studyDays:[],available:{lists:true}};
    const records=[];
    M.dates(span).forEach((date,i)=>{
      const total=4+i%3, done=1+(i*3)%total;
      report.goals.push({date,total,done});
      report.tasks.push({date,completed:2+(i*5)%7});
      report.reviews.push({date,answers:5+(i*11)%23});
      report.studyDays.push({date,minutes:20+(i*17)%90});
      for(let j=0;j<2+i%4;j++){
        const startedAt=+new Date(date+"T08:00")+(j*165+i%3*35)*60000;
        records.push({id:i+"-"+j,name:names[(i+j)%names.length],startedAt,endedAt:startedAt+(20+(i*13+j*31)%90)*60000});
      }
    });
    const data={report,records,categories:new Map(names.map(n=>[n,n])),categoryFor:name=>name};
    for(const spec of expanded){
      const card=baseCard(spec), range=card.period==="recent"?M.range(card):span;
      const result=M.series(card,data,range);
      const box=document.createElement("section");
      box.className="stats-panel dashboard-card";box.dataset.size=card.size;box.dataset.kind=card.chart;
      box.innerHTML=`<h2 class="hub-section-title">${esc(card.title)}</h2><div class="dashboard-chart"></div>`;
      example.querySelector(".dashboard-grid").append(box);
      chartResult(box.lastElementChild,{card,result,span:range},true);
    }
  }

  root.addEventListener("change", event => {
    const input=event.target;
    if (input.matches(".panel-choose")) root.querySelector(`[data-dashboard-panel="${input.value}"]`)?.click();
    if (input.matches(".period-choose")) root.querySelector(`[data-dashboard-period="${input.value}"]`)?.click();
  });
  root.addEventListener("click", event => {
    if(event.target.closest('[data-dashboard-action="demo"]')){event.target.closest("details")?.removeAttribute("open");showExample();return;}
    const period = event.target.closest("[data-dashboard-period]")?.dataset.dashboardPeriod;
    if (period) {
      if (period === "custom") editPanel(panel(), period);
      else { anchors.delete(panelId); void act(() => updatePanel({ period })); }
      return;
    }
    const filter = event.target.closest("[data-card-filter]");
    if (filter) {
      const mode = filter.dataset.cardFilter;
      for (const btn of root.querySelectorAll("[data-card-filter]")) btn.setAttribute("aria-pressed",String(btn===filter));
      for (const el of root.querySelectorAll(".dashboard-grid [data-kind]")) {
        el.hidden = mode!=="all" && (el.dataset.kind==="number")!==(mode==="number");
      }
      return;
    }
    const tab = event.target.closest("[data-dashboard-panel]");
    const trigger = event.target.closest("[data-dashboard-action]");
    const source = event.target.closest("[data-dashboard-source]");
    const order = event.target.closest("[data-sort-card]");
    if (source) { void act(() => openSource(source.dataset.dashboardSource, source.dataset.date)); return; }
    if (order) {
      const table = order.closest("table"), body = table.tBodies[0];
      const index = order.dataset.sortCard, entry = drawn.get(index);
      if (!entry || !body) return;
      sorting = sorting === index ? "" : index;
      const values = entry.result.points.slice(0, 366);
      const rows = Array.from(body.rows).map(row => ({ row, value: values.find(point => point.label === row.cells[0].textContent)?.value }));
      rows.sort((a, b) => sorting ? (b.value ?? -Infinity) - (a.value ?? -Infinity) : (a.value ?? Infinity) - (b.value ?? Infinity));
      body.append(...rows.map(item => item.row));
      return;
    }
    if (tab) {
      panelId = tab.dataset.dashboardPanel; editing = false;
      window.scrollTo(0,0);
      try { localStorage.setItem("dashboard-selected", panelId); } catch { /* локальный выбор необязателен */ }
      void refresh(); return;
    }
    const action = trigger?.dataset.dashboardAction;
    const id = trigger?.closest("[data-card]")?.dataset.card, card = cards.find(row => row.id === id);
    const menu = trigger?.closest("details.dashboard-menu");
    if (menu) menu.open = false;
    if (action === "edit-mode") { editing = !editing; void refresh(); }
    else if (action === "previous" || action === "next") movePeriod(action === "previous" ? -1 : 1);
    else if (action === "compare") editComparison();
    else if (action === "library") openLibrary();
    else if (action === "new-panel" || action === "panel-settings") editPanel(action === "panel-settings" ? panel() : null);
    else if (action === "new-card" || action === "edit-card") editCard(card);
    else if (action === "export") exportDialog([...drawn.values()]);
    else if (action === "zoom" && drawn.has(id)) {
      const entry = drawn.get(id), el = dialog(entry.card.title,
        `<div data-zoom-chart></div><div class="hub-btn-row">${button("export-card", "Выгрузить карточку")}${dismiss}</div>`);
      chartResult(el.querySelector("[data-zoom-chart]"), entry);
      el.querySelector('[data-dashboard-action="export-card"]').onclick = () => exportDialog([entry]);
      el.querySelector("[data-zoom-chart]").onclick = e => {
        const target = e.target.closest("[data-dashboard-source]");
        if (target) { el.close(); void act(() => openSource(target.dataset.dashboardSource, target.dataset.date)); }
      };
    } else if (card && action === "resize") {
      const next = { small: "four", four: "wide", wide: "eight", eight: "large", large: "small" };
      void act(() => resizeCard(card, next[card.size] || "small"));
    } else if (card && (action === "card-up" || action === "card-down")) {
      const from = cards.indexOf(card);
      void act(() => reorder(from, from + (action === "card-up" ? -1 : 1)));
    } else if (card && action === "copy-card") void act(async () => {
      if (cards.length >= 30) throw Error("На панели можно сохранить до 30 карточек");
      const copy = { ...card, id: crypto.randomUUID(), order: cards.length };
      await writeCard(copy, copy); await refresh();
    }); else if (card && action === "delete-card") {
      const el = dialog("Удалить карточку?", `<p>${esc(card.title)}</p><div class="hub-btn-row">${button("confirm", "Удалить")}${dismiss}</div>`);
      el.querySelector('[data-dashboard-action="confirm"]').onclick = () => void act(async () => {
        await writeCard(card, { v: 1, deleted: true });
        el.close(); await refresh();
      });
    }
  });
  root.addEventListener("pointerdown", event => {
    const handle = event.target.closest(".dashboard-resize");
    const el = handle?.closest("[data-card]");
    if (!el || event.pointerType !== "mouse" || event.button !== 0) return;
    const card = cards.find(row => row.id === el.dataset.card);
    if (!card) return;
    const start = { x: event.clientX, y: event.clientY };
    handle.setPointerCapture(event.pointerId);
    handle.addEventListener("pointerup", end => {
      const x = end.clientX - start.x, y = end.clientY - start.y;
      if (Math.max(Math.abs(x), Math.abs(y)) < 30) return;
      handle.addEventListener("click", click => { click.stopPropagation(); click.preventDefault(); }, { once: true });
      const size = x < -30 ? "small" : y > 45 ? "large" : y < -45 || x > 30 ? "wide" : card.size;
      void act(() => resizeCard(card, size));
    }, { once: true });
  });
  const cardIndex = el => cards.findIndex(card => card.id === el?.dataset.card);
  root.addEventListener("pointerdown", event => {
    const handle = event.target.closest(".dashboard-grip");
    if (!handle || busy || event.pointerType !== "mouse" || event.button !== 0) return;
    const origin = handle.closest("[data-card]");
    const start = [event.clientX, event.clientY];
    let target, moved = false;
    handle.setPointerCapture(event.pointerId);
    const drag = new AbortController();
    const options = { signal: drag.signal };
    handle.addEventListener("pointermove", move => {
      if (!moved && Math.hypot(move.clientX - start[0], move.clientY - start[1]) < 5) return;
      moved = true;
      origin.classList.add("dashboard-dragging");
      const over = document.elementFromPoint(move.clientX, move.clientY)?.closest("[data-card]");
      if (over === target) return;
      target?.removeAttribute("data-drop");
      target = over && over !== origin ? over : null;
      if (target) target.dataset.drop = cardIndex(target) > cardIndex(origin) ? "after" : "before";
    }, options);
    const clean = () => {
      drag.abort();
      origin.classList.remove("dashboard-dragging");
      target?.removeAttribute("data-drop");
    };
    handle.addEventListener("pointerup", () => {
      clean();
      if (target) void act(() => reorder(cardIndex(origin), cardIndex(target)));
    }, options);
    handle.addEventListener("lostpointercapture", clean, options);
  });
  root.addEventListener("keydown", event => {
    const handle = event.target.closest(".dashboard-grip");
    if (!handle || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const card = handle.closest("[data-card]"), from = cardIndex(card);
    void act(async () => {
      await reorder(from, from + (event.key === "ArrowUp" ? -1 : 1));
      root.querySelector(`[data-card="${card.dataset.card}"] .dashboard-grip`)?.focus();
    });
  });

  hub.data.watch(prefix, (_, { source }) => { if (source === "external") void refresh(); });
  hub.data.watch(cardPrefix, (_, { source }) => { if (source === "external") void refresh(); });
  function invalidate(clearActivity = false) {
    reports.clear();
    if (clearActivity) activities = null;
    void refresh();
  }
  hub.on("stats.activity-changed", () => invalidate(true));
  hub.on("stats.report-changed", () => invalidate());
  hub.data.watch("categories/", () => invalidate());
  hub.data.watch("category-display/", () => invalidate());
  hub.data.watch("activity-categories/", () => invalidate());
  hub.data.watch("assignments/", () => invalidate());
  hub.on("app.visibility", visible => { if (visible && shown) invalidate(true); });
  hub.theme.onChange(() => { if (shown) invalidate(); });
  window.HubDashboard = {
    async open(id,card){
      if(!validId(id))return;
      panelId=id;
      await refresh();
      if(card) expandedCards.add(id);
      if(card && root.querySelector(".extra-cards")) root.querySelector(".extra-cards").open=true;
      if (card) {
        const target = Array.from(root.querySelectorAll("[data-card]")).find(el=>el.dataset.card===card);
        if (target?.matches('[data-analysis="rhythm"],[data-analysis="inbox"]')) {
          root.querySelector('.brief-story button[aria-expanded="false"]')?.click();
        }
        target?.scrollIntoView({block:"center"});
      }
    }, show(visible) {
    root.hidden = !visible;
    if (shown !== visible) {
      shown = visible;
      if (shown) void refresh();
      else releaseCharts(dashboardCharts, root);
    }
  } };
})();
