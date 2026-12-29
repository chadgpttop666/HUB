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
};
const trashList = { title: "Мусор", description: "Здесь можно восстановить или удалить навсегда записи из списков, Корзины и «Заметок».", empty: "Мусор пуст" };
const sectionIcons = { folder: "Папка", clock: "Часы", leaf: "Лист", lightbulb: "Идея", "book-open": "Книга", tag: "Метка" };
const sectionColors = { neutral: "Обычный", accent: "Янтарный", warning: "Жёлтый", info: "Голубой", danger: "Коралловый" };
const sortOptions = { default: "По умолчанию", manual: "Вручную", recent: "Сначала новые", oldest: "Сначала старые", alphabet: "По алфавиту" };
const sortIcons = { default: "list-todo", manual: "ellipsis-vertical", recent: "arrow-down", oldest: "arrow-up", alphabet: "type" };
const records = new Map(), orders = new Map(), imports = new Map(), checked = new Set();
const prefix = "records/", orderPrefix = "orders/", organizationKey = "organization", preferenceKey = "view-preferences";
const date = new Intl.DateTimeFormat("ru", { dateStyle: "medium", timeStyle: "short" });
const monthFormat = new Intl.DateTimeFormat("ru", { month: "long", year: "numeric" });
const collator = new Intl.Collator("ru", { sensitivity: "base", numeric: true });
const newId = () => crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
const search = $("lists-search"), localSearch = $("local-search"), editor = $("editor"), menu = $("menu");
const form = $("edit-form"), fields = form.elements, sectionForm = $("section-form"), moveForm = $("move-form");
const pageSize = 100;
const monthLimits = new Map();
const filePreview = $("file-preview");
const photoTypes = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", bmp: "image/bmp" };
let editorFileUrls = [], previewUrl, previewRequest;
let selected = "backlog", editing = null, editingSection = null, moving = [], saving = false;
let mobileSections = false, choosing = false, localSearchOpen = false, returnQuery = "", limit = pageSize;
let receivingTrash = 0, trashLoading = false, trashFailed = false, sharedTrash = [], loaded = false, loadFailed = false;
let organization = { sections: [], placements: {} }, preferences = {};
let menuAnchor = null, menuActions = [], confirmation = null, editorSnapshot = "", editorTrigger = null;
let drag = null, dropHint = null, ignoreDragClick = false;
let manageProjectList = false;
const projectWrites = new Map();
const projects = window.HubProjects({
  render, confirm: confirmAction, newId,
  error: error => H.toast(errorText(error), { tone: "warning", icon: "circle-alert" }),
  project: id => records.has(id) && currentRecord(records.get(id)),
  taskExists: id => records.has(id),
  detachTask: async id => {
    if (!id || !records.has(id)) return;
    const task = currentRecord(records.get(id));
    delete task.projectStep;
    await save(task, { changed: true });
  },
  switchLayout: () => { manageProjectList = true; render(); },
  saveField: saveProjectField,
  menu: (id, button) => showMenu(button, [
    ["Изменить параметры", () => edit(currentRecord(records.get(id)), button), "pencil"],
    ["Переместить проект", () => openMove([id]), "arrow-right"],
    ["Вернуть в инкубацию", () => void run(()=>linkMaterials(id,"incubating")), "leaf"],
    ["Завершить проект", () => complete(id, button), "circle-check"],
    ["В мусор", () => trashRecord(id), "trash-2"],
  ]),
});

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
const sortingFor = list => preferences[list]?.sort || (orders.get(list)?.length ? "manual" : "default");
const optionHTML = options => Object.entries(options).map(([id, label]) => `<option value="${id}">${label}</option>`).join("");

$("tabs").innerHTML = Object.entries(lists).map(([id, list]) => `<button class="hub-btn hub-btn--sm" type="button" data-list="${id}" aria-pressed="false"><i data-icon="${list.icon}"></i>${list.title}<span aria-hidden="true"></span></button>`).join("");
fields.list.innerHTML = moveForm.elements.list.innerHTML = optionHTML(Object.fromEntries(Object.entries(lists).map(([id, list]) => [id, list.title])));
sectionForm.elements.icon.innerHTML = optionHTML(sectionIcons);
sectionForm.elements.color.innerHTML = optionHTML(sectionColors);
H.icons(document.body);
function applyLabels(labels) {
  if (!labels?.backlog) return;
  document.querySelector("h1").textContent=labels["nine-lists"];
  const tab=$("tabs").querySelector('[data-list="backlog"]');
  for(const node of tab.childNodes) if(node.nodeType===3)node.textContent=labels.backlog;
  for(const node of $("trash").childNodes)if(node.nodeType===3)node.textContent=labels.trash;
  for(const select of [fields.list,moveForm.elements.list])select.querySelector('[value="backlog"]').textContent=labels.backlog;
  lists.backlog.title=labels.backlog;
  trashList.title=labels.trash;
  lists.backlog.empty=labels.backlog==="Бэклог"?"Бэклог пуст":labels.backlog+" · пока пусто";
  trashList.empty=labels.trash==="Мусор"?"Мусор пуст":labels.trash+" · пока пусто";
}
applyLabels(hub.labels);
hub.on("interface.labels",labels=>{applyLabels(labels);render();});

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
  return entry && typeof entry.id === "string" && key === prefix + entry.id && (Object.hasOwn(lists, entry.list) || ["incubating","archived"].includes(entry.list));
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

function readOrder(key, value) {
  const list = key.slice(orderPrefix.length);
  if (!Object.hasOwn(lists, list)) return;
  if (Array.isArray(value)) orders.set(list, value.filter(id => typeof id === "string"));
  else orders.delete(list);
}

// A move of any number of records uses one write to the app's encrypted store.
// An individual edit can supersede an earlier move by advancing the record's revision.
function currentRecord(entry) {
  const placement = Object.hasOwn(organization.placements, entry.id) && organization.placements[entry.id];
  const current = placement && Object.hasOwn(lists, placement.list) &&
    (placement.recordRevision ?? null) === (entry.placementRevision ?? null)
    ? { ...entry, list: placement.list, sectionId: placement.sectionId, completedAt: placement.completedAt,
      completedFrom: placement.completedFrom, noteCreatedAt: placement.noteCreatedAt || entry.noteCreatedAt }
    : entry;
  const step = projects.read(current.projectStep);
  if (step?.completed && current.list !== "done") return { ...classify(current, "done", null), completedAt: step.completedAt };
  if (step && !step.completed && current.list === "done") {
    return classify(current, current.completedFrom?.list || "backlog", current.completedFrom?.sectionId);
  }
  return { ...current, sectionId: validSection(current.list, current.sectionId) };
}

async function saveOrganization(next) {
  await hub.data.set(organizationKey, next);
  organization = next;
  render();
}

function classify(entry, list, sectionId) {
  const next = { ...entry, list, sectionId: validSection(list, sectionId) };
  if (list === "notes" && !next.noteCreatedAt) {
    next.noteCreatedAt = entry.list === "notes" ? entry.created : new Date().toISOString();
  }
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

function saveProjectField(id, field, value) {
  const saved = (projectWrites.get(id) || Promise.resolve()).catch(() => {}).then(async () => {
    if (!records.has(id)) throw new Error("Проект уже удалён");
    const project = currentRecord(records.get(id));
    if (project.trashedAt) throw new Error("Проект перемещён в мусор");
    if (field === "text" && !value.trim()) throw new Error("Введи название проекта");
    await save({ ...project, [field]: field === "text" ? value.trim() : value }, { changed: true });
  });
  projectWrites.set(id, saved);
  void saved.finally(() => { if (projectWrites.get(id) === saved) projectWrites.delete(id); }).catch(() => {});
  return saved;
}

function sectionIcon(section) {
  const icon = Object.hasOwn(sectionIcons, section?.icon) ? section.icon : "folder";
  const color = Object.hasOwn(sectionColors, section?.color) ? section.color : "neutral";
  return `<span class="lists-section-icon" data-color="${color}" aria-hidden="true">${H.icon(icon)}</span>`;
}

function details(entry) {
  const pairs = entry.list === "projects" ? [["Результат", entry.completionCriteria ?? entry.outcome], ["Первый шаг", entry.nextStep]]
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

function recordHTML(entry, searching) {
  const active = !isTrash(), files = entry.attachments || [];
  const origin = active ? undefined : entry.trashOrigin;
  const fromInbox = origin === "inbox";
  const title = titleOf(entry) || "Запись";
  const section = findSection(entry.list, entry.sectionId);
  const scope = origin === "knowledge" ? "Заметки" : searching && active ? lists[entry.list]?.title || "" : "";
  const sectionLabel = section && (searching || selection() === "all") ? section.name : "";
  const scopeTag = scope ? `<span class="hub-tag lists-source">${scope}</span>` : "";
  const sectionTag = sectionLabel ? `<span class="hub-tag lists-membership" title="${esc(sectionLabel)}">${sectionIcon(section)}<span>${esc(sectionLabel)}</span></span>` : "";
  const selectable = active && choosing;
  const draggable = active && !choosing;
  const completion = active && !selectable && !["done", "notes"].includes(entry.list);
  const summary = active ? `<button class="lists-text" type="button" data-action="edit">${esc(title)}</button>` : `<p class="lists-text">${esc(title)}</p>`;
  const actions = active
    ? `${searching ? actionButton("locate", "Открыть в списке", "arrow-right") : ""}${menuButton("record", "Действия записи")}`
    : `${entry.purging ? "" : `<button class="hub-btn hub-btn--quiet hub-btn--sm" type="button" data-action="restore">${H.icon("undo-2")}${fromInbox ? "Вернуть в Корзину" : "Восстановить"}</button>`}
      <button class="hub-btn hub-btn--quiet hub-btn--sm lists-purge" type="button" data-action="purge">${H.icon("trash-2")}${entry.purging ? "Завершить удаление" : "Удалить навсегда"}</button>`;
  return `<li class="lists-record" data-id="${esc(entry.id)}"${fromInbox ? ' data-inbox="true"' : ""}${origin ? ` data-trash-origin="${esc(origin)}"` : ""}${draggable ? " data-drag-record" : ""}${active ? "" : " data-trashed"}>
    ${draggable ? '<span class="lists-grip" title="Перетащить запись" aria-hidden="true"></span>' : ""}
    ${selectable ? `<label class="lists-select-record"><input type="checkbox" data-select-record aria-label="Выбрать: ${esc(title)}"${checked.has(entry.id) ? " checked" : ""}></label>` : ""}
    ${completion ? '<button class="lists-complete" type="button" data-action="done" aria-label="Готово" title="Готово"><span></span></button>' : ""}
    <div class="lists-record-main">${summary}${details(entry)}
      ${files.length && !entry.purging ? `<ul class="lists-files" aria-label="Вложения">${files.map((file, index) => `<li><button class="hub-btn hub-btn--quiet hub-btn--sm" type="button" data-file="${index}" title="Открыть ${esc(file.name)}">${H.icon("file-text")}${esc(file.name)}</button></li>`).join("")}</ul>` : ""}
    </div>
    ${scopeTag}${sectionTag}<div class="lists-actions">${actions}</div>
  </li>`;
}

// Source records are replaced on save or sync. Moving a row or renaming
// its section can change the searchable labels without changing the source.
const searchText = new WeakMap();
function matchesSearch(entry, words, includeSection = false) {
  const raw = !isTrash() && records.get(entry.id);
  const title = lists[entry.list]?.title;
  const section = includeSection ? findSection(entry.list, entry.sectionId)?.name : "";
  const cached = raw && searchText.get(raw);
  if (cached && cached.title === title && cached.section === section) return searchMatches(cached.text, words);
  const values = [titleOf(entry), entry.who, entry.outcome, entry.nextStep, title,
    entry.decomposition, entry.completionCriteria, entry.discussionNotes,
    entry.trashOrigin === "knowledge" ? "Заметки" : "",
    section, ...(entry.tags || []), ...(entry.attachments || []).map(file => file.name)];
  const text = normalizeSearch(values.join(" "));
  if (raw) searchText.set(raw, {title, section, text});
  return searchMatches(text, words);
}

function sorted(rows, sorting, list = selected) {
  const orderDate = entry => (isTrash() ? entry.trashedAt : entry.list === "done" ? entry.completedAt : entry.created) || entry.created;
  const order = sorting === "manual" ? orders.get(list) : null;
  const rank = new Map(order?.map((id, i) => [id, i]));
  return rows.sort((a, b) => {
    if (rank.size) {
      const manual = (rank.get(a.id) ?? rank.size) - (rank.get(b.id) ?? rank.size);
      if (manual) return manual;
    }
    if (sorting === "alphabet") return collator.compare(titleOf(a), titleOf(b));
    if (sorting === "recent") return before(a.created, b.created);
    if (sorting === "oldest") return before(b.created, a.created);
    return before(orderDate(a), orderDate(b));
  });
}

function completedMonth(entry) {
  const date = new Date(entry.completedAt || entry.created);
  if (!Number.isFinite(date.getTime())) return "";
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

function completedGroups(rows, searching) {
  const groups = new Map();
  for (const entry of rows) {
    const key = completedMonth(entry);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  const months = [...groups.keys()].sort().reverse();
  return months.map((key, index) => {
    const entries = groups.get(key);
    const label = key ? monthFormat.format(new Date(entries[0].completedAt || entries[0].created)) : "Без даты";
    const expanded = preferences.done?.months?.[key] ?? (searching || index === 0);
    const count = monthLimits.get(key) || pageSize;
    return `<li class="lists-month"><details${expanded ? " open" : ""}>
      <summary data-month="${key}"><span>${esc(label)}</span><span class="hub-muted">${recordCount(entries.length)}</span></summary>
      ${expanded ? `<ul class="lists-records">${entries.slice(0, count).map(entry => recordHTML(entry, false)).join("")}</ul>
        ${count < entries.length ? `<button class="hub-btn hub-btn--sm hub-btn--quiet" type="button" data-more-month="${key}">Показать ещё ${Math.min(pageSize, entries.length - count)}</button>` : ""}` : ""}
    </details></li>`;
  }).join("");
}

function sectionNav(sections, groups, count, filter, words) {
  function item(id, total, found, section) {
    const name = sectionName(id);
    return `<div class="lists-section-link" data-drop-section="${esc(id)}"${section ? " data-drag-section" : ""}>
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
    return `<article class="lists-overview-card" data-card-section="${esc(section.id)}" data-drop-section="${esc(section.id)}"${unassigned ? "" : ' data-drag-section title="Перетащите подраздел"'}>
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

const rowMarkup = new WeakMap();
function renderRows(rows, searching) {
  const container = $("records");
  const existing = new Map(Array.from(container.children, node => [node.dataset.id, node]));
  const wanted = new Set(rows.map(entry => entry.id));
  for (const node of [...container.children]) if (!wanted.has(node.dataset.id)) node.remove();
  let next = container.firstElementChild;
  const template = document.createElement("template");
  for (const entry of rows) {
    const markup = recordHTML(entry, searching);
    let node = existing.get(entry.id);
    if (!node || rowMarkup.get(node) !== markup) {
      template.innerHTML = markup;
      const replacement = template.content.firstElementChild;
      if (node) {
        if (node === next) next = replacement;
        node.replaceWith(replacement);
      }
      node = replacement;
      rowMarkup.set(node, markup);
    }
    if (node !== next) container.insertBefore(node, next);
    const check = choosing && node.querySelector("[data-select-record]");
    if (check) check.checked = checked.has(entry.id);
    next = node.nextElementSibling;
  }
  while (next) {
    const old = next;
    next = next.nextElementSibling;
    old.remove();
  }
}

let pendingRender = false;
function render() {
  pendingRender = false;
  clearDrag();
  const focus = document.activeElement;
  const focusedRow = focus?.closest("[data-id]");
  const focusedSection = focus?.closest("[data-section]")?.dataset.section;
  const focusedMonth = focus?.closest("[data-month], [data-more-month]")?.closest("details")?.querySelector("[data-month]")?.dataset.month;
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
    if (!Object.hasOwn(lists,entry.list)) continue;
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
  const trashEntries = isTrash() ? ownTrash.concat(sharedTrash) : [];
  const unfiltered = isTrash() ? trashEntries : searching ? globalEntries : activeSection;
  const query = searching ? words : localWords;
  const projectWorkspace = loaded && selected === "projects" && !searching && !manageProjectList;
  const rows = projectWorkspace ? [] : sorted(query.length ? unfiltered.filter(entry => matchesSearch(entry, query, searching)) : [...unfiltered],
    searching ? "default" : sortingFor(selected));
  const byMonth = selected === "done" && !searching;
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
  $("list-exchange").hidden = $("list-menu").hidden;
  $("modes").hidden = !loaded || searching || !sections.length;
  for (const button of $("modes").children) button.setAttribute("aria-pressed", String(button.dataset.mode === mode()));
  $("local-search-box").hidden = searching || isTrash() || !localSearchOpen;
  $("back-to-search").hidden = !returnQuery || searching || isTrash();
  $("selection").hidden = !choosing || searching || isTrash();
  $("selection-count").textContent = `Выбрано ${checked.size}`;
  $("move-selected").disabled = checked.size === 0;
  $("overview").hidden = !overview;
  $("overview").innerHTML = overview ? overviewHTML(sections, groups, localWords) : "";
  $("layout").hidden = overview || projectWorkspace;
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
  if (overview || projectWorkspace) $("records").replaceChildren();
  else if (byMonth) $("records").innerHTML = completedGroups(rows, localWords.length > 0);
  else if (isTrash()) $("records").innerHTML = rows.slice(0, limit).map(entry => recordHTML(entry, searching)).join("");
  else renderRows(rows.slice(0, limit), searching);
  $("more").hidden = byMonth || rows.length <= limit;
  $("more").textContent = `Показать ещё ${Math.min(pageSize, Math.max(0, rows.length - limit))}`;
  $("add-row").hidden = !canAdd || !rows.length || overview || choosing;
  $("list-title").closest("header").hidden = projectWorkspace;
  if (projectWorkspace) $("local-search-box").hidden = true;
  $("project-workspace-return").hidden = selected !== "projects" || !manageProjectList || searching;
  projects.render(projectWorkspace ? sorted([...listEntries], sortingFor(selected)) : [], projectWorkspace);

  if (focus?.isConnected && focus === document.activeElement) return;
  if (focusedRow) focusRecord(focusedRow.dataset.id, focus.dataset.action || "edit");
  else if (focusedSection) visibleSectionButton(focusedSection)?.focus({ preventScroll: true });
  else if (focusedMonth !== undefined) $("records").querySelector(`[data-month="${focusedMonth}"]`)?.focus({ preventScroll: true });
}

function visibleSectionButton(id) {
  return [...document.querySelectorAll("[data-section]")].find(button => button.dataset.section === id && button.getClientRects().length);
}

function focusRecord(id, action = "edit") {
  const row = $("records").querySelector(`[data-id="${CSS.escape(id)}"]`);
  const target = row?.querySelector(`[data-action="${action}"]`) || row?.querySelector("button");
  (target || $("content-title").getClientRects().length && $("content-title") || $("list-title")).focus({ preventScroll: true });
}

function resetRows() {
  limit = pageSize;
  monthLimits.clear();
  mobileSections = false;
}

function stopChoosing() {
  choosing = false;
  checked.clear();
}

function select(id, options = {}) {
  if (id !== "trash" && !Object.hasOwn(lists, id)) return;
  if (isTrash() && id !== "trash") {
    sharedTrash = [];
    receivingTrash++;
    trashLoading = false;
    trashFailed = false;
  }
  if (id !== selected) {
    manageProjectList = false;
    localSearch.value = "";
    localSearchOpen = false;
  }
  stopChoosing();
  selected = id;
  if (id === "projects" && options.section && options.section !== "all") manageProjectList = true;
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
    if (request === receivingTrash && isTrash()) sharedTrash = next;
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
  $("project-fields").hidden = fields.list.value !== "projects" || (!!editing && selected === "projects" && !manageProjectList);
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
  const created = localTime(entry?.noteCreatedAt || entry?.created), captured = localTime(entry?.created);
  const completed = localTime(entry?.completedAt);
  const earlier = captured && captured !== created ? `${entry.device || entry.inboxDeliveryId ? "Добавлено в Корзину" : "Исходная запись"} ${captured}` : "";
  message("entry-date", [created && `Создано ${created}`, earlier, completed && `Завершено ${completed}`].filter(Boolean).join(" · "));
  message("entry-tags", entry?.tags?.map(tag => `#${tag}`).join(" ") || "");
  message("edit-error");
  renderEditorAttachments(entry);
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
  editorFileUrls.forEach(url => URL.revokeObjectURL(url));
  editorFileUrls = [];
  $("entry-files").replaceChildren();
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
      if (field === "who" ? next.list === "waiting" : !$("project-fields").hidden) next[field] = fields[field].value.trim();
    }
    const linkedStep = projects.read(entry.projectStep);
    if (linkedStep && linkedStep.completed !== (next.list === "done")) await projects.complete(linkedStep, next.list === "done");
    if (next.list === "projects") projects.select(next.id);
    await save(next, { changed: !!editing });
    if (next.list === "done" && entry.list !== "done") void hub.achievements.show(entry.list === "projects" ? "project" : "task").catch(() => {});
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

function confirmAction(title, detail, label, action, { destructive = false } = {}) {
  $("confirm-title").textContent = title;
  $("confirm-detail").textContent = detail;
  $("confirm-action").textContent = label;
  $("confirm-action").classList.toggle("hub-btn--primary", !destructive);
  $("confirm-action").classList.toggle("hub-btn--danger", destructive);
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
    if ($("confirm-action").classList.contains("hub-btn--danger")) $("list-title").focus();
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
      noteCreatedAt: next.noteCreatedAt, recordRevision: entry.raw.placementRevision });
  }
  if (!entries.some(entry => placements.get(entry.raw.id) !== organization.placements[entry.raw.id])) return;
  // Drop superseded moves while retaining tombstoned placements for records still in the trash.
  for (const [id, placement] of placements) {
    if (records.has(id) && (placement.recordRevision ?? null) !== (records.get(id).placementRevision ?? null)) placements.delete(id);
  }
  const moved=entries.filter(e=>placements.get(e.raw.id)!==e.placement);
  await saveOrganization({ ...organization, placements: Object.fromEntries(placements) });
  for (const entry of entries) {
    const step = projects.read(entry.entry.projectStep);
    if (step && step.completed !== (list === "done")) await projects.complete(step, list === "done");
  }
  stopChoosing();
  render();
  const undoable=moved.filter(e=>!e.entry.projectStep);
  const undo=()=>run(async()=>{
    const restored=new Map(Object.entries(organization.placements));
    let count=0;
    for(const entry of undoable) {
      const id=entry.raw.id;
      if(!sameData(records.get(id),entry.raw) || !sameData(restored.get(id),placements.get(id))) continue;
      if(entry.placement) restored.set(id,entry.placement); else restored.delete(id);
      count++;
    }
    if(count) await saveOrganization({...organization,placements:Object.fromEntries(restored)});
    H.toast(`Возвращено записей — ${count} из ${moved.length}. Поздние изменения и шаги проектов сохранены.`);
  });
  H.toast(entries.length===1?"Запись перемещена":`Перемещено записей — ${moved.length}`,{
    icon:"check",...(entries.length>1 && undoable.length ? {action:"Отменить",onAction:undo,timeout:10000}:{}),
  });
  if (list === "done" && entries.some(entry => entry.entry.list !== "done")) {
    void hub.achievements.show(entries.some(entry => entry.entry.list === "projects") ? "project" : "task").catch(() => {});
  }
}

function orderedCollection(list) {
  return sorted([...records.values()].map(currentRecord).filter(entry => entry.list === list && !entry.trashedAt),
    sortingFor(list), list);
}

async function reorderRecord(source, target, after) {
  requireCurrent(source);
  requireCurrent(target);
  const list = source.entry.list;
  if (source.raw.id === target.raw.id || target.entry.list !== list || source.entry.trashedAt || target.entry.trashedAt) return;
  const order = orderedCollection(list).map(entry => entry.id).filter(id => id !== source.raw.id);
  order.splice(order.indexOf(target.raw.id) + Number(after), 0, source.raw.id);
  await hub.data.set(orderPrefix + list, order);
  orders.set(list, order);
  if (selected === list) {
    remember({ sort: "manual" });
    render();
    focusRecord(source.raw.id);
  }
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

function imageType(file, blob) {
  const type = blob?.type || file.type;
  if (Object.values(photoTypes).includes(type)) return type;
  const ext = file.name.split(".").at(-1).toLowerCase();
  return Object.hasOwn(photoTypes, ext) ? photoTypes[ext] : "";
}

async function attachment(entry, index) {
  const file = entry.attachments?.[index];
  if (!file) throw new Error("Вложение отсутствует");
  const inbox = entry.trashOrigin === "inbox";
  if (!inbox && (typeof file.key !== "string" || !file.key.startsWith(`attachments/${entry.id}/`))) {
    throw new Error("Вложение отсутствует");
  }
  const blob = inbox ? await hub.inbox.trash.file(entry.id, index) : await hub.data.get(file.key);
  if (!(blob instanceof Blob) || (typeof file.size === "number" && blob.size !== file.size)) {
    throw new Error("Вложение ещё не получено. Повторите после синхронизации.");
  }
  return blob;
}

function renderEditorAttachments(entry) {
  const files = entry?.attachments || [], list = $("entry-files");
  $("entry-attachments").hidden = !files.length;
  list.replaceChildren(...files.map((file, index) => {
    const row = document.createElement("li"), button = document.createElement("button");
    button.type = "button";
    button.className = "hub-btn hub-btn--quiet hub-btn--sm";
    button.textContent = file.name;
    button.addEventListener("click", () => void openAttachment(entry, index));
    row.append(button);
    if (imageType(file)) void attachment(entry, index).then(blob => {
      if (!row.isConnected) return;
      const image = document.createElement("img");
      image.alt = "";
      image.loading = "lazy";
      const url = URL.createObjectURL(new Blob([blob], { type: imageType(file, blob) }));
      editorFileUrls.push(url);
      image.src = url;
      button.prepend(image);
    }).catch(() => { /* Подробность доступна при открытии файла. */ });
    return row;
  }));
}

async function openAttachment(entry, index) {
  if (filePreview.open) return;
  const file = entry.attachments?.[index];
  if (!file) return;
  const image = $("file-image"), save = $("file-save");
  $("file-title").textContent = file.name;
  image.hidden = save.hidden = true;
  message("file-status", "Загружаем вложение…");
  filePreview.showModal();
  const request = Symbol();
  previewRequest = request;
  try {
    const blob = await attachment(entry, index);
    if (!filePreview.open || previewRequest !== request) return;
    const type = imageType(file, blob);
    previewUrl = URL.createObjectURL(type ? new Blob([blob], { type }) : blob);
    save.href = previewUrl;
    save.download = file.name;
    save.hidden = false;
    message("file-status", type ? "" : "Этот файл можно скачать.");
    if (type) {
      image.alt = file.name;
      image.onerror = () => {
        image.hidden = true;
        message("file-status", "Фото не удалось отобразить. Файл можно скачать.");
      };
      image.src = previewUrl;
      image.hidden = false;
    }
  } catch (error) {
    if (filePreview.open && previewRequest === request) message("file-status", errorText(error));
  }
}

filePreview.addEventListener("close", () => {
  previewRequest = null;
  $("file-save").removeAttribute("href");
  $("file-image").removeAttribute("src");
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = null;
});

function complete(id, button) {
  void run(async () => {
    const entry = capture(id).entry;
    const step = projects.read(entry.projectStep);
    if (step) {
      await projects.complete(step, true);
      H.toast("Шаг проекта выполнен", { icon: "check", action: "Отменить", onAction: () => void run(async () => {
        const current = projects.read(entry.projectStep);
        if (current?.completed) await projects.complete(current, false);
      }) });
      return;
    }
    const saved = await save(classify(entry, "done", null), { changed: true });
    if (entry.list==="projects" && saved.knowledgeFolderId) await offerArchive(saved);
    if (entry.list !== "done") void hub.achievements.show(entry.list === "projects" ? "project" : "task").catch(() => {});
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

function removeSharedTrashRow(entry) {
  sharedTrash = sharedTrash.filter(item => item.id !== entry.id || item.trashOrigin !== entry.trashOrigin);
}

function restore(entry, button) {
  void run(async () => {
    if (entry.trashOrigin) {
      if (!await hub.inbox.trash.restore(entry.id, entry.trashedAt, entry.trashOrigin)) throw new Error("Запись уже перемещена");
      removeSharedTrashRow(entry);
      render();
    } else {
      const next = currentRecord(records.get(entry.id));
      if (next.purging) throw new Error("Запись уже удаляется");
      delete next.trashedAt;
      await save(next, { changed: true });
    }
    const restored = entry.trashOrigin === "knowledge" ? (entry.trashKind === "vault" ? "Хранилище восстановлено" : entry.trashKind === "folder" ? "Папка возвращена в «Заметки»" : "Заметка возвращена в «Заметки»")
      : entry.trashOrigin === "inbox" ? "Возвращено в Корзину" : "Запись восстановлена";
    H.toast(restored, { icon: "undo-2" });
  }, button);
}

function purgeRecord(entry) {
  const snapshot = entry.trashOrigin ? null : capture(entry.id);
  const detail = entry.trashOrigin === "knowledge" ? (entry.trashKind === "vault" ? "Хранилище, его папки, заметки и вложения будут удалены."
      : entry.trashKind === "folder" ? "Папка, её заметки, вложения и история версий будут удалены." : "Из «Заметок» будут удалены заметка и история её версий.")
    : "Запись и её вложения будут удалены без возможности восстановления.";
  confirmAction("Удалить запись навсегда?", detail, "Удалить навсегда", async () => {
    if (entry.trashOrigin) {
      if (!await hub.inbox.trash.purge(entry.id, entry.trashedAt, entry.trashOrigin)) throw new Error("Запись изменилась. Открой её снова.");
      removeSharedTrashRow(entry);
    } else {
      requireCurrent(snapshot);
      if (!snapshot.entry.trashedAt) throw new Error("Запись уже восстановлена");
      if (!snapshot.entry.purging) await save({ ...snapshot.entry, purging: true });
      const pending = capture(entry.id);
      const attachmentPrefix = `attachments/${entry.id}/`;
      for (const file of pending.entry.attachments || []) {
        requireCurrent(pending);
        if (typeof file.key === "string" && file.key.startsWith(attachmentPrefix)) await hub.data.remove(file.key);
      }
      requireCurrent(pending);
      await hub.data.remove(prefix + entry.id);
      records.delete(entry.id);
    }
    render();
    H.toast("Запись удалена навсегда", { icon: "check" });
  }, { destructive: true });
}

function locate(entry) {
  if (entry.list === "projects") projects.select(entry.id);
  select(entry.list, { section: entry.sectionId || (sectionsFor(entry.list).length ? "unassigned" : "all"), returnQuery: search.value });
  if (entry.list === "projects" && !$("project-workspace").hidden) { $("project-name").focus(); return; }
  const position = [...records.values()].map(currentRecord).filter(item => item.list === entry.list &&
    !item.trashedAt && (selection() === "all" || (item.sectionId || "unassigned") === selection()));
  if (selected === "done") {
    const key = completedMonth(entry);
    const index = sorted(position.filter(item => completedMonth(item) === key), sortingFor(selected)).findIndex(item => item.id === entry.id);
    remember({ months: { ...preferences.done?.months, [key]: true } });
    if (index >= pageSize) monthLimits.set(key, Math.ceil((index + 1) / pageSize) * pageSize);
    render();
  } else {
    const index = sorted(position, sortingFor(selected)).findIndex(item => item.id === entry.id);
    if (index >= limit) {
      limit = Math.ceil((index + 1) / pageSize) * pageSize;
      render();
    }
  }
  focusRecord(entry.id);
  $("records").querySelector(`[data-id="${CSS.escape(entry.id)}"]`)?.scrollIntoView({ block: "nearest" });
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
    const list = selected, section = mode() === "overview" ? "all" : selection(), scope = section === "all" ? "список" : "подраздел";
    actions.push([`Выгрузить ${scope} в TXT`, () => void run(() => exportListText(list, section)), "file-text"]);
    actions.push(["Сохранить копию с вложениями", () => confirmAction(section === "all" ? "Сохранить копию списка?" : "Сохранить копию подраздела?",
      "Записи и вложения будут сохранены без шифрования. Копию можно загрузить обратно в Хаб.",
      "Сохранить", () => exportListArchive(list, section)), "archive"]);
    actions.push(["Добавить из TXT, Markdown или копии", () => $("list-archive").click(), "upload"]);
  }
  if (type === "sort") {
    for (const [id, label] of Object.entries(sortOptions)) {
      if (id === "manual" && isTrash()) continue;
      actions.push([label, () => void run(async () => {
        if (id === sortingFor(selected)) return;
        if (id === "manual") {
          const order = orderedCollection(selected).map(entry => entry.id);
          await hub.data.set(orderPrefix + selected, order);
          orders.set(selected, order);
        }
        remember({ sort: id });
        resetRows();
        render();
      }), sortIcons[id], id === sortingFor(selected)]);
    }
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
    if (entry.list==="someday" && !entry.projectStep && !entry.trashedAt) actions.push(["Начать инкубацию проекта",()=>void run(()=>linkMaterials(id,"incubating")),"leaf"]);
    if (entry.knowledgeFolderId && entry.list==="done") actions.push(["Открыть заново",()=>void run(()=>projectAction({open:"activate",id})),"folder"]);
    if (entry.knowledgeFolderId) actions.push(["Открыть папку",()=>openMaterial(entry.knowledgeFolderId),"folder"]);
    actions.push(["Изменить", () => edit(entry, button), "pencil"], ["Переместить", () => openMove([id]), "arrow-right"]);
    if (wordsIn(search.value).length) {
      actions.push(["Открыть в списке", () => locate(entry), "folder"]);
    } else {
      const section = selection(), words = wordsIn(localSearch.value);
      const visible = orderedCollection(entry.list).filter(row =>
        (section === "all" || (row.sectionId || "unassigned") === section) && matchesSearch(row, words));
      const index = visible.findIndex(row => row.id === id);
      const source = capture(id);
      if (index > 0) actions.push(["Выше", () => void run(() => reorderRecord(source, capture(visible[index - 1].id), false)), "arrow-up"]);
      if (index >= 0 && index < visible.length - 1) {
        actions.push(["Ниже", () => void run(() => reorderRecord(source, capture(visible[index + 1].id), true)), "arrow-down"]);
      }
    }
    actions.push(["В мусор", () => trashRecord(id), "trash-2"]);
  }
  showMenu(button, actions);
}

function exportScope(list, sectionId) {
  const sections = sectionsFor(list);
  const entries = orderedCollection(list);
  const { title } = lists[list];
  if (sectionId === "all") return { title, entries, sections };
  const section = sections.find(item => item.id === sectionId);
  if (!section && sectionId !== "unassigned") throw Error("Подраздел больше не доступен");
  return {
    title: `${title} — ${section?.name || "Без подраздела"}`,
    entries: entries.filter(entry => (entry.sectionId || "unassigned") === sectionId),
    sections: section ? [section] : [],
  };
}

const exportName = (title, extension) => `Хаб-${title.replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, "-").slice(0, 170)}.${extension}`;

const exchangeFormat = "hub-list-ai";
const exchangeLimit = 5000;
const exchangeBytes = 12 * 1024 * 1024;
const exchangeInstructions = "Выполни задачу пользователя, меняя только массив items. Для переименования измени text и сохрани id. Для удаления дубликата убери его объект из items. Для новой записи используй id: null и sectionId: null (или идентификатор подраздела из sections). Оставь format, version, scope и base без изменений. Верни целый JSON.";
let exchangeScope, exchangeDocument, exchangeBusy = false;

function openExchange() {
  exchangeScope = { list: selected, section: mode() === "overview" ? "all" : selection() };
  const { title } = exportScope(exchangeScope.list, exchangeScope.section);
  $("exchange-scope").textContent = title;
  $("exchange-input").value = "";
  resetExchangePreview();
  message("exchange-error");
  $("exchange").showModal();
}

function resetExchangePreview() {
  exchangeDocument = null;
  $("exchange-preview").hidden = $("exchange-apply").hidden = true;
  $("exchange-changes").replaceChildren();
}

const exchangeRows = entries => entries.map(({ id, text, sectionId }) => ({ id, text: text || "", sectionId: sectionId || null }));

async function exportExchange() {
  const { list, section } = exchangeScope;
  const { title, entries, sections } = exportScope(list, section);
  if (entries.length > exchangeLimit) throw new Error("Для обмена выберите подраздел с числом записей до 5000");
  const items = exchangeRows(entries);
  const document = { format: exchangeFormat, version: 1, scope: exchangeScope, instructions: exchangeInstructions,
    sections: sections.map(({ id, name }) => ({ id, name })), base: items, items };
  const blob = new Blob([JSON.stringify(document, null, 2)], { type: "application/json" });
  if (blob.size > exchangeBytes) throw new Error("Выберите меньший подраздел для обмена");
  await hub.files.save(exportName(title, "json"), blob);
}

function exchangeChanges(data) {
  const { list, section } = exchangeScope;
  const { entries, sections } = exportScope(list, section);
  const invalid = () => new Error("Ожидается JSON из «Обмена с ИИ». Проверьте, что нейросеть вернула файл целиком");
  if (data?.format !== exchangeFormat || data.version !== 1 || !Array.isArray(data.base) ||
      !Array.isArray(data.items) || data.items.length > exchangeLimit || data.base.length > exchangeLimit) throw invalid();
  if (data.scope?.list !== list || data.scope?.section !== section) throw new Error("Откройте список или подраздел, из которого был выгружен JSON");
  const source = new Map(exchangeRows(entries).map(entry => [entry.id, entry]));
  const baseline = new Set();
  for (const row of data.base) {
    if (!row || typeof row.id !== "string" || baseline.has(row.id)) throw invalid();
    const current = source.get(row.id);
    if (!current || row.text !== current.text || row.sectionId !== current.sectionId) {
      throw new Error("Список изменился после выгрузки или исходный массив base был изменён. Выгрузите свежий JSON");
    }
    baseline.add(row.id);
  }
  if (baseline.size !== entries.length) {
    throw new Error("Состав списка изменился после выгрузки. Выгрузите свежий JSON");
  }
  const touched = new Set(), updates = [], additions = [];
  for (const row of data.items) {
    if (!row || typeof row.text !== "string") throw invalid();
    const text = row.text.trim();
    if (row.id === null) {
      if (!text || text.length > 4000) throw new Error("Название новой записи должно содержать от 1 до 4000 символов");
      const sectionId = section === "all" ? (row.sectionId ?? null) : validSection(list, section);
      if (sectionId !== null && !sections.some(item => item.id === sectionId)) throw new Error("У новой записи указан неизвестный подраздел");
      additions.push({ text, sectionId });
      continue;
    }
    const current = source.get(row.id);
    if (!current || touched.has(row.id)) throw new Error("В ответе повторяется или изменён идентификатор записи");
    touched.add(row.id);
    if (row.sectionId !== current.sectionId) throw new Error("В ответе изменён подраздел существующей записи");
    if (row.text !== current.text) {
      if (!text || text.length > 4000) throw new Error("Новое название должно содержать от 1 до 4000 символов");
      if (text !== current.text) updates.push({ id: row.id, from: current.text, text });
    }
  }
  const removals = entries.filter(row => !touched.has(row.id));
  return { additions, updates, removals };
}

function previewExchange(text) {
  resetExchangePreview();
  if (new Blob([text]).size > exchangeBytes) throw new Error("Файл слишком большой для обмена");
  const json = text.trim().replace(/^`{3}(?:json)?\s*\n([\s\S]*?)\n?`{3}$/i, "$1");
  let data;
  try { data = JSON.parse(json); }
  catch { throw new Error("JSON не прочитался. Вставьте ответ полностью или загрузите файл"); }
  const { additions, updates, removals } = exchangeChanges(data);
  exchangeDocument = data;
  $("exchange-preview").hidden = false;
  $("exchange-summary").textContent = `Переименовать — ${updates.length}, добавить — ${additions.length}, в мусор — ${removals.length}.`;
  const total = updates.length + additions.length + removals.length;
  const changes = [
    ...updates.map(row => `${row.from || "Запись с вложением"} → ${row.text}`),
    ...additions.map(row => `Добавить «${row.text}»`),
    ...removals.map(row => `В мусор «${titleOf(row)}»`),
  ].slice(0, 100);
  if (total > changes.length) changes.push(`И ещё ${total - changes.length} изменений`);
  $("exchange-changes").replaceChildren(...changes.map(text => {
    const row = document.createElement("li");
    row.textContent = text;
    return row;
  }));
  $("exchange-apply").hidden = !total;
}

async function applyExchange() {
  if (!exchangeDocument) return;
  const data = exchangeDocument, { list } = exchangeScope;
  const { updates, removals, additions } = exchangeChanges(data);
  let count = 0;
  async function write(record) {
    await hub.data.set(prefix + record.id, record);
    records.set(record.id, record);
    count++;
  }
  function unchanged(id, text, sectionId) {
    const raw = records.get(id);
    const entry = raw && currentRecord(raw);
    if (!entry || entry.trashedAt || entry.list !== list || entry.sectionId !== sectionId || (entry.text || "") !== text) {
      throw new Error("Запись изменилась во время применения. Выгрузите свежий JSON");
    }
    return raw;
  }
  const source = new Map(data.base.map(row => [row.id, row]));
  try {
    for (const { id, from, text } of updates) {
      const record = { ...unchanged(id, from, source.get(id).sectionId), text };
      delete record.inboxDeliveryId;
      await write(record);
    }
    const stamp = new Date().toISOString();
    for (const { text, sectionId } of additions) {
      await write({ id: newId(), list, sectionId, text, tags: [], created: stamp,
        ...(list === "done" ? { completedAt: stamp } : {}) });
    }
    for (const row of removals) {
      const record = { ...unchanged(row.id, row.text || "", row.sectionId), trashedAt: stamp };
      delete record.inboxDeliveryId;
      await write(record);
    }
  } catch (error) {
    resetExchangePreview();
    if (count) throw new Error(`Уже применено ${count}. Выгрузите свежий JSON перед повтором. ${errorText(error)}`);
    throw error;
  } finally { render(); }
  $("exchange").close();
  H.toast(`Применено ${count}`, { icon: "check" });
}

async function exchangeAction(action) {
  if (exchangeBusy) return;
  exchangeBusy = true;
  const controls = [...$("exchange").querySelectorAll("button, textarea")];
  controls.forEach(control => { control.disabled = true; });
  message("exchange-error");
  try { await action(); }
  catch (error) { message("exchange-error", errorText(error)); }
  finally {
    exchangeBusy = false;
    controls.forEach(control => { control.disabled = false; });
  }
}
$("exchange-export").onclick = () => void exchangeAction(exportExchange);
$("exchange-pick").onclick = () => $("exchange-file").click();
$("exchange-review").onclick = () => void exchangeAction(() => previewExchange($("exchange-input").value));
$("exchange-apply").onclick = () => void exchangeAction(applyExchange);
$("exchange-input").oninput = resetExchangePreview;
$("exchange").oncancel = event => { if (exchangeBusy) event.preventDefault(); };
$("exchange-file").onchange = event => {
  const file = event.target.files[0];
  event.target.value = "";
  if (file) void exchangeAction(async () => {
    resetExchangePreview();
    if (file.size > exchangeBytes) throw new Error("Файл слишком большой для обмена");
    $("exchange-input").value = await file.text();
    previewExchange($("exchange-input").value);
  });
};

async function exportListText(list, sectionId) {
  const { title, entries } = exportScope(list, sectionId);
  const text = entries.map(titleOf).filter(Boolean).join("\n\n").replace(/\r\n?|\n/g, "\r\n");
  if (!text) throw Error("Нет записей для выгрузки");
  await hub.files.save(exportName(title, "txt"), new Blob([`\uFEFF${text}\r\n`], { type: "text/plain;charset=utf-8" }));
}

async function exportListArchive(list, sectionId) {
  const { title, entries, sections } = exportScope(list, sectionId);
  if (list==="someday" && sectionId==="all") entries.push(...[...records.values()].filter(e=>!e.trashedAt && ["incubating","archived"].includes(e.list)));
  const files = [], rows = [];
  for (const entry of entries) {
    const attachments = [];
    for (const [index, file] of (entry.attachments || []).entries()) {
      const blob = await attachment(entry, index);
      files.push(blob);
      attachments.push({ name: file.name, size: blob.size, type: blob.type || file.type || "" });
    }
    const { attachments: _files, inboxDeliveryId, placementRevision, materialRequest, ...record } = entry;
    rows.push({ entry: record, files: attachments });
  }
  const archive = HubListArchive.create({
    list, sections, records: rows, sort: sortingFor(list),
    steps: projects.archiveSteps(new Set(entries.map(entry => entry.id))),
  }, files);
  await hub.files.save(exportName(title, "hub-list"), archive);
}

const archiveId = id => typeof id === "string" && /^[a-z0-9._-]{1,128}$/i.test(id) && id !== "." && id !== "..";
const archiveStrings = ["description", "text", "created", "device", "source", "who", "outcome", "nextStep",
  "decomposition", "completionCriteria", "discussionNotes", "noteCreatedAt", "completedAt"];

function importRecord(entry, list) {
  const record = { id: entry.id, list, text: "", tags: [], sectionId: archiveId(entry.sectionId) ? entry.sectionId : null };
  for (const field of archiveStrings) if (typeof entry[field] === "string") record[field] = entry[field];
  for (const key of ["originSection","projectSection","knowledgeFolderId"]) if (archiveId(entry[key])) record[key]=entry[key];
  if (entry.materialsCopied===true) record.materialsCopied=true;
  if (list==="someday" && record.knowledgeFolderId && ["incubating","archived"].includes(entry.list)) record.list=entry.list;
  if (Array.isArray(entry.tags)) record.tags = entry.tags.filter(tag => typeof tag === "string");
  if (list === "done" && typeof entry.completedFrom?.list === "string" && Object.hasOwn(lists, entry.completedFrom.list)) {
    const { list, sectionId } = entry.completedFrom;
    record.completedFrom = { list, sectionId: archiveId(sectionId) ? sectionId : null };
  }
  if (archiveId(entry.projectStep?.projectId) && archiveId(entry.projectStep?.stepId)) {
    record.projectStep = { projectId: entry.projectStep.projectId, stepId: entry.projectStep.stepId };
  }
  return record;
}

async function importList(file) {
  if (/\.(txt|md|markdown)$/i.test(file.name)) {
    if (isTrash()) throw Error("Откройте список, в который хотите добавить записи");
    const list = selected, sectionId = mode() === "overview" ? null : validSection(list, selection());
    const rows = await HubListArchive.readText(file);
    if (!rows.length) throw Error("В файле нет записей");
    if (rows.length > 5000) throw Error("Импортируйте до 5000 записей за раз");
    let count = 0;
    const stamp = Date.now(), oldestFirst = sortingFor(list) === "oldest";
    try {
      for (const text of rows) {
        const created = new Date(stamp - (oldestFirst ? rows.length - 1 - count : count)).toISOString();
        const record = { id: newId(), list, sectionId, text, tags: [], created,
          ...(list === "done" ? { completedAt: created } : {}) };
        await hub.data.set(prefix + record.id, record);
        records.set(record.id, record);
        count++;
      }
    } finally { render(); }
    H.toast(`Загружено ${recordCount(count)}`, { icon: "check" });
    return;
  }
  const archive = await HubListArchive.read(file);
  const { list } = archive;
  const invalid = () => new Error("Повреждён файл списка Хаба");
  if (typeof list !== "string" || !Object.hasOwn(lists, list)) throw invalid();
  const ids = new Set();
  const rows = archive.records.map(({ entry, files }) => {
    if (!archiveId(entry?.id) || ids.has(entry.id) || (entry.list !== list && !(list==="someday" && ["incubating","archived"].includes(entry.list) && archiveId(entry.knowledgeFolderId)))) throw invalid();
    ids.add(entry.id);
    return { record: importRecord(entry, list), files };
  });
  const sections = archive.sections.map(section => {
    if (!supportsSections(list) || !archiveId(section?.id) || typeof section.name !== "string" ||
        !section.name.trim() || section.name.length > 80) throw invalid();
    return { id: section.id, list, name: section.name, icon: Object.hasOwn(sectionIcons, section.icon) ? section.icon : "folder",
      color: Object.hasOwn(sectionColors, section.color) ? section.color : "neutral" };
  });
  const steps = new Map(), stepKeys = new Set();
  for (const item of archive.steps) {
    if (!archiveId(item?.id) || !ids.has(item.projectId) || typeof item.text !== "string" || !Number.isFinite(item.order)) throw invalid();
    const { id, projectId, order, text, completedAt } = item;
    const key = `project-steps/${projectId}/${id}`;
    if (stepKeys.has(key)) throw invalid();
    stepKeys.add(key);
    const value = { id, projectId, order, text, completed: item.completed === true,
      completedAt: typeof completedAt === "string" ? completedAt : null, ...(item.deleted === true ? { deleted: true } : {}) };
    if (item.linkedTaskId === `project-step-${projectId}-${id}`) value.linkedTaskId = item.linkedTaskId;
    if (!steps.has(projectId)) steps.set(projectId, []);
    steps.get(projectId).push([key, value]);
  }
  const existing = orderedCollection(list);
  const taken = new Map(sectionsFor(list).map(section => [section.id, section]));
  const mapped = new Map();
  const addedSections = [];
  for (const section of sections) {
    const match = taken.get(section.id) || [...taken.values()].find(item => collator.compare(item.name, section.name) === 0);
    if (match) mapped.set(section.id, match.id);
    else {
      taken.set(section.id, section);
      mapped.set(section.id, section.id);
      addedSections.push(section);
    }
  }
  if (addedSections.length && rows.some(({ record }) => !records.has(record.id))) {
    await saveOrganization({ ...organization, sections: [...organization.sections, ...addedSections] });
  }
  const saved = [];
  try {
    for (const { record, files } of rows) {
      if (records.has(record.id)) continue;
      record.sectionId = validSection(list, mapped.get(record.sectionId));
      if (record.originSection && mapped.has(record.originSection)) record.originSection=mapped.get(record.originSection);
      const attachments = [];
      const base = `attachments/${record.id}/import-${newId()}`;
      let written = false;
      try {
        for (const [index, file] of files.entries()) {
          const key = `${base}/${index}`;
          const blob = file.blob;
          attachments.push({ key, name: file.name, size: blob.size, type: blob.type });
          await hub.data.set(key, blob);
        }
        if (records.has(record.id) || hub.data.peek(prefix + record.id)) continue;
        for (const [key, step] of steps.get(record.id) || []) {
          await hub.data.set(key, step);
          projects.accept(key, step);
        }
        if (records.has(record.id) || hub.data.peek(prefix + record.id)) continue;
        await hub.data.set(prefix + record.id, { ...record, attachments });
        written = true;
        records.set(record.id, { ...record, attachments });
        saved.push(record.id);
      } finally {
        if (!written) await Promise.allSettled(attachments.map(item => hub.data.remove(item.key)));
      }
    }
    if (saved.length && (sortingFor(list) === "manual" || !existing.length && archive.sort === "manual")) {
      const order = [...new Set([...existing.map(entry => entry.id), ...saved])];
      await hub.data.set(orderPrefix + list, order);
      orders.set(list, order);
    }
    select(list);
    if (!existing.length && saved.length && Object.hasOwn(sortOptions, archive.sort)) remember({ sort: archive.sort });
    H.toast(saved.length ? `Загружено ${recordCount(saved.length)}` : "Записи из файла уже есть в Хабе", { icon: "check" });
  } finally { render(); }
}

$("list-archive").addEventListener("change", event => {
  const file = event.target.files[0];
  event.target.value = "";
  if (file) void run(() => importList(file));
});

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
  "list-exchange": openExchange,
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
  if (saving) return;
  if (!button) {
    const row = event.target.closest(".lists-record:not([data-trashed])");
    if (row && !choosing && !event.target.closest("input,label,a,.lists-grip") && records.has(row.dataset.id)) {
      edit(currentRecord(records.get(row.dataset.id)), row.querySelector('[data-action="edit"]'));
    }
    return;
  }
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
  const { id, trashOrigin } = row.dataset;
  const entry = trashOrigin ? sharedTrash.find(item => item.id === id && item.trashOrigin === trashOrigin)
    : records.has(id) && currentRecord(records.get(id));
  if (!entry) return;
  if (button.dataset.file != null) void openAttachment(entry, Number(button.dataset.file));
  if (button.dataset.action === "edit") edit(entry, button);
  if (button.dataset.action === "done") complete(id, button);
  if (button.dataset.action === "locate") locate(entry);
  if (button.dataset.action === "restore") restore(entry, button);
  if (button.dataset.action === "purge") purgeRecord(entry);
});

for (const dialog of [$("move-dialog"), $("section-editor"), $("confirmation")]) {
  dialog.addEventListener("cancel", event => { if (saving) event.preventDefault(); });
}
$("trash").onclick = () => select("trash");
$("project-workspace-return").onclick = () => { manageProjectList = false; render(); };
$("search-clear").onclick = () => { search.value = ""; resetRows(); render(); search.focus(); };
let filterTimer;
function filterRows() {
  clearTimeout(filterTimer);
  resetRows();
  if (records.size < 1000) render();
  else filterTimer = setTimeout(render, 120);
}
search.addEventListener("input", () => { stopChoosing(); filterRows(); });
localSearch.addEventListener("input", filterRows);
$("records").addEventListener("change", event => {
  if (!event.target.hasAttribute("data-select-record")) return;
  const { id } = event.target.closest("[data-id]").dataset;
  if (event.target.checked) checked.add(id); else checked.delete(id);
  $("selection-count").textContent = `Выбрано ${checked.size}`;
  $("move-selected").disabled = checked.size === 0;
});
$("records").addEventListener("click", event => {
  const summary = event.target.closest("[data-month]");
  const more = event.target.closest("[data-more-month]");
  if (summary) {
    event.preventDefault();
    remember({ months: { ...preferences.done?.months, [summary.dataset.month]: !summary.parentElement.open } });
  } else if (more) {
    const key = more.dataset.moreMonth;
    monthLimits.set(key, (monthLimits.get(key) || pageSize) + pageSize);
  } else return;
  render();
});

// Указатель внутри приложения оставляет системный перенос файлов в ведении оболочки Tauri.
document.addEventListener("pointerdown", event => {
  ignoreDragClick = false;
  if (saving || drag || event.pointerType !== "mouse" || event.button !== 0) return;
  const row = event.target.closest("#records [data-drag-record]");
  const element = row || (!event.target.closest("[data-menu]") && event.target.closest("[data-drag-section]"));
  if (!element) return;
  drag = {
    element, pointer: event.pointerId, startX: event.clientX, startY: event.clientY,
    record: row ? capture(row.dataset.id) : null,
    section: row ? null : findSection(selected, element.dataset.dropSection),
  };
});
document.addEventListener("click", event => {
  if (!ignoreDragClick || !event.detail) return;
  ignoreDragClick = false;
  event.preventDefault();
  event.stopImmediatePropagation();
}, true);
function dropDestination(x, y) {
  if (saving) return null;
  const target = document.elementFromPoint(x, y);
  if (!target) return null;
  const section = target.closest("[data-drop-section]");
  const sectionId = section?.dataset.dropSection;
  if (sectionId && sectionId !== "all") {
    if (drag.section && (sectionId === "unassigned" || sectionId === drag.section.id)) return null;
    if (drag.record && (drag.record.entry.list !== selected || (drag.record.entry.sectionId ?? "unassigned") === sectionId)) return null;
    return { element: section, mark: "lists-drop-target", sectionId };
  }
  if (!drag.record) return null;
  const tab = target.closest("#tabs [data-list]");
  if (tab && tab.dataset.list !== drag.record.entry.list) {
    return { element: tab, mark: "lists-drop-target", list: tab.dataset.list };
  }
  const row = target.closest("#records [data-id]");
  if (!row || wordsIn(search.value).length || row.dataset.id === drag.record.raw.id || drag.record.entry.list !== selected) return null;
  const box = row.getBoundingClientRect();
  const after = y >= box.top + box.height / 2;
  return { element: row, mark: after ? "lists-drop-after" : "lists-drop-before", rowId: row.dataset.id, after };
}

function showDropHint(destination) {
  if (dropHint?.element === destination?.element && dropHint?.mark === destination?.mark) return;
  dropHint?.element.classList.remove(dropHint.mark);
  destination?.element.classList.add(destination.mark);
  dropHint = destination;
}

function scrollDuringDrag() {
  drag.scrollFrame = null;
  const edge = 48;
  const { x, y } = drag;
  if (x < 0 || x >= innerWidth || y < 0 || y >= innerHeight) return;
  const delta = y < edge ? -Math.ceil((edge - y) / 4) : Math.max(0, Math.ceil((y - innerHeight + edge) / 4));
  if (!delta) return;
  const previous = scrollY;
  window.scrollBy({ top: delta, behavior: "instant" });
  showDropHint(dropDestination(x, y));
  if (scrollY !== previous) drag.scrollFrame = requestAnimationFrame(scrollDuringDrag);
}

document.addEventListener("pointermove", event => {
  if (drag?.pointer !== event.pointerId) return;
  if (!event.buttons) { clearDrag(); return; }
  const { clientX: x, clientY: y } = event;
  if (!drag.active) {
    if (Math.hypot(x - drag.startX, y - drag.startY) < 5) return;
    const box = drag.element.getBoundingClientRect();
    const preview = drag.element.cloneNode(true);
    preview.classList.add("lists-drag-preview");
    preview.removeAttribute("data-id");
    preview.inert = true;
    preview.setAttribute("aria-hidden", "true");
    preview.style.width = `${box.width}px`;
    preview.style.height = `${box.height}px`;
    drag.preview = preview;
    drag.offsetX = drag.startX - box.left;
    drag.offsetY = drag.startY - box.top;
    document.body.append(preview);
    drag.element.setPointerCapture(event.pointerId);
    drag.active = true;
    drag.element.classList.add("lists-drag-source");
    document.documentElement.classList.add("lists-dragging");
  }
  event.preventDefault();
  drag.x = x;
  drag.y = y;
  drag.preview.style.transform = `translate3d(${x - drag.offsetX}px, ${y - drag.offsetY}px, 0)`;
  showDropHint(dropDestination(x, y));
  if (!drag.scrollFrame) drag.scrollFrame = requestAnimationFrame(scrollDuringDrag);
});

function clearDrag() {
  if (!drag) return;
  const { element, pointer, scrollFrame, preview, active } = drag;
  drag = null;
  if (active) ignoreDragClick = true;
  preview?.remove();
  if (scrollFrame) cancelAnimationFrame(scrollFrame);
  element.classList.remove("lists-drag-source");
  document.documentElement.classList.remove("lists-dragging");
  showDropHint(null);
  if (element.hasPointerCapture(pointer)) element.releasePointerCapture(pointer);
}
document.addEventListener("pointercancel", clearDrag);
document.addEventListener("lostpointercapture", clearDrag);
window.addEventListener("blur", clearDrag);
document.addEventListener("keydown", event => { if (event.key === "Escape") clearDrag(); });
document.addEventListener("pointerup", event => {
  if (drag?.pointer !== event.pointerId) return;
  const destination = drag.active && dropDestination(event.clientX, event.clientY), data = drag;
  clearDrag();
  if (!destination) return;
  event.preventDefault();
  const { sectionId, list, rowId, after } = destination;
  if (data.section) void run(() => reorderSection(data.section, sectionId));
  else if (rowId) void run(() => reorderRecord(data.record, capture(rowId), after));
  else if (list) void run(async () => {
    await moveRecords([data.record], list, null);
    locate(currentRecord(data.record.raw));
  });
  else void run(() => moveRecords([data.record], selected, sectionId === "unassigned" ? null : sectionId));
});

async function load(projectData) {
  if (loadFailed) { loadFailed = false; render(); }
  message("status");
  try {
    preferences = JSON.parse(localStorage.getItem(preferenceKey) || "{}") || {};
  } catch { preferences = {}; }
  try {
    const [recordKeys, orderKeys] = await Promise.all([hub.data.keys(prefix), hub.data.keys(orderPrefix), projectData]);
    for (const key of recordKeys) {
      const entry = hub.data.peek(key);
      if (validRecord(key, entry)) records.set(entry.id, entry);
    }
    for (const key of orderKeys) readOrder(key, hub.data.peek(key));
    organization = readOrganization(hub.data.peek(organizationKey));
    loaded = true;
  } catch (error) {
    loadFailed = true;
    message("status", errorText(error));
  }
  render();
}

const ready = load(projects.load());
hub.data.watch("", async (changes, { source }) => {
  if (source !== "external") return;
  await ready;
  let changed = false;
  for (const change of changes) {
    if (change.key === organizationKey) {
      organization = readOrganization(change.value);
    } else if (change.key.startsWith(orderPrefix)) {
      readOrder(change.key, change.value);
    } else if (change.key.startsWith("project-steps/")) {
      projects.accept(change.key, change.value);
    } else if (change.key.startsWith(prefix)) {
      const id = change.key.slice(prefix.length);
      if (validRecord(change.key, change.value)) records.set(id, change.value);
      else records.delete(id);
      if (!records.has(id) || records.get(id).trashedAt) checked.delete(id);
    } else continue;
    changed = true;
  }
  if (changed) {
    if (hub.visible) render();
    else pendingRender = true;
  }
});
hub.inbox.onItem(async (item, { id: deliveryId, type }) => {
  await ready;
  if (!Object.hasOwn(lists, type)) return false;
  if (records.has(item.id)) {
    const step = projects.read(item.projectStep);
    if (step && type === "done" && records.get(item.id)?.inboxDeliveryId === deliveryId) await projects.complete(step, true);
    return;
  }
  if (imports.has(item.id)) return imports.get(item.id);
  const receive = (async () => {
    const attachments = [];
    for (const [index, file] of (item.files || []).entries()) {
      const key = `attachments/${item.id}/${index}`;
      await hub.data.set(key, file);
      attachments.push({ key, name: file.name, size: file.size, type: file.type });
    }
    const { id, text, created, device, tags, source, projectStep } = item;
    const step = projects.read(projectStep);
    const entry = { id, text, created, device, tags, source, attachments, inboxDeliveryId: deliveryId, ...(projectStep ? { projectStep } : {}) };
    await save(classify(entry, step && type === "done" ? "backlog" : type, null));
    if (step && type === "done") await projects.complete(step, true);
  })();
  imports.set(item.id, receive);
  try { await receive; } finally { imports.delete(item.id); }
});
hub.inbox.trash.watch(() => void refreshTrash());
hub.apps.onOpen(async action => {
  await ready;
  if (action.sourceApp==="knowledge" && action.open!=="trash") return run(()=>projectAction(action));
  if(action.open==="record"){
    const raw=records.get(action.id);
    if(raw&&!raw.trashedAt && Object.hasOwn(lists,raw.list)){const entry=currentRecord(raw);select(entry.list);edit(entry,null);}
    return;
  }
  if (["trash", "projects", "backlog"].includes(action.open)) select(action.open); });
hub.on("app.visibility", visible => {
  if (visible && isTrash()) void refreshTrash();
  if (!visible && isTrash()) { sharedTrash = []; receivingTrash++; trashLoading = false; render(); }
});

async function recoverMaterials() {
  await ready;
  for (const entry of records.values()) {
    if (entry.materialRequest && !entry.trashedAt && !saving) await run(()=>linkMaterials(entry.id,entry.materialRequest.target,null,true));
  }
}
void recoverMaterials();
hub.on("app.visibility", visible => {
  if (!visible) return;
  if (pendingRender || selected === "projects") render();
  void recoverMaterials();
});
