import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import { readAttachment } from "./attachments.js";

const { hub, HubUI } = window;
const maxBytes = 32 * 1024 * 1024;
const maxPixels = 8_000_000;
const maxPages = 2000;
const zooms = [.5, .67, .8, 1, 1.25, 1.5, 2, 2.5, 3];
let engine;

const control = (name, label, icon) => '<button class="hub-btn hub-btn--sm hub-btn--quiet hub-btn--icon" type="button" data-pdf-command="' +
  name + '" aria-label="' + label + '" title="' + label + '">' + HubUI.icon(icon) + '</button>';

export function openPdf(record, container, read = readAttachment) {
  const panel = document.createElement("section");
  panel.className = "knowledge-pdf";
  panel.setAttribute("role", "region");
  panel.setAttribute("aria-label", "Просмотр PDF");
  panel.innerHTML = '<header class="pdf-toolbar">' +
    control("navigation", "Страницы и оглавление", "panel-left") +
    control("smaller", "Уменьшить", "minus") + control("larger", "Увеличить", "plus") +
    '<label class="pdf-number"><input class="hub-input" aria-label="Страница PDF" type="number" min="1" value="1"><span data-pdf-total></span></label>' +
    '<select class="hub-input pdf-scale" aria-label="Масштаб PDF"><option value="width">По ширине</option><option value="page">По странице</option>' +
    zooms.map(value => '<option value="' + value + '">' + Math.round(100 * value) + '%</option>').join("") + '</select>' +
    control("search", "Поиск в PDF", "search") +
    '<details class="pdf-menu"><summary class="hub-btn hub-btn--sm hub-btn--quiet hub-btn--icon" aria-label="Действия с PDF">' +
    HubUI.icon("ellipsis") + '</summary><div class="hub-menu">' +
    '<button class="hub-menu__item" type="button" data-pdf-command="external">Открыть снаружи</button>' +
    '<button class="hub-menu__item" type="button" data-pdf-command="save">Сохранить копию</button>' +
    '<button class="hub-menu__item" type="button" data-pdf-command="fullscreen">На весь экран</button></div></details></header>' +
    '<form class="pdf-search" hidden><input class="hub-input" type="search" aria-label="Текст для поиска" placeholder="Поиск по тексту"><button class="hub-btn hub-btn--sm">Найти</button>' +
    control("previous-match", "Предыдущее совпадение", "chevron-up") + control("next-match", "Следующее совпадение", "chevron-down") +
    '<output aria-live="polite"></output></form>' +
    '<div class="pdf-workspace"><nav class="pdf-navigation" aria-label="Страницы PDF" hidden></nav>' +
    '<div class="pdf-scroll" tabindex="0" role="region" aria-label="Страницы документа"><div class="pdf-pages"></div></div></div>' +
    '<p class="hub-hint pdf-status" role="status">Открываем файл…</p>';
  container.replaceChildren(panel);

  const get = selector => panel.querySelector(selector);
  const positionKey = record.positionKey || "device/pdf-position/" + record.base.split("/").at(-1);
  const view = get(".pdf-scroll"), pages = get(".pdf-pages"), status = get(".pdf-status");
  const toolbar = get(".pdf-toolbar"), scale = get(".pdf-scale"), number = get(".pdf-number input");
  const navigation = get(".pdf-navigation"), search = get(".pdf-search"), counter = search.querySelector("output");
  const sheets = [], activeRenders = new Map(), thumbnails = new Map();
  let pdf, task, api, file, firstSheet, page = 1, epoch = 0, closed = false, drawFrame = 0, saveTimer;
  let needle = "", matches = [], matchIndex = -1, searchRun = 0, thumbObserver, pinch;
  let saved = hub.data.peek(positionKey);
  toolbar.inert = true;
  if (saved?.scale && [...scale.options].some(option => option.value === saved.scale)) scale.value = saved.scale;
  const scrollObserver = new ResizeObserver(() => { if (firstSheet) resize(); });
  scrollObserver.observe(view);

  function save() {
    clearTimeout(saveTimer);
    const next = { page, scale: scale.value };
    if (!pdf || (saved?.page === next.page && saved?.scale === next.scale)) return;
    saved = next;
    void hub.data.set(positionKey, next).catch(() => { if (saved === next) saved = null; });
  }

  function viewportScale(natural) {
    if (scale.value === "width") return Math.max(.15, (view.clientWidth - 24) / natural.width);
    if (scale.value === "page") return Math.max(.15, Math.min((view.clientWidth - 24) / natural.width, (view.clientHeight - 24) / natural.height));
    return Number(scale.value) || 1;
  }

  function disposeRender(index) {
    const job = activeRenders.get(index);
    if (!job) return;
    activeRenders.delete(index);
    job.render?.cancel();
    job.text?.cancel();
    if (job.canvas) job.canvas.width = job.canvas.height = 0;
    sheets[index]?.element.replaceChildren();
    void job.done?.finally(() => job.sheet?.cleanup()).catch(() => {});
  }

  function size(wrapper, natural) {
    const zoom = viewportScale(natural);
    wrapper.element.style.inlineSize = Math.round(natural.width * zoom) + "px";
    wrapper.element.style.aspectRatio = natural.width + " / " + natural.height;
    return zoom;
  }

  function decorateText(textLayer) {
    for (const div of textLayer.textDivs) {
      div.classList.toggle("pdf-match", Boolean(needle && div.textContent.toLocaleLowerCase("ru").includes(needle)));
    }
  }

  async function render(index, job) {
    try {
      const sheet = await pdf.getPage(index + 1);
      if (closed || activeRenders.get(index) !== job) return;
      job.sheet = sheet;
      const wrapper = sheets[index], natural = sheet.getViewport({ scale: 1 });
      const scale = size(wrapper, natural);
      const viewport = sheet.getViewport({ scale });
      wrapper.natural = natural;
      const ratio = Math.min(devicePixelRatio || 1, 2, Math.sqrt(maxPixels / (viewport.width * viewport.height)));
      const canvas = document.createElement("canvas");
      job.canvas = canvas;
      canvas.width = Math.max(1, Math.floor(viewport.width * ratio));
      canvas.height = Math.max(1, Math.floor(viewport.height * ratio));
      const layer = document.createElement("div");
      layer.className = "textLayer";
      layer.style.setProperty("--total-scale-factor", String(viewport.scale));
      wrapper.element.replaceChildren(canvas, layer);
      job.render = sheet.render({ canvas, canvasContext: canvas.getContext("2d", { alpha: false }), viewport,
        transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : null, annotationMode: 0 });
      await job.render.promise;
      if (closed || activeRenders.get(index) !== job) return;
      job.text = new api.TextLayer({ textContentSource: sheet.streamTextContent(), container: layer, viewport });
      await job.text.render();
      if (activeRenders.get(index) === job) decorateText(job.text);
    } catch (error) {
      if (!closed && activeRenders.get(index) === job && error.name !== "RenderingCancelledException") {
        status.textContent = "Не удалось показать страницу " + (index + 1);
      }
    }
  }

  function drawVisible() {
    drawFrame = 0;
    if (!pdf || closed || !sheets.length || !view.clientHeight) return;
    const line = view.scrollTop + Math.min(80, view.clientHeight / 3);
    let low = 0, high = sheets.length - 1;
    if (view.scrollTop > 0 && view.scrollHeight - view.clientHeight - view.scrollTop < 2) low = high;
    while (low < high) {
      const mid = (low + high) >>> 1, item = sheets[mid].element;
      if (item.offsetTop + item.offsetHeight <= line) low = mid + 1;
      else high = mid;
    }
    const next = low + 1;
    if (page !== next || !status.textContent.startsWith("Страница")) {
      page = next;
      status.textContent = "Страница " + page + " из " + pdf.numPages;
      number.value = page;
      clearTimeout(saveTimer);
      saveTimer = setTimeout(save, 220);
    }
    for (const index of activeRenders.keys()) if (Math.abs(index - low) > 2) disposeRender(index);
    for (const index of [low, low + 1, low - 1, low + 2, low - 2]) {
      if (!sheets[index] || activeRenders.has(index)) continue;
      const job = {};
      activeRenders.set(index, job);
      job.done = render(index, job);
    }
  }
  function queueDraw() { if (!drawFrame) drawFrame = requestAnimationFrame(drawVisible); }
  view.addEventListener("scroll", queueDraw, { passive: true });

  function jump(input) {
    if (!sheets.length) return;
    page = Math.min(sheets.length, Math.max(1, Math.trunc(Number(input) || 1)));
    number.value = page;
    view.scrollTo({ top: sheets[page - 1].element.offsetTop });
    status.textContent = "Страница " + page + " из " + sheets.length;
    clearTimeout(saveTimer); saveTimer = setTimeout(save, 220);
    queueDraw();
  }

  function resize(force = false) {
    if (!firstSheet || !view.clientWidth || !view.clientHeight) return;
    const dimensions = [view.clientWidth, view.clientHeight, scale.value].join("/");
    if (dimensions === lastDimensions && !force) return;
    lastDimensions = dimensions;
    epoch++;
    const target = page;
    for (const index of activeRenders.keys()) disposeRender(index);
    for (const sheet of sheets) size(sheet, sheet.natural || firstSheet);
    jump(target);
  }
  let lastDimensions = "";
  number.onchange = () => jump(number.value);
  number.onkeydown = event => { if (event.key === "Enter") { event.preventDefault(); jump(number.value); } };
  scale.onchange = () => resize(true);

  function changeZoom(direction, amount) {
    if (!firstSheet) return;
    const actual = viewportScale(sheets[page - 1]?.natural || firstSheet);
    const rounded = amount ? zooms.reduce((best, value) => Math.abs(value - amount) < Math.abs(best - amount) ? value : best)
      : direction > 0 ? zooms.find(value => value > actual + .01) ?? zooms.at(-1)
        : [...zooms].reverse().find(value => value < actual - .01) ?? zooms[0];
    scale.value = String(rounded);
    resize(true);
  }

  async function showNavigation() {
    if (navigation.dataset.ready || closed) return;
    navigation.dataset.ready = "true";
    const outline = await pdf.getOutline().catch(() => null);
    if (closed) return;
    if (outline?.length) {
      const add = (items, parent, depth = 0) => {
        for (const item of items) {
          if (item.dest) {
            const button = document.createElement("button");
            button.type = "button";
            button.textContent = item.title || "Раздел";
            button.className = "hub-btn hub-btn--sm hub-btn--quiet";
            button.style.setProperty("--pdf-outline-depth", depth);
            button.onclick = async () => {
              try {
                const dest = typeof item.dest === "string" ? await pdf.getDestination(item.dest) : item.dest;
                if (!dest?.length) return;
                const index = Number.isInteger(dest[0]) ? dest[0] : await pdf.getPageIndex(dest[0]);
                jump(index + 1);
              } catch { status.textContent = "Раздел PDF недоступен"; }
            };
            parent.append(button);
          }
          if (depth < 8 && item.items?.length) add(item.items, parent, depth + 1);
        }
      };
      add(outline, navigation);
      if (navigation.childElementCount) return;
    }
    thumbObserver = new IntersectionObserver(items => {
      for (const item of items) {
        const node = item.target, index = Number(node.dataset.page);
        if (!item.isIntersecting) {
          thumbnails.get(index)?.cancel();
          thumbnails.delete(index);
          const canvas = node.querySelector("canvas");
          if (canvas) { canvas.width = 0; canvas.height = 0; canvas.remove(); }
          continue;
        }
        if (thumbnails.has(index)) continue;
        const generation = epoch;
        void pdf.getPage(index).then(sheet => {
          if (closed || generation !== epoch || !navigation.contains(node) || thumbnails.has(index)) return;
          const canvas = document.createElement("canvas"), first = sheet.getViewport({ scale: 1 });
          const small = sheet.getViewport({ scale: 82 / first.width });
          canvas.width = small.width;
          canvas.height = small.height;
          node.prepend(canvas);
          const job = sheet.render({ canvas, viewport: small, annotationMode: 0 });
          thumbnails.set(index, job);
          return job.promise;
        }).catch(() => {});
      }
    }, { root: navigation });
    for (let index = 1; index <= pdf.numPages; index++) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "hub-btn hub-btn--sm hub-btn--quiet pdf-thumbnail";
      button.dataset.page = index;
      button.textContent = index;
      button.setAttribute("aria-label", "Страница " + index);
      button.onclick = () => jump(index);
      navigation.append(button);
      thumbObserver.observe(button);
    }
  }

  function goMatch(direction) {
    if (!matches.length) return;
    matchIndex = matchIndex < 0 ? (direction < 0 ? matches.length - 1 : 0) : (matchIndex + direction + matches.length) % matches.length;
    jump(matches[matchIndex]);
    counter.value = (matchIndex + 1) + " из " + matches.length;
    for (const job of activeRenders.values()) if (job.text) decorateText(job.text);
  }

  search.onsubmit = async event => {
    event.preventDefault();
    needle = search.querySelector("input").value.trim().normalize("NFC").toLocaleLowerCase("ru");
    matches = [];
    const run = ++searchRun;
    if (!needle || !pdf) { counter.value = ""; return; }
    counter.value = "Ищем…";
    let hasText = false;
    try {
      for (let index = 1; index <= pdf.numPages; index++) {
        const sheet = await pdf.getPage(index);
        const text = await sheet.getTextContent();
        if (closed || run !== searchRun) return;
        const plain = text.items.map(item => item.str || "").join(" ").trim().normalize("NFC").toLocaleLowerCase("ru");
        hasText ||= Boolean(plain);
        for (let start = plain.indexOf(needle); start >= 0; start = plain.indexOf(needle, start + needle.length)) matches.push(index);
        if (!activeRenders.has(index - 1) && !thumbnails.has(index)) sheet.cleanup();
      }
      matchIndex = -1;
      if (matches.length) goMatch(1);
      else {
        for (const job of activeRenders.values()) if (job.text) decorateText(job.text);
        counter.value = hasText ? "Совпадений нет" : "У PDF нет текстового слоя";
      }
    } catch { if (!closed && run === searchRun) counter.value = "Не удалось прочитать текст PDF"; }
  };

  panel.addEventListener("click", event => {
    const command = event.target.closest("[data-pdf-command]")?.dataset.pdfCommand;
    if (command === "navigation") {
      navigation.hidden = !navigation.hidden;
      if (!navigation.hidden && pdf) void showNavigation();
    } else if (command === "smaller" || command === "larger") changeZoom(command === "larger" ? 1 : -1);
    else if (command === "search") {
      search.hidden = !search.hidden;
      if (!search.hidden) search.querySelector("input").focus();
    } else if (command === "previous-match" || command === "next-match") goMatch(command === "next-match" ? 1 : -1);
    else if (command === "fullscreen") {
      get(".pdf-menu").open = false;
      panel.classList.toggle("pdf-fullscreen");
      event.target.textContent = panel.classList.contains("pdf-fullscreen") ? "Выйти из полного экрана" : "На весь экран";
    } else if (command === "save" || command === "external") {
      get(".pdf-menu").open = false;
      if (file) void (command === "external" ? hub.files.openPdf(record.name, file) : hub.files.save(record.name, file))
        .catch(error => { status.textContent = error.message; });
    }
  });
  panel.addEventListener("keydown", event => {
    if (event.key === "Escape" && panel.classList.contains("pdf-fullscreen")) {
      event.stopPropagation();
      panel.classList.remove("pdf-fullscreen");
      get('[data-pdf-command="fullscreen"]').textContent = "На весь экран";
    } else if (event.ctrlKey || event.metaKey) {
      const key = event.key.toLowerCase();
      if (key === "f") { event.preventDefault(); search.hidden = false; search.querySelector("input").focus(); }
      if (key === "s" && file) { event.preventDefault(); get('[data-pdf-command="save"]').click(); }
    }
  });
  const distance = touches => Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
  view.addEventListener("touchstart", event => {
    if (event.touches.length === 2 && firstSheet) pinch = { start: distance(event.touches), scale: viewportScale(sheets[page - 1]?.natural || firstSheet) };
  }, { passive: true });
  view.addEventListener("touchmove", event => {
    if (!pinch || event.touches.length !== 2) return;
    if (event.cancelable) event.preventDefault();
    pinch.end = distance(event.touches);
  }, { passive: false });
  view.addEventListener("touchend", () => {
    if (pinch?.end && pinch.start > 0) changeZoom(0, pinch.scale * pinch.end / pinch.start);
    pinch = null;
  });
  view.addEventListener("touchcancel", () => { pinch = null; });

  void (async () => {
    try {
      if (record.size > maxBytes) throw Error("Встроенный просмотрщик открывает PDF до 32 МБ");
      file = await read(record);
      if (closed) return;
      if (!(await file.slice(0, 1024).text()).includes("%PDF-")) throw Error("Файл не является PDF");
      engine ||= import("pdfjs-dist/legacy/build/pdf.mjs");
      api = await engine;
      const data = new Uint8Array(await file.arrayBuffer());
      if (closed) return;
      api.GlobalWorkerOptions.workerSrc = workerUrl;
      task = api.getDocument({ data, isEvalSupported: false, enableXfa: false, useWasm: false, isOffscreenCanvasSupported: false,
        maxImageSize: maxPixels, canvasMaxAreaInBytes: 32_000_000, useSystemFonts: true, disableAutoFetch: true, disableStream: true, disableRange: true });
      pdf = await task.promise;
      if (closed) return;
      if (pdf.numPages > maxPages) { await task.destroy(); throw Error("В PDF больше 2000 страниц"); }
      firstSheet = (await pdf.getPage(1)).getViewport({ scale: 1 });
      if (closed) return;
      const fragment = document.createDocumentFragment();
      for (let index = 0; index < pdf.numPages; index++) {
        const element = document.createElement("article");
        element.className = "pdf-page";
        element.setAttribute("aria-label", "Страница " + (index + 1));
        sheets.push({ element }); fragment.append(element);
      }
      pages.append(fragment);
      number.max = pdf.numPages;
      get("[data-pdf-total]").textContent = "/ " + pdf.numPages;
      toolbar.inert = false;
      page = saved?.page || 1;
      resize();
      view.focus({ preventScroll: true });
    } catch (error) {
      if (!closed) {
        status.textContent = error.name === "PasswordException" ? "Сохраните копию, чтобы открыть защищённый PDF" : error.message || "Не удалось открыть PDF";
        toolbar.inert = false;
        number.disabled = true;
      }
    }
  })();

  return {
    save,
    destroy() {
      if (closed) return;
      if (sheets.length) save();
      closed = true; searchRun++;
      cancelAnimationFrame(drawFrame);
      scrollObserver.disconnect();
      thumbObserver?.disconnect();
      for (const job of thumbnails.values()) job.cancel();
      for (const index of activeRenders.keys()) disposeRender(index);
      panel.remove();
      void task?.destroy().catch(() => {});
    },
  };
}
