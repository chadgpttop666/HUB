import {iso,time} from "./metadata.js";
import { collectDrop } from "./note-import.js";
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

// Stage directories and notes in a single hub.data.batch, so a failed import
// never leaves behind a half-created hierarchy.
export function planFolders(vaultId, base) {
  if (currentVault()!==vaultId || (base && !validFolder(base))) throw new Error("Папка назначения изменилась");
  const pending = [], index = new Map();
  const key = (parent,name) => JSON.stringify([parent || null,name.normalize().toLocaleLowerCase()]);
  for (const folder of folders.values()) if (validFolder(folder.id)) index.set(key(folder.parent,folder.name),folder.id);
  function resolve(parts) {
    let parent = base;
    for (const name of parts) {
      const path = key(parent,name);
      if (!index.has(path)) {
        const id = crypto.randomUUID();
        pending.push({key:prefix+id, value:{id,vaultId,parent,name}});
        index.set(path,id);
      }
      parent = index.get(path);
    }
    return parent;
  }
  return {resolve,pending,commit:()=>pending.forEach(({key,value})=>assign(key,value))};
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

function grip() {
  const handle = icon("ellipsis-vertical");
  handle.className = "tree-note-grip";
  handle.title = "Перетащите в папку или в корень";
  return handle;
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
    ...projectActions(folder),
    ["Новая заметка", "file-text", () => api.makeNote(folder.id)],
    ["Новый холст", "layout-grid", () => api.makeBoard(folder.id)],
    ["Новая папка", "folder-plus", () => createFolder(folder.id)],
    null,
    ["Переименовать", "pencil", () => editFolder(folder, false)],
    ["Переместить", "arrow-right", () => openMoveDialog(folder, parent => saveFolder({ ...folder, parent }), true)],
    ["Удалить", "trash-2", () => api.trashFolder(folder), true],
  ];
}

const collator = new Intl.Collator("ru", { numeric: true });
const treeOrder = (a,b) => collator.compare(a.name || a.title || "", b.name || b.title || "");
// Keep the full order even when only one page of rows is mounted.
const pageSize = 120, pages = new Map(), orderByGroup = new Map();
let lastFilter, lastActive;
function showNote(group,id) {
  const pos = orderByGroup.get(group)?.indexOf(id) ?? -1;
  if (pos >= 0) pages.set(group, Math.floor(pos / pageSize));
}
const groupKey = group => `${orderPrefix}${currentVault()}/${group || "root"}`;
const groupOrder = group => {
  const saved = hub.data.peek(groupKey(group));
  return Array.isArray(saved) ? saved : [];
};
const root = document.getElementById("tree-root");
const hint = document.createElement("div");
hint.className = "tree-drag-hint hub-glass";
hint.hidden = true;
hint.append(document.createElement("strong"), document.createElement("span"));
document.body.append(hint);
let marked, hoverTimer, scrollFrame, pointer, position, nativeTarget;
const warn = issue => HubUI.toast(issue.message || String(issue), {tone:"warning",icon:"circle-alert"});

function clearMark() {
  clearTimeout(hoverTimer);
  marked?.removeAttribute("data-note-drop");
  marked = null;
}

function endDrag() {
  clearMark();
  cancelAnimationFrame(scrollFrame);
  scrollFrame = 0;
  position = null;
  pointer = null;
  tree.querySelector("[data-moving]")?.removeAttribute("data-moving");
  hint.hidden = true;
}

function destination(x,y,source) {
  const hit = document.elementFromPoint(x,y);
  const board=hit?.closest("#visual-board .visual-stage");
  if(board&&source&&!source.folder)return {row:board,canvas:true,x,y};
  const row = hit?.closest(".tree-row");
  if (row?.dataset.folder) {
    const folder = row.dataset.folder;
    if (!validFolder(folder) || (source?.folder && folderTrail(folder).some(f=>f.id===source.id))) return null;
    return {row,folder};
  }
  if (row?.dataset.note) {
    if (source?.id===row.dataset.note || source?.folder) return null;
    const folder = row.dataset.noteGroup || null;
    if (source && source.group===folder && !document.getElementById("search").value.trim()) {
      const rect = row.getBoundingClientRect();
      return {row,folder,order:y>rect.top+rect.height/2?"after":"before"};
    }
    return {row:tree.querySelector(`[data-folder="${CSS.escape(folder || "")}"]`) || root,folder};
  }
  if (root.contains(hit) || hit===tree) return {row:root,folder:null};
  if (!source && hit && !hit.closest("dialog")) {
    const folder = newNoteFolder();
    return {row:tree.querySelector(`[data-folder="${CSS.escape(folder || "")}"]`) || root,folder};
  }
  return null;
}

function updateDrag(x,y,source) {
  position = {x,y,source};
  const target = destination(x,y,source);
  const label = source ? source.title : "Импорт Markdown";
  if (marked!==target?.row) {
    clearMark();
    marked = target?.row;
    if (marked?.getAttribute("aria-expanded")==="false") {
      hoverTimer = setTimeout(()=>{
        if (!position || !validFolder(target.folder)) return;
        revealFolder(target.folder);
        api.treeChanged();
        updateDrag(position.x,position.y,position.source);
      },550);
    }
  }
  if (target) marked.dataset.noteDrop = target.order || "inside";
  if (source) tree.querySelector(`[data-${source.folder?"folder":"note"}="${CSS.escape(source.id)}"]`)?.setAttribute("data-moving","");
  hint.firstChild.textContent = label;
  hint.lastChild.textContent = !target ? "Сюда переместить нельзя" : target.canvas ? "Добавить на холст" : target.order ?
    (target.order==="after"?"После":"Перед")+" «"+target.row.querySelector("span").textContent+"»" :
    (source ? "Переместить" : "Добавить")+(target.folder ? " в «"+folderPath(target.folder)+"»" : " в корень хранилища");
  hint.hidden = false;
  hint.style.left = Math.max(0,Math.min(x+14,innerWidth-hint.offsetWidth-6))+"px";
  hint.style.top = (y+hint.offsetHeight+20<innerHeight ? y+14 : Math.max(0,y-hint.offsetHeight-12))+"px";
  if (!scrollFrame) scrollFrame=requestAnimationFrame(scrollTree);
  return target;
}

function scrollTree() {
  scrollFrame=0;
  if (!position) return;
  const {x,y,source} = position, box = tree.getBoundingClientRect();
  if (x<box.left || x>box.right || y<box.top || y>box.bottom) return;
  const old=tree.scrollTop;
  tree.scrollTop += y<box.top+28 ? -6 : y>box.bottom-28 ? 6 : 0;
  if (tree.scrollTop!==old) updateDrag(x,y,source);
}

async function relocate(source,target,undo=false) {
  if (!target || source.vault!==currentVault()) return;
  if(target.canvas){
    target.row.dispatchEvent(new CustomEvent("visual-drop",{bubbles:true,detail:{id:source.id,clientX:target.x,clientY:target.y}}));
    return;
  }
  const {folder,row,order} = target;
  if (folder && !validFolder(folder)) return;
  if (order) return moveNote(folder || "",source.id,row.dataset.note,order==="after");
  const previous = source.folder ? folderOf(source.id)?.parent : api.getNote(source.id)?.folderId;
  if ((previous || null)!==source.group || source.group===folder) return;
  if (source.folder) {
    if (!validFolder(source.id)) return;
    await saveFolder({...folderOf(source.id),parent:folder});
  } else await api.moveToFolder(source.id,folder);
  if (source.vault!==currentVault()) return;
  revealFolder(folder);
  selected = folder;
  document.getElementById("search").value="";
  api.changed();
  if (!source.folder && !tree.querySelector('[data-note="'+CSS.escape(source.id)+'"]')) {
    showNote(folder || "",source.id);
    api.treeChanged();
  }
  const moved = tree.querySelector(`[data-${source.folder?"folder":"note"}="${CSS.escape(source.id)}"]`);
  moved?.focus({preventScroll:true});
  moved?.scrollIntoView({block:"nearest"});
  moved?.setAttribute("data-arrived","");
  setTimeout(()=>moved?.removeAttribute("data-arrived"),700);
  if (undo) HubUI.toast("Перемещение отменено",{icon:"check"});
  else HubUI.toast(folder ? "Перемещено в «"+folderPath(folder)+"»" : "Перемещено в корень хранилища",{
    icon:"folder",action:"Отменить",timeout:4500,
    onAction:()=>void relocate({...source,group:folder},{folder:source.group},true).catch(warn)
  });
}

function bindDrops() {
  root.onclick = ()=>{ selected=null; api.treeChanged(); };
  // Pointer capture also works when the native WebView owns HTML file drops.
  tree.addEventListener("pointerdown",event=>{
    const row=event.target.closest(".tree-note,.tree-folder");
    if (!row || event.button!==0 || !event.isPrimary || (event.pointerType==="touch" && !event.target.closest(".tree-note-grip"))) return;
    const folder=!!row.dataset.folder, id=row.dataset.folder || row.dataset.note;
    pointer={id,folder,title:row.querySelector("span").textContent || "Без названия",vault:currentVault(),
      group:(folder ? folderOf(id).parent : row.dataset.noteGroup) || null, pid:event.pointerId,x:event.clientX,y:event.clientY};
  });
  document.addEventListener("pointermove",event=>{
    if (!pointer || pointer.pid!==event.pointerId) return;
    if (!pointer.active) {
      if (Math.hypot(event.clientX-pointer.x,event.clientY-pointer.y)<5) return;
      pointer.active=true;
      tree.setPointerCapture(event.pointerId);
    }
    event.preventDefault();
    updateDrag(event.clientX,event.clientY,pointer);
  });
  document.addEventListener("pointerup",event=>{
    if (!pointer || pointer.pid!==event.pointerId) return;
    const source=pointer, target=source.active && destination(event.clientX,event.clientY,source);
    endDrag();
    if (target) void relocate(source,target).catch(warn);
  });
  // Touch transfers implicit capture from the grip. Its loss bubbles through the tree.
  tree.addEventListener("lostpointercapture",event=>{
    if (event.target===tree && event.pointerId===pointer?.pid) endDrag();
  });
  document.addEventListener("pointercancel",endDrag);
  window.addEventListener("blur",endDrag);
  document.addEventListener("keydown",event=>{
    if (pointer && event.key==="Escape") { event.preventDefault(); event.stopPropagation(); endDrag(); }
  },true);
  const files = event=>Array.from(event.dataTransfer?.types || []).includes("Files");
  document.addEventListener("dragover",event=>{
    if (!files(event) || document.querySelector("dialog[open]")) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect="copy";
    updateDrag(event.clientX,event.clientY);
  },true);
  document.addEventListener("dragleave",event=>{ if (!event.relatedTarget && !pointer) endDrag(); },true);
  document.addEventListener("drop",event=>{
    if (!files(event) || document.querySelector("dialog[open]")) return;
    event.preventDefault();
    event.stopPropagation();
    const target=destination(event.clientX,event.clientY);
    endDrag();
    if (target) void api.importNotes(()=>collectDrop(event.dataTransfer),target.folder,currentVault()).catch(warn);
  },true);
  // Only the shell sees the original OS paths. Freeze the destination before disk I/O.
  hub.on("knowledge.drag",point=>{
    if (!point) { endDrag(); return; }
    if (!document.querySelector("dialog[open]")) updateDrag(point.x,point.y);
  });
  hub.on("knowledge.drop",({x,y,token})=>{
    const target=destination(x,y);
    nativeTarget=target && !document.querySelector("dialog[open]") ? {token,folder:target.folder,vault:currentVault()} : null;
    endDrag();
  });
  hub.on("knowledge.files",({token,entries})=>{
    if (!nativeTarget || nativeTarget.token!==token) return;
    const {folder,vault}=nativeTarget;
    nativeTarget=null;
    void api.importNotes(entries,folder,vault).catch(warn);
  });
  hub.on("app.visibility",visible=>{ if (!visible) { nativeTarget=null; endDrag(); } });
}

async function moveNote(group, id, target, after) {
  const ids = (orderByGroup.get(group) || []).filter(note => note !== id);
  const index = ids.indexOf(target);
  if (index < 0) return;
  ids.splice(index + Number(after), 0, id);
  await hub.data.set(groupKey(group), ids);
  pages.set(group, Math.floor(ids.indexOf(id)/pageSize));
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

export function renderTree(notes, files, search, settings={}, activeId) {
  if(settings.from||settings.to)notes=notes.filter(note=>{
    const d=iso(note[settings.field])?.slice(0,10);
    return d&&(!settings.from||d>=settings.from)&&(!settings.to||d<=settings.to);
  });
  const oldInput = tree.querySelector(".tree-edit input");
  if (editing && oldInput && document.activeElement === oldInput) {
    editing.name = oldInput.value;
    return;
  }
  const filter = JSON.stringify([currentVault(), search, settings]);
  if (filter !== lastFilter) pages.clear();
  lastFilter = filter;
  const reveal = activeId !== lastActive ? activeId : null;
  lastActive = activeId;
  orderByGroup.clear();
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
        const link = links.get(folder.id);
        if (link) {
          const status = {incubating:"Инкубация",projects:"Активный проект",archived:"Архив",done:"Завершён",someday:"Желание"}[link.state];
          if (status) {
            const badge = document.createElement("small");
            badge.textContent = " · " + status;
            name.append(badge);
            row.title = link.title + " · " + status;
            row.setAttribute("aria-label",folder.name+" · "+row.title);
          }
        }
        row.append(icon(opened ? "chevron-down" : "chevron-right"), icon("folder"), name);
        row.append(grip());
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
    const sortedNotes = [...(byFolder.get(parent) || [])].sort(settings.order ?
      (a,b)=>(time(b[settings.order])||-Infinity)-(time(a[settings.order])||-Infinity)||treeOrder(a,b) : (a, b) =>
      (rank.get(a.id) ?? rank.size) - (rank.get(b.id) ?? rank.size) || treeOrder(a, b));
    const group = parent || "";
    const ids = sortedNotes.map(n => n.id);
    orderByGroup.set(group, ids);
    if (reveal) showNote(group, reveal);
    const page = Math.min(pages.get(group) || 0, Math.max(0, Math.ceil(ids.length/pageSize)-1));
    const from = page * pageSize, end = Math.min(from + pageSize, ids.length);
    function control(next, label) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "tree-row";
      button.style.setProperty("--depth", Math.min(depth, 12));
      button.textContent = label;
      button.onclick = () => {
        pages.set(group, next);
        api.treeChanged();
        const focusId = ids[next * pageSize];
        tree.querySelector('[data-note="'+CSS.escape(focusId)+'"]')?.focus();
      };
      fragment.append(button);
    }
    if (from) control(page-1, "↑ Предыдущие " + pageSize);
    for (const note of sortedNotes.slice(from,end)) {
      const row = api.noteRow(note, depth);
      row.dataset.noteGroup = parent || "";
      row.title = "Перетащите в папку или в корень. Alt+↑ / Alt+↓ — изменить порядок.";
      row.append(grip());
      fragment.append(row);
    }
    if (end < ids.length) control(page+1, "Далее · " + (end+1) + "–" + Math.min(end+pageSize,ids.length) + " из " + ids.length);
    for (const file of [...(fileRows.get(parent) || [])].sort(treeOrder)) fragment.append(api.fileRow(file, depth));
  };
  renderChildren(null, 0);
  if (!fragment.childNodes.length && search) {
    const notice = document.createElement("p");
    notice.className = "tree-empty";
    notice.textContent = "Ничего не найдено";
    fragment.append(notice);
  }
  for (const group of pages.keys()) if (!orderByGroup.has(group)) pages.delete(group);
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
  bindDrops();
  tree.addEventListener("keydown", event => {
    const row = event.target.closest("[data-note][data-note-group]");
    if (!row || document.getElementById("search").value.trim() || !event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
    const down = event.key === "ArrowDown";
    const ids = orderByGroup.get(row.dataset.noteGroup) || [];
    const index = ids.indexOf(row.dataset.note);
    const adjacent = ids[index + (down ? 1 : -1)];
    if (index < 0 || !adjacent) return;
    event.preventDefault();
    void moveNote(row.dataset.noteGroup, row.dataset.note, adjacent, down).catch(issue =>
      HubUI.toast(issue.message, { tone: "warning", icon: "circle-alert" }));
  });
  document.getElementById("new-folder").onclick = () => createFolder();
}

let links = new Map();
export async function refreshProjects() {
  links = new Map((await hub.apps.materials()).map(link=>[link.folder,link]));
  api.treeChanged();
}

export function selectProjectFolder(id) {
  if (!validFolder(id)) throw Error("Папка не найдена");
  selected = id;
  revealFolder(id);
}

function projectActions(folder) {
  const link = links.get(folder.id);
  const action = (label,open,icon="folder") => [label,icon,()=>hub.apps.open("nine-lists",{open,id:link?.id || folder.id})];
  if (!link) return folderTrail(folder.id).some(f=>!f.parent && /^(\d+[. ]+\s*)?проекты$/iu.test(f.name) && f.id!==folder.id)
    ? [action("Активировать как проект","adopt")] : [];
  if (link.state==="projects") return [action("Открыть проект","project"),action("Вернуть в инкубацию","incubate","leaf")];
  if (link.state==="incubating") return [action("Активировать проект","activate"),action("Вернуть в Когда-нибудь потом","return"),action("Архивировать","archive","archive")];
  return [action("Активировать проект","activate")];
}
