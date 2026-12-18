/* Сериализуем пересекающиеся записи. Разные ключи оболочки могут сохраняться
   параллельно, один пакет получает все версии только после предыдущих записей. */
import { core } from "./core.js";

const queues = new WeakMap();

export function withKeys(revisions, keys, operation) {
  if (!queues.has(revisions)) queues.set(revisions, new Map());
  const queue = queues.get(revisions);
  const task = Promise.all(keys.map(key => queue.get(key))).then(operation);
  const done = () => {
    for (const key of keys) if (queue.get(key) === tail) queue.delete(key);
  };
  const tail = task.then(done, done);
  for (const key of keys) queue.set(key, tail);
  return task;
}

export function persist(ns, entries, revisions, active = () => {}, batch = false) {
  const keys = entries.map(({ key }) => key);
  if (!keys.length || keys.length > 8192 || new Set(keys).size !== keys.length ||
      keys.some(key => typeof key !== "string" || !key || key.length > 400 ||
        key.split("/").some(part => !part || part === "." || part === ".."))) {
    return Promise.reject(new Error("Проверьте количество и имена ключей в пакете"));
  }
  return withKeys(revisions, keys, async () => {
    active();
    const changes = entries.map(({key, value, prepare}) => ({
      key, value: typeof prepare === "function" ? prepare() : value, basis: revisions.get(key) || {},
    }));
    let clocks;
    if (!batch && changes.length === 1) {
      const [{key, value, basis}] = changes;
      clocks = [value === undefined ? await core.remove(ns, key, basis) : await core.set(ns, key, value, basis)];
    } else {
      clocks = await core.batch(ns, changes, active);
    }
    for (const [i, key] of keys.entries()) {
      if (clocks[i] && typeof clocks[i] === "object") revisions.set(key, clocks[i]);
    }
    for (const entry of entries) if (typeof entry.committed === "function") entry.committed();
  });
}

export async function saveAppData(host, frame, id, entries, current, batch) {
  await persist(id, entries, frame.basis, current, batch);
  current();
  const keys = entries.map(({key, value}) => {
    if (value === undefined) frame.keys.delete(key); else frame.keys.add(key);
    return key;
  });
  if (host.apps.get(id)?.source === "builtin") {
    if (id === "chronos") host.activityChanged(keys);
    if (id === "knowledge") host.knowledgeChanged(keys);
  }
  if (id === "books" || id === "calendar") window.dispatchEvent(new Event("hub-rule-input"));
  host.statisticsChanged(id, keys);
}
