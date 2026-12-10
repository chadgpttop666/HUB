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
    { id: "goals", title: "Цели дня", metric: "goalRate", chart: "number" },
    { id: "time-series", title: "Динамика времени", metric: "minutes", chart: "bars", size: "wide", trend: "avg7", group: "day" },
    { id: "tasks", title: "Задачи сделано", metric: "completed", chart: "bars", group: "day" },
  ];
  const defaultPanel = { id: "main", title: "Общая", period: "recent", recent: 14, compare: "off", v: 1 };
  const button = (action, label, cls = "") => `<button class="hub-btn ${cls}" type="button" data-dashboard-action="${action}">${label}</button>`;
  const option = (id, label, key) => `<option value="${esc(id)}"${id === key ? " selected" : ""}>${esc(label)}</option>`;
  const select = (name, label, options, value) => `<label class="hub-field"><span class="hub-label">${label}</span>
    <select name="${name}" aria-label="${esc(label)}" class="hub-input">${Object.entries(options).map(([id, title]) => option(id, title, value)).join("")}</select></label>`;
  const field = (name, label, value, type = "text", attrs = "") => `<label class="hub-field"><span class="hub-label">${label}</span>
    <input name="${name}" class="hub-input" type="${type}" value="${esc(value)}" ${attrs}></label>`;
  const timeRange = (config, inherit = false) => select("period", "Период", {
    ...(inherit ? { inherit: "Как на панели" } : {}), day: "Сегодня", week: "Текущая неделя",
    month: "Текущий месяц", year: "Текущий год", recent: "Последние N дней", custom: "Свой диапазон",
  }, config.period || (inherit ? "inherit" : "recent")) + `
    <div data-period-fields="recent">${field("recent", "Дней", config.recent || 14, "number", 'min="1" max="366"')}</div>
    <div data-period-fields="custom" class="dashboard-fields">${field("first", "Начало", config.first, "date")}${field("through", "Конец", config.through, "date")}</div>`;
  let panelId = "main", panels = [], cards = [], drawn = new Map(), shown = false, editing = false, busy = false, request = 0;
  let activities, categoryList = {}, activityList = new Set(), message = "", sorting = "";
  const reports = new Map();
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
    panels.sort((a, b) => a.id === "main" ? -1 : b.id === "main" ? 1 : a.title.localeCompare(b.title, "ru"));
    if (!panels.some(row => row.id === panelId)) panelId = "main";
    const dir = cardPrefix + panelId + "/";
    const data = await hub.data.keys(dir);
    const entries = new Map();
    if (panelId === "main") for (const [order, card] of defaults.entries()) entries.set(card.id, baseCard({ ...card, order }));
    for (const path of data) {
      const row = hub.data.peek(path), id = path.slice(dir.length);
      if (row?.v !== 1 || !validId(id)) continue;
      if (row.deleted) entries.delete(id);
      else if (own(M.measures, row.metric) || row.metric === "formula" || /^ext_[a-f0-9]+_[a-z0-9_]+$/.test(row.metric)) entries.set(id, baseCard({ ...row, id }));
    }
    cards = [...entries.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)).slice(0, 30);
  }

  function table(result, card, span) {
    const rows = result.points || [];
    if (!rows.length) return '<p class="hub-muted">Нет данных за этот период.</p>';
    return `<div class="stats-overflow" tabindex="0" role="region" aria-label="Значения графика"><table class="stats-table">
      <thead><tr><th scope="col">Группа</th><th scope="col"><button type="button" class="hub-btn hub-btn--sm hub-btn--quiet" data-sort-card="${esc(card.id)}">Значение</button></th></tr></thead>
      <tbody>${rows.slice(0, 366).map(row => `<tr><th scope="row">${esc(row.label)}</th><td>${
        result.source ? `<button type="button" class="hub-btn hub-btn--sm hub-btn--quiet" data-dashboard-source="${esc(result.source)}" data-date="${esc(row.date || span.first)}">${esc(M.format(row.value, result.unit))}</button>`
          : esc(M.format(row.value, result.unit))}</td></tr>`).join("")}</tbody></table></div>`;
  }

  async function dataFor(span) {
    const id = span.first + "/" + span.after;
    if (!reports.has(id)) {
      if (reports.size >= 24) reports.delete(reports.keys().next().value);
      reports.set(id, hub.stats.report(span.first, span.after).catch(error => { reports.delete(id); throw error; }));
    }
    if (!activities) activities = hub.stats.activity().catch(error => { activities = null; throw error; });
    const [report, records, categoryKeys] = await Promise.all([reports.get(id), activities, hub.data.keys("categories/")]);
    M.registerMetrics(report.metrics);
    const categories = new Map([["blocks", "Учебные блоки"], ...report.blocks.map(({ id, name }) => [id, name])]);
    for (const path of categoryKeys) {
      const name = hub.data.peek(path);
      if (typeof name === "string" && name.trim()) categories.set(path.slice("categories/".length), name);
    }
    categoryList = Object.fromEntries([...categories, ["unassigned", "Без категории"]]);
    activityList = new Set(records.map(record => record.name));
    const categoryFor = activityCategories(records, categories, key => hub.data.peek(key));
    return { report, records, categories, categoryFor: name => categoryFor(activityName(name)) };
  }

  async function runCard(card, config = panel()) {
    const ownPeriod = card.period !== "inherit";
    const settings = ownPeriod ? { ...config, ...card } : config;
    const span = M.range(settings);
    const data = await dataFor(span), result = M.series(card, data, span);
    let against = null;
    let base = null;
    let reference = null;
    if (settings.compare && settings.compare !== "off") {
      // Для сравнения обе стороны имеют одинаковое число завершённых дней.
      const current = span.partial ? { ...span, after: span.through, through: M.shift(span.through, -1), partial: false } : span;
      if (current.first < current.after) {
        reference = M.comparison(settings, current);
        base = M.series(card, data, current);
        if (reference) against = M.series(card, await dataFor(reference), reference);
      }
    }
    return { card, result, span, against, base, reference };
  }

  function chartResult(box, entry) {
    const { card, result, span, against, base, reference } = entry;
    const graphic = !["number", "table"].includes(card.chart);
    const comparison = against && Number.isFinite(base?.value) && Number.isFinite(against.value) ?
      `<p class="hub-muted">Сравнение полных дней · ${esc(M.format(base.value, result.unit))} и ${esc(M.format(against.value, result.unit))}
      <br>${reference.first} — ${reference.through}</p>` : "";
    const denominatorLabel = { remembered: "проверенных ответов", bookEfficiency: "суммарной ценности" }[card.metric] || "непропущенных целей";
    const caption = result.denominator ? `<p class="hub-muted">Знаменатель · ${M.format(result.denominator, "number")} ${denominatorLabel}</p>`
      : card.metric === "bookGenres" ? '<p class="hub-muted">Книга может относиться к нескольким жанрам.</p>'
      : card.chart === "ring" && ["category", "activity"].includes(card.group)
        ? `<p class="hub-muted">Доли от суммы после фильтра · ${esc(M.format(result.value, result.unit))}</p>` : "";
    const chart = graphic ? `<canvas width="720" height="300" role="img" aria-label="${esc(card.title)}"></canvas><p class="hub-hint dashboard-tooltip" aria-live="polite"></p>` : "";
    const values = table(result, card, span);
    box.innerHTML = `${card.chart === "number" ? `<strong class="dashboard-value">${esc(M.format(result.value, result.unit))}</strong>` : ""}
      ${chart}${caption}${comparison}${card.chart === "table" ? values : graphic ? `<details class="chart-data"><summary>Значения и исходные записи</summary>${values}</details>` : ""}
      ${result.source ? `<button class="hub-btn hub-btn--sm hub-btn--quiet" type="button" data-dashboard-source="${esc(result.source)}" data-date="${span.through}">Исходные записи</button>` : ""}`;
    const canvas = box.querySelector("canvas");
    if (!canvas) return;
    if (card.size === "large") canvas.height = 380;
    const hits = C.draw(canvas, card, result, span);
    const tip = box.querySelector(".dashboard-tooltip");
    canvas.addEventListener("pointermove", e => {
      const bounds = canvas.getBoundingClientRect();
      const x = (e.clientX - bounds.left) * canvas.width / bounds.width, y = (e.clientY - bounds.top) * canvas.height / bounds.height;
      const hit = hits.find(row => x >= row.x && x <= row.x + row.width && y >= row.y && y <= row.y + row.height);
      tip.textContent = hit?.tip || "";
    });
    canvas.addEventListener("pointerleave", () => { tip.textContent = ""; });
  }

  function markup() {
    return `<div class="dashboard-header">
      <div class="hub-btn-row" role="group" aria-label="Панели статистики">${panels.map(row =>
        `<button class="hub-btn hub-btn--sm" type="button" data-dashboard-panel="${row.id}" aria-pressed="${row.id === panelId}">${esc(row.title)}</button>`).join("")}
        ${button("new-panel", "+ Панель", "hub-btn--sm hub-btn--quiet")}
      </div>
      <div class="hub-btn-row">
        ${button("edit-mode", editing ? "Готово" : "Настроить", "hub-btn--sm")}
        ${button("export", "Выгрузить панель", "hub-btn--sm hub-btn--quiet")}
      </div>
    </div>
    <div class="dashboard-header"><p class="hub-muted" id="dashboard-range"></p>
      ${editing ? `<div class="hub-btn-row">${button("panel-settings", "Параметры панели", "hub-btn--sm")}
      ${button("new-card", "Добавить карточку", "hub-btn--sm hub-btn--primary")}</div>` : ""}
    </div>
    <p class="hub-hint hub-hint--error" id="dashboard-message" role="status"${message ? "" : " hidden"}>${esc(message)}</p>
    <div class="dashboard-grid">${cards.map((card, index) => `<article class="stats-panel dashboard-card" data-card="${card.id}" data-size="${esc(card.size)}"
      ${editing ? 'draggable="true"' : ""}>
      <div class="dashboard-card-head"><h2 class="hub-section-title">${esc(card.title || "Показатель")}</h2>
      ${button("zoom", "Развернуть", "hub-btn--sm hub-btn--quiet")}
      </div>
      ${editing ? `<div class="hub-btn-row dashboard-card-actions">${button("edit-card", "Изменить", "hub-btn--sm")}
        ${index ? button("card-up", "Выше", "hub-btn--sm hub-btn--quiet") : ""}
        ${index + 1 < cards.length ? button("card-down", "Ниже", "hub-btn--sm hub-btn--quiet") : ""}
        ${button("copy-card", "Дублировать", "hub-btn--sm hub-btn--quiet")}${button("delete-card", "Удалить", "hub-btn--sm hub-btn--quiet")}</div>` : ""}
      <div class="dashboard-chart" data-chart="${card.id}"><p class="hub-muted">Загружаем данные…</p></div>
      ${editing ? '<button type="button" class="hub-btn hub-btn--sm hub-btn--quiet dashboard-resize" data-dashboard-action="resize" title="Потяните на ПК или нажмите, чтобы изменить размер">Размер</button>' : ""}
    </article>`).join("")}</div>${cards.length ? "" : '<p class="hub-muted">На панели пока нет карточек.</p>'}`;
  }

  async function refresh() {
    if (!shown) return;
    const ownRequest = ++request;
    try {
      await loadOptions();
      if (ownRequest !== request || !shown) return;
      drawn = new Map();
      root.innerHTML = markup();
      const range = M.range(panel());
      root.querySelector("#dashboard-range").textContent = `${range.first} — ${range.through}${range.partial ? " · текущий день неполный" : ""}`;
      if (!cards.length) await dataFor(range);
      const config = panel();
      await Promise.all(cards.map(async card => {
        try {
          const entry = await runCard(card, config);
          if (ownRequest !== request || !shown) return;
          drawn.set(card.id, entry);
          chartResult(root.querySelector(`[data-chart="${card.id}"]`), entry);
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
    el.addEventListener("close", () => el.remove());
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

  function editPanel(original) {
    const current = original || defaultPanel;
    const el = dialog(original ? "Параметры панели" : "Новая панель",
      `<form class="dashboard-editor">${field("title", "Название панели", original?.title, "text", 'maxlength="80" required')}
      ${timeRange(current)}${select("compare", "Сравнение", { off: "Выключено", previous: "Предыдущий равный период", custom: "Свой диапазон" }, current.compare)}
      <div data-custom-compare>${field("compareFrom", "Начало периода сравнения", current.compareFrom, "date")}</div>
      ${errorOutput}<div class="hub-btn-row">${save}${dismiss}${original && original.id !== "main" ? button("delete-panel", "Удалить панель", "hub-btn--quiet") : ""}</div></form>`);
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
          await hub.data.set(prefix + id, { ...payload, id, v: 1 });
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
    return {
      chartOptions, chronos, formula, op: metric?.ratio || formula ? { sum: "По показателю" } : M.operations,
      groups: { day: "По дням", week: "По неделям", month: "По месяцам",
        ...(chronos ? { category: "По категориям", activity: "По занятиям" } : {}) },
    };
  }

  function editCard(original) {
    const current = baseCard(original ?? { title: "", chart: "bars", size: "wide" });
    const dropdown = Object.entries(M.sourceNames).map(([src, label]) => `<optgroup label="${esc(label)}">${Object.entries(M.measures)
      .filter(([, metric]) => metric.source === src).map(([id, metric]) => option(id, metric.title, current.metric)).join("")}</optgroup>`).join("");
    const el = dialog(original ? "Настроить карточку" : "Новая карточка",
      `<form class="dashboard-editor">
      ${field("title", "Название", current.title, "text", 'maxlength="100"')}
      <label class="hub-field"><span class="hub-label">Источники и показатели</span><select name="metric" class="hub-input" aria-label="Источники и показатели">
      ${dropdown}${option("formula", "Формула из показателей", current.metric)}</select></label>
      <div data-formula hidden>${field("formula", "Формула", current.formula, "text", 'maxlength="200"')}
      <details class="chart-data"><summary>Имена показателей</summary><p class="hub-hint">${Object.entries(M.measures).map(([id, metric]) => `${id} — ${esc(metric.title)}`).join(" · ")}</p></details></div>
      <div class="dashboard-fields" data-config></div>
      <div class="dashboard-fields" data-filters hidden>
        ${select("category", "Категория", { "": "Все", ...categoryList }, current.category || "")}
        <label class="hub-field"><span class="hub-label">Занятие</span><select name="activity" class="hub-input">${option("", "Все", current.activity || "")}
        ${[...activityList].sort().map(name => option(name, name, current.activity)).join("")}</select></label>
        <label class="hub-check"><input name="utc" type="checkbox"${current.utc ? " checked" : ""}><span>Границы дня по UTC</span></label>
      </div>
      ${timeRange(current, true)}
      <div class="dashboard-fields">
        ${select("size", "Размер", { small: "1 × 1", wide: "2 × 1", large: "2 × 2" }, current.size)}
        ${select("color", "Цвет", Object.fromEntries(C.colors.map((id, i) => [id, ["Акцент", "Текст", "Предупреждение", "Успех", "Информация", "Приглушённый"][i]])), current.color)}
        ${select("trend", "Дополнительная серия", { off: "Выключена", avg7: "Среднее за 7 дней", avg30: "Среднее за 30 дней", cumulative: "Накопительная сумма" }, current.trend || "off")}
        ${field("target", "Целевая линия", current.target, "number", 'step="any"')}
      </div>
      <div class="stats-panel" data-chart-preview><p class="hub-muted">Предпросмотр</p></div>
      ${errorOutput}<div class="hub-btn-row">${save}${dismiss}</div></form>`);
    const form = el.querySelector("form");
    let previewVersion = 0, previewTimer;
    const payload = () => {
      const draft = readForm(form);
      draft.utc = Boolean(draft.utc);
      draft.title = draft.title.trim() || M.measures[draft.metric]?.title || "Формула";
      const available = optionsFor(draft);
      if (!own(available.chartOptions, draft.chart) || !own(available.groups, draft.group)) throw Error("Выберите совместимые параметры карточки");
      if (!available.chronos) { draft.category = ""; draft.activity = ""; draft.utc = false; }
      if ((draft.chart === "ring" || draft.chart === "rank") && !["category", "activity", "genre"].includes(draft.group)) draft.group = "category";
      if (draft.trend !== "off" && (draft.group !== "day" || !["line", "bars"].includes(draft.chart))) draft.trend = "off";
      if (available.formula) M.parseFormula(draft.formula);
      return draft;
    };
    function configure(metric, from) {
      const available = optionsFor({ metric });
      const preferred = (options, preferred, fallback) => own(options, preferred) ? preferred : fallback;
      form.querySelector("[data-config]").innerHTML =
        select("chart", "График", available.chartOptions, preferred(available.chartOptions, from.chart, "bars")) +
        select("group", "Группировка", available.groups, preferred(available.groups, from.group, "day")) +
        select("op", "Расчёт", available.op, preferred(available.op, from.op, M.measures[metric]?.default || "sum"));
      form.querySelector("[data-formula]").hidden = !available.formula;
      form.querySelector("[data-filters]").hidden = !available.chronos;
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
      if (event.target.name === "metric") configure(event.target.value, { chart: form.elements.chart?.value, group: form.elements.group?.value });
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
          await hub.data.set(key(card), card);
          el.close();
          await refresh();
        } catch (error) { showError(el, error); }
      });
    };
    preview();
  }

  async function reorder(from, to) {
    if (to < 0 || from < 0 || to === from || to >= cards.length) return;
    const next = [...cards];
    next.splice(to, 0, next.splice(from, 1)[0]);
    for (const [order, card] of next.entries()) if (card.order !== order) await hub.data.set(key(card), { ...card, order });
    await refresh();
  }

  async function resizeCard(card, size) {
    if (card && card.size !== size) {
      await hub.data.set(key(card), { ...card, size });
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

  root.addEventListener("click", event => {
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
      panelId = tab.dataset.dashboardPanel;
      try { localStorage.setItem("dashboard-selected", panelId); } catch { /* локальный выбор необязателен */ }
      void refresh(); return;
    }
    const action = trigger?.dataset.dashboardAction;
    const id = trigger?.closest("[data-card]")?.dataset.card, card = cards.find(row => row.id === id);
    if (action === "edit-mode") { editing = !editing; void refresh(); }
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
      const next = { small: "wide", wide: "large", large: "small" };
      void act(() => resizeCard(card, next[card.size] || "small"));
    } else if (card && (action === "card-up" || action === "card-down")) {
      const from = cards.indexOf(card);
      void act(() => reorder(from, from + (action === "card-up" ? -1 : 1)));
    } else if (card && action === "copy-card") void act(async () => {
      if (cards.length >= 30) throw Error("На панели можно сохранить до 30 карточек");
      const copy = { ...card, id: crypto.randomUUID(), order: cards.length };
      await hub.data.set(key(copy), copy); await refresh();
    }); else if (card && action === "delete-card") {
      const el = dialog("Удалить карточку?", `<p>${esc(card.title)}</p><div class="hub-btn-row">${button("confirm", "Удалить")}${dismiss}</div>`);
      el.querySelector('[data-dashboard-action="confirm"]').onclick = () => void act(async () => {
        await hub.data.set(key(card), { v: 1, deleted: true });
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
    el.draggable = false;
    handle.setPointerCapture(event.pointerId);
    const restore = () => { el.draggable = true; };
    handle.addEventListener("lostpointercapture", restore, { once: true });
    handle.addEventListener("pointerup", end => {
      restore();
      const x = end.clientX - start.x, y = end.clientY - start.y;
      if (Math.max(Math.abs(x), Math.abs(y)) < 30) return;
      handle.addEventListener("click", click => { click.stopPropagation(); click.preventDefault(); }, { once: true });
      const size = x < -30 ? "small" : y > 45 ? "large" : y < -45 || x > 30 ? "wide" : card.size;
      void act(() => resizeCard(card, size));
    }, { once: true });
  });
  let dragging = "";
  root.addEventListener("dragstart", event => {
    if (!editing) return;
    dragging = event.target.closest("[data-card]")?.dataset.card || "";
    if (dragging) event.dataTransfer.setData("text/plain", dragging);
  });
  root.addEventListener("dragover", event => { if (dragging && event.target.closest("[data-card]")) event.preventDefault(); });
  root.addEventListener("dragend", () => { dragging = ""; });
  root.addEventListener("drop", event => {
    if (!dragging) return;
    event.preventDefault();
    const from = dragging, to = event.target.closest("[data-card]")?.dataset.card;
    dragging = "";
    void act(() => reorder(cards.findIndex(card => card.id === from), cards.findIndex(card => card.id === to)));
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
  hub.data.watch("activity-categories/", () => invalidate());
  hub.data.watch("assignments/", () => invalidate());
  hub.on("app.visibility", visible => { if (visible && shown) invalidate(true); });
  window.HubDashboard = { show(visible) {
    root.hidden = !visible;
    if (shown !== visible) {
      shown = visible;
      if (shown) void refresh();
    }
  } };
})();
