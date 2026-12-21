// Сквозные сценарии документов, голосовой записи, календаря и книг.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { zipSync, strToU8 } from "fflate";

const root = process.env.HUB_BENCH_ROOT || resolve(dirname(fileURLToPath(import.meta.url)), "..");
const port = 5900 + Math.floor(Math.random() * 400);
const server = spawn(process.execPath, [join(root, "scripts", "dev-server.mjs")],
  { cwd: root, env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((ok, fail) => {
  server.stdout.on("data", data => { if (data.toString().includes("http://localhost:")) ok(); });
  server.once("exit", code => fail(Error("Сервер завершился: " + code)));
});
const browser = await chromium.launch({ args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, timezoneId: "Europe/Moscow", acceptDownloads: true });
page.setDefaultTimeout(10_000);
const screenshotDir = process.env.HUB_SCREENSHOT_DIR;
async function shot(name) {
  if (!screenshotDir) return;
  await mkdir(screenshotDir, { recursive: true });
  await page.screenshot({ path: join(screenshotDir, name + ".png"), animations: "disabled" });
}
let failed = 0;
async function test(name, task) {
  try { await task(); console.log("  ✓ " + name); }
  catch (error) { failed++; console.error("  ✗ " + name, error); }
}
const app = id => page.frameLocator('iframe[data-app="' + id + '"]');
const open = (id, action) => page.evaluate(({ id, action }) => window.__hubShell.openApp(id, action, "app.open"), { id, action });
const go = where => page.evaluate(where => window.__hubShell.go(where), where);

function pdfData(pages = 1, withText = true) {
  let pdf="%PDF-1.4\n";
  const kids = Array.from({ length: pages }, (_, i) => (4 + 2 * i) + " 0 R");
  const objects=["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${pages} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  for (let i = 0; i < pages; i++) {
    const stream = withText ? `BT /F1 23 Tf 40 310 Td (Hub PDF Sample Page ${i + 1}) Tj ET\n` : "25 25 300 300 re S\n";
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 360 360] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + 2 * i} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}endstream`);
  }
  const offsets = [0];
  objects.forEach((value,i)=>{ offsets.push(pdf.length); pdf+=(i+1)+" 0 obj\n"+value+"\nendobj\n"; });
  const start=pdf.length;
  pdf+=`xref\n0 ${offsets.length}\n0000000000 65535 f \n`+offsets.slice(1).map(offset=>String(offset).padStart(10,"0")+" 00000 n ").join("\n")+
    `\ntrailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(pdf);
}
function xlsxData(subject = "История") {
  return Buffer.from(zipSync(Object.fromEntries(Object.entries({
    "xl/workbook.xml":'<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Пример" r:id="rId1"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels":'<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    "xl/worksheets/sheet1.xml":`<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>Предмет</t></is></c><c r="B1" t="inlineStr"><is><t>Число</t></is></c></row><row><c r="A2" t="inlineStr"><is><t>${subject}</t></is></c><c r="B2"><v>5</v></c></row></sheetData></worksheet>`
  }).map(([key,value])=>[key,strToU8(value)]))));
}
function epubData() {
  const files = {
    mimetype: "application/epub+zip",
    "META-INF/container.xml": '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    "book.opf": '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Город в EPUB</dc:title><dc:identifier id="bookid">epub-test</dc:identifier><dc:language>ru</dc:language></metadata><manifest><item id="text" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="text"/></spine></package>',
    "chapter.xhtml": '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Первая глава</title></head><body><h1>Первая глава</h1><p>История города начинается здесь.</p></body></html>',
  };
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)]))));
}
try {
  await page.clock.setFixedTime(new Date("2026-12-10T12:00:00+03:00"));
  await page.goto(`http://localhost:${port}/`);
  await page.getByRole("button", { name: /Начать без пароля/ }).click();
  await page.getByRole("button", { name: "Открыть Хаб", exact: true }).click();
  await page.locator("#screen-today:not([hidden])").waitFor();
  if (screenshotDir) {
    await go("settings");
    await page.locator('[data-theme-id="empire"]').click();
    await go("today");
  }
  await test("Мобильная главная и запись голоса с текстом", async () => {
    const grid = page.locator("#today-cards");
    const columns = await grid.evaluate(node => getComputedStyle(node).gridTemplateColumns.split(" ").length);
    assert.equal(columns, 2);
    await page.locator("#screen-today [data-voice-open]").click();
    const modal = page.getByRole("dialog", { name: "Голосовая запись" });
    await modal.getByRole("button", { name: "Остановить" }).waitFor();
    await page.waitForTimeout(1200);
    await modal.getByRole("button", { name: "Остановить" }).click();
    await modal.getByLabel("Добавить текст").fill("Идея для учебного проекта");
    await modal.getByRole("button", { name: "Сохранить в Корзину" }).click();
    await grid.locator("[data-card-action=inbox]").click();
    await page.locator("audio[data-voice-preview]:visible").waitFor();
    const saved = await page.evaluate(() => window.__hubShell.state.items[0]);
    assert.equal(saved.voice.v, 1);
    assert.equal(saved.text, "Идея для учебного проекта");
    assert.ok(saved.attachments[0].size > 12);
    await shot("voice-inbox");
  });

  await test("Памятные даты, 29 февраля, повторы и задача в Корзину", async () => {
    await open("calendar");
    const cal = app("calendar");
    await cal.getByRole("button", { name: "Памятные даты", exact: true }).click();
    await cal.getByRole("button", { name: "Добавить памятную дату" }).click();
    const form = cal.locator("#occasion-form");
    await form.getByLabel("Название", { exact: true }).fill("День рождения Нины");
    await form.getByLabel("Дата", { exact: true }).fill("29.02");
    await form.getByText("Дополнительные поля").click();
    await form.getByLabel("В невисокосный год").selectOption("mar1");
    await form.getByRole("button", { name: "В день", exact: true }).click();
    await form.getByRole("button", { name: "За 7 дней", exact: true }).click();
    await form.getByLabel("Свой интервал, дней").fill("7");
    await form.getByRole("button", { name: "Добавить интервал" }).click();
    await form.getByRole("button", { name: "Сохранить", exact: true }).click();
    const row = cal.locator("#occasions-list").getByRole("button", { name: /День рождения Нины/ });
    await row.waitFor();
    const result = await cal.locator("body").evaluate(() => {
      const o = window.HubOccasions;
      return o.actual({ repeat: "yearly", day: 29, month: 2, leap: "mar1" }, 2027);
    });
    assert.equal(result, "2027-03-01");
    await row.click();
    assert.deepEqual(await form.locator("[data-offset][aria-pressed=true]").evaluateAll(nodes => nodes.map(node => Number(node.dataset.offset))), [0, 7]);
    await form.getByRole("button", { name: "Создать задачу" }).click();
    await form.getByText("Запись отправлена в Корзину").waitFor();
    await form.getByRole("button", { name: "Отмена" }).click();
    await shot("calendar-occasions");
  });

  await page.setViewportSize({ width: 1366, height: 900 });
  const knowledge = app("knowledge");
  await page.evaluate(async ({ pdf, xlsx, largePdf, noTextPdf }) => {
    const { core, openApp } = window.__hubShell;
    const note = { id: "sample-library", title: "Рабочие материалы", body: "# Подготовка к семинару\n\nТаблица и конспект к теме.", vaultId: "default",
      folderId: null, createdAt: Date.now(), updatedAt: Date.now() };
    await core.set("knowledge", "notes/" + note.id, note);
    const entries = [
      { name: "Конспект.pdf", type: "application/pdf", encoded: pdf },
      { name: "Учебный план.xlsx", type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", encoded: xlsx },
      { name: "Большой конспект.pdf", type: "application/pdf", encoded: largePdf },
      { name: "Без текстового слоя.pdf", type: "application/pdf", encoded: noTextPdf },
    ];
    for (const [i, { name, type, encoded }] of entries.entries()) {
      const base = `attachments/${note.id}/00000000-0000-4000-8000-00000000000${i}`;
      const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
      await core.set("knowledge", base + "/chunks/0", new File([bytes], name, { type }));
      await core.set("knowledge", base + "/meta", { base, noteId: note.id, name, type, size: bytes.length, count: 1 });
    }
    openApp("knowledge", { open: "note", id: note.id }, "app.open");
  }, { pdf: pdfData(32).toString("base64"), xlsx: xlsxData().toString("base64"), largePdf: pdfData(305).toString("base64"),
    noTextPdf: pdfData(1, false).toString("base64") });

  if (process.env.HUB_PDF_STRESS === "1") await test("30 открытий PDF с проверкой освобождения холста", async () => {
    const cdp = await page.context().newCDPSession(page);
    const heap = async () => {
      await cdp.send("HeapProfiler.collectGarbage");
      return (await cdp.send("Runtime.getHeapUsage")).usedSize;
    };
    const open = knowledge.locator('.tree-file[title="Конспект.pdf"]');
    await open.waitFor();
    const samples = [await heap()];
    for (let i=1; i<=30; i++) {
      await open.click();
      const canvas = knowledge.locator(".pdf-page canvas");
      await canvas.first().waitFor();
      await knowledge.getByRole("button", { name: "Закрыть вкладку «Конспект.pdf»" }).click();
      await canvas.first().waitFor({state:"detached"});
      if (i%10===0) samples.push(await heap());
    }
    await cdp.detach();
    console.log("JS heap (байт) после 0, 10, 20, 30 циклов",samples);
  });

  await test("PDF открывается, увеличивается и ищет в текстовом слое", async () => {
    await knowledge.locator('.tree-file[title="Конспект.pdf"]').click();
    const doc = knowledge.getByRole("region", { name: "Просмотр PDF" });
    await doc.getByText("Страница 1 из 32").waitFor();
    assert(await knowledge.locator("#file-panel").isVisible());
    await doc.getByLabel("Масштаб PDF").selectOption("1.5");
    await doc.getByRole("button", { name: "Поиск в PDF" }).click();
    await doc.getByRole("searchbox", { name: "Текст для поиска" }).fill("Page 32");
    await doc.getByRole("button", { name: "Найти" }).click();
    await doc.getByText("1 из 1", { exact: true }).waitFor();
    await doc.getByText("Страница 32 из 32").waitFor();
    await doc.locator('.pdf-page[aria-label="Страница 32"] .textLayer span').first().waitFor();
    await shot("knowledge-pdf");
    await knowledge.getByRole("tab", { name: "Рабочие материалы" }).click();
    await knowledge.getByRole("tab", { name: "Конспект.pdf", exact: true }).click();
    await doc.getByText("Страница 32 из 32").waitFor();
    assert.equal(await doc.getByLabel("Масштаб PDF").inputValue(), "1.5");
    await knowledge.getByRole("button", { name: "Закрыть вкладку «Конспект.pdf»" }).click();
    await knowledge.locator(".tree-file").filter({ hasText: "Большой конспект.pdf" }).first().click();
    await doc.getByText("Страница 1 из 305").waitFor();
    await doc.getByLabel("Страница PDF").fill("305");
    await doc.getByLabel("Страница PDF").press("Enter");
    await doc.getByText("Страница 305 из 305").waitFor();
    await doc.locator('.pdf-page[aria-label="Страница 305"] canvas').waitFor();
    assert((await doc.locator(".pdf-page canvas").count()) <= 5);
    await knowledge.getByRole("button", { name: "Закрыть вкладку «Большой конспект.pdf»" }).click();
    await knowledge.locator('.tree-file[title="Без текстового слоя.pdf"]').click();
    await doc.getByText("Страница 1 из 1").waitFor();
    await doc.getByRole("button", { name: "Поиск в PDF" }).click();
    await doc.getByRole("searchbox", { name: "Текст для поиска" }).fill("Текст");
    await doc.getByRole("button", { name: "Найти" }).click();
    await doc.getByText("У PDF нет текстового слоя").waitFor();
    await knowledge.getByRole("button", { name: "Закрыть вкладку «Без текстового слоя.pdf»" }).click();
  });

  await test("XLSX фильтруется, встраивается и обновляется при замене", async () => {
    await knowledge.locator(".tree-file").filter({ hasText: "Учебный план.xlsx" }).first().click();
    const doc = knowledge.getByRole("dialog", { name: "Просмотр Excel" });
    await doc.getByText("История", { exact: true }).waitFor();
    await doc.getByRole("searchbox", { name: "Поиск по таблице" }).fill("скрыто");
    await doc.getByText("В диапазоне нет строк по этому фильтру.").waitFor();
    await doc.getByRole("searchbox", { name: "Поиск по таблице" }).fill("");
    await shot("knowledge-excel");
    await doc.getByRole("button", { name: "Закрыть" }).click();
    await knowledge.locator("#note-menu").click();
    await knowledge.getByRole("menuitem", { name: "Вставить таблицу Excel" }).click();
    const insert = knowledge.getByRole("dialog", { name: "Вставить таблицу Excel" });
    await insert.getByLabel("Вложение Excel").selectOption({ label: "Учебный план.xlsx" });
    await insert.getByText("История", { exact: true }).waitFor();
    await insert.getByLabel("Диапазон Excel").fill("A1:B2");
    await insert.getByRole("button", { name: "Вставить блок" }).click();
    const widget = knowledge.locator(".cm-content .knowledge-excel");
    await widget.getByText("История", { exact: true }).waitFor();
    await knowledge.locator(".tree-file").filter({ hasText: "Учебный план.xlsx" }).first().click();
    await doc.getByRole("button", { name: "Заменить файл" }).click();
    page.once("dialog", prompt => void prompt.accept());
    await page.getByLabel("Выбрать файлы").setInputFiles({ name: "Новая версия.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer: xlsxData("География") });
    await doc.getByText("География", { exact: true }).waitFor();
    await doc.getByRole("button", { name: "Закрыть" }).click();
    await widget.getByText("География", { exact: true }).waitFor();
  });

  await test("Книги, формулы Bookmeter, рецензия и три шаблона публикации", async () => {
    await open("books");
    const books = app("books");
    await books.getByRole("button", { name: "Добавить книгу" }).click();
    const modal = books.locator("#book-dialog");
    await modal.getByLabel("Название", { exact: true }).fill("Город и время");
    await modal.getByLabel("Автор", { exact: true }).fill("Елена Северина");
    await modal.getByLabel("Страниц", { exact: true }).fill("200");
    await modal.getByLabel("Слов на страницу").fill("250");
    await modal.getByLabel("Жанры через запятую").fill("История, Городоведение");
    await modal.getByLabel("Статус", { exact: true }).selectOption("read");
    await modal.getByLabel("Закончил читать").fill("2026-12-09");
    await modal.getByRole("button", { name: "Сохранить книгу" }).click();
    await books.getByRole("heading", { name: "Город и время" }).waitFor();
    await books.getByLabel("Общая оценка от 1 до 10").fill("9");
    for (const label of ["Язык", "Понятия", "Структура", "Контекст", "Ясность", "Плотность идей", "Глубина идей", "Оригинальность", "Объяснительная сила"]) {
      await books.getByLabel(label, { exact: true }).fill("4");
    }
    await books.getByRole("button", { name: "Сохранить оценки" }).click();
    const values = await books.locator("body").evaluate(() => {
      const { difficulty, value } = window.HubBookScore(Object.fromEntries(bookFactors.map(([key]) => [key,4])), 200, 250);
      const edge = window.HubBookScore({ linguisticDifficulty: 1, conceptualDifficulty: 1, structuralComplexity: 1,
        contextualDistance: 1, clarityOfExposition: 3 }).difficulty;
      return [difficulty.base, difficulty.index, value.base, value.index, edge.normalized];
    });
    assert.deepEqual(values, [64, 32000, 256, 128000, 0.7]);
    await books.getByRole("button", { name: "Рецензия", exact: true }).click();
    await books.getByLabel("Короткий тезис").fill("Хороший пример того, как повседневные маршруты меняют восприятие времени.");
    await books.getByLabel("Текст рецензии").fill("Автор рассматривает историю улиц и общественных пространств. Особое внимание уделено памяти города.\n\nПодойдёт тем, кому интересна повседневная история.");
    await books.getByRole("button", { name: "Файлы и цитаты", exact: true }).click();
    await books.getByRole("button", { name: "Рецензия", exact: true }).click();
    assert.match(await books.getByLabel("Текст рецензии").inputValue(), /повседневная история/);
    await books.getByRole("button", { name: "Сохранить рецензию" }).click();
    await books.getByText("Сохранено", { exact: true }).waitFor();
    await shot("books");
    await books.getByRole("button", { name: "Поделиться", exact: true }).click();
    const share = books.getByRole("dialog", { name: "Карточка рецензии" });
    const fingerprints = [];
    for (const id of ["editorial", "dark", "modern"]) {
      await share.getByLabel("Шаблон публикации").selectOption(id);
      await page.waitForTimeout(180);
      fingerprints.push(await share.locator("canvas").evaluate(canvas => canvas.getContext("2d").getImageData(0,0,1,1).data.join(",")));
    }
    assert.equal(new Set(fingerprints).size, 3);
    const [download] = await Promise.all([page.waitForEvent("download"), share.getByRole("button", { name: "Сохранить PNG" }).click()]);
    assert.equal((await readFile(await download.path())).subarray(1,4).toString(), "PNG");
    await shot("book-publication");
    await share.getByRole("button", { name: "Закрыть" }).click();
    await books.getByRole("button", { name: "Заметка в Базе знаний" }).click();
    await knowledge.locator(".cm-content").getByText(/историю улиц/).first().waitFor();
    const bookId = await page.evaluate(async encoded => {
      const { core, host } = window.__hubShell;
      const { json } = await core.dump("books", "books");
      const book = Object.values(json).find(value => value.title === "Город и время");
      const input = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
      const name = "Конспект для книги.pdf", key = `materials/${book.id}/test-material`;
      const fileKey = `material-files/${book.id}/test-material/0`;
      await core.set("books", fileKey, new File([input], name, { type: "application/pdf" }));
      await core.set("books", key, { v: 1, id: "test-material", text: "Материал книги", files: [name] });
      await host.refreshData("books", [key, fileKey]);
      return book.id;
    }, pdfData().toString("base64"));
    await open("books", { open: "book", id: bookId });
    await books.getByRole("button", { name: "Файлы и цитаты", exact: true }).click();
    await books.getByRole("button", { name: /Читать · Конспект для книги/ }).click();
    const reader = books.getByRole("region", { name: "Просмотр PDF" });
    await reader.getByText("Страница 1 из 1").waitFor();
    await books.getByRole("button", { name: "Закрыть книгу", exact: true }).click();
    await books.getByRole("button", { name: "Добавить файл книги" }).click();
    await page.getByRole("dialog", { name: "Файлы для приложения" }).getByLabel("Выбрать файлы")
      .setInputFiles({ name: "Город.epub", mimeType: "application/epub+zip", buffer: epubData() });
    await books.getByRole("button", { name: "Читать · Город.epub" }).click();
    const epub = books.getByRole("dialog", { name: "Город в EPUB" });
    await epub.getByText("История города начинается здесь.").waitFor();
    await epub.getByRole("button", { name: "Закрыть книгу" }).click();
    await open("statistics", { open: "dashboard" });
    const stats = app("statistics");
    await stats.locator("#stats-dashboard .dashboard-card").first().waitFor();
    const booksReport = await stats.locator("body").evaluate(async () => {
      const { books } = await hub.stats.report("2026-12-09", "2026-12-10");
      return books[0];
    });
    assert.deepEqual(booksReport.genres, { История: 1, Городоведение: 1 });
    assert.deepEqual([booksReport.pairedDifficulty, booksReport.pairedValue], [32000, 128000]);
  });

  await test("Markdown: импорт, список по Enter, справка, порядок и выгрузка", async () => {
    await page.setViewportSize({ width: 1366, height: 900 });
    await open("knowledge");
    const knowledge = app("knowledge");
    await knowledge.getByRole("button", { name: "Импорт Markdown", exact: true }).click();
    const files = page.getByRole("dialog", { name: "Файлы для приложения" }).getByLabel("Выбрать файлы");
    await files.setInputFiles([
      { name: "Архив.md", mimeType: "text/markdown", buffer: Buffer.from("# Материалы\n\n1. Первый") },
      { name: "Библиография.md", mimeType: "text/markdown", buffer: Buffer.from("[[Архив]]") },
    ]);
    const editor = knowledge.getByLabel("Текст заметки");
    await knowledge.locator("#note-list [data-note]").filter({ hasText: "Архив" }).click();
    await editor.locator(".cm-line").last().click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.insertText("Второй");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await knowledge.locator("#open-markdown-help").click();
    const help = knowledge.getByRole("dialog", { name: "Markdown и клавиши" });
    await help.getByRole("heading", { name: "Таблица" }).waitFor();
    await help.getByRole("button", { name: "Закрыть" }).click();
    const [download] = await Promise.all([
      page.waitForEvent("download"), knowledge.getByRole("button", { name: "Выгрузить Markdown", exact: true }).click(),
      knowledge.getByRole("button",{name:"Выгрузить",exact:true}).click(),
    ]);
    assert.equal(download.suggestedFilename(), "Архив.md");
    const exported = await readFile(await download.path(), "utf8");
    assert.match(exported,/^---\nhub_id: [\w-]+\ncreated: null\nmodified: \d{4}-/);
    assert.equal(exported.split("\n---\n").at(-1), "# Материалы\n\n1. Первый\n2. Второй\n");
    const archive = knowledge.locator("#note-list [data-note]").filter({ hasText: "Архив" });
    const bibliography = knowledge.locator("#note-list [data-note]").filter({ hasText: "Библиография" });
    await bibliography.dragTo(archive, { targetPosition: { x: 30, y: 1 } });
    await knowledge.locator("#note-list [data-note]").first().getByText("Библиография", { exact: true }).waitFor();
    await shot("knowledge-markdown");
  });

  await test("Империя, Мрамор и автоматический Сенат", async () => {
    await go("settings");
    await page.locator('[data-theme-id="empire"]').click();
    assert.equal(await page.locator("html").getAttribute("data-active-theme"), "empire");
    await go("today"); await shot("today-desktop");
    await go("settings");
    await page.locator('[data-theme-id="marble"]').click();
    assert.equal(await page.locator("html").getAttribute("data-theme-phase"), "day");
    await page.setViewportSize({ width: 390, height: 844 });
    await go("today"); await shot("today-mobile");
    await page.clock.setFixedTime(new Date("2026-12-10T22:00:00+03:00"));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    assert.equal(await page.locator("html").getAttribute("data-theme-phase"), "day");
    await page.locator('[data-card="my-day"] [data-card-action]').click();
    await page.locator("#my-day-dialog[data-senate]").waitFor();
    assert.match(await page.locator("#my-day-dialog").evaluate(el => el.style.getPropertyValue("--senate-panorama")), /senate-panorama\.webp/);
    await shot("senate");
    await page.locator("#my-day-dialog").getByRole("button", { name: "Закрыть" }).click();
    await page.clock.setFixedTime(new Date("2026-12-10T12:00:00+03:00"));
    await go("settings");
    const schedule = page.locator("#theme-schedule");
    await schedule.getByLabel("Включать по расписанию").uncheck();
    await schedule.getByLabel("Включить Сенат вручную").check();
    await schedule.getByLabel("Где показывать Сенат").selectOption("application");
    await schedule.getByRole("button", { name: "Сохранить расписание темы" }).click();
    await page.locator('html[data-theme-phase="evening"]').waitFor({ state: "attached" });
    await schedule.getByLabel("Включить Сенат вручную").uncheck();
    await schedule.getByRole("button", { name: "Сохранить расписание темы" }).click();
    await page.locator('html[data-theme-phase="day"]').waitFor({ state: "attached" });
  });
} finally {
  await browser.close();
  server.kill();
}
if (failed) process.exitCode = 1;
