"use strict";

(() => {
  const { hub, HubUI: H, HubStatisticsModel: M } = window;
  if (!M) return;
  const $ = id => document.getElementById(id);
  const esc = value => String(value).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const dialog = $("categories-dialog"), form = $("category-form"), filter = $("category-filter");
  const plainDate = new Intl.DateTimeFormat("ru", { day: "numeric", month: "short" });
  const palette = [
    ["Мёд","#dfa85b"], ["Персик","#ed9676"], ["Роза","#dc7897"], ["Сирень","#b495e4"],
    ["Барвинок","#8a9ee3"], ["Небо","#70b6df"], ["Бирюза","#53bdb3"], ["Шалфей","#91bc86"],
    ["Олива","#b7be72"], ["Песок","#cfb593"], ["Вереск","#ac87ab"], ["Сланец","#879eb2"]
  ];
  function swatches(id, name, current) {
    return `<details class="category-palette"><summary aria-label="Палитра для «${esc(name)}»">Палитра</summary><div>${
      palette.map(([label,color])=>`<button type="button" data-palette="${esc(id)}" value="${color}" style="--chip:${color}" title="${label}" aria-label="${label}" aria-pressed="${current===color}"></button>`).join("")
    }</div></details>`;
  }
  const primary = "#d8aa6a";
  const validColor = value => /^#[0-9a-f]{6}$/i.test(value || "");
  let request = 0, start, after, take = 30, source, categories = new Map(), activities = [];
  const ymd = date => [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");

  function message(value) {
    const node = $("category-message");
    node.textContent = value;
    node.hidden = !value;
  }
  function options(all = false) {
    return (all ? '<option value="all">Все категории</option>' : "") + [...categories].map(([id, name]) =>
      '<option value="' + esc(id) + '">' + esc(name) + '</option>').join("");
  }
  function renderRecords() {
    const rows = activities.filter(row => filter.value === "all" || row.category === filter.value);
    $("category-records").innerHTML = rows.slice(0, take).map(({ name, category, ms, sessions }) =>
      '<li><div><strong>' + esc(name) + '</strong><small class="hub-muted">' + M.duration(ms) + ' · ' +
      H.plural(sessions, ["запись", "записи", "записей"]) + '</small></div>' +
      '<select class="hub-input" aria-label="Категория: ' + esc(name) + '" data-activity="' + esc(name) + '">' +
      options().replace('value="' + esc(category) + '"', 'selected value="' + esc(category) + '"') + '</select></li>').join("") ||
      '<li class="hub-muted">За эти 7 дней подходящих занятий нет.</li>';
    $("category-more").hidden = rows.length <= take;
  }

  function render() {
    const { blocks, records, settings, manual } = source;
    categories = new Map([[M.unassigned, "Без категории"], ["blocks", "Учебные блоки"], ...blocks.map(item => [item.id, item.name])]);
    for (const [key, name] of Object.entries(settings)) {
      if (key.startsWith("categories/") && typeof name === "string" && name.trim()) categories.set(key.slice(11), name);
    }
    const categoryFor = M.activityCategories(records, categories, key => settings[key]);
    const totals = new Map(Object.entries(source.grouped?.totals || {})), byName = new Map(), now = Date.now();
    for (const row of records) {
      const ms = Math.min(row.endedAt ?? now, now, Number(after)) - Math.max(row.startedAt, Number(start));
      if (ms <= 0) continue;
      const name = M.activityName(row.name), category = categoryFor(name);
      const entry = byName.get(name) || { name, category, ms: 0, sessions: 0, latest: 0 };
      entry.ms += ms; entry.sessions++; entry.latest = Math.max(entry.latest, row.startedAt);
      byName.set(name, entry);
      totals.set(category, (totals.get(category) || 0) + ms);
    }
    activities = (source.grouped?.activities || [...byName.values()]).sort((a, b) => b.latest - a.latest || a.name.localeCompare(b.name, "ru"));
    $("category-totals").innerHTML = '<table><caption>' + plainDate.format(start) + ' — ' + plainDate.format(new Date(+after - 1)) +
      '</caption><thead><tr><th>Категория</th><th>Цвет</th><th>Приоритет</th><th>Хронос</th><th>Дневник</th></tr></thead><tbody>' +
      [...categories].map(([id, name]) => {
        const pref = settings["category-display/" + id] || {};
        return '<tr><th scope="row">' + esc(name) + '</th><td><input type="color" data-color="' + esc(id) +
          '" aria-label="Цвет категории «' + esc(name) + '»" value="' + (validColor(pref.color) ? pref.color : primary) + '">' + swatches(id, name, pref.color) + '</td><td>' +
          (id === M.unassigned ? "—" : '<input type="checkbox" data-priority="' + esc(id) +
            '" aria-label="Приоритет категории «' + esc(name) + '»"' + (pref.priority ? ' checked' : '') + '>') +
          '</td><td>' + M.duration(totals.get(id) || 0) + '</td><td>' + (Object.hasOwn(manual, id) ? M.duration(manual[id]) : '—') + '</td></tr>';
      }).join("") + '</tbody></table>';
    const selected = filter.value;
    filter.innerHTML = options(true);
    filter.value = categories.has(selected) ? selected : "all";
    renderRecords();
  }

  async function load() {
    const run = ++request;
    try {
      const reloaded = await hub.chronos.categories(ymd(start), ymd(after));
      if (run !== request || !dialog.open) return;
      source = reloaded;
      render();
    } catch (error) { if (run === request && dialog.open) message(error.message); }
  }
  function open(selected) {
    const date = /^\d{4}-\d\d-\d\d$/.test(selected || "") ? selected : $("journal-date").value;
    if (!date) return;
    start = new Date(date + "T00:00");
    start.setDate(start.getDate() - 6);
    after = new Date(start); after.setDate(start.getDate() + 7);
    if (!dialog.open) dialog.showModal();
    message("");
    void load();
  }
  async function save(change, node, notice) {
    if (node.disabled) return;
    node.disabled = true;
    try { await hub.chronos.setCategory(change); message(notice); await load(); }
    catch (error) { message(error.message); }
    finally { node.disabled = false; }
  }

  $("manage-categories").onclick = () => open();
  filter.onchange = () => { take = 30; renderRecords(); };
  $("category-more").onclick = () => { take += 30; renderRecords(); };
  form.onsubmit = async event => {
    event.preventDefault();
    const input = $("category-name"), name = input.value.trim();
    if (!name) return;
    await save({ kind: "add", name }, event.submitter || form.querySelector("button"), "Категория «" + name + "» добавлена.");
    if (categories.size && [...categories.values()].includes(name)) input.value = "";
  };
  $("category-records").onchange = event => {
    const select = event.target.closest("[data-activity]");
    if (select) void save({ kind: "assign", name: select.dataset.activity, category: select.value }, select, "Категория занятия сохранена.");
  };
  $("category-totals").onclick = event => {
    const button = event.target.closest("[data-palette]");
    if (button) void save({kind:"color", category:button.dataset.palette, value:button.value}, button, "Цвет сохранён.");
  };
  $("category-totals").onchange = event => {
    const input = event.target;
    if (input.dataset.color) void save({ kind: "color", category: input.dataset.color, value: input.value }, input, "Цвет сохранён.");
    if (input.dataset.priority) void save({ kind: "priority", category: input.dataset.priority, value: input.checked }, input, "Приоритет сохранён.");
  };
  hub.on("chronos.categories-changed", () => { if (dialog.open) void load(); });
  hub.data.watch("records/", () => { if (dialog.open) void load(); });
  window.HubChronosCategories = { open };
})();
