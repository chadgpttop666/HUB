/* host.js — песочницы приложений и сторона хаба в Hub API.
   Каждое приложение — iframe с sandbox="allow-scripts …" без allow-same-origin: у страницы «пустое»
   происхождение, она не видит ни хаб, ни другие приложения, ни их данные. Говорит только сообщениями.
   Страница собирается в srcdoc: хаб читает index.html приложения и вставляет в <head> политику CSP
   (сеть закрыта), <base> на папку приложения, токены темы, hub.css, данные приложения и hub-app.js. */
import { core } from "./core.js";
import { affectsSearch } from "./discovery.js";
import { affectsStatistics, chronosCategories, chronosTodayCard, readChronosActivity, statisticsDiary, statisticsReport } from "./statistics-data.js";
import { metricPrefix, publishMetric, readMetrics } from "./app-metrics.js";
import { calendarAction, reminderAction, confirmAppAlarm, checkedFiles, pickFiles } from "./app-api.js";
import { listKnowledgeTrash, changeKnowledgeTrash } from "./knowledge-trash.js";
import { knowledgeCard, migrateListNotes, publishBookFile, publishBookReview, receiveKnowledgeDelivery, undoKnowledgeDelivery } from "./knowledge-import.js";

const SANDBOX = "allow-scripts allow-downloads allow-modals";
const randomToken = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("");
const DELIVERY_DELAY = 4500;   // столько живёт «Отменить» после переноса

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

export class AppHost {
  constructor({ state, container, getTheme, getShortcuts, toast, onHotkey, onCard, onActivity, onOpenApp, onOpenMyDay, onOpenInbox, onPlanChange, onCelebrate }) {
    this.state = state;
    this.container = container;
    this.getTheme = getTheme;
    this.getShortcuts = getShortcuts;
    this.toast = toast;
    this.onHotkey = onHotkey;
    this.onCard = onCard;
    this.onActivity = onActivity || (() => {});
    this.onOpenApp = onOpenApp;
    this.onOpenMyDay = onOpenMyDay;
    this.onOpenInbox = onOpenInbox;
    this.onPlanChange = onPlanChange;
    this.onCelebrate = onCelebrate;
    this.apps = new Map();     // id → { id, manifest, source }
    this.frames = new Map();   // id → { iframe, loaded, inboxReady, sent:Set, queue:Promise }
    this.knowledgeDeliveries = { sent: new Set() };
    this.retracting = new Set();
    this.active = null;
    window.addEventListener("message", e => this.onMessage(e));
  }

  setApps(list) {
    for (const a of list) if (a && a.id && a.manifest) this.apps.set(a.id, a);
  }
  list() { return [...this.apps.values()]; }
  name(id) { const a = this.apps.get(id); return a ? a.manifest.name || id : id; }

  startBackgroundApps() {
    clearTimeout(this.backgroundTimer);
    const apps = this.list().filter(app => app.manifest.card &&
      !(app.source === "builtin" && ["knowledge", "chronos"].includes(app.id)));
    const next = () => {
      const app = apps.shift();
      if (!app) return;
      if (this.apps.get(app.id) === app && !this.frames.has(app.id)) this.ensure(app.id);
      if (apps.length) this.backgroundTimer = setTimeout(next, 400);
    };
    if (apps.length) this.backgroundTimer = setTimeout(next, 250);
  }

  /* все «куда перенести» из манифестов: [{ appId, type, label, name, icon }] */
  targets() {
    const out = [];
    for (const a of this.list()) {
      for (const acc of a.manifest.accepts || []) {
        if (!acc || !acc.type) continue;
        out.push({ appId: a.id, type: acc.type, label: acc.label || a.manifest.name, name: a.manifest.name || a.id, icon: a.manifest.icon || "package", files: acc.files === true });
      }
    }
    return out;
  }

  ensure(id) {
    if (this.frames.has(id)) return this.frames.get(id);
    const app = this.apps.get(id);
    if (!app) throw new Error(`нет приложения ${id}`);
    const iframe = document.createElement("iframe");
    iframe.className = "shell-frame";
    iframe.title = app.manifest.name || id;
    iframe.setAttribute("sandbox", SANDBOX);
    iframe.setAttribute("allow", "clipboard-write; autoplay; fullscreen; microphone 'none'; camera 'none'");
    iframe.hidden = true;
    iframe.dataset.app = id;
    this.container.appendChild(iframe);
    const f = { iframe, loaded: false, inboxReady: false, sent: new Set(), queue: Promise.resolve(), session: 0 };
    this.frames.set(id, f);
    this.reload(id);
    return f;
  }

  reload(id) {
    const f = this.frames.get(id);
    if (!f) return;
    return this.load(id, f).catch(e => {
      if (this.frames.get(id) !== f) return;
      console.error(e);
      this.toast(`«${this.name(id)}» не открылось: ${e.message || e}`, { tone: "danger", icon: "circle-alert", timeout: 8000 });
    });
  }

  async load(id, f) {
    const app = this.apps.get(id);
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
    const current = () => this.frames.get(id) === f && f.load === load;
    const [html, dump] = await Promise.all([entryHtml, f.queue.then(() => current() ? core.dump(id) : null)]);
    if (!current()) return;
    const session = f.session = randomToken();
    f.basis = new Map(Object.entries(dump.basis || {}));
    f.keys = new Set([...Object.keys(dump.json), ...Object.keys(dump.blobs)]);
    f.runtimeReady = false;
    f.watching = false;
    f.patches = new Map();
    f.patchId = 0;
    const boot = { appId: id, session, platform: document.documentElement.dataset.platform || "pc", data: dump.json, blobs: dump.blobs, theme: this.getTheme(), shortcuts: this.getShortcuts(), visible: this.active === id, statisticsScreen: f.statisticsScreen, metricWriter: app.manifest.permissions?.metrics === true };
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
      (["calendar", "chronos"].includes(id) && app.source === "builtin" ? `<script src="${escAttr(base)}_hub/activity-colors.js"></script>` : "") +
      (id === "chronos" && app.source === "builtin" ? `<script src="${escAttr(base)}_hub/chronos-time.js"></script>` : "") +
      (id === "books" && app.source === "builtin" ? `<script src="${escAttr(base)}_hub/book-score.js"></script>` : "") +
      (["statistics", "chronos"].includes(id) && app.source === "builtin" ? `<script src="${escAttr(base)}_hub/statistics-model.js"></script>` : "");
    const frameHtml = injectPrelude(html, prelude);
    if (ticket) {
      await core.appDocument(id, ticket, frameHtml, csp);
      if (!current()) { void core.appDocumentClose(ticket).catch(() => {}); return; }
      f.ticket = ticket;
    }
    f.inboxReady = false; f.sent.clear();
    f.iframe.addEventListener("load", () => {
      if (!current()) return;
      f.loaded = true;
      this.post(id, "app.visibility", this.active === id);
      this.post(id, "app.shortcuts", this.getShortcuts());
      if (f.pendingFiles) {
        this.post(id, "app.files", f.pendingFiles);
        f.pendingFiles = null;
      }
      if (f.pendingAction) {
        this.post(id, f.pendingAction.event, f.pendingAction.value);
        f.pendingAction = null;
      }
      if (f.refreshAfterLoad) {
        f.refreshAfterLoad = false;
        void this.refreshData(id);
      }
      void this.flushDeliveries(id);
    }, { once: true });
    if (ticket) f.iframe.src = appBase + "__document";
    else f.iframe.srcdoc = frameHtml;
  }

  remove(id) {
    const f = this.frames.get(id);
    if (f?.ticket) void core.appDocumentClose(f.ticket).catch(() => {});
    if (f) f.iframe.remove();
    this.frames.delete(id);
    clearTimeout(f?.deliveryTimer);
    if (this.active === id) this.active = null;
  }

  async flushBeforeLock() {
    const results = await Promise.all([...this.frames].map(async ([id, frame]) => {
      // Дожидаемся и обработчиков страницы, и уже принятых оболочкой записей.
      const ok = !frame.runtimeReady || await new Promise(resolve => {
        const token = randomToken();
        frame.flush = { token, resolve };
        this.post(id, "app.beforeLock", token);
      });
      await frame.queue;
      return ok;
    }));
    return results.every(Boolean);
  }

  /* замок: страницы приложений держат расшифрованные данные в памяти — убрать их целиком */
  reset() {
    clearTimeout(this.backgroundTimer);
    clearTimeout(this.chronosWidgetTimer);
    for (const id of this.frames.keys()) this.remove(id);
    clearTimeout(this.knowledgeDeliveries.deliveryTimer);
    this.knowledgeDeliveries = { sent: new Set() };
    clearTimeout(this.knowledgeCardTimer);
    this.knowledgeCardRequest = null;
    this.chronosCardRequest = null;
  }
  visible(id) { const f = this.frames.get(id); return !!(f && !f.iframe.hidden); }

  show(id, action, event = "today.action", statisticsScreen) {
    const previous = this.frames.get(this.active);
    const changed = this.active !== id;
    if (previous && changed) {
      previous.iframe.hidden = true;
      if (previous.loaded) this.post(this.active, "app.visibility", false);
    }
    this.active = id;
    if (!id) return;
    const f = this.ensure(id);
    f.statisticsScreen = statisticsScreen;
    f.iframe.hidden = false;
    if (changed && f.loaded) this.post(id, "app.visibility", true);
    if (action) {
      if (f.loaded) this.post(id, event, action);
      else f.pendingAction = { event, value: action };
    }
  }
  importRepetition(files) {
    const f = this.frames.get("repetition");
    if (!f || this.apps.get("repetition")?.source !== "builtin") return;
    if (f.loaded) this.post("repetition", "app.files", files);
    else f.pendingFiles = (f.pendingFiles || []).concat(files);
  }
  focus(id) { const f = this.frames.get(id); if (f && this.active === id) f.iframe.focus(); }

  post(id, event, payload) {
    const f = this.frames.get(id);
    if (f && f.iframe.contentWindow) f.iframe.contentWindow.postMessage({ __hub: 1, session: f.session, event, payload }, "*");
  }
  stopChronosTimer(id) {
    const frame = this.ensure("chronos");
    const event = "chronos.today-stop", value = { id };
    if (frame.loaded) this.post("chronos", event, value);
    else frame.pendingAction = { event, value };
  }
  broadcastTheme() { const t = this.getTheme(); for (const id of this.frames.keys()) this.post(id, "theme", t); }
  broadcastShortcuts() { const keys = this.getShortcuts(); for (const id of this.frames.keys()) this.post(id, "app.shortcuts", keys); }
  trashChanged() {
    if (this.active === "nine-lists" && this.apps.get("nine-lists")?.source === "builtin") this.post("nine-lists", "inbox.trash-changed");
  }

  knowledgeChanged(keys) {
    if (!keys?.length || keys.some(key => key.startsWith("trash/"))) this.trashChanged();
    if (!keys?.length || keys.some(key => /^(notes|folders|vaults|trash)\//.test(key))) this.refreshKnowledgeCard();
  }

  refreshKnowledgeCard() {
    if (this.apps.get("knowledge")?.source !== "builtin" || this.frames.has("knowledge")) return;
    clearTimeout(this.knowledgeCardTimer);
    const request = this.knowledgeCardRequest = Symbol();
    this.knowledgeCardTimer = setTimeout(async () => {
      if (this.frames.has("knowledge")) return;
      try {
        const card = sanitizeCard(await knowledgeCard());
        if (this.knowledgeCardRequest === request && !this.frames.has("knowledge") &&
            this.state.cards.knowledge?.main !== card.main) this.state.setCard("knowledge", card);
      } catch (error) {
        if (this.knowledgeCardRequest === request) console.warn("Карточка Базы знаний не обновилась", error);
      }
    }, 75);
  }

  projectInboxChanged() {
    if (this.active === "nine-lists" && this.apps.get("nine-lists")?.source === "builtin") this.post("nine-lists", "inbox.project-step-changed");
  }

  refreshPhoneChronos() {
    if (document.documentElement.dataset.platform !== "phone" ||
        this.apps.get("chronos")?.source !== "builtin" || !core.chronosWidgetRefresh) return;
    clearTimeout(this.chronosWidgetTimer);
    this.chronosWidgetTimer = setTimeout(() => {
      void core.chronosWidgetRefresh().catch(error => console.warn("Виджет Хроноса не обновился", error));
    }, 120);
  }

  activityChanged(keys) {
    if (!keys?.length || keys.some(key => key.startsWith("records/r-") || key === "settings/pinned")) this.refreshPhoneChronos();
    if (keys?.length && !keys.some(key => key.startsWith("records/r-") || key.startsWith(window.HubActivityColors.prefix))) return;
    this.onPlanChange?.();
    void this.refreshChronosCard();
    if (this.apps.get("chronos")?.source === "builtin") this.post("chronos", "chronos.categories-changed");
    for (const [id, event] of [["calendar", "calendar.activity-changed"], ["statistics", "stats.activity-changed"]]) {
      if (this.apps.get(id)?.source === "builtin") this.post(id, event);
    }
    if (this.apps.get("repetition")?.source === "builtin") this.post("repetition", "stats.diary-changed");
  }

  async refreshChronosCard() {
    if (this.apps.get("chronos")?.source !== "builtin") return;
    const request = this.chronosCardRequest = Symbol();
    try {
      const card = await chronosTodayCard(id => this.apps.get(id)?.source === "builtin");
      if (this.chronosCardRequest === request && JSON.stringify(this.state.cards.chronos) !== JSON.stringify(card)) {
        this.state.setCard("chronos", card);
      }
    } catch (error) {
      if (this.chronosCardRequest === request) console.warn("Карточка Хроноса не обновилась", error);
    }
  }

  statisticsChanged(id, keys) {
    if (id === "repetition" && this.apps.get(id)?.source === "builtin" && (!keys?.length || keys.includes("localstorage/tb-plan"))) this.onPlanChange?.();
    if (this.apps.get(id)?.source === "builtin" && this.apps.get("repetition")?.source === "builtin" &&
      ((id === "repetition" && affectsStatistics(id, keys)) || id === "statistics")) {
      this.post("repetition", "stats.diary-changed");
    }
    const localSource = (id === "hub" || this.apps.get(id)?.source === "builtin") && affectsStatistics(id, keys);
    const metricSource = this.apps.get(id)?.manifest.permissions?.metrics === true && (!keys?.length || keys.some(key => key.startsWith(metricPrefix)));
    if (this.apps.get("statistics")?.source === "builtin" && (localSource || metricSource)) {
      this.post("statistics", "stats.report-changed");
    }
    if (id === "statistics" && (!keys?.length || keys.some(key => /^(categories|category-display|activity-categories|assignments)\//.test(key)))) {
      this.onPlanChange?.();
      if (this.apps.get("chronos")?.source === "builtin") this.post("chronos", "chronos.categories-changed");
      this.post("statistics", "stats.report-changed");
    }
  }

  enqueue(frame, operation) {
    const job = frame.queue.then(operation);
    frame.queue = job.catch(() => {});
    return job;
  }

  refreshData(id, keys) {
    const frame = this.frames.get(id);
    if (!frame) return;
    if (!frame.loaded) { frame.refreshAfterLoad = true; return; }
    if (!frame.watching) return this.reload(id);
    const session = frame.session;
    const job = this.enqueue(frame, async () => {
      if (this.frames.get(id) !== frame || frame.session !== session) return;
      const batches = [];
      if (Array.isArray(keys) && keys.length && core.dumpKeys) {
        for (let i = 0; i < keys.length; i += 256) batches.push(keys.slice(i, i + 256));
      } else batches.push(null);
      for (const batch of batches) {
        const partial = batch && await core.dumpKeys(id, batch);
        const dump = partial || await core.dump(id);
        if (this.frames.get(id) !== frame || frame.session !== session) return;
        const names = batch || [...new Set([...frame.keys, ...Object.keys(dump.json), ...Object.keys(dump.blobs)])];
        const patch = names.map(key => Object.hasOwn(dump.json, key) ? { key, value: dump.json[key] }
          : Object.hasOwn(dump.blobs, key) ? { key, blob: dump.blobs[key] } : { key, deleted: true });
        if (!patch.length) continue;
        const token = ++frame.patchId;
        if (frame.patches.size >= 64) frame.patches.delete(frame.patches.keys().next().value);
        frame.patches.set(token, { patch, basis: dump.basis || {} });
        this.post(id, "data.patch", { token, patch });
      }
    });
    return job.catch(error => {
      if (this.frames.get(id) === frame) this.toast(`Не удалось обновить «${this.name(id)}» — ${error.message || error}`, { tone: "warning" });
    });
  }

  /* доставки в приложения */
  isKnowledgeDelivery(delivery) {
    return delivery.type === "notes" && this.apps.get("knowledge")?.source === "builtin" &&
      ["knowledge", "nine-lists"].includes(delivery.appId) && this.apps.get(delivery.appId)?.source === "builtin";
  }

  async flushDeliveries(id) {
    const jobs = [];
    if (["knowledge", "nine-lists"].includes(id)) {
      const queue = this.knowledgeDeliveries;
      const current = () => this.knowledgeDeliveries === queue;
      jobs.push(this.flushDeliveryQueue(queue, current, d => this.isKnowledgeDelivery(d) && !this.state.accepted(d), async (d, files) => {
        const active = () => { if (!current()) throw new Error("Сеанс доставки завершён"); };
        const changed = await receiveKnowledgeDelivery(d, files, active);
        active();
        await this.state.acceptDelivery({ ...d, appId: "knowledge" });
        queue.sent.delete(d.id);
        if (!current()) return;
        this.statisticsChanged("knowledge", changed);
        this.knowledgeChanged(changed);
        if (changed.length) void this.refreshData("knowledge", changed);
      }));
    }
    const matches = d => d.appId === id && !this.isKnowledgeDelivery(d) && !this.state.accepted(d);
    if (this.state.deliveries.some(matches)) {
      const frame = this.ensure(id);
      if (frame.loaded && frame.inboxReady) {
        const session = frame.session;
        jobs.push(this.flushDeliveryQueue(frame, () => this.frames.get(id) === frame && frame.session === session,
          matches, (d, files) => this.post(id, "inbox.items", [{ id: d.id, type: d.type, label: d.label,
            item: files.length ? { ...d.item, files } : d.item }])));
      }
    }
    await Promise.all(jobs);
  }

  async flushDeliveryQueue(queue, current, matches, deliver) {
    clearTimeout(queue.deliveryTimer);
    if (queue.hydrating || !current()) return;
    const inInbox = item => this.state.openItems().some(entry => entry.id === item.id) || this.state.trashItems.some(entry => entry.id === item.id);
    const canSend = d => matches(d) && !queue.sent.has(d.id) && !this.retracting.has(d.id) && !inInbox(d.item);
    const now = Date.now();
    const due = this.state.deliveries.filter(d => Date.parse(d.notBefore) <= now && canSend(d));
    const retry = new Set();
    queue.hydrating = true;
    try {
      for (const d of due) {
        try {
          const files = await this.state.readAttachments(d.item);
          if (!current()) return;
          if (!canSend(d) || !this.state.deliveries.some(item => item.id === d.id)) continue;
          queue.sent.add(d.id);
          await deliver(d, files);
        } catch {
          queue.sent.delete(d.id);
          retry.add(d.id);
        }
        if (!current()) return;
      }
    } finally {
      queue.hydrating = false;
      if (current()) {
        const next = this.state.deliveries.reduce((at, d) => canSend(d)
          ? Math.min(at, retry.has(d.id) ? Date.now() + 8000 : Date.parse(d.notBefore) || Infinity) : at, Infinity);
        if (Number.isFinite(next)) queue.deliveryTimer = setTimeout(() => {
          void this.flushDeliveryQueue(queue, current, matches, deliver);
        }, Math.max(0, next - Date.now()) + 50);
      }
    }
  }
  flushAll() { for (const id of new Set(this.state.deliveries.map(d => d.appId))) if (this.apps.has(id)) this.flushDeliveries(id); }

  migrateNotes(active) {
    if (this.apps.get("knowledge")?.source !== "builtin" || this.apps.get("nine-lists")?.source !== "builtin") return;
    if (this.noteMigration) {
      this.notesChangedDuringMigration = true;
      return this.noteMigration;
    }
    const moved = (key, changed) => {
      this.statisticsChanged("knowledge", changed);
      this.knowledgeChanged(changed);
      if (changed.length) void this.refreshData("knowledge", changed);
      void this.refreshData("nine-lists", [key]);
    };
    this.noteMigration = (async () => {
      let count;
      do {
        this.notesChangedDuringMigration = false;
        count = await migrateListNotes(active, moved);
      } while (this.notesChangedDuringMigration && active());
      return count;
    })().then(count => {
      if (count && active()) this.toast(`Перенесём оставшиеся заметки после синхронизации вложений (${count})`, { icon: "cloud" });
    }).catch(error => {
      if (active()) this.toast(error.message, { tone: "warning", icon: "triangle-alert" });
    }).finally(() => { this.noteMigration = null; });
    return this.noteMigration;
  }

  async transfer(item, target) {
    if (item.attachments?.length && !target.files) throw new Error("Приложение не принимает вложения");
    if (!this.isKnowledgeDelivery(target)) this.ensure(target.appId);
    const d = await this.state.deliver(item, target, DELIVERY_DELAY);
    void this.flushDeliveries(target.appId);
    return d;
  }

  async undoTransfer(delivery) {
    const { id, appId, item } = delivery;
    const frame = this.frames.get(appId);
    const knowledge = this.isKnowledgeDelivery(delivery);
    const sent = knowledge ? this.knowledgeDeliveries.sent : frame?.sent;
    if (this.retracting.has(id)) return false;
    this.retracting.add(id);
    try {
      if (sent?.has(id) && this.state.deliveries.some(d => d.id === id)) {
        await new Promise((resolve, reject) => {
          const finish = error => {
            clearTimeout(timeout);
            this.state.removeEventListener("change", settled);
            if (error) reject(error); else resolve();
          };
          const settled = () => {
            if (!this.state.deliveries.some(d => d.id === id)) finish();
          };
          const timeout = setTimeout(() => {
            if (this.state.deliveries.some(d => d.id === id)) finish(new Error("Приложение ещё принимает карточку. Повторите отмену."));
            else finish();
          }, 15000);
          this.state.addEventListener("change", settled);
        });
      }
      const pending = this.state.deliveries.some(d => d.id === id);
      if (knowledge) {
        const undo = () => undoKnowledgeDelivery(delivery, async () => {
          await this.state.restoreDeliveryItem(item);
          if (pending) await this.state.cancelDelivery(id);
          await this.state.forgetMove(id);
        }, pending);
        const changed = await (frame ? this.enqueue(frame, undo) : undo());
        if (!changed) return false;
        this.statisticsChanged("knowledge", changed);
        this.knowledgeChanged(changed);
        if (changed.length) void this.refreshData("knowledge", changed);
        return true;
      }
      if (appId !== "nine-lists" || this.apps.get(appId)?.source !== "builtin") {
        if (!pending) return false;
        await this.state.restoreDeliveryItem(item);
        await this.state.cancelDelivery(id);
        return true;
      }
      const key = `records/${item.id}`;
      const undo = async () => {
        const { json, basis } = await core.dumpKeys(appId, [key, "organization"]);
        const entry = json[key];
        const placements = json.organization?.placements || {};
        const placement = Object.hasOwn(placements, item.id) && placements[item.id];
        const moved = placement && (placement.recordRevision ?? null) === (entry?.placementRevision ?? null);
        if (entry && (entry.inboxDeliveryId !== id || moved)) throw new Error("Запись в списке уже изменили");
        if (!entry && !pending) return this.state.items.some(existing => existing.id === item.id);
        // Оригинал и его вложения должны быть доступны до удаления записи из списка.
        await this.state.restoreDeliveryItem(item);
        if (pending) await this.state.cancelDelivery(id);
        if (entry) await core.remove(appId, key, basis?.[key] || {});
        return true;
      };
      const restored = await (frame ? this.enqueue(frame, undo) : undo());
      if (restored) {
        await this.state.forgetMove(id);
        this.statisticsChanged(appId, [key]);
        void this.refreshData(appId, [key]);
      }
      return restored;
    } finally {
      this.retracting.delete(id);
      if (this.state.deliveries.some(d => d.id === id)) void this.flushDeliveries(appId);
    }
  }

  async onMessage(e) {
    let id = null, f = null;
    for (const [fid, fr] of this.frames) if (fr.iframe.contentWindow === e.source) { id = fid; f = fr; break; }
    if (!id) return;
    const m = e.data;
    if (e.origin !== "null" || !m || m.__hub !== 1 || typeof m.method !== "string" || m.session !== f.session) return;
    const reply = (result, error) => {
      if (!m.id) return;
      e.source.postMessage({ __hub: 1, session: m.session, reply: m.id, result, error: error ? String(error.message || error) : undefined }, "*");
    };
    const p = m.params || {};
    const current = () => {
      if (this.frames.get(id) !== f || f.session !== m.session) throw new Error("Сеанс приложения завершён");
    };
    const active = () => {
      current();
      if (this.active !== id) throw new Error("Откройте приложение для этого действия");
    };
    const permission = name => {
      if (this.apps.get(id)?.manifest.permissions?.[name] !== true) throw new Error(`В манифесте приложения нужно разрешение ${name}`);
    };
    const alarm = async at => {
      permission("reminders");
      active();
      await confirmAppAlarm(this.name(id), at);
      active();
    };
    try {
      switch (m.method) {
        case "app.runtimeReady": f.runtimeReady = true; break;
        case "app.flushed":
          if (f.flush && p.token === f.flush.token) {
            f.flush.resolve(p.ok === true);
            f.flush = null;
          }
          break;
        case "data.get": reply(await core.get(id, String(p.key))); break;
        case "chronos.widget":
          if (id !== "chronos" || this.apps.get(id)?.source !== "builtin") throw new Error("Доступно встроенному Хроносу");
          await core.chronosWidgetSet?.(p.timer);
          reply(true);
          break;
        case "data.watch": f.watching = true; reply(true); break;
        case "data.refresh": if (f.watching) void this.refreshData(id, [String(p.key)]); break;
        case "data.seen": {
          const delivery = f.patches.get(p.token);
          if (!delivery) break;
          f.patches.delete(p.token);
          const applied = new Set(Array.isArray(p.keys) ? p.keys : []);
          for (const change of delivery.patch) if (applied.has(change.key)) {
            const key = change.key;
            f.basis.set(key, Object.hasOwn(delivery.basis, key) ? delivery.basis[key] : {});
            if (change.deleted) f.keys.delete(key); else f.keys.add(key);
          }
          break;
        }
        case "data.set":
        case "data.remove": {
          const revisions = f.basis;
          const key = String(p.key);
          const job = this.enqueue(f, async () => {
            current();
            const basis = revisions.get(key) || {};
            const saved = m.method === "data.set" ? await core.set(id, key, p.value, basis) : await core.remove(id, key, basis);
            if (saved && typeof saved === "object") revisions.set(key, saved);
            if (m.method === "data.set") f.keys.add(key); else f.keys.delete(key);
            if (id === "chronos" && this.apps.get(id)?.source === "builtin") this.activityChanged([key]);
            if (id === "knowledge" && this.apps.get(id)?.source === "builtin") this.knowledgeChanged([key]);
            if(id==="books"||id==="calendar")window.dispatchEvent(new Event("hub-rule-input"));
            if (affectsSearch(id, [key])) window.dispatchEvent(new Event("hub-search-refresh"));
            this.statisticsChanged(id, [key]);
          });
          try { await job; reply(true); }
          catch (err) {
            this.toast(`«${this.name(id)}»: не сохранилось — ${err.message || err}`, { tone: "danger", icon: "circle-alert", timeout: 8000 });
            reply(undefined, err);
          }
          break;
        }
        case "inbox.add": {
          const files = checkedFiles(p.files);
          if (files.length) { permission("files"); active(); }
          const item = await this.state.addWithFiles(p.text, { tags: Array.isArray(p.tags) ? p.tags : [], source: id }, files, files.length ? active : undefined);
          reply(item ? { id: item.id } : null);
          break;
        }
        case "inbox.project-step.list":
        case "inbox.project-step.send":
        case "inbox.project-step.completed": {
          if (id !== "nine-lists" || this.apps.get(id)?.source !== "builtin") throw new Error("Доступно встроенным «9 спискам»");
          active();
          if (m.method === "inbox.project-step.list") {
            reply(this.state.items.filter(item => item.projectStep).map(item => item.id));
            break;
          }
          const valid = value => typeof value === "string" && /^[a-z0-9-]{1,60}$/.test(value);
          if (!valid(p.projectId) || !valid(p.stepId)) throw new Error("Шаг проекта отсутствует");
          await this.enqueue(f, async () => {
            const step = await core.get(id, `project-steps/${p.projectId}/${p.stepId}`);
            const taskId = `project-step-${p.projectId}-${p.stepId}`;
            if (step?.id !== p.stepId || step.projectId !== p.projectId || step.linkedTaskId !== taskId) throw new Error("Шаг проекта отсутствует");
            active();
            const item = this.state.items.find(entry => entry.id === taskId);
            if (m.method === "inbox.project-step.completed") {
              if (item && step.completed) {
                await this.state.deliver(item, { appId: id, type: "backlog", label: "Бэклог" }, 0);
                void this.flushDeliveries(id);
              }
            } else if (!step.completed && !item && !this.state.trashItems.some(entry => entry.id === taskId) &&
              !this.state.deliveries.some(delivery => delivery.item.id === taskId) && !await core.get(id, `records/${taskId}`)) {
              active();
              const parent = await core.get(id, `records/${step.projectId}`);
              if (!parent || parent.trashedAt) throw new Error("Проект отсутствует");
              await this.state.restoreDeliveryItem({ id: taskId, text: step.text, source: id, tags: [], created: new Date().toISOString(),
                projectStep: { projectId: p.projectId, stepId: p.stepId } });
            }
          });
          reply(true);
          break;
        }
        case "inbox.trash.list":
        case "inbox.trash.restore":
        case "inbox.trash.purge":
        case "inbox.trash.file": {
          if (id !== "nine-lists" || this.apps.get(id)?.source !== "builtin") throw new Error("Доступно встроенным «9 спискам»");
          active();
          if (m.method === "inbox.trash.list") {
            const knowledge = this.apps.get("knowledge")?.source === "builtin" ? await listKnowledgeTrash() : [];
            active();
            reply([...this.state.trashItems.map(entry => ({ ...entry, trashOrigin: "inbox" })), ...knowledge]);
          } else if (p.origin === "knowledge" && (m.method === "inbox.trash.restore" || m.method === "inbox.trash.purge")) {
            if (this.apps.get("knowledge")?.source !== "builtin") throw new Error("База знаний недоступна");
            const keys = new Set();
            try {
              reply(await this.enqueue(f, () => changeKnowledgeTrash({
                id: p.id, trashedAt: p.trashedAt, purge: m.method === "inbox.trash.purge", active, changed: keys,
              })));
            } finally {
              if (keys.size) {
                void this.refreshData("knowledge", [...keys]);
                this.knowledgeChanged([...keys]);
              }
            }
          } else if (m.method === "inbox.trash.restore") reply(await this.state.setTrashed(String(p.id), false));
          else if (m.method === "inbox.trash.purge") reply(await this.state.purgeTrashItem(String(p.id), String(p.trashedAt)));
          else {
            const item = this.state.trashItems.find(entry => entry.id === p.id && !entry.purging);
            const file = await this.state.readAttachment(item, p.index);
            active();
            reply(file);
          }
          break;
        }
        case "inbox.ready": f.inboxReady = true; this.flushDeliveries(id); break;
        case "inbox.ack": {
          const expected = String(p.id);
          if (!f.sent.has(expected) || !this.state.deliveries.some(d => d.id === expected && d.appId === id)) break;
          try {
            const delivery = this.state.deliveries.find(d => d.id === expected && d.appId === id);
            if (p.ok === false) {
              await this.state.restoreDeliveryItem(delivery.item);
              await this.state.cancelDelivery(expected);
              this.toast(`«${this.name(id)}» не приняло элемент — он вернулся в корзину`, { tone: "warning", icon: "triangle-alert", timeout: 6000 });
            } else await this.state.acceptDelivery(delivery);
          } finally { f.sent.delete(expected); }
          break;
        }
        case "today.set": {
          const card = p.card && typeof p.card === "object" ? sanitizeCard(p.card) : null;
          if (card && id === "chronos" && this.apps.get(id)?.source === "builtin" && /^[a-zA-Z0-9._-]{1,90}$/.test(p.card.timer || "")) card.timer = p.card.timer;
          this.state.setCard(id, card);
          this.onCard?.(id);
          reply(true);
          break;
        }
        case "achievements.show": {
          active();
          if (id !== "nine-lists" || this.apps.get(id)?.source !== "builtin" || !["task", "project"].includes(p.kind)) throw Error("Действие недоступно");
          this.onCelebrate?.(p.kind);
          reply(true);
          break;
        }
        case "calendar.permissions": {
          if (id !== "calendar" || this.apps.get(id)?.source !== "builtin") throw new Error("Доступно встроенному календарю");
          const request = this.active === id && ["notifications", "exact"].includes(p.request) ? p.request : "";
          reply(await core.calendarPermissions(request));
          break;
        }
        case "stats.report": {
          active();
          if (id !== "statistics" || this.apps.get(id)?.source !== "builtin") throw new Error("Отчёт доступен встроенной Статистике");
          const report = await statisticsReport(p.first, p.after, app => this.apps.get(app)?.source === "builtin", this.state);
          report.metrics = await readMetrics(this.list().filter(app => app.manifest.permissions?.metrics === true), p.first, p.after);
          current();
          reply(report);
          break;
        }
        case "metrics.publish": {
          permission("metrics");
          active();
          const key = await this.enqueue(f, () => { current(); return publishMetric(id, p); });
          current();
          this.statisticsChanged(id, [key]);
          reply(true);
          break;
        }
        case "stats.diary": {
          active();
          const builtin = app => this.apps.get(app)?.source === "builtin";
          if (!builtin(id) || !builtin("statistics") ||
            !(id === "statistics" || id === "repetition" && f.statisticsScreen === "planner")) {
            throw new Error("История доступна встроенной Статистике");
          }
          const diary = await statisticsDiary(p.first, p.after, builtin);
          current();
          reply(diary);
          break;
        }
        case "stats.screen": {
          active();
          if (this.apps.get(id)?.source !== "builtin" || this.apps.get("statistics")?.source !== "builtin") {
            throw new Error("Экран доступен встроенным приложениям");
          }
          const screens = id === "statistics" ? ["dashboard", "overview", "categories", "planner", "review", "diary-settings", "my-day", "chronos", "inbox", "lists", "knowledge", "calendar", "books"] :
            id === "repetition" ? ["overview", "planner", "categories", "my-day"] : id === "chronos" ? ["categories"] : [];
          if (!screens.includes(p.open) || (["planner", "review", "diary-settings"].includes(p.open)
            && this.apps.get("repetition")?.source !== "builtin")) throw new Error("Такой экран недоступен");
          const date = window.HubCalendar.validDate(p.date) ? p.date : undefined;
          if (p.open === "my-day") { this.onOpenMyDay?.(date); reply(true); break; }
          if (p.open === "categories") {
            if (this.apps.get("chronos")?.source !== "builtin") throw new Error("Хронос недоступен");
            this.onOpenApp("chronos", { open: "categories", date }, "app.open"); reply(true); break;
          }
          if (p.open === "inbox") { this.onOpenInbox?.(); reply(true); break; }
          const sources = { chronos: "chronos", lists: "nine-lists", knowledge: "knowledge", calendar: "calendar", books: "books" };
          if (Object.hasOwn(sources, p.open)) {
            const target = sources[p.open];
            if (this.apps.get(target)?.source !== "builtin") throw new Error("Приложение недоступно");
            const open = { calendar: "date", chronos: "journal" }[p.open];
            this.onOpenApp(target, { open, date }, "app.open"); reply(true); break;
          }
          this.onOpenApp("statistics", { open: p.open, date }, "app.open");
          reply(true);
          break;
        }
        case "chronos.categories": {
          active();
          const builtin = app => this.apps.get(app)?.source === "builtin";
          if (id !== "chronos" || !builtin(id) || !builtin("statistics")) throw new Error("Категории доступны встроенному Хроносу");
          const result = await chronosCategories(builtin, p.first, p.after);
          current(); reply(result);
          break;
        }
        case "chronos.category.set": {
          active();
          const builtin = app => this.apps.get(app)?.source === "builtin";
          if (id !== "chronos" || !builtin(id) || !builtin("statistics")) throw new Error("Категории доступны встроенному Хроносу");
          const key = await this.enqueue(f, async () => {
            const { blocks, settings, records } = await chronosCategories(builtin);
            active();
            const { activityName, activityKey } = window.HubStatisticsModel;
            const labels = new Map([["blocks", "Учебные блоки"], ...blocks.map(item => [item.id, item.name]),
              ...Object.entries(settings).filter(([key, value]) => key.startsWith("categories/") && typeof value === "string")
                .map(([key, value]) => [key.slice(11), value]), ["unassigned", "Без категории"]]);
            let key, value;
            if (p.kind === "add") {
              value = typeof p.name === "string" && p.name.trim();
              if (!value || value.length > 60 || [...labels.values()].some(name => name.toLocaleLowerCase("ru") === value.toLocaleLowerCase("ru"))) {
                throw new Error("Укажите новое название категории до 60 знаков");
              }
              key = `categories/custom-${randomToken()}`;
            } else if (p.kind === "assign" && labels.has(p.category) && typeof p.name === "string" &&
              records.some(record => activityName(record.name) === p.name)) {
              key = activityKey(p.name); value = { ...settings[key], [p.name]: p.category };
            } else if (labels.has(p.category) && (p.kind === "color" && window.HubCalendar.validColor(p.value) ||
              p.kind === "priority" && p.category !== "unassigned" && typeof p.value === "boolean")) {
              key = `category-display/${p.category}`; value = { ...settings[key], [p.kind]: p.value };
            } else throw new Error("Проверьте настройку категории");
            await core.set("statistics", key, value);
            return key;
          });
          this.statisticsChanged("statistics", [key]);
          await this.refreshData("statistics", [key]);
          current(); reply(true);
          break;
        }
        case "calendar.activity":
        case "stats.activity": {
          const reader = m.method === "calendar.activity" ? "calendar" : "statistics";
          if (id !== reader || this.apps.get(id)?.source !== "builtin") throw new Error("Журнал доступен встроенному приложению");
          const entries = await readChronosActivity(app => this.apps.get(app)?.source === "builtin");
          current();
          reply(entries);
          break;
        }
        case "calendar.upsert":
        case "calendar.get":
        case "calendar.remove": {
          permission("calendar");
          const result = await this.enqueue(f, () => {
            current();
            return calendarAction(id, m.method, p.id, p.event, alarm);
          });
          reply(result.value);
          if (result.key) {
            this.statisticsChanged("calendar", [result.key]);
            void this.refreshData("calendar", [result.key]);
          }
          break;
        }
        case "reminders.schedule":
        case "reminders.cancel":
          permission("reminders");
          reply(await this.enqueue(f, () => {
            current();
            return reminderAction(id, m.method, p.id, p.reminder, alarm);
          }));
          break;
        case "reminders.permissions":
          permission("reminders");
          if (p.request) active();
          reply(await core.calendarPermissions(["notifications", "exact"].includes(p.request) ? p.request : ""));
          break;
        case "files.pick": {
          permission("files"); active();
          const files = await pickFiles(this.name(id), p);
          active(); reply(files);
          break;
        }
        case "files.openPdf":
        case "files.save": {
          permission("files"); active();
          const { name, blob } = p;
          if (typeof name !== "string" || !name.trim() || name.length > 200 || name === "." || name === ".." ||
            /[\\/:*?"<>|\x00-\x1f\x7f]/.test(name) || !(blob instanceof Blob)) throw new Error("Укажите файл и его имя");
          const openPdf = m.method === "files.openPdf";
          if (openPdf) {
            if (!["knowledge", "books"].includes(id) || this.apps.get(id)?.source !== "builtin" || !/\.pdf$/i.test(name) ||
              blob.size > 32 * 1024 * 1024 || !(await blob.slice(0, 5).text()).startsWith("%PDF-")) throw new Error("Выберите файл PDF до 32 МБ");
            active();
          }
          if (core.saveExport) reply(await core.saveExport(name, blob, { openPdf }));
          else {
            const url = URL.createObjectURL(openPdf ? new Blob([blob], { type: "application/pdf" }) : blob);
            const link = document.createElement("a");
            link.href = url;
            if (openPdf) { link.target = "_blank"; link.rel = "noopener"; }
            else link.download = name;
            document.body.append(link);
            link.click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(url), openPdf ? 60_000 : 1000);
            reply(true);
          }
          break;
        }
        case "books.knowledge": {
          active();
          if (id !== "books" || this.apps.get(id)?.source !== "builtin" || this.apps.get("knowledge")?.source !== "builtin") throw Error("Действие доступно встроенным «Книгам»");
          const note = await this.enqueue(f, () => publishBookReview(p.id, active));
          this.knowledgeChanged([`notes/${note}`]);
          await this.refreshData("knowledge", [`notes/${note}`]);
          reply({ id: note });
          break;
        }
        case "books.readFile": {
          active();
          if (id !== "books" || this.apps.get(id)?.source !== "builtin" || this.apps.get("knowledge")?.source !== "builtin") throw Error("Действие доступно встроенным «Книгам»");
          const result = await this.enqueue(f, () => publishBookFile(p.id, p.item, p.index, active));
          this.knowledgeChanged(result.changed);
          await this.refreshData("knowledge", result.changed);
          reply({ id: result.id });
          break;
        }
        case "books.publication": {
          active();
          if (id !== "books" || this.apps.get(id)?.source !== "builtin" || !["copy", "share"].includes(p.action)) throw Error("Действие доступно встроенным «Книгам»");
          if (!(p.blob instanceof Blob) || p.blob.type !== "image/png" || p.blob.size > 16 * 1024 * 1024 || p.blob.size < 8) throw Error("Проверьте размер и формат PNG");
          const signature = new Uint8Array(await p.blob.slice(0,8).arrayBuffer());
          if (signature.some((byte, i) => byte !== [137,80,78,71,13,10,26,10][i])) throw Error("Файл повреждён");
          active();
          if (p.action === "copy" && navigator.clipboard?.write && window.ClipboardItem) {
            await navigator.clipboard.write([new ClipboardItem({ "image/png": p.blob })]);
          } else if (p.action === "share" && core.shareBookImage) {
            await core.shareBookImage(p.blob);
          } else if (p.action === "share" && typeof p.name === "string" && navigator.share) {
            await navigator.share({ files: [new File([p.blob], "Книжная рецензия.png", { type: "image/png" })] });
          } else throw Error("На этом устройстве можно сохранить PNG в файл");
          reply(true);
          break;
        }
        case "apps.open": {
          active();
          const target = this.apps.get(p.appId);
          const allowed = this.apps.get(id)?.manifest.permissions?.openApps;
          if (!target || !Array.isArray(allowed) || !allowed.includes(p.appId)) throw new Error("Приложение не разрешено в permissions.openApps");
          if (navigator.userActivation && !navigator.userActivation.isActive) throw new Error("Откройте приложение кнопкой или другим действием пользователя");
          let action;
          if (p.action != null) {
            const { open, id: record } = p.action;
            if (!Array.isArray(target.manifest.actions) || typeof open !== "string" || !target.manifest.actions.includes(open)
              || (record !== undefined && (typeof record !== "string" || record.length > 128))) throw new Error("Приложение не поддерживает этот экран");
            action = { open, id: record, sourceApp: id };
            if (open === "book-file" && (id !== "books" || this.apps.get(id)?.source !== "builtin" || target.source !== "builtin")) throw Error("Действие доступно встроенным «Книгам»");
            if (open === "book-reading") {
              if (id !== "books" || this.apps.get(id)?.source !== "builtin" || target.source !== "builtin"
                || !/^[a-zA-Z0-9._-]{1,90}$/.test(record || "") || [".", ".."].includes(record)) throw Error("Проверьте книгу");
              const book = await core.get("books", `books/${record}`);
              active();
              if (book?.id !== record || typeof book.title !== "string") throw Error("Книга не найдена");
              action.title = book.title.slice(0, 162);
            }
          }
          this.onOpenApp(p.appId, action, "app.open");
          reply(true);
          break;
        }
        case "notify": {
          const text = String(p.text || ""), title = String(p.title || "");
          const visible = document.visibilityState === "visible" && await core.windowFocused();
          if (visible) this.toast(title ? `${title}: ${text}` : text, { icon: "bell", tone: p.tone || "" });
          else await core.notify(title || this.name(id), text);
          reply(true);
          break;
        }
        case "hotkey":
          if (p.key === "back" && this.active !== id) break;
          if (p.key === "undo" && (id !== "nine-lists" || this.active !== id || this.apps.get(id)?.source !== "builtin")) break;
          this.onHotkey(String(p.key || ""));
          break;
        case "activity": this.onActivity(); break;
        default: reply(undefined, new Error(`нет такой функции: ${m.method}`));
      }
    } catch (err) {
      if (!m.id) console.error(err);
      reply(undefined, err);
    }
  }
}

/* карточка — только данные, без разметки: хаб рисует её сам */
function sanitizeCard(c) {
  const str = (v, n) => (v == null ? undefined : String(v).slice(0, n));
  const out = { main: str(c.main, 200) || "", note: str(c.note, 300), done: !!c.done };
  if (c.action && c.action.label) out.action = { label: str(c.action.label, 40), open: str(c.action.open, 100) };
  if (Array.isArray(c.list)) out.list = c.list.slice(0, 12).map(x => ({ text: str(x && x.text, 120) || "", done: !!(x && x.done) }));
  return out;
}
