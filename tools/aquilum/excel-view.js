import { StateField } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { attachmentByTarget, downloadAttachment, readAttachment, replaceAttachment } from "./attachments.js";
import { columnName, readRange, readWorkbook } from "./xlsx.js";

const { hub } = window;
const pageSize = 35;
const supported = name => typeof name === "string" && /\.xlsx$/i.test(name);
const collator = new Intl.Collator("ru", { numeric: true, sensitivity: "base" });
const currentRecord = base => hub.data.peek(base + "/meta");
const smallButton = (text, action) => {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "hub-btn hub-btn--sm";
  button.textContent = text;
  button.onclick = action;
  return button;
};

function makeTable(record, initial = {}, save, replace = false) {
  const root = document.createElement("section");
  root.className = "knowledge-excel";
  root.innerHTML = `<header><strong></strong><div class="knowledge-document-actions"></div></header>
    <div class="knowledge-document-controls">
      <label>Лист <select class="hub-input" aria-label="Лист Excel"></select></label>
      <label>Диапазон <input class="hub-input" maxlength="24" placeholder="A1:F50" aria-label="Диапазон Excel"></label>
      <label>Поиск <input class="hub-input" type="search" maxlength="200" aria-label="Поиск по таблице"></label>
      <label>Столбец <select class="hub-input" aria-label="Столбец для фильтра"></select></label>
      <label>Фильтр <input class="hub-input" maxlength="200" aria-label="Фильтр по столбцу"></label>
      <label class="hub-check"><input type="checkbox" checked><span>Первая строка — заголовок</span></label>
    </div>
    <p class="hub-hint" role="status">Читаем книгу…</p>
    <div class="knowledge-document-scroll" tabindex="0" role="region" aria-label="Таблица Excel"><table class="knowledge-excel-table"></table></div>
    <div class="knowledge-document-actions knowledge-excel-pages"></div>`;
  const header = root.querySelector("strong");
  const actions = root.querySelector("header .knowledge-document-actions");
  const [sheet, range, query, filterCol, filter, headings] = root.querySelectorAll("input, select");
  const status = root.querySelector('[role="status"]');
  const table = root.querySelector("table");
  const pages = root.querySelector(".knowledge-excel-pages");
  const model = { sheet: initial.sheet, range: initial.range || "", headers: initial.headers !== false,
    col: initial.col ?? 0, filter: initial.filter || "", query: initial.query || "", sort: initial.sort || null };
  let workbook, data, page = 0, sequence = 0, alive = true;
  range.value = model.range;
  headings.checked = model.headers;
  filter.value = model.filter;
  query.value = model.query;
  header.textContent = record?.name || "Таблица Excel";

  const configured = () => ({ sheet: sheet.value, range: range.value, headers: headings.checked,
    col: Number(filterCol.value), filter: filter.value, query: query.value, sort: model.sort });
  const fail = error => { if (alive) status.textContent = error.message || String(error); };
  if (save) actions.append(smallButton("Сохранить параметры", () => void Promise.resolve(save(configured())).catch(fail)));
  if (record && !record.localFile) {
    if (!replace) actions.append(smallButton("Развернуть", () => openExcel(record, configured(), save, true)));
    actions.append(smallButton("Скачать исходный XLSX", () => void downloadAttachment(record).catch(fail)));
  }
  actions.append(smallButton("Сбросить фильтры", () => { filter.value = query.value = ""; model.sort = null; page = 0; draw(); }));
  if (replace) actions.append(smallButton("Заменить файл", async () => {
    try {
      const [file] = await hub.files.pick({ accept: ".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
      if (!file) return;
      if (!supported(file.name)) throw Error("Выберите файл .xlsx");
      await readWorkbook(file);
      if (confirm("Связанные таблицы будут использовать выбранную версию файла. Заменить XLSX?")) {
        record = await replaceAttachment(record, file);
        await load();
      }
    } catch (error) { fail(error); }
  }));

  function draw() {
    if (!data || !alive) return;
    const cols = data.right - data.left + 1;
    const [heads, ...body] = data.rows;
    const first = headings.checked ? heads?.[1] : null;
    const labels = Array.from({ length: cols }, (_, i) => String(first?.[i] || columnName(data.left + i)));
    if (filterCol.options.length !== cols || labels.some((label, index) => filterCol.options[index]?.text !== label)) {
      const previous = filterCol.value || String(model.col);
      filterCol.replaceChildren(...labels.map((label, index) => new Option(label, index)));
      filterCol.value = previous;
      if (filterCol.selectedIndex < 0) filterCol.selectedIndex = 0;
    }
    const queryText = query.value.trim().toLocaleLowerCase("ru"), filterText = filter.value.trim().toLocaleLowerCase("ru");
    const searched = value => String(value ?? "").toLocaleLowerCase("ru");
    const rows = (headings.checked ? body : data.rows).filter(([, values]) =>
      (!queryText || values.some(value => searched(value).includes(queryText)))
      && (!filterText || searched(values[Number(filterCol.value)]).includes(filterText)));
    if (model.sort) {
      const { index, reverse } = model.sort;
      rows.sort((a, b) => {
        const first = a[1][index], second = b[1][index];
        const order = typeof first === "number" && typeof second === "number" ? first - second : collator.compare(first ?? "", second ?? "");
        return reverse ? -order : order;
      });
    }
    page = Math.max(0, Math.min(page, Math.ceil(rows.length / pageSize) - 1));
    table.replaceChildren();
    const head = table.createTHead().insertRow();
    const firstCell = document.createElement("th");
    firstCell.textContent = "№";
    head.append(firstCell);
    for (const [index, label] of labels.entries()) {
      const cell = document.createElement("th");
      cell.scope = "col";
      cell.setAttribute("aria-sort", model.sort?.index === index ? (model.sort.reverse ? "descending" : "ascending") : "none");
      cell.append(smallButton(label, () => { model.sort = { index, reverse: model.sort?.index === index && !model.sort.reverse }; page = 0; draw(); }));
      head.append(cell);
    }
    const bodyElement = table.createTBody();
    for (const [number, cells] of rows.slice(page * pageSize, (page + 1) * pageSize)) {
      const row = bodyElement.insertRow();
      row.insertCell().textContent = number;
      for (let i = 0; i < cols; i++) row.insertCell().textContent = cells[i] ?? "";
    }
    status.textContent = rows.length ? `Строки ${page * pageSize + 1}–${Math.min((page + 1) * pageSize, rows.length)} из ${rows.length}`
      : "В диапазоне нет строк по этому фильтру.";
    const prev = smallButton("Предыдущие строки", () => { page--; draw(); });
    const next = smallButton("Следующие строки", () => { page++; draw(); });
    prev.disabled = page === 0;
    next.disabled = (page + 1) * pageSize >= rows.length;
    pages.replaceChildren(prev, next);
  }

  async function loadSheet() {
    const run = ++sequence;
    status.textContent = "Читаем лист…";
    data = undefined;
    table.replaceChildren();
    pages.replaceChildren();
    try {
      const selected = workbook.sheets.find(entry => entry.name === sheet.value);
      if (!selected) throw Error("Лист отсутствует. Выберите другой лист.");
      const next = await workbook.read(selected, readRange(range.value));
      if (!alive || run !== sequence) return;
      data = next;
      page = 0;
      draw();
    } catch (error) { if (run === sequence) fail(error); }
  }

  async function load() {
    const run = ++sequence;
    status.textContent = "Читаем книгу…";
    try {
      const next = await readWorkbook(record.localFile || await readAttachment(record));
      if (!alive || sequence !== run) return;
      workbook = next;
      const previous = sheet.value || model.sheet;
      sheet.replaceChildren(...workbook.sheets.map(entry => new Option(entry.name)));
      if (previous) sheet.value = previous;
      await loadSheet();
    } catch (error) { if (run === sequence) fail(error); }
  }

  const watch = record && !record.localFile && hub.data.watch(record.base + "/", changes => {
    const next = currentRecord(record.base);
    if (!next) { sequence++; data = undefined; table.replaceChildren(); pages.replaceChildren(); fail(Error("Исходный XLSX отсутствует. Восстановите файл или вставьте новую таблицу.")); return; }
    if (!alive) return;
    if (changes.some(change => change.key === record.base + "/meta") || !data) {
      record = next;
      void load();
    }
  });
  query.oninput = filter.oninput = filterCol.onchange = headings.onchange = () => { page = 0; draw(); };
  sheet.onchange = range.onchange = () => { if (workbook) void loadSheet(); };
  if (record) void load();
  else fail(Error("Исходный XLSX отсутствует. Восстановите файл или вставьте новую таблицу."));
  return { root, configured, close: () => { alive = false; sequence++; watch?.(); } };
}

export function openExcel(record, initial, persist, expanded = false) {
  const dialog = document.createElement("dialog");
  dialog.className = "hub-dialog knowledge-document knowledge-excel-dialog" + (expanded ? " knowledge-document-full" : "");
  dialog.setAttribute("aria-label", "Просмотр Excel");
  const table = makeTable(record, initial, persist, true);
  dialog.append(table.root);
  const actions = table.root.querySelector("header .knowledge-document-actions");
  actions.firstElementChild?.classList.add("excel-first-action");
  actions.append(smallButton("Закрыть", () => dialog.close()));
  dialog.addEventListener("close", () => { table.close(); dialog.remove(); }, { once: true });
  document.body.append(dialog);
  dialog.showModal();
}

export function insertExcelBlock(records, noteId, saveFile, insert) {
  const dialog = document.createElement("dialog");
  dialog.className = "hub-dialog knowledge-document";
  dialog.setAttribute("aria-label", "Вставить таблицу Excel");
  dialog.innerHTML = `<h2 class="hub-dialog__title">Вставить таблицу Excel</h2>
    <div class="knowledge-document-controls"><label>Вложение <select class="hub-input" aria-label="Вложение Excel"></select></label>
    <div data-excel-pick></div></div><div class="knowledge-excel-preview"></div><p class="hub-hint" role="status"></p><div class="knowledge-document-actions"></div>`;
  const picker = dialog.querySelector("select"), message = dialog.querySelector('[role="status"]');
  let chosen = null, preview, running = false;
  const localRecords = records.filter(record => supported(record.name));
  const buttons = dialog.querySelector(".knowledge-document-actions");
  picker.replaceChildren(new Option("Выберите XLSX", ""), ...localRecords.map((record, index) => new Option(record.name, index)));
  const add = smallButton("Вставить блок", async () => {
    if (!chosen || running) return;
    running = add.disabled = true;
    try {
      const options = preview.configured();
      if (!options.sheet) throw Error("Выберите доступный лист");
      readRange(options.range);
      const record = "base" in chosen ? chosen : await saveFile(noteId, chosen);
      await insert(record, options);
      dialog.close();
    } catch (error) { message.textContent = error.message; }
    finally { running = add.disabled = false; }
  });
  add.disabled = true;
  function show(record, temporary = false) {
    preview?.close();
    chosen = record;
    preview = makeTable(temporary ? { name: record.name, localFile: record } : record);
    dialog.querySelector(".knowledge-excel-preview").replaceChildren(preview.root);
    add.disabled = false;
  }
  picker.onchange = () => {
    if (picker.value !== "") show(localRecords[Number(picker.value)]);
    else { chosen = null; add.disabled = true; preview?.close(); dialog.querySelector(".knowledge-excel-preview").replaceChildren(); }
  };
  dialog.querySelector("[data-excel-pick]").append(smallButton("Загрузить XLSX", async () => {
    try {
      const [file] = await hub.files.pick({ accept: ".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
      if (file && supported(file.name)) { picker.value = ""; show(file, true); }
    } catch (error) { message.textContent = error.message; }
  }));
  buttons.append(smallButton("Закрыть", () => dialog.close()), add);
  dialog.addEventListener("cancel", event => { if (running) event.preventDefault(); });
  dialog.addEventListener("close", () => { preview?.close(); dialog.remove(); }, { once: true });
  document.body.append(dialog);
  dialog.showModal();
}

class ExcelWidget extends WidgetType {
  constructor(config, resolve) { super(); this.config = config; this.resolve = resolve; }
  eq(other) { return JSON.stringify(this.config) === JSON.stringify(other.config); }
  toDOM() {
    const { config } = this;
    const record = this.resolve(attachmentByTarget(config.target));
    const key = "excel-blocks/" + config.id;
    const stored = hub.data.peek(key);
    const table = makeTable(record, stored?.v === 1 ? stored : config, options => hub.data.set(key, { v: 1, ...options }));
    table.root.stopTable = table.close;
    table.root.contentEditable = "false";
    return table.root;
  }
  destroy(dom) { dom.stopTable?.(); }
  ignoreEvent() { return true; }
}

export function excelBlocks(resolve) {
  function decorate(state) {
    const widgets = [];
    const blocks = /^\x60\x60\x60xlsx[ \t]*\r?\n([^\r\n]{1,1200})\r?\n\x60\x60\x60[ \t]*$/gm;
    for (const match of state.doc.toString().matchAll(blocks)) {
      try {
        const record = JSON.parse(match[1]);
        if (record.v !== 1 || typeof record.target !== "string" || !/^[a-f0-9-]{36}$/i.test(record.id)) continue;
        widgets.push(Decoration.widget({ widget: new ExcelWidget(record, resolve), block: true, side: 1 }).range(match.index + match[0].length));
        if (widgets.length === 16) break;
      } catch { /* Оставляем исходный текст для правки. */ }
    }
    return Decoration.set(widgets);
  }
  return StateField.define({ create: decorate,
    update(value, transaction) { return transaction.docChanged ? decorate(transaction.state) : value; },
    provide: field => EditorView.decorations.from(field) });
}
