const { hub } = window;
const root = "attachments/";
const chunkSize = 4 * 1024 * 1024;
const fileIdPattern = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const targetPattern = new RegExp(`^attachments/(${fileIdPattern})/(${fileIdPattern})/[^/]+$`);
const images = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", avif: "image/avif", bmp: "image/bmp" };
const books = new Set(["epub", "fb2", "fbz", "mobi", "azw3"]);
const urls = new Map(), pendingUrls = new Map();
const extension = name => name.split(".").at(-1).toLowerCase();

export function isImage(file) { return Object.hasOwn(images, extension(file.name)); }
export function isBook(file) { return books.has(extension(file.name)); }
export function attachmentTarget(file) {
  const name = file.name.replace(/[\\/\[\]#|\n\r]/g, "_");
  return `${file.base}/${name}`;
}

export async function saveAttachment(noteId, file) {
  const base = `${root}${noteId}/${crypto.randomUUID()}`;
  const count = Math.ceil(file.size / chunkSize);
  const name = (file.name || "Файл").slice(0, 240);
  const type = images[extension(name)] || file.type || "application/octet-stream";
  const record = { base, noteId, name, type, size: file.size, count };
  const attempted = [];
  try {
    for (let index = 0; index < count; index++) {
      const key = `${base}/chunks/${index}`;
      attempted.push(key);
      await hub.data.set(key, file.slice(index * chunkSize, (index + 1) * chunkSize));
    }
    await hub.data.set(`${base}/meta`, record);
  } catch (error) {
    await hub.data.remove(`${base}/meta`).catch(() => {});
    for (const key of attempted) await hub.data.remove(key).catch(() => {});
    throw error;
  }
  return record;
}

export async function listAttachments(noteId) {
  const keys = await hub.data.keys(noteId ? `${root}${noteId}/` : root);
  return keys.filter(key => key.endsWith("/meta")).map(key => hub.data.peek(key)).filter(Boolean);
}

export function attachmentByTarget(target) {
  const match = targetPattern.exec(target);
  return match && hub.data.peek(`${root}${match[1]}/${match[2]}/meta`);
}

export async function readAttachment(record) {
  if (!Number.isInteger(record.count) || record.count < 0 || record.count > 32 ||
    !Number.isSafeInteger(record.size) || record.size < 0 || record.count !== Math.ceil(record.size / chunkSize)) {
    throw new Error("Некорректные данные вложения");
  }
  const pieces = [];
  for (let index = 0; index < record.count; index++) {
    const part = await hub.data.get(`${record.base}/chunks/${index}`);
    if (!(part instanceof Blob)) throw new Error("Файл ожидает синхронизации");
    if (part.size !== Math.min(chunkSize, record.size - index * chunkSize)) throw new Error("Файл повреждён");
    pieces.push(part);
  }
  return new File(pieces, record.name, { type: record.type });
}

export function cachedAttachmentUrl(_workspace, target) {
  return urls.get(target);
}

export function forgetAttachmentUrls() {
  for (const url of urls.values()) URL.revokeObjectURL(url);
  urls.clear();
  pendingUrls.clear();
}

export function attachmentUrl(workspace, target) {
  const cached = cachedAttachmentUrl(workspace, target);
  if (cached) return Promise.resolve(cached);
  const record = attachmentByTarget(target);
  if (!record || !isImage(record)) return Promise.resolve("");
  if (!pendingUrls.has(target)) {
    const pending = readAttachment(record).then(file => {
      if (pendingUrls.get(target) !== pending) return "";
      const url = URL.createObjectURL(file);
      urls.set(target, url);
      return url;
    }, () => "").finally(() => {
      if (pendingUrls.get(target) === pending) pendingUrls.delete(target);
    });
    pendingUrls.set(target, pending);
  }
  return pendingUrls.get(target);
}

export async function downloadAttachment(record) {
  const url = URL.createObjectURL(await readAttachment(record));
  const link = document.createElement("a");
  link.href = url;
  link.download = record.name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
