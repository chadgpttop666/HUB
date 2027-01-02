import {visualBlocks,insertVisual,showBoard,flushVisual,releaseVisual,refreshVisual} from "./visual-bridge.js";
import {create,encode,board,remap} from "./visual-model.js";
import { h, render } from "preact";
import { readVersions, checkpoint } from "./note-history.js";
import { nodeData, noteIdFromPath, setGraphNotes, wikiTargets } from "./graph-gateway.js";
import { Compartment, EditorState, Prec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { syntaxHighlighting } from "@codemirror/language";
import { bodySetup } from "../src/components/Editor/extensions/bodySetup";
import { editorMarkdownSupport } from "../src/components/Editor/extensions/markdownConfig";
import { livePreviewExtension, invalidateWikiLinks } from "../src/components/Editor/extensions/livePreviewPlugin";
import { imageFocusExtension } from "../src/components/Editor/extensions/image/focus";
import { imageEmbedTheme } from "../src/components/Editor/extensions/image/theme";
import { aquilumEditorTheme, markdownStyles } from "../src/components/Editor/extensions/theme";
import { editorLinkExtension } from "../src/components/Editor/extensions/links";
import { tablesExtension } from "../src/components/Editor/extensions/tables";
import { setLanguage } from "../src/i18n";
import { frontmatterBlock } from "../src/components/Editor/extensions/frontmatterBlock";
import { isFrontmatterExpanded, setFrontmatterExpanded } from "../src/components/Editor/extensions/frontmatterUi";
import { frontmatterRange } from "../src/modules/docs/frontmatter";
import { noteStarterTemplate } from "../src/modules/templates/starter";
import { applyPlaceholders } from "../src/modules/templates/placeholders";
import { attachmentByTarget, attachmentTarget, attachmentUrl, deleteAttachment, downloadAttachment, forgetAttachmentUrls, isBook, isImage, listAttachments, readAttachment, saveAttachment } from "./attachments.js";
import { showImagePreview } from "./image-controls.js";
let reader;

import { excelBlocks, insertExcelBlock, openExcel } from "./excel-view.js";

import { toMarkdown, edited, time } from "./metadata.js";
import { question, decide, properties, treePreferences } from "./properties.js";
import { refreshProjects, selectProjectFolder, createFolder, planFolders, folderChoices, folderIsHidden, folderPath, folderTrail, initializeFolders, newNoteFolder, openMoveDialog, renderTree, reorderTreeNote, resetFolderSelection, revealFolder } from "./folders.js";
import { currentVault, initializeVaults, refreshVaults, selectVault, showVaultDialog, vaultAvailable, vaultChoices, vaultName, vaultOf } from "./vaults.js";
import { closeContextMenu, contextRow, openContextMenu } from "./context-menu.js";
import { graphData, configureDataview, notePath } from "./dataview-gateway.js";
import { dataviewTheme } from "../src/components/Editor/extensions/dataview";
import { findDataviewBlocks } from "../src/components/Editor/extensions/dataview/constructs";
import { evaluateDataviewQuery } from "../src/components/Editor/extensions/dataview/run";
import { dataviewDataReady } from "../src/components/Editor/extensions/dataview/prefetch";
import { markdownEditing, wireMarkdownHelp } from "./markdown-tools.js";
import "../src/styles/index.css";
import "./app.css";
import "./document-reader.css";

const { hub, HubUI } = window;
const element = id => document.getElementById(id);
const notes = new Map();
const trash = new Map();
const drafts = new Map();
const editorStates = new Map();
// Hidden iframes report zero dimensions. Capture nested scroll offsets while
// they still have layout, before the host asks for a suspension checkpoint.
const offsets=new WeakMap();
document.addEventListener("scroll",({target})=>{
  if(hub.visible&&target.clientHeight&&target.clientWidth)
    offsets.set(target,{top:target.scrollTop,left:target.scrollLeft});
},true);
const saves = new Map();
const saveDelay = 350;
const prefix = "notes/";
const trashPrefix = "trash/";
const demoBody = "Собирай материалы здесь и связывай заметки через `[[Название заметки]]`.\n\n## Коротко\n\n- **Факт** — основная мысль\n- *Источник* — откуда она взялась\n\n> Конспект можно связать с вопросом в «Повторении».";
const title = element("title");
const status = element("status");
new MutationObserver(() => {
  status.toggleAttribute("data-saved", status.textContent === "Сохранено");
}).observe(status, { childList: true });
const graphButton = element("graph-toggle");
const graphPanel = element("graph");
const graphCanvas = element("graph-canvas");
const graphOptions = element("graph-options");
const historyDialog = element("history-dialog");
const noteDate = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "short" });
const attachButton = element("attach");
const library = element("library");
let attachingTo = null;
let displayedAttachments;
const removingAttachments = new Set();
let queryTimer;
let listTimer;
let outlineTimer;
let graphCamera = null;
let GraphView;
let graphLoading;
let graphRevision = 0;
let graphTheme = 0;
let activeId = null;
let view = null;
let tabs = [];
const pdfTabs = new Map();
let activePdf = null, pdfView;
let filesInWorkspace = [];
const phoneEditor = window.matchMedia("(max-width: 600px), (max-width: 980px) and (pointer: coarse)");
const desktopInspector = window.matchMedia("(min-width: 930px)");
let inspector;
const readMode = new Compartment();
const workspace = document.querySelector(".knowledge");
let reading = localStorage.getItem("reading-mode") === "on";
const visits = [];
let visit = -1;
const modeExtensions = () => [
  EditorState.readOnly.of(reading),
  EditorView.editable.of(!reading),
  EditorView.contentAttributes.of({ "aria-readonly": String(reading) }),
  // Widgets can dispatch changes directly, even without a keyboard.
  ...(reading ? [EditorState.changeFilter.of(tr => !tr.docChanged)] : []),
];

function syncMode() {
  const mode = element("note-mode");
  title.readOnly = reading;
  workspace.toggleAttribute("data-reading", reading);
  mode.title = (reading ? "Редактировать" : "Только чтение") + " · Ctrl+E";
  mode.replaceChildren(icon(reading ? "pencil" : "book-open"), reading ? "Править" : "Читать");
  HubUI.icons(mode);
  updateControls();
}

function setMode(next) {
  if (next === reading) return;
  flushVisual();
  if (next) flushDrafts();
  reading = next;
  localStorage.setItem("reading-mode", next ? "on" : "off");
  if (view) view.dispatch({ effects: readMode.reconfigure(modeExtensions()), selection: view.state.selection });
  syncMode();
  if(view)void showBoard(view,visualApi(activeId));
  if (next) document.activeElement?.blur();
  else if (view&&!board(activeNote()?.body)) view.focus();
}

function trackVisit(id) {
  if (id && visits[visit] !== id) {
    visits.splice(visit + 1, Infinity, id);
    if (visits.length > 100) visits.shift();
    visit = visits.length - 1;
  }
  element("note-back").disabled = visit < 1;
  element("note-forward").disabled = visit >= visits.length - 1;
}

function navigate(step) {
  for (let i = visit + step; i >= 0 && i < visits.length; i += step) {
    if (!visibleInVault(getNote(visits[i]))) continue;
    visit = i;
    trackVisit();
    openNote(visits[i], { replace: true });
    break;
  }
}

function bindReading() {
  syncMode();
  trackVisit();
  element("note-mode").onclick = () => setMode(!reading);
  element("desk-files").onclick = event => {
    const hidden = workspace.toggleAttribute("data-hide-files");
    event.currentTarget.setAttribute("aria-expanded", String(!hidden));
  };
  element("local-full").onclick = () => { if (phoneEditor.matches) element("mobile-inspector").click(); showGraph(true); };
  element("note-back").onclick = () => navigate(-1);
  element("note-forward").onclick = () => navigate(1);
  document.addEventListener("keydown", event => {
    if (!view || element("note").hidden || document.querySelector("dialog[open]")) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "e") {
      event.preventDefault();
      event.stopPropagation();
      setMode(!reading);
    }
  }, true);
  const tools = document.querySelector(".keyboard-tools");
  tools.onpointerdown = event => { if (event.target.closest("button")) event.preventDefault(); };
  tools.onclick = event => {
    const action = event.target.closest("button");
    if (!action || reading || !view) return;
    if(action.dataset.drawing)return void insertDrawing(action.dataset.drawing).catch(showError);
    const mark = action.dataset.mark;
    if (!mark) { view.contentDOM.blur(); return; }
    const { from, to } = view.state.selection.main;
    const prefix = mark.endsWith(" ");
    const left = mark === "[]" ? "[[" : mark, right = mark === "[]" ? "]]" : prefix ? "" : mark;
    const start = prefix ? view.state.doc.lineAt(from).from : from;
    const end = prefix ? start : to;
    const insert = left + view.state.sliceDoc(start, end) + right;
    view.dispatch({ changes: { from: start, to: end, insert },
      selection: { anchor: from + left.length, head: to + left.length }, scrollIntoView: true, userEvent: "input" });
    view.focus();
  };
  let edge;
  workspace.addEventListener("touchstart", e => {
    edge = !e.target.closest(".tree-note-grip,.visual-app") && e.touches.length === 1 && phoneEditor.matches && graphPanel.hidden && !activePdf ? e.touches[0] : null;
  }, {passive:true});
  workspace.addEventListener("touchend", e => {
    if (!edge || !e.changedTouches.length) return;
    const start = edge, end = e.changedTouches[0];
    edge = null;
    const dx = end.clientX - start.clientX;
    if (Math.abs(dx) < 70 || Math.abs(dx) < Math.abs(end.clientY - start.clientY) * 2) return;
    if (workspace.hasAttribute("data-files-open")) { if (dx < 0) toggleFiles(false); return; }
    if (workspace.classList.contains("knowledge--inspect")) { if (dx > 0) element("mobile-inspector").click(); return; }
    if (start.clientX < 36 && dx > 0) toggleFiles(true);
    if (start.clientX > innerWidth - 36 && dx < 0) element("mobile-inspector").click();
  }, {passive:true});
}
let importing = false;
const pendingTrash = new Set();

setLanguage("ru");
HubUI.icons();
document.documentElement.classList.add("q-window-revealed");

function showError(error) {
  const message = error.message || String(error);
  if (status.closest("[hidden]")) HubUI.toast(message, { tone: "warning", icon: "circle-alert" });
  else status.textContent = message;
}

function activeNote() {
  return drafts.get(activeId) ?? notes.get(activeId);
}

function updateControls() {
  const job = saves.get(activeId);
  attachButton.disabled = reading || !activeId || attachingTo !== null;
  if (!graphPanel.hidden) return;
  if (job?.conflict) status.textContent = "Получена другая версия. Ctrl+S — сохранить открытый текст.";
  else if (job?.error) status.textContent = "Не удалось сохранить. Ctrl+S — повторить.";
  else if (job?.writing) status.textContent = "Сохраняется…";
  else if (shouldSave(activeId)) status.textContent = "Ожидает сохранения";
  else status.textContent = notes.has(activeId) ? "Сохранено" : "";

}

function sameContent(left, right) {
  return left?.createdAt===right?.createdAt && left?.dateSources?.created===right?.dateSources?.created && left?.title === right?.title && left?.body === right?.body && (left?.folderId ?? null) === (right?.folderId ?? null);
}

function shouldSave(id) {
  const note = drafts.get(id);
  return Boolean(note && !trash.get(id)?.purging && !trash.get(vaultOf(note))?.purging && !folderTrail(note.folderId).some(folder => trash.get(folder.id)?.purging));
}

function saveJob(id) {
  if (!saves.has(id)) saves.set(id, { timer: null, writing: false, error: false, conflict: false });
  return saves.get(id);
}

function stopTimer(job) {
  clearTimeout(job.timer);
  job.timer = null;
}

function scheduleSave(id) {
  if (!shouldSave(id)) return;
  const job = saveJob(id);
  stopTimer(job);
  if (job.conflict) return;
  job.error = false;
  job.timer = setTimeout(() => void persist(id), saveDelay);
}

function persist(id, explicit = false) {
  const job = saves.get(id);
  if (!job) return Promise.resolve();
  stopTimer(job);
  if (job.pending) return job.pending;
  if (!shouldSave(id) || (job.conflict && !explicit)) return Promise.resolve();
  job.pending = writeNote(id, job).finally(() => { job.pending = null; });
  return job.pending;
}

async function writeNote(id, job) {
  const draft = drafts.get(id);
  const now = Date.now();
  const note = edited(notes.get(id),draft,now);
  job.writing = true;
  job.error = false;
  job.conflict = false;
  const previous = notes.get(id);
  const forcedCheckpoint = job.forceCheckpoint;
  job.forceCheckpoint = false;
  if (activeId === id) updateControls();
  try {
    if(previous && !previous.dateSources && note.dateSources){
      // Lazy upgrade. The original and the edit share the storage transaction.
      await hub.data.batch([
        {key:"versions/"+id+"/"+now+"-"+crypto.randomUUID(),value:{...previous,time:now}},
        {key:prefix+id,value:note}
      ]);
    }else{
      await checkpoint(hub.data, previous, forcedCheckpoint)
        .catch(error => console.warn("Не удалось запомнить предыдущую версию заметки", error));
      await hub.data.set(prefix + id, note);
    }
    if (!job.conflict) {
      notes.set(id, note);
      if (!graphPanel.hidden) renderGraph();
      const current = drafts.get(id);
      if (sameContent(current, note)) drafts.delete(id);
      else if (current && current.createdAt === undefined) drafts.set(id, { ...current, createdAt: note.createdAt });
      if (!previous) renderCard(availableNotes());
      refreshQueries();
    }
  } catch {
    job.error = true;
  } finally {
    job.writing = false;
    if (!job.timer && !job.error && drafts.get(id) !== draft) scheduleSave(id);
    if (activeId === id) updateControls();
  }
}

function flushDrafts() {
  flushVisual();
  for (const id of drafts.keys()) void persist(id);
}

async function saveBeforeLock() {
  flushVisual();
  const results = await Promise.allSettled([...drafts.keys()].map(async id => {
    const job = saveJob(id);
    stopTimer(job);
    // Введённый во время предыдущей записи текст ещё остаётся в drafts.
    if (job.pending) await job.pending;
    if (!shouldSave(id)) return;
    await persist(id);
    if (!shouldSave(id)) return;
    if (!job.conflict) throw new Error("Черновик не сохранился");
    // Удалённая версия уже сменилась. Оставляем черновик отдельной заметкой.
    const copy = crypto.randomUUID(), now = Date.now();
    const draft = drafts.get(id);
    await hub.data.set(prefix + copy, {
      ...draft, id: copy, title: `${noteName(draft)} — черновик`.slice(0, title.maxLength),
      createdAt: now, updatedAt: now, dateSources:{created:"confirmed",modified:"confirmed"},
    });
  }));
  if (results.some(result => result.status === "rejected")) throw new Error("Не все заметки сохранились");
}

function findNote(target) {
  const direct = getNote(target);
  if (visibleInVault(direct)) return direct;
  const name = target.split("#")[0].replace(/\.md$/i, "").trim().toLocaleLowerCase();
  const all = availableNotes();
  if (name.includes("/")) return all.find(note => notePath(note).replace(/\.md$/i, "").toLocaleLowerCase() === name.replace(/^\//, ""));
  return all.find(note => note.title.trim().toLocaleLowerCase() === name);
}

const getNote = id => drafts.get(id) ?? notes.get(id);
const isHidden = note => !note || trash.has(note.id) || !vaultAvailable(vaultOf(note)) || folderIsHidden(note.folderId);
const visibleInVault = note => !isHidden(note) && vaultOf(note) === currentVault();
const shared = row => row && !row.hidden && !row.private && !row.archived && !row.deleted &&
  !row.deletedAt && !row.trashedAt && !row.purging && !row.purged && !row.conflict;
function graphVisible(note) {
  if (!visibleInVault(note) || !shared(note) || !shared(vaultChoices().find(v=>v.id===currentVault()))) return false;
  const trail=folderTrail(note.folderId);
  return (!note.folderId || (trail.length && !trail[0].parent)) && trail.every(f=>shared(f) && vaultOf(f)===currentVault());
}
const availableNotes = () => [...new Map([...notes, ...drafts]).values()].filter(visibleInVault);
const noteName = note => note.title.trim() || "Без названия";

function icon(name) {
  const node = document.createElement("i");
  node.dataset.icon = name;
  return node;
}

function button(text, onClick) {
  const node = document.createElement("button");
  node.type = "button";
  node.textContent = text;
  node.onclick = onClick;
  return node;
}

function navButton(note) {
  return button(noteName(note), () => openNote(note.id));
}

function treeNote(note, depth) {
  const row = button("", event => {
    toggleFiles(false);
    openNote(note.id, { replace: !event.ctrlKey && !event.metaKey });
  });
  row.className = "tree-row tree-note";
  row.style.setProperty("--depth", Math.min(depth, 12));
  row.dataset.note = note.id;
  const label = document.createElement("span");
  label.textContent = noteName(note);
  row.append(icon(board(note.body)?"layout-grid":"file-text"), label);
  if (note.id === activeId) row.setAttribute("aria-current", "true");
  contextRow(row, event => openContextMenu(event, noteActions(getNote(note.id))));
  return row;
}

function treeFile(file, depth) {
  const row = button("", () => void openAttachment(file).catch(showError));
  row.className = "tree-row tree-file";
  row.style.setProperty("--depth", Math.min(depth, 12));
  const name = document.createElement("span");
  name.textContent = file.name;
  row.title = file.name;
  const kind = document.createElement("small");
  kind.textContent = file.name.includes(".") ? file.name.split(".").at(-1).slice(0, 8).toUpperCase() : "";
  row.append(icon(isImage(file) ? "image" : "file-text"), name, kind);
  contextRow(row, event => openContextMenu(event, [
    ["Открыть", "file-text", () => openAttachment(file)],
    ["Открыть заметку", "notebook-pen", () => openNote(file.noteId)],
    ["Скачать файл", "download", () => downloadAttachment(file)],
    ["Удалить вложение", "trash-2", () => removeAttachmentFromNote(file.noteId, file), true],
  ]));
  return row;
}

let treeSettings={};
function renderLists() {
  clearTimeout(listTimer);
  const query = element("search").value.trim().toLocaleLowerCase();
  const all = availableNotes();
  renderTree(all, filesInWorkspace, query, treeSettings, activeId);
  renderBacklinks(all);
  renderCard(all);
  renderTabs();
}

// Keep the expensive Markdown parse per note revision. Never retain a closed vault.
const linkCache = new WeakMap();
function noteTargets(note) {
  if (!note || !note.body.includes("[[")) return [];
  let cache = linkCache.get(note);
  if (cache?.body !== note.body) {
    cache = { body: note.body, targets: [...wikiTargets(note.body)] };
    linkCache.set(note, cache);
  }
  return cache.targets;
}

let linkRevision=0;
async function renderBacklinks(all) {
  all=all.filter(graphVisible);
  const note = activeNote();
  const revision=++linkRevision;
  let inbound=[],linked=[];
  element("backlinks").replaceChildren();
  element("outgoing").replaceChildren();
  element("local-map").hidden=true;
  const index=note?all.findIndex(n=>n.id===activeId):-1;
  if(index>=0&&all.some(n=>n.body.includes("[["))){
    try {
      const result=await graphData(all.map(n=>nodeData(n,notePath(n),noteTargets(n))),index);
      if(revision!==linkRevision||note!==activeNote())return;
      inbound=result.incoming.map(i=>all[i]);
      linked=result.outgoing.map(i=>all[i]);
    } catch(error){ if(revision!==linkRevision)return; showError(error); }
  }
  element("backlinks").replaceChildren(...inbound.map(n => {
    const result = navButton(n);
    const line = n.body.split("\n").find(t => t.includes("[[") && t.includes(note?.title)) || "";
    const snippet = document.createElement("small");
    snippet.textContent = line.replaceAll("[[", "").replaceAll("]]", "").slice(0, 115);
    result.append(snippet);
    return result;
  }));
  element("outgoing").replaceChildren(...linked.map(navButton));
  const neighbors = [...new Set([...inbound, ...linked])].slice(0, 6);
  element("local-map").hidden = !note || !neighbors.length;
  const map = element("local-nodes");
  map.replaceChildren();
  if (!note || !neighbors.length) return;
  for (const [i, other] of [...neighbors, note].entries()) {
    const center = other === note;
    const angle = 2 * Math.PI * i / neighbors.length - 0.9;
    const node = center ? document.createElement("strong") : navButton(other);
    if (center) node.textContent = noteName(note);
    else {
      const spoke = document.createElement("i");
      spoke.style.transform = "rotate(" + angle + "rad)";
      map.append(spoke);
      node.style.left = 50 + 34 * Math.cos(angle) + "%";
      node.style.top = 50 + 34 * Math.sin(angle) + "%";
    }
    node.title = noteName(other);
    map.append(node);
  }
}

let lastCardCount;
function renderCard(all) {
  const count = all.filter(note => notes.has(note.id)).length;
  if (count === lastCardCount) return;
  lastCardCount = count;
  hub.today.set({ main: count ? `Заметок: ${count}` : "Заметок пока нет", action: { label: "Открыть", open: "note-list" } });
}

function renderOutline() {
  clearTimeout(outlineTimer);
  const panel = element("outline");
  panel.replaceChildren();
  if (!view) return;
  const body = view.state.doc.toString();
  editorMarkdownSupport.language.parser.parse(body).iterate({
    enter(node) {
      if (!/^(?:ATX|Setext)Heading[1-6]$/.test(node.name)) return;
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = body.slice(node.from, node.to).split("\n")[0].replace(/^#+\s*|\s+#+$/g, "");
      if (!button.textContent) return;
      button.dataset.level = node.name.at(-1);
      const offset = node.from;
      button.addEventListener("click", () => {
        view.dispatch({ selection: { anchor: offset }, scrollIntoView: true });
        view.focus();
      });
      panel.append(button);
    },
  });
  element("outline-panel").hidden = !panel.hasChildNodes();
}

function updateDraft(body) {
  const current = activeNote();
  if (!current) return;
  if (body !== current.body) {
    clearTimeout(outlineTimer);
    outlineTimer = setTimeout(renderOutline, 120);
  }
  queueDraft({ ...current, title: title.value, body });
  clearTimeout(listTimer);
  listTimer = setTimeout(() => element("search").value.trim() ? renderLists() : renderBacklinks(availableNotes()), 240);
}

function queueDraft(draft) {
  const { id } = draft;
  const titleChanged = getNote(id)?.title !== draft.title;
  if (!saves.get(id)?.writing && sameContent(notes.get(id), draft)) {
    drafts.delete(id);
    const job = saves.get(id);
    if (job) stopTimer(job);
    saves.delete(id);
  } else {
    drafts.set(id, draft);
    scheduleSave(id);
  }
  if (element("search").value.trim()) {
    clearTimeout(listTimer);
    listTimer = setTimeout(renderLists, 180);
  } else if (titleChanged) {
    reorderTreeNote(draft, getNote, noteName(draft));
    renderTabs();
    clearTimeout(listTimer);
    listTimer = setTimeout(() => renderBacklinks(availableNotes()), 180);
  }
  refreshQueries();
  updateControls();
}

function renderGraph() {
  if (!GraphView) {
    graphLoading ??= import("../src/components/Graph/GraphView").then(module => {
      GraphView = module.GraphView;
      if (!graphPanel.hidden) renderGraph();
    }).catch(showError).finally(() => { graphLoading = null; });
    return;
  }
  setGraphNotes(availableNotes().filter(graphVisible)
    .map(note => ({ ...note, targets:noteTargets(note), folder: folderPath(note.folderId) })));
  render(h(GraphView, {
    key: graphTheme,
    workspacePath: "knowledge",
    indexRevision: ++graphRevision,
    inactive: false,
    sessionReady: true,
    readCamera: () => graphCamera,
    onCameraChange: camera => { graphCamera = camera; },
    onOpenNote: path => {
      const id = noteIdFromPath(path);
      if (id) openNote(id);
    },
  }), graphCanvas);
}

function showGraph(open) {
  if (open && activePdf) { hidePdf(); renderTabs(); }
  if (graphPanel.hidden === !open) return;
  graphButton.setAttribute("aria-pressed", String(open));
  element("mobile-graph").setAttribute("aria-pressed", String(open));
  graphPanel.hidden = !open;
  element("note").hidden = open || activeId === null;
  element("empty").hidden = open || activeId !== null;
  element("document-toolbar").hidden = open || activeId === null;
  if (open) {
    flushDrafts();
    renderGraph();
  } else {
    render(null, graphCanvas);
    graphOptions.setAttribute("aria-expanded", "false");
    updateControls();
  }
}

const tabKey = () => `workspace-tabs/${currentVault()}`;

function renderTabs() {
  tabs = tabs.filter(id => visibleInVault(getNote(id)));
  const bar = element("note-tabs");
  bar.setAttribute("role", tabs.length || pdfTabs.size ? "tablist" : "group");
  bar.replaceChildren(...tabs.map(id => {
    const note = getNote(id);
    const group = document.createElement("div");
    group.className = "workspace-tab";
    const tab = button(noteName(note), () => { toggleTabs(false); openNote(id); });
    tab.id = `tab-${id}`;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-controls", "note");
    tab.setAttribute("aria-selected", String(!activePdf && activeId === id));
    tab.title = notePath(note);
    tab.prepend(icon(board(note.body)?"layout-grid":"file-text"));
    contextRow(tab, event => openContextMenu(event, noteActions(note)));
    const close = button("", () => closeTab(id));
    close.className = "tab-close";
    close.setAttribute("aria-label", `Закрыть вкладку «${noteName(note)}»`);
    close.append(icon("x"));
    group.append(tab, close);
    return group;
  }));
  for (const [id, file] of pdfTabs) {
    const group = document.createElement("div");
    group.className = "workspace-tab";
    const tab = button(file.name, () => { toggleTabs(false); showPdf(id); });
    tab.id = `pdf-tab-${id}`;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-controls", "pdf-document");
    tab.setAttribute("aria-selected", String(activePdf === id));
    tab.title = file.name;
    tab.prepend(icon("file-text"));
    const close = button("", () => {
      pdfTabs.delete(id);
      if (activePdf === id) hidePdf();
      renderTabs();
      (activeId ? element(`tab-${activeId}`) : element("tab-new"))?.focus();
    });
    close.className = "tab-close";
    close.setAttribute("aria-label", `Закрыть вкладку «${file.name}»`);
    close.append(icon("x"));
    group.append(tab, close);
    bar.append(group);
  }
  if (!tabs.length && !pdfTabs.size) {
    const home = document.createElement("span");
    home.className = "workspace-start";
    home.textContent = vaultName();
    bar.append(home);
  }
  bar.onkeydown = event => {
    const current = event.target.closest('[role="tab"]');
    if (!current || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const items = [...bar.querySelectorAll('[role="tab"]')];
    const position = items.indexOf(current);
    const index = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
      : (position + (event.key === "ArrowLeft" ? -1 : 1) + items.length) % items.length;
    const id = items[index].id;
    items[index].click();
    element(id)?.focus();
  };
  const active = getNote(activeId);
  element("note-path").textContent = active ? [vaultName(), folderPath(active.folderId), noteName(active)].filter(Boolean).join(" / ") : "";
  element("note").setAttribute("aria-labelledby", active ? `tab-${active.id}` : "");
  HubUI.icons(bar);
  element("mobile-tab-count").textContent = tabs.length + pdfTabs.size || "";
  const selectedTab = activePdf ? element(`pdf-tab-${activePdf}`) : active && element(`tab-${active.id}`);
  selectedTab?.scrollIntoView({ block: "nearest", inline: "nearest" });
  const saved = JSON.stringify({ ids: tabs, active: activeId });
  if (localStorage.getItem(tabKey()) !== saved) localStorage.setItem(tabKey(), saved);
}

function hidePdf() {
  if (!activePdf) return;
  pdfView?.destroy();
  pdfView = undefined;
  activePdf = null;
  element("pdf-document").hidden = true;
  document.querySelector(".knowledge").classList.remove("knowledge--pdf");
  element("note").hidden = !activeId;
  element("document-toolbar").hidden = !activeId;
  element("empty").hidden = Boolean(activeId);
}

function showPdf(id) {
  const file = pdfTabs.get(id);
  if (!file || activePdf === id) return;
  flushDrafts();
  hidePdf();
  showGraph(false);
  activePdf = id;
  toggleFiles(false);
  for (const id of ["note", "document-toolbar", "empty"]) element(id).hidden = true;
  const panel = element("pdf-document");
  panel.hidden = false;
  panel.setAttribute("aria-labelledby", `pdf-tab-${id}`);
  document.querySelector(".knowledge").classList.add("knowledge--pdf");
  renderTabs();
  void import("./pdf-reader.js").then(({openPdf})=>{
    if(activePdf===id&&!pdfView)pdfView=openPdf(file,panel);
  }).catch(showError);
}

function closeTab(id) {
  const index = tabs.indexOf(id);
  tabs = tabs.filter(value => value !== id);
  void persist(id);
  if (activeId === id) {
    closeNote();
    const next = tabs[Math.min(index, tabs.length - 1)];
    if (visibleInVault(getNote(next))) openNote(next);
  }
  renderLists();
}

function workspaceChanged(options) {
  if (options?.sameVault) { renderNoteIndex(); return; }
  visits.length = 0; visit = -1; trackVisit();
  hidePdf();
  pdfTabs.clear();
  closeContextMenu();
  flushDrafts();
  closeNote();
  showGraph(false);
  resetFolderSelection();
  element("search").value = "";
  let saved;
  try { saved = JSON.parse(localStorage.getItem(tabKey())); } catch { saved = null; }
  tabs = Array.isArray(saved?.ids) ? [...new Set(saved.ids)].filter(id => visibleInVault(getNote(id))) : [];
  const id = tabs.includes(saved?.active) ? saved.active : tabs.at(-1);
  if (id) openNote(id);
  else renderNoteIndex();
  if (library.open) void renderLibrary();
}

function openWiki(target) {
  const file = attachmentByTarget(target);
  if (file && visibleInVault(getNote(file.noteId))) { void openAttachment(file).catch(showError); return; }
  const linked = findNote(target);
  if (linked) openNote(linked.id);
  else status.textContent = "Заметка по этой ссылке пока отсутствует.";
}

function refreshQueries() {
  clearTimeout(queryTimer);
  const editor = view, id = activeId;
  if (!editor) return;
  queryTimer = setTimeout(async () => {
    if (view !== editor) return;
    const queries = [...new Set(findDataviewBlocks(editor.state).map(block => block.query).filter(Boolean))];
    if (!queries.length) return;
    await Promise.all(queries.map(query => evaluateDataviewQuery("knowledge", id, query)));
    if (view === editor) editor.dispatch({ effects: dataviewDataReady.of(null) });
  }, 200);
}

function toggleQueryTask(target, line) {
  if (reading) return;
  const note = findNote(target);
  if (!note) throw new Error("Заметка с задачей отсутствует");
  const lines = note.body.split("\n");
  const before = lines[line - 1];
  const after = before?.replace(/^(\s*(?:[-+*]|\d+[.)])\s+\[)([^\]])(?=\])/, (_, start, mark) => start + (mark === " " ? "x" : " "));
  if (after === before) throw new Error("Задача уже изменилась");
  lines[line - 1] = after;
  const body = lines.join("\n");
  if (note.id === activeId && view) {
    const editorLine = view.state.doc.line(line);
    view.dispatch({ changes: { from: editorLine.from, to: editorLine.to, insert: after } });
  } else queueDraft({ ...note, body });
}

function showExternalUrl() {
  status.textContent = "Внешняя ссылка доступна в тексте заметки.";
}

function openNote(id, { external = false, replace = false } = {}) {
  if(activeId&&activeId!==id)flushVisual();
  const note = getNote(id);
  if (isHidden(note) || pendingTrash.has(id)) {
    status.textContent = "Заметка отсутствует или ещё не синхронизировалась.";
    return;
  }
  if (vaultOf(note) !== currentVault() && !selectVault(vaultOf(note))) return;
  if (activePdf) { hidePdf(); renderTabs(); }
  if (!external) {
    showGraph(false);
    if (phoneEditor.matches && workspace.classList.contains("knowledge--inspect")) element("mobile-inspector").click();
    trackVisit(id);
  }
  if (!tabs.includes(id)) {
    const position = tabs.indexOf(activeId);
    if (replace && position >= 0) tabs.splice(position, 1, id);
    else tabs.push(id);
  }
  if (id === activeId && view && title.value === note.title && view.state.doc.toString() === note.body) {
    updateControls();
    return;
  }
  releaseVisual();
  if (view && activeId !== id) {
    editorStates.set(activeId, view.state);
    void persist(activeId);
  }
  activeId = id;
  revealFolder(note.folderId);
  title.value = note.title;
  element("empty").hidden = true;
  element("note").hidden = !graphPanel.hidden;
  element("document-toolbar").hidden = !graphPanel.hidden;
  status.textContent = "";
  view?.destroy();
  const previous = editorStates.get(id);
  editorStates.delete(id);
  view = new EditorView({
    parent: element("editor"),
    state: previous?.doc.toString() === note.body ? previous : EditorState.create({
      doc: note.body,
      extensions: [
        readMode.of(modeExtensions()),
        Prec.highest(EditorView.domEventHandlers({
          paste(event) {
            if (reading) return false;
            const clipboard = event.clipboardData;
            const direct = Array.from(clipboard?.files || []);
            const files = direct.length ? direct : Array.from(clipboard?.items || [])
              .filter(item => item.kind === "file").map(item => item.getAsFile()).filter(Boolean);
            if (!files.length) return false;
            event.preventDefault();
            void attachFiles(files).catch(showError);
            return true;
          },
          keydown(event, editor) {
            if (reading) return false;
            if (!["Delete", "Backspace"].includes(event.key)) return false;
            const button = editor.dom.querySelector('.q-md-image[data-selected="true"] [data-remove-image]');
            if (!button) return false;
            event.preventDefault();
            button.click();
            return true;
          },
        })),
        bodySetup, editorMarkdownSupport, markdownEditing, syntaxHighlighting(markdownStyles), tablesExtension, frontmatterBlock,
        visualBlocks(visualApi(id)),
        excelBlocks(file => file?.noteId === id ? file : undefined),
        aquilumEditorTheme, dataviewTheme, imageFocusExtension, imageEmbedTheme, EditorView.lineWrapping,
        livePreviewExtension({
          workspacePath: "knowledge",
          notePath: () => id,
          resolveWikiLinks: async targets => ({ paths: targets.map(target => findNote(target)?.id ?? (attachmentByTarget(target) ? target : null)), complete: true }),
          onOpenWikiLink: openWiki,
          onOpenExternalUrl: showExternalUrl,
          onReadBook: ({ bookFile }) => {
            const file = attachmentByTarget(bookFile);
            if (file && visibleInVault(getNote(file.noteId))) void openAttachment(file).catch(showError);
            else status.textContent = "Прикрепи файл книги к заметке.";
          },
        }),
        editorLinkExtension(openWiki, showExternalUrl, false),
        EditorView.contentAttributes.of({ "aria-label": "Текст заметки" }),
        EditorView.updateListener.of(update => {
          if (update.docChanged) updateDraft(update.state.doc.toString());
        }),
      ],
    }),
  });
  if (view.state.readOnly !== reading) view.dispatch({ effects: readMode.reconfigure(modeExtensions()), selection: view.state.selection });
  void showBoard(view,visualApi(id));
  renderLists();
  renderOutline();
  updateControls();
  refreshQueries();
}

function closeNote() {
  flushVisual();releaseVisual();
  if (activeId && view) editorStates.set(activeId, view.state);
  view?.destroy();
  view = null;
  activeId = null;
  reader?.closeReader();
  forgetAttachmentUrls();
  if (historyDialog.open) historyDialog.close();
  element("outline-panel").hidden = true;
  element("note").hidden = true;
  element("document-toolbar").hidden = true;
  element("empty").hidden = Boolean(activePdf) || !graphPanel.hidden;
  updateControls();
}

function renderNoteIndex() {
  refreshVisual();
  if (activeId && !visibleInVault(getNote(activeId))) closeTab(activeId);
  renderLists();
  if (!graphPanel.hidden) renderGraph();
  view?.dispatch({ effects: invalidateWikiLinks.of(undefined) });
  refreshQueries();
}

function receiveTrashChanges(changes, { source }) {
  if (source !== "external") return;
  for (const { key, value, deleted } of changes) {
    const id = key.slice(trashPrefix.length);
    if (deleted) trash.delete(id);
    else if (value?.id === id && typeof value.trashedAt === "string") trash.set(id, value);
  }
  refreshVaults();
  renderNoteIndex();
}

async function flushNote(id) {
  if (saves.get(id)?.pending) await saves.get(id).pending;
  if (drafts.has(id)) await persist(id);
  if (drafts.has(id)) throw new Error("Дождись сохранения заметки и повтори действие");
}

async function trashEntry(id, marker, members) {
  if (pendingTrash.has(id) || trash.has(id)) return;
  pendingTrash.add(id);
  const previous = activeId;
  if (members.includes(activeId)) closeNote();
  try {
    await Promise.all(members.map(flushNote));
    await hub.data.set(trashPrefix + id, marker);
    trash.set(id, marker);
    if (marker.kind === "vault") refreshVaults();
    if (!activeId) {
      const next = tabs.find(id => visibleInVault(getNote(id)));
      if (next) openNote(next);
    }
    for (const noteId of members) editorStates.delete(noteId);
    renderNoteIndex();
    HubUI.toast(marker.kind === "vault" ? "Хранилище перемещено в мусор" : marker.kind === "folder" ? "Папка перемещена в мусор" : "Заметка перемещена в мусор", { icon: "trash-2" });
  } catch (error) {
    pendingTrash.delete(id);
    if (!activeId && visibleInVault(getNote(previous))) openNote(previous);
    throw error;
  } finally {
    pendingTrash.delete(id);
  }
}

function trashNote(id) {
  const note = getNote(id);
  if (!visibleInVault(note)) return;
  if (attachingTo === id) throw new Error("Дождись сохранения вложений");
  return trashEntry(id, { id, title: note.title, vaultId: vaultOf(note), trashedAt: new Date().toISOString() }, [id]);
}

function trashFolder(folder) {
  if (attachingTo || importing) throw new Error("Дождись сохранения файлов");
  const members = availableNotes().filter(note => folderTrail(note.folderId).some(parent => parent.id === folder.id));
  return trashEntry(folder.id, { id: folder.id, kind: "folder", title: folder.name, vaultId: vaultOf(folder),
    trashedAt: new Date().toISOString() }, members.map(note => note.id));
}

function receiveChanges(changes, { source }) {
  if (source !== "external") return;
  if(changes.some(c=>c.key===prefix+activeId))flushVisual();
  for (const change of changes) {
    const id = change.key.slice(prefix.length);
    if (change.deleted) notes.delete(id);
    else if (change.value?.id === id) notes.set(id, change.value);
    if (drafts.has(id)) {
      if (sameContent(notes.get(id), drafts.get(id))) {
        drafts.delete(id);
        const job = saves.get(id);
        if (job) stopTimer(job);
        saves.delete(id);
      } else {
        const job = saveJob(id);
        stopTimer(job);
        job.conflict = true;
      }
      if (id === activeId) updateControls();
      continue;
    }
    editorStates.delete(id);
    if (id !== activeId) continue;
    if (change.deleted) closeTab(id);
    else openNote(id, { external: true });
  }
  renderNoteIndex();
}

const locationsKey = "note-locations";

function openLocations() {
  const dialog = element("note-locations"), form = element("locations-form");
  const saved = hub.data.peek(locationsKey) || {};
  element("locations-error").textContent = "";
  for (const kind of ["manual", "incoming"]) {
    const vault = form.elements[kind + "Vault"], folder = form.elements[kind + "Folder"];
    vault.replaceChildren(new Option(kind === "manual" ? "Текущее хранилище" : "Личное, если доступно", ""),
      ...vaultChoices().map(item => new Option(item.name, item.id)));
    vault.value = vaultAvailable(saved[kind]?.vaultId) ? saved[kind].vaultId : "";
    const renderFolders = () => {
      folder.replaceChildren(new Option("В корне", ""), ...(vault.value ? folderChoices(undefined, vault.value)
        .map(([id, name]) => new Option(name, id)) : []));
      folder.disabled = !vault.value;
    };
    vault.onchange = renderFolders;
    renderFolders();
    folder.value = saved[kind]?.folderId || "";
    if (folder.selectedIndex < 0) folder.value = "";
  }
  form.onsubmit = async event => {
    event.preventDefault();
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      const locations = Object.fromEntries(["manual", "incoming"].map(kind => [kind, {
        vaultId: form.elements[kind + "Vault"].value, folderId: form.elements[kind + "Folder"].value || null,
      }]));
      await hub.data.set(locationsKey, locations);
      dialog.close();
    } catch (error) { element("locations-error").textContent = error.message; }
    finally { button.disabled = false; }
  };
  dialog.showModal();
}

async function deleteVault() {
  const id = currentVault(), name = vaultName();
  if (vaultChoices().length < 2) throw new Error("Сначала добавь другое хранилище");
  if (attachingTo || importing) throw new Error("Дождись сохранения файлов");
  if (!confirm(`Переместить хранилище «${name}» со всеми заметками в Мусор?`)) return;
  await trashEntry(id, { id, kind: "vault", title: name, vaultId: id, trashedAt: new Date().toISOString() },
    [...new Set([...notes.keys(), ...drafts.keys()])].filter(noteId => vaultOf(getNote(noteId)) === id));
}

function visualApi(id){
  // Resolve by stable ID on every refresh. Never copy a linked note's body into a card.
  const allowed=graphVisible;
  const active=()=>activeId===id&&visibleInVault(getNote(id));
  return {
    active,key:id,save:()=>persist(id),copy:copyPath,
    note:ref=>active()&&ref!==id&&allowed(getNote(ref))?getNote(ref):null,
    notes:()=>availableNotes().filter(n=>n.id!==id&&allowed(n)),
    open:target=>{if(active()&&allowed(getNote(target)))openNote(target);},
    make(name,body){
      if(!active()||reading)throw Error("Холст закрыт");
      const ref=crypto.randomUUID();
      queueDraft({id:ref,title:name.slice(0,160),body,vaultId:currentVault(),folderId:getNote(id).folderId,
        createdAt:Date.now(),dateSources:{created:"confirmed",modified:"confirmed"}});
      renderLists();void persist(ref);return ref;
    },
    images:async()=>(await listAttachments()).filter(f=>isImage(f)&&allowed(getNote(f.noteId)))
      .map(f=>({name:f.name,target:attachmentTarget(f)})),
    async image(target){
      const f=attachmentByTarget(target);
      if(!active()||!f||!allowed(getNote(f.noteId)))return "";
      return attachmentUrl("knowledge",target);
    },
    async attach(){
      const [file]=await hub.files.pick({accept:"image/png,image/jpeg,image/webp,image/gif"});
      if(!file||!active()||reading)return;
      if(file.size>128*1024*1024||!isImage(file))throw Error("Выберите изображение до 128 МБ");
      if(attachingTo)throw Error("Дождитесь сохранения вложения");
      attachingTo=id;
      try{return attachmentTarget(await saveAttachment(id,file));}
      finally{attachingTo=null;updateControls();}
    }
  };
}
function makeBoard(folderId=newNoteFolder()){
  makeNote("Новый холст",encode(create("canvas")),folderId);
  title.select();
}
function insertDrawing(kind){
  if(view&&!reading)return insertVisual(view,visualApi(activeId),kind);
}
const visualItems=()=>[["Схема","share-2",()=>insertDrawing("diagram")],
  ["Майнд-карта","brain",()=>insertDrawing("map")]];


function makeNote(titleText = "", body = "", folderId) {
  if (folderId === undefined) {
    const target = hub.data.peek(locationsKey)?.manual;
    if (target?.vaultId && selectVault(target.vaultId)) {
      folderId = folderChoices().some(([id]) => id === target.folderId) ? target.folderId : null;
    } else folderId = newNoteFolder();
  }
  const id = crypto.randomUUID();
  drafts.set(id, { id, title: titleText, body, folderId, vaultId: currentVault(), createdAt: Date.now(),
    dateSources:{created:"confirmed",modified:"confirmed"} });
  toggleFiles(false);
  toggleTabs(false);
  openNote(id);
  setMode(false);
  scheduleSave(id);
  title.focus();
  return id;
}

function toggleFiles(open) {
  const visible = phoneEditor.matches && open;
  if (visible && workspace.classList.contains("knowledge--inspect")) element("mobile-inspector").click();
  document.querySelector(".knowledge").toggleAttribute("data-files-open", visible);
  element("file-scrim").hidden = !visible;
  element("mobile-files").setAttribute("aria-expanded", String(visible));
  element("file-panel").inert = phoneEditor.matches && !visible;
  document.querySelector(".document").inert = visible;
}

function toggleTabs(open) {
  document.querySelector(".knowledge").toggleAttribute("data-show-tabs", open);
  element("mobile-tabs").setAttribute("aria-expanded", String(open));
}

async function moveToFolder(id, folderId) {
  const job = saveJob(id);
  if (job.pending) await job.pending;
  const note = getNote(id);
  if (!visibleInVault(note) || job.conflict) throw new Error("Заметка изменилась. Откройте её заново.");
  if ((note.folderId || null)===folderId) return;
  queueDraft({ ...note, folderId });
  await persist(id);
  if (job.error || job.conflict) {
    const current = drafts.get(id);
    if (current?.folderId===folderId) queueDraft({ ...current, folderId:note.folderId });
    throw new Error("Не удалось переместить заметку");
  }
}

async function importEntries(entries, folderId, vaultId, manifest) {
  if (importing) throw new Error("Дождитесь окончания импорта");
  importing = true;
  const controls = [element("import-markdown"),element("import-folder")];
  for (const control of controls) control.disabled = true;
  const close = HubUI.toast("Импортирую заметки…", {icon:"folder",timeout:0});
  try {
    const folders = planFolders(vaultId,folderId),warnings=[];
    const input=typeof entries==="function"?await entries():entries;
    const {prepare}=await import("./portable.js");
    const {batch,pending,checks}=await prepare(input,manifest,{
      vaultId,folders,existing:getNote,visible:availableNotes(),decide,warnings
    });
    if(warnings.length && !await question("Проверьте свойства",warnings.join("\n"),[["","Отмена"],["ok","Продолжить"]]))return;
    if(vaultId!==currentVault()||checks.some(n=>getNote(n.id)!==n||!visibleInVault(n)||drafts.has(n.id))||
      batch.some(({value})=>getNote(value.id)&&!checks.includes(getNote(value.id))))throw Error("Заметки изменились. Повторите импорт");
    if(!batch.length){
      HubUI.toast("Новых заметок нет",{icon:"check"});
      return;
    }
    await hub.data.batch([...folders.pending,...pending,...batch]);
    folders.commit();
    for (const {value} of batch) notes.set(value.id,value);
    if(pending.length)await refreshTreeFiles();
    treeSettings={};
    if (vaultId===currentVault()) {
      element("search").value = "";
      const first = batch[0].value;
      revealFolder(first.folderId);
      renderNoteIndex();
      openNote(first.id);
      element("note-list").querySelector('[aria-current=true]')?.scrollIntoView({block:"nearest"});
    }
    HubUI.toast(`Импортировано ${HubUI.plural(batch.length,["заметка","заметки","заметок"])}`,{icon:"check"});
  } finally {
    close();
    for (const control of controls) control.disabled = false;
    importing = false;
  }
}

async function importNotes() {
  const vaultId = currentVault(), folderId = newNoteFolder();
  const files = await hub.files.pick({ accept: ".md,.markdown,.txt", multiple: true });
  if (files.length) await importEntries(files.map(file=>({file,parts:[file.name]})),folderId,vaultId);
}

async function importDirectory(input) {
  const entries = [...input.files].map(file=>({file,parts:file.webkitRelativePath.split("/")}));
  input.value = "";
  if (entries.length) await importEntries(entries,newNoteFolder(),currentVault());
}

async function copyPath(text) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const temporary = document.createElement("textarea");
    temporary.value = text;
    temporary.style.cssText = "position:fixed;inset:0 auto auto 0;opacity:0";
    document.body.append(temporary);
    temporary.select();
    const copied = document.execCommand("copy");
    temporary.remove();
    if (!copied) throw new Error("Буфер обмена недоступен");
  }
  HubUI.toast("Путь скопирован", { icon: "copy" });
}

async function duplicateNote(note) {
  const id = makeNote(`${noteName(note)} — копия`.slice(0, title.maxLength), remap(note.body,new Map(),new Map(),true), note.folderId);
  for (const file of await listAttachments(note.id)) {
    const copy = await saveAttachment(id, await readAttachment(file));
    const target = getNote(id);
    const content = target.body.replaceAll(attachmentTarget(file), attachmentTarget(copy));
    if (activeId === id && view) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: content } });
    else queueDraft({ ...target, body: content });
    if(activeId===id&&view&&board(content))void showBoard(view,visualApi(id));
  }
  await refreshTreeFiles();
}

function noteActions(note) {
  const actions = [
    ["Открыть", "file-text", () => openNote(note.id, { replace: true })],
    ["Открыть в новой вкладке", "panel-left", () => openNote(note.id)],
    null,
    ["Создать копию", "copy", () => duplicateNote(note)],
    ["Переместить в папку", "folder", () => openMoveDialog(note, folderId => moveToFolder(note.id,folderId))],
    ["Копировать путь", "copy", () => copyPath(notePath(note))],
    ["История версий", "history", () => {
      openNote(note.id);
      if (activeId === note.id) return showHistory();
    }],
    ["Выгрузить Markdown (.md)", "download", () => exportNote(note)],
    ["Вложения заметки", "paperclip", () => showNoteAttachments(note.id)],
    ["Вставить таблицу Excel", "file-text", async () => {
      openNote(note.id);
      if (activeId !== note.id) return;
      setMode(false);
      const records = await listAttachments(note.id);
      insertExcelBlock(records, note.id, saveAttachment, async (file, options) => {
        const config = { v: 1, id: crypto.randomUUID(), target: attachmentTarget(file), ...options };
        const fence = "\x60".repeat(3);
        insertAtEnd(note.id, `${fence}xlsx\n${JSON.stringify(config)}\n${fence}`);
        await flushNote(note.id);
        void refreshTreeFiles();
      });
    }],
    ["В повторение", "layers", async () => {
      await flushNote(note.id);
      if (isHidden(notes.get(note.id))) throw new Error("Заметка недоступна");
      await hub.apps.open("repetition", { open: "knowledge-question", id: note.id });
    }],
    ["Свойства заметки", "sliders-horizontal", () => editProperties(note.id)],
    null,
    ["Переименовать", "pencil", () => { openNote(note.id); setMode(false); title.focus(); title.select(); }],
    ["Удалить", "trash-2", () => trashNote(note.id), true],
  ];
  if(board(note.body))return actions.filter(a=>a&&a[0]!=="Вставить таблицу Excel"&&(!reading||!["Переместить в папку","Переименовать","Удалить"].includes(a[0])));
  if (!reading && note.id===activeId) actions.splice(2,0,...visualItems());
  if (!reading) return actions;
  return actions.filter(row => row && !["Переместить в папку", "Вставить таблицу Excel", "Переименовать", "Удалить"].includes(row[0]));
}

function openWorkspaceMenu(event, anchor = element("tree-tools")) {
  openContextMenu(event, [
    ["Новая заметка", "file-text", () => makeNote()],
    ["Новый холст", "layout-grid", () => makeBoard()],
    ["Новая папка", "folder-plus", () => createFolder()],
    null,
    ["Импорт Markdown", "upload", importNotes],
    ["Импорт папки Markdown", "folder", () => element("vault-import").click()],
    ["Импорт ZIP", "upload", importZip],
    ["Экспорт хранилища в ZIP", "download", exportVault],
    ["Порядок и даты", "sliders-horizontal", () => treePreferences(treeSettings,s=>{treeSettings=s;renderLists()})],
    ["Справка по Markdown", "keyboard", () => element("markdown-help").showModal()],
    ["Папки для новых заметок", "folder", openLocations],
    ["Переименовать хранилище", "pencil", () => showVaultDialog("rename")],
    ["Удалить хранилище", "trash-2", deleteVault, true],
    ["Открыть мусор", "trash-2", () => hub.apps.open("nine-lists", { open: "trash" })],
  ], anchor);
}

async function refreshTreeFiles() {
  filesInWorkspace = (await listAttachments()).filter(file => !isImage(file));
  const existing = new Set(filesInWorkspace.map(file => file.base.split("/").at(-1)));
  for (const id of pdfTabs.keys()) if (!existing.has(id)) pdfTabs.delete(id);
  if (activePdf && !pdfTabs.has(activePdf)) hidePdf();
  renderLists();
}

function insertAtEnd(id, text) {
  const note = drafts.get(id) ?? notes.get(id);
  if (isHidden(note)) return;
  const addition = `${note.body.trim() ? "\n\n" : ""}${text}\n`;
  if (activeId === id && view) view.dispatch({ changes: { from: view.state.doc.length, insert: addition } });
  else queueDraft({ ...note, body: note.body + addition });
}

async function openAttachment(file) {
  if (isImage(file)) {
    showImagePreview(await attachmentUrl("knowledge", attachmentTarget(file)), file.name);
  } else if (isBook(file)) {
    reader ??= await import("./reader.js");
    await reader.openReader(file, passage => insertAtEnd(file.noteId, passage.split("\n").map(line => `> ${line}`).join("\n")));
  } else if (/\.pdf$/i.test(file.name)) {
    const id = file.base.split("/").at(-1);
    pdfTabs.set(id, file);
    showPdf(id);
  } else if (/\.xlsx$/i.test(file.name)) {
    openExcel(file);
  } else {
    await downloadAttachment(file);
  }
}

function attachmentButton(file) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = file.name;
  button.title = isImage(file) ? "Открыть изображение" : isBook(file) ? "Открыть книгу" : /\.(pdf|xlsx)$/i.test(file.name) ? "Открыть документ" : "Скачать файл";
  button.addEventListener("click", () => {
    if (library.open) library.close();
    void openAttachment(file).catch(showError);
  });
  return button;
}

function withoutAttachment(body, base) {
  return body.replace(/!?\[\[([^\[\]\r\n]+)\]\]/g, (match, content) =>
    content.split("|", 1)[0].trim().startsWith(`${base}/`) ? "" : match);
}

async function showNoteAttachments(id) {
  const dialog = element("note-attachments");
  displayedAttachments = id;
  const files = await listAttachments(id);
  if (displayedAttachments !== id) return;
  const list = element("note-attachment-list");
  list.replaceChildren(...files.map(file => {
    const row = document.createElement("li");
    row.className = "knowledge-attachment-row";
    const open = attachmentButton(file);
    open.className = "hub-btn hub-btn--sm hub-btn--quiet";
    const remove = button("Удалить", () => void removeAttachmentFromNote(id, file).catch(showError));
    remove.className = "hub-btn hub-btn--sm hub-btn--quiet";
    remove.setAttribute("aria-label", `Удалить ${file.name}`);
    row.append(open);
    if (!reading) row.append(remove);
    return row;
  }));
  element("note-attachment-empty").hidden = files.length > 0;
  if (!dialog.open) dialog.showModal();
}

async function removeAttachmentFromNote(id, file) {
  if (reading || removingAttachments.has(file.base) || attachingTo === id || isHidden(getNote(id))) return;
  if (!window.confirm(`Удалить «${file.name}» из заметки?`)) return;
  removingAttachments.add(file.base);
  try {
    const note = getNote(id);
    const body = withoutAttachment(note.body, file.base);
    if (body !== note.body) {
      if (activeId === id && view) {
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: body }, userEvent: "delete" });
      } else queueDraft({ ...note, body });
      await flushNote(id);
    }
    const stillUsed = [...new Map([...notes, ...drafts]).values()].some(note => withoutAttachment(note.body, file.base) !== note.body);
    if (!stillUsed) await deleteAttachment(file);
    await refreshTreeFiles();
    if (element("note-attachments").open && displayedAttachments === id) await showNoteAttachments(id);
  } finally {
    removingAttachments.delete(file.base);
  }
}

async function attachFiles(pasted) {
  if (reading || !activeId || board(activeNote()?.body)) return;
  if (attachingTo !== null) throw new Error("Дождитесь загрузки текущего вложения");
  const id = activeId;
  const editor = view, doc = editor?.state.doc, selection = editor?.state.selection.main;
  attachingTo = id;
  const saved = [];
  let inserted = false;
  updateControls();
  try {
    const files = pasted ?? await hub.files.pick({ multiple: true, paste: true });
    if (!files.length) return;
    if (files.length > 8 || files.reduce((total, file) => total + file.size, 0) > 128 * 1024 * 1024) {
      throw new Error("Выберите до 8 файлов общим размером до 128 МБ");
    }
    await flushNote(id);
    for (const [index, picked] of files.entries()) {
      if (isHidden(notes.get(id)) || pendingTrash.has(id)) throw new Error("Заметка уже в мусоре");
      if (activeId === id) status.textContent = `Добавляется файл ${index + 1} из ${files.length}…`;
      const file = await saveAttachment(id, picked);
      saved.push(file);
      const target = attachmentTarget(file);
      if (isImage(file)) await attachmentUrl("knowledge", target);
    }
    if (isHidden(getNote(id)) || pendingTrash.has(id)) throw new Error("Заметка уже в мусоре");
    const embeds = saved.map(file => {
      const target = attachmentTarget(file);
      const name = file.name.replace(/[\[\]#|\n\r]/g, "_");
      return isImage(file) ? `![[${target}]]` : `[[${target}|${name}]]`;
    }).join("\n\n");
    if (editor && activeId === id && view === editor && view.state.doc === doc) {
      const insert = `${selection.from && doc.sliceString(selection.from - 1, selection.from) !== "\n" ? "\n\n" : ""}${embeds}\n\n`;
      view.dispatch({ changes: { from: selection.from, to: selection.to, insert },
        selection: { anchor: selection.from + insert.length }, userEvent: "input" });
      view.focus();
    } else insertAtEnd(id, embeds);
    inserted = true;
    await flushNote(id);
  } finally {
    if (!inserted) await Promise.allSettled(saved.map(deleteAttachment));
    attachingTo = null;
    updateControls();
    void refreshTreeFiles();
  }
}

async function renderLibrary() {
  const books = (await listAttachments()).filter(file => visibleInVault(notes.get(file.noteId)) && isBook(file));
  const list = element("books");
  list.replaceChildren(...books.map(file => {
    const item = document.createElement("li");
    const send = document.createElement("button");
    send.type = "button";
    send.className = "hub-btn hub-btn--sm hub-btn--quiet";
    send.textContent = "В Корзину для «Книг»";
    send.onclick = async () => {
      send.disabled = true;
      try {
        await hub.inbox.add(file.name, { files: [await readAttachment(file)] });
        HubUI.toast("Файл в Корзине. Выберите «Материал для книги».", { icon: "check" });
      } catch (issue) { showError(issue); }
      finally { send.disabled = false; }
    };
    item.append(attachmentButton(file), send);
    return item;
  }));
  if (!books.length) list.textContent = "Прикрепи книгу EPUB, FB2, MOBI или AZW3 к заметке.";
}

async function editProperties(id){
  await flushNote(id);
  const old=notes.get(id);
  if(!visibleInVault(old))throw Error("Заметка недоступна");
  properties(old,async next=>{
    if(getNote(id)!==old||!visibleInVault(old))throw Error("Заметка изменилась. Откройте её снова.");
    if(sameContent(old,next))return;
    const note=edited(old,next),now=Date.now();
    await hub.data.batch([
      {key:"versions/"+id+"/"+now+"-"+crypto.randomUUID(),value:{...old,time:now}},
      {key:prefix+id,value:note}
    ]);
    notes.set(id,note);
    if(activeId===id)openNote(id,{external:true});
    renderNoteIndex();
  });
}

async function consent(warnings,zip){
  return question("Экспорт без шифрования",[
    zip?"Все заметки и вложения будут доступны любому, кто откроет архив.":"Файл будет доступен без пароля. Для переноса вложений используйте экспорт хранилища в ZIP.",
    ...warnings
  ].join("\n"),[["","Отмена"],["ok","Выгрузить"]]);
}
async function exportNote(note = activeNote()) {
  if (!note) return;
  await flushNote(note.id);
  note=notes.get(note.id);
  const {safeName}=await import("./portable.js");
  const warnings=[],text=toMarkdown(note,note.body,warnings);
  if(await consent(warnings,false))await hub.files.save(safeName(note.title)+".md", new Blob([text], { type: "text/markdown;charset=utf-8" }));
}
async function exportVault(){
  const vault=currentVault(),warnings=[];
  if(!await consent([],true))return;
  await Promise.all(availableNotes().map(n=>flushNote(n.id)));
  if(vault!==currentVault())throw Error("Хранилище изменилось");
  const {archive,safeName}=await import("./portable.js");
  const files=await archive(availableNotes(),folderChoices(),findNote,warnings);
  if(warnings.length&&!await question("Исходные свойства",warnings.join("\n"),[["","Отмена"],["ok","Выгрузить"]]))return;
  await hub.files.save(safeName(vaultName())+".zip",files);
}
async function importZip(){
  const vault=currentVault(),folder=newNoteFolder();
  const [file]=await hub.files.pick({accept:".zip",multiple:false});
  if(!file)return;
  const {unpack}=await import("./portable.js");
  const {entries,manifest}=await unpack(file);
  await importEntries(entries,folder,vault,manifest);
}

async function showHistory() {
  const id = activeId;
  const created = time(getNote(id)?.createdAt), date = element("history-created");
  date.hidden = !Number.isFinite(created);
  date.textContent = date.hidden ? "" : `Создано ${noteDate.format(created)}`;
  const list = element("history-list");
  list.textContent = "Загружается…";
  historyDialog.showModal();
  try {
    const versions = await readVersions(hub.data, id);
    if (!historyDialog.open || activeId !== id) return;
    list.replaceChildren(...versions.map(version => {
      const row = document.createElement("details");
      const time = document.createElement("summary");
      time.textContent = new Date(version.time).toLocaleString("ru-RU") + " · " + (version.title || "Без названия");
      const text = document.createElement("pre");
      text.textContent = version.body;
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "Восстановить версию";
      button.disabled = reading;
      button.addEventListener("click", () => {
        if (reading || activeId !== id || !view) return;
        saveJob(id).forceCheckpoint = true;
        title.value = version.title;
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: version.body } });
        void showBoard(view,visualApi(id));
        updateDraft(version.body);
        historyDialog.close();
        void persist(id);
      });
      row.append(time, text, button);
      return row;
    }));
    if (!versions.length) list.textContent = "Предыдущих версий пока нет.";
  } catch (error) {
    list.textContent = "История недоступна: " + error.message;
  }
}

async function start() {
  const [keys, trashKeys] = await Promise.all([hub.data.keys(prefix), hub.data.keys(trashPrefix)]);
  await Promise.all(keys.map(async key => {
    const note = await hub.data.get(key);
    if (note?.id && key === prefix + note.id) notes.set(note.id, note);
  }));
  for (const key of trashKeys) {
    const marker = hub.data.peek(key);
    if (marker?.id && key === trashPrefix + marker.id && typeof marker.trashedAt === "string") trash.set(marker.id, marker);
  }
  hub.data.watch(prefix, receiveChanges);
  hub.data.watch(trashPrefix, receiveTrashChanges);
  await initializeFolders({
    importNotes: importEntries, moveToFolder, getNote,
    changed: renderNoteIndex, treeChanged: renderLists, noteRow: treeNote, fileRow: treeFile,
    isTrashed: id => trash.has(id), context: openContextMenu,
    makeNote: folderId => makeNote("", "", folderId), makeBoard, trashFolder,
  });
  await initializeVaults(workspaceChanged, id => trash.get(id)?.kind === "vault");
  configureDataview(availableNotes, findNote, toggleQueryTask);
  hub.data.watch("attachments/", async (changes, { source }) => {
    if (source !== "external") return;
    for (const change of changes) if (change.deleted && change.key.endsWith("/meta")) forgetAttachmentUrls(change.key.slice(0, -5));
    void refreshTreeFiles();
    if (library.open) void renderLibrary();
    const editor = view;
    if (!editor || !changes.some(change => change.key.startsWith(`attachments/${activeId}/`))) return;
    const files = await listAttachments(activeId);
    await Promise.all(files.filter(isImage).map(file => attachmentUrl("knowledge", attachmentTarget(file))));
    if (view === editor) editor.dispatch({ effects: dataviewDataReady.of(null) });
  });
  element("visual-insert").onclick=e=>openContextMenu(e,visualItems());
  element("new-note").addEventListener("click", () => makeNote());
  element("import-folder").onclick = () => element("vault-import").click();
  element("import-markdown").onclick = () => void importNotes().catch(showError);
  element("export-markdown").onclick = () => void exportNote().catch(showError);
  bindReading();
  const markdownHelp = element("markdown-help");
  for (const id of ["open-markdown-help", "mobile-markdown-help"]) element(id).onclick = () => markdownHelp.showModal();
  wireMarkdownHelp(markdownHelp, sample => {
    if (!view) { makeNote("", sample); return; }
    setMode(false);
    view.dispatch(view.state.replaceSelection(sample));
    view.focus();
  });
  element("example").addEventListener("click", () => makeNote("Пример справки", demoBody));
  element("template-note").addEventListener("click", () => makeNote("", applyPlaceholders(noteStarterTemplate, new Date())));
  element("tab-new").onclick = () => makeNote();
  element("tree-tools").onclick = openWorkspaceMenu;
  element("mobile-files").onclick = () => { toggleFiles(true); element("mobile-close-files").focus(); };
  element("mobile-close-files").onclick = element("file-scrim").onclick = () => { toggleFiles(false); element("mobile-files").focus(); };
  element("mobile-search").onclick = () => { toggleFiles(true); element("search").focus(); };
  element("mobile-add").onclick = () => makeNote();
  element("mobile-tabs").onclick = () => toggleTabs(element("mobile-tabs").getAttribute("aria-expanded") !== "true");
  element("mobile-graph").onclick = () => { toggleTabs(false); showGraph(graphPanel.hidden); };
  element("mobile-note-menu").onclick = event => {
    const note = activeNote();
    if (note && graphPanel.hidden) openContextMenu(event, [...noteActions(note), ["Справка по Markdown", "info", () => markdownHelp.showModal()]]);
    else openWorkspaceMenu(event, event.currentTarget);
  };
  phoneEditor.addEventListener("change", () => toggleFiles(false));
  toggleFiles(false);
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.defaultPrevented || document.querySelector("dialog[open]") || element("file-scrim").hidden) return;
    event.preventDefault();
    toggleFiles(false);
    element("mobile-files").focus();
  });
  element("note-list").addEventListener("contextmenu", openWorkspaceMenu);
  element("note-menu").onclick = event => {
    const note = activeNote();
    if (note) openContextMenu(event, noteActions(note));
  };
  element("document-toolbar").addEventListener("contextmenu", event => {
    const note = activeNote();
    if (note) openContextMenu(event, noteActions(note), element("note-menu"));
  });
  element("note").addEventListener("contextmenu", event => {
    const note = activeNote();
    if (!note) return;
    const selected = document.getSelection()?.toString();
    const entries = selected ? [["Копировать текст", "copy", () => copyPath(selected)], null, ...noteActions(note)] : noteActions(note);
    openContextMenu(event, entries, element("note-menu"));
  });
  element("vault-import").onchange = event => void importDirectory(event.target).catch(showError);
  const inspectorButton = element("inspector-toggle");
  const showInspector = () => {
    const visible = inspector ?? (desktopInspector.matches && !phoneEditor.matches);
    document.querySelector(".knowledge").classList.toggle("knowledge--inspect", visible);
    inspectorButton.setAttribute("aria-pressed", String(visible));
    element("mobile-inspector").setAttribute("aria-pressed", String(visible));
  };
  const resetInspector = () => { inspector = undefined; showInspector(); };
  desktopInspector.addEventListener("change", resetInspector);
  phoneEditor.addEventListener("change", resetInspector);
  element("mobile-inspector").onclick = inspectorButton.onclick = () => { inspector = !workspace.classList.contains("knowledge--inspect"); showInspector(); };
  showInspector();
  attachButton.addEventListener("click", () => void attachFiles().catch(showError));
  element("editor").addEventListener("hub:remove-attachment", event => {
    void removeAttachmentFromNote(activeId, event.detail).catch(showError);
  });
  element("note-attachments").addEventListener("close", () => { displayedAttachments = null; });
  element("library-open").addEventListener("click", () => {
    library.showModal();
    void renderLibrary().catch(showError);
  });
  element("open-books-app").onclick = () => void hub.apps.open("books").catch(showError);
  element("history-close").addEventListener("click", () => historyDialog.close());
  let searchTimer;
  element("search").addEventListener("input", ()=>{
    clearTimeout(searchTimer);
    searchTimer=setTimeout(renderLists,120);
  });
  graphButton.addEventListener("click", () => showGraph(graphPanel.hidden));
  graphOptions.addEventListener("click", () => {
    graphOptions.setAttribute("aria-expanded", String(graphOptions.getAttribute("aria-expanded") !== "true"));
  });
  hub.theme.onChange(() => {
    graphTheme++;
    if (!graphPanel.hidden) renderGraph();
  });
  title.addEventListener("input", () => updateDraft(view.state.doc.toString()));
  title.addEventListener("keydown", event => {
    if(board(activeNote()?.body)&&event.key==="Enter"){event.preventDefault();element("visual-board").querySelector(".visual-stage")?.focus();return;}
    if (!view || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== "Enter" && event.key !== "ArrowDown") return;
    event.preventDefault();
    view.dispatch({ selection: { anchor: 0 }, scrollIntoView: true });
    view.focus();
  });
  document.addEventListener("keydown", event => {
    if (!view || event.key.toLowerCase() !== "s" || !(event.ctrlKey || event.metaKey)) return;
    if (event.defaultPrevented) return;
    event.preventDefault();
    void persist(activeId, true);
  });
  hub.on("app.beforeLock", saveBeforeLock);
  hub.on("app.visibility", visible => {
    if (visible) void refreshProjects().catch(()=>{});
    if (!visible) { flushDrafts(); pdfView?.save(); }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) flushDrafts();
  });
  window.addEventListener("pagehide", () => { flushDrafts(); pdfView?.save(); });
  workspaceChanged();
  await refreshTreeFiles();
  const resume=hub.resume;
  if(resume?.vault===currentVault()){
    element("search").value=resume.search;
    renderLists();
    const editor=view;
    if(editor&&resume.id===activeId){
      const size=editor.state.doc.length;
      editor.dispatch({selection:{anchor:Math.min(size,resume.anchor),head:Math.min(size,resume.head)}});
    }
    requestAnimationFrame(()=>requestAnimationFrame(()=>{
      if(resume.vault!==currentVault()||view!==editor)return;
      if(editor&&activeId===resume.id)editor.scrollDOM.scrollTop=resume.scroll;
      element("note-list").scrollTop=resume.tree;
      element("note-tabs").scrollLeft=resume.tabs;
    }));
  }
  hub.onSuspend?.(()=>{
    if(board(activeNote()?.body)&&document.querySelector(".visual-panel:not([hidden])"))return null;
    if(drafts.size||importing||attachingTo||pendingTrash.size||pdfTabs.size||!graphPanel.hidden||
      [...saves.values()].some(j=>j.error||j.pending||j.writing||j.conflict))return null;
    const selection=view?.state.selection.main;
    return {vault:currentVault(),id:activeId,search:element("search").value,tree:offsets.get(element("note-list"))?.top||0,
      scroll:offsets.get(view?.scrollDOM)?.top||0,tabs:offsets.get(element("note-tabs"))?.left||0,
      anchor:selection?.anchor||0,head:selection?.head||0};
  });
  document.querySelector(".knowledge").inert = false;
}
const ready = start();
void ready.then(refreshProjects).catch(()=>{});
hub.apps.onOpen(async action => {
  if (["folder","folder-note"].includes(action.open) && action.sourceApp==="nine-lists") {
    try {
      await ready;
      const folder = await hub.data.get("folders/"+action.id);
      if (!folder || !selectVault(vaultOf(folder))) throw Error("Папка не найдена");
      await refreshProjects();
      element("search").value="";
      selectProjectFolder(action.id);
      renderLists();
      if (action.open==="folder-note") makeNote("","",action.id);
      else {
        // Hidden frames receive the mobile breakpoint change when shown.
        // Let the layout reset finish before revealing the requested folder.
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        toggleFiles(true);
        const row=element("note-list").querySelector('[data-folder="'+CSS.escape(action.id)+'"]');
        row?.focus();
        row?.scrollIntoView({block:"center"});
      }
    } catch (e) { showError(e); }
    return;
  }
  if (action.open !== "note" && !(action.open === "book-file" && action.sourceApp === "books")) return;
  await ready;
  openNote(action.id);
  if (action.open === "book-file" && activeId === action.id) {
    const file = (await listAttachments(action.id)).find(record => /\.(pdf|epub)$/i.test(record.name));
    if (file) await openAttachment(file);
  }
});
void ready.catch(showError);
