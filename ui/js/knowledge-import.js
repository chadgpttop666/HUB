import { core } from "./core.js";
import { photoType } from "./capture-files.js";

const ns = "knowledge", lists = "nine-lists";
const chunkSize = 4 * 1024 * 1024;
const activeVaultKey = "localstorage/active-vault";

export async function visibleNotes(full=false, snapshot=null, query="") {
  if (snapshot) return filterNotes(snapshot,snapshot,snapshot,snapshot,snapshot[activeVaultKey]);
  const terms = query.toLowerCase().replace(/ё/g,"е").split(/\s+/)
    .filter(term=>/^[а-яa-z0-9._-]{1,80}$/.test(term)).slice(0,8);
  const candidates = full && terms.length && core.searchCandidates;
  const [notes, { json: vaults }, { json: folders }, { json: trash }, saved] = await Promise.all([
    candidates ? core.searchCandidates(ns,[terms],[]) : full ? core.dump(ns,"notes").then(d=>d.json) : core.knowledgeNoteMetadata(), core.dump(ns, "vaults"), core.dump(ns, "folders"),
    core.dump(ns, "trash"), core.get(ns, activeVaultKey),
  ]);
  return filterNotes(notes,vaults,folders,trash,saved);
}
function filterNotes(notes,vaults,folders,trash,saved) {
  const closed = row => row && (row.deleted || row.deletedAt || row.hidden || row.private || row.archived || row.trashedAt || row.conflict || row.purged || row.purging);
  const trashed = id => typeof trash[`trash/${id}`]?.trashedAt === "string" && trash[`trash/${id}`].id === id;
  const available = ["default", ...Object.keys(vaults).filter(key=>key.startsWith("vaults/")).sort().map(key => key.slice("vaults/".length)).filter(id => id !== "default")]
    .filter(id => {
      const vault = vaults[`vaults/${id}`];
      const valid = vault?.id === id && typeof vault.name === "string" && vault.name.trim();
      return !closed(vault) && !(trashed(id) && trash[`trash/${id}`].kind === "vault") && (valid ? !vault.purged : id === "default");
    });
  const vault = available.includes(saved) ? saved : available[0];
  const hidden = new Map();
  const hiddenFolder = id => {
    const seen = new Set();
    while (id && !seen.has(id)) {
      const folder = folders[`folders/${id}`];
      if (folder?.id !== id || !folder.name) break;
      if (hidden.has(id)) break;
      seen.add(id);
      if (trashed(id) || closed(folder) || (folder.vaultId||"default")!==vault) break;
      id = folder.parent;
    }
    const result = hidden.get(id) ?? Boolean(id);
    for (const folder of seen) hidden.set(folder, result);
    return result;
  };
  return Object.entries(notes).filter(([key, note]) => note?.id && key === `notes/${note.id}`
    && !closed(note) && (note.vaultId || "default") === vault && !trashed(note.id) && !hiddenFolder(note.folderId));
}
export async function knowledgeCard() {
  const count = core.dashboard ? (await core.dashboard(ns)).noteCount : (await visibleNotes()).length;
  return { main: count ? `Заметок: ${count}` : "Заметок пока нет", action: { label: "Открыть", open: "note-list" } };
}

// Stable across devices and retries, even for list records with old non-UUID IDs.
export async function importId(...parts) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(parts))));
  digest[6] = 0x80 | (digest[6] & 15);
  digest[8] = 0x80 | (digest[8] & 63);
  const hex = [...digest.subarray(0, 16)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

async function destination() {
  const [{ json: settings }, { json: vaults }, { json: folders }, { json: trash }] = await Promise.all([
    core.dumpKeys(ns, ["note-locations"]), core.dump(ns, "vaults"), core.dump(ns, "folders"), core.dump(ns, "trash"),
  ]);
  const choice = settings["note-locations"]?.incoming;
  const available = id => typeof id === "string" && id && !trash[`trash/${id}`] &&
    (id === "default" ? !vaults["vaults/default"]?.purged : vaults[`vaults/${id}`]?.id === id);
  const vaultId = [choice?.vaultId, "default", ...Object.values(vaults).map(value => value.id)].find(available);
  if (!vaultId) throw new Error("Сначала создайте хранилище в «Заметках»");
  const folderId = choice?.vaultId === vaultId ? choice.folderId : null;
  const seen = new Set();
  for (let id = folderId; id;) {
    const folder = folders[`folders/${id}`];
    if (!folder || (folder.vaultId || "default") !== vaultId || seen.has(id) || trash[`trash/${id}`]) return { vaultId, folderId: null };
    seen.add(id);
    id = folder.parent;
  }
  return { vaultId, folderId: folderId || null };
}

export async function importNote(id, item, files, { createdAt, capturedAt, trashedAt, active = () => {} } = {}) {
  const key = `notes/${id}`, markerKey = `trash/${id}`, changed = [];
  if (await core.get(ns, key)) return [key];
  const place = await destination();
  active();
  if (trashedAt && !(await core.get(ns, markerKey))) {
    // Stage the trash marker before the note so an interrupted import stays in the trash.
    await core.set(ns, markerKey, { id, vaultId: place.vaultId, title: String(item.text || "").slice(0, 160), trashedAt });
    changed.push(markerKey);
  }
  const raw = String(item.text || "");
  const meaningful = raw.split(/\r?\n/).map(line => line.trim().replace(/^#{1,6}\s+|\s+#+$/g, "")).filter(Boolean);
  const heading = meaningful[0] || files[0]?.name || "Заметка";
  const letters = [...heading];
  const title = letters.length > 60 ? letters.slice(0, 59).join("").trimEnd() + "…" : heading;
  const body = [raw, ...(item.tags || [])
    .filter(tag => typeof tag === "string" && tag && !raw.includes(`#${tag}`)).map(tag => `#${tag}`)].filter(Boolean);
  for (const [index, file] of files.entries()) {
    const name = file.name.slice(0, 240);
    const suffix = name.replace(/[\\/\[\]#|\n\r]/g, "_");
    const base = `attachments/${id}/${await importId(id, index)}`;
    const count = Math.ceil(file.size / chunkSize);
    const photo = photoType(file);
    const type = photo || file.type || "application/octet-stream";
    if (count > 32) throw new Error("Вложение превышает 128 МБ");
    for (let i = 0; i < count; i++) {
      active();
      const chunk = `${base}/chunks/${i}`;
      await core.set(ns, chunk, file.slice(i * chunkSize, (i + 1) * chunkSize));
      changed.push(chunk);
    }
    active();
    await core.set(ns, `${base}/meta`, { base, noteId: id, name, size: file.size, count, type });
    changed.push(`${base}/meta`);
    body.push(photo ? `![[${base}/${suffix}]]` : `[[${base}/${suffix}|${suffix}]]`);
  }
  const time = new Date(createdAt ?? Date.now()).getTime();
  const created = Number.isFinite(time) ? time : Date.now();
  active();
  await core.set(ns, key, { id, ...place, title, body: body.join("\n\n"), createdAt: created, updatedAt: created,
    ...(capturedAt ? { sourceCapturedAt: capturedAt, sourceCaptureId: item.id } : {}) });
  changed.push(key);
  return changed;
}

export async function receiveKnowledgeDelivery(delivery, files, active) {
  const id = await importId("inbox", delivery.id);
  active();
  return importNote(id, delivery.item, files, { createdAt: delivery.movedAt, capturedAt: delivery.item.created, active });
}

export async function publishBookReview(bookId, active) {
  if (typeof bookId !== "string" || !/^[a-zA-Z0-9._-]{1,90}$/.test(bookId) || bookId === "." || bookId === "..") throw Error("Проверьте книгу");
  const { json: source } = await core.dumpKeys("books", [`books/${bookId}`, `reviews/${bookId}`]);
  const book = source[`books/${bookId}`], review = source[`reviews/${bookId}`];
  if (book?.id !== bookId || typeof book.title !== "string" || !review?.body && !review?.intro) throw Error("Сначала сохраните рецензию");
  const id = await importId("book-review", bookId), key = `notes/${id}`;
  const { json, basis } = await core.dumpKeys(ns, [key, `trash/${id}`]);
  if (json[`trash/${id}`]) throw Error("Сначала восстановите связанную заметку из мусора");
  const secureText = (value, limit) => String(value || "").slice(0, limit).replaceAll("<!-- hub-review:", "&lt;!-- hub-review:");
  const fragment = [secureText(review.title, 140), secureText(review.intro, 600), secureText(review.body, 15000)].filter(Boolean).join("\n\n");
  const block = `<!-- hub-review:start -->\n${fragment}\n<!-- hub-review:end -->`;
  const previous = json[key];
  let note;
  if (previous) {
    if (previous.sourceBookId !== bookId || typeof previous.sourceBookBlock !== "string" || !previous.body.includes(previous.sourceBookBlock)) {
      throw Error("В связанном блоке есть ручные правки. Скопируйте их перед обновлением рецензии.");
    }
    if (block === previous.sourceBookBlock) return id;
    note = { ...previous, body: previous.body.replace(previous.sourceBookBlock, () => block), updatedAt: Date.now(),
      dateSources: { ...previous.dateSources, modified: "confirmed" }, sourceBookBlock: block };
  } else {
    const place = await destination(), now = Date.now();
    note = { ...place, id, title: book.title.slice(0, 180), body: block, createdAt: now, updatedAt: now, sourceBookId: bookId, sourceBookBlock: block };
  }
  active();
  await core.set(ns, key, note, basis?.[key] || {});
  return id;
}

export async function publishBookFile(bookId, itemId, index, active) {
  const isId = value => typeof value === "string" && /^[a-zA-Z0-9._-]{1,90}$/.test(value) && ![".", ".."].includes(value);
  if (!isId(bookId) || !isId(itemId) || !Number.isInteger(index) || index < 0 || index >= 8) throw Error("Проверьте материал книги");
  const { json } = await core.dumpKeys("books", [`books/${bookId}`, `materials/${bookId}/${itemId}`]);
  const book = json[`books/${bookId}`], material = json[`materials/${bookId}/${itemId}`];
  const name = material?.files?.[index];
  if (book?.id !== bookId || material?.id !== itemId || typeof name !== "string" || !/\.(pdf|epub)$/i.test(name)) throw Error("Выберите PDF или EPUB из материалов книги");
  const id = await importId("book-reader", bookId, itemId, index);
  if (await core.get(ns, `trash/${id}`)) throw Error("Восстановите файл книги из мусора «Заметок»");
  const file = await core.get("books", `material-files/${bookId}/${itemId}/${index}`);
  if (!(file instanceof Blob) || file.size > 32 * 1024 * 1024) throw Error("Файл ожидает синхронизации или превышает 32 МиБ");
  active();
  const changed = await importNote(id, { text: `${book.title}\n\n${material.text || ""}` }, [new File([file], name, { type: file.type })], { active });
  return { id, changed };
}

export async function undoKnowledgeDelivery(delivery, restore, pending) {
  const id = await importId("inbox", delivery.id);
  const key = `notes/${id}`, marker = `trash/${id}`;
  const [{ json, basis }, attachments] = await Promise.all([
    core.dumpKeys(ns, [key, marker]), core.dump(ns, `attachments/${id}`),
  ]);
  const note = json[key];
  if (!note && !pending) return null;
  if (note && (note.revisedAt || note.updatedAt !== Date.parse(delivery.movedAt) || json[marker])) throw new Error("Заметка уже изменилась в «Заметках»");
  await restore();
  if (note) await core.remove(ns, key, basis?.[key] || {});
  const keys = [...Object.keys(attachments.blobs), ...Object.keys(attachments.json)];
  await Promise.allSettled(keys.map(attachment => core.remove(ns, attachment, attachments.basis?.[attachment] || {})));
  return [key, ...keys];
}

export async function migrateListNotes(active, notify) {
  // Only JSON and revision clocks are needed until a note actually moves.
  const { json, basis } = await core.startup(lists);
  const placements = json.organization?.placements;
  let postponed = 0;
  for (const [key, record] of Object.entries(json)) {
    if (!active()) break;
    if (typeof record?.id !== "string" || key !== `records/${record.id}` || record.purging) continue;
    const placement = placements?.[record.id];
    const current = placement && (placement.recordRevision ?? null) === (record.placementRevision ?? null) ? placement : record;
    if (current.list !== "notes") continue;
    try {
      const attachments = Array.isArray(record.attachments) ? record.attachments : [];
      const files = await Promise.all(attachments.map(async meta => {
        if (typeof meta.key !== "string" || !meta.key.startsWith(`attachments/${record.id}/`)) throw new Error("Некорректное вложение");
        const blob = await core.get(lists, meta.key);
        if (!(blob instanceof Blob) || (typeof meta.size === "number" && blob.size !== meta.size)) throw new Error("Вложение ожидает синхронизации");
        return new File([blob], meta.name || "Файл", { type: meta.type || blob.type });
      }));
      if (!active()) break;
      const id = await importId("lists", record.id, record.text, record.tags, attachments, record.trashedAt || "");
      const changed = await importNote(id, record, files, {
        createdAt: current.noteCreatedAt || record.noteCreatedAt || record.created,
        capturedAt: record.device || record.inboxDeliveryId ? record.created : undefined,
        trashedAt: record.trashedAt,
      });
      if (!active()) break;
      if (JSON.stringify(await core.get(lists, key)) !== JSON.stringify(record)) { postponed++; continue; }
      await core.remove(lists, key, basis?.[key] || {});
      notify(key, changed);
      await Promise.allSettled(attachments.map(meta => core.remove(lists, meta.key, basis?.[meta.key] || {})));
    } catch { postponed++; }
  }
  return postponed;
}
