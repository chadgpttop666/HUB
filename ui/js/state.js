/* state.js — собственные данные хаба: корзина, доставки в приложения, карточки «Сегодня», настройки.
   Всё лежит в пространстве имён "hub": inbox/<id>, deliveries/<id>, cards/<приложение>, settings,
   settings-local (не синхронизируется). По ключу на элемент — чтобы правки с двух устройств
   сливались, а не затирали друг друга. Записи по одному ключу идут строго по очереди. */
import { core } from "./core.js";

const NS = "hub";
const queues = new Map();
function persist(key, value, revisions) {
  const prev = queues.get(key) || Promise.resolve();
  const next = prev.then(async () => {
    const basis = revisions.get(key) || {};
    const saved = value === undefined ? await core.remove(NS, key, basis) : await core.set(NS, key, value, basis);
    if (saved && typeof saved === "object") revisions.set(key, saved);
  });
  queues.set(key, next.catch(() => {}));
  return next;
}

export let DEVICE = "pc";
export function setDevice(d) { DEVICE = d || "pc"; }
export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
export const tagsOf = text => [...new Set((String(text).match(/(^|\s)#([\p{L}\p{N}_-]+)/gu) || []).map(t => t.trim().slice(1).toLowerCase()))];
export const isCardConflict = c => c.ns === "hub" && c.key.startsWith("cards/");
const attachmentKey = (id, index) => `inbox-files/${id}/${index}`;
export const inboxMetricPrefix = "inbox-metrics/";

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
  }
  async load() {
    const { json, basis } = await core.dump(NS);
    this.revisions = new Map(Object.entries(basis || {}));
    this.items = []; this.trashItems = []; this.deliveries = []; this.cards = {}; this.conflicts = []; this.folders = []; this.themes = [];
    this.inboxMetrics.clear();
    for (const [k, v] of Object.entries(json)) {
      if (!v) continue;
      if (k.startsWith("inbox/")) (v.trashedAt ? this.trashItems : this.items).push(v);
      else if (k.startsWith("deliveries/")) this.deliveries.push(v);
      else if (k.startsWith(inboxMetricPrefix)) this.inboxMetrics.set(k, v);
      else if (k.startsWith("cards/")) this.cards[k.slice(6)] = v;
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
        (old === "inbox" && x.trashedAt ? this.trashItems : list).push(x);
        await core.set(NS, prefix + x.id, x);
      }
      await core.remove(NS, old);
    }
    for (const id of this.resolved.keys()) if (!json[`conflicts/${id}`]) this.resolved.delete(id);
    this.conflicts.sort((a, b) => (b.at || 0) - (a.at || 0));
  }
  changed(what) { this.dispatchEvent(new CustomEvent("change", { detail: what })); }
  get unresolvedCount() { return this.conflicts.filter(c => !isCardConflict(c)).length; }
  save(key, value) {
    return persist(key, value, this.revisions).catch(e => { if (this.onError) this.onError(e); throw e; });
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
  visibleItems(now = Date.now()) {
    return this.items.filter(i => !i.snoozeUntil || Date.parse(i.snoozeUntil) <= now)
      .sort((a, b) => Date.parse(a.created) - Date.parse(b.created));
  }
  visibleCount(now = Date.now()) {
    let count = 0;
    for (const item of this.items) {
      if (!item.snoozeUntil || Date.parse(item.snoozeUntil) <= now) count++;
    }
    return count;
  }
  nextSnoozeEnd(now = Date.now()) {
    const t = this.items.map(i => i.snoozeUntil && Date.parse(i.snoozeUntil)).filter(x => x && x > now);
    return t.length ? Math.min(...t) : null;
  }
  add(text, options) {
    const item = makeItem(text, options);
    if (!item.text) return null;
    this.items.push(item);
    this.saveItem(item);
    this.changed("inbox");
    return item;
  }

  async addWithFiles(text, options, files, checkActive = () => {}) {
    const item = makeItem(text, options);
    if (!item.text && !files.length) return null;
    const written = [];
    if (files.length) item.attachments = files.map(file => ({ name: file.name.slice(0, 200), size: file.size, type: file.type, lastModified: file.lastModified }));
    try {
      for (const [index, file] of files.entries()) {
        checkActive();
        const key = attachmentKey(item.id, index);
        written.push(key);
        await core.set(NS, key, file);
      }
      checkActive();
      await this.saveItem(item);
    } catch (error) {
      await Promise.allSettled(written.map(key => core.remove(NS, key)));
      throw error;
    }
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
    return Promise.all((item.attachments || []).map((_, index) => this.readAttachment(item, index)));
  }
  take(id) {
    const i = this.items.findIndex(x => x.id === id);
    if (i < 0) return null;
    const [item] = this.items.splice(i, 1);
    this.dropItem(id);
    this.changed("inbox");
    return item;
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
      for (const [index] of (item.attachments || []).entries()) {
        if (!current()?.purging) return false;
        await this.save(attachmentKey(id, index), undefined);
      }
      if (!current()?.purging) return false;
      await this.dropItem(id);
      this.trashItems = this.trashItems.filter(entry => entry.id !== id);
      this.changed("trash");
      return true;
    } finally { this.trashChanges.delete(id); }
  }
  snooze(id, until) {
    const item = this.items.find(x => x.id === id);
    if (!item) return null;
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
    const d = { id: uid(), appId: target.appId, type: target.type, label: target.label, item,
                targetName: target.name || target.label, movedAt: new Date().toISOString(),
                notBefore: new Date(Date.now() + delayMs).toISOString() };
    const key = `deliveries/${d.id}`;
    await this.save(key, d);
    try { await this.dropItem(item.id); }
    catch (error) {
      await this.save(key, undefined);
      throw error;
    }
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
    if (this.items.some(entry => entry.id === item.id)) return;
    await this.saveItem(item);
    if (!this.items.some(entry => entry.id === item.id)) this.items.push(item);
    this.changed("inbox");
  }

  /* карточки «Сегодня» */
  setCard(appId, card) {
    if (card) this.cards[appId] = card; else delete this.cards[appId];
    this.save(`cards/${appId}`, card || undefined);
    this.changed("cards");
  }

  setSetting(key, value) {
    this.updateSettings({ [key]: value });
  }
  updateSettings(patch) {
    Object.assign(this.settings, patch);
    this.save("settings", this.settings);
    this.changed("settings");
  }
  setLocal(key, value) {
    this.local[key] = value;
    this.save("settings-local", this.local);
    this.changed("settings");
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
