const { hub } = window;
const root = "attachments/";
const chunkSize = 4 * 1024 * 1024;
const fileIdPattern = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const revisionPattern = new RegExp(`^${fileIdPattern}$`, "i");
const targetPattern = new RegExp(`^(attachments/[a-z0-9._-]{1,128}/${fileIdPattern})/[^/]+$`, "i");
const images = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", avif: "image/avif", bmp: "image/bmp", svg: "image/svg+xml" };
const imageExtension = new Map(Object.entries(images).reverse().map(([ext, type]) => [type, ext]));
const books = new Set(["epub", "fb2", "fbz", "mobi", "azw3"]);
const urls = new Map(), pendingUrls = new Map();
const extension = name => name.split(".").at(-1).toLowerCase();

export function isImage(file) { return Object.hasOwn(images, extension(file.name)) || imageExtension.has(file.type); }
export function isBook(file) { return books.has(extension(file.name)); }
const parts = record => {
  if (record.chunkRevision == null) return `${record.base}/chunks/`;
  if (!revisionPattern.test(record.chunkRevision)) throw Error("Недопустимая версия вложения");
  return `${record.base}/revisions/${record.chunkRevision}/`;
};
export function attachmentTarget(file) {
  let name = file.name.replace(/[\\/\[\]#|?\n\r]/g, "_");
  if (!Object.hasOwn(images, extension(name)) && imageExtension.has(file.type)) name += `.${imageExtension.get(file.type)}`;
  return `${file.base}/${name}`;
}

export async function saveAttachment(noteId, file) {
  const base = `${root}${noteId}/${crypto.randomUUID()}`;
  const count = Math.ceil(file.size / chunkSize);
  const name = (file.name || (imageExtension.has(file.type) ? `Изображение.${imageExtension.get(file.type)}` : "Файл")).slice(0, 240);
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
  const match = typeof target === "string" && targetPattern.exec(target);
  if (!match) return;
  const base = match[1];
  if (base.split("/").some(part => part === "." || part === "..")) return;
  const record = hub.data.peek(`${base}/meta`);
  return record?.base === base ? record : undefined;
}

export async function deleteAttachment(record) {
  const keys = await hub.data.keys(`${record.base}/`);
  for (const key of keys) if (key !== `${record.base}/meta`) await hub.data.remove(key);
  await hub.data.remove(`${record.base}/meta`);
  forgetAttachmentUrls(record.base);
}

export async function readAttachment(record) {
  if (!Number.isInteger(record.count) || record.count < 0 || record.count > 32 ||
    !Number.isSafeInteger(record.size) || record.size < 0 || record.count !== Math.ceil(record.size / chunkSize)) {
    throw new Error("Некорректные данные вложения");
  }
  const pieces = [];
  const directory = parts(record);
  for (let index = 0; index < record.count; index++) {
    const part = await hub.data.get(directory + index);
    if (!(part instanceof Blob)) throw new Error("Файл ожидает синхронизации");
    if (part.size !== Math.min(chunkSize, record.size - index * chunkSize)) throw new Error("Файл повреждён");
    pieces.push(part);
  }
  return new File(pieces, record.name, { type: record.type });
}

export async function replaceAttachment(record, file) {
  const key = `${record.base}/meta`;
  const old = hub.data.peek(key);
  if (!old || old.chunkRevision !== record.chunkRevision) throw Error("Вложение уже изменилось. Откройте его снова.");
  const next = { ...old, size: file.size, count: Math.ceil(file.size / chunkSize), chunkRevision: crypto.randomUUID() };
  const directory = parts(next);
  const written = [];
  let published = false;
  try {
    for (let index = 0; index < next.count; index++) {
      const path = directory + index;
      await hub.data.set(path, file.slice(index * chunkSize, (index + 1) * chunkSize));
      written.push(path);
    }
    const latest = hub.data.peek(key);
    if (!latest || latest.chunkRevision !== record.chunkRevision) throw Error("Вложение уже изменилось. Откройте его снова.");
    await hub.data.set(key, next);
    published = true;
    await Promise.allSettled((await hub.data.keys(parts(old))).map(path => hub.data.remove(path)));
    return next;
  } finally {
    if (!published) await Promise.allSettled(written.map(path => hub.data.remove(path)));
  }
}

export function cachedAttachmentUrl(_workspace, target) {
  return urls.get(target);
}

export function forgetAttachmentUrls(base) {
  const matches = target => !base || target.startsWith(`${base}/`);
  for (const [target, url] of urls) if (matches(target)) {
    URL.revokeObjectURL(url);
    urls.delete(target);
  }
  for (const target of pendingUrls.keys()) if (matches(target)) pendingUrls.delete(target);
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
  if (hub.files.saveAttachment) return hub.files.saveAttachment(record);
  const url = URL.createObjectURL(await readAttachment(record));
  const link = document.createElement("a");
  link.href = url;
  link.download = record.name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
