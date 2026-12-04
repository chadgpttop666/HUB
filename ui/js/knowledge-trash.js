import { core } from "./core.js";

const namespace = "knowledge";
const trashKey = id => `trash/${id}`;
const validId = id => typeof id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);
const validEntry = (key, entry) => validId(entry?.id) && key === trashKey(entry.id) &&
  typeof entry.trashedAt === "string" && Number.isFinite(Date.parse(entry.trashedAt));

export async function listKnowledgeTrash() {
  const { json } = await core.dump(namespace, "trash");
  return Object.entries(json).filter(([key, entry]) => validEntry(key, entry)).map(([, entry]) => ({
    id: entry.id,
    text: typeof entry.title === "string" && entry.title.trim() ? entry.title : "Без названия",
    trashedAt: entry.trashedAt,
    purging: entry.purging === true,
    trashOrigin: namespace,
  }));
}

export async function changeKnowledgeTrash({ id, trashedAt, purge, active, changed }) {
  if (!validId(id)) return false;
  const markerKey = trashKey(id), noteKey = `notes/${id}`;
  const read = () => core.dumpKeys(namespace, [markerKey, noteKey]);
  let snapshot = await read();
  const marker = snapshot.json[markerKey];
  if (!validEntry(markerKey, marker) || marker.trashedAt !== trashedAt) return false;
  if (!purge && (marker.purging || snapshot.json[noteKey]?.id !== id)) return false;

  const remove = async (key, basis) => {
    active();
    await core.remove(namespace, key, basis?.[key] || {});
    changed.add(key);
  };
  active();
  if (purge) {
    if (!marker.purging) {
      await core.set(namespace, markerKey, { ...marker, purging: true }, snapshot.basis?.[markerKey] || {});
      changed.add(markerKey);
    }
    const [versions, attachments] = await Promise.all([
      core.dump(namespace, `versions/${id}`), core.dump(namespace, `attachments/${id}`),
    ]);
    snapshot = await read();
    const current = snapshot.json[markerKey];
    if (!current?.purging || current.trashedAt !== trashedAt) return false;
    active();
    for (const key of Object.keys(versions.json)) await remove(key, versions.basis);
    for (const key of [...Object.keys(attachments.blobs), ...Object.keys(attachments.json)]) await remove(key, attachments.basis);
    if (snapshot.json[noteKey]) await remove(noteKey, snapshot.basis);
  }
  await remove(markerKey, snapshot.basis);
  return true;
}
