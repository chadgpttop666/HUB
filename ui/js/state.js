/* state.js — собственные данные хаба: корзина, доставки в приложения, карточки «Сегодня», настройки.
   Всё лежит в пространстве имён "hub": inbox/<id>, deliveries/<id>, cards/<приложение>, settings,
   settings-local (не синхронизируется). По ключу на элемент — чтобы правки с двух устройств
   сливались, а не затирали друг друга. Записи по одному ключу идут строго по очереди. */
import { core } from "./core.js";

const NS = "hub";
import { persist, withKeys } from "./persistence.js";

export let DEVICE = "pc";
export function setDevice(d) { DEVICE = d || "pc"; }
export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
export const tagsOf = text => [...new Set((String(text).match(/(^|\s)#([\p{L}\p{N}_-]+)/gu) || []).map(t => t.trim().slice(1).toLowerCase()))];
export const isCardConflict = c => c.ns === "hub" && c.key.startsWith("cards/");
export const captureNeedsReview = item => item?.createdWhileLocked === true && item.captureReviewed !== true && Boolean(item.attachments?.length);
const attachmentKey = (id, index) => `inbox-files/${id}/${index}`;
export const inboxMetricPrefix = "inbox-metrics/";
const singleTheme = key => /^themes\/[^/]+$/.test(key);
const shellRecord = key => ["settings", "settings-local"].includes(key) || singleTheme(key)
  || /^(inbox|deliveries|inbox-metrics|cards|conflicts|sync-folders)\//.test(key);

// Keep legacy fields at the top level so older builds can still read a card.
function cachedCard(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const {cacheVersion, ...card} = raw;
  if (cacheVersion != null && cacheVersion !== 1) return;
  if (card.list && !Array.isArray(card.list)) return;
  return card;
}

function mergeRecords(entries, prefix, changes, from = (_, value) => value) {
  const updated = new Map(entries.map(entry => [prefix + entry.id, entry]));
  for (const [key, value] of changes) {
    if (!key.startsWith(prefix)) continue;
    if (value) updated.set(key, from(key.slice(prefix.length), value));
    else updated.delete(key);
  }
  return [...updated.values()];
}

function makeItem(text, { tags = [], source = null } = {}) {
  text = String(text || "").trim().slice(0, 4000);
  const item = { id: uid(), text, created: new Date().toISOString(), device: DEVICE,
    tags: [...new Set([...tagsOf(text), ...tags.slice(0, 32).map(t => String(t).toLowerCase().slice(0, 64))])] };
  if (source) item.source = source;
  return item;
}

export class HubState extends EventTarget {
  constructor() {
    super();
    this.items = [];        // корзина: { id, text, created, device, tags, source?, snoozeUntil? }
    this.trashItems = [];   // те же ключи inbox/<id>, но с отметкой trashedAt
    this.trashChanges = new Set();
    this.deliveries = [];   // { id, appId, type, label, item, notBefore }
    this.inboxMetrics = new Map();
    this.cards = {};        // приложение → карточка на «Сегодня»
    this.settings = { theme: "forest" };
    this.local = { autolock: 15 };   // настройки только этого устройства
    this.conflicts = [];             // { id, ns, key, ts, dev, value, note }
    this.revisions = new Map();
    this.resolved = new Map();
    this.folders = [];               // описания помеченных папок (общие для устройств)
    this.themes = [];                // свои темы (themes/<id>)
    this.onError = null;
    this.onPreferenceResult = null;
  }
  async load(active = () => true) {
    const { json, basis } = await core.startup(NS);
    if (!active()) return;
    this.revisions = new Map(Object.entries(basis || {}));
    this.items = []; this.trashItems = []; this.deliveries = []; this.cards = {}; this.conflicts = []; this.folders = []; this.themes = [];
    this.inboxMetrics.clear();
    for (const [k, v] of Object.entries(json)) {
      if (!v) continue;
      if (k.startsWith("inbox/")) (v.trashedAt ? this.trashItems : this.items).push(v);
      else if (k.startsWith("deliveries/")) this.deliveries.push(v);
      else if (k.startsWith(inboxMetricPrefix)) this.inboxMetrics.set(k, v);
      else if (k.startsWith("cards/")) this.cards[k.slice(6)] = cachedCard(v);
      else if (k.startsWith("conflicts/")) {
        const id = k.slice(10);
        if (this.resolved.has(id)) {
          if (this.resolved.get(id) === JSON.stringify(v.basis)) continue;
          this.resolved.delete(id);
        }
        this.conflicts.push(Object.assign({ id }, v));
      }
      else if (k.startsWith("sync-folders/")) this.folders.push(v);
      else if (k.startsWith("themes/") && !k.slice(7).includes("/")) this.themes.push(Object.assign({}, v, { id: k.slice(7), custom: true }));
    }
    this.settings = Object.assign({ theme: "forest" }, json.settings || {});
    this.local = Object.assign({ autolock: 15 }, json["settings-local"] || {});
    // этап 1 хранил корзину и доставки одним списком — разложить по ключам
    for (const [old, prefix, list] of [["inbox", "inbox/", this.items], ["deliveries", "deliveries/", this.deliveries]]) {
      if (!Array.isArray(json[old])) continue;
      for (const x of json[old]) if (x?.id && !Object.hasOwn(json, prefix + x.id) && !list.some(y => y.id === x.id)) {
        if (!active()) return;
        (old === "inbox" && x.trashedAt ? this.trashItems : list).push(x);
        await this.save(prefix + x.id, x);
      }
      if (!active()) return;
      await core.remove(NS, old);
    }
    for (const id of this.resolved.keys()) if (!json[`conflicts/${id}`]) this.resolved.delete(id);
    this.conflicts.sort((a, b) => (b.at || 0) - (a.at || 0));
  }

  async loadChanges(keys, active) {
    const records = [...new Set(keys)].filter(shellRecord);
    const revisions = this.revisions;
    return withKeys(revisions, records, () => this.readChanges(records, () => active() && revisions === this.revisions));
  }

  async readChanges(records, active) {
    if (!active()) return;
    const changes = new Map();
    for (let i = 0; i < records.length; i += 256) {
      const batch = records.slice(i, i + 256);
      const { json, basis } = await core.dumpKeys(NS, batch);
      if (!active()) return;
      for (const key of batch) {
        changes.set(key, { value: Object.hasOwn(json, key) ? json[key] : undefined,
          revision: Object.hasOwn(basis || {}, key) ? basis[key] : undefined });
      }
    }
    for (const [key, { value, revision }] of changes) {
      if (revision) this.revisions.set(key, revision);
      else this.revisions.delete(key);
      changes.set(key, value);
    }
    const touches = prefix => [...changes.keys()].some(key => key.startsWith(prefix));
    if (touches("inbox/")) {
      const inbox = mergeRecords([...this.items, ...this.trashItems], "inbox/", changes);
      this.items = inbox.filter(item => !item.trashedAt);
      this.trashItems = inbox.filter(item => item.trashedAt);
    }
    if (touches("deliveries/")) this.deliveries = mergeRecords(this.deliveries, "deliveries/", changes);
    if (touches("sync-folders/")) this.folders = mergeRecords(this.folders, "sync-folders/", changes);
    const themes = new Map([...changes].filter(([key]) => singleTheme(key)));
    if (themes.size) this.themes = mergeRecords(this.themes, "themes/", themes, (id, value) => ({ ...value, id, custom: true }));
    for (const [key, value] of changes) {
      if (key.startsWith(inboxMetricPrefix)) {
        if (value) this.inboxMetrics.set(key, value);
        else this.inboxMetrics.delete(key);
      } else if (key.startsWith("cards/")) {
        if (value) this.cards[key.slice(6)] = cachedCard(value);
        else delete this.cards[key.slice(6)];
      }
    }
    if (touches("conflicts/")) {
      const conflicts = new Map();
      for (const [key, value] of changes) {
        if (!key.startsWith("conflicts/")) continue;
        const id = key.slice(10);
        if (value && this.resolved.get(id) === JSON.stringify(value.basis) && this.resolved.has(id)) continue;
        this.resolved.delete(id);
        conflicts.set(key, value);
      }
      this.conflicts = mergeRecords(this.conflicts, "conflicts/", conflicts, (id, value) => Object.assign({ id }, value))
        .sort((a, b) => (b.at || 0) - (a.at || 0));
    }
    if (changes.has("settings")) this.settings = Object.assign({ theme: "forest" }, changes.get("settings"));
    if (changes.has("settings-local")) this.local = Object.assign({ autolock: 15 }, changes.get("settings-local"));
  }
  changed(what) { this.dispatchEvent(new CustomEvent("change", { detail: what })); }
  get unresolvedCount() { return this.conflicts.filter(c => !isCardConflict(c)).length; }
  save(key, value) {
    return this.saveTogether([{key, value}]);
  }
  saveTogether(entries, active) {
    return persist(NS, entries, this.revisions, active).catch(e => { if (this.onError) this.onError(e); throw e; });
  }
  saveItem(item) { return this.save(`inbox/${item.id}`, item); }
  dropItem(id) { return this.save(`inbox/${id}`, undefined); }

  /* корзина */
  applyCapture({ item, revision }) {
    if (!item?.id || this.items.some(existing => existing.id === item.id) || this.trashItems.some(existing => existing.id === item.id)) return;
    if (revision) this.revisions.set(`inbox/${item.id}`, revision);
    this.items.push(item);
    this.changed("inbox");
  }
  accepted(delivery) {
    return this.inboxMetrics.has(inboxMetricPrefix + "move/" + delivery.id);
  }
  movedItems() {
    const moved = new Map();
    const mark = (id, when) => {
      if (id) moved.set(id, Math.max(moved.get(id) || 0, Date.parse(when) || 0));
    };
    for (const delivery of this.deliveries) mark(delivery.item?.id, delivery.movedAt || delivery.notBefore);
    for (const [key, metric] of this.inboxMetrics) {
      if (key.startsWith(inboxMetricPrefix + "move/")) mark(metric?.itemId, metric?.movedAt);
    }
    return moved;
  }
  openItems() {
    if (!this.items.length) return [];
    const moved = this.movedItems();
    return this.items.filter(item => !moved.has(item.id) || Date.parse(item.restoredAt) > moved.get(item.id));
  }
  visibleItems(now = Date.now()) {
    return this.openItems().filter(i => !i.snoozeUntil || Date.parse(i.snoozeUntil) <= now)
      .sort((a, b) => Date.parse(a.created) - Date.parse(b.created));
  }
  visibleCount(now = Date.now()) {
    let count = 0;
    for (const item of this.openItems()) {
      if (!item.snoozeUntil || Date.parse(item.snoozeUntil) <= now) count++;
    }
    return count;
  }
  nextSnoozeEnd(now = Date.now()) {
    const t = this.openItems().map(i => i.snoozeUntil && Date.parse(i.snoozeUntil)).filter(x => x && x > now);
    return t.length ? Math.min(...t) : null;
  }
  add(text, options) {
    return this.addWithFiles(text, options, []);
  }

  pendingCaptures = new Set();

  addWithFiles(text, options, files, checkActive = () => {}) {
    return this.trackCapture(this.saveCapture(text, options, files, checkActive));
  }

  trackCapture(job) {
    this.pendingCaptures.add(job);
    const done = () => this.pendingCaptures.delete(job);
    job.then(done, done);
    return job;
  }

  async saveCapture(text, options, files, checkActive) {
    const item = makeItem(text, options);
    if (!item.text && !files.length) return null;
    if (files.length) item.attachments = files.map(file => ({ name: file.name.slice(0, 200), size: file.size, type: file.type, lastModified: file.lastModified }));
    if (files.length === 1 && Number.isSafeInteger(options?.voiceDurationMs) && options.voiceDurationMs > 0) {
      item.voice = { v: 1, index: 0, durationMs: options.voiceDurationMs };
    }
    const changes = files.map((value, index) => ({key: attachmentKey(item.id, index), value}));
    changes.push({key: "inbox/" + item.id, value: item});
    await this.saveTogether(changes, checkActive);
    if (!this.items.some(other => other.id === item.id)) this.items.push(item);
    this.changed("inbox");
    return item;
  }

  async readAttachment(item, index) {
    const meta = Number.isSafeInteger(index) && item?.attachments?.[index];
    if (!meta) throw new Error("Вложение не найдено");
    const blob = await core.get(NS, attachmentKey(item.id, index));
    if (!(blob instanceof Blob) || blob.size !== meta.size) throw new Error("Вложение ещё не получено");
    return new File([blob], meta.name, { type: meta.type, lastModified: meta.lastModified });
  }
  async readAttachments(item) {
    if (captureNeedsReview(item)) throw new Error("Сначала подтвердите происхождение записи");
    return Promise.all((item.attachments || []).map((_, index) => this.readAttachment(item, index)));
  }
  async editCapture(item, text) {
    const id = item.id;
    text = text.trim();
    if (!text && !item.attachments?.length) throw new Error("Введите текст записи");
    if (text.length > 4000) throw new Error("В записи может быть до 4000 символов");
    const previous = new Set(tagsOf(item.text));
    const tags = [...new Set([...(item.tags || []).filter(tag => !previous.has(tag)), ...tagsOf(text)])];
    const next = { ...item, text, tags };
    const check = () => {
      if (captureNeedsReview(item) || !this.openItems().includes(item) || this.trashChanges.has(id)) {
        throw new Error("Запись изменилась. Откройте её заново.");
      }
    };
    check();
    if (text === item.text) return;
    await this.saveTogether([{key: "inbox/" + id, value:next}], check);
    this.items = this.items.map(entry => entry === item ? next : entry);
    this.changed("inbox");
  }

  async confirmCapture(id) {
    const item = this.items.find(entry => entry.id === id);
    if (!captureNeedsReview(item)) return false;
    const next = { ...item, captureReviewed: true };
    await this.saveItem(next);
    this.items = this.items.map(entry => entry === item ? next : entry);
    this.changed("inbox");
    return true;
  }
  take(id) {
    return this.trackCapture(this.undoCapture(id));
  }
  async undoCapture(id) {
    const item = this.openItems().find(entry => entry.id === id);
    if (!item || this.trashChanges.has(id) || this.deliveries.some(d => d.item.id === id)) return null;
    this.trashChanges.add(id);
    try {
      await this.deleteCapture(item);
      this.items = this.items.filter(entry => entry.id !== id);
      this.changed("inbox");
      return item;
    } finally { this.trashChanges.delete(id); }
  }
  async setTrashed(id, trashed) {
    const item = (trashed ? this.items : this.trashItems).find(x => x.id === id);
    if (!item || item.purging || this.trashChanges.has(id)) return false;
    const next = { ...item };
    if (trashed) next.trashedAt = new Date().toISOString();
    else { delete next.trashedAt; delete next.snoozeUntil; }
    this.trashChanges.add(id);
    try {
      if (!trashed) {
        await this.saveTrashMetric(item);
      }
      await this.saveItem(next);
      this.items = this.items.filter(x => x.id !== id);
      this.trashItems = this.trashItems.filter(x => x.id !== id);
      (trashed ? this.trashItems : this.items).push(next);
      this.changed("trash");
      this.changed("inbox");
      return true;
    } finally { this.trashChanges.delete(id); }
  }
  saveTrashMetric(item) {
    const key = `trash/${item.id}/${Date.parse(item.trashedAt)}`;
    return this.saveInboxMetric(key, { itemId: item.id, capturedAt: item.created, trashedAt: item.trashedAt });
  }
  async deleteCapture(item) {
    const keys = (item.attachments || []).map((_, index) => attachmentKey(item.id, index));
    const missing = keys.filter(key => !this.revisions.has(key));
    if (missing.length) {
      const { basis } = await core.dumpKeys(NS, missing);
      for (const key of missing) if (basis?.[key] && !this.revisions.has(key)) this.revisions.set(key, basis[key]);
    }
    keys.push("inbox/" + item.id);
    await this.saveTogether(keys.map(key => ({ key })));
  }
  async purgeTrashItem(id, trashedAt) {
    const current = () => this.trashItems.find(item => item.id === id && item.trashedAt === trashedAt);
    const item = current();
    if (!item || this.trashChanges.has(id)) return false;
    this.trashChanges.add(id);
    try {
      if (!item.purging) {
        await this.saveTrashMetric(item);
        if (!current()) return false;
        const pending = { ...item, purging: true };
        await this.saveItem(pending);
        this.trashItems = this.trashItems.map(entry => entry.id === id ? pending : entry);
        this.changed("trash");
      }
      if (!current()?.purging) return false;
      await this.deleteCapture(item);
      this.trashItems = this.trashItems.filter(entry => entry.id !== id);
      this.changed("trash");
      return true;
    } finally { this.trashChanges.delete(id); }
  }
  snooze(id, until) {
    const item = this.items.find(x => x.id === id);
    if (!item || captureNeedsReview(item)) return null;
    const before = item.snoozeUntil || null;
    item.snoozeUntil = until.toISOString();
    this.saveItem(item);
    this.changed("inbox");
    return before;
  }
  unsnooze(id, before) {
    const item = this.items.find(x => x.id === id);
    if (!item) return;
    if (before) item.snoozeUntil = before; else delete item.snoozeUntil;
    this.saveItem(item);
    this.changed("inbox");
  }

  /* доставки: элемент ушёл из корзины, но приложение его ещё не забрало */
  async deliver(item, target, delayMs) {
    if (this.trashChanges.has(item.id)) throw new Error("Дождитесь завершения операции с записью");
    if (captureNeedsReview(item) || captureNeedsReview(this.items.find(entry => entry.id === item.id))) {
      throw new Error("Сначала подтвердите происхождение записи");
    }
    const d = { id: uid(), appId: target.appId, type: target.type, label: target.label, item,
                targetName: target.name || target.label, movedAt: new Date(Math.max(Date.now(), Date.parse(item.restoredAt) || 0)).toISOString(),
                notBefore: new Date(Date.now() + delayMs).toISOString() };
    const key = `deliveries/${d.id}`;
    this.trashChanges.add(item.id);
    try {
      await this.save(key, d);
      try { await this.dropItem(item.id); }
      catch (error) {
        await this.save(key, undefined);
        throw error;
      }
    } finally { this.trashChanges.delete(item.id); }
    this.items = this.items.filter(entry => entry.id !== item.id);
    if (!this.deliveries.some(delivery => delivery.id === d.id)) this.deliveries.push(d);
    this.changed("inbox");
    this.changed("deliveries");
    return d;
  }
  async saveInboxMetric(key, value) {
    const fullKey = inboxMetricPrefix + key;
    await this.save(fullKey, value);
    if (value) this.inboxMetrics.set(fullKey, value);
    else this.inboxMetrics.delete(fullKey);
    this.changed("inbox-metrics");
  }
  async acceptDelivery(delivery) {
    if (delivery.movedAt) await this.saveInboxMetric(`move/${delivery.id}`, {
      itemId: delivery.item.id, capturedAt: delivery.item.created, movedAt: delivery.movedAt,
      appId: delivery.appId, type: delivery.type, target: delivery.targetName,
    });
    await this.cancelDelivery(delivery.id);
  }
  async forgetMove(id) {
    const key = `move/${id}`;
    if (this.inboxMetrics.has(inboxMetricPrefix + key)) await this.saveInboxMetric(key, undefined);
  }
  async cancelDelivery(id) {
    const delivery = this.deliveries.find(d => d.id === id);
    if (!delivery) return null;
    await this.save(`deliveries/${id}`, undefined);
    this.deliveries = this.deliveries.filter(d => d.id !== id);
    this.changed("deliveries");
    return delivery;
  }
  async restoreDeliveryItem(item) {
    if (this.trashItems.some(entry => entry.id === item.id)) throw new Error("Карточка уже в мусоре");
    if (this.openItems().some(entry => entry.id === item.id)) return;
    const restored = { ...item, restoredAt: new Date(Math.max(Date.now(), (this.movedItems().get(item.id) || 0) + 1)).toISOString() };
    await this.saveItem(restored);
    this.items = [...this.items.filter(entry => entry.id !== item.id), restored];
    this.changed("inbox");
  }

  /* карточки «Сегодня» */
  setCard(appId, card, notify = true) {
    if (JSON.stringify(this.cards[appId]) === JSON.stringify(card)) return;
    if (card) this.cards[appId] = card; else delete this.cards[appId];
    void this.save(`cards/${appId}`, card ? {...card, cacheVersion:1} : undefined)
      .catch(() => {}); // The shared save handler already reports storage errors.
    if (notify) this.changed("cards");
  }

  setSetting(key, value) {
    return this.updateSettings({ [key]: value });
  }
  updateSettings(patch) {
    return this.savePreferences("settings", patch);
  }
  setLocal(key, value) {
    return this.savePreferences("settings-local", { [key]: value });
  }

  pendingSettings = new Set();
  savePreferences(key, patch) {
    const field = key === "settings" ? "settings" : "local";
    const revisions = this.revisions;
    // Формируем снимок внутри очереди, чтобы не захватить отклонённую правку.
    const prepare = () => {
      const next = { ...this[field], ...patch };
      if (field === "settings") {
        delete next.theme;
        delete next.themeSchedules;
      }
      return next;
    };
    const committed = () => {
      if (this.revisions === revisions) Object.assign(this[field], patch);
    };
    const preference = key + "/" + Object.keys(patch).sort().join(",");
    const job = persist(NS, [{key, prepare, committed}], revisions, () => {
      if (this.revisions !== revisions) throw new Error("Профиль изменился. Откройте настройки снова.");
    }).then(() => {
      if (this.revisions !== revisions) return false;
      this.onPreferenceResult?.(preference);
      // При уходе из поля имени следующий элемент уже может получать фокус.
      this.changed(field === "settings" && Object.keys(patch).length === 1 && Object.hasOwn(patch,"name") ? "profile" : "settings");
      return true;
    }, error => {
      if (this.onPreferenceResult) this.onPreferenceResult(preference, error);
      else this.onError?.(error);
      return false;
    });
    this.pendingSettings.add(job);
    const done = () => this.pendingSettings.delete(job);
    job.then(done, done);
    return job;
  }

  /* конфликты синхронизации: вернуть проигравшую версию или забыть о ней */
  async restoreConflict(id, stamp, basis) {
    const c = this.conflicts.find(x => x.id === id);
    if (!c) throw new Error("Конфликт уже закрыт");
    if (c.variants) {
      const version = c.variants.find(v => JSON.stringify([v.ts, v.dev]) === stamp);
      if (!version) throw new Error("Конфликт изменился. Выберите версию снова.");
      if (version.del) await core.remove(c.ns, c.key, c.basis);
      else {
        const value = version.blob ? await core.conflictBlob(id, version.blob, version.mime) : version.json;
        await core.set(c.ns, c.key, value, c.basis);
      }
      this.resolved.set(id, JSON.stringify(c.basis));
      this.conflicts = this.conflicts.filter(x => x.id !== id);
      this.changed("conflicts");
      return c;
    }
    if (c.value == null) throw new Error("Содержимое сохранённой версии недоступно");
    await core.set(c.ns, c.key, c.value, basis);
    await this.dropConflict(id);
    return c;
  }
  async dropConflict(id) {
    await this.dropConflicts([id]);
  }
  async dropConflicts(ids) {
    // Для современных конфликтов нужен выбор версии. Их нельзя закрыть удалением уведомления.
    const allowed = new Set(this.conflicts.filter(c => !c.variants || isCardConflict(c)).map(c => c.id));
    const dismissed = new Set(ids.filter(id => allowed.has(id)));
    await Promise.all([...dismissed].map(id => this.save(`conflicts/${id}`, undefined)));
    this.conflicts = this.conflicts.filter(c => !dismissed.has(c.id));
    this.changed("conflicts");
  }
}
