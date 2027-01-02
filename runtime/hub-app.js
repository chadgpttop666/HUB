document.addEventListener("contextmenu", event => event.preventDefault());
/* hub-app.js — обвязка приложения внутри Хаба: window.hub (Hub API) и подмены браузерных хранилищ.

   Хаб подставляет этот файл в страницу каждого приложения до его собственных скриптов.
   Страница приложения открыта в песочнице (iframe без allow-same-origin), поэтому:
   - localStorage, sessionStorage, indexedDB и Notification браузера ей недоступны — здесь их подмены;
   - начальные данные приложения хаб отдаёт при запуске (window.__HUB_BOOT__), чтение идёт из памяти,
     запись уходит в хаб сообщением и сохраняется в файлы на диске.
   Больше ничего приложение не видит: ни чужих данных, ни файлов, ни сети. */
(function () {
  "use strict";
  if (window.hub && window.hub.__ready) return;

  var boot = window.__HUB_BOOT__ || {};
  try { delete window.__HUB_BOOT__; } catch (e) { window.__HUB_BOOT__ = undefined; }
  var host = window.parent;
  var appId = boot.appId || "app";
  var session = boot.session;
  var visible = boot.visible !== false;
  var shortcuts = boot.shortcuts || {};
  var checkpoint, savedScroll = boot.resume?.scroll || 0, restoreScroll = !!boot.resume;
  if (["calendar","chronos","challenges"].includes(appId)) {
    window.addEventListener("scroll",function () {
      // Chromium can send a synthetic scroll to zero after display:none,
      // before the visibility message reaches this sandbox.
      if (visible && !restoreScroll && (window.scrollY || document.body?.offsetHeight)) savedScroll = window.scrollY;
    },{passive:true});
  }

  /* ───────── связь с хабом ───────── */
  var seq = 0, waiting = {};
  function call(method, params, transfer) {
    return new Promise(function (resolve, reject) {
      var id = ++seq;
      waiting[id] = { resolve: resolve, reject: reject };
      host.postMessage({ __hub: 1, session: session, id: id, method: method, params: params || {} }, "*", transfer || []);
    });
  }
  function send(method, params) { host.postMessage({ __hub: 1, session: session, method: method, params: params || {} }, "*"); }

  var listeners = {}, pendingOpen;
  function on(event, fn) {
    (listeners[event] = listeners[event] || []).push(fn);
    if (event === "app.open" && pendingOpen) {
      var opening = pendingOpen;
      pendingOpen = null;
      queueMicrotask(function () { emit("app.open", opening.payload); });
    }
    return function () { off(event, fn); };
  }
  function off(event, fn) { var l = listeners[event]; if (l) listeners[event] = l.filter(function (f) { return f !== fn; }); }
  function emit(event, payload) {
    (listeners[event] || []).slice().forEach(function (fn) {
      try { fn(payload); } catch (e) { console.error("[hub]", event, e); }
    });
  }

  window.addEventListener("message", function (e) {
    if (e.source !== host) return;
    var m = e.data;
    if (!m || m.__hub !== 1 || m.session !== session) return;
    if (m.reply) {
      var w = waiting[m.reply];
      if (!w) return;
      delete waiting[m.reply];
      if (m.error) w.reject(new Error(m.error)); else w.resolve(m.result);
      return;
    }
    if (m.event === "app.beforeLock") {
      var handlers = (listeners["app.beforeLock"] || []).slice();
      Promise.allSettled(handlers.map(function (fn) { return Promise.resolve().then(function () { return fn(); }); }))
        .then(function (results) {
          send("app.flushed", { token: m.payload, ok: results.every(function (r) { return r.status === "fulfilled"; }) });
        });
      return;
    }
    if (m.event === "app.suspend") {
      if (!visible && checkpoint && !pendingOpen && !writes.size && !Object.keys(waiting).length && !document.querySelector("dialog[open]")) {
        var state = checkpoint();
        if (state) send("app.suspended",{token:m.payload,view:{state:state,scroll:savedScroll}});
      }
      return;
    }
    if (m.event === "app.open" || m.event === "today.action") restoreScroll = false;
    if (m.event === "app.visibility") {
      visible = !!m.payload;
      if (visible && restoreScroll) requestAnimationFrame(function () {
        if (visible && restoreScroll) { restoreScroll = false; window.scrollTo(0,savedScroll); }
      });
    }
    if (m.event === "app.shortcuts") shortcuts = m.payload || {};
    if (m.event === "data.patch") receivePatch(m.payload);
    else if (m.event === "theme") applyTheme(m.payload);
    else if (m.event === "inbox.items") receiveItems(m.payload || []);
    else if (m.event === "today.action") emit("today.action", m.payload || {});
    else if (m.event === "app.open" && !(listeners["app.open"] || []).length) pendingOpen = m;
    else if (m.event) emit(m.event, m.payload);
  });

  send("app.runtimeReady");

  /* ───────── данные приложения ─────────
     Ключ — строка с «/» как разделителем, значение — любое JSON-значение или Blob.
     На диске каждый ключ — отдельный файл: <папка данных>/<приложение>/<ключ>.json (.bin для Blob). */
  var store = Object.assign(Object.create(null), boot.data);      // ключ → JSON-значение
  var blobMeta = Object.assign(Object.create(null), boot.blobs);  // ключ → { type, size }
  var deferred = new Set(boot.deferred || []);
  var watchers = [], watching = false, writes = new Map();
  var has = Object.prototype.hasOwnProperty;
  function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
  function checkKey(key) {
    if (typeof key !== "string" || !key || key.length > 400) throw new TypeError("hub.data: ключ — непустая строка до 400 знаков");
    if (key.split("/").some(function (s) { return !s || s === "." || s === ".."; })) throw new TypeError("hub.data: в ключе пустая часть или «.»/«..»: " + key);
  }
  function notifyChanges(changes, source) {
    watchers.slice().forEach(function (w) {
      var mine = changes.filter(function (c) { return c.key.startsWith(w.prefix); });
      if (!mine.length) return;
      try {
        Promise.resolve(w.fn(clone(mine), { source: source })).catch(function (err) { console.error("[hub] data.watch", err); });
      } catch (err) { console.error("[hub] data.watch", err); }
    });
  }
  function cachedChange(key) {
    if (deferred.has(key)) return {key:key, deferred:true};
    if (has.call(store, key)) return { key: key, value: store[key] };
    if (has.call(blobMeta, key)) return { key: key, blob: blobMeta[key] };
    return { key: key, deleted: true };
  }
  function applyCached(change) {
    var key = change.key;
    if (change.deferred) { deferred.add(key); delete store[key]; delete blobMeta[key]; return; }
    deferred.delete(key);
    if (change.deleted) { delete store[key]; delete blobMeta[key]; }
    else if (change.blob) { delete store[key]; blobMeta[key] = change.blob; }
    else { store[key] = change.value; delete blobMeta[key]; }
  }
  function receivePatch(payload) {
    var applied = [];
    payload.patch.forEach(function (change) {
      var key = change.key;
      if (writes.has(key)) return;
      applyCached(change);
      if (key.startsWith(IDB)) idbCache = Object.create(null);
      applied.push(change);
    });
    send("data.seen", { token: payload.token, keys: applied.map(function (c) { return c.key; }) });
    updateLocalStorage(applied);
    notifyChanges(applied, "external");
  }
  function writeEntries(entries, batch) {
    if (!Array.isArray(entries) || !entries.length || entries.length > 8192) throw new TypeError("hub.data.batch: от 1 до 8192 изменений");
    const seen = new Set();
    const changes = entries.map(function (entry) {
      const key = entry.key;
      checkKey(key);
      if (seen.has(key)) throw new TypeError("hub.data.batch: повтор ключа");
      seen.add(key);
      if (entry.deleted === true && !has.call(entry, "value")) return {key: key, deleted: true};
      if (!has.call(entry, "value") || entry.deleted !== undefined) throw new TypeError("hub.data.batch: укажите value или deleted");
      const value = entry.value;
      if (value instanceof Blob) return {key:key, blob:{type:value.type || "application/octet-stream", size:value.size}};
      const json = JSON.stringify(value);
      if (json === undefined) throw new TypeError("hub.data: значение не сохраняется в JSON");
      return {key:key, value:JSON.parse(json)};
    });
    const payload = changes.map(function (change, i) {
      const key = change.key;
      const pending = writes.get(key) || {saved:cachedChange(key)};
      pending.latest = change;
      writes.set(key, pending);
      // Одиночный set сохраняет совместимость с синхронным peek и localStorage.
      if (!batch) applyCached(change);
      return {key:key, value:change.blob ? entries[i].value : change.value};
    });
    const request = batch ? call("data.batch", {entries:payload}) :
      call(changes[0].deleted ? "data.remove" : "data.set", payload[0]);
    function finish(ok) {
      const applied = [];
      for (const change of changes) {
        const pending = writes.get(change.key);
        if (ok) pending.saved = change;
        if (pending.latest !== change) continue;
        writes.delete(change.key);
        applyCached(pending.saved);
        applied.push(pending.saved);
        if (!ok && watching) send("data.refresh", {key:change.key});
      }
      updateLocalStorage(applied);
      if (ok && applied.length) notifyChanges(applied, "local");
    }
    return request.then(function (result) { finish(true); return result; }, function (error) { finish(false); throw error; });
  }
  var data = {
    get: function (key) {
      checkKey(key);
      if (has.call(store, key)) return Promise.resolve(clone(store[key]));
      if (deferred.has(key)) return call("data.get", {key:key}).then(function (value) {
        if (!deferred.has(key)) return data.get(key);
        if (!writes.has(key)) {
          deferred.delete(key);
          if (value !== undefined) store[key] = value;
        }
        return clone(value);
      });
      if (has.call(blobMeta, key)) return call("data.get", { key: key });
      return Promise.resolve(undefined);
    },
    set: function (key, value) {
      return value === undefined ? data.remove(key) : writeEntries([{key:key, value:value}], false);
    },
    remove: function (key) { return writeEntries([{key:key, deleted:true}], false); },
    batch: async function (entries) { return writeEntries(entries, true); },
    keys: function (prefix) {
      prefix = prefix || "";
      var out = Object.keys(store).concat(Object.keys(blobMeta), Array.from(deferred)).filter(function (k) { return k.indexOf(prefix) === 0; });
      return Promise.resolve(out.sort());
    },
    /* синхронное чтение JSON-значений — для подмен ниже и для тех, кому удобнее так */
    peek: function (key) { return has.call(store, key) ? clone(store[key]) : undefined; },
    watch: function (prefix, fn) {
      if (typeof prefix !== "string" || prefix.length > 400 || typeof fn !== "function") throw new TypeError("hub.data.watch: нужны префикс и функция");
      var watcher = { prefix: prefix, fn: fn };
      watchers.push(watcher);
      if (!watching) { watching = true; send("data.watch", {}); }
      return function () { watchers = watchers.filter(function (w) { return w !== watcher; }); };
    }
  };
  // запись без ожидания ответа: порядок сохраняется, ошибку покажет хаб
  function quietSet(key, value) { data.set(key, value).catch(function (e) { console.error("[hub] не сохранилось", key, e); }); }
  function quietRemove(key) { data.remove(key).catch(function (e) { console.error("[hub] не удалилось", key, e); }); }

  /* ───────── корзина ───────── */
  var itemHandler = null, pendingItems = [];
  function receiveItems(list) {
    list.forEach(function (d) { pendingItems.push(d); });
    drainItems();
  }
  function drainItems() {
    if (!itemHandler) return;
    while (pendingItems.length) {
      (function (d) {
        Promise.resolve().then(function () { return itemHandler(d.item, { id: d.id, type: d.type, label: d.label }); })
          .then(function (res) { send("inbox.ack", { id: d.id, ok: res !== false }); },
                function (err) { console.error("[hub] элемент корзины не принят", err); send("inbox.ack", { id: d.id, ok: false, error: String(err && err.message || err) }); });
      })(pendingItems.shift());
    }
  }
  var inbox = {
    add: function (text, opts) { return call("inbox.add", { text: String(text || ""), tags: (opts && opts.tags) || [], files: opts ? opts.files : undefined }); },
    /* handler(item, {type, label}) — item: { id, text, created, device, tags }.
       Вернуть false или бросить ошибку — элемент вернётся в корзину. */
    onItem: function (handler) {
      itemHandler = handler;
      send("inbox.ready", {});
      drainItems();
    }
  };
  if (appId === "nine-lists") inbox.trash = {
    list: function () { return call("inbox.trash.list", {}); },
    restore: function (id, trashedAt, origin) { return call("inbox.trash.restore", { id: id, trashedAt: trashedAt, origin: origin }); },
    purge: function (id, trashedAt, origin) { return call("inbox.trash.purge", { id: id, trashedAt: trashedAt, origin: origin }); },
    file: function (id, index) { return call("inbox.trash.file", { id: id, index: index }); },
    watch: function (fn) { return on("inbox.trash-changed", fn); }
  };
  if (appId === "nine-lists") inbox.projectStep = {
    send: function (projectId, stepId) { return call("inbox.project-step.send", { projectId: projectId, stepId: stepId }); },
    completed: function (projectId, stepId) { return call("inbox.project-step.completed", { projectId: projectId, stepId: stepId }); },
    list: function () { return call("inbox.project-step.list", {}); },
    watch: function (fn) { return on("inbox.project-step-changed", fn); }
  };

  /* ───────── тема ───────── */
  var theme = boot.theme || { id: "forest", base: "dark", tokens: {} };
  function applyTheme(t) {
    if (t) theme = t;
    var html = document.documentElement;
    html.setAttribute("data-theme", theme.base || "dark");
    html.setAttribute("data-hub-embedded", "");
    var tokens = theme.tokens || {};
    for (var i = html.style.length - 1; i >= 0; i--) {
      var p = html.style[i];
      if (p.indexOf("--") === 0 && !has.call(tokens, p.slice(2))) html.style.removeProperty(p);
    }
    Object.keys(tokens).forEach(function (k) { html.style.setProperty("--" + k, tokens[k]); });
    if (t) emit("theme", clone(theme));
  }
  applyTheme();

  /* ───────── карточка на «Сегодня» ───────── */
  var lastCard = null;
  var today = {
    /* card: { main, note?, action?: { label, open? }, list?: [{ text, done }], done? } */
    set: function (card) {
      var json = JSON.stringify(card || null);
      if (json === lastCard) return Promise.resolve();
      lastCard = json;
      return call("today.set", { card: card || null });
    },
    clear: function () { return today.set(null); },
    onAction: function (fn) { return on("today.action", fn); }
  };

  /* ───────── hub ───────── */
  var hub = {
    __ready: true,
    resume: boot.resume?.state,
    onSuspend: function (read) { checkpoint = read; },
    appId: appId,
    labels: Object.freeze(boot.labels || {}),
    platform: boot.platform || "pc",
    calendar: {
      range: boot.nativeRanges && appId === "calendar" ? function (params) { return call("calendar.range",params); } : undefined,
      permissions: function (request) { return call("calendar.permissions", { request: request || "" }); },
      activity: function () { return call("calendar.activity", {}); },
      upsert: function (id, event) { return call("calendar.upsert", { id: id, event: event }); },
      get: function (id) { return call("calendar.get", { id: id }); },
      remove: function (id) { return call("calendar.remove", { id: id }); }
    },
    stats: {
      initialScreen: boot.statisticsScreen || "",
      activity: function () { return call("stats.activity", {}); },
      report: function (first, after, options) { return call("stats.report", { first: first, after: after, topics: !!(options && options.topics) }); },
      diary: function (first, after) { return call("stats.diary", { first: first, after: after }); },
      screen: function (open, date) { return call("stats.screen", { open: open, date: date }); }
    },
    metrics: boot.metricWriter ? {
      publish: function (id, value, options) {
        return call("metrics.publish", { id: id, value: value, title: options && options.title, unit: options && options.unit, date: options && options.date });
      }
    } : undefined,
    chronos: appId === "chronos" ? {
      journal: boot.nativeRanges ? function (bounds, now) { return call("chronos.journal",{bounds:bounds,now:now}); } : undefined,
      suggest: boot.nativeRanges ? function (query) { return call("chronos.suggest",{query:query}); } : undefined,
      widget: boot.platform === "phone" ? function (timer) { return call("chronos.widget", { timer: timer }); } : undefined,
      categories: function (first, after) { return call("chronos.categories", { first: first, after: after }); },
      setCategory: function (change) { return call("chronos.category.set", change); }
    } : undefined,
    reminders: {
      schedule: function (id, reminder) { return call("reminders.schedule", { id: id, reminder: reminder }); },
      cancel: function (id) { return call("reminders.cancel", { id: id }); },
      permissions: function (request) { return call("reminders.permissions", { request: request || "" }); }
    },
    files: {
      pick: function (options) { return call("files.pick", options || {}); },
      save: function (name, blob) { return call("files.save", { name: name, blob: blob }); },
      saveAttachment: boot.streamAttachments ? function (record) { return call("files.saveAttachment", { record: record }); } : undefined,
      openPdf: ["knowledge", "books"].includes(appId) ? function (name, blob) { return call("files.openPdf", { name: name, blob: blob }); } : undefined
    },
    apps: {
      materials: function (id, prepare) { return call("apps.materials", { id: id, prepare: prepare }); },
      open: function (id, action) { return call("apps.open", { appId: id, action: action }); },
      onOpen: function (fn) { return on("app.open", fn); }
    },
    get visible() { return visible; },
    achievements: appId === "nine-lists" ? { show: function (kind) { return call("achievements.show", { kind: kind }); } } : undefined,
    books: appId === "books" ? {
      knowledge: function (id) { return call("books.knowledge", { id: id }); },
      readFile: function (id, item, index) { return call("books.readFile", { id: id, item: item, index: index }); },
      publication: function (action, name, blob) { return call("books.publication", { action: action, name: name, blob: blob }); },
    } : undefined,
    version: 2,
    data: data,
    inbox: inbox,
    today: today,
    theme: {
      get: function () { return clone(theme); },
      onChange: function (fn) { return on("theme", fn); }
    },
    notify: function (text, opts) {
      opts = opts || {};
      return call("notify", { title: opts.title || "", text: String(text || ""), tone: opts.tone || "" });
    },
    on: on
  };
  try { Object.defineProperty(window, "hub", { value: hub, configurable: false, writable: false }); } catch (e) { window.hub = hub; }

  /* ───────── подмена localStorage ─────────
     Ключ k хранится как localstorage/<k> (k экранирован, чтобы «/» не делил его на папки).
     Если строка — точный JSON, на диск ложится разобранное значение (файл читается глазами),
     иначе — сама строка. Чтение всегда возвращает ровно ту строку, что записали. */
  var LS = "localstorage/";
  var localCache;
  function updateLocalStorage(changes) {
    changes.forEach(function (c) {
      if (!localCache || !c.key.startsWith(LS)) return;
      var key;
      try { key = decodeURIComponent(c.key.slice(LS.length)); } catch (_) { return; }
      if (c.deleted || c.blob) localCache.delete(key);
      else localCache.set(key, typeof c.value === "string" ? c.value : JSON.stringify(c.value));
    });
  }
  function lsKey(k) { return LS + encodeURIComponent(k); }
  function makeStorage(persist) {
    var mem = new Map();
    if (persist) {
      localCache = mem;
      Object.keys(store).forEach(function (key) {
        if (key.indexOf(LS) !== 0) return;
        var v = store[key], k = decodeURIComponent(key.slice(LS.length));
        mem.set(k, typeof v === "string" ? v : JSON.stringify(v));
      });
    }
    function write(k, s) {
      if (!persist) return;
      var v = s;
      if (s.length && "{[0123456789-tfn".indexOf(s[0]) >= 0) {
        try { var p = JSON.parse(s); if (typeof p !== "string" && JSON.stringify(p) === s) v = p; } catch (e) { /* не JSON */ }
      }
      quietSet(lsKey(k), v);
    }
    var api = {
      getItem: function (k) { k = String(k); return mem.has(k) ? mem.get(k) : null; },
      setItem: function (k, v) { k = String(k); v = String(v); mem.set(k, v); write(k, v); },
      removeItem: function (k) { k = String(k); if (!mem.has(k)) return; mem.delete(k); if (persist) quietRemove(lsKey(k)); },
      clear: function () { var keys = Array.from(mem.keys()); mem.clear(); if (persist) keys.forEach(function (k) { quietRemove(lsKey(k)); }); },
      key: function (i) { var keys = Array.from(mem.keys()); return i >= 0 && i < keys.length ? keys[i] : null; }
    };
    Object.defineProperty(api, "length", { get: function () { return mem.size; }, configurable: true });
    // обращение как к свойствам: localStorage.foo
    return typeof Proxy === "function" ? new Proxy(api, {
      get: function (t, p) { if (p in t || typeof p !== "string") return t[p]; return t.getItem(p) === null ? undefined : t.getItem(p); },
      set: function (t, p, v) { if (p in t) return false; t.setItem(p, v); return true; },
      deleteProperty: function (t, p) { t.removeItem(p); return true; },
      has: function (t, p) { return p in t || mem.has(String(p)); },
      ownKeys: function () { return Array.from(mem.keys()); },
      getOwnPropertyDescriptor: function (t, p) { return mem.has(String(p)) ? { value: mem.get(String(p)), enumerable: true, configurable: true, writable: true } : undefined; }
    }) : api;
  }
  function define(name, value) {
    try { Object.defineProperty(window, name, { get: function () { return value; }, configurable: true }); }
    catch (e) { console.warn("[hub] не удалось подменить " + name, e); }
  }
  define("localStorage", makeStorage(true));
  define("sessionStorage", makeStorage(false));

  /* ───────── подмена Notification ───────── */
  function HubNotification(title, opts) {
    opts = opts || {};
    this.title = String(title || ""); this.body = opts.body || "";
    this.onclick = null; this.onclose = null; this.onshow = null; this.onerror = null;
    hub.notify(this.body || this.title, { title: this.body ? this.title : "" });
  }
  HubNotification.permission = "granted";
  HubNotification.requestPermission = function (cb) { if (typeof cb === "function") cb("granted"); return Promise.resolve("granted"); };
  HubNotification.prototype.close = function () {};
  HubNotification.prototype.addEventListener = function () {};
  HubNotification.prototype.removeEventListener = function () {};
  define("Notification", HubNotification);

  if (navigator.storage) {
    try {
      navigator.storage.persist = function () { return Promise.resolve(true); };
      navigator.storage.persisted = function () { return Promise.resolve(true); };
    } catch (e) { /* только для чтения — не страшно */ }
  }

  /* ───────── подмена indexedDB (подмножество) ─────────
     Хватает для обычного «база → хранилище → put/get/getAll/delete/clear/count».
     Запись: indexeddb/<база>/<хранилище>/<ключ>.json; поля-Blob верхнего уровня — отдельными файлами
     indexeddb/<база>/<хранилище>_blobs/<ключ>/<поле>.bin.
     Курсоров и индексов нет. getAll() отдаёт крупные Blob (больше 8 МБ) пустыми заглушками
     с полем __hubLazy, чтобы не тянуть в память все ролики сразу; get(ключ) отдаёт Blob целиком. */
  var LAZY_LIMIT = 8 * 1024 * 1024;
  var IDB = "indexeddb/";
  function encPart(s) { return encodeURIComponent(String(s)); }
  function idbMetaKey(db) { return IDB + encPart(db) + "/_meta"; }
  function idbRecPrefix(db, st) { return IDB + encPart(db) + "/" + encPart(st) + "/"; }
  function idbBlobPrefix(db, st) { return IDB + encPart(db) + "/" + encPart(st) + "_blobs/"; }
  function keyToken(k) { return (typeof k === "number" ? "n" : "s") + encPart(k); }
  function tokenToKey(t) { var raw = decodeURIComponent(t.slice(1)); return t[0] === "n" ? Number(raw) : raw; }
  function cmpKeys(a, b) {
    var ta = typeof a === "number" ? 0 : 1, tb = typeof b === "number" ? 0 : 1;
    if (ta !== tb) return ta - tb;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  function domError(name, msg) {
    try { return new DOMException(msg || name, name); } catch (e) { var er = new Error(msg || name); er.name = name; return er; }
  }

  function Target() { this._l = {}; }
  Target.prototype.addEventListener = function (t, f) { (this._l[t] = this._l[t] || []).push(f); };
  Target.prototype.removeEventListener = function (t, f) { var l = this._l[t]; if (l) this._l[t] = l.filter(function (x) { return x !== f; }); };
  Target.prototype._fire = function (type, extra) {
    var self = this, ev = { type: type, target: self, currentTarget: self, defaultPrevented: false,
      preventDefault: function () { this.defaultPrevented = true; }, stopPropagation: function () {} };
    if (extra) Object.keys(extra).forEach(function (k) { ev[k] = extra[k]; });
    if (typeof self["on" + type] === "function") { try { self["on" + type](ev); } catch (e) { console.error(e); } }
    (self._l[type] || []).slice().forEach(function (f) { try { f.call(self, ev); } catch (e) { console.error(e); } });
    return ev;
  };

  function Req(source, tx) { Target.call(this); this.result = undefined; this.error = null; this.readyState = "pending"; this.source = source || null; this.transaction = tx || null; this.onsuccess = null; this.onerror = null; }
  Req.prototype = Object.create(Target.prototype);

  // кэш записей: база → хранилище → Map(ключ → запись как на диске)
  var idbCache = Object.create(null), transactions = new Map();
  on("app.beforeLock", async function () {
    const results = await Promise.all(Array.from(transactions.values()));
    if (results.includes(false)) throw new Error("Запись в базу не завершена");
  });
  function storeMap(dbName, stName) {
    var dbc = idbCache[dbName] = idbCache[dbName] || Object.create(null);
    if (dbc[stName]) return dbc[stName];
    var map = new Map(), pre = idbRecPrefix(dbName, stName);
    Object.keys(store).forEach(function (key) {
      if (key.indexOf(pre) !== 0) return;
      var rest = key.slice(pre.length);
      if (rest.indexOf("/") >= 0) return;
      map.set(tokenToKey(rest), store[key]);
    });
    dbc[stName] = map;
    return map;
  }

  function DB(name, meta) {
    Target.call(this);
    this.name = name; this._meta = meta; this.version = meta.version; this._upgrading = null; this._closed = false;
    this.onversionchange = null; this.onclose = null; this.onerror = null; this.onabort = null;
  }
  DB.prototype = Object.create(Target.prototype);
  Object.defineProperty(DB.prototype, "objectStoreNames", { get: function () {
    var names = Object.keys(this._meta.stores).sort();
    names.contains = function (n) { return names.indexOf(n) >= 0; };
    names.item = function (i) { return names[i] || null; };
    return names;
  } });
  DB.prototype.createObjectStore = function (name, opts) {
    if (!this._upgrading) throw domError("InvalidStateError", "createObjectStore вне onupgradeneeded");
    if (this._meta.stores[name]) throw domError("ConstraintError", "хранилище уже есть: " + name);
    opts = opts || {};
    this._meta.stores[name] = { keyPath: opts.keyPath == null ? null : opts.keyPath, autoIncrement: !!opts.autoIncrement, next: 1 };
    return new ObjStore(this._upgrading, name);
  };
  DB.prototype.deleteObjectStore = function (name) {
    if (!this._upgrading) throw domError("InvalidStateError", "deleteObjectStore вне onupgradeneeded");
    var tx = this._upgrading, map = tx._map(name);
    map.forEach(function (rec, k) { dropRecord(tx, name, k, rec); });
    map.clear();
    delete this._meta.stores[name];
  };
  DB.prototype.transaction = function (names, mode) {
    if (this._closed) throw domError("InvalidStateError", "база закрыта");
    names = typeof names === "string" ? [names] : Array.from(names);
    var self = this;
    names.forEach(function (n) { if (!self._meta.stores[n]) throw domError("NotFoundError", "нет хранилища " + n); });
    return new Tx(this, names, mode || "readonly");
  };
  DB.prototype.close = function () { this._closed = true; };

  function Tx(db, names, mode) {
    Target.call(this);
    this.db = db; this.mode = mode; this._names = names; this.error = null;
    this.oncomplete = null; this.onerror = null; this.onabort = null;
    this._pending = 0; this._done = false; this._aborted = false; this._committing = false;
    this._changes = new Map(); this._views = new Map();
    var self = this;
    var previous = transactions.get(db.name) || Promise.resolve();
    this._chain = previous;
    this._finished = new Promise(function (resolve) { self._resolve = resolve; });
    var tail = previous.then(function () { return self._finished; });
    transactions.set(db.name, tail);
    tail.then(function () { if (transactions.get(db.name) === tail) transactions.delete(db.name); });
    previous.then(function () { setTimeout(function () { self._maybeFinish(); }, 0); });
  }
  Tx.prototype = Object.create(Target.prototype);
  Object.defineProperty(Tx.prototype, "objectStoreNames", { get: function () { return this._names.slice(); } });
  Tx.prototype.objectStore = function (name) {
    if (this._names.indexOf(name) < 0 && this.mode !== "versionchange") throw domError("NotFoundError", "хранилище не в транзакции: " + name);
    return new ObjStore(this, name);
  };
  Tx.prototype.abort = function () {
    if (this._committing || this._done) throw domError("InvalidStateError", "транзакция уже завершена");
    this._aborted = true;
    this._finish("abort");
  };
  Tx.prototype._map = function (name) {
    if (!this._views.has(name)) {
      if (!this._cache) this._cache = idbCache;
      var current = storeMap(this.db.name, name);
      this._views.set(name, this.mode === "readonly" ? current : new Map(current));
    }
    return this._views.get(name);
  };
  Tx.prototype._read = function (key) {
    return this._changes.has(key) ? Promise.resolve(this._changes.get(key)) : data.get(key);
  };
  Tx.prototype._commit = async function () {
    // До commit все изменения (включая Blob и счётчики) видит только эта транзакция.
    if (this._changes.size) await data.batch(Array.from(this._changes, ([key, value]) =>
      value === undefined ? {key, deleted: true} : {key, value}));
    if (this.mode !== "readonly") {
      var db = this.db;
      var cache = idbCache[db.name] = idbCache[db.name] || Object.create(null);
      // Внешнее обновление сбрасывает кэш. В этом случае перечитаем его из store.
      if (this._cache === idbCache) this._views.forEach(function (view, name) { cache[name] = view; });
      if (this._meta) db._meta = this._meta;
    }
  };
  Tx.prototype.commit = function () {
    if (this._done || this._committing) throw domError("InvalidStateError", "транзакция уже завершена");
    this._closed = true;
    this._chain.then(() => this._maybeFinish());
  };
  Tx.prototype._op = function (source, fn) {
    var self = this, req = new Req(source, self);
    if (self._done || self._closed || self._committing) throw domError("TransactionInactiveError", "транзакция уже завершена");
    self._pending++;
    self._chain = self._chain.then(function () {
      if (self._aborted) return;
      return Promise.resolve().then(fn).then(function (res) {
        req.result = res; req.readyState = "done"; req._fire("success");
      }, function (err) {
        req.error = err; req.readyState = "done";
        var ev = req._fire("error");
        if (!ev.defaultPrevented) { self.error = err; self._aborted = true; self._finish("error", err); }
      });
    }).then(function () { self._pending--; setTimeout(function () { self._maybeFinish(); }, 0); });
    return req;
  };
  Tx.prototype._maybeFinish = function () {
    if (this._pending || this._done || this._committing) return;
    this._committing = true;
    this._commit().then(() => this._finish("complete"), err => this._finish("error", err));
  };
  Tx.prototype._finish = function (kind, err) {
    if (this._done) return;
    this._done = true;
    this.error = err || null;
    this._resolve(kind === "complete");
    this._changes.clear();
    this._views.clear();
    if (kind === "complete") this._fire("complete");
    else { if (kind === "error") this._fire("error", { error: err }); this._fire("abort"); }
  };

  function ObjStore(tx, name) {
    this.transaction = tx; this.name = name;
    var meta = tx.db._meta.stores[name] || {};
    this.keyPath = meta.keyPath; this.autoIncrement = meta.autoIncrement;
    this.indexNames = []; this.indexNames.contains = function () { return false; };
  }
  ObjStore.prototype._map = function () { return this.transaction._map(this.name); };
  ObjStore.prototype._write = function () {
    if (this.transaction.mode === "readonly") throw domError("ReadOnlyError", "транзакция только для чтения");
  };
  ObjStore.prototype._keyOf = function (value, key) {
    var tx = this.transaction;
    if (!tx._meta) tx._meta = tx.mode === "versionchange" ? tx.db._meta : data.peek(idbMetaKey(tx.db.name)) || clone(tx.db._meta);
    var meta = tx._meta.stores[this.name];
    if (meta.keyPath != null) {
      var k = value == null ? undefined : value[meta.keyPath];
      if (k === undefined && meta.autoIncrement) { k = meta.next++; value[meta.keyPath] = k; }
      return k;
    }
    if (key === undefined && meta.autoIncrement) key = meta.next++;
    return key;
  };
  ObjStore.prototype.put = function (value, key) { return this._putOrAdd(value, key, false); };
  ObjStore.prototype.add = function (value, key) { return this._putOrAdd(value, key, true); };
  ObjStore.prototype._putOrAdd = function (value, key, noOverwrite) {
    this._write();
    var self = this, tx = self.transaction, db = tx.db;
    value = structuredClone(value);
    return tx._op(self, function () {
      var k = self._keyOf(value, key);
      if (typeof k !== "string" && typeof k !== "number") throw domError("DataError", "ключ записи — строка или число");
      var map = self._map();
      if (noOverwrite && map.has(k)) throw domError("ConstraintError", "запись с таким ключом уже есть");
      var old = map.get(k), rec = Object.create(null);
      Object.keys(value).forEach(function (f) {
        var v = value[f];
        if (typeof Blob !== "undefined" && v instanceof Blob) {
          rec[f] = { $hubBlob: true, type: v.type || "", size: v.size, name: typeof File !== "undefined" && v instanceof File ? v.name : undefined };
          tx._changes.set(idbBlobPrefix(db.name, self.name) + keyToken(k) + "/" + encPart(f), v);
        } else rec[f] = v;
      });
      rec = JSON.parse(JSON.stringify(rec));
      if (old) Object.keys(old).forEach(function (f) {
        if (old[f] && old[f].$hubBlob && !(rec[f] && rec[f].$hubBlob)) tx._changes.set(idbBlobPrefix(db.name, self.name) + keyToken(k) + "/" + encPart(f), undefined);
      });
      map.set(k, rec);
      tx._changes.set(idbRecPrefix(db.name, self.name) + keyToken(k), rec);
      if (tx._meta.stores[self.name].autoIncrement) tx._changes.set(idbMetaKey(db.name), tx._meta);
      return k;
    });
  };
  function hydrate(tx, stName, k, rec, full) {
    var out = clone(rec), jobs = [];
    Object.keys(out).forEach(function (f) {
      var v = out[f];
      if (!v || !v.$hubBlob) return;
      if (!full && v.size > LAZY_LIMIT) {
        var stub = new Blob([], { type: v.type });
        try { Object.defineProperty(stub, "__hubLazy", { value: true }); } catch (e) { /* ничего */ }
        out[f] = stub; return;
      }
      jobs.push(tx._read(idbBlobPrefix(tx.db.name, stName) + keyToken(k) + "/" + encPart(f)).then(function (b) {
        b = b || new Blob([], { type: v.type });
        if (v.name && typeof File === "function") { try { b = new File([b], v.name, { type: v.type }); } catch (e) { /* без имени */ } }
        out[f] = b;
      }));
    });
    return Promise.all(jobs).then(function () { return out; });
  }
  function dropRecord(tx, stName, k, rec) {
    tx._changes.set(idbRecPrefix(tx.db.name, stName) + keyToken(k), undefined);
    if (rec) Object.keys(rec).forEach(function (f) {
      if (rec[f] && rec[f].$hubBlob) tx._changes.set(idbBlobPrefix(tx.db.name, stName) + keyToken(k) + "/" + encPart(f), undefined);
    });
  }
  function inRange(k, q) {
    if (q === undefined || q === null) return true;
    if (typeof q !== "object") return cmpKeys(k, q) === 0;
    if (q.lower !== undefined) { var c = cmpKeys(k, q.lower); if (c < 0 || (c === 0 && q.lowerOpen)) return false; }
    if (q.upper !== undefined) { var d = cmpKeys(k, q.upper); if (d > 0 || (d === 0 && q.upperOpen)) return false; }
    return true;
  }
  ObjStore.prototype._keys = function (q, count) {
    var keys = Array.from(this._map().keys()).filter(function (k) { return inRange(k, q); }).sort(cmpKeys);
    return count ? keys.slice(0, count) : keys;
  };
  ObjStore.prototype.get = function (q) {
    var self = this;
    return self.transaction._op(self, function () {
      var k = self._keys(q, 1)[0];
      if (k === undefined) return undefined;
      return hydrate(self.transaction, self.name, k, self._map().get(k), true);
    });
  };
  ObjStore.prototype.getAll = function (q, count) {
    var self = this;
    return self.transaction._op(self, function () {
      var map = self._map();
      return Promise.all(self._keys(q, count).map(function (k) { return hydrate(self.transaction, self.name, k, map.get(k), false); }));
    });
  };
  ObjStore.prototype.getKey = function (q) { var self = this; return self.transaction._op(self, function () { return self._keys(q, 1)[0]; }); };
  ObjStore.prototype.getAllKeys = function (q, count) { var self = this; return self.transaction._op(self, function () { return self._keys(q, count); }); };
  ObjStore.prototype.count = function (q) { var self = this; return self.transaction._op(self, function () { return self._keys(q).length; }); };
  ObjStore.prototype.delete = function (q) {
    this._write();
    var self = this;
    return self.transaction._op(self, function () {
      var map = self._map();
      self._keys(q).forEach(function (k) {
        dropRecord(self.transaction, self.name, k, map.get(k));
        map.delete(k);
      });
    });
  };
  ObjStore.prototype.clear = function () { return this.delete(); };
  ObjStore.prototype.openCursor = ObjStore.prototype.openKeyCursor = ObjStore.prototype.index = ObjStore.prototype.createIndex = function () {
    throw domError("NotSupportedError", "курсоры и индексы в хабе пока не поддержаны — используйте getAll()");
  };

  var hubIDB = {
    open: function (name, version) {
      name = String(name);
      var req = new Req(null, null);
      req.onupgradeneeded = null; req.onblocked = null;
      setTimeout(async function () {
        while (transactions.has(name)) await transactions.get(name);
        var meta = data.peek(idbMetaKey(name)) || { version: 0, stores: {} };
        if (version === undefined) version = meta.version || 1;
        if (version < meta.version) { req.error = domError("VersionError", "версия базы меньше сохранённой"); req.readyState = "done"; req._fire("error"); return; }
        var db = new DB(name, meta);
        req.result = db;
        var after = Promise.resolve();
        if (version > meta.version) {
          var oldVersion = meta.version;
          meta.version = version; db.version = version;
          var tx = new Tx(db, Object.keys(meta.stores), "versionchange");
          db._upgrading = tx; req.transaction = tx;
          req._fire("upgradeneeded", { oldVersion: oldVersion, newVersion: version });
          db._upgrading = null; req.transaction = null;
          if (!tx._done) tx._changes.set(idbMetaKey(name), meta);
          after = tx._finished.then(function (ok) {
            if (!ok) throw tx.error || domError("AbortError", "обновление базы отменено");
          });
        }
        after.then(function () { req.readyState = "done"; req._fire("success"); },
                   function (e) { req.error = e; req.readyState = "done"; req._fire("error"); });
      }, 0);
      return req;
    },
    deleteDatabase: function (name) {
      name = String(name);
      var req = new Req(null, null);
      setTimeout(function () {
        var pre = IDB + encPart(name) + "/";
        var tx = new Tx(new DB(name, { version: 0, stores: {} }), [], "versionchange");
        tx._op(null, function () {
          Object.keys(store).concat(Object.keys(blobMeta)).forEach(function (k) {
            if (k.startsWith(pre)) tx._changes.set(k, undefined);
          });
        });
        tx.oncomplete = function () { delete idbCache[name]; req.readyState = "done"; req._fire("success"); };
        tx.onabort = function () { req.error = tx.error; req.readyState = "done"; req._fire("error"); };
      }, 0);
      return req;
    },
    databases: function () {
      var names = {};
      Object.keys(store).forEach(function (k) { if (k.indexOf(IDB) === 0 && /\/_meta$/.test(k)) names[decodeURIComponent(k.slice(IDB.length, -6))] = store[k].version; });
      return Promise.resolve(Object.keys(names).map(function (n) { return { name: n, version: names[n] }; }));
    },
    cmp: function (a, b) { return cmpKeys(a, b); }
  };
  define("indexedDB", hubIDB);
  if (typeof window.IDBKeyRange === "undefined" || !window.IDBKeyRange.only) {
    define("IDBKeyRange", {
      only: function (v) { return { lower: v, upper: v }; },
      lowerBound: function (v, open) { return { lower: v, lowerOpen: !!open }; },
      upperBound: function (v, open) { return { upper: v, upperOpen: !!open }; },
      bound: function (a, b, ao, bo) { return { lower: a, upper: b, lowerOpen: !!ao, upperOpen: !!bo }; }
    });
  }

  /* Локальные формы работают в iframe без allow-forms: обработчики получают событие,
     а отправка данных по адресу формы остаётся запрещённой. */
  function submitLocal(form, button) {
    if (!form.noValidate && !button?.formNoValidate && !form.reportValidity()) return;
    if (!form.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true, submitter: button || null }))) return;
    if ((button?.getAttribute("formmethod") || form.method) === "dialog") {
      form.closest("dialog[open]")?.close(button?.value || "");
    }
  }
  HTMLFormElement.prototype.requestSubmit = function (button) { submitLocal(this, button); };
  document.addEventListener("click", function (event) {
    if (event.defaultPrevented) return;
    var button = event.target.closest?.("button, input");
    if (button?.form && !button.disabled && (button.type === "submit" || button.type === "image")) {
      event.preventDefault();
      submitLocal(button.form, button);
    }
  });
  document.addEventListener("keydown", function (event) {
    var input = event.target;
    if (event.defaultPrevented || event.isComposing || event.key !== "Enter" ||
      !(input instanceof HTMLInputElement) || !input.form ||
      !/^(text|search|email|password|url|tel|number|date|time)$/.test(input.type)) return;
    var button = Array.from(input.form.elements).find(el => el.type === "submit");
    event.preventDefault();
    if (button && !button.disabled) button.click();
    else if (!button) submitLocal(input.form, null);
  });

  /* ───────── активность — для автозамка хаба ───────── */
  var lastPing = 0;
  function ping() { var t = Date.now(); if (t - lastPing > 20000) { lastPing = t; send("activity", {}); } }
  ["keydown", "pointerdown", "wheel", "touchstart"].forEach(function (ev) { document.addEventListener(ev, ping, { capture: true, passive: true }); });

  /* ───────── горячие клавиши хаба ─────────
     Пока фокус внутри приложения, клавиши хаба всё равно должны работать: передаём их хабу. */
  document.addEventListener("keydown", function (e) {
    var k = window.HubKeys && window.HubKeys.match(e, shortcuts);
    if (!k || k === "back") return;
    if (appId === "knowledge" && e.target?.closest?.(".cm-content") &&
        ((k === "command" && window.HubKeys.chord(e) === "Ctrl+KeyK") ||
         (k === "lock" && window.HubKeys.chord(e) === "Ctrl+KeyL"))) return;
    if (k === "undo" && (appId !== "nine-lists" || !visible ||
      e.target?.isContentEditable || e.target?.closest?.("input, textarea, select, dialog"))) return;
    e.preventDefault(); e.stopPropagation();
    if (!e.repeat) send("hotkey", { key: k });
  }, true);
  window.addEventListener("keydown", function (event) {
    if (!visible || event.defaultPrevented || event.repeat || document.querySelector("dialog[open]")) return;
    if (!shortcuts.back || window.HubKeys?.chord(event) !== shortcuts.back) return;
    event.preventDefault();
    send("hotkey", { key: "back" });
  });
})();
