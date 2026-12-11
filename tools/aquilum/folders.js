import { currentVault, vaultOf } from "./vaults.js";
import { contextRow } from "./context-menu.js";

const { hub, HubUI } = window;
const prefix = "folders/";
const orderPrefix = "note-order/";
const tree = document.getElementById("note-list");
const dialog = document.getElementById("folder-dialog");
const form = document.getElementById("move-form");
const moveField = document.getElementById("move-folder");
const error = document.getElementById("folder-error");
const folders = new Map();
const expanded = new Map();
let selected = null;
let editing;
let api;

function expansion() {
  const vault = currentVault();
  if (!expanded.has(vault)) {
    let saved;
    try { saved = JSON.parse(localStorage.getItem(`folders-open/${vault}`)); } catch { saved = []; }
    expanded.set(vault, new Set(Array.isArray(saved) ? saved : []));
  }
  return expanded.get(vault);
}

function rememberExpansion() {
  localStorage.setItem(`folders-open/${currentVault()}`, JSON.stringify([...expansion()]));
}

export const folderOf = id => folders.get(id);
export function folderTrail(id) {
  const parts = [];
  const seen = new Set();
  while (id && folders.has(id) && !seen.has(id)) {
    seen.add(id);
    const folder = folders.get(id);
    parts.unshift(folder);
    id = folder.parent;
  }
  return parts;
}
export const folderPath = id => folderTrail(id).map(folder => folder.name).join("/");
export const newNoteFolder = () => validFolder(selected) ? selected : null;
export const folderIsHidden = id => folderTrail(id).some(folder => api?.isTrashed(folder.id));

function validFolder(id) {
  const folder = folders.get(id);
  return folder && vaultOf(folder) === currentVault() && !folderIsHidden(id);
}

export function resetFolderSelection() {
  selected = null;
  editing = undefined;
}

export function revealFolder(id) {
  for (const folder of folderTrail(id)) expansion().add(folder.id);
  rememberExpansion();
}

export function folderChoices(excluded, vault = currentVault()) {
  return [...folders.values()].filter(folder => vaultOf(folder) === vault && !folderIsHidden(folder.id) &&
    !folderTrail(folder.id).some(ancestor => ancestor.id === excluded))
    .map(folder => [folder.id, folderPath(folder.id)]).sort((a, b) => a[1].localeCompare(b[1], "ru"));
}

function assign(key, value) {
  if (value?.name && key === prefix + value.id) folders.set(value.id, value);
  else folders.delete(key.slice(prefix.length));
}

export function openMoveDialog(entry, change, isFolder = false) {
  error.textContent = "";
  const current = isFolder ? entry.parent : entry.folderId;
  moveField.replaceChildren(new Option("В корне хранилища", ""),
    ...folderChoices(isFolder ? entry.id : undefined).map(([id, label]) => new Option(label, id)));
  moveField.value = current || "";
  if (moveField.selectedIndex < 0) moveField.value = "";
  form.onsubmit = async event => {
    event.preventDefault();
    const id = moveField.value || null;
    const button = form.querySelector("[type=submit]");
    if (button.disabled) return;
    if (id && !validFolder(id)) { error.textContent = "Папка изменилась. Выбери её снова."; return; }
    button.disabled = true;
    try {
      await change(id);
      revealFolder(id);
      dialog.close();
      api.changed();
    } catch (issue) { error.textContent = issue.message; }
    finally { button.disabled = false; }
  };
  dialog.showModal();
}

async function saveFolder(folder) {
  if (!folder.name || /[\\/]/.test(folder.name) || [".", ".."].includes(folder.name)) {
    throw new Error("Укажи название папки без косых черт");
  }
  if (folder.parent && (!validFolder(folder.parent) || folderTrail(folder.parent).some(entry => entry.id === folder.id))) {
    throw new Error("Выбери другую родительскую папку");
  }
  if ([...folders.values()].some(entry => entry.id !== folder.id && vaultOf(entry) === vaultOf(folder) &&
    !folderIsHidden(entry.id) && (entry.parent || null) === folder.parent &&
    entry.name.toLocaleLowerCase() === folder.name.toLocaleLowerCase())) throw new Error("Папка с таким названием уже есть");
  await hub.data.set(prefix + folder.id, folder);
  folders.set(folder.id, folder);
}

export async function ensureFolderPath(parts, vaultId) {
  let parent = null;
  for (const name of parts) {
    if (!name || name === "." || name === ".." || /[\\/]/.test(name)) throw new Error("Путь содержит недопустимое название папки");
    let folder = [...folders.values()].find(entry => vaultOf(entry) === vaultId &&
      (entry.parent || null) === parent && !folderIsHidden(entry.id) && entry.name.toLocaleLowerCase() === name.toLocaleLowerCase());
    if (!folder) {
      folder = { id: crypto.randomUUID(), vaultId, name, parent };
      if (vaultId !== currentVault()) throw new Error("Хранилище изменилось во время импорта");
      await saveFolder(folder);
    }
    parent = folder.id;
  }
  return parent;
}

function editFolder(folder, create) {
  editing = { ...folder, create };
  if (create && folder.parent) revealFolder(folder.parent);
  api.treeChanged();
  const input = tree.querySelector(".tree-edit input");
  input?.focus();
  input?.select();
}

function inlineEditor(folder, depth) {
  const form = document.createElement("form");
  form.className = "tree-edit";
  form.style.setProperty("--depth", depth);
  const input = document.createElement("input");
  input.required = true;
  input.maxLength = 80;
  input.value = folder.name;
  input.setAttribute("aria-label", "Название папки");
  const submit = document.createElement("button");
  submit.type = "submit";
  submit.setAttribute("aria-label", "Сохранить папку");
  submit.append(icon("check"));
  form.append(icon("folder"), input, submit);
  const cancel = () => { editing = undefined; api.treeChanged(); };
  input.onkeydown = event => {
    if (event.key === "Escape") { event.preventDefault(); cancel(); }
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const { create, ...record } = folder;
    submit.disabled = true;
    try {
      await saveFolder({ ...record, name: input.value.trim() });
      selected = folder.id;
      cancel();
      revealFolder(folder.id);
      api.changed();
      tree.querySelector(`[data-folder="${folder.id}"]`)?.focus();
    } catch (issue) {
      if (form.isConnected) { submit.disabled = false; input.focus(); }
      HubUI.toast(issue.message, { tone: "warning", icon: "circle-alert" });
    }
  };
  return form;
}

function icon(name) {
  const node = document.createElement("i");
  node.dataset.icon = name;
  return node;
}

export function createFolder(parent = newNoteFolder()) {
  editFolder({ id: crypto.randomUUID(), name: "Новая папка", parent, vaultId: currentVault() }, true);
}

export function folderActions(folder) {
  return [
    ["Новая заметка", "file-text", () => api.makeNote(folder.id)],
    ["Новая папка", "folder-plus", () => createFolder(folder.id)],
    null,
    ["Переименовать", "pencil", () => editFolder(folder, false)],
    ["Переместить", "arrow-right", () => openMoveDialog(folder, parent => saveFolder({ ...folder, parent }), true)],
    ["Удалить", "trash-2", () => api.trashFolder(folder), true],
  ];
}

const treeOrder = (a, b) => (a.name || a.title || "").localeCompare(b.name || b.title || "", "ru", { numeric: true });
const groupKey = group => `${orderPrefix}${currentVault()}/${group || "root"}`;
const groupOrder = group => {
  const saved = hub.data.peek(groupKey(group));
  return Array.isArray(saved) ? saved : [];
};
let dragged = null, marked = null;
function clearMark() {
  marked?.removeAttribute("data-note-drop");
  marked = null;
}

async function moveNote(group, id, target, after) {
  const rows = [...tree.querySelectorAll("[data-note][data-note-group]")].filter(row => row.dataset.noteGroup === group);
  const ids = rows.map(row => row.dataset.note).filter(note => note !== id);
  const index = ids.indexOf(target);
  if (index < 0) return;
  ids.splice(index + Number(after), 0, id);
  await hub.data.set(groupKey(group), ids);
  api.treeChanged();
  tree.querySelector(`[data-note="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
}

export function reorderTreeNote(note, getNote, label) {
  const row = tree.querySelector(`[data-note="${CSS.escape(note.id)}"]`);
  if (!row) return;
  row.querySelector("span").textContent = label;
  if (groupOrder(row.dataset.noteGroup).length) return;
  let before = row;
  for (let sibling = row.previousElementSibling; sibling?.dataset.noteGroup === row.dataset.noteGroup; sibling = sibling.previousElementSibling) {
    const other = getNote(sibling.dataset.note);
    if (!other || treeOrder(other, note) <= 0) break;
    before = sibling;
  }
  if (before !== row) { before.before(row); return; }
  let after = row;
  for (let sibling = row.nextElementSibling; sibling?.dataset.noteGroup === row.dataset.noteGroup; sibling = sibling.nextElementSibling) {
    const other = getNote(sibling.dataset.note);
    if (!other || treeOrder(other, note) >= 0) break;
    after = sibling;
  }
  if (after !== row) after.after(row);
}

export function renderTree(notes, files, search) {
  const oldInput = tree.querySelector(".tree-edit input");
  if (editing && oldInput && document.activeElement === oldInput) {
    editing.name = oldInput.value;
    return;
  }
  const byParent = new Map(), byFolder = new Map(), fileRows = new Map();
  const visible = new Set();
  const foldersInVault = [...folders.values()].filter(entry => validFolder(entry.id));
  const scoped = new Set(foldersInVault.map(entry => entry.id));
  const parentOf = id => scoped.has(id) ? id : null;
  const add = (map, id, entity) => {
    const group = map.get(id) || [];
    group.push(entity);
    map.set(id, group);
  };
  const noteById = new Map(notes.map(note => [note.id, note]));
  const hits = notes.filter(note => !search || [note.title, note.body, folderPath(note.folderId)].join("\n").toLocaleLowerCase().includes(search));
  const matchingFiles = files.filter(file => noteById.has(file.noteId) &&
    (!search || file.name.toLocaleLowerCase().includes(search)));
  if (search) {
    for (const note of hits) for (const folder of folderTrail(note.folderId)) visible.add(folder.id);
    for (const file of matchingFiles) for (const folder of folderTrail(noteById.get(file.noteId).folderId)) visible.add(folder.id);
    for (const folder of foldersInVault) if (folder.name.toLocaleLowerCase().includes(search)) {
      for (const ancestor of folderTrail(folder.id)) visible.add(ancestor.id);
    }
  }
  for (const folder of foldersInVault) if (!search || visible.has(folder.id)) add(byParent, parentOf(folder.parent), folder);
  for (const note of hits) add(byFolder, parentOf(note.folderId), note);
  for (const file of matchingFiles) add(fileRows, parentOf(noteById.get(file.noteId).folderId), file);
  const seen = new Set();
  const fragment = document.createDocumentFragment();
  const renderFolders = (items, depth) => {
    for (const folder of [...items].sort(treeOrder)) {
      if (seen.has(folder.id)) continue;
      seen.add(folder.id);
      if (editing?.id === folder.id) fragment.append(inlineEditor(editing, depth));
      else {
        const row = document.createElement("button");
        const opened = search || expansion().has(folder.id);
        row.type = "button";
        row.className = "tree-row tree-folder";
        row.dataset.folder = folder.id;
        row.style.setProperty("--depth", Math.min(depth, 12));
        row.setAttribute("aria-expanded", String(Boolean(opened)));
        if (selected === folder.id) row.dataset.selected = "true";
        const name = document.createElement("span");
        name.textContent = folder.name;
        row.append(icon(opened ? "chevron-down" : "chevron-right"), icon("folder"), name);
        row.onclick = () => {
          selected = folder.id;
          if (opened) expansion().delete(folder.id); else expansion().add(folder.id);
          rememberExpansion();
          api.treeChanged();
          tree.querySelector(`[data-folder="${folder.id}"]`)?.focus({ preventScroll: true });
        };
        contextRow(row, event => { selected = folder.id; api.context(event, folderActions(folder)); });
        fragment.append(row);
      }
      if (search || expansion().has(folder.id)) renderChildren(folder.id, depth + 1);
    }
  };
  const renderChildren = (parent, depth) => {
    if (editing?.create && editing.parent === parent) fragment.append(inlineEditor(editing, depth));
    renderFolders(byParent.get(parent) || [], depth);
    const rank = new Map(groupOrder(parent).map((id, index) => [id, index]));
    const sortedNotes = [...(byFolder.get(parent) || [])].sort((a, b) =>
      (rank.get(a.id) ?? rank.size) - (rank.get(b.id) ?? rank.size) || treeOrder(a, b));
    for (const note of sortedNotes) {
      const row = api.noteRow(note, depth);
      row.dataset.noteGroup = parent || "";
      if (!search && sortedNotes.length > 1) {
        row.draggable = true;
        row.title = "Перетащите заметку. Alt+↑ / Alt+↓ — переместить с клавиатуры.";
        const handle = icon("ellipsis-vertical");
        handle.className = "tree-note-grip";
        row.append(handle);
      }
      fragment.append(row);
    }
    for (const file of [...(fileRows.get(parent) || [])].sort(treeOrder)) fragment.append(api.fileRow(file, depth));
  };
  renderChildren(null, 0);
  if (!fragment.childNodes.length && search) {
    const notice = document.createElement("p");
    notice.className = "tree-empty";
    notice.textContent = "Ничего не найдено";
    fragment.append(notice);
  }
  tree.replaceChildren(fragment);
  HubUI.icons(tree);
}

export async function initializeFolders(callbacks) {
  api = callbacks;
  for (const key of await hub.data.keys(prefix)) assign(key, hub.data.peek(key));
  hub.data.watch(prefix, (changes, { source }) => {
    if (source !== "external") return;
    for (const { key, value } of changes) assign(key, value);
    api.changed();
  });
  hub.data.watch(orderPrefix, (_, { source }) => { if (source === "external") api.treeChanged(); });
  tree.addEventListener("dragstart", event => {
    const row = event.target.closest("[data-note][draggable=true]");
    if (!row) return;
    dragged = { id: row.dataset.note, group: row.dataset.noteGroup };
    event.dataTransfer.setData("application/x-hub-note-order", dragged.id);
    event.dataTransfer.effectAllowed = "move";
  });
  tree.addEventListener("dragover", event => {
    const row = event.target.closest("[data-note]");
    if (!dragged || !row || row.dataset.note === dragged.id || row.dataset.noteGroup !== dragged.group) { clearMark(); return; }
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    clearMark();
    const box = row.getBoundingClientRect();
    row.dataset.noteDrop = event.clientY > box.top + box.height / 2 ? "after" : "before";
    marked = row;
  });
  tree.addEventListener("dragend", () => { clearMark(); dragged = null; });
  tree.addEventListener("drop", event => {
    if (!dragged || !marked) return;
    event.preventDefault();
    const { id, group } = dragged;
    void moveNote(group, id, marked.dataset.note, marked.dataset.noteDrop === "after").catch(issue =>
      HubUI.toast(issue.message, { tone: "warning", icon: "circle-alert" }));
    clearMark();
    dragged = null;
  });
  tree.addEventListener("keydown", event => {
    const row = event.target.closest("[data-note][draggable=true]");
    if (!row || !event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
    const down = event.key === "ArrowDown";
    const adjacent = down ? row.nextElementSibling : row.previousElementSibling;
    if (!adjacent?.dataset.note || adjacent.dataset.noteGroup !== row.dataset.noteGroup) return;
    event.preventDefault();
    void moveNote(row.dataset.noteGroup, row.dataset.note, adjacent.dataset.note, down).catch(issue =>
      HubUI.toast(issue.message, { tone: "warning", icon: "circle-alert" }));
  });
  document.getElementById("new-folder").onclick = () => createFolder();
}
