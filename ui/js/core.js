import { instrument } from "./performance.js";
/* core.js — связь оболочки с ядром.
   В Tauri всё идёт в Rust (src-tauri): файлы данных, список приложений, системные уведомления.
   В обычном браузере (npm run dev, тесты) — заглушка: данные в localStorage этой страницы, Blob — в памяти. */

const T = window.__TAURI__;
export const inTauri = !!(T && T.core);

/* Данные: пространство имён ns ("hub" — сам хаб, иначе id приложения), ключ — строка с «/». */
const tauriCore = {
  async apps() { return T.core.invoke("apps_list"); },
  async dump(ns, prefix, search = false) { return T.core.invoke("data_dump", { ns, prefix, search }); },
  reportSeries: input => T.core.invoke("report_series", {input}),
  async rankSearch(query,nodes,filter=null) { return T.core.invoke("rank_search", {query,nodes,filter}); },
  async searchCandidates(ns, queries, linked) { return T.core.invoke("search_candidates", {ns, queries, linked}); },
  categoryRange: (bounds, settings, allowed, check = null) => T.core.invoke("category_range", {bounds, settings, allowed, check, now: Date.now()}),
  calendarRange: query => T.core.invoke("calendar_range", {query}),
  journal: (bounds, now) => T.core.invoke("journal", {bounds, now}),
  activitySuggestions: query => T.core.invoke("activity_suggestions", {query}),
  dashboard: (ns, dates = []) => T.core.invoke("dashboard", {ns, dates}),
  async historyReport(bounds, home, now, chart) { return T.core.invoke("history_report", {bounds, home, now, chart}); },
  async homeHistory(homeSince) { return T.core.invoke("data_dump", {ns:"chronos", homeSince}); },
  async startup(ns) { return T.core.invoke("data_dump", { ns, startup:true }); },
  async dumpKeys(ns, keys) { return T.core.invoke("data_dump_keys", { ns, keys }); },
  async knowledgeNoteMetadata() { return T.core.invoke("knowledge_note_metadata"); },
  async get(ns, key) {
    const st = await T.core.invoke("data_stat", { ns, key });
    if (!st) return undefined;
    if (st.kind === "json") return T.core.invoke("data_get", { ns, key });
    const buf = await T.core.invoke("blob_get", { ns, key });
    return new Blob([buf], { type: st.type || "application/octet-stream" });
  },
  async set(ns, key, value, basis) {
    if (value instanceof Blob) {
      const bytes = new Uint8Array(await value.arrayBuffer());
      return T.core.invoke("blob_put", bytes, { headers: {
        "hub-ns": ns, "hub-key": encodeURIComponent(key), "hub-type": encodeURIComponent(value.type || ""),
        ...(basis ? { "hub-basis": encodeURIComponent(JSON.stringify(basis)) } : {}) } });
    }
    return T.core.invoke("data_set", { ns, key, value, basis });
  },
  async batch(ns, changes, active = () => {}) {
    const blobs = [];
    const entries = changes.map(({ key, value, basis }) => {
      if (value === undefined) return { key, basis, kind: "delete" };
      if (!(value instanceof Blob)) return { key, basis, kind: "json", value };
      blobs.push(value);
      return { key, basis, kind: "blob", mime: value.type, size: value.size };
    });
    const header = new TextEncoder().encode(JSON.stringify({ ns, entries }));
    const length = new DataView(new ArrayBuffer(4));
    length.setUint32(0, header.length, true);
    const packet = new Blob([length, header, ...blobs]);
    if (packet.size > 144 * 1024 * 1024) throw Error("Пакет изменений превышает 144 МБ");
    const bytes = new Uint8Array(await packet.arrayBuffer());
    active();
    return T.core.invoke("data_batch", bytes);
  },
  async remove(ns, key, basis) { return T.core.invoke("data_remove", { ns, key, basis }); },
  async conflictBlob(id, sha, mime) {
    const bytes = await T.core.invoke("data_conflict_blob", { id, sha });
    return new Blob([bytes], { type: mime || "application/octet-stream" });
  },
  appBase() { return T.core.convertFileSrc("", "hubapp"); },
  nativeAppFrames() {
    const url = new URL(this.appBase());
    return url.protocol === "hubapp:" || url.hostname === "hubapp.localhost";
  },
  appEntry: (id, entry) => T.core.invoke("app_entry", { id, entry }),
  appDocument: (id, token, html, csp) => T.core.invoke("app_document", { id, token, html, csp }),
  appDocumentClose: token => T.core.invoke("app_document_close", { token }),
  async notify(title, body) { try { await T.core.invoke("notify", { title, body }); } catch (e) { console.warn(e); } },
  async info() { return T.core.invoke("hub_info"); },
  setLauncherIcon: (variant, image, pin = false) => T.core.invoke("set_launcher_icon", { variant, image, pin }),
  openDevTools: () => T.core.invoke("open_devtools"),
  calendarPermissions: request => T.core.invoke("calendar_permissions", { request }),
  setSystemBarColor: color => T.core.invoke("set_system_bar_color", { color }),
  requestCamera: () => T.core.invoke("request_camera"),
  requestMicrophone: () => T.core.invoke("request_microphone"),
  updateCheck: () => T.core.invoke("update_check"),
  updateInstall: () => T.core.invoke("update_install"),
  async openDataDir() { return T.core.invoke("open_data_dir"); },
  onHotkey(cb) {
    T.event.listen("hub://capture", () => cb("capture"));
  },
  async windowFocused() { try { return await T.core.invoke("window_focused"); } catch { return true; } },

  /* пароль и замок */
  phone: (action,value=null)=>T.core.invoke("phone_action",{action,value}),
  status: () => T.core.invoke("hub_status"),
  storageCheck: () => T.core.invoke("storage_check"),
  autoBackup: (action, options = {}) => T.core.invoke("auto_backup", { action, ...options }),
  repairKeys: (contents, password) => T.core.invoke("repair_keys", { contents, password }),
  setupCreate: password => T.core.invoke("setup_create", { password }),
  setupJoin: (target, password) => T.core.invoke("setup_join", { target: Object.assign({ kind: "drive", token: "", clientId: "", clientSecret: "", path: "" }, target), password }),
  unlock: password => T.core.invoke("unlock", { password }),
  autoUnlock: typeof T?.core?.Channel === "function" ? async (password, current) => {
    const ready = new T.core.Channel();
    ready.onmessage = id => {
      const accept = current();
      // On a lost reply the native attempt times out and drops the key.
      void T.core.invoke("confirm_login",{id,accept}).catch(()=>{});
    };
    return T.core.invoke("auto_unlock",{password,ready});
  } : undefined,
  passwordMatches: password => T.core.invoke("password_matches", { password }),
  unlockWithRecovery: (code, newPassword) => T.core.invoke("unlock_with_recovery", { code, newPassword }),
  changePassword: (oldPassword, newPassword) => T.core.invoke("change_password", { oldPassword, newPassword }),
  rotateRecovery: password => T.core.invoke("rotate_recovery", { password }),
  chronosWidgetRefresh: () => T.core.invoke("chronos_widget_refresh"),
  chronosWidgetSet: timer => T.core.invoke("chronos_widget_set", { timer }),
  chronosWidgetTakeOpen: () => T.core.invoke("chronos_widget_take_open"),
  inboxWidgetTakeOpen: () => T.core.invoke("inbox_widget_take_open"),
  inboxWidgetShowKeyboard: () => T.core.invoke("inbox_widget_show_keyboard"),
  lock: () => T.core.invoke("lock"),

  /* синхронизация */
  driveCancel: () => T.core.invoke("drive_cancel"),
  syncStatus: () => T.core.invoke("sync_status"),
  syncNow: () => T.core.invoke("sync_now"),
  syncRebuild: (token = null, point = null) => T.core.invoke("sync_rebuild", {token,point}),
  syncResume: () => T.core.invoke("sync_resume"),
  syncActivity: (foreground, online = false) => T.core.invoke("sync_activity", { foreground, online }),
  driveAuthorize: ({ clientId = "", clientSecret = "" } = {}) => T.core.invoke("drive_authorize", { clientId, clientSecret }),
  syncConnect: target => T.core.invoke("sync_connect", { target: Object.assign({ kind: "drive", token: "", clientId: "", clientSecret: "", path: "" }, target) }),
  syncDisconnect: () => T.core.invoke("sync_disconnect"),
  savedDriveClient: password => T.core.invoke("sync_saved_drive_client", { password }),
  rclonePasswords: password => T.core.invoke("sync_rclone_passwords", { password }),
  folderAdd: (path, name, mode, exclude = []) => T.core.invoke("folder_add", { path, name, mode, exclude }),
  folderPlace: (id, path) => T.core.invoke("folder_place", { id, path }),
  folderPreview: id => T.core.invoke("folder_preview", { id }),
  folderSync: (id, action) => T.core.invoke("folder_sync", { id, action }),
  folderResolve: (id, keep) => T.core.invoke("folder_resolve", { id, keep }),
  folderForget: id => T.core.invoke("folder_forget", { id }),
  async pickFolder() {
    try { return await T.core.invoke("plugin:dialog|open", { options: { directory: true, multiple: false } }); }
    catch (e) { console.warn(e); return null; }
  },
  onSync(cb) { T.event.listen("hub://sync", e => cb(e.payload)); },
  onSyncProgress(cb) { T.event.listen("hub://sync-progress", e => cb(e.payload)); },
  onDataChanged(cb) { T.event.listen("hub://data-changed", e => cb(e.payload)); },
  /* пакеты: приложения и темы из папки или zip */
  inspectPackage: path => T.core.invoke("package_inspect", { path }),
  installPackage: (token,confirmRights=false) => T.core.invoke("package_install", { token, confirmRights }),
  uninstallApp: (id, data) => T.core.invoke("app_uninstall", { id, data }),
  removeTheme: id => T.core.invoke("theme_remove", { id }),
  async pickPackage(kind) {
    const options = kind === "folder" ? { directory: true, multiple: false } : { directory: false, multiple: false, filters: [{ name: "Архив приложения или темы", extensions: ["zip"] }] };
    try { return await T.core.invoke("plugin:dialog|open", { options }); } catch (e) { console.warn(e); return null; }
  },
  droppedPackage: path => T.core.invoke("dropped_package", { path }),
  readDroppedNotes: paths => T.core.invoke("read_dropped_notes", { paths }),
  readDroppedFile: path => T.core.invoke("read_dropped_file", { path }),
  saveAttachment: record => T.core.invoke("save_attachment", { record }),
  async saveExport(name, blob, { openPdf = false } = {}) {
    return T.core.invoke("save_export", new Uint8Array(await blob.arrayBuffer()), {
      headers: { "hub-filename": encodeURIComponent(name), ...(openPdf ? { "hub-open-pdf": "1" } : {}) },
    });
  },
  shareBookImage: /Android/i.test(navigator.userAgent)
    ? async blob => T.core.invoke("share_book_image", new Uint8Array(await blob.arrayBuffer())) : null,
  backupExport: password => T.core.invoke("backup_export", { password }),
  backupRestore: password => T.core.invoke("backup_restore", { password }),
  async onBackupProgress(callback) {
    return T.event.listen("hub://backup-progress", event => callback(event.payload));
  },
  async openUrl(url) { return T.core.invoke("plugin:opener|open_url", { url }); },
  onDragDrop({ enter, over, leave, drop }) {
    T.event.listen("tauri://drag-enter", e => enter(e.payload));
    T.event.listen("tauri://drag-over", e => over(e.payload));
    T.event.listen("tauri://drag-leave", () => leave());
    T.event.listen("tauri://drag-drop", e => drop(e.payload));
  },
  /* ПК: мини-окно, трей, автозапуск */
  quickCapture: (text, files) => T.core.invoke("quick_capture", { text, files }),
  onQuickCapture(cb) { T.event.listen("hub://inbox-captured", event => cb(event.payload)); },
  miniPicking: active => T.core.invoke("mini_picking", { active }),
  miniHide: () => T.core.invoke("mini_hide"),
  desktopPrefs: () => T.core.invoke("desktop_prefs"),
  desktopSet: (prefs) => T.core.invoke("desktop_set", prefs),
  desktopCaptureShortcut: shortcut => T.core.invoke("desktop_capture_shortcut", { shortcut }),
  desktopChronosShortcut: shortcut => T.core.invoke("desktop_chronos_shortcut", { shortcut }),
  openChronosPopup: () => T.core.invoke("desktop_chronos_popup"),
  onChronosActivity(cb) { T.event.listen("hub://chronos-popup-activity", () => cb()); },
  onLockRequest(cb) { T.event.listen("hub://lock-request", () => cb()); },
  /* своё окно без системной рамки: свернуть, развернуть, закрыть */
  get nativeWindow() { return !!(T.window && !/Android/i.test(navigator.userAgent)); },
  windowAction(kind) {
    const w = T.window.getCurrentWindow();
    if (kind === "min") return w.minimize();
    if (kind === "max") return w.toggleMaximize();
    if (kind === "close") return w.close();
  },
};

/* Заглушка для браузера: пароль хранится открыто в localStorage — только для разработки и тестов */
const LSP = "hubdev:";
const blobs = new Map();
let devOpen = false;
const devKeys = () => localStorage.getItem("hubdev-keys");
const devLocal = () => localStorage.getItem("hubdev-device-entry") === devKeys() && !!devKeys();
const devRecovery = () => localStorage.getItem("hubdev-recovery") || "7KQ2-M9XD-R4TW-HC8P-3VNJ-6YBF-Q2MS-W9EA";
function devGuard() { if (!devOpen) throw new Error("Хаб заперт"); }
/* мини-окно в браузере — отдельная страница, она всегда «заперта»: мысли ждут входа в hubdev-pending */
function devDrain() {
  let list = [];
  try { list = JSON.parse(localStorage.getItem("hubdev-pending") || "[]"); } catch { /* пусто */ }
  for (const { item, files = [] } of list.map(entry => entry.item ? entry : { item: entry })) {
    devSaveCapture({ ...item, createdWhileLocked: true }, files);
  }
  localStorage.removeItem("hubdev-pending");
}
function devSaveCapture(item, files) {
  for (const [index, file] of files.entries()) {
    const bytes = Uint8Array.from(atob(file.data), char => char.charCodeAt(0));
    blobs.set(`${LSP}hub:inbox-files/${item.id}/${index}`, new Blob([bytes], { type: file.type }));
  }
  localStorage.setItem(`${LSP}hub:inbox/${item.id}`, JSON.stringify(item));
}
const devCore = {
  async apps() {
    const ids = await (await fetch("apps/index.json")).json();
    const manifests = await Promise.all(ids.map(async id => {
      try { return { id, source: "builtin", manifest: await (await fetch(`apps/${id}/manifest.json`)).json() }; }
      catch (e) { console.warn("нет манифеста", id, e); return null; }
    }));
    return manifests.filter(Boolean);
  },
  // Browser storage has no prefix cursor. Enumerate keys once per search,
  // never reuse the snapshot across queries or profile changes.
  searchKeys() {
    devGuard();
    const groups = new Map();
    for (let i = 0, n = localStorage.length; i < n; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(LSP)) continue;
      const group = key.slice(0, key.indexOf("/", LSP.length) + 1);
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(key);
    }
    return groups;
  },
  async startup(ns) { return this.dump(ns, undefined, false, true); },
  async dump(ns, prefix, search, startup, groups) {
    devGuard();
    const deferred = [], json = Object.create(null), blobMeta = Object.create(null), pre = `${LSP}${ns}:`, match = prefix ? `${pre}${prefix}/` : pre;
    const keys = groups && prefix ? groups.get(pre + prefix.split("/")[0] + "/") || [] : null;
    for (let i = 0, n = keys ? keys.length : localStorage.length; i < n; i++) {
      const k = keys ? keys[i] : localStorage.key(i);
      if (!k.startsWith(match)) continue;
      const key = k.slice(pre.length);
      if (startup && ((ns === "knowledge" && key.startsWith("versions/")) ||
          (ns === "books" && /^(reviews|reading|materials)\//.test(key)))) deferred.push(key);
      else json[key] = JSON.parse(localStorage.getItem(k));
    }
    for (const [k, b] of blobs) if (k.startsWith(match)) blobMeta[k.slice(pre.length)] = { type: b.type, size: b.size };
    return { json, blobs: blobMeta, deferred };
  },
  async dumpKeys(ns, keys) {
    const json = Object.create(null), blobMeta = Object.create(null);
    for (const key of keys) {
      const value = await this.get(ns, key);
      if (value instanceof Blob) blobMeta[key] = { type: value.type, size: value.size };
      else if (value !== undefined) json[key] = value;
    }
    return { json, blobs: blobMeta };
  },
  async knowledgeNoteMetadata() {
    const { json } = await this.dump("knowledge", "notes");
    return Object.fromEntries(Object.entries(json).map(([key, note]) => [key, {
      createdAt:note?.createdAt,sourceCapturedAt:note?.sourceCapturedAt,sourceCaptureId:note?.sourceCaptureId,private:note?.private,hidden:note?.hidden,archived:note?.archived,conflict:note?.conflict,deletedAt:note?.deletedAt,purged:note?.purged,purging:note?.purging, id: note?.id, vaultId: note?.vaultId, folderId: note?.folderId, title:note?.title, updatedAt:note?.updatedAt, deleted:note?.deleted, trashedAt:note?.trashedAt,
    }]));
  },
  async get(ns, key) {
    devGuard();
    if (blobs.has(`${LSP}${ns}:${key}`)) return blobs.get(`${LSP}${ns}:${key}`);
    const v = localStorage.getItem(`${LSP}${ns}:${key}`);
    return v === null ? undefined : JSON.parse(v);
  },
  async set(ns, key, value) {
    devGuard();
    const k = `${LSP}${ns}:${key}`;
    if (value instanceof Blob) { localStorage.removeItem(k); blobs.set(k, value); return; }
    blobs.delete(k);
    localStorage.setItem(k, JSON.stringify(value));
  },
  async batch(ns, changes, active = () => {}) {
    active();
    devGuard();
    // В браузерном стенде не уступаем управление между записями и откатом.
    const undo = [];
    try {
      for (const {key, value} of changes) {
        const path = LSP + ns + ":" + key;
        undo.push({path, text:localStorage.getItem(path), file:blobs.get(path)});
        if (value instanceof Blob || value === undefined) localStorage.removeItem(path);
        else localStorage.setItem(path, JSON.stringify(value));
        if (value instanceof Blob) blobs.set(path, value); else blobs.delete(path);
      }
    } catch (error) {
      for (const {path, text, file} of undo.reverse()) {
        if (text === null) localStorage.removeItem(path); else localStorage.setItem(path, text);
        if (file) blobs.set(path, file); else blobs.delete(path);
      }
      throw error;
    }
    return [];
  },
  async remove(ns, key) { devGuard(); const k = `${LSP}${ns}:${key}`; localStorage.removeItem(k); blobs.delete(k); },
  appBase() { return new URL("hubapp/", location.href).href; },
  async calendarPermissions() { return { supported: false }; },
  async notify(title, body) { console.info("[уведомление]", title, body); },
  async info() { return { dataDir: "(браузер: localStorage этой страницы)", version: "dev" }; },
  async openDataDir() {},
  onHotkey() {},
  async windowFocused() { return document.hasFocus(); },

  async status() {
    const old = Object.keys(localStorage).some(k => k.startsWith(LSP));
    return { setupDone: !!devKeys(), unlocked: devOpen, hasOldData: old, platform: "pc", passwordOptional: devLocal() };
  },
  async setupCreate(password) {
    if (devKeys()) throw new Error("Хаб уже настроен");
    if (password !== null && [...password].length < 8) throw new Error("Пароль — не короче 8 знаков");
    const secret = password ?? crypto.randomUUID();
    if (password === null) localStorage.setItem("hubdev-device-entry", secret);
    localStorage.setItem("hubdev-keys", secret); devOpen = true; devDrain();
    return password === null ? "" : devRecovery();
  },
  async setupJoin() { throw new Error("В браузере синхронизации нет — только в приложении хаба"); },
  async unlock(password) { if (password !== devKeys() && !(password === null && devLocal())) throw new Error("Неверный пароль"); devOpen = true; devDrain(); },
  async passwordMatches(password) { return password === devKeys(); },
  async unlockWithRecovery(code, p) {
    if (code.replace(/[^0-9a-z]/gi, "").toUpperCase() !== devRecovery().replaceAll("-", "")) throw new Error("Ключ восстановления не подходит");
    if ([...p].length < 8) throw new Error("Пароль — не короче 8 знаков");
    localStorage.setItem("hubdev-keys", p); devOpen = true; devDrain();
  },
  async changePassword(o, n) {
    const enabling = o === null && devOpen && devLocal();
    if (!enabling && o !== devKeys()) throw new Error("Старый пароль неверный");
    if ([...n].length < 8) throw new Error("Пароль — не короче 8 знаков");
    localStorage.setItem("hubdev-keys", n);
    if (enabling) {
      localStorage.removeItem("hubdev-device-entry");
      return devRecovery();
    }
  },
  async rotateRecovery(password) {
    devGuard();
    if (password !== devKeys()) throw new Error("Неверный пароль");
    const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    const code = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => alphabet[byte % 32]).join("").match(/.{4}/g).join("-");
    localStorage.setItem("hubdev-recovery", code);
    return code;
  },
  async lock() { devOpen = false; },
  async syncStatus() { return { configured: false, kind: "", state: "off", message: "", lastSync: null, device: "browser", folders: [] }; },
  async syncNow() {},
  async driveCancel() {},
  async driveAuthorize() { throw new Error("В браузере синхронизации нет — только в приложении хаба"); },
  async syncConnect() { throw new Error("В браузере синхронизации нет — только в приложении хаба"); },
  async syncDisconnect() {},
  async rclonePasswords() { throw new Error("В браузере синхронизации нет"); },
  async folderAdd() { throw new Error("В браузере синхронизации нет"); },
  async folderPlace() {},
  async folderPreview() { return { upload: [], download: [], differ: [], same: 0 }; },
  async folderSync() { return []; },
  async folderResolve() {},
  async folderForget() {},
  async pickFolder() { return null; },
  onSync() {},
  onDataChanged() {},
  nativeWindow: false,
  windowAction() {},
  async inspectPackage() { throw new Error("Установка — только в приложении хаба"); },
  async installPackage() { throw new Error("Установка — только в приложении хаба"); },
  async uninstallApp() { throw new Error("Удаление — только в приложении хаба"); },
  async removeTheme(id) { await devCore.remove("hub", `themes/${id}`); await devCore.remove("hub", `themes/${id}/photo`); },
  async pickPackage() { return null; },
  onDragDrop() {},
  async quickCapture(text, files = []) {
    text = String(text).trim();
    if (!text && !files.length) throw new Error("Напишите мысль или прикрепите файл");
    if (!devKeys()) throw new Error("Хаб ещё не настроен — войдите в него хотя бы раз");
    const tags = [...new Set((text.match(/(^|\s)#([\p{L}\p{N}_-]+)/gu) || []).map(t => t.trim().slice(1).toLowerCase()))];
    const item = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8), text, created: new Date().toISOString(), device: "pc", tags };
    if (files.length) item.attachments = files.map(({ name, type, lastModified, data }) => ({ name, type, lastModified, size: atob(data).length }));
    if (devOpen) { devSaveCapture(item, files); return { status: "saved" }; }
    let list = [];
    try { list = JSON.parse(localStorage.getItem("hubdev-pending") || "[]"); } catch { /* пусто */ }
    list.push({ item, files }); localStorage.setItem("hubdev-pending", JSON.stringify(list));
    return { status: "sealed" };
  },
  async miniHide() {},
  async desktopPrefs() { return { closeToTray: true, autostart: false, pending: 0, dev: true }; },
  async desktopSet() {},
  onLockRequest() {},
};

const backend = inTauri ? tauriCore : devCore;
export const core = { ...backend };
for (const method of ["set", "remove", "batch"]) {
  core[method] = async (ns, input, ...args) => {
    const result = await backend[method](ns, input, ...args);
    const keys = method === "batch" ? input.map(row => row.key) : [input];
    window.dispatchEvent(new CustomEvent("hub-records-written", {detail:{ns, keys}}));
    return result;
  };
}

// Для сравнения старой копии достаточно типа вложения, без загрузки содержимого.
export async function recordPreview(ns, key) {
  if (inTauri) return T.core.invoke("data_preview", { ns, key });
  const json = await core.get(ns, key);
  return json instanceof Blob ? { blob: true } : json === undefined ? { del: true } : { json };
}
instrument(core);
