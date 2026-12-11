import { readAttachment } from "./attachments.js";

const panel = document.getElementById("book-reader");
const text = document.getElementById("reader-text");
const title = document.getElementById("reader-title");
const previous = document.getElementById("reader-prev");
const next = document.getElementById("reader-next");
const quote = document.getElementById("reader-quote");
const location = document.getElementById("reader-location");
const font = document.getElementById("reader-font");
const { hub } = window;
let session;

async function openFile(file) {
  const ext = file.name.split(".").at(-1).toLowerCase();
  if (ext === "fb2") return (await import("foliate-js/fb2.js")).makeFB2(file);
  if (ext === "mobi" || ext === "azw3") {
    const [{ MOBI }, { unzlibSync }] = await Promise.all([import("foliate-js/mobi.js"), import("foliate-js/vendor/fflate.js")]);
    return new MOBI({ unzlib: unzlibSync }).open(file);
  }
  const { configure, ZipReader, BlobReader, TextWriter, BlobWriter } = await import("foliate-js/vendor/zip.js");
  configure({ useWebWorkers: false });
  const reader = new ZipReader(new BlobReader(file));
  const entries = (await reader.getEntries()).filter(entry => !entry.directory);
  const byName = new Map(entries.map(entry => [entry.filename, entry]));
  const entryOf = name => {
    const entry = byName.get(name);
    if (entry?.uncompressedSize > 24 * 1024 * 1024) throw new Error("Раздел книги слишком большой");
    return entry;
  };
  let retained = false;
  try {
    if (ext === "fbz") {
      const entry = entries.find(entry => entry.filename.toLowerCase().endsWith(".fb2"));
      if (!entry) throw new Error("В архиве отсутствует книга FB2");
      const { makeFB2 } = await import("foliate-js/fb2.js");
      return await makeFB2(await entryOf(entry.filename).getData(new BlobWriter()));
    }
    const { EPUB } = await import("foliate-js/epub.js");
    const book = await new EPUB({
      loadText: name => entryOf(name)?.getData(new TextWriter()) ?? null,
      loadBlob: (name, type) => entryOf(name)?.getData(new BlobWriter(type)) ?? null,
      getSize: name => byName.get(name)?.uncompressedSize ?? 0,
    }).init();
    const destroy = book.destroy.bind(book);
    book.destroy = () => { destroy(); void reader.close(); };
    retained = true;
    return book;
  } finally {
    if (!retained) await reader.close();
  }
}

const safeTags = new Set(["article", "section", "div", "p", "h1", "h2", "h3", "h4", "h5", "h6", "br", "hr", "b", "strong", "em", "i", "sup", "sub", "span", "a", "blockquote", "pre", "code", "ul", "ol", "li", "table", "thead", "tbody", "tr", "th", "td", "figcaption"]);
const omitted = new Set(["script", "style", "link", "iframe", "object", "embed", "svg", "math", "template"]);
function appendText(parent, original) {
  if (original.nodeType === Node.TEXT_NODE) {
    parent.append(original.textContent);
    return;
  }
  const tag = original.localName?.toLowerCase();
  if (!tag || omitted.has(tag)) return;
  if (tag === "img" && original.getAttribute("alt")) parent.append(original.getAttribute("alt"));
  const allowed = safeTags.has(tag) ? document.createElement(tag === "a" ? "span" : tag) : parent;
  for (const child of original.childNodes) appendText(allowed, child);
  if (allowed !== parent) parent.append(allowed);
}

function savePosition(current) {
  if (!current.ready) return;
  clearTimeout(current.timer);
  const ratio = text.scrollTop / Math.max(1, text.scrollHeight - text.clientHeight);
  void hub.data.set(`${current.record.base}/reading`, { index: current.index, ratio }).catch(() => {});
}

async function showSection(current, index, ratio = 0) {
  const render = ++current.render;
  current.ready = false;
  previous.disabled = next.disabled = quote.disabled = true;
  text.textContent = "Загрузка раздела…";
  try {
    const section = await current.sections[index].createDocument();
    if (current !== session || render !== current.render) return;
    const content = document.createDocumentFragment();
    appendText(content, section.body || section.getElementsByTagNameNS("*", "body")[0] || section.documentElement);
    text.replaceChildren(content);
    current.index = index;
    text.scrollTop = ratio * Math.max(0, text.scrollHeight - text.clientHeight);
    location.textContent = `${index + 1} / ${current.sections.length}`;
    previous.disabled = index === 0;
    next.disabled = index === current.sections.length - 1;
    quote.disabled = false;
    current.ready = true;
    savePosition(current);
  } catch (error) {
    if (current === session && render === current.render) text.textContent = error.message || "Раздел книги не открылся";
  }
}

export async function openReader(record, onQuote, read = readAttachment) {
  if (panel.open) return;
  const current = { record, onQuote, render: 0, index: 0, ready: false };
  session = current;
  title.textContent = record.name;
  location.textContent = "";
  text.textContent = "Открывается книга…";
  previous.disabled = next.disabled = quote.disabled = true;
  panel.showModal();
  try {
    current.book = await openFile(await read(record));
    if (session !== current) { current.book.destroy?.(); return; }
    const bookTitle = current.book.metadata?.title;
    if (typeof bookTitle === "string" && bookTitle.trim()) title.textContent = bookTitle;
    current.sections = current.book.sections.filter(section => section.linear !== "no" && section.createDocument);
    if (!current.sections.length) throw new Error("В книге отсутствуют текстовые разделы");
    const saved = await hub.data.get(`${record.base}/reading`);
    if (session !== current) return;
    const index = Number.isInteger(saved?.index) ? Math.min(current.sections.length - 1, Math.max(0, saved.index)) : 0;
    await showSection(current, index, Math.min(1, Math.max(0, Number(saved?.ratio) || 0)));
  } catch (error) {
    if (session === current) text.textContent = error.message || "Книга не открылась";
  }
}

export function closeReader() { if (panel.open) panel.close(); }

document.getElementById("reader-close").onclick = closeReader;
previous.onclick = () => void showSection(session, session.index - 1);
next.onclick = () => void showSection(session, session.index + 1);
font.oninput = () => text.style.fontSize = `${font.value}px`;
text.addEventListener("scroll", () => {
  if (!session?.ready) return;
  const current = session;
  clearTimeout(current.timer);
  current.timer = setTimeout(() => { if (session === current) savePosition(current); }, 400);
}, { passive: true });
quote.addEventListener("pointerdown", event => event.preventDefault());
quote.onclick = () => {
  const selection = document.getSelection();
  const passage = selection?.toString().trim();
  if (!passage || !text.contains(selection.anchorNode) || !text.contains(selection.focusNode)) {
    location.textContent = "Выдели текст для цитаты";
    return;
  }
  session.onQuote(passage);
  selection.removeAllRanges();
  location.textContent = "Цитата добавлена";
};
panel.addEventListener("close", () => {
  if (!session) return;
  savePosition(session);
  clearTimeout(session.timer);
  session.book?.destroy?.();
  session = null;
  text.replaceChildren();
});
