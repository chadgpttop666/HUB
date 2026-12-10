"use strict";

const cardTemplates = {
  editorial: { name: "Редакционный", paper: "#f6efe0", ink: "#32241d", detail: "#664a3c", mark: "#9b4e36", panel: "#e7d8c3", heading: "Georgia, serif" },
  dark: { name: "Тёмный", paper: "#201d24", ink: "#fff3e3", detail: "#d8c8d8", mark: "#edb58c", panel: "#322a36", heading: "Georgia, serif" },
  modern: { name: "Современный", paper: "#edf5f2", ink: "#142e32", detail: "#3d6261", mark: "#186a61", panel: "#d2e8de", heading: "system-ui, sans-serif" },
};

function wrapCardText(ctx, text, width) {
  return String(text || "").split(/\r?\n/).flatMap(paragraph => {
    if (!paragraph) return [""];
    const lines = [];
    let line = "";
    for (const word of paragraph.split(/\s+/)) {
      if (ctx.measureText(line ? line + " " + word : word).width <= width) {
        line = line ? line + " " + word : word;
        continue;
      }
      if (line) lines.push(line);
      line = "";
      for (const char of word) {
        if (ctx.measureText(line + char).width > width) { lines.push(line); line = ""; }
        line += char;
      }
    }
    if (line) lines.push(line);
    return lines;
  });
}

function publicationCanvas(book, options, evaluation, cover) {
  const width = 1120, inner = 960;
  const design = cardTemplates[options.template] || cardTemplates.editorial;
  const measure = document.createElement("canvas").getContext("2d");
  measure.font = "33px system-ui, sans-serif";
  const lines = wrapCardText(measure, options.body, inner);
  const pages = Array.from({ length: Math.max(1, Math.ceil(lines.length / 37)) }, (_, i) => lines.slice(i * 37, (i + 1) * 37));
  const factors = bookFactors.filter(([key]) => options.factors.includes(key) && evaluation[key] != null);
  const indexes = booksScore(evaluation, book.pages, book.wordsPerPage);

  return pages.map((body, index) => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = (index === 0 ? 572 + Math.ceil(factors.length / 2) * 42 + (options.indexes ? 95 : 0) : 275) + Math.max(2, body.length) * 49;
    const c = canvas.getContext("2d");
    c.fillStyle = design.paper; c.fillRect(0, 0, width, canvas.height);
    c.fillStyle = design.mark; c.fillRect(80, 60, 110, 6);
    c.font = "650 25px system-ui, sans-serif"; c.fillText("КНИЖНАЯ РЕЦЕНЗИЯ", 80, 109);
    let top = 178;
    const text = (value, x, y, font, color = design.ink) => { c.fillStyle = color; c.font = font; c.fillText(value, x, y); };
    if (index === 0) {
      c.fillStyle = design.panel; c.fillRect(80, 158, 207, 265);
      if (cover && options.cover) {
        const scale = Math.min(207 / cover.naturalWidth, 265 / cover.naturalHeight);
        const w = cover.naturalWidth * scale, h = cover.naturalHeight * scale;
        c.drawImage(cover, 80 + (207 - w) / 2, 158 + (265 - h) / 2, w, h);
      } else text("КНИГА", 116, 296, "650 32px system-ui", design.mark);
      text(book.author || "Автор не указан", 324, 196, "29px system-ui", design.detail);
      c.font = `bold 49px ${design.heading}`;
      const title = wrapCardText(c, book.title, 711);
      title.slice(0, 3).forEach((line, i) => text(i === 2 && title.length > 3 ? line.slice(0, -1) + "…" : line, 324, 258 + 60 * i, `bold 49px ${design.heading}`));
      if (options.overall && evaluation.overallScore != null) text(evaluation.overallScore + " / 10", 324, 442, "bold 40px system-ui", design.mark);
      top = 489;
      for (const [i, [key, name]] of factors.entries()) {
        text(name + "   " + evaluation[key] + "/5", 80 + (i % 2) * 480, top + Math.floor(i / 2) * 42, "29px system-ui");
      }
      top += Math.ceil(factors.length / 2) * 42;
      if (options.indexes) {
        text("Индексы с объёмом", 80, top + 32, "650 26px system-ui", design.detail);
        text(`Сложность: ${indexes.difficulty?.index ?? "нет данных"}  ·  Ценность: ${indexes.value?.index ?? "нет данных"}`, 80, top + 69, "28px system-ui");
        top += 95;
      }
    }
    body.forEach((line, i) => text(line, 80, top + 51 + i * 49, "33px system-ui"));
    if (options.logo) text("H · Хаб", 80, canvas.height - 44, "650 24px system-ui", design.mark);
    if (pages.length > 1) text(`${index + 1} / ${pages.length}`, width - 190, canvas.height - 44, "24px system-ui", design.detail);
    return canvas;
  });
}

function openBookPublication({ book, evaluation, review, coverUrl }) {
  const dialog = document.getElementById("book-share");
  const checkbox = (name, label) => `<label class="hub-check"><input name="${name}" type="checkbox" checked><span>${label}</span></label>`;
  dialog.innerHTML = `<form><h2 class="hub-dialog__title" id="book-share-title">Карточка рецензии</h2>
    <div class="book-fields"><label class="hub-field"><span class="hub-label">Шаблон</span><select name="template" class="hub-input" aria-label="Шаблон публикации">
    ${Object.entries(cardTemplates).map(([id,t]) => `<option value="${id}">${t.name}</option>`).join("")}</select></label>
    <label class="hub-field"><span class="hub-label">Текст</span><select name="textMode" class="hub-input" aria-label="Объём текста"><option value="short">Короткий тезис</option><option value="full">Полная рецензия</option></select></label></div>
    <label class="hub-field"><span class="hub-label">Текст публикации</span><textarea name="body" class="hub-textarea" rows="4" maxlength="16000"></textarea></label>
    <div class="hub-btn-row">${checkbox("cover", "Обложка")}${checkbox("overall", "Общий балл")}${checkbox("indexes", "Индексы")}${checkbox("logo", "Логотип")}</div>
    <details><summary>Показать отдельные факторы</summary><div class="book-fields">${bookFactors.map(([key,label]) => checkbox(key,label)).join("")}</div></details>
    <div data-publication-preview></div><p class="hub-hint" data-publication-status role="status"></p><div class="hub-dialog__actions">
    <button class="hub-btn" type="button" data-publication="prev">Предыдущая</button><button class="hub-btn" type="button" data-publication="next">Следующая</button>
    <button class="hub-btn" type="button" data-publication="copy">Скопировать PNG</button><button class="hub-btn" type="button" data-publication="share" hidden>Поделиться PNG</button>
    <button class="hub-btn hub-btn--primary" type="button" data-publication="save">Сохранить PNG</button><button class="hub-btn hub-btn--quiet" type="button" data-publication="close">Закрыть</button></div></form>`;
  const form = dialog.querySelector("form"), fields = form.elements;
  const status = dialog.querySelector("[data-publication-status]");
  const buttons = Object.fromEntries([...dialog.querySelectorAll("[data-publication]")].map(b => [b.dataset.publication,b]));
  const cover = coverUrl ? new Image() : null;
  let pages = [], index = 0, working = false, drawTimer;
  fields.body.value = review.intro || review.title || review.body.slice(0, 600);
  buttons.share.hidden = hub.platform !== "phone";
  function show() {
    const canvas = pages[index];
    if (canvas) dialog.querySelector("[data-publication-preview]").replaceChildren(canvas);
    buttons.prev.hidden = buttons.next.hidden = pages.length < 2;
    buttons.prev.disabled = index === 0;
    buttons.next.disabled = index + 1 >= pages.length;
    status.textContent = pages.length > 1 ? `Изображение ${index + 1} из ${pages.length}` : "";
  }
  function draw() {
    const f = new FormData(form);
    const options = { template: f.get("template"), body: f.get("body"), cover: f.has("cover"), overall: f.has("overall"),
      indexes: f.has("indexes"), logo: f.has("logo"), factors: bookFactors.map(([key]) => key).filter(key => f.has(key)) };
    pages = publicationCanvas(book, options, evaluation, cover?.complete && cover.naturalWidth ? cover : null);
    index = Math.min(index, pages.length - 1);
    show();
  }
  const redraw = () => { clearTimeout(drawTimer); drawTimer = setTimeout(draw, 120); };
  if (cover) { cover.onload = () => { if (dialog.open) redraw(); }; cover.src = coverUrl; }
  fields.textMode.onchange = () => { fields.body.value = fields.textMode.value === "full" ? [review.title, review.intro, review.body].filter(Boolean).join("\n\n") : review.intro || review.title || review.body.slice(0, 600); redraw(); };
  form.oninput = redraw;
  form.onsubmit = event => event.preventDefault();
  buttons.prev.onclick = () => { index--; show(); };
  buttons.next.onclick = () => { index++; show(); };
  buttons.close.onclick = () => dialog.close();
  dialog.addEventListener("close", () => { clearTimeout(drawTimer); pages = []; }, { once: true });
  for (const action of ["save","copy","share"]) buttons[action].onclick = async () => {
    if (working) return;
    working = true;
    clearTimeout(drawTimer);
    draw();
    try {
      const file = await new Promise(resolve => pages[index].toBlob(resolve, "image/png"));
      if (!file) throw Error("Не удалось создать PNG");
      const name = "Книжная рецензия" + (pages.length > 1 ? " " + (index + 1) : "") + ".png";
      if (action === "save") await hub.files.save(name, file);
      else if (action === "copy") await hub.books.publication("copy", name, file);
      else await hub.books.publication("share", name, file);
    } catch (error) { status.textContent = error.message || "Не удалось передать изображение"; }
    finally { working = false; }
  };
  dialog.showModal();
  draw();
}
