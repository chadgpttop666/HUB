import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import { readAttachment, downloadAttachment } from "./attachments.js";

const { hub } = window;
const maxBytes = 32 * 1024 * 1024;
const maxPixels = 8_000_000;
const maxPages = 2000;
let engine;
let current;

function button(label, click) {
  const element = document.createElement("button");
  element.className = "hub-btn hub-btn--sm";
  element.type = "button";
  element.textContent = label;
  element.onclick = click;
  return element;
}

export async function openPdf(record) {
  if (record.size > maxBytes) throw Error("Встроенный просмотрщик открывает PDF до 32 МБ");
  current?.close();

  const dialog = document.createElement("dialog");
  dialog.className = "hub-dialog knowledge-document knowledge-pdf";
  dialog.setAttribute("aria-label", "Просмотр PDF");
  dialog.innerHTML = `<header><h2 class="hub-dialog__title"></h2><div class="knowledge-document-actions"></div></header>
    <div class="knowledge-document-controls"><label>Страница <input class="hub-input" type="number" min="1" value="1" aria-label="Страница PDF"></label>
    <span data-pdf-total></span><label>Масштаб <select class="hub-input" aria-label="Масштаб PDF">
    <option value="0.8">80%</option><option value="1" selected>100%</option><option value="1.25">125%</option><option value="1.5">150%</option><option value="2">200%</option></select></label>
    <form><input class="hub-input" type="search" aria-label="Поиск в PDF" placeholder="Поиск в тексте"><button class="hub-btn hub-btn--sm">Найти</button></form></div>
    <p class="hub-hint" data-pdf-status role="status">Открываем файл…</p>
    <div class="knowledge-document-scroll" tabindex="0" role="region" aria-label="Страница документа"><canvas aria-label="Страница PDF"></canvas></div>`;
  const controls = dialog.querySelector(".knowledge-document-controls");
  const pageNumber = dialog.querySelector('input[type="number"]');
  const scaleInput = dialog.querySelector("select");
  const pageView = dialog.querySelector(".knowledge-document-scroll");
  const canvas = dialog.querySelector("canvas");
  const status = dialog.querySelector("[data-pdf-status]");
  const key = "device/pdf-position/" + record.base.split("/").at(-1);
  let page = 1, revision = 0, search = 0, pdf, task, rendering;
  let cancelled = false;
  dialog.querySelector("h2").textContent = record.name;
  dialog.querySelector(".knowledge-document-actions").append(
    button("На весь экран", event => {
      const expanded = dialog.classList.toggle("knowledge-document-full");
      event.target.textContent = expanded ? "Обычный размер" : "На весь экран";
    }),
    button("Скачать для открытия", () => void downloadAttachment(record).catch(error => { status.textContent = error.message; })),
    button("Закрыть", () => dialog.close()),
  );
  controls.prepend(button("Предыдущая", () => void draw(page - 1)), button("Следующая", () => void draw(page + 1)));
  function close() {
    cancelled = true;
    search++;
    rendering?.cancel();
    void task?.destroy().catch(() => {});
    canvas.width = canvas.height = 0;
    dialog.remove();
    if (current === dialog) current = null;
  }
  dialog.addEventListener("close", close, { once: true });
  document.body.append(dialog);
  current = dialog;
  dialog.showModal();
  controls.inert = true;

  async function draw(requested) {
    if (!pdf || cancelled) return;
    const run = ++revision;
    const target = Math.min(pdf.numPages, Math.max(1, Number(requested) || 1));
    pageNumber.value = target;
    page = target;
    if (rendering) {
      rendering.cancel();
      await rendering.promise.catch(() => {});
    }
    try {
      const sheet = await pdf.getPage(target);
      if (run !== revision || cancelled) return;
      const natural = sheet.getViewport({ scale: 1 });
      const base = Math.min(1.6, Math.max(0.25, pageView.clientWidth / natural.width));
      const scale = Math.min(base * Number(scaleInput.value), Math.sqrt(maxPixels / (natural.width * natural.height)));
      const viewport = sheet.getViewport({ scale });
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      rendering = sheet.render({ canvas, canvasContext: canvas.getContext("2d", { alpha: false }), viewport, annotationMode: 0 });
      await rendering.promise;
      if (run === revision && !cancelled) {
        sheet.cleanup();
        pageView.scrollTo(0, 0);
        status.textContent = `Страница ${target} из ${pdf.numPages}`;
        void hub.data.set(key, { page: target, scale: scaleInput.value }).catch(() => {});
      }
    } catch (error) {
      if (run === revision && !cancelled && error.name !== "RenderingCancelledException") status.textContent = "Не удалось показать страницу PDF";
    }
  }

  pageNumber.onchange = () => void draw(pageNumber.value);
  scaleInput.onchange = () => void draw(page);
  dialog.querySelector("form").onsubmit = async event => {
    event.preventDefault();
    const query = event.target.elements[0].value.trim().toLocaleLowerCase("ru");
    if (!query || !pdf) return;
    const run = ++search;
    const from = page, count = Math.min(pdf.numPages, 300);
    status.textContent = "Ищем в тексте…";
    try {
      for (let step = 0; step < count; step++) {
        const index = (from - 1 + step) % pdf.numPages + 1;
        const sheet = await pdf.getPage(index);
        const text = await sheet.getTextContent();
        if (run !== search || cancelled) return;
        const row = text.items.map(item => item.str || "").join(" ").toLocaleLowerCase("ru");
        if (row.includes(query)) {
          await draw(index);
          if (!cancelled && search === run) status.textContent = `Найдено на странице ${index}`;
          return;
        }
        sheet.cleanup();
      }
      status.textContent = count < pdf.numPages ? `Совпадений нет в ${count} проверенных страницах от текущей` : "Совпадений нет. У сканированного PDF может отсутствовать текстовый слой.";
    } catch { if (!cancelled) status.textContent = "Не удалось прочитать текст PDF"; }
  };

  try {
    const file = await readAttachment(record);
    if (!(await file.slice(0, 1024).text()).includes("%PDF-")) throw Error("Файл не является PDF");
    engine ||= import("pdfjs-dist/legacy/build/pdf.mjs");
    const api = await engine;
    if (cancelled) return;
    api.GlobalWorkerOptions.workerSrc = workerUrl;
    task = api.getDocument({
      data: new Uint8Array(await file.arrayBuffer()), isEvalSupported: false, enableXfa: false,
      useWasm: false, isOffscreenCanvasSupported: false, maxImageSize: maxPixels, canvasMaxAreaInBytes: 32_000_000,
      useSystemFonts: true, disableAutoFetch: true, disableStream: true, disableRange: true,
    });
    pdf = await task.promise;
    if (cancelled) return;
    if (pdf.numPages > maxPages) {
      await task.destroy();
      throw Error("В PDF больше 2000 страниц");
    }
    const saved = hub.data.peek(key);
    if ([...scaleInput.options].some(option => option.value === saved?.scale)) scaleInput.value = saved.scale;
    pageNumber.max = pdf.numPages;
    dialog.querySelector("[data-pdf-total]").textContent = "из " + pdf.numPages;
    controls.inert = false;
    await draw(saved?.page || 1);
  } catch (error) {
    if (!cancelled) status.textContent = error.name === "PasswordException" ? "Скачайте файл, чтобы открыть защищённый PDF" : error.message || "Не удалось открыть PDF";
  }
}
