const { hub } = window;
const prefix = "folders/";
const select = document.getElementById("folders");
const dialog = document.getElementById("folder-dialog");
const folderForm = document.getElementById("folder-form");
const moveForm = document.getElementById("move-form");
const parentField = document.getElementById("folder-parent");
const nameField = document.getElementById("folder-name");
const moveField = document.getElementById("move-folder");
const save = document.getElementById("folder-save");
const edit = document.getElementById("folder-edit");
const error = document.getElementById("folder-error");
const folders = new Map();
const root = "root";
let editing = null;

export const selectedFolder = () => select.value;
export const newNoteFolder = () => folders.has(select.value) ? select.value : null;

export function folderPath(id) {
  const parts = [];
  const seen = new Set();
  while (id && folders.has(id) && !seen.has(id)) {
    seen.add(id);
    const folder = folders.get(id);
    parts.unshift(folder.name);
    id = folder.parent;
  }
  return parts.join("/");
}

function within(child, parent) {
  const seen = new Set();
  while (child && !seen.has(child)) {
    if (child === parent) return true;
    seen.add(child);
    child = folders.get(child)?.parent;
  }
  return false;
}

export function inSelectedFolder(note) {
  if (!select.value) return true;
  if (select.value === root) return !folders.has(note.folderId);
  return within(note.folderId, select.value);
}

function options(control, choices, value) {
  control.replaceChildren(...choices.map(([id, label]) => new Option(label, id)));
  control.value = choices.some(([id]) => id === value) ? value : choices[0][0];
}

function choices(exclude) {
  return [...folders.keys()].filter(id => !exclude || !within(id, exclude))
    .map(id => [id, folderPath(id)]).sort((a, b) => a[1].localeCompare(b[1], "ru"));
}

function assign(key, value) {
  if (value?.name && key === prefix + value.id) folders.set(value.id, value);
  else folders.delete(key.slice(prefix.length));
}

export async function initializeFolders(onChange, activeNote, moveNote) {
  const refresh = (preferred = select.value) => {
    options(select, [["", "Все заметки"], [root, "Без папки"], ...choices()], preferred);
    onChange();
  };
  for (const key of await hub.data.keys(prefix)) assign(key, hub.data.peek(key));
  hub.data.watch(prefix, (changes, { source }) => {
    if (source !== "external") return;
    for (const { key, value } of changes) assign(key, value);
    refresh();
  });
  refresh();
  select.addEventListener("change", onChange);
  document.getElementById("manage-folders").onclick = () => {
    editing = null;
    error.textContent = "";
    folderForm.hidden = false;
    moveForm.hidden = true;
    edit.hidden = !folders.has(select.value);
    nameField.value = "";
    save.textContent = "Создать папку";
    options(parentField, [["", "В корне"], ...choices()], select.value);
    dialog.showModal();
  };
  edit.onclick = () => {
    const folder = folders.get(select.value);
    if (!folder) return;
    editing = folder.id;
    nameField.value = folder.name;
    options(parentField, [["", "В корне"], ...choices(editing)], folder.parent || "");
    save.textContent = "Сохранить папку";
    edit.hidden = true;
    nameField.focus();
  };
  folderForm.onsubmit = async event => {
    event.preventDefault();
    if (save.disabled) return;
    const name = nameField.value.trim();
    const parent = parentField.value || null;
    if (!name || /[\\/]/.test(name)) { error.textContent = "Название папки должно быть заполнено и не содержать косых черт"; return; }
    if ((parent && !folders.has(parent)) || (editing && (!folders.has(editing) || within(parent, editing)))) {
      error.textContent = "Папки изменились. Открой настройки снова.";
      return;
    }
    if ([...folders.values()].some(folder => folder.id !== editing && folder.parent === parent && folder.name.toLowerCase() === name.toLowerCase())) {
      error.textContent = "Папка с таким названием уже есть";
      return;
    }
    const folder = { id: editing || crypto.randomUUID(), name, parent };
    save.disabled = true;
    try {
      await hub.data.set(prefix + folder.id, folder);
      folders.set(folder.id, folder);
      refresh(folder.id);
      dialog.close();
    } catch (e) { error.textContent = e.message; }
    finally { save.disabled = false; }
  };
  document.getElementById("move-note").onclick = () => {
    const note = activeNote();
    if (!note) return;
    error.textContent = "";
    folderForm.hidden = true;
    moveForm.hidden = false;
    options(moveField, [["", "Без папки"], ...choices()], note.folderId || "");
    moveForm.onsubmit = event => {
      event.preventDefault();
      if (moveField.value && !folders.has(moveField.value)) {
        error.textContent = "Папка изменилась. Выбери её снова.";
        return;
      }
      moveNote(note.id, moveField.value || null);
      if (select.value) refresh(moveField.value || root);
      dialog.close();
    };
    dialog.showModal();
  };
}
