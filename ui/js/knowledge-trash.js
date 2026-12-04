import { core } from "./core.js";

const namespace = "knowledge";
const trashKey = id => `trash/${id}`;
const validId = id => typeof id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);
const validEntry = (key, entry) => (validId(entry?.id) || (entry?.kind === "vault" && entry.id === "default")) && key === trashKey(entry.id) &&
  typeof entry.trashedAt === "string" && Number.isFinite(Date.parse(entry.trashedAt));
const vaultOf = entry => entry?.vaultId || "default";

export async function listKnowledgeTrash() {
  const { json } = await core.dump(namespace, "trash");
  return Object.entries(json).filter(([key, entry]) => validEntry(key, entry)).map(([, entry]) => ({
    id: entry.id,
    text: typeof entry.title === "string" && entry.title.trim() ? entry.title : "Без названия",
    trashedAt: entry.trashedAt,
    purging: entry.purging === true,
    trashOrigin: namespace,
    trashKind: ["folder", "vault"].includes(entry.kind) ? entry.kind : "note",
  }));
}

export async function changeKnowledgeTrash({ id, trashedAt, purge, active, changed }) {
  if (!validId(id) && id !== "default") return false;
  const markerKey = trashKey(id);
  const markerSnapshot = await core.dumpKeys(namespace, [markerKey]);
  const marker = markerSnapshot.json[markerKey];
  if (!validEntry(markerKey, marker) || marker.trashedAt !== trashedAt) return false;
  const folder = marker.kind === "folder", vault = marker.kind === "vault";
  const entryKey = `${vault ? "vaults" : folder ? "folders" : "notes"}/${id}`;
  if (!purge && (marker.purging || ((!vault || id !== "default") && (await core.get(namespace, entryKey))?.id !== id))) return false;

  const remove = async (key, basis) => {
    active();
    await core.remove(namespace, key, basis?.[key] || {});
    changed.add(key);
  };
  if (!purge) {
    await remove(markerKey, markerSnapshot.basis);
    return true;
  }
  active();
  if (!marker.purging) {
    await core.set(namespace, markerKey, { ...marker, purging: true }, markerSnapshot.basis?.[markerKey] || {});
    changed.add(markerKey);
  }
  const current = await core.dumpKeys(namespace, [markerKey, entryKey]);
  if (!current.json[markerKey]?.purging || current.json[markerKey].trashedAt !== trashedAt) return false;

  async function removeNote(noteId, basis) {
    const [versions, attachments] = await Promise.all([
      core.dump(namespace, `versions/${noteId}`), core.dump(namespace, `attachments/${noteId}`),
    ]);
    for (const key of Object.keys(versions.json)) await remove(key, versions.basis);
    for (const key of [...Object.keys(attachments.blobs), ...Object.keys(attachments.json)]) await remove(key, attachments.basis);
    if (basis) await remove(`notes/${noteId}`, basis);
  }

  if (folder || vault) {
    const [folders, notes, trash] = await Promise.all([
      core.dump(namespace, "folders"), core.dump(namespace, "notes"), core.dump(namespace, "trash"),
    ]);
    const children = new Map();
    for (const [key, entry] of Object.entries(folders.json)) {
      if (!validId(entry?.id) || key !== `folders/${entry.id}` || vaultOf(entry) !== vaultOf(marker)) continue;
      const siblings = children.get(entry.parent) || [];
      siblings.push(entry.id);
      children.set(entry.parent, siblings);
    }
    const descendants = new Set(vault
      ? Object.values(folders.json).filter(entry => validId(entry?.id) && vaultOf(entry) === id).map(entry => entry.id) : [id]);
    if (folder) for (const parent of descendants) for (const child of children.get(parent) || []) descendants.add(child);
    for (const [key, note] of Object.entries(notes.json)) {
      if (!validId(note?.id) || key !== `notes/${note.id}` || (!vault && !descendants.has(note.folderId)) || vaultOf(note) !== vaultOf(marker)) continue;
      if (trash.json[trashKey(note.id)]) await remove(trashKey(note.id), trash.basis);
      await removeNote(note.id, notes.basis || {});
    }
    for (const folderId of [...descendants].reverse()) {
      if (folderId !== id && trash.json[trashKey(folderId)]) await remove(trashKey(folderId), trash.basis);
      const key = `folders/${folderId}`;
      if (folders.json[key]) await remove(key, folders.basis);
    }
    if (vault && id === "default") {
      active();
      await core.set(namespace, entryKey, { id, name: marker.title || "Личное", purged: true }, current.basis?.[entryKey] || {});
      changed.add(entryKey);
    } else if (vault && current.json[entryKey]) await remove(entryKey, current.basis);
  } else {
    await removeNote(id, current.json[entryKey] ? current.basis || {} : null);
  }
  await remove(markerKey, current.basis);
  return true;
}
