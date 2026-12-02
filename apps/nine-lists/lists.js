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
const trashList = { title: "Мусор", icon: "trash-2", description: "Отсюда записи можно вернуть в Корзину вместе с файлами.", empty: "Мусор пуст" };
const records = new Map(), imports = new Map();
const prefix = "records/";
const date = new Intl.DateTimeFormat("ru", { dateStyle: "medium", timeStyle: "short" });
const newId = () => crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
let selected = "backlog", editing = null, saving = false, receivingTrash = 0, trashLoading = false;
let trash = [];
const search = $("lists-search"), clearSearch = $("search-clear");
const normalizeSearch = value => String(value ?? "").normalize("NFC").toLocaleLowerCase("ru").replaceAll("ё", "е");
const form = $("edit-form"), fields = form.elements, editor = $("editor"), confirmSave = form.querySelector('[type="submit"]');

$("tabs").innerHTML = Object.entries(lists).map(([id, list]) => `<button class="hub-btn hub-btn--sm" type="button" data-list="${id}" aria-pressed="false"><i data-icon="${list.icon}"></i>${list.title}<span aria-hidden="true"></span></button>`).join("");
$("list-picker").innerHTML = Object.entries(lists).map(([id, list]) => `<option value="${id}">${list.title}</option>`).join("");
H.icons(document.body);

function message(id, text = "") {
  const box = $(id);
  box.textContent = text;
  box.hidden = !text;
}
const errorText = error => error.message || String(error);
const isTrash = () => selected === "trash";
const localTime = value => Number.isFinite(Date.parse(value)) ? date.format(new Date(value)) : "";
function validRecord(key, entry) {
  return entry && typeof entry.id === "string" && key === prefix + entry.id && Object.hasOwn(lists, entry.list);
}
function details(entry) {
  const pairs = entry.list === "projects" ? [["Результат", entry.outcome], ["Первый шаг", entry.nextStep]]
    : entry.list === "waiting" ? [["От кого ждём", entry.who]] : [];
  const visible = pairs.filter(([, value]) => value);
  return visible.length ? `<dl class="lists-details">${visible.map(([label, value]) => `<dt>${label}</dt><dd>${esc(value)}</dd>`).join("")}</dl>` : "";
}
function recordHTML(entry, searching) {
  const files = entry.attachments || [];
  const timestamp = localTime(isTrash() ? entry.trashedAt : entry.list === "done" ? entry.completedAt : entry.created);
  const title = entry.text || files[0]?.name || "";
  return `<li class="lists-record" data-id="${esc(entry.id)}">
    <p class="lists-text">${esc(title)}</p>
    <div class="lists-meta">${searching && lists[entry.list] ? `<span class="hub-tag lists-source">${lists[entry.list].title}</span>` : ""}${timestamp ? `<time>${timestamp}</time>` : ""}${(entry.tags || []).map(tag => `<span class="hub-tag">#${esc(tag)}</span>`).join("")}</div>
    ${details(entry)}
    ${files.length ? `<ul class="lists-files" aria-label="Вложения">${files.map((file, index) => `<li><button class="hub-btn hub-btn--quiet hub-btn--sm" type="button" data-file="${index}" title="Скачать ${esc(file.name)}">${H.icon("paperclip")}${esc(file.name)}</button></li>`).join("")}</ul>` : ""}
    <div class="lists-actions">${isTrash()
      ? '<button class="hub-btn hub-btn--sm" type="button" data-action="restore"><i data-icon="undo-2"></i>Вернуть в Корзину</button>'
      : `<button class="hub-btn hub-btn--quiet hub-btn--sm" type="button" data-action="edit"><i data-icon="pencil"></i>Изменить</button>
        ${["done", "notes"].includes(entry.list) ? "" : '<button class="hub-btn hub-btn--sm" type="button" data-action="done"><i data-icon="check"></i>Готово</button>'}`}
    </div>
  </li>`;
}
function matchesSearch(entry, words) {
  const values = [entry.text, entry.who, entry.outcome, entry.nextStep, lists[entry.list]?.title,
    ...(entry.tags || []), ...(entry.attachments || []).map(file => file.name)];
  const text = normalizeSearch(values.join(" "));
  return words.every(word => text.includes(word));
}

function render() {
  const current = isTrash() ? trashList : lists[selected];
  const words = normalizeSearch(search.value).trim().split(/\s+/).filter(Boolean), searching = words.length > 0;
  const counts = {}, rows = [];
  for (const entry of records.values()) {
    counts[entry.list] = (counts[entry.list] || 0) + 1;
    if (!isTrash() && (searching ? matchesSearch(entry, words) : entry.list === selected)) rows.push(entry);
  }
  if (isTrash()) rows.push(...(searching ? trash.filter(entry => matchesSearch(entry, words)) : trash));
  const orderDate = entry => (isTrash() ? entry.trashedAt : entry.list === "done" ? entry.completedAt : entry.created) || entry.created || "";
  rows.sort((a, b) => String(orderDate(b)).localeCompare(String(orderDate(a))));
  for (const button of $("tabs").querySelectorAll("[data-list]")) {
    button.setAttribute("aria-pressed", String(!searching && button.dataset.list === selected));
    button.querySelector("span").textContent = counts[button.dataset.list] || "";
  }
  $("trash").setAttribute("aria-pressed", String(isTrash()));
  search.placeholder = isTrash() ? "Поиск в мусоре" : "Поиск по спискам";
  search.setAttribute("aria-label", search.placeholder);
  clearSearch.hidden = !search.value;
  $("list-title").textContent = searching ? "Результаты поиска" : current.title;
  $("list-description").textContent = searching
    ? `${rows.length} ${H.plural(rows.length, ["совпадение", "совпадения", "совпадений"])}${isTrash() ? " в мусоре" : " по всем спискам"}`
    : current.description;
  $("add").hidden = searching || isTrash() || selected === "done";
  $("empty").hidden = !!rows.length || (isTrash() && trashLoading);
  $("empty-title").textContent = searching ? "Ничего не найдено" : current.empty;
  $("empty-icon").innerHTML = H.icon(searching ? "search" : current.icon);
  $("records").innerHTML = rows.map(entry => recordHTML(entry, searching)).join("");
  H.icons($("records"));
}

async function refreshTrash() {
  if (!isTrash() || !hub.visible) return;
  const request = ++receivingTrash;
  trashLoading = true;
  try {
    const next = await hub.inbox.trash.list();
    if (request === receivingTrash && isTrash()) trash = next;
  } catch (error) {
    if (request === receivingTrash && isTrash() && hub.visible) message("status", errorText(error));
  } finally {
    if (request === receivingTrash && isTrash()) { trashLoading = false; render(); }
  }
}
function select(id) {
  if (id !== "trash" && !Object.hasOwn(lists, id)) return;
  if (isTrash() && id !== "trash") { trash = []; receivingTrash++; }
  selected = id;
  search.value = "";
  message("status");
  if (isTrash()) void refreshTrash();
  render();
}
function updateEditor() {
  $("who-field").hidden = fields.list.value !== "waiting";
  $("project-fields").hidden = fields.list.value !== "projects";
}
function edit(entry) {
  if (editor.open) return;
  editing = entry;
  fields.list.value = entry?.list || selected;
  for (const field of ["text", "who", "outcome", "nextStep"]) fields[field].value = entry?.[field] || "";
  updateEditor();
  $("editor-title").textContent = entry ? "Изменить запись" : "Новая запись";
  message("edit-error");
  editor.showModal();
  fields.text.focus();
}
function classify(entry, list) {
  const next = { ...entry, list };
  if (list === "done") next.completedAt = entry.completedAt || new Date().toISOString();
  else delete next.completedAt;
  return next;
}
async function save(entry) {
  await hub.data.set(prefix + entry.id, entry);
  records.set(entry.id, entry);
  render();
}

search.addEventListener("input", render);
clearSearch.addEventListener("click", () => { search.value = ""; render(); search.focus(); });
$("tabs").addEventListener("click", event => select(event.target.closest("[data-list]")?.dataset.list));
$("trash").onclick = () => select("trash");
$("add").onclick = () => edit(null);
$("cancel").onclick = () => { if (!saving) editor.close(); };
editor.addEventListener("cancel", event => { if (saving) event.preventDefault(); });
fields.list.onchange = updateEditor;
form.onsubmit = async event => {
  event.preventDefault();
  if (saving) return;
  message("edit-error");
  const text = fields.text.value.trim();
  if (!text && !editing?.attachments?.length) { message("edit-error", "Введите текст записи"); return; }
  if (editing && records.get(editing.id) !== editing) { message("edit-error", "Запись изменилась. Открой её снова."); return; }
  saving = confirmSave.disabled = true;
  try {
    const entry = editing || { id: newId(), created: new Date().toISOString(), tags: [] };
    const next = classify({ ...entry, text }, fields.list.value);
    delete next.inboxDeliveryId;
    for (const field of ["who", "outcome", "nextStep"]) {
      const fieldActive = field === "who" ? next.list === "waiting" : next.list === "projects";
      if (fieldActive) next[field] = fields[field].value.trim();
    }
    await save(next);
    editor.close();
    if (!search.value.trim()) select(next.list);
  } catch (error) { message("edit-error", errorText(error)); }
  finally { saving = confirmSave.disabled = false; }
};

async function download(entry, index) {
  const meta = entry.attachments[index];
  const blob = isTrash() ? await hub.inbox.trash.file(entry.id, index) : await hub.data.get(meta.key);
  if (!(blob instanceof Blob) || blob.size !== meta.size) throw new Error("Вложение ещё не получено");
  const url = URL.createObjectURL(blob), link = document.createElement("a");
  link.href = url;
  link.download = meta.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
$("records").addEventListener("click", async event => {
  const button = event.target.closest("button");
  const id = button?.closest("[data-id]")?.dataset.id;
  const entry = isTrash() ? trash.find(item => item.id === id) : records.get(id);
  if (!entry || saving) return;
  if (button.dataset.action === "edit") { edit(entry); return; }
  message("status");
  saving = button.disabled = true;
  try {
    if (button.dataset.file != null) await download(entry, Number(button.dataset.file));
    if (button.dataset.action === "done") {
      const next = classify(entry, "done");
      delete next.inboxDeliveryId;
      await save(next);
      H.toast("Перенесено в «Сделано»", { icon: "check" });
    }
    if (button.dataset.action === "restore") {
      if (!await hub.inbox.trash.restore(id)) throw new Error("Запись уже перемещена");
      trash = trash.filter(item => item.id !== id);
      render();
      H.toast("Возвращено в Корзину", { icon: "inbox" });
    }
  } catch (error) { message("status", errorText(error)); }
  finally { saving = button.disabled = false; }
});

const ready = (async () => {
  for (const key of await hub.data.keys(prefix)) {
    const entry = hub.data.peek(key);
    if (validRecord(key, entry)) records.set(entry.id, entry);
  }
  render();
})();
hub.data.watch(prefix, async (changes, { source }) => {
  if (source !== "external") return;
  await ready;
  for (const change of changes) {
    if (validRecord(change.key, change.value)) records.set(change.value.id, change.value);
    else records.delete(change.key.slice(prefix.length));
  }
  render();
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
    await save(classify({ id, text, created, device, tags, source, attachments, inboxDeliveryId: deliveryId }, type));
  })();
  imports.set(item.id, receive);
  try { await receive; } finally { imports.delete(item.id); }
});
hub.inbox.trash.watch(() => void refreshTrash());
hub.apps.onOpen(action => { if (action.open === "trash") select("trash"); });
hub.on("app.visibility", visible => {
  if (visible && isTrash()) void refreshTrash();
  if (!visible && isTrash()) { trash = []; receivingTrash++; render(); }
});
render();
