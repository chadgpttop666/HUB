"use strict";

const H = window.HubUI;
const $ = id => document.getElementById(id);
const esc = value => String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
const lists = {
  backlog: { title: "Бэклог", icon: "list-checks", description: "Задачи, за которые можно взяться в ближайшее время.", empty: "Бэклог пуст" },
  projects: { title: "Проекты", icon: "folder", description: "Дела из нескольких шагов. Запиши результат и первый шаг.", empty: "Пока нет проектов" },
  waiting: { title: "Ожидание", icon: "hourglass", description: "Дела, по которым ждёшь ответа или результата.", empty: "Пока ничего не ждёшь" },
  someday: { title: "Когда-нибудь потом", icon: "archive", description: "То, к чему можно вернуться без срока.", empty: "На потом ничего не отложено" },
  done: { title: "Сделано", icon: "circle-check", description: "Здесь остаются задачи, отмеченные кнопкой «Готово».", empty: "Пока нет завершённых задач" },
  notes: { title: "Заметки", icon: "notebook-pen", description: "Простой список для идей и справочных материалов.", empty: "Пока нет заметок" },
};
const trashList = { title: "Мусор", description: "Здесь можно восстановить записи из списков и Корзины.", empty: "Мусор пуст" };
const sectionIcons = { folder: "Папка", clock: "Часы", leaf: "Лист", lightbulb: "Идея", "book-open": "Книга", tag: "Метка" };
const sectionColors = { neutral: "Обычный", accent: "Янтарный", warning: "Жёлтый", info: "Голубой", danger: "Коралловый" };
const sortOptions = { default: "По умолчанию", recent: "Сначала новые", oldest: "Сначала старые", alphabet: "По алфавиту" };
const records = new Map(), imports = new Map(), checked = new Set();
const prefix = "records/", organizationKey = "organization", preferenceKey = "view-preferences";
const date = new Intl.DateTimeFormat("ru", { dateStyle: "medium", timeStyle: "short" });
const collator = new Intl.Collator("ru", { sensitivity: "base", numeric: true });
const newId = () => crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
const search = $("lists-search"), localSearch = $("local-search"), editor = $("editor"), menu = $("menu");
const form = $("edit-form"), fields = form.elements, sectionForm = $("section-form"), moveForm = $("move-form");
const pageSize = 100;
let selected = "backlog", editing = null, editingSection = null, moving = [], saving = false;
let mobileSections = false, choosing = false, localSearchOpen = false, returnQuery = "", limit = pageSize;
let receivingTrash = 0, trashLoading = false, trashFailed = false, inboxTrash = [], loaded = false, loadFailed = false;
let organization = { sections: [], placements: {} }, preferences = {};
let menuAnchor = null, menuActions = [], confirmation = null, editorSnapshot = "", editorTrigger = null;
let drag = null;

const isTrash = () => selected === "trash";
const supportsSections = list => Object.hasOwn(lists, list) && list !== "done";
const localTime = value => Number.isFinite(Date.parse(value)) ? date.format(new Date(value)) : "";
const errorText = error => error?.message || String(error);
const normalizeSearch = value => String(value ?? "").normalize("NFC").toLocaleLowerCase("ru").replaceAll("ё", "е");
const wordsIn = value => normalizeSearch(value).trim().split(/\s+/).filter(Boolean);
const searchMatches = (text, words) => words.every(word => text.includes(word));
const titleOf = entry => entry.text || entry.attachments?.[0]?.name || "";
const recordCount = n => H.plural(n, ["запись", "записи", "записей"]);
const sectionsFor = list => organization.sections.filter(section => section.list === list);
const findSection = (list, id) => organization.sections.find(section => section.list === list && section.id === id);
const validSection = (list, id) => supportsSections(list) && findSection(list, id) ? id : null;
const sectionName = id => findSection(selected, id)?.name || (id === "all" ? "Все записи" : "Без подраздела");
const selection = () => {
  const id = preferences[selected]?.section;
  if (validSection(selected, id) || (id === "unassigned" && sectionsFor(selected).length)) return id;
  return "all";
};
const mode = () => sectionsFor(selected).length && preferences[selected]?.mode === "overview" ? "overview" : "list";
const before = (a, b) => String(b || "").localeCompare(String(a || ""));
const optionHTML = options => Object.entries(options).map(([id, label]) => `<option value="${id}">${label}</option>`).join("");

$("tabs").innerHTML = Object.entries(lists).map(([id, list]) => `<button class="hub-btn hub-btn--sm" type="button" data-list="${id}" aria-pressed="false"><i data-icon="${list.icon}"></i>${list.title}<span aria-hidden="true"></span></button>`).join("");
fields.list.innerHTML = moveForm.elements.list.innerHTML = optionHTML(Object.fromEntries(Object.entries(lists).map(([id, list]) => [id, list.title])));
sectionForm.elements.icon.innerHTML = optionHTML(sectionIcons);
sectionForm.elements.color.innerHTML = optionHTML(sectionColors);
H.icons(document.body);

function message(id, text = "") {
  const box = $(id);
  box.textContent = text;
  box.hidden = !text;
}

function remember(patch) {
  preferences[selected] = { ...preferences[selected], ...patch };
  localStorage.setItem(preferenceKey, JSON.stringify(preferences));
}

function validRecord(key, entry) {
  return entry && typeof entry.id === "string" && key === prefix + entry.id && Object.hasOwn(lists, entry.list);
}

function sameData(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a).filter(key => a[key] !== undefined);
  return keys.length === Object.keys(b).filter(key => b[key] !== undefined).length &&
    keys.every(key => Object.hasOwn(b, key) && sameData(a[key], b[key]));
}

function readOrganization(value) {
  return {
    sections: Array.isArray(value?.sections) ? value.sections.filter(section =>
      section && typeof section.id === "string" && typeof section.name === "string" && supportsSections(section.list)) : [],
    placements: value?.placements && typeof value.placements === "object" ? value.placements : {},
  };
}

// A move of any number of records uses one write to the app's encrypted store.
// An individual edit can supersede an earlier move by advancing the record's revision.
function currentRecord(entry) {
  const placement = Object.hasOwn(organization.placements, entry.id) && organization.placements[entry.id];
  const current = placement && Object.hasOwn(lists, placement.list) &&
    (placement.recordRevision ?? null) === (entry.placementRevision ?? null)
    ? { ...entry, list: placement.list, sectionId: placement.sectionId, completedAt: placement.completedAt, completedFrom: placement.completedFrom }
    : entry;
  return { ...current, sectionId: validSection(current.list, current.sectionId) };
}

async function saveOrganization(next) {
  await hub.data.set(organizationKey, next);
  organization = next;
  render();
}

function classify(entry, list, sectionId) {
  const next = { ...entry, list, sectionId: validSection(list, sectionId) };
  if (list === "done") {
    next.completedAt = entry.completedAt || new Date().toISOString();
    if (lists[entry.list] && entry.list !== "done") next.completedFrom = { list: entry.list, sectionId: entry.sectionId };
  } else {
    delete next.completedAt;
    delete next.completedFrom;
  }
  return next;
}

async function save(entry, { changed = false } = {}) {
  const next = { ...entry };
  if (changed) {
    if (Object.hasOwn(organization.placements, entry.id)) next.placementRevision = newId();
    delete next.inboxDeliveryId;
  }
  await hub.data.set(prefix + next.id, next);
  records.set(next.id, next);
  render();
  return next;
}

function sectionIcon(section) {
  const icon = Object.hasOwn(sectionIcons, section?.icon) ? section.icon : "folder";
  const color = Object.hasOwn(sectionColors, section?.color) ? section.color : "neutral";
  return `<span class="lists-section-icon" data-color="${color}" aria-hidden="true">${H.icon(icon)}</span>`;
}

function details(entry) {
  const pairs = entry.list === "projects" ? [["Результат", entry.outcome], ["Первый шаг", entry.nextStep]]
    : entry.list === "waiting" ? [["От кого ждём", entry.who]] : [];
  const visible = pairs.filter(([, value]) => value);
  return visible.length ? `<dl class="lists-details">${visible.map(([label, value]) => `<div><dt>${label}</dt><dd>${esc(value)}</dd></div>`).join("")}</dl>` : "";
}

function actionButton(action, label, icon) {
  return `<button class="hub-btn hub-btn--quiet hub-btn--sm hub-btn--icon lists-icon-button" type="button" data-action="${action}" aria-label="${label}" title="${label}">${H.icon(icon)}</button>`;
}

function menuButton(type, label) {
  return `<button class="hub-btn hub-btn--quiet hub-btn--sm hub-btn--icon lists-icon-button" type="button" data-menu="${type}" aria-label="${label}" title="${label}" aria-expanded="false">${H.icon("ellipsis")}</button>`;
}

function recordHTML(entry, searching, fromInbox = false) {
  const active = !isTrash(), files = entry.attachments || [];
  const title = titleOf(entry) || "Запись";
  const section = findSection(entry.list, entry.sectionId);
  const scope = searching && active ? lists[entry.list].title : "";
  const sectionLabel = section && (searching || selection() === "all") ? section.name : "";
  const scopeTag = scope ? `<span class="hub-tag lists-source">${scope}</span>` : "";
  const sectionTag = sectionLabel ? `<span class="hub-tag lists-membership" title="${esc(sectionLabel)}">${sectionIcon(section)}<span>${esc(sectionLabel)}</span></span>` : "";
  const selectable = active && choosing;
  const completion = active && !selectable && !["done", "notes"].includes(entry.list);
  const summary = active ? `<button class="lists-text" type="button" data-action="edit">${esc(title)}</button>` : `<p class="lists-text">${esc(title)}</p>`;
  const actions = active
    ? `${searching ? actionButton("locate", "Открыть в списке", "arrow-right") : ""}${menuButton("record", "Действия записи")}`
    : `<button class="hub-btn hub-btn--quiet hub-btn--sm" type="button" data-action="restore">${H.icon("undo-2")}${fromInbox ? "Вернуть в Корзину" : "Восстановить"}</button>`;
  return `<li class="lists-record" data-id="${esc(entry.id)}"${fromInbox ? ' data-inbox="true"' : ""}${active && !choosing ? ' draggable="true"' : ""}>
    ${selectable ? `<label class="lists-select-record"><input type="checkbox" data-select-record aria-label="Выбрать: ${esc(title)}"${checked.has(entry.id) ? " checked" : ""}></label>` : ""}
    ${completion ? '<button class="lists-complete" type="button" data-action="done" aria-label="Готово" title="Готово"><span></span></button>' : ""}
    <div class="lists-record-main">${summary}${details(entry)}
      ${files.length ? `<ul class="lists-files" aria-label="Вложения">${files.map((file, index) => `<li><button class="hub-btn hub-btn--quiet hub-btn--sm" type="button" data-file="${index}" title="Скачать ${esc(file.name)}">${H.icon("file-text")}${esc(file.name)}</button></li>`).join("")}</ul>` : ""}
    </div>
    ${scopeTag}${sectionTag}<div class="lists-actions">${actions}</div>
  </li>`;
}

function matchesSearch(entry, words, includeSection = false) {
  const values = [titleOf(entry), entry.who, entry.outcome, entry.nextStep, lists[entry.list]?.title,
    includeSection ? findSection(entry.list, entry.sectionId)?.name : "", ...(entry.tags || []), ...(entry.attachments || []).map(file => file.name)];
  return searchMatches(normalizeSearch(values.join(" ")), words);
}

function sorted(rows, sorting) {
  const orderDate = entry => (isTrash() ? entry.trashedAt : entry.list === "done" ? entry.completedAt : entry.created) || entry.created;
  return rows.sort((a, b) => {
    if (sorting === "alphabet") return collator.compare(titleOf(a), titleOf(b));
    if (sorting === "recent") return before(a.created, b.created);
    if (sorting === "oldest") return before(b.created, a.created);
    return before(orderDate(a), orderDate(b));
  });
}

function sectionNav(sections, groups, count, filter, words) {
  function item(id, total, found, section) {
    const name = sectionName(id);
    return `<div class="lists-section-link" data-drop-section="${esc(id)}"${section ? ' draggable="true"' : ""}>
      <button class="lists-section-choice" type="button" data-section="${esc(id)}" aria-pressed="${selection() === id}" title="${esc(name)}">
        ${sectionIcon(section)}<span class="lists-section-name">${esc(name)}</span><span class="lists-section-count">${words.length ? `${found} / ` : ""}${total}</span>
      </button>
      ${section ? menuButton("section", "Действия подраздела") : ""}
    </div>`;
  }
  return item("all", count, filter.length) + [...sections, { id: "unassigned" }].map(section => {
    const items = groups.get(section.id) || [];
    return item(section.id, items.length, words.length ? items.filter(entry => matchesSearch(entry, words)).length : items.length,
      section.id === "unassigned" ? null : section);
  }).join("");
}

function overviewHTML(sections, groups, words) {
  const cards = [...sections, { id: "unassigned" }].map(section => {
    const all = groups.get(section.id) || [];
    const matching = words.length ? all.filter(entry => matchesSearch(entry, words)) : all;
    if (words.length && !matching.length && !searchMatches(normalizeSearch(sectionName(section.id)), words)) return "";
    const preview = [...matching].sort((a, b) => before(a.created, b.created)).slice(0, 3);
    const unassigned = section.id === "unassigned", name = sectionName(section.id);
    const more = matching.length - preview.length;
    return `<article class="lists-overview-card" data-card-section="${esc(section.id)}">
      <button class="lists-card-link" type="button" data-section="${esc(section.id)}" aria-label="Открыть подраздел «${esc(name)}»">
        <span class="lists-card-title">${sectionIcon(section)}<strong>${esc(name)}</strong><span class="lists-section-count">${all.length}</span></span>
        ${words.length ? `<span class="hub-muted lists-count">Найдено ${matching.length} из ${all.length}</span>` : ""}
        <span class="lists-preview">${preview.length ? preview.map(entry => `<span>${esc(titleOf(entry))}</span>`).join("") : (words.length && all.length ? "Нет совпадений" : "Нет записей")}</span>
        <span class="lists-card-footer">${more > 0 ? `Ещё ${recordCount(more)}` : unassigned && all.length && !words.length ? "Разобрать записи" : "Открыть подраздел"}${H.icon("arrow-right")}</span>
      </button>
      ${unassigned ? "" : menuButton("section", "Действия подраздела")}
    </article>`;
  }).join("");
  return `${cards || '<p class="hub-muted">Ничего не найдено</p>'}
    <div class="lists-overview-footer">
      <button class="hub-btn hub-btn--sm" type="button" data-action="new-section">${H.icon("plus")}Создать подраздел</button>
      ${words.length ? '<button class="hub-btn hub-btn--sm hub-btn--quiet" type="button" data-action="clear-query">Сбросить поиск</button>' : ""}
      <button class="hub-btn hub-btn--sm hub-btn--quiet" type="button" data-section="all">Все записи${H.icon("arrow-right")}</button>
    </div>`;
}

function render() {
  const focus = document.activeElement;
  const focusedRow = focus?.closest("[data-id]");
  const focusedSection = focus?.closest("[data-section]")?.dataset.section;
  closeMenu();
  const current = isTrash() ? trashList : lists[selected];
  const words = wordsIn(search.value), searching = words.length > 0;
  const localWords = wordsIn(localSearch.value);
  const sections = sectionsFor(selected), section = selection();
  const overview = !searching && mode() === "overview";
  const listCounts = {}, groups = new Map(), listEntries = [], globalEntries = [], ownTrash = [];

  for (const raw of records.values()) {
    const entry = currentRecord(raw);
    if (entry.trashedAt) { ownTrash.push(entry); continue; }
    listCounts[entry.list] = (listCounts[entry.list] || 0) + 1;
    if (searching && !isTrash()) globalEntries.push(entry);
    if (entry.list !== selected) continue;
    listEntries.push(entry);
    const id = entry.sectionId || "unassigned";
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(entry);
  }

  const localMatches = localWords.length ? listEntries.filter(entry => matchesSearch(entry, localWords)) : listEntries;
  const activeSection = section === "all" ? listEntries : groups.get(section) || [];
  const trashEntries = isTrash() ? ownTrash.concat(inboxTrash) : [];
  const unfiltered = isTrash() ? trashEntries : searching ? globalEntries : activeSection;
  const query = searching ? words : localWords;
  const rows = sorted(query.length ? unfiltered.filter(entry => matchesSearch(entry, query, searching)) : [...unfiltered],
    searching ? "default" : preferences[selected]?.sort);
  const canAdd = loaded && !searching && supportsSections(selected);

  for (const button of $("tabs").querySelectorAll("[data-list]")) {
    button.setAttribute("aria-pressed", String(!searching && button.dataset.list === selected));
    button.querySelector("span").textContent = listCounts[button.dataset.list] || "";
  }
  $("trash").setAttribute("aria-pressed", String(isTrash()));
  search.placeholder = isTrash() ? "Поиск в мусоре" : "Поиск по спискам";
  search.setAttribute("aria-label", search.placeholder);
  $("search-clear").hidden = !search.value;
  $("list-title").textContent = searching ? "Результаты поиска" : current.title;
  $("list-description").textContent = searching ? "" : current.description;
  $("list-count").textContent = !loaded ? "" : searching
    ? `Найдено ${rows.length} из ${unfiltered.length}${isTrash() ? " в мусоре" : " по всем спискам"}`
    : overview && localWords.length ? `Найдено ${localMatches.length} из ${listEntries.length}` : recordCount(isTrash() ? trashEntries.length : listEntries.length);
  $("add").hidden = !canAdd;
  $("first-section").hidden = !canAdd || !!sections.length;
  $("list-menu").hidden = !loaded || searching || isTrash();
  $("modes").hidden = !loaded || searching || !sections.length;
  for (const button of $("modes").children) button.setAttribute("aria-pressed", String(button.dataset.mode === mode()));
  $("local-search-box").hidden = searching || isTrash() || !localSearchOpen;
  $("back-to-search").hidden = !returnQuery || searching || isTrash();
  $("selection").hidden = !choosing || searching || isTrash();
  $("selection-count").textContent = `Выбрано ${checked.size}`;
  $("move-selected").disabled = checked.size === 0;
  $("overview").hidden = !overview;
  $("overview").innerHTML = overview ? overviewHTML(sections, groups, localWords) : "";
  $("layout").hidden = overview;
  $("sidebar").hidden = searching || !sections.length;
  $("layout").classList.toggle("lists-layout--sections", !$("sidebar").hidden);
  $("section-panel").classList.toggle("lists-section-panel--open", mobileSections);
  $("mobile-sections").setAttribute("aria-expanded", String(mobileSections));
  $("mobile-sections").innerHTML = `${esc(sectionName(section))}${H.icon("chevron-down")}`;
  $("section-nav").innerHTML = $("sidebar").hidden ? "" : sectionNav(sections, groups, listEntries.length, localMatches, localWords);

  $("content-header").hidden = !loaded || searching;
  $("content-title").textContent = sections.length ? `${sectionName(section)} · ${localWords.length ? `найдено ${rows.length} из ${unfiltered.length}` : unfiltered.length}`
    : localWords.length ? `Найдено ${rows.length} из ${unfiltered.length}` : "";
  $("content-title").hidden = !$("content-title").textContent;
  $("distribute").hidden = !sections.length || section !== "unassigned" || !rows.length || choosing;
  $("content-menu").hidden = !validSection(selected, section);
  $("loading").hidden = loadFailed || (loaded && !trashLoading);
  $("retry").hidden = !loadFailed && !(isTrash() && trashFailed);
  $("empty").hidden = !loaded || !!rows.length || (isTrash() && (trashLoading || trashFailed));
  $("empty-title").textContent = query.length ? "Ничего не найдено" : validSection(selected, section) ? "Подраздел пуст" : current.empty;
  $("empty-action").textContent = query.length ? "Сбросить поиск" : "Добавить запись";
  $("empty-action").dataset.action = query.length ? "clear-query" : "add";
  $("empty-action").hidden = !query.length && !canAdd;
  $("records").innerHTML = overview ? "" : rows.slice(0, limit).map(entry => recordHTML(entry, searching, isTrash() && inboxTrash.includes(entry))).join("");
  $("more").hidden = rows.length <= limit;
  $("more").textContent = `Показать ещё ${Math.min(pageSize, Math.max(0, rows.length - limit))}`;
  $("add-row").hidden = !canAdd || !rows.length || overview || choosing;

  if (focus?.isConnected) return;
  if (focusedRow) focusRecord(focusedRow.dataset.id, focus.dataset.action || "edit");
  else if (focusedSection) visibleSectionButton(focusedSection)?.focus({ preventScroll: true });
}

function visibleSectionButton(id) {
  return [...document.querySelectorAll("[data-section]")].find(button => button.dataset.section === id && button.getClientRects().length);
}

function focusRecord(id, action = "edit") {
  const row = [...$("records").children].find(item => item.dataset.id === id);
  const target = row?.querySelector(`[data-action="${action}"]`) || row?.querySelector("button");
  (target || $("content-title").getClientRects().length && $("content-title") || $("list-title")).focus({ preventScroll: true });
}

function resetRows() {
  limit = pageSize;
  mobileSections = false;
}

function stopChoosing() {
  choosing = false;
  checked.clear();
}

function select(id, options = {}) {
  if (id !== "trash" && !Object.hasOwn(lists, id)) return;
  if (isTrash() && id !== "trash") {
    inboxTrash = [];
    receivingTrash++;
    trashLoading = false;
    trashFailed = false;
  }
  if (id !== selected) {
    localSearch.value = "";
    localSearchOpen = false;
  }
  stopChoosing();
  selected = id;
  search.value = "";
  returnQuery = options.returnQuery || "";
  if (options.section) remember({ mode: "list", section: options.section });
  resetRows();
  if (loaded) message("status");
  if (isTrash()) void refreshTrash();
  render();
}

function openSection(id, { fromOverview = false, focus = true } = {}) {
  if (id !== "all" && id !== "unassigned" && !validSection(selected, id)) return;
  remember({ mode: "list", section: id });
  resetRows();
  render();
  if ($("layout").getBoundingClientRect().top < 0) $("layout").scrollIntoView({ block: "start" });
  if (!focus) return;
  const target = fromOverview ? $("content-title") : visibleSectionButton(id) || $("mobile-sections");
  target.focus({ preventScroll: !fromOverview });
}

async function refreshTrash() {
  if (!isTrash() || !hub.visible) return;
  const request = ++receivingTrash;
  trashLoading = true;
  trashFailed = false;
  message("status");
  render();
  try {
    const next = await hub.inbox.trash.list();
    if (request === receivingTrash && isTrash()) inboxTrash = next;
  } catch (error) {
    if (request === receivingTrash && isTrash() && hub.visible) {
      trashFailed = true;
      message("status", errorText(error));
    }
  } finally {
    if (request === receivingTrash && isTrash()) { trashLoading = false; render(); }
  }
}

function updateSectionPicker(selectElement, fieldId, list, selectedSection) {
  const available = sectionsFor(list);
  selectElement.innerHTML = '<option value="">Без подраздела</option>' +
    available.map(section => `<option value="${esc(section.id)}">${esc(section.name)}</option>`).join("");
  selectElement.value = validSection(list, selectedSection) || "";
  $(fieldId).hidden = available.length === 0;
}

function updateEditor(sectionId = "") {
  $("who-field").hidden = fields.list.value !== "waiting";
  $("project-fields").hidden = fields.list.value !== "projects";
  updateSectionPicker(fields.section, "entry-section-field", fields.list.value, sectionId);
}

function snapshotEditor() {
  return JSON.stringify([...new FormData(form)]);
}

function edit(entry, trigger) {
  if (editor.open) return;
  editing = entry ? capture(entry.id) : null;
  editorTrigger = trigger;
  fields.list.value = entry?.list || selected;
  for (const field of ["text", "who", "outcome", "nextStep"]) fields[field].value = entry?.[field] || "";
  updateEditor(entry ? entry.sectionId : selection());
  $("editor-title").textContent = entry ? "Изменить запись" : "Новая запись";
  const created = localTime(entry?.created), completed = localTime(entry?.completedAt);
  message("entry-date", [created && `Создано ${created}`, completed && `Завершено ${completed}`].filter(Boolean).join(" · "));
  message("entry-tags", entry?.tags?.map(tag => `#${tag}`).join(" ") || "");
  message("edit-error");
  editorSnapshot = snapshotEditor();
  editor.showModal();
  fields.text.focus();
}

function cancelEdit() {
  if (saving) return;
  if (snapshotEditor() === editorSnapshot) { editor.close(); return; }
  confirmAction("Закрыть без сохранения?", "Изменения записи будут потеряны.", "Закрыть", () => editor.close());
}

editor.addEventListener("close", () => {
  if (editing) focusRecord(editing.raw.id);
  else if (editorTrigger?.getClientRects().length) editorTrigger.focus();
  else $("list-title").focus();
});
editor.addEventListener("cancel", event => { event.preventDefault(); cancelEdit(); });
fields.list.onchange = () => updateEditor(editing?.entry.list === fields.list.value ? editing.entry.sectionId : "");

function capture(id) {
  const raw = records.get(id);
  return { raw, entry: currentRecord(raw), placement: organization.placements[id] };
}

function requireCurrent(snapshot) {
  if (!sameData(records.get(snapshot.raw.id), snapshot.raw) || !sameData(organization.placements[snapshot.raw.id], snapshot.placement)) {
    throw new Error("Запись изменилась. Открой её снова.");
  }
}

function checkDestination(list, sectionId) {
  if (!Object.hasOwn(lists, list) || (sectionId && !validSection(list, sectionId))) {
    throw new Error("Подраздел больше недоступен. Выбери другое место.");
  }
}

async function submit(targetForm, errorId, operation) {
  if (saving) return;
  const button = targetForm.querySelector('[type="submit"]');
  saving = button.disabled = true;
  message(errorId);
  try { await operation(); }
  catch (error) { message(errorId, errorText(error)); }
  finally { saving = button.disabled = false; }
}

form.onsubmit = event => {
  event.preventDefault();
  void submit(form, "edit-error", async () => {
    const text = fields.text.value.trim();
    if (!text && !editing?.entry.attachments?.length) throw new Error("Введи текст записи");
    if (editing) requireCurrent(editing);
    checkDestination(fields.list.value, fields.section.value);
    const entry = editing?.entry || { id: newId(), created: new Date().toISOString(), tags: [] };
    const next = classify({ ...entry, text }, fields.list.value, fields.section.value);
    for (const field of ["who", "outcome", "nextStep"]) {
      if (field === "who" ? next.list === "waiting" : next.list === "projects") next[field] = fields[field].value.trim();
    }
    await save(next, { changed: !!editing });
    if (!search.value.trim() && next.list !== selected) select(next.list, { section: next.sectionId || "all", returnQuery });
    editor.close();
  });
};

function editSection(id) {
  const section = findSection(selected, id);
  editingSection = section ? { ...section } : null;
  $("section-editor-title").textContent = section ? "Изменить подраздел" : "Новый подраздел";
  sectionForm.elements.name.value = section?.name || "";
  sectionForm.elements.icon.value = Object.hasOwn(sectionIcons, section?.icon) ? section.icon : "folder";
  sectionForm.elements.color.value = Object.hasOwn(sectionColors, section?.color) ? section.color : "neutral";
  message("section-error");
  $("section-editor").showModal();
  sectionForm.elements.name.focus();
}

sectionForm.onsubmit = event => {
  event.preventDefault();
  void submit(sectionForm, "section-error", async () => {
    const name = sectionForm.elements.name.value.trim().normalize("NFC");
    if (!name) throw new Error("Введи название подраздела");
    if (["все записи", "без подраздела"].includes(name.toLocaleLowerCase("ru")) ||
      sectionsFor(selected).some(section => section.id !== editingSection?.id && section.name.toLocaleLowerCase("ru") === name.toLocaleLowerCase("ru"))) {
      throw new Error("Подраздел с таким названием уже есть");
    }
    const current = editingSection && findSection(selected, editingSection.id);
    if (!supportsSections(selected) || (editingSection && !sameData(current, editingSection))) {
      throw new Error("Подраздел изменился. Открой его снова.");
    }
    const now = new Date().toISOString();
    const next = { id: current?.id || newId(), list: selected, name, icon: sectionForm.elements.icon.value,
      color: sectionForm.elements.color.value, createdAt: current?.createdAt || now, updatedAt: now };
    const sections = current ? organization.sections.map(section => section.id === current.id ? next : section)
      : [...organization.sections, next];
    await saveOrganization({ ...organization, sections });
    $("section-editor").close();
    if (!current) openSection(next.id);
    else (visibleSectionButton(next.id) || $("list-menu")).focus();
  });
};

function confirmAction(title, detail, label, action) {
  $("confirm-title").textContent = title;
  $("confirm-detail").textContent = detail;
  $("confirm-action").textContent = label;
  message("confirm-error");
  confirmation = action;
  $("confirmation").showModal();
  $("confirmation").querySelector('[data-close="confirmation"]').focus();
}

$("confirm-form").onsubmit = event => {
  event.preventDefault();
  void submit(event.currentTarget, "confirm-error", async () => {
    await confirmation();
    $("confirmation").close();
  });
};

function deleteSection(section) {
  const count = [...records.values()].map(currentRecord).filter(entry => !entry.trashedAt && entry.list === section.list && entry.sectionId === section.id).length;
  confirmAction(`Удалить подраздел «${section.name}»?`, count
    ? `${recordCount(count)} останется в списке. Подраздел у этих записей будет сброшен.` : "Подраздел пуст.", "Удалить", async () => {
    if (!sameData(findSection(selected, section.id), section)) throw new Error("Подраздел изменился. Открой его снова.");
    // Section IDs never get reused. Removing the section detaches all references in the same write.
    await saveOrganization({ ...organization, sections: organization.sections.filter(item => item.id !== section.id) });
    openSection("all", { focus: false });
    $("list-title").focus();
  });
}

async function reorderSection(section, targetId) {
  if (!section || !targetId || section.id === targetId) return;
  const sections = [...organization.sections];
  const from = sections.findIndex(item => sameData(item, section));
  const to = sections.indexOf(findSection(section.list, targetId));
  if (from < 0 || to < 0) throw new Error("Подраздел изменился. Открой его снова.");
  sections.splice(from, 1);
  sections.splice(to, 0, { ...section, updatedAt: new Date().toISOString() });
  await saveOrganization({ ...organization, sections });
  (visibleSectionButton(section.id) || $("list-menu")).focus();
}

function openMove(ids) {
  moving = ids.filter(id => records.has(id)).map(capture);
  if (!moving.length) return;
  const origin = moving[0].entry;
  const sameList = moving.every(item => item.entry.list === origin.list);
  moveForm.elements.list.value = sameList ? origin.list : selected;
  const sameSection = sameList && moving.every(item => item.entry.sectionId === origin.sectionId);
  updateSectionPicker(moveForm.elements.section, "move-section-field", moveForm.elements.list.value, sameSection ? origin.sectionId : null);
  $("move-title").textContent = moving.length === 1 ? "Переместить запись" : `Переместить записи · ${moving.length}`;
  message("move-error");
  $("move-dialog").showModal();
}

function updateMovePicker() {
  updateSectionPicker(moveForm.elements.section, "move-section-field", moveForm.elements.list.value);
}

moveForm.elements.list.onchange = updateMovePicker;
moveForm.onsubmit = event => {
  event.preventDefault();
  void submit(moveForm, "move-error", async () => {
    const list = moveForm.elements.list.value;
    const section = moveForm.elements.section.value;
    try { await moveRecords(moving, list, section); }
    catch (error) {
      if (section && !validSection(list, section)) updateMovePicker();
      throw error;
    }
    $("move-dialog").close();
    ($("content-title").getClientRects().length ? $("content-title") : $("list-title")).focus();
  });
};

async function moveRecords(entries, list, sectionId) {
  checkDestination(list, sectionId);
  const placements = new Map(Object.entries(organization.placements));
  for (const entry of entries) {
    requireCurrent(entry);
    if (entry.entry.trashedAt) throw new Error("Запись перенесена в мусор");
    const next = classify(entry.entry, list, sectionId);
    if (next.list === entry.entry.list && next.sectionId === entry.entry.sectionId) continue;
    placements.set(next.id, { list, sectionId: next.sectionId, completedAt: next.completedAt, completedFrom: next.completedFrom,
      recordRevision: entry.raw.placementRevision });
  }
  if (!entries.some(entry => placements.get(entry.raw.id) !== organization.placements[entry.raw.id])) return;
  // Drop superseded moves while retaining tombstoned placements for records still in the trash.
  for (const [id, placement] of placements) {
    if (records.has(id) && (placement.recordRevision ?? null) !== (records.get(id).placementRevision ?? null)) placements.delete(id);
  }
  await saveOrganization({ ...organization, placements: Object.fromEntries(placements) });
  stopChoosing();
  render();
  H.toast(entries.length === 1 ? "Запись перемещена" : "Записи перемещены", { icon: "check" });
}

async function run(operation, button) {
  if (saving) return;
  saving = true;
  if (button) button.disabled = true;
  message("status");
  try { await operation(); }
  catch (error) { message("status", errorText(error)); }
  finally {
    saving = false;
    if (button) button.disabled = false;
  }
}

async function download(entry, index, fromInbox) {
  const meta = entry.attachments[index];
  const blob = fromInbox ? await hub.inbox.trash.file(entry.id, index) : await hub.data.get(meta.key);
  if (!(blob instanceof Blob) || blob.size !== meta.size) throw new Error("Вложение ещё не получено");
  const url = URL.createObjectURL(blob), link = document.createElement("a");
  link.href = url;
  link.download = meta.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function complete(id, button) {
  void run(async () => {
    const entry = capture(id).entry;
    const saved = await save(classify(entry, "done", null), { changed: true });
    H.toast("Перенесено в «Сделано»", { icon: "check", action: "Отменить", timeout: 6000, onAction: () => void run(async () => {
      if (!sameData(records.get(id), saved) || currentRecord(saved).list !== "done" || currentRecord(saved).trashedAt) {
        throw new Error("Запись уже изменилась");
      }
      await save(classify(entry, entry.list, entry.sectionId), { changed: true });
      focusRecord(id);
    }) });
  }, button);
}

function trashRecord(id) {
  void run(async () => {
    const entry = capture(id).entry;
    await save({ ...entry, trashedAt: new Date().toISOString() }, { changed: true });
    H.toast("Перемещено в мусор", { icon: "trash-2" });
    focusRecord(id);
  });
}

function restore(entry, fromInbox, button) {
  void run(async () => {
    if (fromInbox) {
      if (!await hub.inbox.trash.restore(entry.id)) throw new Error("Запись уже перемещена");
      inboxTrash = inboxTrash.filter(item => item.id !== entry.id);
      render();
    } else {
      const next = currentRecord(records.get(entry.id));
      delete next.trashedAt;
      await save(next, { changed: true });
    }
    H.toast(fromInbox ? "Возвращено в Корзину" : "Запись восстановлена", { icon: "undo-2" });
  }, button);
}

function locate(entry) {
  select(entry.list, { section: entry.sectionId || (sectionsFor(entry.list).length ? "unassigned" : "all"), returnQuery: search.value });
  const position = [...records.values()].map(currentRecord).filter(item => item.list === entry.list &&
    !item.trashedAt && (selection() === "all" || (item.sectionId || "unassigned") === selection()));
  const index = sorted(position, preferences[selected]?.sort).findIndex(item => item.id === entry.id);
  if (index >= limit) {
    limit = Math.ceil((index + 1) / pageSize) * pageSize;
    render();
  }
  focusRecord(entry.id);
  [...$("records").children].find(row => row.dataset.id === entry.id)?.scrollIntoView({ block: "nearest" });
}

function closeMenu(restoreFocus = false) {
  if (menu.hidden) return;
  menu.hidden = true;
  menuAnchor?.setAttribute("aria-expanded", "false");
  if (restoreFocus) menuAnchor?.focus({ preventScroll: true });
  menuAnchor = null;
  menuActions = [];
}

function showMenu(button, actions) {
  if (!actions.length) return;
  menuAnchor = button;
  menuActions = actions;
  button.setAttribute("aria-expanded", "true");
  menu.innerHTML = actions.map(([label, , icon, state], index) => `<button class="hub-menu__item" type="button" data-choice="${index}"${state === undefined ? "" : ` aria-pressed="${state}"`}>
    ${H.icon(icon)}${esc(label)}
  </button>`).join("");
  menu.hidden = false;
  const anchor = button.getBoundingClientRect();
  const bounds = menu.getBoundingClientRect();
  const margin = 8;
  menu.style.left = `${Math.max(margin, Math.min(innerWidth - bounds.width - margin, anchor.right - bounds.width))}px`;
  menu.style.top = `${Math.max(margin, anchor.bottom + bounds.height + margin < innerHeight ? anchor.bottom : anchor.top - bounds.height)}px`;
  menu.querySelector("button").focus({ preventScroll: true });
}

function openMenu(button) {
  if (button === menuAnchor) { closeMenu(true); return; }
  closeMenu();
  const type = button.dataset.menu;
  const actions = [];
  if (type === "list") {
    if (supportsSections(selected)) actions.push(["Создать подраздел", () => editSection(), "folder-plus"]);
    actions.push(["Поиск в текущем списке", () => {
      localSearchOpen = true;
      render();
      localSearch.focus();
    }, "search"]);
    if ([...records.values()].some(entry => !entry.trashedAt && currentRecord(entry).list === selected)) {
      actions.push(["Выбрать записи", startChoosing, "list-checks"]);
    }
  }
  if (type === "sort") {
    for (const [id, label] of Object.entries(sortOptions)) actions.push([label, () => {
      remember({ sort: id });
      limit = pageSize;
      render();
    }, id === (preferences[selected]?.sort || "default") ? "check" : "", id === (preferences[selected]?.sort || "default")]);
  }
  if (type === "section") {
    const section = findSection(selected, button.closest("[data-drop-section]")?.dataset.dropSection ||
      button.closest("[data-card-section]")?.dataset.cardSection || selection());
    if (!section) return;
    const sections = sectionsFor(selected), index = sections.indexOf(section);
    actions.push(["Изменить подраздел", () => editSection(section.id), "pencil"]);
    if (index > 0) actions.push(["Выше", () => void run(() => reorderSection(section, sections[index - 1].id)), "arrow-up"]);
    if (index < sections.length - 1) actions.push(["Ниже", () => void run(() => reorderSection(section, sections[index + 1].id)), "arrow-down"]);
    actions.push(["Удалить подраздел", () => deleteSection(section), "trash-2"]);
  }
  if (type === "record") {
    const id = button.closest("[data-id]").dataset.id;
    const entry = currentRecord(records.get(id));
    actions.push(["Изменить", () => edit(entry, button), "pencil"], ["Переместить", () => openMove([id]), "arrow-right"]);
    if (wordsIn(search.value).length) actions.push(["Открыть в списке", () => locate(entry), "folder"]);
    actions.push(["В мусор", () => trashRecord(id), "trash-2"]);
  }
  showMenu(button, actions);
}

menu.addEventListener("click", event => {
  const choice = event.target.closest("[data-choice]");
  if (!choice) return;
  const action = menuActions[Number(choice.dataset.choice)]?.[1];
  closeMenu(true);
  action?.();
});
menu.addEventListener("keydown", event => {
  if (event.key === "Escape") { event.preventDefault(); closeMenu(true); return; }
  if (event.key === "Tab") { closeMenu(true); return; }
  const buttons = [...menu.querySelectorAll("button")], index = buttons.indexOf(document.activeElement);
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  event.preventDefault();
  buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
});
document.addEventListener("pointerdown", event => {
  if (!menu.contains(event.target) && !menuAnchor?.contains(event.target)) closeMenu();
});
document.addEventListener("scroll", event => { if (!menu.contains(event.target)) closeMenu(); }, true);
window.addEventListener("resize", () => closeMenu());

function startChoosing() {
  if (mode() === "overview") remember({ mode: "list" });
  choosing = true;
  render();
  $("records").querySelector("input")?.focus({ preventScroll: true });
}

function clearQuery() {
  const input = wordsIn(search.value).length ? search : localSearch;
  input.value = "";
  resetRows();
  render();
  input.focus();
}

const actions = {
  add: button => edit(null, button),
  "new-section": () => editSection(),
  "toggle-sections": () => { mobileSections = !mobileSections; render(); },
  "clear-query": clearQuery,
  "back-to-search": () => { search.value = returnQuery; resetRows(); render(); search.focus(); },
  "close-local-search": () => { localSearch.value = ""; localSearchOpen = false; render(); $("list-menu").focus(); },
  "select-records": startChoosing,
  "cancel-selection": () => { stopChoosing(); render(); $("list-menu").focus(); },
  "move-selected": () => openMove([...checked]),
  retry: () => { if (isTrash()) void refreshTrash(); else void load(); },
  more: () => {
    const previousLimit = limit;
    limit += pageSize;
    render();
    $("records").children[previousLimit]?.querySelector("[data-action='edit'], button")?.focus();
  },
};

document.addEventListener("click", event => {
  const button = event.target.closest("button");
  if (!button || saving) return;
  if (button.dataset.close) {
    if (button.dataset.close === "editor") cancelEdit();
    else $(button.dataset.close).close();
    return;
  }
  if (button.dataset.menu) { openMenu(button); return; }
  if (button.dataset.list) { select(button.dataset.list); return; }
  if (button.dataset.mode) {
    stopChoosing();
    remember({ mode: button.dataset.mode });
    resetRows();
    render();
    return;
  }
  if (button.dataset.section) {
    openSection(button.dataset.section, { fromOverview: mode() === "overview" });
    return;
  }
  if (Object.hasOwn(actions, button.dataset.action)) { actions[button.dataset.action](button); return; }
  const row = button.closest("[data-id]");
  if (!row) return;
  const { id, inbox } = row.dataset;
  const entry = inbox ? inboxTrash.find(item => item.id === id) : records.has(id) && currentRecord(records.get(id));
  if (!entry) return;
  if (button.dataset.file != null) void run(() => download(entry, Number(button.dataset.file), !!inbox), button);
  if (button.dataset.action === "edit") edit(entry, button);
  if (button.dataset.action === "done") complete(id, button);
  if (button.dataset.action === "locate") locate(entry);
  if (button.dataset.action === "restore") restore(entry, !!inbox, button);
});

for (const dialog of [$("move-dialog"), $("section-editor"), $("confirmation")]) {
  dialog.addEventListener("cancel", event => { if (saving) event.preventDefault(); });
}
$("trash").onclick = () => select("trash");
$("search-clear").onclick = () => { search.value = ""; resetRows(); render(); search.focus(); };
search.addEventListener("input", () => { stopChoosing(); resetRows(); render(); });
localSearch.addEventListener("input", () => { resetRows(); render(); });
$("records").addEventListener("change", event => {
  if (!event.target.hasAttribute("data-select-record")) return;
  const { id } = event.target.closest("[data-id]").dataset;
  if (event.target.checked) checked.add(id); else checked.delete(id);
  $("selection-count").textContent = `Выбрано ${checked.size}`;
  $("move-selected").disabled = checked.size === 0;
});

document.addEventListener("dragstart", event => {
  const element = event.target.closest('[draggable="true"]');
  if (!element || saving) return;
  const id = element.dataset.id;
  drag = id ? { record: capture(id) } : { section: findSection(selected, element.dataset.dropSection) };
  event.dataTransfer.setData("text/plain", id || drag.section.id);
  event.dataTransfer.effectAllowed = "move";
});
function dropTarget(event) {
  const target = event.target.closest("[data-drop-section]");
  const id = target?.dataset.dropSection;
  if (saving || !drag || !id || id === "all" || (drag.section && (id === "unassigned" || id === drag.section.id))) return null;
  return target;
}
document.addEventListener("dragover", event => {
  const target = dropTarget(event);
  document.querySelector(".lists-drop-target")?.classList.remove("lists-drop-target");
  if (!target) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "move";
  target.classList.add("lists-drop-target");
});
function clearDrag() {
  document.querySelector(".lists-drop-target")?.classList.remove("lists-drop-target");
  drag = null;
}
document.addEventListener("dragend", clearDrag);
document.addEventListener("drop", event => {
  const target = dropTarget(event), data = drag;
  clearDrag();
  if (!target) return;
  event.preventDefault();
  const id = target.dataset.dropSection;
  if (data.section) void run(() => reorderSection(data.section, id));
  else void run(() => moveRecords([data.record], selected, id === "unassigned" ? null : id));
});

async function load() {
  loadFailed = false;
  message("status");
  render();
  try {
    preferences = JSON.parse(localStorage.getItem(preferenceKey) || "{}") || {};
  } catch { preferences = {}; }
  try {
    for (const key of await hub.data.keys(prefix)) {
      const entry = hub.data.peek(key);
      if (validRecord(key, entry)) records.set(entry.id, entry);
    }
    organization = readOrganization(hub.data.peek(organizationKey));
    loaded = true;
  } catch (error) {
    loadFailed = true;
    message("status", errorText(error));
  }
  render();
}

const ready = load();
hub.data.watch("", async (changes, { source }) => {
  if (source !== "external") return;
  await ready;
  let changed = false;
  for (const change of changes) {
    if (change.key === organizationKey) {
      organization = readOrganization(change.value);
    } else if (change.key.startsWith(prefix)) {
      const id = change.key.slice(prefix.length);
      if (validRecord(change.key, change.value)) records.set(id, change.value);
      else records.delete(id);
      if (!records.has(id) || records.get(id).trashedAt) checked.delete(id);
    } else continue;
    changed = true;
  }
  if (changed) render();
});
hub.inbox.onItem(async (item, { id: deliveryId, type }) => {
  await ready;
  if (!Object.hasOwn(lists, type)) return false;
  if (records.has(item.id)) return;
  if (imports.has(item.id)) return imports.get(item.id);
  const receive = (async () => {
    const attachments = [];
    for (const [index, file] of (item.files || []).entries()) {
      const key = `attachments/${item.id}/${index}`;
      await hub.data.set(key, file);
      attachments.push({ key, name: file.name, size: file.size });
    }
    const { id, text, created, device, tags, source } = item;
    await save(classify({ id, text, created, device, tags, source, attachments, inboxDeliveryId: deliveryId }, type, null));
  })();
  imports.set(item.id, receive);
  try { await receive; } finally { imports.delete(item.id); }
});
hub.inbox.trash.watch(() => void refreshTrash());
hub.apps.onOpen(action => { if (action.open === "trash") select("trash"); });
hub.on("app.visibility", visible => {
  if (visible && isTrash()) void refreshTrash();
  if (!visible && isTrash()) { inboxTrash = []; receivingTrash++; trashLoading = false; render(); }
});
