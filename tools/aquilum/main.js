import { h, render } from "preact";
import { GraphView } from "../src/components/Graph/GraphView";
import { readVersions, checkpoint } from "./note-history.js";
import { noteIdFromPath, setGraphNotes, wikiTargets } from "./graph-gateway.js";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { syntaxHighlighting } from "@codemirror/language";
import { bodySetup } from "../src/components/Editor/extensions/bodySetup";
import { editorMarkdownSupport } from "../src/components/Editor/extensions/markdownConfig";
import { livePreviewExtension, invalidateWikiLinks } from "../src/components/Editor/extensions/livePreviewPlugin";
import { aquilumEditorTheme, markdownStyles } from "../src/components/Editor/extensions/theme";
import { editorLinkExtension } from "../src/components/Editor/extensions/links";
import { tablesExtension } from "../src/components/Editor/extensions/tables";
import { setLanguage } from "../src/i18n";
import { frontmatterBlock } from "../src/components/Editor/extensions/frontmatterBlock";
import { isFrontmatterExpanded, setFrontmatterExpanded } from "../src/components/Editor/extensions/frontmatterUi";
import { frontmatterRange } from "../src/modules/docs/frontmatter";
import { noteStarterTemplate } from "../src/modules/templates/starter";
import { applyPlaceholders } from "../src/modules/templates/placeholders";
import "../src/styles/index.css";
import "./app.css";

const { hub, HubUI } = window;
const element = id => document.getElementById(id);
const notes = new Map();
const trash = new Map();
const drafts = new Map();
const editorStates = new Map();
const saves = new Map();
const saveDelay = 350;
const prefix = "notes/";
const trashPrefix = "trash/";
const demoBody = "Собирай материалы здесь и связывай заметки через `[[Название заметки]]`.\n\n## Коротко\n\n- **Факт** — основная мысль\n- *Источник* — откуда она взялась\n\n> Конспект можно связать с вопросом в «Повторении».";
const title = element("title");
const status = element("status");
const reviewButton = element("review");
const trashButton = element("trash-note");
const graphButton = element("graph-toggle");
const graphPanel = element("graph");
const graphCanvas = element("graph-canvas");
const graphOptions = element("graph-options");
const historyButton = element("history-button");
const historyDialog = element("history-dialog");
let graphCamera = null;
let graphRevision = 0;
let graphTheme = 0;
let activeId = null;
let view = null;

setLanguage("ru");
HubUI.icons();
document.documentElement.classList.add("q-window-revealed");

function showError(error) {
  status.textContent = error.message || String(error);
}

function activeNote() {
  return drafts.get(activeId) ?? notes.get(activeId);
}

function updateControls() {
  const job = saves.get(activeId);
  reviewButton.disabled = !notes.has(activeId) || drafts.has(activeId);
  trashButton.disabled = reviewButton.disabled;
  historyButton.disabled = !notes.has(activeId);
  if (!graphPanel.hidden) return;
  if (job?.conflict) status.textContent = "Получена другая версия. Ctrl+S — сохранить открытый текст.";
  else if (job?.error) status.textContent = "Не удалось сохранить. Ctrl+S — повторить.";
  else if (job?.writing) status.textContent = "Сохраняется…";
  else if (shouldSave(activeId)) status.textContent = "Ожидает сохранения";
  else status.textContent = notes.has(activeId) ? "Сохранено" : "";
}

function sameContent(left, right) {
  return left?.title === right?.title && left?.body === right?.body;
}

function shouldSave(id) {
  const note = drafts.get(id);
  return Boolean(note && !trash.get(id)?.purging && (notes.has(id) || note.title.trim() || note.body.trim()));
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

async function persist(id, explicit = false) {
  const job = saves.get(id);
  if (!job) return;
  stopTimer(job);
  if (!shouldSave(id) || job.writing || (job.conflict && !explicit)) return;
  const draft = drafts.get(id);
  const now = Date.now();
  const note = { ...draft, createdAt: draft.createdAt ?? now, updatedAt: now };
  job.writing = true;
  job.error = false;
  job.conflict = false;
  const previous = notes.get(id);
  const forcedCheckpoint = job.forceCheckpoint;
  job.forceCheckpoint = false;
  if (activeId === id) updateControls();
  try {
    await checkpoint(hub.data, previous, forcedCheckpoint)
      .catch(error => console.warn("Не удалось запомнить предыдущую версию заметки", error));
    await hub.data.set(prefix + id, note);
    if (!job.conflict) {
      notes.set(id, note);
      if (!graphPanel.hidden) renderGraph();
      const current = drafts.get(id);
      if (sameContent(current, note)) drafts.delete(id);
      else if (current && !current.createdAt) drafts.set(id, { ...current, createdAt: note.createdAt });
      renderLists();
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
  for (const id of drafts.keys()) void persist(id);
}

function findNote(target) {
  if (!trash.has(target) && (notes.has(target) || drafts.has(target))) return drafts.get(target) ?? notes.get(target);
  const name = target.split("#")[0].replace(/\.md$/i, "").trim().toLocaleLowerCase();
  return [...new Map([...notes, ...drafts]).values()].find(note => !trash.has(note.id) && note.title.trim().toLocaleLowerCase() === name);
}

function noteButton(note) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = note.title.trim() || "Без названия";
  if (note.id === activeId) button.setAttribute("aria-current", "true");
  button.addEventListener("click", () => openNote(note.id));
  return button;
}

function renderLists() {
  const query = element("search").value.trim().toLocaleLowerCase();
  const all = [...new Map([...notes, ...drafts]).values()].filter(note => !trash.has(note.id))
    .sort((a, b) => a.title.localeCompare(b.title, "ru"));
  element("note-list").replaceChildren(...all.filter(note =>
    (note.title + "\n" + note.body).toLocaleLowerCase().includes(query)
  ).map(noteButton));

  const inbound = all.filter(note => note.id !== activeId &&
    [...wikiTargets(note.body)].some(target => findNote(target)?.id === activeId));
  element("backlinks").replaceChildren(...inbound.map(noteButton));
  const count = all.filter(note => notes.has(note.id)).length;
  hub.today.set({ main: count ? `Заметок: ${count}` : "Заметок пока нет", action: { label: "Открыть", open: "note-list" } });
}

function renderOutline() {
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

function updateProperties() {
  const button = element("properties");
  button.hidden = !view || !frontmatterRange(view.state.doc.toString());
  if (!button.hidden) button.setAttribute("aria-pressed", String(isFrontmatterExpanded(view.state)));
}

function updateDraft(body) {
  const current = activeNote();
  if (!current) return;
  const draft = { ...current, title: title.value, body };
  if (!saves.get(activeId)?.writing && sameContent(notes.get(activeId), draft)) {
    drafts.delete(activeId);
    const job = saves.get(activeId);
    if (job) stopTimer(job);
    saves.delete(activeId);
  } else {
    drafts.set(activeId, draft);
    scheduleSave(activeId);
  }
  renderLists();
  renderOutline();
  updateProperties();
  updateControls();
}

function renderGraph() {
  setGraphNotes([...notes.values()].filter(note => !trash.has(note.id)));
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
  if (graphPanel.hidden === !open) return;
  graphButton.setAttribute("aria-pressed", String(open));
  graphPanel.hidden = !open;
  element("note").hidden = open || activeId === null;
  element("empty").hidden = open || activeId !== null;
  element("note-actions").hidden = open || activeId === null;
  element("note-footer").hidden = open;
  if (open) {
    flushDrafts();
    renderGraph();
  } else {
    render(null, graphCanvas);
    graphOptions.setAttribute("aria-expanded", "false");
    updateControls();
  }
}

function openWiki(target) {
  const linked = findNote(target);
  if (linked) openNote(linked.id);
  else status.textContent = "Заметка по этой ссылке пока отсутствует.";
}

function showExternalUrl() {
  status.textContent = "Внешняя ссылка доступна в тексте заметки.";
}

function openNote(id, { external = false } = {}) {
  const note = drafts.get(id) ?? notes.get(id);
  if (!note || trash.has(id)) {
    status.textContent = "Заметка отсутствует или ещё не синхронизировалась.";
    return;
  }
  if (!external) showGraph(false);
  if (id === activeId && view && title.value === note.title && view.state.doc.toString() === note.body) {
    updateControls();
    return;
  }
  if (view && activeId !== id) {
    editorStates.set(activeId, view.state);
    void persist(activeId);
  }
  activeId = id;
  title.value = note.title;
  element("empty").hidden = true;
  element("note").hidden = !graphPanel.hidden;
  element("note-actions").hidden = !graphPanel.hidden;
  status.textContent = "";
  view?.destroy();
  const previous = editorStates.get(id);
  editorStates.delete(id);
  view = new EditorView({
    parent: element("editor"),
    state: previous?.doc.toString() === note.body ? previous : EditorState.create({
      doc: note.body,
      extensions: [
        bodySetup, editorMarkdownSupport, syntaxHighlighting(markdownStyles), tablesExtension, frontmatterBlock,
        aquilumEditorTheme, EditorView.lineWrapping,
        livePreviewExtension({
          workspacePath: null,
          notePath: () => id,
          resolveWikiLinks: async targets => ({ paths: targets.map(target => findNote(target)?.id ?? null), complete: true }),
          onOpenWikiLink: openWiki,
          onOpenExternalUrl: showExternalUrl,
          onReadBook: () => { status.textContent = "Читалка Aquilum доступна в настольной версии."; },
        }),
        editorLinkExtension(openWiki, showExternalUrl, false),
        EditorView.contentAttributes.of({ "aria-label": "Текст заметки" }),
        EditorView.updateListener.of(update => {
          if (update.docChanged) updateDraft(update.state.doc.toString());
        }),
      ],
    }),
  });
  renderLists();
  renderOutline();
  updateProperties();
  updateControls();
}

function closeNote() {
  view?.destroy();
  view = null;
  activeId = null;
  if (historyDialog.open) historyDialog.close();
  element("outline-panel").hidden = true;
  element("note").hidden = true;
  element("note-actions").hidden = true;
  element("empty").hidden = !graphPanel.hidden;
  updateControls();
}

function renderNoteIndex() {
  renderLists();
  if (!graphPanel.hidden) renderGraph();
  view?.dispatch({ effects: invalidateWikiLinks.of(undefined) });
}

function receiveTrashChanges(changes, { source }) {
  if (source !== "external") return;
  for (const { key, value, deleted } of changes) {
    const id = key.slice(trashPrefix.length);
    if (deleted) trash.delete(id);
    else if (value?.id === id && typeof value.trashedAt === "string") trash.set(id, value);
  }
  if (trash.has(activeId)) {
    void persist(activeId);
    closeNote();
  }
  renderNoteIndex();
}

async function trashNote() {
  const id = activeId;
  const note = notes.get(id);
  if (!note || drafts.has(id) || trash.has(id)) return;
  const marker = { id, title: note.title, trashedAt: new Date().toISOString() };
  trash.set(id, marker);
  closeNote();
  renderNoteIndex();
  try {
    await hub.data.set(trashPrefix + id, marker);
    HubUI.toast("Заметка перемещена в мусор", { icon: "trash-2" });
  } catch (error) {
    if (trash.get(id) === marker) trash.delete(id);
    if (activeId === null && graphPanel.hidden) openNote(id);
    renderNoteIndex();
    showError(error);
  }
}

function receiveChanges(changes, { source }) {
  if (source !== "external") return;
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
    if (change.deleted) {
      closeNote();
      status.textContent = "Заметка удалена.";
    } else openNote(id, { external: true });
  }
  renderNoteIndex();
}

function makeNote(titleText = "", body = "") {
  const id = crypto.randomUUID();
  drafts.set(id, { id, title: titleText, body });
  openNote(id);
  scheduleSave(id);
  title.focus();
}

async function importNotes() {
  const files = await hub.files.pick({ accept: ".md,.markdown,.txt", multiple: true });
  const imported = await Promise.all(files.map(async file => ({
    id: crypto.randomUUID(),
    title: file.name.replace(/\.(?:md|markdown|txt)$/i, "").slice(0, title.maxLength),
    body: await file.text(),
  })));
  for (const note of imported) {
    drafts.set(note.id, note);
    scheduleSave(note.id);
  }
  if (imported.length) openNote(imported[0].id);
}

function exportNote() {
  const note = activeNote();
  if (!note) return;
  const file = new Blob([note.body], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = (note.title.trim().replace(/[\\/:*?"<>|]+/g, "–") || "Без названия") + ".md";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function showHistory() {
  const id = activeId;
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
      button.addEventListener("click", () => {
        if (activeId !== id || !view) return;
        saveJob(id).forceCheckpoint = true;
        title.value = version.title;
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: version.body } });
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
  hub.apps.onOpen(action => {
    if (action.open === "note") openNote(action.id);
  });
  element("new-note").addEventListener("click", () => makeNote());
  element("example").addEventListener("click", () => makeNote("Пример справки", demoBody));
  element("template-note").addEventListener("click", () => makeNote("", applyPlaceholders(noteStarterTemplate, new Date())));
  element("properties").addEventListener("click", () => {
    if (!view) return;
    view.dispatch({ effects: setFrontmatterExpanded.of(!isFrontmatterExpanded(view.state)) });
    updateProperties();
  });
  element("import-notes").addEventListener("click", () => void importNotes().catch(showError));
  element("export-note").addEventListener("click", exportNote);
  trashButton.addEventListener("click", () => void trashNote());
  element("open-trash").addEventListener("click", () => {
    void hub.apps.open("nine-lists", { open: "trash" }).catch(showError);
  });
  historyButton.addEventListener("click", () => void showHistory());
  element("history-close").addEventListener("click", () => historyDialog.close());
  element("search").addEventListener("input", renderLists);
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
  hub.on("app.visibility", visible => {
    if (!visible) flushDrafts();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) flushDrafts();
  });
  window.addEventListener("pagehide", flushDrafts);
  reviewButton.addEventListener("click", () => {
    void hub.apps.open("repetition", { open: "knowledge-question", id: activeId }).catch(showError);
  });
  renderLists();
}
void start().catch(showError);
