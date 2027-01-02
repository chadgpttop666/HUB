import { appLabels } from "./interface.js";
// Создание изолированной страницы и загрузка данных до запуска её скриптов.
import { core } from "./core.js";

export const randomToken = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("");
const LS_CHARS = new RegExp("[" + String.fromCharCode(0x2028) + String.fromCharCode(0x2029) + "]", "g");
export const safeJson = v => JSON.stringify(v).replace(/</g, "\\u003c").replace(LS_CHARS, c => "\\u" + c.charCodeAt(0).toString(16));
const escAttr = s => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

export function buildCsp(base, appBase, network, wasm = false) {
  const hub = base;                     // папка с hub.css, шрифтами и hub-app.js
  const own = appBase;                  // папка самого приложения
  const net = (Array.isArray(network) ? network.slice(0, 32) : []).flatMap(value => {
    if (typeof value !== "string" || value.length > 200 || !/^https:\/\/[a-z0-9.-]+(?::[0-9]+)?(?:\/[a-z0-9._~/-]*)?$/i.test(value)) return [];
    try {
      const url = new URL(value);
      return url.hostname && !url.pathname.includes("//") ? [url.origin + url.pathname] : [];
    } catch { return []; }
  });
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' ${wasm ? "'wasm-unsafe-eval' " : ""}${hub}_hub/ ${own}`,
    `style-src 'unsafe-inline' ${hub}_hub/ ${own}`,
    `font-src ${hub}_hub/ ${own} data:`,
    `img-src ${own} ${hub}_hub/ data: blob:`,
    `media-src ${own} data: blob:`,
    `connect-src ${own} data: blob: ${net.join(" ")}`.trim(),
    "worker-src blob:",
    "frame-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    `base-uri ${own}`,
  ].join("; ");
}

export function injectPrelude(html, prelude) {
  // Парсер встречает политику до любого байта пакета, включая его теги html/head.
  return "<!doctype html><html><head>" + prelude + html;
}

export async function loadFrame(host, id, f) {
  const app = host.apps.get(id);
  const load = f.load = Symbol();
  f.loaded = false;
  const base = core.appBase();
  const nativeFrames = core.nativeAppFrames?.();
  const ticket = nativeFrames ? randomToken() : null;
  const appBase = ticket ? `${base}_frames/${ticket}/` : `${base}${encodeURIComponent(id)}/`;
  const entry = app.manifest.entry || "index.html";
  const entryHtml = ticket ? core.appEntry(id, entry) : fetch(appBase + entry).then(response => {
    if (!response.ok) throw new Error(`нет файла ${entry} (${response.status})`);
    return response.text();
  });
  const current = () => host.frames.get(id) === f && f.load === load;
  const partial = app.source === "builtin";
  const [html, dump] = await Promise.all([entryHtml, f.queue.then(() => current() ? (partial ? core.startup(id) : core.dump(id)) : null)]);
  if (!current()) return;
  const session = f.session = randomToken();
  f.basis = new Map(Object.entries(dump.basis || {}));
  f.keys = new Set([...Object.keys(dump.json), ...Object.keys(dump.blobs), ...(dump.deferred || [])]);
  f.runtimeReady = false;
  f.watching = false;
  f.patches = new Map();
  f.patchId = 0;
  const boot = { appId: id, session, platform: document.documentElement.dataset.platform || "pc", data: dump.json, deferred: dump.deferred, blobs: dump.blobs, theme: host.getTheme(), shortcuts: host.getShortcuts(), visible: host.active === id, statisticsScreen: f.statisticsScreen, metricWriter: app.manifest.permissions?.metrics === true };
  if (app.source === "builtin") {
    boot.nativeRanges = !!core.journal && ["chronos","calendar"].includes(id);
    boot.labels = appLabels(host.state.settings, id);
    boot.resume = host.views?.get(id);
  }
  boot.streamAttachments = partial && id === "knowledge" && !!core.saveAttachment;
  const network = (app.manifest.permissions && app.manifest.permissions.network) || [];
  const csp = buildCsp(base, appBase, network, ["knowledge", "books"].includes(id) && app.source === "builtin");
  const prelude =
    `<meta http-equiv="Content-Security-Policy" content="${escAttr(csp)}">` +
    `<base href="${escAttr(appBase)}">` +
    `<link rel="stylesheet" href="${escAttr(base)}_hub/tokens.css">` +
    `<link rel="stylesheet" href="${escAttr(base)}_hub/hub.css">` +
    `<link rel="stylesheet" href="${escAttr(base)}_hub/app.css">` +
    `<script>window.__HUB_BOOT__=${safeJson(boot)};</script>` +
    `<script src="${escAttr(base)}_hub/hub-keys.js"></script>` +
    `<script src="${escAttr(base)}_hub/hub-app.js"></script>` +
    `<script src="${escAttr(base)}_hub/hub-ui.js"></script>` +
    (["calendar", "chronos"].includes(id) && app.source === "builtin" ? `<script src="${escAttr(base)}_hub/activity-colors.js"></script><script src="${escAttr(base)}_hub/windowed-list.js"></script>` : "") +
    (id === "chronos" && app.source === "builtin" ? `<script src="${escAttr(base)}_hub/chronos-time.js"></script><link rel="stylesheet" href="${escAttr(base)}_hub/activity-suggestions.css"><script src="${escAttr(base)}_hub/activity-suggestions.js"></script>` : "") +
    (id === "books" && app.source === "builtin" ? `<script src="${escAttr(base)}_hub/book-score.js"></script>` : "") +
    (["statistics", "chronos"].includes(id) && app.source === "builtin" ? `<script src="${escAttr(base)}_hub/statistics-model.js"></script>` : "");
  const frameHtml = injectPrelude(html, prelude);
  if (ticket) {
    await core.appDocument(id, ticket, frameHtml, csp);
    if (!current()) { void core.appDocumentClose(ticket).catch(() => {}); return; }
    f.ticket = ticket;
  }
  // Reloading a hidden document with a modal in Chromium can leave its next
  // document without a layout tree. Start a fresh browsing context on reload.
  const previous = f.iframe;
  if (previous.hidden && (previous.hasAttribute("srcdoc") || previous.hasAttribute("src"))) {
    f.iframe = previous.cloneNode(false);
    f.iframe.removeAttribute("src");
    f.iframe.removeAttribute("srcdoc");
  }
  f.inboxReady = false; f.sent.clear();
  f.iframe.addEventListener("load", () => {
    if (!current()) return;
    f.loaded = true;
    host.views?.delete(id);
    host.post(id, "app.visibility", host.active === id);
    host.post(id, "app.shortcuts", host.getShortcuts());
    if (f.pendingFiles) {
      host.post(id, "app.files", f.pendingFiles);
      f.pendingFiles = null;
    }
    if (f.pendingAction) {
      host.post(id, f.pendingAction.event, f.pendingAction.value);
      f.pendingAction = null;
    }
    if (f.refreshAfterLoad) {
      f.refreshAfterLoad = false;
      void host.refreshData(id);
    }
    void host.flushDeliveries(id);
  }, { once: true });
  if (ticket) f.iframe.src = appBase + "__document";
  else f.iframe.srcdoc = frameHtml;
  if (previous !== f.iframe) previous.replaceWith(f.iframe);
}
