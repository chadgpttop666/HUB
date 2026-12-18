"use strict";

const $ = id => document.getElementById(id);
const H = window.HubUI;
const esc = value => String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
const uid = () => crypto.randomUUID();
const rows = new Map(), covers = new Map();
const read = (prefix, id) => hub.data.peek(`${prefix}/${id}`);
const formDialog = $("book-dialog");
let active = "", tab = "evaluation", writing = false, importPending = [];

const button = (label, action, attrs = "") => `<button class="hub-btn hub-btn--sm" type="button" data-book-action="${action}" ${attrs}>${esc(label)}</button>`;
const statusOptions = value => Object.entries(bookStatuses).map(([id, name]) => `<option value="${id}"${id === value ? " selected" : ""}>${name}</option>`).join("");
const field = (name, label, value, type = "text", attrs = "") => `<label class="hub-field"><span class="hub-label">${label}</span>
  <input class="hub-input" name="${name}" type="${type}" value="${esc(value)}" aria-label="${label}" ${attrs}></label>`;
const area = (name, label, value, limit, rows = 4) => `<label class="hub-field"><span class="hub-label">${label}</span>
  <textarea class="hub-textarea" name="${name}" rows="${rows}" maxlength="${limit}">${esc(value)}</textarea></label>`;
const message = (text, error = false) => { $("books-status").textContent = text; $("books-status").classList.toggle("hub-hint--error", error); };
const coversTypes = new Set(["image/png", "image/jpeg", "image/webp"]);
const format = value => value == null ? "Нет данных" : new Intl.NumberFormat("ru").format(value);
let selection = 0;
async function openBook(id, section = "evaluation") {
  const request = ++selection;
  if (id) {
    const keys = [`reviews/${id}`, `review-drafts/${id}`, ...await hub.data.keys(`reading/${id}/`), ...await hub.data.keys(`materials/${id}/`)];
    for (let i = 0; i < keys.length; i += 16) {
      if (request !== selection) return;
      await Promise.all(keys.slice(i, i + 16).map(key => hub.data.get(key)));
    }
    if (request !== selection) return;
    for (const key of keys) updateKey(key, hub.data.peek(key));
  }
  active = rows.has(id) ? id : "";
  tab = section;
  render();
}
const rowsPrefix = prefix => hub.data.keys(prefix).then(keys => keys.map(key => [key, hub.data.peek(key)]));
const dateNow = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const readings = new Map(), materials = new Map();
const tabs = { evaluation: "Оценивание", review: "Рецензия", quotes: "Файлы и цитаты", info: "Информация" };

function updateKey(key, value) {
  const id = key.slice(key.indexOf("/") + 1);
  if (key.startsWith("books/")) {
    if (value) { try { rows.set(id, normalizeBook(value)); } catch { rows.delete(id); } }
    else rows.delete(id);
  } else if (key.startsWith("reading/")) {
    if (value?.v === 1) readings.set(id, value); else readings.delete(id);
  } else if (key.startsWith("materials/")) {
    if (value?.v === 1) materials.set(id, value); else materials.delete(id);
  }
}
function coverHtml(book) {
  return book.cover ? `<img class="book-cover" data-book-cover="${book.id}" alt="" hidden><span class="book-cover" aria-hidden="true" data-book-fallback="${book.id}">◇</span>`
    : '<span class="book-cover" aria-hidden="true">◇</span>';
}
async function coverUrl(id) {
  if (covers.has(id)) return covers.get(id);
  const file = await hub.data.get("covers/" + id);
  if (!(file instanceof Blob) || !coversTypes.has(file.type) || file.size > 4 * 1024 * 1024) return "";
  if (!covers.has(id)) covers.set(id, URL.createObjectURL(file));
  return covers.get(id);
}
// Для большого каталога загружаем только обложки вблизи экрана.
// URL может одновременно использоваться в списке и в открытой книге.
const visible = new Set();
function releaseUnused() {
  const used = new Set(Array.from(visible, img => img.dataset.bookCover));
  for (const [id, url] of covers) if (!used.has(id)) {
    URL.revokeObjectURL(url);
    covers.delete(id);
  }
}
function hideCover(img) {
  visible.delete(img);
  img.onload = img.onerror = null;
  img.hidden = true;
  img.removeAttribute("src");
  if (img.nextElementSibling) img.nextElementSibling.hidden = false;
}
const coverObserver = new IntersectionObserver(entries => {
  for (const entry of entries) {
    const img = entry.target.querySelector("img[data-book-cover]");
    if (!img || !img.isConnected) continue;
    if (!entry.isIntersecting) { hideCover(img); continue; }
    visible.add(img);
    void coverUrl(img.dataset.bookCover).then(url => {
      if (!url || !visible.has(img) || !img.isConnected) { releaseUnused(); return; }
      img.onload = () => {
        if (!img.isConnected) return;
        img.hidden = false;
        img.nextElementSibling.hidden = true;
      };
      img.onerror = () => { hideCover(img); releaseUnused(); };
      img.src = url;
    }).catch(() => {});
  }
  releaseUnused();
}, {rootMargin: "400px"});
function refreshCovers() {
  coverObserver.disconnect();
  for (const img of visible) if (!img.isConnected) hideCover(img);
  releaseUnused();
  for (const img of document.querySelectorAll("img[data-book-cover]")) coverObserver.observe(img.parentElement);
}
window.addEventListener("pagehide", () => {
  coverObserver.disconnect();
  for (const img of visible) hideCover(img);
  releaseUnused();
});
window.addEventListener("pageshow", e => { if (e.persisted) refreshCovers(); });
function library() {
  const filter = $("book-filter").value, query = $("book-search").value.trim().toLocaleLowerCase("ru"), sort = $("book-sort").value;
  const list = [...rows.values()].filter(book => (!filter || book.status === filter)
    && [book.title, book.author, ...book.genres, ...book.tags].join(" ").toLocaleLowerCase("ru").includes(query));
  list.sort((a, b) => sort === "finished" ? b.finished.localeCompare(a.finished) || a.title.localeCompare(b.title, "ru")
    : String(a[sort]).localeCompare(String(b[sort]), "ru") || a.title.localeCompare(b.title, "ru"));
  $("book-list").innerHTML = list.length ? list.map(book => `<button type="button" class="book-tile" data-book-id="${book.id}">
    <span>${coverHtml(book)}</span><span><strong>${esc(book.title)}</strong><span class="book-meta">${esc(book.author)}</span>
    <span class="book-meta">${bookStatuses[book.status]}${book.progress ? ` · ${book.progress} стр.` : ""}</span></span></button>`).join("")
    : '<p class="hub-muted">Книги не найдены.</p>';
}
function evaluation(book) {
  const values = normalizeEvaluation(read("evaluation", book.id));
  const indices = booksScore(values, book.pages, book.wordsPerPage);
  return `<form class="book-pane" data-book-section="evaluation">
    ${field("overallScore", "Общая оценка от 1 до 10", values.overallScore, "number", 'min="1" max="10"')}
    <div class="book-fields">${bookFactors.map(([key, title, hint]) => `<div>${field(key, title, values[key], "number", 'min="1" max="5"')}
      <p class="hub-hint" style="margin-block-start:4px">${hint}</p></div>`).join("")}</div>
    <p class="hub-muted">Сложность · ${format(indices.difficulty?.base)} базовая, ${format(indices.difficulty?.index)} с объёмом, ${format(indices.difficulty?.normalized)} / 10<br>
    Ценность · ${format(indices.value?.base)} базовая, ${format(indices.value?.index)} с объёмом, ${format(indices.value?.normalized)} / 10</p>
    <div><button type="submit" class="hub-btn hub-btn--primary">Сохранить оценки</button></div></form>`;
}
// Keep each book's unfinished review separate from the published review.
// A slow write never acknowledges a more recent edit.
const pendingReviews = new Map(), reviewWrites = new Map();
function reviewStatus(id, text) {
  const hint = document.querySelector("[data-review-state]");
  if (hint && active===id) hint.textContent = text;
}
async function flushReview(id) {
  const change = pendingReviews.get(id);
  if (!change) return;
  clearTimeout(change.timer);
  if (change.write) return change.write;
  const previous = reviewWrites.get(id);
  const write = (async()=>{
    if (previous) await previous.catch(()=>{});
    await hub.data.set("review-drafts/"+id,change.text);
    if (pendingReviews.get(id) === change) {
      pendingReviews.delete(id);
      reviewStatus(id,"Черновик сохранён");
    }
  })();
  change.write=write;
  reviewWrites.set(id,write);
  try { await write; }
  catch (error) {
    change.write=null;
    if (change===pendingReviews.get(id)) reviewStatus(id,"Не удалось записать черновик. Сохраните рецензию.");
    throw error;
  } finally { if (reviewWrites.get(id)===write) reviewWrites.delete(id); }
}
document.addEventListener("input",event=>{
  const form=event.target.closest('[data-book-section="review"]');
  if (!form) return;
  const id=form.dataset.book;
  clearTimeout(pendingReviews.get(id)?.timer);
  pendingReviews.set(id, { text:Object.fromEntries(new FormData(form)),
    timer:setTimeout(()=>void flushReview(id).catch(()=>{}),350) });
  reviewStatus(id,"Сохранение черновика…");
});
hub.on("app.beforeLock",()=>Promise.all([...pendingReviews.keys()].map(flushReview)));
function reviewPane(book) {
  const saved = read("review-drafts",book.id);
  const pending = pendingReviews.get(book.id);
  const review = pending?.text ?? normalizeReview(saved ?? read("reviews", book.id));
  return `<form class="book-pane" data-book-section="review" data-book="${esc(book.id)}">
    <small class="hub-muted" role="status" data-review-state>${pending?"Изменения в черновике":saved?"Черновик сохранён":""}</small>
    ${field("title", "Заголовок рецензии", review.title, "text", 'maxlength="140"')}
    ${area("intro", "Короткий тезис", review.intro, 600, 2)}
    ${area("body", "Текст рецензии", review.body, 15000, 8)}
    <div class="hub-btn-row"><button type="submit" class="hub-btn hub-btn--primary">Сохранить рецензию</button>
    ${button("Заметка в Базе знаний", "knowledge")}</div></form>`;
}
const bookFormats = /\.(pdf|epub|fb2|fbz|mobi|azw3)$/i;

function materialPane(book) {
  const list = [...materials.entries()].filter(([id]) => id.startsWith(book.id + "/")).map(([, item]) => item);
  return `<div class="book-pane"><div class="hub-btn-row">${button("Добавить файл книги", "add-book-file")}</div>${list.map(item => `<article class="hub-glass" style="padding:var(--space-3)">
    ${item.text ? `<blockquote>${esc(item.text)}</blockquote>` : ""}<p class="book-meta">${esc([item.page ? "Стр. " + item.page : "", item.source, item.comment].filter(Boolean).join(" · "))}</p>
    <div class="hub-btn-row">${(item.files || []).map((name, i) => {
      const attrs = `data-item="${esc(item.id)}" data-file="${i}"`;
      return bookFormats.test(name) ? button(`Читать · ${name}`, "read-material", attrs) : button(name, "download-material", attrs);
    }).join("")}
    ${item.text ? button("В Корзину для Повторения", "question", `data-item="${esc(item.id)}"`) : ""}${button("Удалить", "remove-material", `data-item="${esc(item.id)}"`)}</div></article>`).join("")}
    ${list.length ? "" : '<p class="hub-muted">Цитат и материалов пока нет.</p>'}
    <form class="book-pane" data-book-section="quote">${area("text", "Цитата или тезис", "", 4000, 3)}
    <div class="book-fields">${field("page", "Страница", "", "number", 'min="1" max="50000"')}${field("source", "Источник", "", "text", 'maxlength="180"')}</div>
    ${area("comment", "Комментарий", "", 1500, 2)}<div><button class="hub-btn hub-btn--primary">Добавить цитату</button></div></form></div>`;
}
function info(book) {
  const saved = [...readings.entries()].filter(([id]) => id.startsWith(book.id + "/")).map(([, item]) => item).sort((a,b) => b.finished.localeCompare(a.finished));
  const minutes = saved.reduce((total,row) => total + (row.minutes || 0), 0);
  return `<div class="book-pane">
    <p>${esc([book.edition, book.pages ? book.pages + " стр." : "", book.wordsPerPage ? book.wordsPerPage + " слов на страницу" : ""].filter(Boolean).join(" · "))}</p>
    <p class="hub-muted">${esc([...book.genres, ...book.tags.map(tag => "#" + tag)].join(" · "))}</p>
    <h3 class="hub-section-title">История чтения</h3>
    <p class="hub-muted">Время по сохранённым чтениям · ${minutes ? minutes + " мин" : "Нет данных"}</p>
    <ul class="hub-list">${saved.map(item => `<li>${esc([item.started, item.finished, item.minutes ? item.minutes + " мин" : "", item.note].filter(Boolean).join(" · "))}</li>`).join("")}</ul>
    <div class="hub-btn-row">${button("Записать чтение", "reading")}${button("Открыть в Хроносе", "chronos")}</div></div>`;
}
function detail() {
  const book = rows.get(active);
  $("book-library").hidden = !!book;
  $("book-header-actions").hidden = !!book;
  $("book-detail").hidden = !book;
  if (!book) return;
  const overall = normalizeEvaluation(read("evaluation", book.id)).overallScore;
  $("book-detail").innerHTML = `<div class="book-title">${button("← Библиотека", "back")}<div class="hub-btn-row">
    ${button("Изменить книгу", "edit")}${button("Поделиться", "share")}</div></div>
    <div class="book-detail-top">${coverHtml(book)}<div class="book-detail-copy"><h2 class="hub-section-title">${esc(book.title)}</h2>
    <p class="book-meta">${esc([book.author, book.year, bookStatuses[book.status], overall == null ? "" : overall + " / 10"].filter(Boolean).join(" · "))}</p></div></div>
    <nav class="hub-segmented book-tabs" aria-label="Раздел книги">${Object.entries(tabs).map(([id,name]) =>
      `<button type="button" data-book-tab="${id}" aria-pressed="${tab === id}">${name}</button>`).join("")}</nav>
    ${({ evaluation, review: reviewPane, quotes: materialPane, info })[tab](book)}`;
}
function render() {
  library(); detail(); refreshCovers();
  const complete = [...rows.values()].filter(book => book.status === "read").length;
  void hub.today.set({ main: H.plural(rows.size, ["книга", "книги", "книг"]), note: complete ? `прочитано: ${complete}` : "",
    action: { label: "Библиотека", open: "book" } }).catch(() => {});
}

function bookForm(book) {
  const stock = book || { status: "planned", genres: [], tags: [] };
  formDialog.innerHTML = `<form data-edit-book><h2 class="hub-dialog__title">${book ? "Изменить книгу" : "Новая книга"}</h2>
    ${field("title", "Название", stock.title, "text", 'maxlength="180" required')}
    <div class="book-fields">${field("author", "Автор", stock.author, "text", 'maxlength="150"')}${field("edition", "Издание", stock.edition, "text", 'maxlength="150"')}
    ${field("year", "Год", stock.year, "number", 'min="1" max="9999"')}
    <label class="hub-field"><span class="hub-label">Статус</span><select name="status" class="hub-input" aria-label="Статус">${statusOptions(stock.status)}</select></label>
    ${field("pages", "Страниц", stock.pages, "number", 'min="1" max="50000"')}${field("wordsPerPage", "Слов на страницу", stock.wordsPerPage, "number", 'min="1" max="100000"')}
    ${field("progress", "На какой странице", stock.progress, "number", 'min="0" max="50000"')}
    ${field("started", "Начал читать", stock.started, "date")}${field("finished", "Закончил читать", stock.finished, "date")}</div>
    ${field("genres", "Жанры через запятую", stock.genres.join(", "), "text", 'maxlength="800"')}
    ${field("tags", "Теги через запятую", stock.tags.join(", "), "text", 'maxlength="800"')}
    <label class="hub-field"><span class="hub-label">Обложка</span><input name="cover" class="hub-input" type="file" accept="image/png,image/jpeg,image/webp"></label>
    <p class="hub-hint" role="status" data-book-error></p>
    <div class="hub-dialog__actions">${book ? button("Удалить", "remove-book") : ""}${button("Отмена", "close")}
    <button class="hub-btn hub-btn--primary">Сохранить книгу</button></div></form>`;
  formDialog.dataset.id = book?.id || "";
  formDialog.showModal();
}
function readingForm() {
  formDialog.innerHTML = `<form data-reading><h2 class="hub-dialog__title">Запись о чтении</h2>
    <div class="book-fields">${field("started", "Начало чтения", dateNow(), "date", "required")}
    ${field("finished", "Конец чтения", dateNow(), "date", "required")}
    ${field("minutes", "Минут чтения", "", "number", 'min="0" max="5000000"')}</div>
    ${area("note", "Заметка", "", 1500, 2)}<p data-book-error class="hub-hint" role="status"></p>
    <div class="hub-dialog__actions">${button("Отмена", "close")}<button class="hub-btn hub-btn--primary">Сохранить чтение</button></div></form>`;
  formDialog.showModal();
}

async function submit(event) {
  const form = event.target;
  const section = form.dataset.bookSection;
  if (!section && !("editBook" in form.dataset) && !("reading" in form.dataset)) return;
  event.preventDefault();
  if (writing) return;
  writing = true;
  const button = form.querySelector('button:not([type]),button[type="submit"]');
  if (button) button.disabled = true;
  try {
    const data = Object.fromEntries(new FormData(form));
    if ("editBook" in form.dataset) {
      const current = rows.get(formDialog.dataset.id);
      if (formDialog.dataset.id && !current) throw Error("Книга была удалена");
      const file = data.cover;
      const hasCover = file instanceof File && file.size > 0;
      const book = normalizeBook({ ...data, id: current?.id ?? uid(), cover: hasCover || current?.cover });
      if (book.started && book.finished && book.finished < book.started) throw Error("Дата окончания должна быть позже начала");
      if (hasCover) {
        if (!coversTypes.has(file.type) || file.size > 4 * 1024 * 1024) throw Error("Выберите PNG, JPEG или WebP до 4 МБ");
        await hub.data.set("covers/" + book.id, file);
        if (covers.has(book.id)) { URL.revokeObjectURL(covers.get(book.id)); covers.delete(book.id); }
      }
      await hub.data.set("books/" + book.id, book);
      rows.set(book.id, book); active = book.id; formDialog.close();
    } else if ("reading" in form.dataset) {
      const started = bookDate(data.started), finished = bookDate(data.finished), id = uid();
      if (!started || !finished || finished < started) throw Error("Проверьте даты чтения");
      const record = { v: 1, id, started, finished, minutes: bookNumber(data.minutes, 5000000), note: bookText(data.note, 1500) };
      await hub.data.set(`reading/${active}/${id}`, record);
      readings.set(active + "/" + id, record);
      formDialog.close();
    } else if (section === "evaluation") {
      await hub.data.set("evaluation/" + active, normalizeEvaluation(data));
    } else if (section === "review") {
      const id=form.dataset.book;
      await flushReview(id);
      await hub.data.set("reviews/" + id, normalizeReview(data));
      if (!pendingReviews.has(id) && !reviewWrites.has(id)) await hub.data.remove("review-drafts/" + id);
    } else if (section === "quote") {
      const text = bookText(data.text, 4000), id = uid();
      if (!text) throw Error("Введите цитату или тезис");
      const row = { v: 1, id, text, page: bookNumber(data.page, 50000, 1), source: bookText(data.source, 180), comment: bookText(data.comment, 1500) };
      await hub.data.set(`materials/${active}/${id}`, row); materials.set(active + "/" + id, row);
    }
    message("Сохранено"); render();
  } catch (error) {
    const status = form.querySelector("[data-book-error]");
    if (status) { status.classList.add("hub-hint--error"); status.textContent = error.message; }
    else message(error.message, true);
  } finally { writing = false; if (button) button.disabled = false; }
}

async function importBooks() {
  const [file] = await hub.files.pick({ accept: ".json,application/json" });
  if (!file) return;
  if (file.size > 8 * 1024 * 1024) throw Error("Файл импорта должен быть до 8 МБ");
  const source = JSON.parse(await file.text());
  if (source.format !== "bookmeter-personal" || source.version !== 1 || !Array.isArray(source.books) || source.books.length > 2000) throw Error("Выберите личный экспорт Bookmeter версии 1");
  const identity = book => `${book.title.toLocaleLowerCase("ru")}\u0000${book.author.toLocaleLowerCase("ru")}`;
  const known = new Set([...rows.values()].map(identity)), ids = new Set(rows.keys());
  let duplicate = 0, invalid = 0;
  importPending = [];
  for (const row of source.books) {
    try {
      const legacyStatus = { planned: "planned", reading: "reading", read: "read", finished: "read", dropped: "dropped", abandoned: "dropped" }[row.status];
      const book = normalizeBook({ ...row, status: legacyStatus, edition: row.edition || row.publisher,
        started: typeof row.startedAt === "string" ? row.startedAt.slice(0, 10) : row.started,
        finished: typeof row.finishedAt === "string" ? row.finishedAt.slice(0, 10) : row.finished, cover: false });
      if (known.has(identity(book)) || ids.has(book.id)) { duplicate++; continue; }
      known.add(identity(book)); ids.add(book.id);
      importPending.push({ book, evaluation: normalizeEvaluation(row.evaluation), review: normalizeReview(row.review),
        minutes: bookNumber(row.readingMinutes, 5000000) });
    } catch { invalid++; }
  }
  formDialog.innerHTML = `<h2 class="hub-dialog__title">Предпросмотр импорта</h2><p>Будет добавлено ${importPending.length}. Дубли ${duplicate}. Ошибки ${invalid}.</p>
    <ul class="hub-list">${importPending.slice(0, 12).map(({book}) => `<li>${esc(book.title)}</li>`).join("")}</ul>
    <div class="hub-btn-row">${button("Отмена", "close")}${importPending.length ? button("Импортировать книги", "apply-import") : ""}</div>`;
  formDialog.showModal();
}

async function storeMaterial(item) {
  await ready;
  if (!rows.size) throw Error("Сначала добавьте книгу");
  const id = item.id;
  if (!bookId(id)) throw Error("Недопустимый идентификатор записи");
  if ((await hub.data.keys("materials/")).some(key => key.endsWith("/" + id))) return;
  const book = await new Promise((resolve, reject) => {
    const dialog = document.createElement("dialog"); dialog.className = "hub-dialog";
    dialog.innerHTML = `<form><h2 class="hub-dialog__title">К какой книге добавить материал?</h2>
      <label class="hub-field"><span class="hub-label">Книга</span><select name="book" class="hub-input">${[...rows.values()].map(book =>
      `<option value="${book.id}"${book.id === active ? " selected" : ""}>${esc(book.title)}</option>`).join("")}</select></label>
      <div class="hub-btn-row"><button class="hub-btn hub-btn--primary">Добавить</button><button type="button" class="hub-btn" data-cancel>Отмена</button></div></form>`;
    dialog.querySelector("form").onsubmit = event => { event.preventDefault(); resolve(event.target.elements.book.value); dialog.close(); };
    dialog.querySelector("[data-cancel]").onclick = () => dialog.close();
    dialog.onclose = () => { dialog.remove(); reject(Error("Перенос отменён")); };
    document.body.append(dialog); dialog.showModal();
  });
  const base = `materials/${book}/${id}`, files = item.files || [];
  const record = { v: 1, id, text: bookText(item.text, 4000), files: files.map(file => file.name) };
  await hub.data.batch([...files.map((value, index) => ({key:`material-files/${book}/${id}/${index}`, value})), {key:base, value:record}]);
  await openBook(book, "quotes");
}

async function action(element) {
  const { bookAction: action, item, file } = element.dataset;
  const book = rows.get(active);
  if (action === "close") { if (!writing) formDialog.close(); return; }
  if (action === "back") { active = ""; render(); return; }
  if (action === "edit" && book) { bookForm(book); return; }
  if (action === "reading" && book) { readingForm(); return; }
  if (action === "share" && book) {
    const args = { book, evaluation: normalizeEvaluation(read("evaluation", active)), review: normalizeReview(read("reviews", active)),
      coverUrl: book.cover ? await coverUrl(active).catch(() => "") : "" };
    openBookPublication(args); return;
  }
  if (action === "chronos" && book) { await hub.apps.open("chronos", { open: "book-reading", id: book.id }); return; }
  if (action === "knowledge" && book) {
    const result = await hub.books.knowledge(book.id);
    await hub.apps.open("knowledge", { open: "note", id: result.id });
    return;
  }
  if (action === "question" && book && bookId(item)) {
    const quote = materials.get(active + "/" + item);
    if (quote?.text) { await hub.inbox.add(`Вопрос по книге «${book.title}»\n${quote.text}`, { tags: ["книги"] }); message("Материал в Корзине"); }
    return;
  }
  if (action === "download-material" && book && bookId(item)) {
    const name = materials.get(active + "/" + item)?.files?.[Number(file)];
    const blob = name && await hub.data.get(`material-files/${active}/${item}/${Number(file)}`);
    if (!(blob instanceof Blob)) throw Error("Файл ожидает синхронизации");
    await hub.files.save(name, blob); return;
  }
  if (action === "read-material" && book && bookId(item)) {
    const name = materials.get(book.id + "/" + item)?.files?.[Number(file)];
    if (!name || !bookFormats.test(name)) return;
    const key = `material-files/${book.id}/${item}/${Number(file)}`;
    const record = { base: key, name, positionKey: `${key}/reading` };
    const { readBook } = await import(new URL("./reader/reader.js", document.baseURI).href);
    await readBook(record, async () => {
      const blob = await hub.data.get(key);
      if (!(blob instanceof Blob)) throw Error("Файл ожидает синхронизации");
      return new File([blob], name, { type: blob.type });
    }, text => {
      const id = uid(), quote = { v: 1, id, text: bookText(text, 4000), source: name };
      void hub.data.set(`materials/${book.id}/${id}`, quote).then(() => {
        materials.set(book.id + "/" + id, quote);
        render();
      }).catch(error => message(error.message, true));
    });
    return;
  }
  if (action === "add-book-file" && book) {
    const [chosen] = await hub.files.pick({ accept: ".pdf,.epub,.fb2,.fbz,.mobi,.azw3" });
    if (!chosen) return;
    if (!bookFormats.test(chosen.name) || chosen.size > 32 * 1024 * 1024) throw Error("Выберите файл книги до 32 МБ");
    const id = uid(), key = `material-files/${book.id}/${id}/0`;
    const name = chosen.name.replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, "-");
    const record = { v: 1, id, files: [name] };
    try {
      await hub.data.set(key, chosen);
      await hub.data.set(`materials/${book.id}/${id}`, record);
    } catch (error) {
      await hub.data.remove(key).catch(() => {});
      throw error;
    }
    materials.set(book.id + "/" + id, record);
    render();
    return;
  }
  if (action === "remove-material" && bookId(item) && confirm("Удалить материал?")) {
    const key = active + "/" + item;
    await hub.data.remove("materials/" + key);
    materials.delete(key);
    for (const path of await hub.data.keys("material-files/" + key + "/")) await hub.data.remove(path);
    render(); return;
  }
  if (action === "remove-book" && book && !writing && confirm("Удалить книгу и связанные оценки, цитаты и историю?")) {
    await hub.data.remove("books/" + active);
    rows.delete(active);
    for (const prefix of ["reading","materials","material-files"]) {
      for (const key of await hub.data.keys(prefix + "/" + active + "/")) await hub.data.remove(key);
    }
    clearTimeout(pendingReviews.get(active)?.timer);
    pendingReviews.delete(active);
    await reviewWrites.get(active)?.catch(()=>{});
    for (const prefix of ["evaluation","reviews","review-drafts","covers"]) await hub.data.remove(prefix + "/" + active);
    for (const values of [readings, materials]) for (const full of values.keys()) if (full.startsWith(active + "/")) values.delete(full);
    if (covers.has(active)) { URL.revokeObjectURL(covers.get(active)); covers.delete(active); }
    active = ""; formDialog.close(); render(); return;
  }
  if (action === "apply-import" && !writing) {
    writing = element.disabled = true;
    try {
      for (const row of importPending) {
        const { book, review, evaluation, minutes } = row;
        if (rows.has(book.id)) continue;
        await hub.data.set("evaluation/" + book.id, evaluation);
        await hub.data.set("reviews/" + book.id, review);
        if (book.finished && book.started) {
          const value = { v: 1, id: "import", started: book.started, finished: book.finished, minutes, note: "" };
          await hub.data.set(`reading/${book.id}/import`, value); readings.set(book.id + "/import", value);
        }
        await hub.data.set("books/" + book.id, book); rows.set(book.id, book);
      }
      formDialog.close(); render();
    } finally { writing = element.disabled = false; }
  }
}
$("book-filter").innerHTML = '<option value="">Все книги</option>' + statusOptions("");
$("book-search").oninput = $("book-filter").onchange = $("book-sort").onchange = () => { library(); refreshCovers(); };
$("book-add").onclick = () => bookForm();
$("book-import").onclick = () => void importBooks().catch(error => message(error.message, true));
document.addEventListener("submit", event => void submit(event));
document.addEventListener("click", event => {
  const open = event.target.closest("[data-book-id]"), stage = event.target.closest("[data-book-tab]");
  const control = event.target.closest("[data-book-action]");
  if (open) void openBook(open.dataset.bookId).catch(error => message(error.message, true));
  else if (stage) { tab = stage.dataset.bookTab; render(); }
  else if (control) void action(control).catch(error => message(error.message, true));
});
formDialog.addEventListener("cancel", event => { if (writing) event.preventDefault(); });
const ready = rowsPrefix("books/").then(parts => {
  for (const [key, value] of parts) updateKey(key, value);
  render();
});
hub.apps.onOpen(async action => {
  await ready;
  if (action.open !== "book") return;
  await openBook(action.id);
});
hub.inbox.onItem(storeMaterial);
hub.data.watch("", async (changes, { source }) => {
  if (source !== "external") return;
  await ready;
  let changed = false;
  for (const entry of changes) {
    if (!/^(books|reading|materials|evaluation|reviews|covers)\//.test(entry.key)) continue;
    if (entry.key.startsWith("covers/")) {
      const id = entry.key.slice(7);
      if (covers.has(id)) { URL.revokeObjectURL(covers.get(id)); covers.delete(id); }
    }
    updateKey(entry.key, entry.deleted ? null : entry.value);
    changed = true;
  }
  // Открытая форма сохраняет ввод до явного сохранения.
  if (changed && !$("book-detail").contains(document.activeElement)) render();
});
