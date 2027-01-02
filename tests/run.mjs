// Сквозные тесты оболочки в Chromium (без Tauri: ядро — заглушка из ui/js/core.js).
// Запуск: npm test   (нужен пакет playwright и Chromium: npx playwright install chromium)
// Снимки экранов — в tests/out/.
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "tests", "out");
mkdirSync(out, { recursive: true });

const port = 5300 + Math.floor(Math.random() * 500);
const server = spawn(process.execPath, [join(root, "scripts", "dev-server.mjs")], { env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((res, rej) => {
  server.stdout.on("data", d => { if (String(d).includes("http://localhost")) res(); });
  server.on("exit", c => rej(new Error(`сервер упал: ${c}`)));
});
const URL0 = `http://localhost:${port}/`;

let failed = 0, passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.log(`  ✗ ${name}\n    ${String(e && e.stack || e).split("\n").slice(0, 4).join("\n    ")}`); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || "условие не выполнено"); }
function eq(a, b, msg) { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg || "не равно"}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`); }

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1366, height: 860 }, acceptDownloads: true });
const page = await context.newPage();
const errors = [];
page.on("pageerror", e => { errors.push(e.message); if (process.env.HUB_TEST_DEBUG) console.log("    [ошибка]", e.stack); });
page.on("console", m => { if (m.type() === "error" && !/Content Security Policy|Failed to load resource|ERR_FAILED/.test(m.text())) errors.push(m.text()); });

const appFrame = () => page.frames().find(f => f !== page.mainFrame() && f.url() === "about:srcdoc");
const text = sel => page.locator(sel).first().innerText();
const shot = name => page.screenshot({ path: join(out, `${name}.png`) });
const waitFor = async (fn, ms = 6000, what = "условие") => {
  const t0 = Date.now();
  for (;;) { try { if (await fn()) return; } catch { /* ещё нет */ } if (Date.now() - t0 > ms) throw new Error(`не дождались: ${what}`); await page.waitForTimeout(100); }
};

console.log("Хаб — сквозные тесты");
await page.goto(URL0);
await page.evaluate(() => {
  localStorage.clear();
  // корзина этапа 1 — одним списком; хаб должен разложить её по ключам
  localStorage.setItem("hubdev:hub:inbox", JSON.stringify([{ id: "old1", text: "Мысль этапа 1", created: new Date().toISOString(), device: "pc", tags: [] }]));
});
await page.reload();
const PASSWORD = "лес на рассвете";

await test("первая настройка: имя, пароль дважды, ключ восстановления, Drive — позже", async () => {
  await page.waitForSelector("#screen-lock .shell-setup");
  await shot("00-setup-choice");
  await page.click('[data-choose="new"]');
  await page.fill("#su-name", "Тест");
  await page.keyboard.press("Enter");
  await page.fill("#su-p1", PASSWORD);
  await page.fill("#su-p2", "не тот");
  assert((await text("#su-hint")).includes("не совпадают"), "несовпадение видно сразу");
  assert(await page.locator('.shell-setup [type="submit"]').isDisabled(), "«Дальше» недоступна");
  await page.fill("#su-p2", PASSWORD);
  await page.keyboard.press("Enter");
  await page.waitForSelector(".hub-key");
  eq((await page.locator(".hub-key span").count()), 8, "ключ — 8 групп");
  await shot("00-setup-key");
  assert(await page.locator('.shell-setup [type="submit"]').isDisabled(), "без отметки дальше нельзя");
  await page.check("#su-saved");
  await page.click('.shell-setup [type="submit"]');
  await page.waitForSelector('[data-step="skip"]');
  await page.click('[data-step="skip"]');
  await page.waitForSelector("#screen-today:not([hidden])");
  assert((await text("#today-hello")).includes("Тест"), "приветствие по имени");
});

await test("локальный первый вход без пароля и включение пароля без потери данных", async () => {
  const local = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
  try {
    await local.goto(URL0);
    await local.getByRole("button", { name: /Начать без пароля/ }).click();
    await local.getByRole("button", { name: "Открыть Хаб", exact: true }).click();
    await local.locator("#screen-today:not([hidden])").waitFor();
    await local.evaluate(async () => window.__hubShell.core.set("knowledge", "test-note", { title: "Заметка до пароля" }));
    await local.reload();
    await local.locator("#screen-today:not([hidden])").waitFor();
    await local.evaluate(() => window.__hubShell.go("settings"));
    await local.getByText("Включить пароль", { exact: true }).click();
    await local.locator("#sec-new1").fill(PASSWORD);
    await local.locator("#sec-new2").fill(PASSWORD);
    await local.locator("#security-password").getByRole("button", { name: "Включить", exact: true }).click();
    const recovery = local.getByRole("dialog").filter({ hasText: "Ключ восстановления" });
    await recovery.waitFor();
    assert((await recovery.locator("pre").innerText()).trim().length > 20);
    await recovery.getByRole("button", { name: "Готово", exact: true }).click();
    await local.reload();
    await local.locator(".hub-lock").waitFor();
    await local.keyboard.press("Space");
    await local.fill(".hub-lock__form input", PASSWORD);
    await local.locator("#screen-today:not([hidden])").waitFor();
    eq(await local.evaluate(async () => (await window.__hubShell.core.get("knowledge", "test-note")).title), "Заметка до пароля");
  } finally { await local.close(); }
});

await test("корзина этапа 1 перенесена по ключам", async () => {
  await waitFor(async () => (await text('[data-card="inbox"] .hub-card__main')).includes("1 неразобранная"), 4000, "старая мысль на месте");
  const keys = await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith("hubdev:hub:inbox")));
  eq(keys, ["hubdev:hub:inbox/old1"], "ключи корзины");
  await page.evaluate(() => { const s = window.__hubShell.state; s.take("old1"); });
});

await test("копия на Android: несогласованный пароль, прогресс, ошибка и восстановление", async () => {
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    await phone.addInitScript(() => {
      const callbacks = new Map(), calls = [];
      window.__backupCalls = calls;
      window.__TAURI__ = {
        event: { listen: async (name, callback) => {
          callbacks.set(name, callback);
          return () => callbacks.delete(name);
        } },
        core: {
          convertFileSrc: () => location.origin + "/hubapp/",
          invoke: async (command, args) => {
            if (command === "hub_status") return { setupDone: false, unlocked: false, platform: "phone" };
            if (command === "sync_status") return { state: "off", configured: false, folders: [] };
            if (command === "apps_list") return [];
            if (command === "data_dump") return { json: {}, blobs: {} };
            if (command === "backup_restore" || command === "backup_export") {
              calls.push(command);
              callbacks.get("hub://backup-progress")?.({ payload: { phase: command.slice(7), count: 32 } });
              await new Promise(resolve => setTimeout(resolve, 400));
              if (args.password === "неверный пароль") throw new Error("Неверный пароль");
              return command === "backup_restore" ? "TEST-TEST-TEST-TEST-TEST-TEST-TEST-TEST" : true;
            }
          },
        },
      };
    });
    await phone.goto(URL0);
    await phone.getByRole("button", { name: /Восстановить из копии/ }).click();
    const importPassword = phone.getByLabel("Пароль архива", { exact: true });
    const restore = phone.getByRole("button", { name: /Выбрать файл и восстановить/ });
    await importPassword.fill("неверный пароль");
    await restore.click();
    await phone.getByText("Неверный пароль", { exact: true }).waitFor();
    await importPassword.fill("пароль архива");
    await restore.click();
    await phone.getByText("Проверяем и восстанавливаем записи · 32", { exact: true }).waitFor();
    await phone.getByLabel("Я записал ключ и убрал бумагу").check();
    await phone.getByRole("button", { name: "Дальше" }).click();
    await phone.locator('#navbar [data-go="settings"]').click();
    await phone.locator("#settings-data summary").filter({hasText:"Резервная копия"}).click();
    await phone.getByRole("button", { name: "Сохранить резервную копию", exact: true }).click();
    const dialog = phone.getByRole("dialog", { name: "Резервная копия Хаба" });
    await dialog.getByLabel("Пароль для архива").fill("пароль архива");
    await dialog.getByLabel("Повторите пароль").fill("другой пароль");
    await dialog.getByRole("button", { name: "Сохранить копию" }).click();
    await dialog.getByText("Пароли не совпадают").waitFor();
    await dialog.getByLabel("Повторите пароль").fill("пароль архива");
    await dialog.getByRole("button", { name: "Сохранить копию" }).click();
    await phone.getByText("Резервная копия сохранена", { exact: true }).waitFor();
    eq(await phone.evaluate(() => window.__backupCalls), ["backup_restore", "backup_restore", "backup_export"]);
  } finally { await phone.close(); }
});

await test("корзина требует решения для записи из заблокированного Хаба", async () => {
  const box = await browser.newPage();
  try {
    await box.goto(URL0);
    await box.getByRole("button", { name: /Начать без пароля/ }).click();
    await box.getByRole("button", { name: "Открыть Хаб", exact: true }).click();
    await box.locator("#screen-today:not([hidden])").waitFor();
    await box.evaluate(async () => {
      const { state, core, go } = window.__hubShell;
      await core.set("hub", "inbox/review", {
        id: "review", text: "<b>Текст записи</b>", created: new Date().toISOString(), tags: [],
        createdWhileLocked: true, attachments: [{ name: "Фото.png", size: 3, type: "image/png" }],
      });
      await state.load();
      go("triage");
    });
    await box.getByText("Эта запись была добавлена без авторизации. Вы добавляли её?").waitFor();
    eq(await box.locator("#triage [data-target], #triage img[data-preview]").count(), 0);
    await box.keyboard.press("2");
    eq(await box.evaluate(() => window.__hubShell.state.deliveries.length), 0);
    await box.getByRole("button", { name: "Решить позже" }).click();
    await box.locator("#screen-today:not([hidden])").waitFor();
    await box.evaluate(() => window.__hubShell.go("triage"));
    await box.getByText("Эта запись была добавлена без авторизации. Вы добавляли её?").waitFor();
    await box.getByRole("button", { name: "Да", exact: true }).click();
    await box.getByText("Куда перенести").waitFor();
    assert(await box.evaluate(async () => (await window.__hubShell.core.get("hub", "inbox/review")).captureReviewed));
    eq(await box.locator("#triage img[data-preview]").count(), 0);
    await box.evaluate(async () => {
      const { state, core, go } = window.__hubShell;
      await core.set("hub", "inbox/review", { ...(await core.get("hub", "inbox/review")), captureReviewed: false });
      await state.load();
      go("triage");
    });
    await box.getByRole("button", { name: "Нет, в мусор" }).click();
    await box.getByText("Перемещено в мусор", { exact: true }).waitFor();
    assert(await box.evaluate(async () => (await window.__hubShell.core.get("hub", "inbox/review")).trashedAt));
    await box.evaluate(async () => {
      const { state, core, go } = window.__hubShell;
      await core.set("hub", "inbox/pure-text", {
        id: "pure-text", text: "<b>Просто текст</b>", created: new Date().toISOString(), tags: [],
        createdWhileLocked: true,
      });
      await state.load();
      go("triage");
    });
    await box.getByText("<b>Просто текст</b>", { exact: true }).waitFor();
    await box.getByText("Куда перенести").waitFor();
    assert(!(await box.getByText("Эта запись была добавлена без авторизации. Вы добавляли её?").isVisible()));

  } finally { await box.close(); }
});

await test("«Сегодня» открывается, курсор в строке ввода", async () => {
  await page.waitForSelector("#screen-today:not([hidden])");
  await waitFor(() => page.evaluate(() => document.activeElement && document.activeElement.matches("#capture-main .hub-capture__input")), 3000, "фокус в строке ввода");
  eq((await text('[data-card="inbox"] .hub-card__main')).trim(), "Пусто", "карточка корзины");
});

await test("«Повторение» показывает карточку без открытия приложения", async () => {
  await page.locator('[data-act="expand-apps"]').click();
  await waitFor(async () => (await text('[data-card="repetition"] .hub-card__main')).trim() === "База пуста", 8000, "карточка повторения");
  eq(await page.locator('iframe[data-app="repetition"]').count(), 0);
  await page.locator('[data-act="expand-apps"]').click();
});

await test("мысль в корзину: Enter, метка, Ctrl+Z отменяет", async () => {
  await page.keyboard.type("Проверка отмены");
  await page.keyboard.press("Enter");
  await waitFor(async () => (await text('[data-card="inbox"] .hub-card__main')).includes("1 неразобранная"));
  assert((await text("#capture-main .hub-capture__note")).includes("В корзине — 1 неразобранная"), "подсказка после добавления");
  await page.keyboard.press("Control+z");
  await waitFor(async () => (await text('[data-card="inbox"] .hub-card__main')).trim() === "Пусто", 3000, "отмена");
  for (const t of ["Категорический императив Канта #этика", "Позвонить в деканат", "Мысль, которую удалю"]) {
    await page.keyboard.type(t); await page.keyboard.press("Enter");
  }
  await waitFor(async () => (await text('[data-card="inbox"] .hub-card__main')).includes("3 неразобранные"));
  const tags = await page.evaluate(() => window.__hubShell.state.items[0].tags);
  eq(tags, ["этика"], "метка из #слова");
  await shot("01-today");
});

await test("разбор: отправить в мусор и отменить, отложить из меню, перенести цифрой", async () => {
  await page.click('[data-card-action="inbox"]');
  await page.waitForSelector("#screen-triage:not([hidden])");
  assert((await text(".hub-meter__head b")).includes("1 из 3"), "счётчик");
  await shot("02-triage");
  // третий элемент — в мусор, затем отменить
  await page.keyboard.press("ArrowRight"); await page.keyboard.press("ArrowRight");
  assert((await text(".hub-triage__text")).includes("удалю"), "листание стрелкой");
  await page.keyboard.press("Delete");
  await waitFor(async () => (await text(".hub-meter__head b")).includes("из 2"));
  await page.click(".hub-toast__action");
  await waitFor(async () => (await page.evaluate(() => window.__hubShell.state.items.length)) === 3, 3000, "отмена удаления");
  await page.evaluate(() => { const s = window.__hubShell; s.go("triage"); });
  // второй — отложить: S, меню, Enter
  await page.keyboard.press("ArrowRight");
  assert((await text(".hub-triage__text")).includes("деканат"), "второй элемент");
  await page.keyboard.press("s");
  await page.waitForSelector("#snooze-menu");
  await page.waitForTimeout(400);
  await shot("03-snooze-menu");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await waitFor(async () => (await page.evaluate(() => window.__hubShell.state.visibleItems().length)) === 2, 3000, "отложено");
  const snoozed = await page.evaluate(() => window.__hubShell.state.items.find(i => i.snoozeUntil));
  assert(snoozed && snoozed.text.includes("деканат"), "отложен нужный элемент");
  assert(new Date(snoozed.snoozeUntil).getHours() === 9, "завтра утром — 9:00");
  // первый — перенести в «Повторение» цифрой 7
  await page.evaluate(() => window.__hubShell.go("triage"));
  assert((await text(".hub-triage__text")).includes("Канта"), "первый элемент");
  await page.keyboard.press("7");
  await waitFor(async () => (await page.evaluate(() => window.__hubShell.state.deliveries.length)) === 1, 3000, "доставка создана");
  await page.locator(".hub-toast", { hasText: "Перенесено в «Повторение»" }).waitFor({ timeout: 2000 });
});

await test("приложение забирает элемент после окна «Отменить» и делает из него запись", async () => {
  await waitFor(async () => (await page.evaluate(() => window.__hubShell.state.deliveries.length)) === 0, 9000, "доставка забрана");
  const titles = await appFrame().evaluate(() => loadRecords().map(r => r.title));
  eq(titles, ["Категорический императив Канта"], "запись в базе повторения (метка вырезана)");
  await waitFor(async () => (await page.evaluate(() => (window.__hubShell.state.cards.repetition || {}).main)) === "Нет вопросов к повторению", 4000, "карточка обновилась");
});

await test("пустая корзина: итог разбора и Esc на «Сегодня»", async () => {
  await page.evaluate(() => window.__hubShell.go("triage"));
  await page.keyboard.press("Delete");
  await page.waitForSelector(".hub-empty");
  assert((await text(".hub-empty__text")).includes("Отложенные вернутся сами"), "про отложенные");
  await shot("04-triage-empty");
  await page.keyboard.press("Escape");
  await page.waitForSelector("#screen-today:not([hidden])");
});

await test("отложенное возвращается в корзину, когда срок прошёл", async () => {
  await page.evaluate(() => { const s = window.__hubShell.state; s.items[0].snoozeUntil = new Date(Date.now() - 1000).toISOString(); s.changed("inbox"); });
  await waitFor(async () => (await text('[data-card="inbox"] .hub-card__main')).includes("1 неразобранная"));
});

await test("Alt+1 открывает «Повторение» в оболочке, Ctrl+Пробел из приложения — к строке ввода", async () => {
  await page.keyboard.press("Alt+1");
  await page.waitForSelector("#screen-shell:not([hidden])");
  eq((await text("#titlebar-place")).trim(), "· Повторение", "заголовок окна");
  await appFrame().evaluate(() => { window.__keptOnSwitch = true; });
  await page.evaluate(() => window.__hubShell.openApp("calendar"));
  assert(await page.locator('iframe[data-app="repetition"]').isHidden(), "фрейм скрыт при переключении");
  await page.evaluate(() => window.__hubShell.go("today"));
  await page.keyboard.press("Alt+1");
  const repetition = await (await page.locator('iframe[data-app="repetition"]').elementHandle()).contentFrame();
  assert(await repetition.evaluate(() => window.__keptOnSwitch), "страница приложения сохранила состояние");
  assert(await page.locator(".hub-rail").isHidden(), "боковая панель по умолчанию спрятана");
  assert(await page.locator(".hub-shell__top").isHidden(), "строка ввода по умолчанию спрятана");
  await page.click('[data-panel="rail"]');
  await page.waitForSelector('.hub-rail__item[aria-current="page"][data-open="repetition"]');
  await page.click('[data-panel="rail"]');
  assert(await page.locator(".hub-rail").isHidden(), "панель снова спрятана");
  await page.waitForTimeout(400);
  await appFrame().locator("body").click({ position: { x: 5, y: 300 } });
  await page.keyboard.press("Control+Space");
  await waitFor(() => page.evaluate(() => document.activeElement && document.activeElement.matches("#capture-compact .hub-capture__input")), 3000, "фокус в строке ввода оболочки");
  assert(await page.locator(".hub-shell__top").isVisible(), "спрятанная строка ввода показалась на время ввода");
  await shot("05-app");
});

await test("песочница: нет доступа к хабу и сети, localStorage подменён", async () => {
  const r = await appFrame().evaluate(async () => {
    let parentAccess; try { parentAccess = typeof parent.document; } catch { parentAccess = "blocked"; }
    let net; try { await fetch("https://example.com/"); net = "open"; } catch { net = "blocked"; }
    return { parentAccess, net, origin: self.origin, shim: !(localStorage instanceof Storage), tauri: typeof window.__TAURI__ };
  });
  eq(r, { parentAccess: "blocked", net: "blocked", origin: "null", shim: true, tauri: "undefined" }, "изоляция");
});

await test("Hub API: JSON, Blob и indexedDB-подмена", async () => {
  const r = await appFrame().evaluate(async () => {
    await hub.data.set("t/json", { a: [1, "ё"] });
    const json = await hub.data.get("t/json");
    await hub.data.set("t/blob", new Blob(["байты"], { type: "text/plain" }));
    const blob = await (await hub.data.get("t/blob")).text();
    const keys = await hub.data.keys("t/");
    const idb = await new Promise(res => {
      const q = indexedDB.open("t", 1);
      q.onupgradeneeded = () => q.result.createObjectStore("s", { keyPath: "id" });
      q.onsuccess = () => {
        const tx = q.result.transaction("s", "readwrite");
        tx.objectStore("s").put({ id: 2, f: new Blob(["x"]) }); tx.objectStore("s").put({ id: "a", v: 1 });
        tx.oncomplete = () => { const g = q.result.transaction("s").objectStore("s").getAll(); g.onsuccess = () => res(g.result.map(x => x.id)); };
      };
    });
    await hub.data.remove("t/json"); await hub.data.remove("t/blob");
    return { json, blob, keys, idb, after: await hub.data.get("t/json") };
  });
  eq(r, { json: { a: [1, "ё"] }, blob: "байты", keys: ["t/blob", "t/json"], idb: [2, "a"] }, "Hub API");
});

await test("IndexedDB: abort отменяет очистку, Blob и выдачу ключа", async () => {
  const result = await appFrame().evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open("rollback", 1);
      open.onupgradeneeded = () => open.result.createObjectStore("s", { autoIncrement: true });
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const write = () => db.transaction("s", "readwrite");
    const finished = tx => new Promise(resolve => {
      tx.oncomplete = () => resolve("complete");
      tx.onabort = () => resolve("abort");
    });
    const first = write();
    first.objectStore("s").add({ f: new Blob(["original"]) });
    await finished(first);
    const tx = write(), store = tx.objectStore("s");
    store.put({ f: new Blob(["staged"]) }, 1);
    const staged = store.get(1);
    store.clear();
    store.add({ text: "отменить" }).onsuccess = () => tx.abort();
    const outcome = await finished(tx);
    const next = write();
    const original = next.objectStore("s").get(1);
    const added = next.objectStore("s").add({ text: "сохранить" });
    await finished(next);
    return [outcome, await staged.result.f.text(), await original.result.f.text(), added.result];
  });
  eq(result, ["abort", "staged", "original", 2]);
});

await test("перезапуск: экран входа, неверный пароль, вход", async () => {
  await page.reload();
  await page.waitForSelector(".hub-lock");
  assert(await page.locator(".hub-lock__form").isHidden(), "заставка без поля");
  await shot("09-lock");
  await page.keyboard.press("x");
  await page.waitForSelector(".hub-lock__form:not([hidden])");
  eq(await page.inputValue(".hub-lock__form input"), "x", "первый символ уже в поле");
  await page.keyboard.type("yz"); await page.keyboard.press("Enter");
  await page.waitForSelector(".hub-lock__msg[data-tone=danger]");
  assert((await text(".hub-lock__msg")).includes("английская раскладка"), "подсказка про раскладку");
  await shot("10-lock-wrong");
  await page.fill(".hub-lock__form input", PASSWORD);
  await page.keyboard.press("Enter");
  await page.waitForSelector("#screen-today:not([hidden])");
});

await test("данные приложения переживают перезагрузку хаба", async () => {
  await page.keyboard.press("Alt+1");
  await waitFor(async () => appFrame() && (await appFrame().evaluate(() => loadRecords().length)) === 1, 6000, "запись на месте");
});

await test("«Повторение»: экспорт (скачивание из песочницы) и импорт файла обратно", async () => {
  const fr = appFrame();
  const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 5000 }), fr.click("#btn-export")]);
  const file = join(out, dl.suggestedFilename());
  await dl.saveAs(file);
  assert(/^theory-backup-.*\.zip$/.test(dl.suggestedFilename()), `имя архива: ${dl.suggestedFilename()}`);
  await fr.evaluate(() => { db.records = []; saveDB(); render(); });
  await fr.setInputFiles("#file-import", file);
  await fr.locator("#modal-btns button", { hasText: "Заменить оба" }).click();
  await waitFor(async () => (await fr.evaluate(() => loadRecords().length)) === 1, 4000, "запись вернулась из архива");
});


await test("Хронос: шесть часов, обратный сдвиг часов и устаревшие активные записи", async () => {
  const values = await page.evaluate(() => {
    const { canResume, timeline } = window.HubChronosTime;
    const end = Date.parse("2026-12-01T22:00:00Z");
    const newer = { id: "new", name: "Чтение", timer: true, startedAt: end + 1000, endedAt: end + 2000 };
    const older = { id: "old", name: "Дело", startedAt: end - 7200000, endedAt: null };
    const backdated = { ...newer, startedAt: older.startedAt - 1000, endedAt: null, openedAt: newer.startedAt };
    return [canResume({ endedAt: end }, end + 21599000), canResume({ endedAt: end }, end + 21600000),
      canResume({ endedAt: end }, end - 1), timeline([older, newer], end + 86400000)[0].endedAt,
      timeline([older], end + 86400000)[0].endedAt, end + 1000,
      timeline([{ ...older, timer: true, endedAt: end }, backdated], end + 3000).find(record => record.endedAt === null)?.id];
  });
  eq(values.slice(0, 3), [true, false, false]);
  eq(values[3], values[5], "устаревшая запись ограничена запуском следующего таймера");
  eq(values[4], null, "единственная активная запись живёт после полуночи");
  eq(values[6], "new", "изменение начала не меняет порядок запусков таймера");
});

await test("Интерфейс: базовые карточки и названия, возврат сетки 1.2.1", async () => {
  const box = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  box.setDefaultTimeout(9000);
  try {
    await box.addInitScript(() => {
      if (top !== window) return;
      localStorage.setItem("hubdev-keys", "display");
      localStorage.setItem("hubdev-device-entry", "display");
    });
    await box.goto(URL0);
    const today = box.locator("#today-cards");
    const more = today.locator("[data-act=expand-apps]");
    const settings = () => box.evaluate(() => window.__hubShell.go("settings"));
    const home = () => box.evaluate(() => window.__hubShell.go("today"));
    await more.waitFor();
    await settings();
    await box.locator("#show-tips").uncheck();
    await box.waitForFunction(() => window.__hubShell.state.settings.showTips === false);
    await home();
    eq(await box.locator('#screen-today :is([data-act="tour"], .card-help):visible').count(),0);
    await settings();
    await box.locator("#show-tips").check();
    await box.waitForFunction(() => window.__hubShell.state.settings.showTips === true);
    await home();
    eq(await today.locator("article:visible").count(), 2);
    await today.locator('[data-card="inbox"] .card-help').click();
    await box.getByRole("button", { name: "Понятно", exact: true }).click();
    await more.click();
    await today.locator('[data-card="chronos"]').waitFor();
    await box.reload();
    await today.locator('[data-card="chronos"]').waitFor();
    await settings();
    await box.locator('[data-act="home-layout"][data-choice="classic"]').click();
    await box.locator('[data-choice="classic"][aria-pressed=true]').waitFor();
    async function labels(mode, custom) {
      await box.locator('[data-act="labels"]').click();
      const dlg = box.getByRole("dialog", { name: "Названия интерфейса" });
      await dlg.locator('[data-mode="' + mode + '"]').click();
      if (custom) await dlg.locator('[name="inbox"]').fill(custom);
      await dlg.getByRole("button", { name: "Сохранить" }).click();
      await dlg.waitFor({ state: "hidden" });
    }
    await labels("custom", "Мои мысли");
    await home();
    await today.getByText("Мои мысли", { exact: true }).waitFor();
    eq(await more.count(), 0);
    await settings();
    await labels("clear");
    await home();
    await today.getByText("Входящие", { exact: true }).waitFor();
    await settings();
    await labels("custom");
    await box.reload();
    await box.waitForFunction(() => window.__hubShell?.unlocked && window.__hubShell.host);
    await home();
    await today.getByText("Мои мысли", { exact: true }).waitFor();
  } finally { await box.close(); }
});

await test("Обзор и заметки: расшифровка дня, чтение и ввод на ПК и телефоне", async () => {
  const box = await browser.newPage({ viewport: { width: 1366, height: 768 }, timezoneId: "Europe/Moscow" });
  box.setDefaultTimeout(9000);
  try {
    await box.clock.setFixedTime(new Date("2026-12-14T09:00:00+03:00"));
    await box.addInitScript(() => {
      if (top !== window) return;
      localStorage.setItem("hubdev-keys", "review");
      localStorage.setItem("hubdev-device-entry", "review");
      const put = (app, key, value) => localStorage.setItem("hubdev:" + app + ":" + key, JSON.stringify(value));
      const startedAt = Date.parse("2026-12-11T09:00:00+03:00");
      put("chronos", "records/r-test", { id: "test", name: "Пленэр", startedAt, endedAt: startedAt + 5400000 });
      put("calendar", "events/plan", { id: "plan", title: "Зарисовки", date: "2026-12-11", time: "09:00", endTime: "10:00" });
      for (const [id, title, body] of [["n0", "Этюд", "## Город\n\nУ воды [[Мост]]"], ["n1", "Мост", "См. [[Этюд]]\n\n- [ ] Проверить мост"]]) {
        put("knowledge", "notes/" + id, { id, title, body, createdAt: Date.now(), updatedAt: Date.now() });
      }
    });
    await box.goto(URL0);
    await box.locator("#screen-today:not([hidden])").waitFor();
    await box.evaluate(() => window.__hubShell.openApp("statistics"));
    const stats = box.frameLocator('iframe[data-app="statistics"]');
    await stats.locator('.an-bars [data-an-day="2026-12-08"]').waitFor();
    await stats.locator('.an-bars [data-an-day="2026-12-14"]').waitFor();
    eq(await stats.locator(".an-bars button").count(), 7);
    await stats.locator('[data-filter="activity"]').click();
    await stats.locator(".an-legend").getByText("Пленэр").waitFor();
    await stats.locator('.an-bars [data-an-day="2026-12-11"]').click();
    const detail = stats.locator(".an-detail");
    await detail.locator(".an-line").getByText(/Пленэр/).waitFor();
    assert((await detail.innerText()).includes("1 ч 30 мин") && !(await detail.innerText()).includes("разница"), "видно учтённое время");
    await detail.locator(".an-close").click();
    await stats.locator('[data-an-group="0"]').click();
    await detail.locator(".an-line").getByText(/Пленэр/).waitFor();
    await box.evaluate(() => window.__hubShell.openApp("knowledge"));
    const app = box.frameLocator('iframe[data-app="knowledge"]');
    await app.locator('[data-note="n0"]').first().click();
    const mode = app.locator("#note-mode"), body = app.locator("#editor .cm-content"), title = app.locator("#title");
    await mode.click();
    await app.locator("[data-reading] #editor .cm-content").waitFor();
    assert(await title.evaluate(el => el.readOnly));
    assert(!await body.evaluate(el => el.isContentEditable));
    assert((await body.innerText()).includes("Город"));
    await body.click();
    await box.keyboard.type("DO-NOT-WRITE");
    assert(!(await body.innerText()).includes("DO-NOT-WRITE"));
    await box.setViewportSize({ width: 320, height: 740 });
    await app.locator("#mobile-files").waitFor();
    assert(await app.locator("body").evaluate(el => el.scrollWidth <= el.clientWidth));
    await mode.click();
    await body.click();
    await app.locator('[data-mark="**"]').click();
    await box.keyboard.insertText("Парк");
    await app.getByText("Сохранено", { exact: true }).waitFor();
    const stored = await box.evaluate(() => window.__hubShell.core.get("knowledge", "notes/n0"));
    assert(stored.body.includes("**Парк**") && !stored.body.includes("DO-NOT-WRITE"));
    await box.keyboard.press("Control+e");
    await app.locator("[data-reading]").waitFor();
    await box.setViewportSize({ width: 390, height: 844 });
    await app.locator("#mobile-inspector").click();
    await app.locator("#backlinks button").filter({ hasText: "Мост" }).click();
    eq(await title.inputValue(), "Мост");
    const task = app.getByRole("checkbox", { name: "Проверить мост" });
    await task.waitFor();
    assert(await task.isDisabled(), "чтение не допускает правки чек-листа");
    await mode.click();
    await task.check();
    await app.getByText("Сохранено", { exact: true }).waitFor();
    assert((await box.evaluate(() => window.__hubShell.core.get("knowledge", "notes/n1"))).body.includes("[x] Проверить мост"));
    await mode.click();
    assert(!await body.evaluate(el => el.isContentEditable));
    await app.locator("#note-back").click();
    eq(await title.inputValue(), "Этюд");
  } finally { await box.close(); }
});


await test("Мой день: история целей, завершение ревью и пользовательская панель", async () => {
  const dayPage = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, acceptDownloads: true });
  dayPage.setDefaultTimeout(10_000);
  try {
    await dayPage.clock.setFixedTime(new Date("2026-12-09T10:00:00Z"));
    await dayPage.goto(URL0);
    await dayPage.getByRole("button", { name: /Начать без пароля/ }).click();
    await dayPage.getByRole("button", { name: "Открыть Хаб", exact: true }).click();
    await dayPage.locator("#screen-today:not([hidden])").waitFor();
    await dayPage.evaluate(async () => {
      const { core } = window.__hubShell;
      await core.set("repetition", "localstorage/tb-plan", {
        acts: [{ id: "habit", name: "Прогулка", type: "check" }],
        days: { "2026-12-08": { habit: true } },
      });
      await core.set("nine-lists", "records/review-backlog", { id: "review-backlog", list: "backlog", text: "Дело из бэклога" });
      await core.set("nine-lists", "records/review-someday", { id: "review-someday", list: "someday", text: "Отложенное дело" });
    });
    await dayPage.reload();
    await dayPage.waitForFunction(() => window.__hubShell?.unlocked);
    await dayPage.evaluate(() => {
      const { core } = window.__hubShell;
      const dump = core.dump.bind(core), set = core.set.bind(core);
      const note = "day/review/2026-12-09/reflection";
      window.noteAttempts = [];
      window.noteDiskFull = true;
      core.dump = async (ns, prefix) => {
        const result = await dump(ns, prefix);
        if (ns === "hub" && prefix === "day") result.basis = { ...result.basis, [note]: { phone: 7 } };
        return result;
      };
      core.set = async (ns, key, value, basis) => {
        if (ns === "hub" && key === note) {
          window.noteAttempts.push(basis);
          if (window.noteDiskFull) throw Error("Нет места для заметки");
        }
        return set(ns, key, value, basis);
      };
    });
    await dayPage.locator("[data-card=my-day] [data-card-action]").click();
    const day = dayPage.locator("#my-day-dialog");
    await day.getByRole("button", { name: "Предыдущий день" }).click();
    eq(await day.getByRole("button", { name: "Выполнено: Прогулка" }).getAttribute("aria-pressed"), "true");
    await day.getByRole("button", { name: "Следующий день" }).click();
    await day.getByRole("button", { name: "Выполнено: Прогулка" }).click();
    await day.getByRole("button", { name: "Добавить на этот день" }).click();
    await day.getByLabel("Название цели").fill("Прочитать статью");
    await day.getByRole("button", { name: "Сохранить", exact: true }).click();
    await day.getByLabel("Статус цели «Прочитать статью»").click();
    await day.getByRole("button", { name: "Не выполнено", exact: true }).click();
    await day.getByRole("button", { name: "Вечернее ревью" }).click();
    await day.locator("[data-review-step=goals]").click();
    await day.getByRole("button", { name: "Готово, следующий этап" }).click();
    for (const [current, next] of [["lists", "projects"], ["projects", "chronos"], ["chronos", "calendar"], ["calendar", "notes"]]) {
      await day.locator(`[data-review-step=${current}][aria-pressed=true]`).waitFor();
      if (current === "lists") {
        await day.getByText("Дело из бэклога", { exact: true }).waitFor();
        eq(await day.getByText("Отложенное дело", { exact: true }).count(), 0);
      }
      await day.getByRole("button", { name: "Пропустить этап" }).click();
      await day.locator(`[data-review-step=${next}][aria-pressed=true]`).waitFor();
    }
    await day.getByLabel("Что получилось и что изменить").fill("Дневная запись осталась в истории");
    await day.getByRole("button", { name: "Завершить день" }).click();
    await day.locator("#my-day-error").filter({ hasText: "Нет места для заметки" }).waitFor();
    eq(await day.getByLabel("Что получилось и что изменить").inputValue(), "Дневная запись осталась в истории");
    await dayPage.evaluate(() => { window.noteDiskFull = false; });
    await day.getByRole("button", { name: "Завершить день" }).click();
    await day.getByRole("heading", { name: "День завершён" }).waitFor();
    const attempts = await dayPage.evaluate(() => window.noteAttempts);
    assert(attempts.length >= 2, "ожидалась повторная попытка сохранить заметку");
    for (const basis of attempts) eq(basis, { phone: 7 });
    await day.getByText("1 из 2", { exact: true }).waitFor();
    await day.getByRole("button", { name: "На главную" }).click();
    await dayPage.evaluate(async () => {
      const { core, host, openApp } = window.__hubShell;
      const lists = host.apps.get("nine-lists");
      lists.manifest.permissions = { ...lists.manifest.permissions, metrics: true };
      await core.set("nine-lists", "metrics/reviews/2026-12-09", { v: 1, title: "Личные проверки", unit: "count", value: 4 });
      openApp("statistics");
    });
    const stats = dayPage.frameLocator('iframe[data-app="statistics"]');
    await stats.locator(".panel-choose").selectOption("main");
    await stats.locator(".extra-cards > summary").click();
    await stats.locator('.dashboard-card[data-card="goals"]').getByText(/66,67\s*%/).waitFor();
    await stats.locator(".panel-more summary").click();
    await stats.getByRole("button", { name: "+ Панель" }).click();
    const panel = stats.getByRole("dialog", { name: "Новая панель" });
    await panel.getByLabel("Название панели").fill("Учёба");
    await panel.getByLabel("Период", { exact: true }).selectOption("day");
    await panel.getByRole("button", { name: "Сохранить", exact: true }).click();
    await stats.getByRole("button", { name: "Добавить карточку" }).click();
    const edit = stats.getByRole("dialog", { name: "Новая карточка" });
    await edit.getByLabel("Источники и показатели").selectOption("goalRate");
    assert((await edit.getByLabel("Источники и показатели").innerText()).includes("Личные проверки"), "зарегистрированный показатель доступен в редакторе");
    await edit.getByText("Число", { exact: true }).click();
    await edit.getByLabel("Название", { exact: true }).fill("Мои цели");
    await edit.getByText("50 %", { exact: true }).waitFor();
    await edit.getByRole("button", { name: "Сохранить", exact: true }).click();
    const card = stats.locator(".dashboard-card").filter({ hasText: "Мои цели" });
    await card.getByText("50 %", { exact: true }).waitFor();
    await stats.locator(".panel-more summary").click();
    await stats.getByRole("button", { name: "Выгрузить панель" }).click();
    const exportDialog = stats.getByRole("dialog", { name: "Выгрузить статистику" });
    await exportDialog.getByLabel("Формат", { exact: true }).selectOption("xlsx");
    await exportDialog.getByLabel("Подтверждаю выгрузку открытого файла").check();
    const [download] = await Promise.all([dayPage.waitForEvent("download"), exportDialog.getByRole("button", { name: "Выгрузить", exact: true }).click()]);
    assert(download.suggestedFilename().endsWith(".xlsx"));
    const workbook = await readFile(await download.path());
    eq(workbook.subarray(0, 2).toString(), "PK");
    assert(workbook.includes(Buffer.from("xl/worksheets/sheet1.xml")) && workbook.includes(Buffer.from("<v>50</v>")));
    await stats.locator(".panel-more summary").click();
    await stats.getByRole("button", { name: "Выгрузить панель" }).click();
    await exportDialog.getByLabel("Формат", { exact: true }).selectOption("pdf");
    await exportDialog.getByLabel("Подтверждаю выгрузку открытого файла").check();
    const [pdf] = await Promise.all([dayPage.waitForEvent("download"), exportDialog.getByRole("button", { name: "Выгрузить", exact: true }).click()]);
    eq((await readFile(await pdf.path())).subarray(0, 8).toString(), "%PDF-1.4");
    const formulas = await stats.locator("body").evaluate(() => {
      const { parseFormula } = window.HubDashboardModel;
      let incompatible = false;
      try { parseFormula("minutes + completed"); } catch { incompatible = true; }
      return [parseFormula("(minutes / minutes) * 100").unit, incompatible];
    });
    eq(formulas, ["number", true]);
    const comparison = await stats.locator("body").evaluate(() => {
      const { comparison } = window.HubDashboardModel;
      const primary = { first: "2026-12-07", after: "2026-12-09" };
      const valid = comparison({ compare: "custom", compareFrom: "2026-12-07" }, primary);
      let acceptedPartialDay = false;
      try {
        comparison({ compare: "custom", compareFrom: "2026-12-08" }, primary);
        acceptedPartialDay = true;
      } catch (error) {
        if (!error.message.includes("завершённых дней")) throw error;
      }
      return [valid.through, acceptedPartialDay];
    });
    eq(comparison, ["2026-12-08", false]);
    await dayPage.reload();
    await dayPage.locator("#screen-today:not([hidden])").waitFor();
    await dayPage.evaluate(() => window.__hubShell.openApp("statistics"));
    await stats.getByLabel("Выбрать панель").selectOption({ label: "Учёба" });
    await stats.locator(".dashboard-card").filter({ hasText: "Мои цели" }).getByText("50 %", { exact: true }).waitFor();
    assert(await stats.locator("body").evaluate(body => body.scrollWidth <= body.clientWidth));
  } finally { await dayPage.close(); }
});

await test("Статистика: пересечения, фильтр в CSV, доли и границы сравнения", async () => {
  const box = await browser.newPage({ timezoneId:"Europe/Moscow", acceptDownloads:true });
  box.setDefaultTimeout(10000);
  try {
    await box.clock.setFixedTime(new Date("2026-12-10T12:00:00+03:00"));
    await box.addInitScript(() => {
      if (window === window.top) {
        localStorage.setItem("hubdev-keys","statistics");
        localStorage.setItem("hubdev-device-entry","statistics");
      }
    });
    await box.goto(URL0);
    await box.locator("#screen-today:not([hidden])").waitFor();
    await box.evaluate(async () => {
      const {core,openApp}=window.__hubShell;
      for (const [id,name,start,end] of [["a","Проект","10:00","11:00"],["b","Учусь","10:30","11:30"]]) {
        await core.set("chronos","records/r-"+id,{id,name,startedAt:Date.parse("2026-12-08T"+start),endedAt:Date.parse("2026-12-08T"+end)});
      }
      await core.set("statistics","category-display/blocks",{priority:true});
      await core.set("calendar","events/planned",{title:"План",date:"2026-12-08",time:"10:00",endTime:"12:00"});
      const dayIndex=Date.parse("2026-12-08")/86400000;
      await core.set("repetition","localstorage/tb-log",[[dayIndex,"a",1],[dayIndex,"b",0],[dayIndex,"c",2]]);
      await core.set("repetition","localstorage/tb-records",[
        {id:"old",topics:["Старая тема"],questions:[{id:"a"}]},
        {id:"deleted",topics:["Удалена"],questions:[{id:"b"}]}]);
      await core.set("repetition","localstorage/tb-record%2Fr-old",{record:{id:"old",topics:["<История>","Город"],questions:[{id:"a"}]}});
      await core.set("repetition","localstorage/tb-record%2Fr-deleted",{deleted:true});
      await core.set("nine-lists","records/a",{id:"a",list:"backlog",created:"2026-12-03T19:00"});
      await core.set("nine-lists","records/b",{id:"b",list:"waiting",created:"2026-11-09T15:00"});
      await core.set("nine-lists","records/c",{id:"c",list:"done",created:"2026-12-05",completedAt:"2026-12-08"});
      await core.set("nine-lists","records/d",{id:"d",list:"backlog",created:"2026-12-05",trashedAt:Date.now()});
      await core.set("nine-lists","records/e",{id:"e",list:"done",created:"2026-11-26",completedAt:"2026-12-08"});
      await core.set("nine-lists","organization",{placements:{e:{list:"someday"}}});
      await core.set("nine-lists","records/f",{id:"f",list:"backlog",created:"2026-10-10",projectStep:{projectId:"g",stepId:"s"}});
      await core.set("nine-lists","project-steps/g/s",{id:"s",projectId:"g",completed:true,completedAt:"2026-12-09"});
      await core.set("statistics","dashboard-cards/overview/identity",{v:1,id:"identity",title:"Формула",
        metric:"formula",formula:"minutes * 1",chart:"number",period:"inherit"});
      await core.set("chronos","records/r-previous",{id:"previous",name:"Вчера",
        startedAt:Date.parse("2026-12-03T11:00"),endedAt:Date.parse("2026-12-03T17:00")});
      openApp("statistics");
    });
    const stats = box.frameLocator('iframe[data-app="statistics"]');
    const total = stats.locator('[data-analysis="days"] .an-summary strong');
    eq(await total.innerText(),"1 ч 30 мин");
    const formula = stats.locator('[data-card="identity"] .dashboard-comparison');
    eq(await formula.evaluate(el=>Array.from(el.querySelectorAll("dd"),dd=>dd.textContent)),["1 ч 30 мин","1 ч","+30 мин"]);
    await stats.locator('[data-filter="priority"]').click();
    eq(await total.innerText(),"30 мин");
    await stats.locator('[data-filter="share"]').click();
    assert((await stats.locator("[data-an-group]").first().innerText()).includes("100 %"));
    // A report refresh can replace the menu between opening it and selecting export.
    const exportPanel = async () => {
      const menu = stats.locator(".panel-more");
      const button = menu.getByRole("button", { name: "Выгрузить панель", exact: true });
      await waitFor(async () => {
        if (!await menu.evaluate(el => el.open)) await menu.locator("summary").click();
        return button.isVisible();
      }, 10000, "открытие меню выгрузки панели");
      await button.press("Enter");
    };
    await exportPanel();
    const dialog=stats.locator("dialog[open]");
    await dialog.locator("select").selectOption("csv");
    await dialog.locator("input[type=checkbox]").check();
    const [download]=await Promise.all([box.waitForEvent("download"),dialog.locator("button[type=submit]").click()]);
    const csv=await readFile(await download.path(),"utf8");
    assert(csv.includes('"2026-12-08","30","мин","Выбранный","Приоритет"'));
    const values=await stats.locator("body").evaluate(async () => {
      const M=window.HubDashboardModel, span=M.range({period:"week"});
      const dates=M.dates(span);
      const data={records:await hub.stats.activity(),categories:new Map(),categoryFor:name=>name,
        priorityCategories:new Set(["Учусь"]),report:{
          reviews:[{date:dates[5],remembered:1,graded:1},{date:dates[6],remembered:0,graded:9}],
          goals:dates.slice(-2).map(date=>({date,total:1,done:1})),
          studyDays:dates.map((date,i)=>({date,minutes:i===0?60:null}))
        }};
      const run=(metric,trend)=>M.series({metric,chart:"line",group:"day",trend},data,span);
      const answer=run("remembered","avg7"),priority=run("priorityMinutes").value;
      data.priorityCategories.clear();
      return [answer.value,answer.points.at(-1).trend,run("goalRate","cumulative").points.at(-1).value,
        run("studyAverage").value,priority,run("priorityMinutes").value,M.format(-30,"time")];
    });
    eq(values,[10,10,100,60,30,null,"−30 мин"]);
    const edge = await stats.locator("body").evaluate(() => {
      const M = window.HubDashboardModel, now = new Date("2026-12-10T00:30:00+03:00");
      const cutoff = M.cutoff("2026-12-09",now);
      const data = { records:[{id:"night",name:"Работа",startedAt:Date.parse("2026-12-08T23:30"),
        endedAt:Date.parse("2026-12-09T01:00")}],categories:new Map(),categoryFor:()=>"",report:{} };
      const span = M.range({period:"recent",recent:2,anchor:"2026-12-09"});
      const run = metric => M.series({metric},data,span,cutoff);
      return [M.range({period:"day",utc:true},now).first,run("minutes").daily.map(row=>row.value),
        run("duration").value,M.timeOnly({metric:"formula",formula:"minutes - plannedTime"})];
    });
    eq(edge,["2026-12-09",[30,30],null,false]);
    eq(await stats.locator(".an-marker").count(),7);
    eq(await stats.locator(".panel-tabs button").allTextContents(),["Обзор","Дела и записи","Учёба"]);
    await stats.locator('[data-filter="plan"]').click();
    assert((await stats.locator('[data-analysis="days"]').innerText()).includes("−30 мин"));
    await stats.locator('[data-an-day="2026-12-08"]').first().click();
    await stats.locator(".an-detail").getByText("В календаре · 2 ч").waitFor();
    await stats.locator(".an-close").click();
    const panel=async id=>{
      if (["main","time-report"].includes(id)) await stats.locator(".panel-more summary").click();
      await stats.locator(`[data-dashboard-panel="${id}"]`).click();
      await stats.locator(`[data-panel="${id}"] .pair-values`).waitFor();
      eq(await stats.locator(".pair > .dashboard-card[data-analysis]").count(),4);
      eq(await stats.locator(".extra-cards[open]").count(),0);
    };
    await panel("main");
    await stats.locator('[data-topic="focus"]').click();
    eq(await stats.locator(".pair-values b").allTextContents(),["7 ч 30 мин","30 мин"]);
    await stats.locator(".extra-cards > summary").click();
    await stats.locator('[data-card-filter="charts"]').click();
    eq(await stats.locator('.dashboard-card[data-kind="number"]:visible').count(),0);
    await panel("time-report");
    await stats.locator('[data-dashboard-period="week"]').click();
    await stats.locator('.pair-chart button[data-bucket="6"]:last-child').waitFor();
    eq(await stats.locator(".pair-values b").allTextContents(),["2 ч","1 ч 30 мин"]);
    assert((await stats.locator(".pair [data-analysis=paired] .an-caption").innerText()).includes("−30 мин"));
    await stats.locator('[data-dashboard-period="year"]').click();
    await stats.locator('.pair-chart button[data-bucket="13"]').waitFor();
    await stats.locator('.pair-chart button[data-bucket="0"]').click();
    await stats.locator('[data-topic="reset"]').waitFor();
    await stats.locator('.pair-chart button[data-bucket="0"]').click();
    await stats.locator('.pair-chart button[data-bucket="0"]').click();
    await stats.locator('.pair [data-dashboard-source="calendar"]').waitFor();
    await panel("inbox-report");
    eq(await stats.locator(".brief-values dd:first-of-type").allTextContents(),["1","2","3","—"]);
    eq(await stats.locator(".brief-rows b").allTextContents(),["1","1","0","1"]);
    await stats.locator(".brief-rank").getByText("Список",{exact:true}).click();
    eq(await stats.locator(".brief-rows b").allTextContents(),["1","0","1","1"]);
    await stats.locator('[data-topic="speed"]').click();
    eq(await stats.locator(".pair-values b").allTextContents(),["0","0"]);
    await stats.locator('[data-topic="notes"]').click();
    eq(await stats.locator(".pair-values b").allTextContents(),["0","0"]);
    await panel("study-report");
    eq(await stats.locator(".brief-rows .brief-row > span:first-child").allTextContents(),["<История>","Без темы"]);
    eq(await stats.locator(".brief-values dd:first-of-type").allTextContents(),["30 мин","3","50 %","30 мин"]);
    eq(await stats.locator(".pair .an-scroll").isVisible(),false);
    await stats.locator(".brief-story button").click();
    await stats.locator('.pair .an-scroll [data-bucket="4"]').click();
    eq(await stats.locator('.pair-chart [aria-pressed="true"]').getAttribute("data-bucket"),"4");
    await stats.locator('[data-topic="reset"]').click();
    eq(await stats.locator(".pair-values b").allTextContents(),["1","1"]);
    eq(await stats.locator(".pair-chart [data-bucket='4'] b").innerText(),"2");
    await exportPanel();
    await dialog.locator("select").selectOption("csv");
    await dialog.locator("input[type=checkbox]").check();
    const [file]=await Promise.all([box.waitForEvent("download"),dialog.locator("button[type=submit]").click()]);
    const paired=await readFile(await file.path(),"utf8");
    assert(paired.includes('"Повторение · Помню","2026-12-04","2026-12-10","2026-12-08","2026-12-08","1"'));
    await stats.locator('[data-screen="overview"]').click();
    await stats.locator("#stats-total:text-is('1 ч 30 мин')").waitFor();
    await stats.locator('[data-report-filter="time"]').click();
    await stats.locator('[data-ledger-sort="2"]').click();
    eq(await stats.locator("#daily-ledger tbody button").first().getAttribute("data-date"),"2026-12-08");
    await stats.locator("#daily-ledger tbody button").first().click();
    await stats.locator('#daily-ledger tbody tr:only-child').waitFor();
  } finally { await box.close(); }
});

await test("Сегодня и Статистика: актуальный Хронос, сравнение дня, перетаскивание и отчёты", async () => {
  const box = await browser.newPage({ viewport: { width: 1366, height: 860 }, timezoneId: "Europe/Moscow" });
  box.setDefaultTimeout(10_000);
  try {
    await box.clock.setFixedTime(new Date("2026-12-10T12:00:00+03:00"));
    await box.addInitScript(() => {
      if (window !== window.top) return;
      localStorage.setItem("hubdev-keys", "stats-test");
      localStorage.setItem("hubdev-device-entry", "stats-test");
    });
    await box.goto(URL0);
    await box.locator("#screen-today:not([hidden])").waitFor();
    await box.evaluate(async () => {
      const { state, core, host } = window.__hubShell;
      for (const [id, name, start, end] of [
        ["current", "Актуальное занятие", "2026-12-10T10:00:00+03:00", null],
        ["previous", "Вчерашнее занятие", "2026-12-09T11:00:00+03:00", "2026-12-09T17:00:00+03:00"],
      ]) await core.set("chronos", "records/r-" + id, { id, name, startedAt: +new Date(start), endedAt: end && +new Date(end), timer: true });
      await core.set("hub", "cards/chronos", { main: "Старая карточка Хроноса" });
      const moved = await state.add("Старая запись с другого устройства");
      await state.saveItem(moved);
      const key = "inbox-metrics/move/from-phone";
      await core.set("hub", key, { itemId: moved.id, movedAt: new Date().toISOString() });
      await state.loadChanges([key], () => true);
      if (state.visibleItems().length) throw Error("Обработанная мысль осталась видимой");
      host.activityChanged(["records/r-current"]);
    });
    const expander = box.locator('[data-act="expand-apps"]');
    eq(await expander.getAttribute("aria-expanded"), "false");
    await expander.click();
    await box.locator('[data-card="chronos"]').getByText("Актуальное занятие", { exact: true }).waitFor();
    eq(await box.locator('iframe[data-app="chronos"]').count(), 0, "карточка обновляется без открытия Хроноса");
    await box.reload();
    await box.locator('[data-card="chronos"]').getByText("Актуальное занятие", { exact: true }).waitFor();
    await box.evaluate(() => window.__hubShell.openApp("statistics"));
    const stats = box.frameLocator('iframe[data-app="statistics"]');
    await stats.locator('[data-analysis="days"] .an-bars').waitFor();
    await stats.locator(".panel-more summary").click();
    await stats.getByRole("button",{name:"Общая",exact:true}).click();
    await stats.locator(".extra-cards > summary").click();
    await stats.getByRole("button", { name: "День", exact: true }).click();
    await stats.getByRole("button", { name: "Сравнить с…" }).click();
    const compare = stats.getByRole("dialog", { name: "Сравнение периодов" });
    await compare.getByLabel("Сравнить с").selectOption("previous");
    await compare.getByRole("button", { name: "Сохранить", exact: true }).click();
    const time = stats.locator('[data-card="time"]');
    const comparison = time.locator(".dashboard-comparison");
    await comparison.getByText("Последний день до 12:00 в обоих периодах").waitFor();
    eq(await comparison.locator("dd").allTextContents(), ["2 ч", "1 ч", "+1 ч"]);
    const goals = stats.locator('[data-card="goals"]');
    await time.scrollIntoViewIfNeeded();
    const a = await time.locator(".dashboard-grip").boundingBox(), b = await goals.locator("h2").boundingBox();
    await box.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
    await box.mouse.down();
    await box.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
    await box.mouse.up();
    await stats.locator('.dashboard-card:nth-child(3)[data-card="time"]').waitFor();
    await box.screenshot({ path: join(out, "statistics-comparison.png"), animations: "disabled" });
    await stats.getByRole("button", { name: "Отчёты", exact: true }).click();
    await stats.getByRole("heading", { name: "Время по категориям" }).waitFor();
    await box.screenshot({ path: join(out, "statistics-reports.png"), animations: "disabled" });
    await stats.getByRole("button", { name: "Записи и Корзина", exact: true }).click();
    await stats.getByRole("heading", { name: "Разбор Корзины" }).waitFor();
    await stats.getByRole("heading", { name: "Время по категориям" }).waitFor({ state: "hidden" });
    await stats.getByRole("button", { name: "Категории", exact: true }).click();
    await box.frameLocator('iframe[data-app="chronos"]').getByRole("dialog", { name: /Категории/ }).waitFor();
  } finally { await box.close(); }
});

await test("тема: «Туман» перекрашивает хаб и приложение", async () => {
  await page.evaluate(() => window.__hubShell.go("settings"));
  await page.waitForSelector("#settings:not([hidden]) .hub-themes");
  assert(await page.locator("#settings-themes").evaluate(section => {
    const cards = section.querySelector(".hub-themes").getBoundingClientRect();
    const button = section.querySelector('[data-act="theme-copy"]').getBoundingClientRect();
    return button.top - cards.bottom >= 8;
  }), "между карточками тем и кнопкой есть отступ");
  await page.waitForTimeout(300);
  await shot("06-settings");
  await page.click('[data-theme-id="mist"]');
  await waitFor(() => page.evaluate(() => document.documentElement.dataset.theme === "light"), 2000, "тема хаба");
  await waitFor(async () => (await appFrame().evaluate(() => document.documentElement.dataset.theme)) === "light", 3000, "тема приложения");
  await page.keyboard.press("Alt+1");
  await page.waitForTimeout(300);
  await shot("07-app-mist");
  await page.evaluate(() => window.__hubShell.go("today"));
  await shot("08-today-mist");
  await page.evaluate(() => window.__hubShell.state.setLocal("theme", "forest"));
});

await test("Ctrl+L запирает: приложения закрыты, данные недоступны; вход ключом восстановления", async () => {
  await page.keyboard.press("Alt+1");
  await page.waitForTimeout(300);
  await page.keyboard.press("Control+l");
  await page.waitForSelector(".hub-lock");
  eq(page.frames().length, 1, "песочниц приложений не осталось");
  eq(await page.evaluate(() => window.__hubShell.state.items.length), 0, "корзина выгружена из памяти");
  await page.keyboard.press("Enter");
  await page.fill(".hub-lock__form input", "неверно"); await page.keyboard.press("Enter");
  await page.click("[data-act=recover]");
  await page.fill("#rc-code", "7kq2 m9xd r4tw hc8p 3vnj 6ybf q2ms w9ea");
  await page.fill("#rc-p1", "новый пароль хаба"); await page.fill("#rc-p2", "новый пароль хаба");
  await page.keyboard.press("Enter");
  await page.waitForSelector("#screen-today:not([hidden])");
  await page.keyboard.press("Control+l");
  await page.waitForSelector(".hub-lock");
  await page.keyboard.press("Enter");
  await page.fill(".hub-lock__form input", "новый пароль хаба"); await page.keyboard.press("Enter");
  await page.waitForSelector("#screen-today:not([hidden])");
});

await test("телефон 390×844: нижняя панель, «Приложения», приложение с «назад»", async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => window.__hubShell.go("today"));
  await page.waitForSelector("#navbar .hub-navbar__item[aria-current=page]");
  await page.waitForSelector(".hub-capture--phone", { state: "visible", timeout: 3000 });
  await page.evaluate(() => window.__hubShell.state.add("мысль с телефона"));
  await page.waitForTimeout(300);
  await shot("11-phone-today");
  await page.click('#navbar [data-go="apps"]');
  await page.waitForSelector("#screen-apps:not([hidden]) .shell-app-tile");
  await shot("12-phone-apps");
  await page.click(".shell-app-tile");
  await page.waitForSelector("#screen-shell:not([hidden])");
  assert(await page.locator("#navbar").isHidden(), "в приложении панель прячется");
  eq((await text("#appbar-title")).trim(), "Повторение", "заголовок приложения");
  await page.waitForTimeout(400);
  await shot("13-phone-app");
  await page.goBack();
  await page.waitForSelector("#screen-apps:not([hidden])");
  await page.click('#navbar [data-go="triage"]');
  await page.waitForSelector(".hub-triage__item");
  await shot("14-phone-triage");
  await page.click('[data-tri="snooze"]');
  await page.waitForTimeout(300);
  await shot("15-phone-snooze");
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1366, height: 860 });
});

await test("календарь (написан по APP_SPEC.md): разбор даты, приём из корзины, карточка", async () => {
  await page.evaluate(() => window.__hubShell.openApp("calendar"));
  await page.waitForTimeout(500);
  const fr = page.frames().filter(f => f.url() === "about:srcdoc");
  let calFrame = null;
  for (const f of fr) if (await f.evaluate(() => !!window.__calendar).catch(() => false)) calFrame = f;
  assert(calFrame, "календарь открыт");
  const base = "2026-11-20T12:00:00";
  const parsed = await calFrame.evaluate(b => [
    "завтра в 16:00 консультация", "25 ноября доклад", "купить 5 яблок", "в пятницу встреча в 9", "12.01 экзамен #учёба", "сегодня в 18.30 ужин",
  ].map(t => window.__calendar.parseText(t, new Date(b))), base);
  eq(parsed, [
    { title: "Консультация", date: "2026-11-21", time: "16:00" },
    { title: "Доклад", date: "2026-11-25", time: "" },
    { title: "Купить 5 яблок", date: null, time: "" },
    { title: "Встреча", date: "2026-11-27", time: "09:00" },
    { title: "Экзамен", date: "2027-01-12", time: "" },
    { title: "Ужин", date: "2026-11-20", time: "18:30" },
  ], "разбор дат");
  // из корзины: «завтра в 16:00 консультация» → цифра календаря в разборе
  await page.evaluate(() => window.__hubShell.state.add("завтра в 16:00 консультация"));
  await page.evaluate(() => window.__hubShell.go("triage"));
  await page.waitForSelector(".hub-target");
  const targets = await page.locator(".hub-target__name").allInnerTexts();
  const n = targets.indexOf("Календарь") + 1;
  assert(n > 0, `плитка календаря есть: ${targets}`);
  while (!(await text(".hub-triage__text")).includes("консультация")) await page.keyboard.press("ArrowRight");
  await page.keyboard.press(String(n));
  await waitFor(() => calFrame.evaluate(() => [...document.querySelectorAll("#day-list .hub-row__title, #undated .hub-row__title")].some(e => e.textContent === "Консультация")), 9000, "событие в календаре");
  await waitFor(async () => /завтра — консультация в 16:00/.test((await page.evaluate(() => (window.__hubShell.state.cards.calendar || {}).note)) || ""), 4000, "карточка календаря");
  await page.evaluate(() => window.__hubShell.openApp("calendar"));
  await page.waitForTimeout(400);
  await shot("18-calendar");
});

await test("расписание: предпросмотр ответа ИИ, шкала времени, мобильная лента и отмена импорта", async () => {
  await page.evaluate(() => window.__hubShell.openApp("calendar"));
  const cal = page.frameLocator("iframe[data-app=calendar]");
  await cal.getByRole("button", { name: "События", exact: true }).click();
  const date = await cal.locator("#day-picker button[aria-pressed=true]").getAttribute("data-date");
  await cal.getByRole("button", { name: "Импорт", exact: true }).click();
  await cal.locator("#import-context summary").click();
  await cal.locator("#import-context-list label").filter({ hasText: "Консультация" }).locator("input").check();
  await cal.getByRole("button", { name: "Скопировать промпт" }).click();
  assert((await cal.locator("#prompt-text").inputValue()).includes("Консультация"), "в запросе есть выбранное событие из Корзины");
  const timeZone = await cal.locator("#import-zone").innerText().then(s => s.split(" · ")[1]);
  const first = { title: "Новый семинар", date, time: "09:00", endTime: "12:00", category: "study", reminder: { kind: "normal", minutes: 30 } };
  const second = { title: "Сдать отчёт", date, time: "10:30", endTime: "11:00", reminder: { kind: "alarm", minutes: 5 } };
  const answer = { version: 1, timeZone, events: [first, second, first, { title: "Уточнить дату", time: "11:00" }] };
  await cal.locator("#import-text").fill(JSON.stringify(answer));
  await cal.getByRole("button", { name: "Предпросмотр" }).click();
  eq(await cal.locator("#import-results input:disabled").count(), 2, "дубль и событие без даты исключены");
  assert((await cal.locator("#import-results").innerText()).includes("Пересечение по времени"), "предпросмотр предупреждает о пересечении");
  assert(await cal.getByRole("button", { name: "Добавить выбранное" }).isDisabled(), "ошибка блокирует весь импорт");
  answer.events.pop();
  const reply = "\uFEFFГотовое расписание:\r\n\r\n```JSON\r\n" + JSON.stringify(answer) + "\r\n```\r\nСчастливого дня";
  await cal.locator("#import-text").fill(reply);
  await cal.getByRole("button", { name: "Предпросмотр" }).click();
  const checked = await cal.locator("#import-results").innerText();
  await cal.locator("#import-file").setInputFiles({ name: "schedule.txt", mimeType: "text/plain", buffer: Buffer.from(reply) });
  await cal.locator("#import-results input:checked").last().waitFor();
  eq(await cal.locator("#import-results").innerText(), checked, "файл и вставка дают одинаковый предпросмотр");
  await cal.getByRole("button", { name: "Добавить выбранное" }).click();
  await cal.getByText(/Сохранено: 2/).waitFor();
  await cal.getByRole("button", { name: "Закрыть", exact: true }).click();
  await cal.locator("#week-view:not([hidden])").waitFor();
  const firstBlock = cal.locator(".week-event").filter({ hasText: "Новый семинар" });
  const secondBlock = cal.locator(".week-event").filter({ hasText: "Сдать отчёт" });
  const [a, b] = await Promise.all([firstBlock.boundingBox(), secondBlock.boundingBox()]);
  eq(Math.round(a.height / b.height), 6, "длина карточки совпадает с длительностью события");
  assert(b.x > a.x && b.y > a.y, "пересекающиеся события стоят рядом в нужных часах");
  await shot("18a-calendar-week");

  await page.setViewportSize({ width: 390, height: 844 });
  try {
    await cal.locator("#day-view:not([hidden])").waitFor();
    assert((await cal.locator("#day-list").innerText()).includes("Будильник"), "в ленте отмечен будильник");
    await shot("18b-calendar-day");
    await cal.getByRole("button", { name: "Импорт", exact: true }).click();
    await cal.getByRole("button", { name: "Отменить последний импорт" }).click();
    await cal.getByText(/Отменено: 2/).waitFor();
    await cal.locator("#import-text").fill(reply);
    await cal.getByRole("button", { name: "Предпросмотр" }).click();
    const mobilePreview = await cal.locator("#import-results").innerText();
    await cal.locator("#import-file").setInputFiles({ name: "schedule.txt", mimeType: "text/plain", buffer: Buffer.from(reply) });
    await cal.locator("#import-results input:checked").last().waitFor();
    eq(await cal.locator("#import-results").innerText(), mobilePreview, "в мобильной раскладке файл и вставка совпадают");
    await cal.getByRole("button", { name: "Закрыть", exact: true }).click();
    assert(!(await cal.locator("#day-list").innerText()).includes("Новый семинар"), "добавленные события удалены");
    assert((await cal.locator("#day-list").innerText()).includes("Консультация"), "прежнее событие сохранено");
  } finally { await page.setViewportSize({ width: 1366, height: 860 }); }
});

await test("своя тема из фото: основа и вуаль считаются, тема применяется и удаляется", async () => {
  await page.evaluate(() => window.__hubShell.go("settings"));
  await page.click('[data-act="theme-new"]');
  await page.setInputFiles("#te-file", join(root, "design-system", "themes", "mist", "photo.jpg"));
  await page.waitForSelector("#te-remove-photo");
  const hint = await text("dialog[open] .hub-hint");
  assert(/основа: светлая/.test(hint), `светлое фото — светлая основа: ${hint}`);
  await page.fill("#te-name", "Мой туман");
  await page.click('[data-accent="sea"]');
  await page.waitForTimeout(200);
  await shot("16-theme-editor");
  await page.locator("#te-save:not([disabled])").press("Enter");
  await waitFor(() => page.evaluate(() => window.__hubShell.state.themes.length === 1 && window.__hubShell.state.local.theme === window.__hubShell.state.themes[0].id), 10000, "тема сохранена и выбрана");
  const r = await page.evaluate(() => ({ base: document.documentElement.dataset.theme, photo: document.documentElement.style.getPropertyValue("--hub-photo"), accent: document.documentElement.style.getPropertyValue("--accent") }));
  eq([r.base, r.photo.startsWith("url('blob:"), r.accent], ["light", true, "#1d5f8a"], "тема применена");
  eq(await appFrame().evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--accent").trim()), "#1d5f8a", "акцент дошёл до приложения");
  await page.waitForTimeout(300);
  await shot("17-custom-theme");
  // правка своей темы: приветствие с именем и шрифт; фото остаётся прежним
  await page.click("[data-theme-edit]");
  await page.waitForSelector("#te-save:not([disabled])");
  await page.fill("#te-greet", "Привет, {name}");
  await page.selectOption("#te-font", "manrope");
  await page.locator("#te-save:not([disabled])").press("Enter");
  await waitFor(() => page.evaluate(() => window.__hubShell.state.themes[0].greeting === "Привет, {name}"), 4000, "правка сохранена");
  eq(await page.evaluate(() => window.__hubShell.state.themes.length), 1, "правка не создаёт новую тему");
  eq(await page.evaluate(() => document.documentElement.style.getPropertyValue("--font-heading")), "var(--font-body)", "шрифт крупного текста");
  await page.evaluate(() => window.__hubShell.go("today"));
  eq(await text("#today-hello"), "Привет, Тест", "приветствие темы с именем");
  eq(await page.evaluate(() => localStorage.getItem("hub:greeting")), "Привет, {name}", "приветствие — и для экрана входа");
  await page.evaluate(() => window.__hubShell.go("settings"));
  await page.click("[data-theme-remove]");
  await waitFor(() => page.evaluate(() => window.__hubShell.state.themes.length === 0 && window.__hubShell.state.local.theme === "forest"), 4000, "тема удалена");
});

await test("имя и порядок приложений: перетаскивание и стрелки меняют Alt+1…9", async () => {
  await page.evaluate(() => window.__hubShell.go("settings"));
  await page.fill("#set-name", "Аня");
  await page.locator("#set-name").dispatchEvent("change");
  eq(await page.evaluate(() => window.__hubShell.state.settings.name), "Аня", "имя в общих настройках");
  eq(await page.evaluate(() => localStorage.getItem("hub:name")), "Аня", "копия для экрана входа");
  const before = await page.locator("#settings .hub-row__title").allInnerTexts();
  const cal = before.indexOf("Календарь");
  assert(cal > 0, `календарь не первый: ${before}`);
  const appRows = page.locator("#settings-app-order [data-settings-app]");
  await appRows.filter({ hasText: "Календарь" }).locator(".shell-app-grip").dragTo(appRows.first());
  eq((await page.locator("#settings .hub-row__title").allInnerTexts())[0], "Календарь", "календарь — первым");
  await page.click('[data-app-move="calendar"][data-d="1"]');
  await page.click('[data-app-move="calendar"][data-d="-1"]');
  eq(await page.evaluate(() => [...document.querySelectorAll(".hub-rail__item[data-open]")].map(b => b.dataset.open)[0]), "calendar", "и в боковой панели");
  await page.keyboard.press("Alt+1");
  await waitFor(() => page.evaluate(() => document.querySelector("#appbar-title").textContent === "Календарь"), 4000, "Alt+1 — календарь");
  await page.evaluate(() => window.__hubShell.state.setSetting("appOrder", []));
  await page.evaluate(() => window.__hubShell.go("today"));
  assert((await text("#today-hello")).includes("Аня"), "приветствие с новым именем");
});

await test("Ctrl+K: приложение, раскладка, запись и «в корзину как мысль»", async () => {
  await page.evaluate(() => window.__hubShell.go("today"));
  await page.keyboard.press("Control+k");
  await page.waitForSelector("dialog.hub-command[open] #cmd-q");
  assert((await page.locator("#cmd-list .hub-menu__label").allInnerTexts()).some(t => /Команды/i.test(t)), "пустой запрос — команды");
  await page.keyboard.type("кален");
  eq(await text("#cmd-list .is-active"), "Календарь\nприложение", "первым — приложение");
  await page.keyboard.press("Enter");
  await waitFor(() => page.evaluate(() => document.documentElement.dataset.view === "app" && document.querySelector("#appbar-title").textContent === "Календарь" && !document.querySelector("dialog.hub-command")), 4000, "открыт календарь");
  await page.keyboard.press("Control+k");
  await page.waitForSelector("dialog.hub-command[open] #cmd-q");
  await page.keyboard.type("gjdnjhtybt");   // «повторение» в английской раскладке
  await page.waitForSelector('[data-cmd="alt"]');
  assert((await text('[data-cmd="alt"]')).includes("повторение"), "предложен исправленный запрос");
  await shot("19-command-layout");
  await page.keyboard.press("Enter");
  eq(await page.inputValue("#cmd-q"), "повторение", "запрос исправлен");
  await page.keyboard.press("Escape");
  await page.waitForSelector("dialog.hub-command", { state: "detached" });
  await page.evaluate(() => window.__hubShell.state.add("найти цитату Толстого о привычках #чтение"));
  await page.keyboard.press("Control+k");
  await page.waitForSelector("dialog.hub-command[open] #cmd-q");
  await page.keyboard.type("толст");
  await page.locator("#cmd-list [data-links]").first().waitFor();
  assert((await page.locator("#cmd-list .hub-menu__label").allInnerTexts()).some(t => /Записи/i.test(t)), "нашлась запись из корзины");
  await shot("19-command-search");
  await page.keyboard.press("Enter");
  await waitFor(async () => (await page.evaluate(() => window.__hubShell && document.querySelector("#screen-triage:not([hidden]) .hub-triage__text")?.textContent || "")).includes("Толстого"), 4000, "открыта при разборе");
  await page.keyboard.press("Escape");
  const n0 = await page.evaluate(() => window.__hubShell.state.visibleItems().length);
  await page.keyboard.press("Control+k");
  await page.waitForSelector("dialog.hub-command[open] #cmd-q");
  await page.keyboard.type("купить батарейки");
  await page.keyboard.press("Control+Enter");
  await waitFor(() => page.evaluate(n => window.__hubShell.state.visibleItems().length === n + 1, n0), 3000, "мысль в корзине");
});

await test("мини-окно: мысль при запертом хабе попадает в корзину только после входа", async () => {
  const mini = await context.newPage();   // то же происхождение и localStorage, что у хаба
  await mini.setViewportSize({ width: 600, height: 132 });
  mini.on("pageerror", e => errors.push("мини: " + e.message));
  await mini.goto(URL0 + "mini.html");
  await mini.waitForSelector("#mini-input:focus");
  await mini.keyboard.type("позвонить в деканат #учёба");
  assert((await mini.locator("#mini-note").innerText()).includes("#учёба"), "метка видна в подсказке");
  await mini.screenshot({ path: join(out, "20-mini.png") });
  const chooser = mini.waitForEvent("filechooser");
  await mini.getByRole("button", { name: "Прикрепить файлы" }).click();
  await (await chooser).setFiles({ name: "деканат.txt", mimeType: "text/plain", buffer: Buffer.from("123") });
  assert((await mini.locator("#mini-note").innerText()).includes("деканат.txt"), "файл выбран через кнопку с плюсом");
  await mini.locator("#mini-input").focus();
  await mini.keyboard.press("Enter");
  await mini.waitForSelector("#mini-note.is-ok");
  assert((await mini.locator("#mini-note").innerText()).includes("после входа"), "заперто до входа");
  eq(await mini.inputValue("#mini-input"), "", "строка очищена");
  await mini.close();
  const has = () => page.evaluate(() => window.__hubShell.state.items.some(i => i.text.startsWith("позвонить в деканат")));
  assert(!(await has()), "до входа в корзине нет");
  await page.evaluate(() => { window.__hubShell.lockNow(); });   // вход ждёт пароля — не дожидаться
  await page.waitForSelector(".hub-lock");
  assert((await page.locator(".hub-lock").innerText()).includes("Аня"), "экран входа знает имя");
  await page.keyboard.press("x");
  await page.waitForSelector(".hub-lock__form:not([hidden])");
  await page.fill(".hub-lock__form input", "новый пароль хаба");
  await page.keyboard.press("Enter");
  await page.waitForSelector("#screen-today:not([hidden])");
  assert(await has(), "после входа — в корзине");
  const item = await page.evaluate(() => window.__hubShell.state.items.find(i => i.text.startsWith("позвонить в деканат")));
  eq(item.tags, ["учёба"], "метка сохранилась");
  eq(item.attachments[0].name, "деканат.txt");
  assert(item.createdWhileLocked, "помечено ядром");
  eq(await page.evaluate(async id => {
    const { state } = window.__hubShell;
    await state.confirmCapture(id);
    return (await state.readAttachments(state.items.find(entry => entry.id === id)))[0].text();
  }, item.id), "123");
});

await test("на «Сегодня» открывается вся карточка, а неизменившаяся карточка сохраняется", async () => {
  await page.locator('[data-act="expand-apps"]').click();
  const card = page.locator('[data-card="repetition"]');
  assert(await card.evaluate(el => {
    window.__hubShell.state.changed("inbox");
    return el === document.querySelector('[data-card="repetition"]');
  }), "соседняя карточка не перерисовалась");
  await card.click({ position: { x: 60, y: 55 } });
  await page.waitForSelector('iframe[data-app="repetition"]:visible');
  await page.evaluate(() => window.__hubShell.go("today"));
  await page.locator('[data-card="inbox"]').click({ position: { x: 60, y: 55 } });
  await page.waitForSelector("#screen-triage:visible");
  await page.evaluate(() => window.__hubShell.go("today"));
});

await test("запросы для нейросети и APP_SPEC.md доступны из настроек", async () => {
  await page.evaluate(() => window.__hubShell.go("settings"));
  for (const [kind, name, expected] of [
    ["app", "Как создать приложение с нейросетью", "manifest.json"],
    ["theme", "Как создать тему с нейросетью", "theme.json"],
  ]) {
    await page.getByText(name, { exact: true }).click();
    await page.locator(`[data-act="ai-${kind}"]`).click();
    const prompt = page.getByRole("textbox", { name: "Текст запроса" });
    assert((await prompt.inputValue()).includes(expected), "в запросе есть формат пакета");
    await page.getByRole("button", { name: "Закрыть", exact: true }).click();
  }
  const download = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("link", { name: "Скачать APP_SPEC.md" }).click(),
  ]);
  eq(download[0].suggestedFilename(), "APP_SPEC.md", "спецификация скачивается из интерфейса");
});

await test("тему можно настроить и сохранить без фото", async () => {
  await page.click('[data-act="theme-new"]');
  await page.fill("#te-name", "Свой фон");
  await page.fill("#te-bg", "#222244");
  await page.fill("#te-color", "#d9bfff");
  await page.locator("#te-opacity").evaluate(el => {
    el.value = "75";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.locator("#te-save:not([disabled])").press("Enter");
  await waitFor(() => page.evaluate(() => window.__hubShell.state.themes[0]?.name === "Свой фон"), 4000, "тема сохранена");
  const values = await page.evaluate(() => ["bg", "accent", "surface"].map(k => document.documentElement.style.getPropertyValue("--" + k)));
  eq(values, ["#222244", "#d9bfff", "rgba(14,22,18,0.75)"], "настройки темы применены");
});

await test("системное перетаскивание направляет заметку в «Повторение», ZIP-пакет — в установщик", async () => {
  const native = await browser.newPage();
  try {
    await native.addInitScript(() => {
      const events = {}, invoked = [];
      window.__dropTest = { events, invoked };
      window.__TAURI__ = {
        event: { listen: async (name, cb) => { events[name] = cb; } },
        core: {
          convertFileSrc: () => location.origin + "/hubapp/",
          invoke: async (command, args) => {
            invoked.push(command);
            if (command === "hub_status") return { setupDone: true, unlocked: true, platform: "pc" };
            if (command === "sync_status") return { state: "off" };
            if (command === "data_dump") return { json: {}, blobs: {} };
            if (command === "apps_list") return [{ id: "repetition", source: "builtin", manifest: { name: "Повторение" } },
              { id:"knowledge",source:"builtin",manifest:{name:"Заметки"} }];
            if (command === "data_batch") return [];
            if (command === "data_dump_keys") return {json:{},blobs:{}};
            if (command === "read_dropped_notes") return [{parts:["Курс","Первая.md"],body:"Текст из каталога"}];
            if (command === "dropped_package") return args.path.endsWith("theme.zip");
            if (command === "read_dropped_file") return new TextEncoder().encode("# Теория из файла\nКонспект");
            if (command === "package_inspect") return { kind: "theme", name: "Новая тема", errors: [], warnings: [] };
          },
        },
      };
    });
    await native.goto(URL0);
    await native.waitForSelector("#screen-today:visible");
    await native.waitForFunction(() => window.__dropTest.events["tauri://drag-drop"]);
    await native.evaluate(() => {
      const area = document.querySelector("#capture-main").getBoundingClientRect();
      const position = { x: (area.left + 20) * devicePixelRatio, y: (area.top + 20) * devicePixelRatio };
      window.__dropTest.events["tauri://drag-drop"]({ payload: { paths: ["C:/notes/для-корзины.txt"], position } });
    });
    await native.locator("#capture-main").getByText("для-корзины.txt", { exact: true }).waitFor();
    assert(!(await native.evaluate(() => window.__dropTest.invoked.includes("package_inspect"))), "вложение не открывает установщик");
    const picked = await native.evaluate(async () => {
      const { pickFiles } = await import("/js/app-api.js");
      const files = pickFiles("Заметки", { multiple: true, paste: true });
      window.__dropTest.events["tauri://drag-drop"]({ payload: { paths: ["C:/notes/для-заметки.txt"] } });
      return (await files).map(file => file.name);
    });
    eq(picked, ["для-заметки.txt"], "системное перетаскивание передаёт файл открытому диалогу");
    await native.locator('[data-act="expand-apps"]').click();
    await native.locator('[data-card="repetition"]').click({ position: { x: 60, y: 55 } });
    await native.evaluate(() => {
      const frame = document.querySelector('iframe[data-app="repetition"]');
      const r = frame.getBoundingClientRect();
      const position = { x: (r.left + r.width / 2) * devicePixelRatio, y: (r.top + r.height / 2) * devicePixelRatio };
      window.__dropTest.position = position;
      const payload = { paths: ["C:/notes/theory.md"], position };
      window.__dropTest.events["tauri://drag-enter"]({ payload });
      window.__dropTest.events["tauri://drag-drop"]({ payload });
    });
    const text = await native.frameLocator('iframe[data-app="repetition"]').locator("#add-full").inputValue();
    assert(text.includes("Теория из файла"), "файл передан в «Готовые записи»");
    assert(!(await native.evaluate(() => window.__dropTest.invoked.includes("package_inspect"))), "заметка не открыла установщик");
    await native.evaluate(()=>window.__hubShell.openApp("knowledge"));
    const kb = native.frameLocator('iframe[data-app="knowledge"]');
    await kb.locator(".knowledge:not([inert])").waitFor();
    await native.evaluate(() => {
      const {events,position} = window.__dropTest;
      const payload = {paths:["C:/notes/Курс"],position};
      events["tauri://drag-enter"]({payload});
      events["tauri://drag-drop"]({payload});
    });
    await kb.locator("#note-list").getByText("Первая",{exact:true}).waitFor();
    assert(!(await native.evaluate(() => window.__dropTest.invoked.includes("package_inspect"))), "папка заметок не открыла установщик");
    await native.evaluate(() => {
      const { events, position } = window.__dropTest;
      events["tauri://drag-drop"]({ payload: { paths: ["C:/Downloads/theme.zip"], position } });
    });
    await native.getByRole("heading", { name: "Новая тема", exact: true }).waitFor();
  } finally { await native.close(); }
});

await test("настройки открывают DevTools и проверяют обновления через ядро", async () => {
  const native = await browser.newPage();
  try {
    await native.addInitScript(() => {
      window.__updateCalls = [];
      window.__TAURI__ = {
        event: { listen: async () => {} },
        core: {
          invoke: async command => {
            window.__updateCalls.push(command);
            if (command === "hub_status") return { setupDone: true, unlocked: true, platform: "pc" };
            if (command === "hub_info") return { updatesSupported: true, version: "0.1.3" };
            if (command === "sync_status") return { state: "off" };
            if (command === "data_dump") return { json: {}, blobs: {} };
            if (command === "apps_list") return [];
            if (command === "update_check") return { version: "0.1.10", size: 12 * 1048576 };
            if (command === "update_install") {
              if (window.__updateCalls.filter(c => c === command).length === 1) throw "Проверка установщика не прошла";
              return "permission";
            }
          },
        },
      };
    });
    await native.goto(URL0);
    await native.waitForSelector("#screen-today:visible");
    await native.evaluate(() => window.__hubShell.go("settings"));
    await native.getByRole("button", { name: "Открыть DevTools" }).click();
    assert(await native.evaluate(() => window.__updateCalls.includes("open_devtools")), "открытие DevTools передано ядру");
    await native.getByRole("button", { name: "Проверить обновления" }).click();
    const install = native.getByRole("button", { name: "Установить 0.1.10" });
    await install.click();
    await native.getByText("Проверка установщика не прошла").waitFor();
    assert(await install.isEnabled(), "после ошибки обновление можно повторить");
    await install.click();
    await native.getByText("Разрешите Хабу устанавливать приложения", { exact: false }).waitFor();
  } finally { await native.close(); }
});

await test("«Сегодня» открывается, пока настройки синхронизации ждут ядро", async () => {
  const box = await browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    await box.addInitScript(() => {
      window.__startupCalls = [];
      window.__TAURI__ = {
        event: { listen: async () => {} },
        core: { invoke: async (command, args) => {
          window.__startupCalls.push([command, args?.ns]);
          if (command === "hub_status") return { setupDone: true, unlocked: true, platform: "phone" };
          if (command === "data_dump") return { json: {}, blobs: {} };
          if (command === "apps_list") return [{ id: "nine-lists", source: "builtin", manifest: { name: "9 списков", accepts: [{ type: "backlog" }] } }];
          if (command === "sync_status") return new Promise(resolve => { window.__finishSyncStatus = resolve; });
          if (command === "hub_info") return { version: "0.9.4" };
        } },
      };
    });
    await box.goto(URL0);
    await box.waitForSelector("#screen-today:visible", { timeout: 8000 });
    await box.waitForFunction(() => window.__finishSyncStatus);
    assert(await box.evaluate(() => !window.__startupCalls.some(([cmd, ns]) => cmd === "data_dump" && ns === "nine-lists")));
    await box.locator('#navbar [data-go="settings"]').click();
    await box.locator("#settings:visible").waitFor();
    await box.evaluate(() => window.__finishSyncStatus({ configured: false, device: "phone-test", folders: [] }));
  } finally { await box.close(); }
});

await test("окно 540×360 сохраняет кнопки Windows и обновляет Хаб одним нажатием", async () => {
  const native = await browser.newPage({ viewport: { width: 540, height: 360 } });
  try {
    await native.addInitScript(() => {
      window.__updates = [];
      window.__TAURI__ = {
        window: {},
        event: { listen: async () => {} },
        core: { invoke: async command => {
          if (command === "hub_status") return { setupDone: true, unlocked: false, platform: "pc" };
          if (command === "hub_info") return { version: "0.1.8", updatesSupported: true, updateMode: "windows" };
          if (command === "data_dump") return { json: { settings: { name: "Тест" } }, blobs: {} };
          if (command === "apps_list") return [];
          if (command === "open_data_dir") { window.__openedData = true; return; }
          if (command === "sync_status") return { configured: false };
          if (command === "update_check" || command === "update_install") {
            window.__updates.push(command);
            return command === "update_check" ? { version: "0.1.9", size: 1048576 } : "started";
          }
        } },
      };
    });
    await native.goto(URL0);
    await native.locator(".hub-lock").waitFor();
    await native.keyboard.press("Enter");
    const password = native.getByLabel("Пароль", { exact: true });
    await password.waitFor();
    const bounds = await password.boundingBox();
    assert(bounds.y > 36 && bounds.y + bounds.height < 360, "поле пароля помещается в начальном окне");
    assert(await native.getByRole("button", { name: "Развернуть" }).isVisible(), "доступно разворачивание");
    await password.fill("пароль хаба");
    await password.press("Enter");
    await native.locator('#navbar [data-go="settings"]').click();
    await native.locator("#settings-data").getByRole("button", { name: "Открыть папку" }).click();
    assert(await native.evaluate(() => window.__openedData), "узкое окно Windows сохраняет открытие папки данных");
    await native.getByRole("button", { name: "Обновить Хаб" }).click();
    await native.getByText("Устанавливаем обновление. Хаб откроется снова.", { exact: true }).waitFor();
    eq(await native.evaluate(() => window.__updates), ["update_check", "update_install"], "одно нажатие проверяет версию и запускает обновление");
  } finally { await native.close(); }
});

await test("настройки Android видны при скрытых панелях ПК, показывают причину ошибки и открывают сохранённую пару после пароля", async () => {
  const native = await browser.newPage({
    viewport: { width: 390, height: 740 }, isMobile: true, hasTouch: true, userAgent: "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36",
  });
  try {
    await native.addInitScript(() => {
      const events = {};
      const folder = { id: "notes", name: "Заметки", path: "/storage/emulated/0/Documents/Notes", started: true, mode: "two-way" };
      const status = { configured: true, kind: "drive", state: "error", message: "Доступ к Google Drive отозван",
        dataPath: "/data/user/0/com.hub/files/data", device: "phone-test", folders: [folder] };
      window.__syncTest = {
        checks: 0, copied: [], colors: [],
        status: update => events["hub://sync"]({ payload: { ...status, ...update } }),
      };
      Object.defineProperty(navigator, "clipboard", { value: { writeText: async value => window.__syncTest.copied.push(value) } });
      window.__TAURI__ = {
        event: { listen: async (name, listener) => { events[name] = listener; } },
        core: {
          invoke: async (command, args) => {
            if (command === "hub_status") return { setupDone: true, unlocked: true, platform: "phone" };
            if (command === "hub_info") return { version: "0.1.8", dataDir: "/data/user/0/com.hub/files/data" };
            if (command === "set_system_bar_color") window.__syncTest.colors.push(args.color);
            if (command === "sync_status") return status;
            if (command === "data_dump") return { json: { settings: { name: "Тест" }, "sync-folders/notes": folder }, blobs: {} };
            if (command === "apps_list") return [];
            if (command === "sync_saved_drive_client") {
              window.__syncTest.checks++;
              if (args.password !== "пароль хаба") throw "Неверный пароль";
              return { clientId: "saved-google-client", clientSecret: "fake-client-secret" };
            }
          },
        },
      };
    });
    await native.goto(URL0);
    const tab = native.locator('#navbar [data-go="settings"]');
    await tab.click();
    await native.locator("#set-name").waitFor();
    eq(await native.getByRole("heading", { name: "Клавиши", exact: true }).count(), 0, "раздел клавиш скрыт на Android");
    const checkLayout = () => native.evaluate(() => {
      const rect = id => document.getElementById(id).getBoundingClientRect();
      const root = document.documentElement;
      return root.dataset.top === "off" && rect("appbar").top === 0 && rect("appbar").height < 100
        && rect("settings").height > 150 && rect("settings").bottom <= rect("navbar").top
        && rect("navbar").bottom === innerHeight;
    });
    assert(await checkLayout(), "настройки занимают область между шапкой и нижней панелью");
    await native.evaluate(() => window.__hubShell.state.setLocal("theme", "mist"));
    await native.waitForFunction(() => window.__syncTest.colors.at(-1) === "#ece8e0");
    await native.setViewportSize({ width: 740, height: 342 });
    assert(await checkLayout(), "в альбомной ориентации у Android остаётся мобильная раскладка");
    await native.setViewportSize({ width: 390, height: 740 });
    const data = native.locator("#settings-data");
    await data.getByText("0.1.8", { exact: true }).waitFor();
    eq(await data.getByRole("button", { name: "Открыть папку" }).count(), 0);
    eq(await data.locator("[data-info=dataDir]").textContent(), "/data/user/0/com.hub/files/data");
    eq(await data.locator("[data-info=appsDir]").count(), 0);
    await data.getByRole("button", { name: "К настройкам синхронизации" }).click();
    await native.waitForFunction(() => {
      const area = document.querySelector("#settings").getBoundingClientRect();
      const section = document.querySelector("#sync").getBoundingClientRect();
      return section.top >= area.top - 2 && section.top < area.top + 60;
    });
    const state = native.locator("#sync-state");
    assert((await state.innerText()).includes("Доступ к Google Drive отозван"), "показана причина из ядра");
    await native.evaluate(() => window.__syncTest.status({
      state: "running", phase: "send", pending: 2, lastDownloaded: { at: Date.now(), count: 3 },
      lastReceived: { at: Date.now(), count: 1 }, peers: { "pc-test": { receivedSeq: 4, appliedSeq: 3, sentAt: Date.now() } },
    }));
    assert((await state.innerText()).includes("Отправка местных изменений"), "виден текущий этап");
    eq(await native.locator("#sync-pending").innerText(), "2 изменения", "видна очередь");
    const history = native.getByText("История обмена и устройство", { exact: true });
    await history.click();
    assert((await native.locator("#sync-received").innerText()).includes("3 изменения"), "видна последняя загрузка");
    assert((await native.locator("#sync-applied").innerText()).includes("1 изменение"), "видно последнее применение");
    await history.click();
    await native.evaluate(() => window.__syncTest.status({
      state: "running", phase: "receive", pending: 2, transfer: {
        journalsFound: 12, journalsDownloaded: 8, journalsApplied: 6,
        recordsDownloaded: 143, filesReceived: 3, recordsApplied: 127, recordsSent: 2, filesSent: 1, attachment: "books / covers/sample",
      },
    }));
    eq(await native.locator("[data-transfer-summary]").textContent(), "Пакеты из облака");
    eq(await native.locator(".shell-sync-counts dt").allTextContents(), ["Найдено", "Скачано", "Применено"]);
    eq(await native.locator(".shell-sync-counts dd").allTextContents(), ["12", "8", "6"]);
    const transfer = await native.locator("[data-transfer-records]").textContent();
    assert(transfer.includes("Записи · получено 140 · отправлено 1"));
    assert(transfer.includes("Вложения · ссылок получено 3 · отправлено 1"));
    const progress = await native.getByRole("progressbar", { name: "Применённые пакеты" }).evaluate(el => [el.value, el.max]);
    eq(progress, [6, 12]);
    await native.screenshot({ path: join(out, "sync-progress-mobile.png"), animations: "disabled" });
    for (const width of [320,360]) {
      await native.setViewportSize({width,height:740});
      assert(await native.locator("#sync").evaluate(el=>[el,...el.querySelectorAll(".shell-sync-counts,dt,dd")].every(node=>node.scrollWidth<=node.clientWidth+1)),"помещается статус на ширине "+width);
    }
    await native.setViewportSize({width:390,height:740});
    await native.evaluate(() => window.__syncTest.status({
      state: "running", phase: "send", peers: { "pc-test": { receivedSeq: 4, appliedSeq: 3 } },
    }));
    await history.click();
    const peers = await native.locator("#sync-peers").innerText();
    assert(peers.includes("получен журнал №4") && peers.includes("применён №3"), "видны оба номера журнала");
    await native.evaluate(() => window.__syncTest.status({
      state: "error", phase: "send", pending: 2, problem: { code: "timeout", message: "Drive не ответил вовремя" }, retryAt: Date.now() + 60000,
    }));
    assert((await state.innerText()).includes("Drive не ответил вовремя. Автоповтор после"), "видна причина и время повтора");
    assert((await native.locator("#sync-recovery").innerText()).includes("через минуту"));
    const pill = native.locator("#appbar-sync button");
    await pill.focus();
    await native.evaluate(() => window.__syncTest.status({
      state:"idle", lastSync:Date.now(), message:"", transfer:{journalsFound:3,journalsDownloaded:3,journalsApplied:2},
    }));
    assert(await pill.evaluate(el=>document.activeElement===el), "фокус остался на кнопке обмена");
    eq(await pill.getAttribute("data-state"),"pending");
    const spoken = await pill.getAttribute("aria-label");
    assert(spoken.includes(await state.innerText()) && spoken.includes(await pill.innerText()),"доступное имя включает обе версии статуса");
    assert((await state.innerText()).includes("ждёт применения"));
    assert((await native.locator("#sync-recovery").innerText()).includes("оставшиеся пакеты"));
    await pill.press("Enter");
    assert(await native.evaluate(()=>document.activeElement.matches("#sync h2")), "переход к заголовку синхронизации");
    for (const [code,hint] of [["authorization","аккаунту"],["space","свободное место"],["local-access","чтение"],["quota","запросов"],["journal","диагностику"]]) {
      await native.evaluate(code=>window.__syncTest.status({state:"error",problem:{code,message:"Ошибка"}}),code);
      assert((await native.locator("#sync-recovery").innerText()).includes(hint),code);
    }
    await native.evaluate(()=>window.__syncTest.status({state:"offline",pending:2,message:"",retryAt:Date.now()+60000}));
    assert((await state.innerText()).includes("Автоповтор"));
    await native.evaluate(()=>window.__syncTest.status({state:"idle",pending:2,message:"",lastSync:Date.now()}));
    assert((await state.innerText()).includes("2 изменения в очереди отправки"));
    await native.evaluate(()=>window.__syncTest.status({state:"idle",message:"",lastSync:Date.now(),transfer:{journalsFound:3,journalsApplied:3}}));
    eq(await pill.getAttribute("data-state"),"ok");
    assert(await native.locator("#sync-recovery").isHidden());
    await native.evaluate(() => window.__syncTest.status({ state: "idle", message: "" }));
    assert((await state.innerText()).includes("Ожидает первой синхронизации"), "без успешной попытки статус показывает ожидание");
    await native.evaluate(() => window.__syncTest.status({
      state: "idle", message: "", lastSync: Date.now(),
      folders: [{ id: "notes", name: "Заметки", path: "/storage/emulated/0/Documents/Notes", started: true, problem: { kind: "error", message: "Папка недоступна" } }],
    }));
    await native.locator("#appbar-sync").getByText("Папки").click();
    await native.getByText("Папка недоступна", { exact: true }).waitFor();
    await native.getByText("Управление синхронизацией", { exact: true }).click();
    await native.getByRole("button", { name: "Заменить базу с Drive" }).click();
    const rebuild = native.getByRole("dialog", { name: "Сравнить с Drive" });
    await rebuild.getByText(/Хаб сохранит прежнюю базу и очередь на 7 дней/).waitFor();
    await rebuild.getByRole("button", { name: "Сравнить", exact: true }).waitFor();
    await rebuild.getByRole("button", { name: "Отмена" }).click();
    await native.getByRole("button", { name: "Показать ключи Google Drive" }).click();
    const dlg = native.getByRole("dialog", { name: "Сохранённые ключи Google Drive" });
    const field = dlg.locator("#saved-client-secret");
    const password = dlg.getByLabel("Пароль Хаба");
    assert(await field.isHidden(), "секрет скрыт до ввода пароля");
    eq(await native.evaluate(() => window.__syncTest.checks), 0, "ключи не запрашиваются при открытии");
    await password.fill("неправильный пароль");
    await password.press("Enter");
    await dlg.getByText("Неверный пароль").waitFor();
    eq(await field.inputValue(), "", "после ошибки ключа нет в поле");
    await password.fill("пароль хаба");
    await password.press("Enter");
    await field.waitFor();
    eq(await field.inputValue(), "fake-client-secret", "используется сохранённый Client Secret");
    await dlg.getByRole("button", { name: "Скопировать Client ID" }).click();
    await dlg.getByRole("button", { name: "Скопировать Client Secret" }).click();
    eq(await native.evaluate(() => window.__syncTest.copied), ["saved-google-client", "fake-client-secret"], "оба значения копируются отдельно");
    await dlg.getByRole("button", { name: "Закрыть" }).click();
    await field.waitFor({ state: "detached" });
  } finally { await native.close(); }
});

await test("большая база Повторения: повторный вход сохраняет DOM, а режим пишет только метаданные", async () => {
  const native = await browser.newPage();
  try {
    await native.addInitScript(() => {
      window.__repeatWrites = [];
      window.__repeatBases = [];
      const records = Array.from({ length: 1000 }, (_, i) => ({
        id: `rec-${i}`, title: `Теория ${i}`, updated: "2026-11-20",
        topics: [`Тестовая тема номер ${i % 25}`],
        questions: i < 200 ? [{ id: "q", q: "Вопрос", a: "Ответ" }] : [],
      }));
      const seed = { "localstorage/tb-records": records, "localstorage/tb-meta": { version: 2, inboxMarked: true } };
      const basis = { "localstorage/tb-record%2Fr-rec-0": { pc: 10 } };
      window.__TAURI__ = {
        event: { listen: async () => {} },
        core: {
          convertFileSrc: () => location.origin + "/hubapp/",
          invoke: async (command, args) => {
            if (command === "hub_status") return { setupDone: true, unlocked: true, platform: "pc" };
            if (command === "sync_status") return { state: "off" };
            if (command === "data_dump") return { json: args.ns === "repetition" ? structuredClone(seed) : {}, blobs: {}, basis: { ...basis } };
            if (command === "dashboard" && args.ns === "repetition") {
              const due = records.filter(r=>r.questions.length).length;
              return {json:{},review:{active:due>0,topics:true,count:records.length,due:[due,due],
                total:0,remembered:0,streak:0,answers:0,correct:0}};
            }
            if (command === "apps_list") return [{
              id: "repetition", source: "builtin", manifest: { name: "Повторение", card: true },
            }];
            if (command === "data_set" && args.ns === "repetition" && args.key.startsWith("localstorage/")) {
              window.__repeatWrites.push(args.key);
              window.__repeatBases.push(args.basis);
              seed[args.key] = args.value;
              return (basis[args.key] = { pc: 11 });
            }
          },
        },
      };
    });
    await native.goto(URL0);
    await native.locator('[data-act="expand-apps"]').click();
    const card = native.locator('[data-card="repetition"]');
    await card.getByRole("button", { name: "Начать — Повторение" }).waitFor();
    eq(await native.locator('iframe[data-app="repetition"]').count(), 0);
    await card.getByRole("button", { name: "Начать — Повторение" }).click();
    const frame = await (await native.locator('iframe[data-app="repetition"]').elementHandle()).contentFrame();
    await frame.locator("#section-rep [data-mode=topics]").waitFor({ state: "attached" });
    await native.evaluate(() => window.__hubShell.go("today"));
    await frame.evaluate(() => { window.__sameRepeatNode = document.querySelector("#section-rep").firstElementChild; });
    await card.getByRole("button", { name: "Начать — Повторение" }).click();
    await waitFor(() => frame.evaluate(() => hub.visible), 5000, "приложение показано");
    await frame.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert(await frame.evaluate(() => window.__sameRepeatNode === document.querySelector("#section-rep").firstElementChild),
      "действие карточки не построило ту же вкладку второй раз");

    await frame.locator("[data-mode=questions]").click();
    await waitFor(() => native.evaluate(() => window.__repeatWrites.includes("localstorage/tb-meta")), 5000, "метаданные сохранены");
    eq(await native.evaluate(() => window.__repeatWrites), ["localstorage/tb-meta"], "смена режима пишет один ключ");
    eq(await frame.evaluate(() => JSON.parse(localStorage.getItem("tb-meta")).settings.mode), "questions", "режим записан в метаданные");

    await frame.locator("#tab-base").click();
    await frame.locator("#topic-more").waitFor({ state: "visible" });
    const heights = await frame.locator(".topic-window").evaluate(el => ({
      visible: el.clientHeight, full: el.firstElementChild.clientHeight,
    }));
    assert(heights.visible === 66 && heights.full > heights.visible, "список ограничен двумя строками");
    await frame.locator("#topic-more button").click();
    await frame.locator("#topic-find").fill("номер 24");
    eq(await frame.locator("#topic-chips button:visible").count(), 1, "поиск в полном списке сохранился");
    await frame.locator("#topic-chips button:visible").click();
    await frame.getByRole("button", { name: "Свернуть темы" }).click();
    await frame.locator("#topic-more").waitFor({ state: "hidden" });

    await frame.evaluate(() => { db.records[0].title = "Карточка изменена"; db.records.splice(1, 1); saveDB(); });
    await waitFor(() => native.evaluate(() => window.__repeatWrites.length >= 3), 5000, "отдельные правки карточек сохранены");
    eq(await native.evaluate(() => window.__repeatWrites.slice(1)), ["localstorage/tb-record%2Fr-rec-0", "localstorage/tb-record%2Fr-rec-1"], "изменение и удаление пишут по одному ключу");
    eq(await native.evaluate(() => window.__repeatBases[1]), { pc: 10 }, "запись содержит версию из открытого приложения");
    await frame.evaluate(() => { db.records[0].title = "Карточка изменена ещё раз"; saveDB(); });
    await waitFor(() => native.evaluate(() => window.__repeatWrites.length === 4), 5000, "следующая правка сохранена");
    eq(await native.evaluate(() => window.__repeatBases[3]), { pc: 11 }, "вторая запись учитывает предыдущую локальную правку");
    await native.evaluate(() => window.__hubShell.host.reload("repetition"));
    await waitFor(() => frame.evaluate(() => db.records[0].title === "Карточка изменена ещё раз"), 5000, "правка поверх старой базы загрузилась");
    eq(await frame.evaluate(() => [db.records.length, db.records.some(r => r.id === "rec-1")]), [999, false], "старый массив не вернул удалённую карточку");
  } finally { await native.close(); }
});

await test("конфликт данных показывает обе версии, выбор отправляет сведения об обеих", async () => {
  const native = await browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    await native.addInitScript(() => {
      const conflict = {
        ns: "repetition", key: "localstorage/tb-record%2Fr-example", at: 1700000000002,
        basis: { pc: 1700000000001, phone: 1700000000002 },
        variants: [{ dev: "pc", ts: 1700000000001, json: { record: { title: "Карточка с ПК", body: "Исходный конспект" } } },
          { dev: "phone", ts: 1700000000002, del: true }],
      };
      window.__TAURI__ = {
        event: { listen: async () => {} },
        core: {
          convertFileSrc: () => location.origin + "/hubapp/",
          invoke: async (command, args) => {
            if (command === "hub_status") return { setupDone: true, unlocked: true, platform: "phone" };
            if (command === "sync_status") return { state: "idle", configured: true, folders: [] };
            if (command === "apps_list") return [];
            if (command === "data_dump") return { json: args.ns === "hub" ? { "conflicts/causal/example": conflict } : {}, blobs: {} };
            if (command === "data_set" && args.ns === "repetition") window.__resolution = args;
          },
        },
      };
    });
    await native.goto(URL0);
    await native.locator('#navbar [data-go="settings"]').click();
    const panel = native.locator("#sync-conflicts");
    await panel.getByText("Карточка с ПК", { exact: true }).waitFor();
    await panel.getByRole("button", { name: "Сравнить" }).click();
    const comparison = native.locator(".shell-conflict-dialog");
    await comparison.getByText("Запись удалена.").waitFor();
    await comparison.getByText("Исходный конспект", { exact: true }).waitFor();
    assert((await comparison.innerText()).includes("2023"), "в сравнении видна дата правки");
    await comparison.getByRole("button", { name: "Использовать другую правку" }).click();
    await native.getByRole("button", { name: "Применить версию" }).click();
    await panel.waitFor({ state: "hidden" });
    eq(await native.evaluate(() => window.__resolution), {
      ns: "repetition", key: "localstorage/tb-record%2Fr-example", value: { record: { title: "Карточка с ПК", body: "Исходный конспект" } },
      basis: { pc: 1700000000001, phone: 1700000000002 },
    }, "выбор отправлен с обеими версиями конфликта");
  } finally { await native.close(); }
});

await test("старые уведомления о «Сегодня» закрываются вместе, старый конфликт записи показывает текущую и сохранённую версии", async () => {
  const native = await browser.newPage({ viewport: { width: 360, height: 760 } });
  try {
    await native.addInitScript(() => {
      const items = {
        "cards/calendar": { main: "Сегодня два события" },
        "inbox/one": { id: "one", text: "Текущий текст" },
        "conflicts/old-card": { ns: "hub", key: "cards/calendar", ts: 1700000000000, dev: "pc-123", value: { main: "Сегодня одно событие" } },
        "conflicts/old-card-2": { ns: "hub", key: "cards/repetition", ts: 1700000000000, dev: "pc-123", value: { main: "Нет вопросов" } },
        "conflicts/old-inbox": { ns: "hub", key: "inbox/one", ts: 1700000000000, dev: "pc-123", value: { text: "Текст сохранённой копии" } },
        "conflicts/old-file": { ns: "repetition", key: "attachment", ts: 1700000000000, dev: "pc-123", value: null },
      };
      window.__dismissals = [];
      window.__TAURI__ = { event: { listen: async () => {} }, core: {
        convertFileSrc: () => location.origin + "/hubapp/",
        invoke: async (command, args) => {
          if (command === "hub_status") return { setupDone: true, unlocked: true, platform: "phone" };
          if (command === "sync_status") return { state: "idle", device: "phone-456", configured: true, folders: [] };
          if (command === "apps_list") return [];
          if (command === "data_dump") return { json: args.ns === "hub" ? items : {}, blobs: {} };
          if (command === "data_preview") return args.key === "attachment" ? { blob: true } : { json: items[args.key], ts: 1700000000001, dev: "phone-456" };
          if (command === "data_remove") { window.__dismissals.push(args.key); delete items[args.key]; }
        },
      } };
    });
    await native.goto(URL0);
    await native.locator('#navbar [data-go="settings"]').click();
    const panel = native.locator("#sync-conflicts");
    await panel.getByText("Уведомления о карточках «Сегодня» · 2").click();
    await panel.getByRole("button", { name: "Закрыть все уведомления о карточках (2)", exact: true }).click();
    await native.getByRole("button", { name: "Закрыть уведомления", exact: true }).click();
    await panel.locator(".shell-conflict-archive").waitFor({ state: "hidden" });
    eq(await native.evaluate(() => window.__dismissals), ["conflicts/old-card", "conflicts/old-card-2"], "удалены только уведомления о сводках");
    await panel.getByRole("listitem").filter({ hasText: "Текст сохранённой копии" }).getByRole("button", { name: "Сравнить" }).click();
    const comparison = native.locator(".shell-conflict-dialog");
    await comparison.getByText("Текущий текст", { exact: true }).waitFor();
    await comparison.getByText("Телефон (это устройство)", { exact: false }).waitFor();
    await comparison.getByText("Текст сохранённой копии", { exact: true }).first().waitFor();
    await comparison.getByRole("button", { name: "Оставить как сейчас" }).click();
    eq(await native.evaluate(() => window.__dismissals.at(-1)), "conflicts/old-inbox", "текущая запись осталась прежней");
    await panel.getByRole("button", { name: "Сравнить" }).click();
    await comparison.getByText("Содержимое старой копии недоступно.").waitFor();
    eq(await comparison.getByRole("button", { name: "Заменить сохранённой копией" }).count(), 0, "неизвестная операция не превращается в удаление");
  } finally { await native.close(); }
});

await test("логотип переключается на телефоне, своё изображение переживает перезапуск", async () => {
  const phone = await browser.newPage({ viewport: { width: 390, height: 780 } });
  try {
    await phone.addInitScript(() => {
      window.__launcherRequests = [];
      window.__TAURI__ = { event: { listen: async () => {} }, core: {
        invoke: async (cmd, args) => {
          if (cmd === "hub_status") return { setupDone: true, unlocked: true, platform: "phone" };
          if (cmd === "data_dump") return { json: {}, blobs: {} };
          if (cmd === "apps_list") return [];
          if (cmd === "set_launcher_icon") { window.__launcherRequests.push(args); return { requested: args.pin }; }
        },
      } };
    });
    await phone.goto(URL0);
    await phone.locator('#navbar [data-go="settings"]').click();
    const brand = phone.locator("#settings-brand");
    eq(await brand.getByRole("button", { name: "Орбита" }).getAttribute("aria-pressed"), "true", "новый профиль использует Орбиту");
    await brand.getByRole("button", { name: "Модульный" }).click();
    await brand.getByRole("button", { name: "Орбита" }).click();
    await phone.waitForFunction(() => {
      const icon = document.querySelector(".shell-brand--mobile");
      return icon.getAttribute("src") === "brand/orbit.svg" && icon.complete && icon.naturalWidth > 0;
    });
    eq(await phone.evaluate(() => window.__launcherRequests.at(-1)), { variant: "orbit", image: null, pin: false }, "выбор отправлен в Android для замены значка приложения");
    await brand.locator('input[type="file"]').setInputFiles(join(root, "src-tauri", "icons", "32x32.png"));
    await phone.waitForFunction(() => document.querySelector('link[rel="icon"]').href.startsWith("data:image/png;base64,"));
    await phone.reload();
    await phone.locator('#navbar [data-go="settings"]').click();
    eq(await brand.getByRole("button", { name: "Свой", exact: true }).getAttribute("aria-pressed"), "true", "свой логотип сохранился");
    await brand.locator("[data-logo-pin]").click();
    await phone.waitForFunction(() => {
      const last = window.__launcherRequests.at(-1);
      return last?.variant === "custom" && last?.pin === true && last?.image.startsWith("iVBOR");
    });
    await brand.getByRole("button", { name: "Удалить свой логотип" }).click();
    eq(await brand.getByRole("button", { name: "Орбита", exact: true }).getAttribute("aria-pressed"), "true", "после удаления своего значка возвращается Орбита");
  } finally { await phone.close(); }
});

for (const channel of [false, true]) await test((channel ? "одно подтверждение, " : "") + "вход после ввода пароля без Enter, ответ для прежнего ввода игнорируется", async () => {
  const native = await browser.newPage({ viewport: { width: 540, height: 360 } });
  try {
    await native.addInitScript(channel => {
      window.__checks = [];
      window.__unlocks = [];
      const password = "корректный пароль";
      window.__TAURI__ = { event: { listen: async () => {} }, core: {
        Channel: channel ? class {} : undefined,
        invoke: async (cmd, args) => {
          if (cmd === "hub_status") return { setupDone: true, unlocked: false, platform: "pc" };
          if (cmd === "confirm_login") {
            if (args.accept) window.__unlocks.push(password);
            window.__accepted = args.accept;
            return true;
          }
          if (cmd === "password_matches" || cmd === "auto_unlock") {
            if (channel && cmd !== "auto_unlock") throw Error("лишняя проверка пароля");
            window.__checks.push(args.password);
            if (window.__checks.length === 1) await new Promise(resolve => { window.__resolveCheck = resolve; });
            if (!channel || args.password !== password) return args.password === password;
            args.ready.onmessage("attempt");
            return window.__accepted;
          }
          if (cmd === "unlock") {
            if (channel) throw Error("повторная проверка пароля");
            if (args.password !== password) throw "Неверный пароль";
            window.__unlocks.push(args.password);
          }
          if (cmd === "data_dump") return { json: {}, blobs: {} };
          if (cmd === "apps_list") return [];
        },
      } };
    }, channel);
    await native.goto(URL0);
    await native.locator(".hub-lock__clock").click();
    const input = native.getByRole("textbox", { name: "Пароль" }).or(native.locator(".hub-lock__form input"));
    await input.fill("корректный пароль");
    await native.waitForFunction(() => window.__resolveCheck);
    await input.fill("изменили ввод, пока шла проверка");
    await native.evaluate(() => window.__resolveCheck());
    await native.waitForFunction(() => window.__checks.length === 2);
    eq(await native.evaluate(() => window.__unlocks), [], "прошлый результат не открывает Хаб");
    await input.fill("корректный пароль");
    await native.locator("#screen-today:not([hidden])").waitFor();
    eq(await native.evaluate(() => window.__unlocks), ["корректный пароль"], "после проверки Хаб открылся сам");
  } finally { await native.close(); }
});

await test("сочетания переназначаются в Хабе и в приложении, занятое системное сочетание обрабатывается", async () => {
  const pc = await browser.newPage({ viewport: { width: 1024, height: 800 } });
  try {
    await pc.addInitScript(() => {
      window.__captureAttempts = [];
      window.__chronosAttempts = [];
      window.__popupOpens = 0;
      window.__hotkeyListeners = {};
      const prefs = { closeToTray: true, captureShortcut: "Ctrl+Alt+Space", captureAvailable: true, chronosShortcut: "Ctrl+Alt+KeyJ", chronosAvailable: true };
      window.__TAURI__ = { event: { listen: async (name, callback) => { window.__hotkeyListeners[name] = callback; } }, core: {
        convertFileSrc: () => location.origin + "/hubapp/",
        invoke: async (cmd, args) => {
          if (cmd === "hub_status") return { setupDone: true, unlocked: true, platform: "pc" };
          if (cmd === "apps_list") return [{ id: "repetition", manifest: { name: "Повторение", card: true } }, { id: "chronos", source: "builtin", manifest: { name: "Хронос", card: true } }];
          if (cmd === "desktop_prefs") return prefs;
          if (cmd === "data_dump") return { json: args.ns === "hub" ? { "settings-local": JSON.parse(localStorage.getItem("test:local")) || {} } : {}, blobs: {} };
          if (cmd === "data_set" && args.key === "settings-local") localStorage.setItem("test:local", JSON.stringify(args.value));
          if (cmd === "desktop_capture_shortcut") {
            window.__captureAttempts.push(args.shortcut);
            if (window.__captureAttempts.length === 1) throw "Это сочетание занято";
            prefs.captureShortcut = args.shortcut;
          }
          if (cmd === "desktop_chronos_shortcut") {
            window.__chronosAttempts.push(args.shortcut);
            prefs.chronosShortcut = args.shortcut;
          }
          if (cmd === "desktop_chronos_popup") window.__popupOpens++;
        },
      } };
    });
    await pc.goto(URL0);
    await pc.waitForSelector("#screen-today:not([hidden])");
    await pc.evaluate(() => window.__hubShell.go("settings"));
    const settings = pc.locator("#settings-shortcuts");
    const dialog = pc.locator("dialog[aria-labelledby=shortcut-title]");
    const recorder = dialog.locator("[data-record]");
    const save = dialog.getByRole("button", { name: "Сохранить", exact: true });
    await settings.locator('[data-shortcut="command"]').click();
    await recorder.press("Control+l");
    await dialog.getByText("Это сочетание уже назначено", { exact: false }).waitFor();
    assert(await save.isDisabled(), "сочетание блокировки защищено от дубля");
    await recorder.press("Control+Shift+y");
    await save.click();
    await dialog.waitFor({ state: "detached" });
    await pc.evaluate(() => window.__hubShell.openApp("repetition"));
    const frame = pc.frameLocator('iframe[data-app="repetition"]');
    await frame.locator("#tab-base").click();
    await pc.keyboard.press("Control+Shift+y");
    await pc.locator(".hub-command[open]").waitFor();
    await pc.keyboard.press("Escape");
    await pc.reload();
    await pc.waitForSelector("#screen-today:not([hidden])");
    await pc.keyboard.press("Control+Shift+y");
    await pc.locator(".hub-command[open]").waitFor();
    await pc.keyboard.press("Escape");

    await pc.evaluate(() => window.__hubShell.go("settings"));
    const global = settings.locator('[data-shortcut="globalCapture"]');
    await global.click();
    await recorder.press("Alt+Shift+Space");
    await save.click();
    await dialog.getByText("Это сочетание занято", { exact: true }).waitFor();
    eq(await global.locator("kbd").allTextContents(), ["Ctrl", "Alt", "Пробел"], "ошибка сохраняет прежнюю системную клавишу");
    await recorder.press("Control+Alt+Shift+Space");
    await save.click();
    await dialog.waitFor({ state: "detached" });
    eq(await global.locator("kbd").allTextContents(), ["Ctrl", "Alt", "Shift", "Пробел"], "системная клавиша обновилась");
    eq(await pc.evaluate(() => window.__captureAttempts), ["Alt+Shift+Space", "Ctrl+Alt+Shift+Space"], "в ядро переданы обе попытки");

    const chronoKey = settings.locator('[data-shortcut="globalChronos"]');
    await chronoKey.click();
    await recorder.press("Control+Alt+Shift+Space");
    await dialog.getByText("Это сочетание уже назначено", { exact: false }).waitFor();
    await recorder.press("Control+Alt+Shift+j");
    await save.click();
    await dialog.waitFor({ state: "detached" });
    eq(await pc.evaluate(() => window.__chronosAttempts), ["Ctrl+Alt+Shift+KeyJ"], "системная клавиша Хроноса передана отдельно");
    await pc.evaluate(() => window.__hubShell.core.openChronosPopup());
    eq(await pc.evaluate(() => window.__popupOpens), 1, "после входа запрашивается отдельное окно");
    eq(await pc.locator("html").getAttribute("data-view"), "settings", "основное окно сохраняет экран");

    await settings.getByText("Ввод и навигация", { exact: true }).click();
    await settings.locator('[data-shortcut="submit"]').click();
    await recorder.press("Control+Enter");
    await save.click();
    await dialog.waitFor({ state: "detached" });
    await pc.evaluate(() => window.__hubShell.go("today"));
    const input = pc.locator("#capture-main input");
    await input.fill("Проверка нового сочетания");
    await input.press("Enter");
    eq(await pc.evaluate(() => window.__hubShell.state.visibleItems().length), 0, "прежняя клавиша больше не сохраняет");
    await input.press("Control+Enter");
    await pc.waitForFunction(() => window.__hubShell.state.visibleItems().some(item => item.text === "Проверка нового сочетания"));
  } finally { await pc.close(); }
});

await test("без ошибок в консоли", async () => { eq(errors, [], "ошибки страницы"); });

await test("Hub API 2: права, устойчивые ID, обновления без перезагрузки и открытие события", async () => {
  const api = await browser.newPage();
  try {
    await api.addInitScript(password => { if (window === window.top) localStorage.setItem("hubdev-keys", password); }, PASSWORD);
    await api.route("**/hubapp/api-*/index.html", route => route.fulfill({
      contentType: "text/html",
      body: '<!doctype html><html><head></head><body><input id="draft"><button id="open">Событие</button><button id="files">Вложения</button></body></html>',
    }));
    await api.goto(URL0);
    await api.locator(".hub-lock").waitFor();
    await api.keyboard.press("Space");
    await api.fill(".hub-lock__form input", PASSWORD);
    await api.waitForFunction(() => window.__hubShell?.unlocked && window.__hubShell.host?.apps.has("calendar"));
    await api.evaluate(() => {
      const shell = window.__hubShell;
      const manifest = { name: "Проверка API", permissions: { calendar: true, reminders: true, files: true, openApps: ["calendar"] } };
      shell.host.setApps([{ id: "api-source", manifest }, { id: "api-another", manifest }, { id: "api-denied", manifest: { name: "Без разрешений" } }]);
      shell.openApp("api-source");
    });
    const selector = id => api.locator(`iframe[data-app="${id}"]`);
    const frame = async id => {
      await selector(id).waitFor();
      const target = await (await selector(id).elementHandle()).contentFrame();
      await waitFor(() => target.evaluate(() => window.hub?.version === 2), 10_000, `загрузка Hub API в ${id}`);
      return target;
    };
    const source = await frame("api-source");
    await source.waitForSelector("#open");
    const event = await source.evaluate(async () => {
      const first = await hub.calendar.upsert("lesson", { title: "Урок API", date: "2027-02-15", time: "16:00" });
      const revised = await hub.calendar.upsert("lesson", { note: "Аудитория 203" });
      const saved = await hub.calendar.get("lesson");
      document.querySelector("#open").onclick = () => hub.apps.open("calendar", { open: "event", id: revised.id });
      return { first: first.id, saved };
    });
    eq(event.saved.id, event.first, "идентификатор события при обновлении");
    eq(event.saved.note, "Аудитория 203");
    await api.evaluate(() => window.__hubShell.openApp("api-another"));
    const other = await frame("api-another");
    eq(await other.evaluate(async () => [await hub.calendar.get("lesson"), await hub.calendar.remove("lesson")]), [undefined, false], "другое приложение не видит запись");
    await api.evaluate(() => window.__hubShell.openApp("api-denied"));
    const denied = await frame("api-denied");
    assert((await denied.evaluate(() => hub.calendar.get("lesson").catch(e => e.message))).includes("разрешение calendar"));
    await api.evaluate(() => window.__hubShell.openApp("api-source"));
    await source.fill("#draft", "Черновик");
    await source.evaluate(async () => {
      window.changes = [];
      window.stop = hub.data.watch("notes/", (changes, { source }) => window.changes.push([source, ...changes]));
      await hub.data.set("notes/local", null);
    });
    await api.evaluate(async () => {
      const { core, host } = window.__hubShell;
      await core.set("api-source", "notes/remote", { number: 42 });
      await core.set("api-source", "notes/blob", new Blob(["hi"], { type: "text/plain" }));
      await core.remove("api-source", "notes/local");
      await host.refreshData("api-source", ["notes/remote", "notes/blob", "notes/local"]);
    });
    await waitFor(() => source.evaluate(() => window.changes.length === 2), 10_000, "уведомления об изменениях");
    eq(await source.evaluate(() => [
      document.querySelector("#draft").value, hub.data.peek("notes/remote"), ...window.changes[0], ...window.changes[1],
    ]), ["Черновик", { number: 42 }, "local", { key: "notes/local", value: null }, "external",
      { key: "notes/remote", value: { number: 42 } }, { key: "notes/blob", blob: { type: "text/plain", size: 2 } }, { key: "notes/local", deleted: true }]);
    await source.evaluate(() => window.stop());
    const reminder = await source.evaluate(async () => {
      await hub.reminders.schedule("once", { at: Date.now() + 120_000, kind: "silent" });
      return [await hub.reminders.cancel("once"), await hub.reminders.cancel("once")];
    });
    eq(reminder, [true, false]);
    await source.evaluate(() => { window.alarm = hub.reminders.schedule("sound", { at: Date.now() + 120_000, kind: "alarm" }).catch(e => e.message); });
    const dialog = api.locator("dialog[open]").filter({ hasText: "Поставить будильник?" });
    await dialog.getByRole("button", { name: "Отмена" }).click();
    assert((await source.evaluate(() => window.alarm)).includes("отменён"));
    eq(await source.evaluate(() => hub.reminders.cancel("sound")), false);
    await source.click("#open");
    const calendar = await frame("calendar");
    await calendar.waitForSelector("#event-dialog[open]");
    eq(await calendar.locator('#event-form input[name="title"]').inputValue(), "Урок API");
    await api.evaluate(() => window.__hubShell.openApp("api-source"));
    await source.evaluate(() => {
      document.querySelector("#files").onclick = async () => {
        const files = await hub.files.pick({ accept: ".txt", multiple: true });
        window.fileResult = files.length ? await hub.inbox.add("", { files }) : null;
      };
    });
    await source.click("#files");
    await api.locator("dialog[open] input[type=file]").setInputFiles({
      name: "конспект.txt", mimeType: "text/plain", buffer: Buffer.from("текст вложения"),
    });
    await waitFor(() => source.evaluate(() => window.fileResult?.id), 10_000, "добавление файла");
    const itemId = await source.evaluate(() => window.fileResult.id);
    await api.evaluate(() => window.__hubShell.go("triage"));
    await api.locator("#triage-item").getByText("конспект.txt").waitFor();
    await api.locator("[data-target]").filter({ hasText: "Календарь" }).click();
    await waitFor(
      () => calendar.evaluate(id => Boolean(hub.data.peek(`events/inbox-${id}`)?.attachments?.[0]), itemId),
      10_000, "вложение в календаре",
    );
    eq(await calendar.evaluate(async id => {
      const event = hub.data.peek(`events/inbox-${id}`);
      return [event.attachments[0].name, await (await hub.data.get(event.attachments[0].key)).text()];
    }, itemId), ["конспект.txt", "текст вложения"]);
  } finally { await api.close(); }
});

await test("1.13 — подсказки из истории и граница суток в календаре", async () => {
  const box = await browser.newPage({viewport:{width:390,height:844},hasTouch:true,timezoneId:"Europe/Berlin"});
  box.setDefaultTimeout(6000);
  try {
    await box.clock.setFixedTime(new Date("2026-12-28T02:00:00+01:00"));
    await box.addInitScript(() => {
      if (top !== window) return;
      localStorage.setItem("hubdev-keys","time-test");
      localStorage.setItem("hubdev-device-entry","time-test");
    });
    await box.goto(URL0);
    await box.waitForFunction(()=>window.__hubShell?.unlocked && window.__hubShell.host?.apps.has("calendar"));
    await box.evaluate(async () => {
      const {core} = window.__hubShell;
      for (let i=0;i<10;i++) {
        const name = ["Чтение Хайека","Чтение Ротбарда","чтение  Хайека"][i] || "Архив " + i;
        await core.set("chronos","records/r-" + i,{id:String(i),name,startedAt:1700000000000+i*5000,endedAt:1700000002000+i*5000});
      }
      await core.set("chronos","settings/pinned",["Чтение Хайека"]);
      await core.set("chronos","records/r-cross",{id:"cross",name:"Ночной таймер",
        startedAt:Date.parse("2026-12-27T23:30:00+01:00"),endedAt:Date.parse("2026-12-28T01:00:00+01:00")});
      await core.set("calendar","events/night",{id:"night",title:"Ранний рейс",date:"2026-12-28",time:"01:30",
        reminder:{kind:"normal",minutes:5,at:Date.parse("2026-12-28T01:25:00+01:00")}});
      await core.set("calendar","events/split",{id:"split",title:"Граница",date:"2026-12-27",time:"08:30",endTime:"09:30"});
      await window.__hubShell.openApp("chronos");
    });
    const journal=box.frameLocator("iframe[data-app=chronos]");
    const input=journal.locator("#activity"), options=journal.locator(".activity-options:visible [role=option]");
    await input.fill("чте");
    await options.nth(1).waitFor();
    eq(await options.count(),2);
    await input.fill("хай");
    await options.first().waitFor();
    await options.first().tap();
    eq(await input.inputValue(),"Чтение Хайека");
    await input.fill("чтение  р");
    await options.first().waitFor();
    await input.press("ArrowDown");
    await input.press("Enter");
    eq(await input.inputValue(),"Чтение Ротбарда");
    await input.fill("архив");
    await options.nth(4).waitFor();
    eq(await options.count(),5);
    await input.press("Escape");
    eq(await options.count(),0);
    await input.fill("ЧТЕ");
    await options.first().waitFor();
    await input.press("Tab");
    eq(await input.inputValue(),"Чтение Хайека");
    eq(await box.evaluate(async()=>Object.keys((await window.__hubShell.core.dump("chronos","records")).json).length),11);
    await box.evaluate(()=>window.__hubShell.openApp("calendar"));
    const cal=box.frameLocator("iframe[data-app=calendar]");
    const origin=cal.locator("#day-origin");
    await cal.locator('#day-list [data-event="night"]').waitFor();
    eq(await origin.inputValue(),"");
    await origin.selectOption("9");
    await cal.locator('#day-picker [data-date="2026-12-27"][aria-current="date"]').waitFor();
    await cal.locator("#day-list .night-divider").waitFor();
    await cal.locator('#day-list [data-event="night"]').click();
    eq(await cal.locator('#event-form [name="date"]').inputValue(),"2026-12-28");
    await box.keyboard.press("Escape");
    await cal.locator("#calendar-layer").selectOption("fact");
    await cal.locator('#day-list [data-activity="cross"]').waitFor();
    eq(await cal.locator('#day-list [data-activity="cross"]').count(),1);
    assert((await cal.locator("#day-list").innerText()).includes("23:30–01:00"),"единый интервал");
    await cal.locator("#calendar-layer").selectOption("both");
    await cal.locator('[data-view="week"]').click();
    await cal.locator('[data-column="2026-12-27"] .week-now').waitFor();
    await cal.locator("#calendar-layer").selectOption("plan");
    await cal.locator('#week-view [data-event="split"]').first().waitFor();
    eq(await cal.locator('#week-view [data-event="split"]').count(),2);
    for(const hour of ["0","23","9"]) {
      await origin.selectOption(hour);
      await cal.locator(".week-hours time:first-child").filter({hasText:hour.padStart(2,"0")+":00"}).waitFor();
    }
    eq(await box.evaluate(async()=> (await window.__hubShell.core.get("calendar","events/night")).reminder.at),Date.parse("2026-12-28T01:25:00+01:00"));
    eq(await box.evaluate(()=>window.__hubShell.core.get("calendar","settings/day-start")),9);
  } finally { await box.close(); }
});


await test("Хронос: импорт без дублей, таймер, статистика и план/факт в календаре", async () => {
  const c = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: "Asia/Yekaterinburg", locale: "ru-RU" });
  const chronos = await c.newPage();
  chronos.setDefaultTimeout(10_000);
  try {
    await chronos.clock.setFixedTime(new Date("2026-12-01T07:00:00Z"));
    await chronos.addInitScript(password => { if (window === window.top) localStorage.setItem("hubdev-keys", password); }, PASSWORD);
    await chronos.goto(URL0);
    await chronos.locator(".hub-lock").waitFor();
    await chronos.keyboard.press("Space");
    await chronos.fill(".hub-lock__form input", PASSWORD);
    await chronos.waitForFunction(() => window.__hubShell?.unlocked && window.__hubShell.host?.apps.has("chronos"));
    await chronos.evaluate(() => window.__hubShell.openApp("chronos"));
    const app = chronos.frameLocator("iframe[data-app=chronos]");
    await app.getByRole("heading", { name: "Чем сейчас занят?" }).waitFor();

    const payload = {
      version: 2,
      entries: [
        { id: "history", name: "Ночное чтение", startedAt: Date.parse("2026-11-30T23:30:00+05:00"), endedAt: Date.parse("2026-12-01T00:30:00+05:00") },
      ],
      current: { name: "Разбор конспекта", startedAt: Date.parse("2026-12-01T11:40:00+05:00") },
    };
    const pickHistory = async () => {
      if (!await app.locator("#import").isVisible()) await app.locator("#journal-more").click();
      await app.getByRole("button", { name: "Импорт", exact: true }).click();
      await chronos.locator("dialog[open] input[type=file]").setInputFiles({
        name: "chronos.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(payload)),
      });
    };
    await pickHistory();
    await app.getByText("Добавится 2. Уже есть 0. Пропущено 0.").waitFor();
    await app.getByRole("button", { name: "Добавить записи" }).click();
    await app.getByRole("heading", { name: "Разбор конспекта" }).waitFor();
    await pickHistory();
    await app.getByText("Добавится 0. Уже есть 2. Пропущено 0.").waitFor();
    await app.getByRole("button", { name: "Отмена" }).click();
    await app.getByRole("combobox", { name: "Название занятия" }).fill("Пишу доклад");
    await app.getByRole("button", { name: "Следующее", exact: true }).click();
    await app.getByRole("heading", { name: "Пишу доклад" }).waitFor();
    await chronos.clock.setFixedTime(new Date("2026-12-01T07:25:00Z"));
    await app.getByRole("button", { name: "Стоп", exact: true }).click();
    await app.getByRole("heading", { name: "Чем сейчас занят?" }).waitFor();
    eq(await app.getByRole("button", { name: "Статистика", exact: true }).count(), 0, "статистика открывается отдельным приложением");
    await chronos.evaluate(() => window.__hubShell.openApp("statistics", { open: "overview" }, "app.open"));
    const stats = chronos.frameLocator("iframe[data-app=statistics]");
    await stats.locator("#priority-time:text-is('1 ч 45 мин')").waitFor();
    await stats.getByRole("button", { name: "День", exact: true }).click();
    await stats.locator("#priority-time:text-is('1 ч 15 мин')").waitFor();
    await chronos.evaluate(async () => {
      const { core, host, openApp } = window.__hubShell;
      const plans = [
        { id: "early", date: "2026-12-01", title: "Утренний план", time: "09:00", endTime: "10:00" },
        { id: "late", date: "2026-12-01", title: "Вечерний план", time: "18:00", endTime: "19:00" },
      ];
      for (const plan of plans) await core.set("calendar", `events/${plan.id}`, plan);
      await host.refreshData("calendar", plans.map(e => `events/${e.id}`));
      openApp("calendar");
    });
    const cal = chronos.frameLocator("iframe[data-app=calendar]");
    await cal.locator("#calendar-layer").selectOption("both");
    await cal.locator("#day-list").getByText("Вечерний план").waitFor();
    await cal.locator("#day-list").getByText("Пишу доклад").waitFor();
    assert(!(await cal.locator("#day-list").innerText()).includes("Утренний план"), "смешанный вид показывает факт до текущего времени");
    await cal.locator("#calendar-layer").selectOption("plan");
    await cal.locator("#day-list").getByText("Утренний план").waitFor();
    eq(await cal.locator("#day-list [data-activity]").count(), 0, "факт скрыт в планах");
    await cal.locator("#calendar-layer").selectOption("fact");
    assert(!(await cal.locator("#day-list").innerText()).includes("Вечерний план"));
    await cal.locator("#day-picker [data-date='2026-11-30']").click();
    assert((await cal.locator("#day-list").innerText()).includes("23:30–24:00"), "ночная запись делится по полуночи");
    await cal.locator("#day-picker [data-date='2026-12-01']").click();
    assert((await cal.locator("#day-list").innerText()).includes("00:00–00:30"));
    await chronos.evaluate(async () => {
      const { core, host } = window.__hubShell;
      await core.set("chronos", "records/r-history", {
        id: "history", name: "Исправлено с телефона",
        startedAt: Date.parse("2026-11-30T23:30:00+05:00"), endedAt: Date.parse("2026-12-01T00:30:00+05:00"),
      });
      await host.refreshData("chronos", ["records/r-history"]);
      host.activityChanged(["records/r-history"]);
    });
    await cal.locator("#day-list").getByText("Исправлено с телефона").waitFor();
    await cal.locator("#day-list [data-activity=history]").click();
    await app.locator("#record-dialog[open]").waitFor();
    eq(await app.locator('[name="name"]').inputValue(), "Исправлено с телефона");
    const colorControl = app.getByRole("checkbox", { name: "Свой цвет в календаре" });
    assert(await colorControl.evaluate(el => el.getBoundingClientRect().width <= 24), "чекбокс цвета не растягивается");
    await chronos.screenshot({ path: join(out, "19-chronos-mobile.png"), animations: "disabled" });
    await app.locator('[name="name"]').fill("Чтение вечером");
    await app.getByRole("checkbox", { name: "Свой цвет в календаре" }).check();
    await app.locator('input[name="color"]').fill("#367bc0");
    await app.getByRole("button", { name: "Сохранить", exact: true }).click();
    await app.locator("#record-dialog").waitFor({ state: "hidden" });
    await chronos.evaluate(() => window.__hubShell.openApp("calendar"));
    await cal.locator("#day-list").getByText("Чтение вечером").waitFor();
    eq(await cal.locator("#day-list [data-activity=history]").evaluate(el =>
      el.closest("li").style.getPropertyValue("--event-color")), "#367bc0");
    eq(await chronos.evaluate(async () => Object.keys((await window.__hubShell.core.dump("chronos")).json).length), 3);

    await cal.locator("#calendar-layer").press("Control+Alt+j");
    const quick = app.locator("#quick-dialog[open]");
    await quick.waitFor();
    const pinName = quick.getByRole("combobox", { name: "Название занятия" });
    for (const name of ["Разрабатываю Хронос", "Учусь"]) {
      await pinName.fill(name);
      await quick.getByRole("button", { name: "Закрепить", exact: true }).click();
      await quick.getByRole("button", { name, exact: true }).waitFor();
    }
    await chronos.screenshot({ path: join(out, "20-chronos-quick.png"), animations: "disabled" });
    const launch = quick.getByRole("button", { name: "Разрабатываю Хронос", exact: true });
    await launch.press("ArrowDown");
    assert(await quick.getByRole("button", { name: "Учусь", exact: true }).evaluate(button => document.activeElement === button), "стрелки перебирают занятия");
    await launch.click();
    await app.getByRole("heading", { name: "Разрабатываю Хронос" }).waitFor();
    await chronos.clock.setFixedTime(new Date("2026-12-01T07:35:00Z"));
    await app.getByRole("button", { name: "Быстрые занятия" }).click();
    await quick.getByRole("button", { name: "Пауза" }).click();
    await quick.getByRole("button", { name: "Продолжить" }).waitFor();
    await chronos.clock.setFixedTime(new Date("2026-12-01T07:50:00Z"));
    await quick.getByRole("button", { name: "Продолжить" }).click();
    await app.locator('#timer:text-is("00:10:00")').waitFor();
    await chronos.clock.setFixedTime(new Date("2026-12-01T07:55:00Z"));
    await app.getByRole("button", { name: "Стоп", exact: true }).click();
    await app.getByRole("button", { name: "Продолжить", exact: true }).waitFor();
    const [prev, dateBox, next] = await Promise.all(["#previous-day", "#journal-date", "#next-day"].map(sel => app.locator(sel).boundingBox()));
    assert(prev.x < dateBox.x && dateBox.x < next.x && Math.abs(prev.y + prev.height / 2 - next.y - next.height / 2) < 2, "стрелки с двух сторон даты на одной строке");
    assert(await app.locator(".timer-panel").evaluate(el => parseFloat(getComputedStyle(el).borderTopLeftRadius) >= 20), "панель таймера скруглена");
    await chronos.evaluate(() => window.__hubShell.openApp("statistics", { open: "overview" }, "app.open"));
    await stats.getByRole("button", { name: "По делам" }).click();
    await stats.locator("#category-chart li").filter({ hasText: "Разрабатываю Хронос" }).getByText(/15 мин/).waitFor();
    await chronos.evaluate(async () => {
      const { host, openApp } = window.__hubShell;
      openApp("chronos");
      await host.reload("chronos");
    });
    await app.getByRole("button", { name: "Быстрые занятия" }).click();
    await quick.getByRole("button", { name: "Разрабатываю Хронос", exact: true }).waitFor();
    await quick.getByRole("button", { name: "Разрабатываю Хронос", exact: true }).click();
    await app.getByRole("heading", { name: "Разрабатываю Хронос" }).waitFor();
    const activeRecord = () => chronos.evaluate(async () =>
      Object.values((await window.__hubShell.core.dump("chronos")).json).find(record => record.endedAt === null));
    const beforeEdit = await activeRecord();
    await chronos.clock.setFixedTime(new Date("2026-12-01T08:10:00Z"));
    await app.locator("#adjust-start").click();
    await app.locator("#record-end").waitFor();
    eq(await app.locator('#record-form [name="endedAt"]').inputValue(), "");
    await app.locator('#record-form [name="startedAt"]').fill("2026-12-01T13:00");
    await app.getByRole("button", { name: "Сохранить", exact: true }).click();
    await app.locator("#record-dialog").waitFor({ state: "hidden" });
    const afterEdit = await activeRecord();
    eq(afterEdit.id, beforeEdit.id, "правка начала сохраняет тот же таймер");
    eq(afterEdit.startedAt, Date.parse("2026-12-01T08:00:00Z"));
    eq(afterEdit.endedAt, null);
    await app.locator("#adjust-start").click();
    await app.locator('#record-form [name="endedAt"]').fill("2026-12-01T13:08");
    await app.getByRole("button", { name: "Сохранить", exact: true }).click();
    await app.locator("#record-dialog").waitFor({ state: "hidden" });
    eq(await chronos.evaluate(async id => (await window.__hubShell.core.get("chronos", `records/r-${id}`)).endedAt, beforeEdit.id),
      Date.parse("2026-12-01T08:08:00Z"));
  } finally { await c.close(); }
});

await test("Статистика: дела, Корзина, автоматический дневник и выборочная выгрузка", async () => {
  const overview = await browser.newPage({ viewport: { width: 1366, height: 860 }, timezoneId: "Asia/Yekaterinburg", acceptDownloads: true });
  overview.setDefaultTimeout(10_000);
  try {
    await overview.clock.setFixedTime(new Date("2026-12-02T18:00:00+05:00"));
    await overview.addInitScript(password => { if (window === window.top) localStorage.setItem("hubdev-keys", password); }, PASSWORD);
    await overview.goto(URL0);
    await overview.locator(".hub-lock").waitFor();
    await overview.keyboard.press("Space");
    await overview.fill(".hub-lock__form input", PASSWORD);
    await overview.waitForFunction(() => window.__hubShell?.unlocked && window.__hubShell.host?.apps.has("statistics"));
    await overview.evaluate(async () => {
      const { core, host, openApp, state } = window.__hubShell;
      await core.set("calendar", "events/study", {
        title: "Занятие", date: "2026-11-30", time: "09:00", endTime: "10:00", category: "study", note: "Личная заметка",
        repeat: { kind: "weekdays", until: "2026-12-03", skip: ["2026-12-01"] },
      });
      await core.set("calendar", "events/floating", { title: "Дело без времени", date: "2026-12-02", category: "personal" });
      // Same weekday last week. Only the half hour before 18:00 belongs to the comparison.
      await core.set("chronos", "records/r-prior", {
        id:"prior",name:"Учусь",startedAt:Date.parse("2026-11-25T17:30:00+05:00"),endedAt:Date.parse("2026-11-25T19:00:00+05:00")
      });
      await core.set("chronos", "records/r-study", {
        id: "study", name: "Учусь", startedAt: Date.parse("2026-12-02T10:00:00+05:00"), endedAt: Date.parse("2026-12-02T11:15:00+05:00"),
      });
      await core.set("chronos", "records/r-read", {
        id: "read", name: "Читаю", startedAt: Date.parse("2026-12-01T10:00:00+05:00"), endedAt: Date.parse("2026-12-01T10:30:00+05:00"),
      });
      await core.set("chronos", "records/r-study-again", {
        id: "study-again", name: "Учусь", startedAt: Date.parse("2026-12-01T11:00:00+05:00"), endedAt: Date.parse("2026-12-01T11:20:00+05:00"),
      });
      await core.set("statistics", "assignments/study", "blocks");
      const day = Date.parse("2026-12-02") / 86400000;
      await core.set("repetition", "localstorage/tb-log", [[day, "q1", 1, 0], [day, "q2", 0, 0]]);
      await core.set("repetition", "localstorage/tb-meta", { legacyByDay: { "2026-11-30": 3 } });
      await core.set("repetition", "localstorage/tb-plan", { seeded: true, days: { "2026-12-02": { blocks: 50 }, "2026-11-20": { blocks: 34 }, "2026-11-17": { blocks: 45 } } });
      await host.refreshData("repetition", ["localstorage/tb-log", "localstorage/tb-meta", "localstorage/tb-plan"]);
      await core.set("nine-lists", "records/list-note", { id: "list-note", list: "notes", text: "Запись из списков", created: "2026-12-01T22:30:00Z" });
      await core.set("knowledge", "notes/knowledge-note", { id: "knowledge-note", title: "Заметка в базе", body: "", createdAt: Date.parse("2026-12-01T22:00:00Z") });
      const note = await state.add("Текст заметки");
      const trash = await state.add("Текст для мусора");
      const cancelled = await state.add("Текст отменённого переноса");
      const target = { appId: "knowledge", type: "notes", name: "Заметки", label: "Заметка" };
      await state.setTrashed(trash.id, true);
      await state.setTrashed(trash.id, false);
      await host.undoTransfer(await state.deliver(cancelled, target, 60_000));
      await state.deliver(note, target, 0);
      await host.migrateNotes(() => true);
      host.flushAll();
      openApp("statistics", { open: "overview" }, "app.open");
    });
    const stats = overview.frameLocator("iframe[data-app=statistics]");
    await stats.locator("#priority-days .chart-bars").waitFor();
    await stats.locator("#category-chart").getByText("Учебные блоки", { exact: true }).waitFor();
    eq(await stats.locator("#trend-title").innerText(), "На 1 ч 35 мин больше, чем неделей ранее", "незавершённая неделя сравнивается по местному времени");
    await stats.locator('#trend-days [data-date="2026-12-01"]').click();
    await stats.locator("#stats-total:text-is('50 мин')").waitFor();
    eq(await stats.locator("#stats-date").inputValue(),"2026-12-01");
    await stats.locator("#stats-now").click();
    await stats.locator("#stats-total:text-is('1 ч 15 мин')").waitFor();
    await stats.locator('[data-period="week"]').click();
    await stats.locator("#stats-total:text-is('2 ч 5 мин')").waitFor();
    await stats.locator("#overall-time > summary").click();
    await stats.locator("#stats-plan:text-is('2')").waitFor();
    eq(await stats.locator("#stats-total").innerText(), "2 ч 5 мин");
    const dashboardTime = await stats.locator("body").evaluate(async () => {
      const { series, format } = window.HubDashboardModel;
      const { activityName } = window.HubStatisticsModel;
      const span = { first: "2026-11-26", after: "2026-12-03", through: "2026-12-02" };
      const [report, records] = await Promise.all([hub.stats.report(span.first, span.after), hub.stats.activity()]);
      const result = series({ metric: "minutes", chart: "number" }, { report, records, categories: new Map(), categoryFor: activityName }, span);
      return format(result.value, result.unit);
    });
    eq(dashboardTime, "2 ч 5 мин", "панель и подробный отчёт дают одинаковое время за неделю");
    eq(await stats.locator("#stats-reviews").innerText(), "5");
    assert((await stats.locator("#stats-reviews-info").innerText()).includes("50%"));
    await stats.getByRole("button", { name: "По делам" }).click();
    await stats.getByRole("heading", { name: "Время по делам" }).waitFor();
    await stats.locator("#category-chart").getByText("Учусь", { exact: true }).waitFor();
    assert(await stats.locator("#category-chart .donut").isVisible(), "для дел есть круговая диаграмма");
    await stats.getByRole("button", { name: "По категориям" }).click();
    await stats.locator("#category-chart").getByText("Учебные блоки", { exact: true }).waitFor();
    await stats.getByRole("button", { name: "По делам" }).click();
    await stats.locator("#inbox-destinations").getByText("Заметки", { exact: true }).waitFor();
    eq(await stats.locator("#inbox-summary dd").allTextContents(), ["3", "1", "1"]);
    await stats.locator("#creation-summary dd").nth(1).getByText("3", { exact: true }).waitFor();
    eq(await stats.locator("#creation-summary dd").allTextContents(), ["3", "3"]);
    await stats.locator("#creation-chart summary").click();
    const creationsToday = stats.locator("#creation-chart tr").filter({ hasText: "2 дек." });
    eq(await creationsToday.locator("td").allTextContents(), ["3", "3"]);
    const historyDay = stats.locator("#diary-history tr").filter({ has: stats.locator('[data-diary-date="2026-12-02"]') });
    await historyDay.getByText("1 ч 15 мин", { exact: false }).waitFor();
    eq(await historyDay.getByText("Хронос", { exact: true }).count(), 1);
    await stats.getByRole("button", { name: "Показать ещё 14 дней" }).click();
    const olderDiary = stats.locator("#diary-history tr").filter({ has: stats.locator('[data-diary-date="2026-11-20"]') });
    await olderDiary.getByText("34 мин", { exact: false }).waitFor();
    eq(await stats.locator("#stats-total").innerText(), "2 ч 5 мин", "подгрузка дневника не меняет период отчёта");
    await overview.screenshot({ path: join(out, "21-statistics-overview.png"), animations: "disabled" });

    const categories = overview.frameLocator('iframe[data-app="chronos"]');
    const openCategories = async () => {
      await overview.evaluate(() => window.__hubShell.openApp("chronos", { open: "categories", date: "2026-12-02" }, "app.open"));
      await categories.getByRole("combobox", { name: "Категория: Учусь" }).waitFor();
    };
    await openCategories();
    const study = categories.getByRole("combobox", { name: "Категория: Учусь", exact: true });
    eq(await study.count(), 1, "две записи «Учусь» показаны одной строкой");
    eq(await study.inputValue(), "blocks", "перенос сохранённой категории записи");
    await categories.locator("#category-records").getByText("1 ч 35 мин · 2 записи").waitFor();
    await study.selectOption("unassigned");
    await categories.getByText("Категория занятия сохранена.").waitFor();
    const category = categories.getByRole("row", { name: /Учебные блоки/ });
    await category.locator("summary").click();
    await category.getByRole("button", {name:"Шалфей"}).click();
    await category.locator('input[data-color][value="#91bc86"]').waitFor();
    eq(await category.locator("td:nth-last-child(-n+2)").allTextContents(), ["0 мин", "50 мин"]);
    await overview.evaluate(async () => { await window.__hubShell.host.reload("chronos"); });
    await openCategories();
    eq(await study.inputValue(), "unassigned", "сброс категории не возвращает прежнее назначение");
    await study.selectOption("blocks");
    await categories.getByText("Категория занятия сохранена.").waitFor();
    await overview.evaluate(async () => {
      const { core, host } = window.__hubShell, key = "records/r-study-new";
      await core.set("chronos", key, {
        id: "study-new", name: "Учусь", startedAt: Date.parse("2026-12-02T15:00:00+05:00"), endedAt: Date.parse("2026-12-02T15:25:00+05:00"),
      });
      host.activityChanged([key]);
    });
    await categories.locator("#category-records").getByText("2 ч · 3 записи").waitFor();
    await category.locator('input[data-color][value="#91bc86"]').waitFor();
    eq(await category.locator("td:nth-last-child(-n+2)").allTextContents(), ["2 ч", "50 мин"], "новая запись наследует категорию по названию");
    await categories.getByRole("textbox", { name: "Название категории" }).fill("Самообучение");
    await categories.getByRole("button", { name: "Добавить", exact: true }).click();
    await categories.getByRole("combobox", { name: "Категория: Читаю" }).selectOption({ label: "Самообучение" });
    await categories.getByText("Категория занятия сохранена.").waitFor();
    const color = categories.getByLabel("Цвет категории «Самообучение»");
    await color.fill("#a439c9");
    await categories.getByText("Цвет сохранён.", { exact: true }).waitFor();
    await categories.getByLabel("Приоритет категории «Самообучение»").check();
    await categories.getByText("Приоритет сохранён.", { exact: true }).waitFor();
    await overview.evaluate(() => window.__hubShell.openApp("statistics", { open: "overview" }, "app.open"));
    await stats.getByRole("heading", { name: "Приоритетные категории" }).waitFor();
    eq(await stats.locator("#priority-time").innerText(), "30 мин");
    eq(await stats.locator("#priority-days .chart-pair > span.actual").evaluateAll(bars =>
      new Set(bars.map(bar => getComputedStyle(bar).backgroundColor)).size), 1);
    await stats.getByRole("button", { name: "По категориям", exact: true }).click();
    eq(await stats.locator("#category-chart li").filter({ hasText: "Самообучение" }).locator(".swatch")
      .evaluate(swatch => swatch.style.getPropertyValue("--swatch")), "#a439c9");
    await overview.evaluate(async () => { await window.__hubShell.host.reload("chronos"); });
    await openCategories();
    eq(await categories.getByRole("combobox", { name: "Категория: Учусь" }).inputValue(), "blocks");
    assert((await categories.getByRole("combobox", { name: "Категория: Читаю" }).inputValue()).startsWith("custom-"));
    eq(await color.inputValue(), "#a439c9");
    assert(await categories.getByLabel("Приоритет категории «Самообучение»").isChecked());

    await overview.evaluate(() => window.__hubShell.openApp("statistics", { open: "overview" }, "app.open"));
    await stats.getByRole("button", { name: "Выгрузить" }).click();
    const dialog = stats.getByRole("dialog");
    await dialog.getByLabel("Календарь · запланированные события").uncheck();
    await dialog.getByLabel("Повторение · ответы по дням").uncheck();
    await dialog.getByLabel("Включить названия занятий и событий").uncheck();
    await dialog.getByLabel("Категория Хроноса").selectOption("blocks");
    await dialog.getByLabel("Формат", { exact: true }).selectOption("json");
    const downloaded = overview.waitForEvent("download");
    await dialog.getByRole("button", { name: "Скачать файл" }).click();
    const download = await downloaded;
    const exportData = JSON.parse(await readFile(await download.path(), "utf8"));
    eq(exportData.rows.length, 3);
    eq(exportData.rows.reduce((sum,row)=>sum+row.milliseconds,0),120*60000);
    eq(exportData.rows.map(row => [row.source, row.category, row.minutes]),
      [["Хронос", "Учебные блоки", 20], ["Хронос", "Учебные блоки", 75], ["Хронос", "Учебные блоки", 25]]);
    assert(exportData.rows.every(row => !Object.hasOwn(row, "title") && !Object.hasOwn(row, "note")));

    await stats.locator('[data-diary-date="2026-12-01"]').click();
    const datedGoals = overview.getByRole("dialog", { name: "Мой день" });
    eq(await datedGoals.getByLabel("Дата «Моего дня»").inputValue(), "2026-12-01");
    await datedGoals.getByRole("button", { name: "Закрыть", exact: true }).click();
    await overview.evaluate(() => window.__hubShell.openApp("statistics", { open: "planner", date: "2026-12-01" }, "app.open"));
    const repetition = overview.frameLocator("iframe[data-app=repetition]");
    await repetition.getByRole("heading", { name: "Дневник плана", exact: true }).waitFor();
    await repetition.locator(".plan-date-nav time[datetime='2026-12-01']").waitFor();
    await repetition.getByRole("heading", { name: "История дневника" }).waitFor();
    await repetition.locator("#plan-history-table").getByText("1 ч 40 мин", { exact: false }).waitFor();
    const planRows = repetition.locator("#plan-history-table tbody tr");
    eq(await planRows.count(), 14, "план открывает последние 14 календарных дней");
    eq(await planRows.first().getAttribute("data-plan-sel"), "2026-12-02");
    eq(await planRows.last().getAttribute("data-plan-sel"), "2026-11-19");
    await repetition.getByRole("button", { name: "Показать ещё 14 дней" }).click();
    await planRows.filter({ hasText: "45 мин" }).locator("td").last().click();
    await repetition.locator(".plan-date-nav time[datetime='2026-11-17']").waitFor();
    const pastBalcony = repetition.locator("[data-pv-toggle='balcony|2026-11-17']");
    await pastBalcony.click();
    eq(await pastBalcony.getAttribute("aria-pressed"), "true", "прошлый день из строки можно изменить");
    await repetition.locator('tr[data-plan-sel="2026-12-01"] td').first().click();
    await repetition.locator(".plan-date-nav time[datetime='2026-12-01']").waitFor();
    eq(await planRows.count(), 16, "при смене дня подгруженные строки сохранены");
    eq(await repetition.getByRole("button", { name: "Дела и перенос" }).count(), 0, "настройки открываются из обзора");
    eq(await repetition.locator("#section-plan input[type=number]").count(), 0, "в плане остаются отметки");
    await repetition.getByRole("button", { name: "Следующий день" }).click();
    await repetition.locator(".plan-date-nav time[datetime='2026-12-02']").waitFor();
    await overview.screenshot({ path: join(out, "21-statistics-plan.png"), animations: "disabled" });
    const balcony = repetition.locator("[data-pv-toggle='balcony|2026-12-02']");
    await balcony.click();
    eq(await balcony.getAttribute("aria-pressed"), "true");
    await overview.evaluate(async () => { await window.__hubShell.host.reload("repetition"); });
    await repetition.getByRole("heading", { name: "Дневник плана", exact: true }).waitFor();
    await balcony.waitFor();
    eq(await balcony.getAttribute("aria-pressed"), "true", "отметка сохранена");
    eq(await overview.evaluate(async () => (await window.__hubShell.core.get("repetition", "localstorage/tb-plan")).days["2026-12-02"].blocks),
      50, "исторические ручные минуты сохранены отдельно от Хроноса");
    await overview.evaluate(() => window.__hubShell.openApp("repetition"));
    await repetition.getByRole("heading", { name: "Теории и повторение" }).waitFor();
    assert(!(await repetition.locator("#section-plan").isVisible()), "в обычном Повторении дневник скрыт");
    eq((await repetition.locator("#repetition-tabs button").allTextContents()).map(text => text.trim()), ["Повторение", "База", "Плеер"]);

    await overview.evaluate(() => window.__hubShell.openApp("statistics", { open: "overview" }, "app.open"));
    await stats.getByRole("button", { name: "Показатели дневника" }).click();
    await repetition.getByRole("heading", { name: "Дела и перенос", exact: true }).waitFor();
    await repetition.getByText("Перенос из Obsidian", { exact: true }).waitFor();
    await repetition.getByRole("button", { name: "К обзору" }).click();
    const collapsed = stats.locator("#overall-time:not([open]) > summary");
    if (await collapsed.isVisible()) await collapsed.click();
    await stats.getByRole("button", { name: "Подробнее", exact: true }).click();
    await repetition.getByRole("heading", { name: "Подробно о повторении" }).waitFor();
    await repetition.getByRole("button", { name: "Обзор", exact: true }).click();
    await stats.locator("#priority-days .chart-bars").waitFor();
    await overview.setViewportSize({ width: 360, height: 800 });
    assert(await stats.locator("body").evaluate(body => body.scrollWidth <= body.clientWidth), "обзор помещается на телефоне");
    await overview.screenshot({ path: join(out, "21-statistics-mobile.png"), animations: "disabled" });
    await stats.getByRole("button", { name: "Мой день", exact: true }).click();
    const day = overview.getByRole("dialog", { name: "Мой день" });
    await day.waitFor();
    assert(await day.evaluate(el => el.scrollWidth <= el.clientWidth), "цели помещаются на телефоне");
    await overview.screenshot({ path: join(out, "21-statistics-plan-mobile.png"), animations: "disabled" });
  } finally { await overview.close(); }
});

await test("Календарь: серия по будням, свой цвет, пропуск даты и окончание серии", async () => {
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, timezoneId: "Asia/Yekaterinburg" });
  try {
    await phone.clock.install({ time: new Date("2026-12-07T08:00:00+05:00") });
    await phone.addInitScript(password => { if (window === window.top) localStorage.setItem("hubdev-keys", password); }, PASSWORD);
    await phone.goto(URL0);
    await phone.locator(".hub-lock").waitFor();
    await phone.keyboard.press("Space");
    await phone.fill(".hub-lock__form input", PASSWORD);
    await phone.waitForFunction(() => window.__hubShell?.unlocked && window.__hubShell.host?.apps.has("calendar"));
    await phone.evaluate(() => window.__hubShell.openApp("calendar"));
    const app = phone.frameLocator('iframe[data-app="calendar"]');
    await app.locator("#calendar-layer").selectOption("plan");
    await app.getByRole("button", { name: "Добавить событие" }).click();
    const dialog = app.locator("#event-dialog");
    await dialog.getByLabel("Название", { exact: true }).fill("Лабораторная");
    await dialog.getByLabel("Начало").fill("10:30");
    await dialog.getByLabel("Повтор", { exact: true }).selectOption("weekdays");
    await dialog.getByLabel("Повторять до").fill("2026-12-14");
    await dialog.getByLabel("Свой цвет занятия").check();
    await dialog.getByLabel("Цвет занятия", { exact: true }).evaluate(input => { input.value = "#a34d89"; });
    await dialog.getByRole("button", { name: "Сохранить" }).click();
    const entry = app.locator("#day-list [data-event]").filter({ hasText: "Лабораторная" });
    const selectDate = date => app.locator(`#day-picker [data-date="${date}"]`).click();
    await entry.waitFor();
    await selectDate("2026-12-08");
    eq(await entry.evaluate(el => getComputedStyle(el).getPropertyValue("--event-color").trim()), "#a34d89");
    await entry.click();
    await dialog.getByRole("button", { name: "Пропустить этот повтор" }).click();
    await entry.waitFor({ state: "hidden" });
    await selectDate("2026-12-09");
    await entry.waitFor();
    await selectDate("2026-12-12");
    eq(await entry.count(), 0, "по субботам без события");
    await app.getByRole("button", { name: "Следующая неделя" }).click();
    await selectDate("2026-12-14");
    await entry.waitFor();
    await selectDate("2026-12-15");
    eq(await entry.count(), 0, "после даты окончания без события");
    const series = await phone.evaluate(async () => Object.values((await window.__hubShell.core.dump("calendar")).json));
    eq(series.length, 1, "серия занимает одну синхронизируемую запись");
    eq(series[0].repeat.skip, ["2026-12-08"]);
    await selectDate("2026-12-14");
    await entry.click();
    await dialog.getByLabel("Применить цвет").selectOption("name");
    await dialog.getByLabel("Цвет занятия", { exact: true }).evaluate(input => { input.value = "#3e947d"; });
    await dialog.getByRole("button", { name: "Сохранить" }).click();
    await selectDate("2026-12-15");
    await app.getByRole("button", { name: "Добавить событие" }).click();
    await dialog.getByLabel("Название", { exact: true }).fill("лабораторная");
    await dialog.getByLabel("Начало").fill("11:30");
    await dialog.getByRole("button", { name: "Сохранить" }).click();
    const matching = app.locator("#day-list [data-event]").filter({ hasText: "лабораторная" });
    await matching.waitFor();
    eq(await matching.evaluate(el => getComputedStyle(el).getPropertyValue("--event-color").trim()), "#3e947d");
  } finally { await phone.close(); }
});

await test("Тема по времени меняется через полночь, ключ восстановления можно заменить", async () => {
  const config = await browser.newPage({ timezoneId: "Asia/Yekaterinburg" });
  try {
    await config.clock.install({ time: new Date("2026-12-02T18:15:00+05:00") });
    await config.addInitScript(password => { if (window === window.top) localStorage.setItem("hubdev-keys", password); }, PASSWORD);
    await config.goto(URL0);
    await config.locator(".hub-lock").waitFor();
    await config.keyboard.press("Space");
    await config.fill(".hub-lock__form input", PASSWORD);
    await config.waitForFunction(() => window.__hubShell?.unlocked && window.__hubShell.host?.apps.has("chronos"));
    await config.evaluate(() => window.__hubShell.go("settings"));
    eq(await config.locator('[data-theme-id="forest-evening"]').count(), 0, "вечернее оформление внутри Леса");
    eq(await config.locator('#theme-schedule [name="start"]').inputValue(), "20:00", "вечерний режим включается с 20:00");
    assert(await config.getByLabel("Включать по расписанию").isChecked());
    const html = config.locator("html");
    const dayPhoto = await html.evaluate(root => root.style.getPropertyValue("--hub-photo"));
    const dayVeil = await html.evaluate(root => root.style.getPropertyValue("--scrim-mid"));
    for (const [date, time, expected] of [["02", "19:59", "day"], ["02", "20:00", "evening"], ["03", "06:59", "evening"], ["03", "07:00", "day"]]) {
      await config.clock.setFixedTime(new Date(`2026-12-${date}T${time}:00+05:00`));
      await config.evaluate(() => window.dispatchEvent(new Event("focus")));
      eq(await html.getAttribute("data-active-theme"), "forest");
      eq(await html.getAttribute("data-theme-phase"), expected);
      eq(await html.evaluate(root => root.style.getPropertyValue("--hub-photo")), dayPhoto);
      eq(await html.evaluate(root => root.style.getPropertyValue("--scrim-mid") === ""), false);
      eq(await html.evaluate((root, before) => root.style.getPropertyValue("--scrim-mid") === before, dayVeil), expected === "day");
    }

    await config.getByRole("button", { name: "Заменить ключ восстановления" }).click();
    const dialog = config.getByRole("dialog");
    await dialog.getByLabel("Пароль Хаба").fill("неверный пароль");
    await dialog.getByRole("button", { name: "Создать новый ключ" }).click();
    await dialog.getByText("Неверный пароль", { exact: true }).waitFor();
    await dialog.getByLabel("Пароль Хаба").fill(PASSWORD);
    await dialog.getByRole("button", { name: "Создать новый ключ" }).click();
    const code = dialog.getByLabel("Новый ключ восстановления", { exact: true });
    await code.waitFor();
    assert(/^(?:[0-9A-Z]{4}-){7}[0-9A-Z]{4}$/.test(await code.inputValue()), "новый ключ в знакомом формате");
    const status = await config.evaluate(async key => {
      const { core } = window.__hubShell;
      const old = await core.unlockWithRecovery("7KQ2-M9XD-R4TW-HC8P-3VNJ-6YBF-Q2MS-W9EA", "запасная фраза").then(() => true, () => false);
      const password = await core.passwordMatches(localStorage.getItem("hubdev-keys"));
      await core.unlockWithRecovery(key, "новая запасная фраза");
      return { old, password, newKey: await core.passwordMatches("новая запасная фраза") };
    }, await code.inputValue());
    eq(status, { old: false, password: true, newKey: true });
  } finally { await config.close(); }
});

await test("Android: виджет Корзины принимает мысль до разблокировки", async () => {
  const phone = await browser.newPage({ viewport: { width: 360, height: 800 } });
  try {
    await phone.addInitScript(() => {
      if (window !== window.top) return;
      window.__inboxWidgetTest = { pending: true, saved: [] };
      window.__TAURI__ = { event: { listen: async () => {} }, core: {
        convertFileSrc: () => location.origin + "/hubapp/",
        async invoke(command, args) {
          if (command === "hub_status") return { setupDone: true, unlocked: false, platform: "phone" };
          if (command === "inbox_widget_take_open") {
            const { pending } = window.__inboxWidgetTest;
            window.__inboxWidgetTest.pending = false;
            return pending;
          }
          if (command === "quick_capture") {
            window.__inboxWidgetTest.saved.push(args.text);
            return { status: "sealed" };
          }
        },
      } };
    });
    await phone.goto(URL0);
    const dialog = phone.getByRole("dialog", { name: "Мысль в Корзину" });
    await dialog.waitFor();
    await dialog.getByLabel("Что записать").pressSequentially("a");
    eq(await dialog.getByLabel("Что записать").inputValue(), "a");
    await dialog.getByLabel("Что записать").fill("Мысль с виджета");
    await dialog.getByRole("button", { name: "В Корзину", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await phone.getByText("Мысль сохранена и появится в Корзине после входа").waitFor();
    eq(await phone.evaluate(() => window.__inboxWidgetTest.saved), ["Мысль с виджета"]);
    assert(!await phone.evaluate(() => window.__hubShell.unlocked), "ввод с виджета не разблокирует Хаб");
    await phone.locator(".hub-lock").waitFor();
  } finally { await phone.close(); }
});

await test("Android: виджет открывает быстрые занятия и получает текущее время", async () => {
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    const manifest = { name: "Хронос", icon: "timer", entry: "index.html", card: true };
    await phone.addInitScript(manifest => {
      if (window !== window.top) return;
      const startedAt = Date.now() - 120000;
      window.__widgetTest = { pending: true, startedAt, updates: [], reads: 0 };
      let row = { id:"test", name:"Личное занятие", startedAt, endedAt:null };
      window.__TAURI__ = {
        event: { listen: async () => {} },
        core: {
          convertFileSrc: () => location.origin + "/hubapp/",
          async invoke(command, args) {
            if (command === "hub_status") return { setupDone: true, unlocked: true, platform: "phone" };
            if (command === "apps_list") return [{ id: "chronos", source: "builtin", manifest }];
            if (command === "data_dump") return { blobs:{}, json:{}, deferred:args.ns === "chronos" ? ["records/r-test"] : [] };
            if (command === "data_set" && args.key === "records/r-test") row = args.value;
            if (command === "journal") {
              window.__widgetTest.reads++;
              return {days:args.bounds.slice(1).map(()=>[row]),current:row.endedAt ? null : row,
                latest:row.endedAt ? row : null,timers:[row],recent:[],series:{}};
            }
            if (command === "chronos_widget_take_open") {
              const { pending } = window.__widgetTest;
              window.__widgetTest.pending = false;
              return pending;
            }
            if (command === "chronos_widget_set") window.__widgetTest.updates.push(args.timer);
          },
        },
      };
    }, manifest);
    await phone.clock.install();
    await phone.goto(URL0);
    const dialog = phone.frameLocator('iframe[data-app="chronos"]').locator("#quick-dialog[open]");
    await dialog.waitFor();
    await phone.waitForFunction(() => window.__widgetTest.updates.length > 0);
    const test = await phone.evaluate(() => window.__widgetTest);
    eq(test.updates[0], { startedAt: test.startedAt, precedingMs: 0 }, "виджету отправлено только время таймера");
    await phone.clock.fastForward(60000);
    eq(await phone.evaluate(()=>window.__widgetTest.reads),test.reads,"за минуту таймер не перезагрузил журнал");
    await dialog.getByRole("button", { name: "Пауза" }).click();
    await phone.waitForFunction(() => window.__widgetTest.updates.at(-1) === null);
  } finally { await phone.close(); }
});

await test("Челленджи: четыре механики, исправление, завершение и повторный запуск",async()=>{
  const box=await browser.newPage({viewport:{width:1250,height:850}});
  box.setDefaultTimeout(15000);
  await box.addInitScript(()=>{ if(window===window.top){ localStorage.setItem("hubdev-keys","vault");localStorage.setItem("hubdev-device-entry","vault");}});
  await box.goto(URL0); await box.locator("#screen-today:not([hidden])").waitFor();
  await box.evaluate(()=>window.__hubShell.openApp("challenges"));
  const f=box.frameLocator('iframe[data-app="challenges"]');
  try{
    for(const [type,title,rule] of [['daily','Неделя чтения','Читать хотя бы 20 минут'],['continuous','Три дня без соцсетей','Отключить ленты и уведомления'],['sum','Глубокая работа','Десять часов без отвлечений'],['limit','Время у экрана','До 60 минут в день']]){
     await f.locator('[data-act=create]').click();
     eq(await f.locator('[data-act=choose]').count(),4);
     await f.locator('[data-act=choose][data-id='+type+']').click();
     await f.locator('[name=title]').fill(title);await f.locator('[name=rule]').fill(rule);
     if(type==='sum'||type==='limit'){await f.locator('[name=target]').fill(type==='sum'?'10':'60');await f.locator('[name=unit]').fill(type==='sum'?'ч':'мин.');}
     if(type==='limit')await f.locator('[name=when]').selectOption("idea");
     if(type==='continuous'){await f.locator('[name=kind]').selectOption("hours");await f.locator('[name=count]').fill('72');}
     await f.locator('[type=submit]').click();
     await f.getByText(title,{exact:true}).waitFor();
    }
    await f.locator('#today [data-act=done]').click();
    await f.locator('#running [data-act=undo]').click();
    await f.locator('#today [data-act=done]').click();
    await f.getByText('Добавить время',{exact:true}).click();
    await f.locator('[name=value]').fill('6.5');await f.locator('[type=submit]').click();
    await f.locator('article').getByText('6,5 из 10 ч').waitFor();
    await box.setViewportSize({width:390,height:844});
    const row=name=>f.locator('article').filter({hasText:name});
    const dlg=f.locator("dialog[open]");
    await f.locator('[data-act=start]').click();
    await dlg.locator('[type=submit]').click();
    await row("Время у экрана").locator('[data-act=mark]').click();
    await dlg.locator('[name=value]').fill('62');await dlg.locator('[type=submit]').click();
    await dlg.getByText(/Лимит превышен на 2/).waitFor();
    await dlg.locator('[data-act=onDate]').click();
    eq(await dlg.locator('[name=value]').inputValue(),"62");
    await dlg.locator('[name=value]').fill('0');await dlg.locator('[type=submit]').click();
    await row("Время у экрана").getByText("1 из 7 дн.").waitFor();
    await row("Глубокая работа").locator('[data-act=mark]').click();
    await dlg.locator('[name=value]').fill("3.5");await dlg.locator('[type=submit]').click();
    await dlg.locator('[data-act=passed]').click();
    await f.locator('[data-act=history]').click();
    await row("Глубокая работа").locator('.name').click();
    await dlg.locator('[data-act=repeat]').click();
    await dlg.locator('[type=submit]').click();
    await row("Глубокая работа").getByText("0 из 10 ч").waitFor();
    await row("Три дня").locator('.name').click();
    await dlg.locator('[data-act=mark]').click();await dlg.locator('[type=submit]').click();
    await dlg.locator('[data-act=failed]').click();
    await row("Неделя чтения").locator('.name').click();
    await dlg.locator('[data-act=stop]').click();await dlg.locator('[type=submit]').click();
    await f.locator('[data-act=history]').click();
    eq(await f.locator('article').count(),3);
    await box.reload();await box.locator("#screen-today:not([hidden])").waitFor();
    await box.evaluate(()=>window.__hubShell.openApp("challenges"));
    await f.locator('[data-act=history]').click();
    await row("Неделя чтения").waitFor();
    eq(await f.locator('article').count(),3);
  } finally {await box.close()}
});

await test("Заметки на телефоне: перенос за ручку, раскрытие папки и отмена", async () => {
  const box = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  box.setDefaultTimeout(9000);
  try {
    await box.addInitScript(() => {
      if (window !== window.top) return;
      localStorage.setItem("hubdev-keys", "vault");
      localStorage.setItem("hubdev-device-entry", "vault");
    });
    await box.goto(URL0);
    await box.locator("#screen-today:not([hidden])").waitFor();
    await box.evaluate(async () => {
      const { core, openApp } = window.__hubShell;
      await core.set("knowledge", "folders/course", { id: "course", name: "Курс", parent: null });
      await core.set("knowledge", "notes/plan", {
        id: "plan", title: "План", body: "Тезисы", folderId: null, createdAt: Date.now(), updatedAt: Date.now()
      });
      await openApp("knowledge", { open: "note", id: "plan" }, "app.open");
    });
    const frame = box.frameLocator('iframe[data-app="knowledge"]');
    await frame.locator("#mobile-files").tap();
    const grip = frame.locator('#note-list [data-note="plan"] .tree-note-grip');
    const folder = frame.locator('#note-list [data-folder="course"]');
    await grip.waitFor();
    await grip.evaluate(el => Promise.all(el.getAnimations({subtree:true}).map(a => a.finished)));
    await grip.tap({ trial: true });
    const src = await grip.boundingBox(), dst = await folder.boundingBox();
    const session = await box.context().newCDPSession(box);
    const touch = (type, x, y) => session.send("Input.dispatchTouchEvent", {
      type, touchPoints: type === "touchEnd" ? [] : [{ x, y }]
    });
    const x = src.x + src.width / 2, y = src.y + src.height / 2;
    await touch("touchStart", x, y);
    await touch("touchMove", x - 12, y);
    await touch("touchMove", dst.x + 80, dst.y + dst.height / 2);
    await frame.locator('[data-folder="course"][aria-expanded="true"]').waitFor();
    await touch("touchEnd");
    await frame.locator('[data-note="plan"][data-note-group="course"]').waitFor();
    await frame.getByText("Отменить", { exact: true }).last().tap();
    await frame.locator('[data-note="plan"][data-note-group=""]').waitFor();
  } finally { await box.close(); }
});

await test("Заметки 2.0 — выбор страницы, Alt+↓ через границу и поиск по всей папке",async()=>{
  const box=await browser.newPage({viewport:{width:1366,height:850}});
  try {
    box.setDefaultTimeout(15000);
    await box.addInitScript(()=>{if(top===window){
      localStorage.setItem("hubdev-keys","vault");localStorage.setItem("hubdev-device-entry","vault");
    }});
    await box.goto(URL0);
    await box.locator("#screen-today:not([hidden])").waitFor();
    await box.evaluate(async()=>{
      const {core,openApp}=window.__hubShell;
      for(let i=1;i<=251;i++){
        const id="case-"+i;
        await core.set("knowledge","notes/"+id,{id,title:"Тема "+i,body:"Текст "+i,vaultId:"default",createdAt:Date.now(),updatedAt:Date.now()});
      }
      openApp("knowledge");
    });
    const f=box.frameLocator('iframe[data-app="knowledge"]');
    const list=f.locator("#note-list"),rows=list.locator(".tree-note");
    await rows.first().waitFor();
    eq(await rows.count(),120);
    await rows.last().press("Alt+ArrowDown");
    await list.locator('button:first-child + [data-note="case-120"]').waitFor();
    await box.waitForFunction(async()=> (await window.__hubShell.core.get("knowledge","note-order/default/root"))?.length===251);
    const order=await box.evaluate(()=>window.__hubShell.core.get("knowledge","note-order/default/root"));
    eq(order.slice(118,122),["case-119","case-121","case-120","case-122"]);
    await list.getByText("Далее",{exact:false}).click();
    await list.locator('[data-note="case-251"]').waitFor();
    eq(await rows.count(),11);
    await f.locator("#search").fill("Текст 17");
    await list.locator('[data-note="case-17"]').waitFor();
    eq(await rows.count(),11);
  }finally{await box.close();}
});

await test("Заметки 1.15 — два блока, ветви, портретный режим и карточки холста",async()=>{
  const box=await browser.newPage({viewport:{width:1366,height:850},hasTouch:true});
  box.setDefaultTimeout(12000);
  const a=crypto.randomUUID(),b=crypto.randomUUID(),c=crypto.randomUUID();
  await box.addInitScript(()=>{if(top===window){
    localStorage.setItem("hubdev-keys","vault");localStorage.setItem("hubdev-device-entry","vault");
  }});
  const f=box.frameLocator('iframe[data-app="knowledge"]');
  const dialog=f.locator(".visual-dialog[open]"),stage=dialog.locator(".visual-stage");
  const click=(root,label)=>root.getByRole("button",{name:label,exact:true}).click();
  const menu=label=>f.getByRole("menuitem",{name:label,exact:true}).click();
  const edit=async(root,text)=>{
    const field=root.locator(".visual-panel textarea,.visual-panel input");
    await field.fill(text);await field.press("Enter");
  };
  const open=id=>box.evaluate(id=>window.__hubShell.openApp("knowledge",{open:"note",id},"app.open"),id);
  const saved=async()=>{await f.locator("#status[data-saved]").waitFor({state:"attached"});};
  const get=id=>box.evaluate(id=>window.__hubShell.core.get("knowledge","notes/"+id),id);
  const before="---\nproject: test\n---\nВведение\n\n",after="Заключение";
  try{
    await box.goto(URL0);await box.locator("#screen-today:not([hidden])").waitFor();
    await box.evaluate(async ([rows])=>{
      for(const [id,title,body] of rows)await window.__hubShell.core.set("knowledge","notes/"+id,
        {id,title,body,vaultId:"default",createdAt:Date.now(),updatedAt:Date.now()});
    },[[[a,"Право",before+after],[b,"Юрисдикции","Местные правила"],[c,"Наука","История открытий"]]]);
    await open(a);
    await f.locator(".cm-line").filter({hasText:after}).first().click();await box.keyboard.press("Home");
    await click(f,"Вставить");await menu("Майнд-карта");
    await edit(dialog,"Система права");
    await stage.press("Tab");await edit(dialog,"Публичное право");
    await stage.press("Enter");await edit(dialog,"Частное право");
    await stage.press("Tab");await edit(dialog,"Гражданское право");
    await click(dialog,"Отменить");await click(dialog,"Повторить");
    await dialog.locator("[data-node]").filter({hasText:"Гражданское право"}).first().waitFor();
    await click(dialog,"Закрыть редактор");
    await click(f,"Вставить");await menu("Схема");
    await edit(dialog,"Старт");
    await click(dialog,"Добавить");await click(dialog,"Условие");await edit(dialog,"Есть согласие?");
    await click(dialog,"Закрыть редактор");
    await saved();
    const text=(await get(a)).body;
    assert(text.startsWith(before)&&text.endsWith(after)&&text.includes("Гражданское право")&&text.includes("Есть согласие?"),text.slice(0,200));
    eq(text.match(/hub-visual/g).length,2);
    await box.reload();await box.locator("#screen-today:not([hidden])").waitFor();await open(a);
    await f.locator(".visual-preview").nth(1).waitFor();
    await f.locator("#note-mode").click();
    eq(await f.locator(".visual-preview").getByText("Изменить").count(),0);
    await f.locator(".visual-preview").first().getByText("Развернуть").click();
    await dialog.locator("[data-node]").first().waitFor({state:"attached"});
    eq(await dialog.locator("[data-node]").count(),4);
    await click(dialog,"Закрыть редактор");await f.locator("#note-mode").click();
    await f.locator("#tree-tools").click();await menu("Новый холст");
    const board=f.locator("#visual-board");
    await f.locator("#title").fill("Причины перемен");
    const pick=async title=>{
      await click(board,"Добавить");await click(board,"Выбрать заметку");await click(board,title);
    };
    await pick("Юрисдикции");await pick("Наука");
    const nodes=board.locator("[data-node]");
    const second=await nodes.nth(1).boundingBox();
    await box.mouse.move(second.x+100,second.y+70);
    await box.mouse.down();await box.mouse.move(second.x+320,second.y+130,{steps:5});await box.mouse.up();
    await click(board,"Соединить");await nodes.first().click();await nodes.nth(1).click();
    await click(board,"Подпись");await edit(board,"Механизм");
    await click(board,"Показать всё");
    await saved();
    const id=await f.locator("#note-tabs [aria-selected=true]").evaluate(el=>el.id.slice(4));
    const canvas=(await get(id)).body;
    assert(canvas.includes("Механизм")&&canvas.includes(b)&&canvas.includes(c)&&!canvas.includes("Местные правила"));
    const mark=async removed=>box.evaluate(async([id,removed])=>{
      const {core,host}=window.__hubShell,key="trash/"+id;
      if(removed)await core.set("knowledge",key,{id,kind:"note",title:"Юрисдикции",trashedAt:new Date().toISOString()});
      else await core.remove("knowledge",key);
      await host.refreshData("knowledge",[key]);
    },[b,removed]);
    const caption=name=>nodes.locator("text").filter({hasText:name}).first().waitFor({state:"attached"});
    await mark(true);await caption("Заметка недоступна");
    await mark(false);await caption("Юрисдикции");
    await nodes.first().click();await nodes.nth(1).click({modifiers:["Shift"]});
    await click(board,"Сгруппировать");await edit(board,"Источники");
    await saved();
    const grouped=JSON.parse((await get(id)).body.split("\n")[1]);
    eq(grouped.nodes.filter(n=>n.group===grouped.nodes[0].id).length,2);
    await box.setViewportSize({width:390,height:844});
    await board.locator('[aria-label="Добавить"]').tap();
    await click(board,"Текст");await edit(board,"Новая мысль");
    await click(board,"Действия");await click(board,"Превратить в заметку");
    await edit(board,"Новая идея");
    await board.getByText("Новая идея",{exact:true}).last().waitFor({state:"attached"});
    await saved();
    await box.reload();await box.locator("#screen-today:not([hidden])").waitFor();await open(id);
    await nodes.nth(2).waitFor({state:"attached"});
    eq(await board.locator("[data-edge]").count(),1);
    assert((await get(id)).body.includes("Механизм"));
  }finally{await box.close();}
});

await test("Заметки: Markdown, вложенные папки, перенос в корень и правка Корзины",async()=>{
  const box=await browser.newPage({viewport:{width:1366,height:850}});
  box.setDefaultTimeout(9000);
  try {
    await box.addInitScript(()=>{ if (window===window.top) {
      localStorage.setItem("hubdev-keys","vault");
      localStorage.setItem("hubdev-device-entry","vault");
    }});
    await box.goto(URL0);
    await box.locator("#screen-today:not([hidden])").waitFor();
    await box.evaluate(async()=>{
      const {state,go,core}=window.__hubShell;
      await core.set("knowledge","folders/project",{id:"project",name:"Проекты",parent:null});
      await core.set("knowledge","folders/archive",{id:"archive",name:"Архив",parent:null});
      await state.addWithFiles("Заметка #старая",{tags:["работа"]},[new File(["test"],"Текст.txt")]);
      go("triage");
    });
    const item=await box.evaluate(()=>window.__hubShell.state.items[0]);
    const edit=box.locator("[data-tri=edit]");
    await edit.click();
    const text=box.getByLabel("Текст записи",{exact:true});
    await text.fill("Отмена");
    await text.press("Escape");
    await box.locator(".hub-triage__text").getByText("Заметка #старая").waitFor();
    await edit.click();
    await text.fill("Глава 2\n#новая");
    await text.press("Control+Enter");
    await box.locator(".hub-triage__text").getByText("Глава 2 #новая").waitFor();
    const saved=await box.evaluate(id=>window.__hubShell.core.get("hub","inbox/"+id),item.id);
    eq(saved,{...item,text:"Глава 2\n#новая",tags:["работа","новая"]});
    await box.evaluate(()=>window.__hubShell.openApp("knowledge"));
    const frame=box.frameLocator('iframe[data-app="knowledge"]');
    const tree=frame.locator("#note-list");
    const project=tree.locator('[data-folder="project"]'), archive=tree.locator('[data-folder="archive"]');
    await project.waitFor();
    async function drop(target) {
      await target.evaluate(el=>{
        const dt=new DataTransfer();
        dt.items.add(new File(["\uFEFF# Текст\r\n\r\n[[Лекция]]"],"Конспект.MD",{type:"text/markdown"}));
        const r=el.getBoundingClientRect();
        el.dispatchEvent(new DragEvent("drop",{dataTransfer:dt,bubbles:true,cancelable:true,clientX:r.left+10,clientY:r.top+10}));
      });
    }
    await drop(project);
    const note=tree.locator("[data-note]").filter({hasText:"Конспект"}).first();
    await note.waitFor();
    const id=await note.getAttribute("data-note");
    const read=()=>box.evaluate(id=>window.__hubShell.core.get("knowledge","notes/"+id),id);
    eq((await read()).body,"# Текст\n\n[[Лекция]]");
    eq((await read()).folderId,"project");
    await note.dragTo(archive);
    await tree.locator('[data-note-group="archive"]').waitFor();
    eq((await read()).folderId,"archive");
    await note.dragTo(frame.locator("#tree-root"));
    await tree.locator('[data-note-group=""]').waitFor();
    eq((await read()).folderId,null);
    await drop(frame.locator("#tree-root"));
    await frame.getByRole("button",{name:"Отдельная копия"}).click();
    await tree.getByText("Конспект (2)",{exact:true}).waitFor();
    await frame.locator("#tree-root").evaluate(el=>{
      const file=(name,text)=>({name,isFile:true,file:resolve=>resolve(new File([text],name))});
      const folder=(name,entries)=>({name,isDirectory:true,createReader(){
        let i=0;
        return {readEntries:resolve=>resolve(i<entries.length ? [entries[i++]] : [])};
      }});
      const data=folder("Курс",[folder("Чтение",[file("Лекция.md","Тезисы")]),file("План.markdown","План"),file("Фото.jpg",""),folder(".obsidian",[file("настройки.md","")])]);
      const r=el.getBoundingClientRect();
      const event=new DragEvent("drop",{cancelable:true,bubbles:true,clientX:r.left+8,clientY:r.top+8});
      Object.defineProperty(event,"dataTransfer",{value:{types:["Files"],items:[{kind:"file",webkitGetAsEntry:()=>data}]}});
      el.dispatchEvent(event);
    });
    await tree.getByText("Лекция",{exact:true}).waitFor();
    await tree.getByText("План",{exact:true}).waitFor();
    eq(await tree.locator("[data-note]").count(),4);
    const course=tree.locator("[data-folder]").filter({hasText:"Курс"});
    const reading=tree.locator("[data-folder]").filter({hasText:"Чтение"});
    await course.dragTo(reading);
    await course.dragTo(project);
    await frame.locator("#note-path").getByText(/Проекты.*Курс.*Чтение.*Лекция/).waitFor();
    await box.reload();
    await box.locator("#screen-today:not([hidden])").waitFor();
    await box.evaluate(()=>window.__hubShell.openApp("knowledge"));
    await tree.getByText("Лекция",{exact:true}).waitFor();
    eq((await read()).folderId,null);
    eq(await tree.locator("[data-note]").count(),4);
  } finally { await box.close(); }
});

await test("Корзина: перетаскивание, фото и Ctrl+Z до и после попадания в список", async () => {
  const box = await browser.newPage();
  box.setDefaultTimeout(12_000);
  try {
    await box.addInitScript(password => { if (window === window.top) localStorage.setItem("hubdev-keys", password); }, PASSWORD);
    await box.goto(URL0);
    await box.locator(".hub-lock").waitFor();
    await box.keyboard.press("Space");
    await box.fill(".hub-lock__form input", PASSWORD);
    await box.waitForFunction(() => window.__hubShell?.unlocked && window.__hubShell.host?.apps.has("nine-lists"));
    await box.locator("#capture-main").evaluate(form => {
      const transfer = new DataTransfer();
      const pixel = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0voAAAAASUVORK5CYII="), c => c.charCodeAt(0));
      transfer.items.add(new File([pixel], "Фото.png", { type: "image/png" }));
      transfer.items.add(new File(["Ещё файл"], "Текст.txt", { type: "text/plain" }));
      form.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
    });
    const composer = box.locator("#capture-main");
    await composer.getByText("Фото.png, Текст.txt", { exact: true }).waitFor();
    await composer.getByRole("button", { name: "Прикрепить файлы" }).click();
    await box.getByRole("dialog", { name: "Файлы для приложения" }).evaluate(dialog => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["Из буфера"], "Буфер.txt", { type: "text/plain" }));
      dialog.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: transfer }));
    });
    await composer.getByText("Фото.png, Текст.txt, Буфер.txt", { exact: true }).waitFor();
    await composer.locator(".hub-capture__input").fill("Из теста #проект");
    await composer.locator(".hub-capture__send").click();
    await box.evaluate(() => window.__hubShell.go("triage"));
    const photo = box.getByRole("img", { name: "Фото.png" });
    await photo.waitFor();
    assert(await photo.evaluate(img => img.naturalWidth === 1), "фото открывается из файла в Корзине");
    const item = await box.evaluate(() => window.__hubShell.state.items[0]);

    await box.keyboard.press("2");
    await box.getByText("Перенесено в «Когда-нибудь потом»", { exact: true }).waitFor();
    await box.keyboard.press("Control+z");
    await box.locator("#triage-item").getByText("Из теста #проект", { exact: true }).waitFor();
    await photo.waitFor();
    eq(await box.evaluate(() => window.__hubShell.state.deliveries.length), 0);

    await box.keyboard.press("6");
    await box.getByText("Перенесено в «Проекты»", { exact: true }).waitFor();
    await box.waitForFunction(async id => {
      const { state, core } = window.__hubShell;
      return !state.deliveries.length && (await core.get("nine-lists", `records/${id}`))?.list === "projects";
    }, item.id);
    await box.evaluate(() => window.__hubShell.openApp("nine-lists"));
    const app = box.frameLocator('iframe[data-app="nine-lists"]');
    const projects = app.getByRole("button", { name: "Проекты", exact: true });
    await projects.click();
    const record = app.locator(".lists-record").filter({ hasText: "Из теста #проект" });
    await app.getByLabel("Выбрать проект").getByText("Из теста #проект", { exact: true }).waitFor();
    await app.getByRole("button", { name: "Управление списком" }).click();
    await record.getByRole("button", { name: "Фото.png" }).click();
    const preview = app.getByRole("dialog", { name: "Фото.png" });
    await preview.getByRole("img", { name: "Фото.png" }).waitFor();
    const [download] = await Promise.all([box.waitForEvent("download"), preview.getByRole("link", { name: "Скачать" }).click()]);
    eq(download.suggestedFilename(), "Фото.png");
    assert((await readFile(await download.path())).subarray(1, 4).toString() === "PNG");
    await preview.getByRole("button", { name: "Закрыть" }).click();
    await preview.waitFor({ state: "hidden" });
    await record.getByRole("button", { name: "Из теста #проект", exact: true }).click();
    const details = app.getByRole("dialog", { name: "Изменить запись" });
    await details.locator("#entry-files img").waitFor();
    eq(await details.locator('textarea[name="text"]').inputValue(), "Из теста #проект");
    await details.locator('textarea[name="text"]').focus();
    await box.keyboard.press("Escape");
    await details.waitFor({ state: "hidden" });
    await projects.press("Control+z");
    await box.getByText("Карточка вернулась в Корзину", { exact: true }).waitFor();
    await record.waitFor({ state: "hidden" });
    const { restoredAt, ...restored } = await box.evaluate(() => window.__hubShell.state.items[0]);
    assert(Number.isFinite(Date.parse(restoredAt)), "явный возврат отличим от старой версии");
    eq(restored, item, "сохранены id, метки и метаданные вложений");
    await projects.focus();
    await box.keyboard.press("Escape");
    await box.locator("#screen-triage").waitFor();
    await photo.waitFor();
    await box.getByText("Текст.txt", { exact: true }).waitFor();
    await box.keyboard.press("Escape");
    await box.locator("#screen-today").waitFor();
  } finally { await box.close(); }
});

await test("Заметки загружаются по запросу и принимают записи без открытого окна", async () => {
  const box = await browser.newPage({ viewport: { width: 1200, height: 850 } });
  try {
    let appRequests = 0;
    box.on("request", request => { if (new URL(request.url()).pathname.startsWith("/hubapp/knowledge/")) appRequests++; });
    await box.addInitScript(() => {
      if (window !== window.top) return;
      localStorage.setItem("hubdev-keys", "test-device-entry");
      localStorage.setItem("hubdev-device-entry", "test-device-entry");
      for (const [id, title] of [["a", "Математика"], ["b", "Геометрия"]]) {
        localStorage.setItem(`hubdev:knowledge:notes/${id}`, JSON.stringify({
          id, title, body: "# Введение", createdAt: 1790000000000, updatedAt: 1790000000000,
        }));
      }
    });
    await box.goto(URL0);
    await box.locator('[data-act="expand-apps"]').click();
    const card = box.locator('[data-card="knowledge"]');
    await card.getByText("Заметок: 2", { exact: true }).waitFor();
    eq(appRequests, 0, "карточка готова без загрузки iframe");
    const delivery = await box.evaluate(async () => {
      const { state, host } = window.__hubShell;
      const target = host.targets().find(target => target.appId === "knowledge");
      return host.transfer(await state.add("Заметка из Корзины"), target);
    });
    await card.getByText("Заметок: 3", { exact: true }).waitFor();
    eq(appRequests, 0, "доставка не открывает «Заметки»");
    assert(await box.evaluate(delivery => window.__hubShell.host.undoTransfer(delivery), delivery));
    await card.getByText("Заметок: 2", { exact: true }).waitFor();

    await box.evaluate(() => window.__hubShell.openApp("knowledge", { open: "note", id: "a" }, "app.open"));
    const app = box.frameLocator('iframe[data-app="knowledge"]');
    const title = app.getByRole("textbox", { name: "Название заметки" });
    await title.waitFor();
    await app.locator('[data-note="b"]').evaluate(row => { row.referenceForTest = true; });
    await title.fill("Арифметика");
    eq(await app.locator("#note-list [data-note]").allTextContents(), ["Арифметика", "Геометрия"]);
    await app.getByRole("textbox", { name: "Текст заметки" }).fill("# Новый заголовок");
    await app.getByText("Сохранено", { exact: true }).waitFor();
    assert(await app.locator('[data-note="b"]').evaluate(row => row.referenceForTest), "чужая строка пережила правку и сохранение");
    await Promise.all([
      box.waitForResponse(response => /\/assets\/GraphView-.*\.js$/.test(response.url()) && response.ok()),
      app.locator("#graph-toggle").click(),
    ]);
    await app.locator("#graph:not([hidden])").waitFor();
  } finally { await box.close(); }
});

await test("Частичное обновление оболочки применяет выбранные ключи и удаления", async () => {
  const box = await browser.newPage();
  try {
    await box.addInitScript(() => {
      if (window !== window.top) return;
      localStorage.setItem("hubdev-keys", "test-device-entry");
      localStorage.setItem("hubdev-device-entry", "test-device-entry");
    });
    await box.goto(URL0);
    await box.locator("#screen-today:not([hidden])").waitFor();
    const result = await box.evaluate(async () => {
      const { core, state } = window.__hubShell;
      const kept = await state.add("Остаётся на устройстве");
      const removed = await state.add("Удалено на другом устройстве");
      await state.saveItem(kept);
      await state.saveItem(removed);
      await core.remove("hub", `inbox/${removed.id}`);
      await core.set("hub", "settings", { name: "Новое имя" });
      await core.set("hub", "conflicts/received", { ns: "repetition", key: "card", basis: { pc: 1 } });
      await state.loadChanges(["settings", `inbox/${removed.id}`, "conflicts/received"], () => true);
      return { item: state.items.map(item => item.id), kept: kept.id, name: state.settings.name, conflicts: state.conflicts.map(c => c.id) };
    });
    eq(result.item, [result.kept]);
    eq(result.name, "Новое имя");
    eq(result.conflicts, ["received"]);
  } finally { await box.close(); }
});

await test("Заметки: вставка, перетаскивание, просмотр и удаление картинок", async () => {
  const box = await browser.newPage({ viewport: { width: 1200, height: 850 } });
  try {
    await box.addInitScript(() => {
      if (window !== window.top) return;
      localStorage.setItem("hubdev-keys", "image-test");
      localStorage.setItem("hubdev-device-entry", "image-test");
    });
    await box.goto(URL0);
    await box.locator("#screen-today:not([hidden])").waitFor();
    await box.evaluate(() => window.__hubShell.openApp("knowledge"));
    const app = box.frameLocator('iframe[data-app="knowledge"]');
    await app.locator("#new-note").click();
    await app.locator("#title").fill("Картинки в заметке");
    const pixels = Array.from(await readFile(join(root, "src-tauri", "icons", "32x32.png")));
    const picker = box.getByRole("dialog", { name: "Файлы для приложения" });
    for (const [index, [type, name]] of [["drop", "Перетащено.png"], ["paste", "Из буфера.png"]].entries()) {
      await app.locator("#attach").click();
      await picker.waitFor();
      await picker.evaluate((dialog, { pixels, type, name }) => {
        const data = new DataTransfer();
        data.items.add(new File([Uint8Array.from(pixels)], name, { type: "image/png" }));
        dialog.dispatchEvent(type === "paste" ? new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data })
          : new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: data }));
      }, { pixels, type, name });
      await picker.waitFor({ state: "hidden" });
      await app.locator(".q-md-image").nth(index).waitFor();
      await app.locator("#attach:enabled").waitFor();
    }
    const editor = app.getByRole("textbox", { name: "Текст заметки" });
    await editor.evaluate((editor, pixels) => {
      const data = new DataTransfer();
      data.items.add(new File([Uint8Array.from(pixels)], "В редакторе.png", { type: "image/png" }));
      editor.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
    }, pixels);
    const embeds = app.locator(".q-md-image");
    await embeds.nth(2).waitFor();
    await app.getByText("Сохранено", { exact: true }).waitFor();
    eq(await app.locator("#note-list .tree-file").count(), 0, "изображения скрыты в дереве файлов");
    const open = embeds.first().getByRole("button", { name: "Открыть изображение" });
    await open.hover();
    eq(await open.evaluate(button => getComputedStyle(button, "::after").content), '"Открыть изображение"');
    await open.click();
    const preview = app.locator("#image-preview");
    await preview.waitFor();
    await waitFor(() => preview.locator("img").evaluate(img => img.naturalWidth === 32), 6000, "картинка открылась");
    await preview.getByRole("button", { name: "Закрыть" }).click();
    await embeds.first().getByRole("button", { name: "Изменить выравнивание" }).click();
    eq(await embeds.first().getAttribute("data-align"), "right");
    await embeds.first().getByRole("button", { name: "Изменить размер" }).click();
    assert(await embeds.first().locator(".q-md-image-wrap").evaluate(node => !!node.style.width), "размер изменился");
    await embeds.first().getByRole("button", { name: "Кадрировать", exact: true }).click();
    await embeds.first().getByRole("button", { name: "Отменить кадрирование" }).click();
    box.once("dialog", dialog => dialog.accept());
    await embeds.first().getByRole("button", { name: "Удалить изображение" }).click();
    await box.waitForFunction(async () => {
      const { core } = window.__hubShell;
      const { json, blobs } = await core.dump("knowledge", "attachments");
      return Object.keys(json).length === 2 && Object.keys(blobs).length === 2;
    });
    eq(await embeds.count(), 2);
    await embeds.first().getByRole("button", { name: "Показать Markdown" }).click();
    await waitFor(async () => (await editor.innerText()).includes("![[attachments/"), 5000, "исходная строка картинки раскрывается");
  } finally { await box.close(); }
});

await test("9 списков: читаемый текст и восстановление копии с вложением", async () => {
  const origin = await browser.newPage(), restored = await browser.newPage();
  const setup = async page => {
    await page.addInitScript(() => {
      if (window !== window.top) return;
      localStorage.setItem("hubdev-keys", "lists-test");
      localStorage.setItem("hubdev-device-entry", "lists-test");
    });
    await page.goto(URL0);
    await page.locator("#screen-today:not([hidden])").waitFor();
  };
  const frame = page => page.frameLocator('iframe[data-app="nine-lists"]');
  const menu = async (app, label) => {
    await app.getByRole("button", { name: "Действия списка" }).click();
    await app.locator("#menu").getByRole("button", { name: label }).click();
  };
  try {
    await setup(origin);
    await origin.evaluate(async () => {
      const { host, core, openApp } = window.__hubShell;
      const notes = [
        { id: "fresh", text: "Декабрьская запись", created: "2026-10-12T12:00:00Z", completedAt: "2026-12-05T12:00:00Z",
          attachments: [{ key: "attachments/fresh/0", name: "План.txt", type: "text/plain", size: 12 }] },
        { id: "old", text: "Ноябрьская запись", created: "2026-10-01T12:00:00Z", completedAt: "2026-11-02T12:00:00Z" },
      ];
      await core.set("nine-lists", "attachments/fresh/0", new Blob(["archive test"], { type: "text/plain" }));
      for (const note of notes) await core.set("nine-lists", `records/${note.id}`, { ...note, list: "done", tags: ["тест"] });
      await core.set("nine-lists", "organization", { sections: [
        { id: "soon", list: "someday", name: "Скоро станет актуальным", icon: "clock", color: "danger" },
      ], placements: {} });
      await core.set("nine-lists", "records/someday-test", {
        id: "someday-test", list: "someday", sectionId: "soon", text: "Разобрать идеи\r\nСравнить варианты ёлки 🌲", tags: ["идеи"],
        attachments: [{ key: "attachments/someday-test/0", name: "Черновик.txt", size: 12, type: "text/plain" }],
      });
      await core.set("nine-lists", "records/unassigned-test", {
        id: "unassigned-test", list: "someday", text: "Запись без подраздела",
      });
      await host.refreshData("nine-lists");
      openApp("nine-lists");
    });
    const app = frame(origin);
    await app.getByRole("button", { name: /Когда-нибудь потом/ }).click();
    const [textDownload] = await Promise.all([
      origin.waitForEvent("download"), menu(app, "Выгрузить список в TXT"),
    ]);
    eq(textDownload.suggestedFilename(), "Хаб-Когда-нибудь потом.txt");
    const bytes = await readFile(await textDownload.path());
    eq(bytes.subarray(0, 3).toString("hex"), "efbbbf", "метка кодировки UTF-8");
    const exported = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    eq(exported, "Разобрать идеи\r\nСравнить варианты ёлки 🌲\r\n\r\nЗапись без подраздела\r\n");

    await app.locator('[data-section="soon"]:visible').first().click();
    const [sectionDownload] = await Promise.all([
      origin.waitForEvent("download"), menu(app, "Выгрузить подраздел в TXT"),
    ]);
    eq(sectionDownload.suggestedFilename(), "Хаб-Когда-нибудь потом — Скоро станет актуальным.txt");
    const sectionText = await readFile(await sectionDownload.path(), "utf8");
    assert(sectionText.includes("Разобрать идеи") && !sectionText.includes("Запись без подраздела"));

    await app.getByRole("button", { name: "Обмен с ИИ" }).click();
    const [jsonDownload] = await Promise.all([
      origin.waitForEvent("download"), app.getByRole("button", { name: "Выгрузить JSON" }).click(),
    ]);
    const file = JSON.parse(await readFile(await jsonDownload.path(), "utf8"));
    eq(file.scope, { list: "someday", section: "soon" });
    eq(file.items.map(row => row.id), ["someday-test"]);
    assert(!JSON.stringify(file).includes("Черновик.txt"), "JSON не содержит вложений");
    file.items[0].text = "Разобрать идеи и сравнить варианты";
    file.items.push({ id: null, text: "Новая запись", sectionId: null });
    await app.locator("#exchange-input").fill(JSON.stringify(file));
    await app.locator("#exchange-review").click();
    await app.getByText("Переименовать — 1, добавить — 1, в мусор — 0.").waitFor();
    await app.locator("#exchange-apply").click();
    await app.getByRole("button", { name: "Разобрать идеи и сравнить варианты" }).waitFor();
    await app.getByRole("button", { name: "Новая запись", exact: true }).waitFor();
    const data = await origin.evaluate(async () => (await window.__hubShell.core.dump("nine-lists", "records")).json);
    eq(data["records/someday-test"].attachments[0].name, "Черновик.txt");
    eq(data["records/unassigned-test"].text, "Запись без подраздела");
    eq(Object.values(data).find(row => row.text === "Новая запись").sectionId, "soon");

    await app.getByRole("button", { name: "Обмен с ИИ" }).click();
    await app.locator("#exchange-input").fill(JSON.stringify(file));
    await app.locator("#exchange-review").click();
    await app.getByText("Выгрузите свежий JSON", { exact: false }).waitFor();
    assert(await app.locator("#exchange-apply").isHidden());
    const [nextJson] = await Promise.all([
      origin.waitForEvent("download"), app.getByRole("button", { name: "Выгрузить JSON" }).click(),
    ]);
    const next = JSON.parse(await readFile(await nextJson.path(), "utf8"));
    next.items = next.items.filter(row => row.id === "someday-test");
    await app.locator("#exchange-file").setInputFiles({ name: nextJson.suggestedFilename(),
      mimeType: "application/json", buffer: Buffer.from(JSON.stringify(next)) });
    await app.getByText("Переименовать — 0, добавить — 0, в мусор — 1.").waitFor();
    await origin.screenshot({ path: join(out, "list-ai-preview.png") });
    await app.locator("#exchange-apply").click();
    await app.getByRole("button", { name: "Новая запись", exact: true }).waitFor({ state: "hidden" });
    assert(await origin.evaluate(async () => Object.values((await window.__hubShell.core.dump("nine-lists", "records")).json)
      .find(row => row.text === "Новая запись").trashedAt));

    await app.getByRole("button", { name: /Сделано/ }).click();
    const december = app.locator('[data-month="2026-12"]'), november = app.locator('[data-month="2026-11"]');
    await december.waitFor();
    eq(await december.evaluate(summary => summary.parentElement.open), true);
    eq(await november.evaluate(summary => summary.parentElement.open), false);
    await november.click();
    await app.getByRole("button", { name: "Ноябрьская запись", exact: true }).waitFor();
    await november.click();
    await app.getByRole("button", { name: "Ноябрьская запись", exact: true }).waitFor({ state: "hidden" });
    await menu(app, "Сохранить копию с вложениями");
    const [download] = await Promise.all([
      origin.waitForEvent("download"), app.locator("#confirm-action").click(),
    ]);
    eq(download.suggestedFilename(), "Хаб-Сделано.hub-list");
    const backup = await download.path();
    eq((await readFile(backup)).subarray(0, 8).toString("ascii"), "HUBLIST\n", "заголовок прежнего формата");
    await setup(restored);
    await restored.evaluate(() => window.__hubShell.openApp("nine-lists"));
    const target = frame(restored);
    await menu(target, "Добавить из TXT, Markdown или копии");
    await target.locator("#list-archive").setInputFiles(backup);
    await target.locator('[data-month="2026-12"]').waitFor();
    await menu(target, "Добавить из TXT, Markdown или копии");
    await target.locator("#list-archive").setInputFiles(backup);
    await target.getByText("Записи из файла уже есть в Хабе", { exact: true }).waitFor();
    eq(await restored.evaluate(async () => Object.keys((await window.__hubShell.core.dump("nine-lists", "records")).json).length), 2);
    const attachment = await restored.evaluate(async () => {
      const { core } = window.__hubShell;
      const { attachments } = await core.get("nine-lists", "records/fresh");
      return (await core.get("nine-lists", attachments[0].key)).text();
    });
    eq(attachment, "archive test");
    await target.locator('[data-month="2026-11"]').waitFor();
    await target.getByRole("button", { name: /Когда-нибудь потом/ }).click();
    await menu(target, "Добавить из TXT, Markdown или копии");
    await target.locator("#list-archive").setInputFiles({ name: textDownload.suggestedFilename(), mimeType: "text/plain", buffer: bytes });
    await target.getByRole("button", { name: "Запись без подраздела", exact: true }).waitFor();
    await target.getByRole("button", { name: /Разобрать идеи/ }).waitFor();
    await target.getByRole("button", { name: "Сортировка" }).click();
    await target.getByRole("button", { name: "Вручную", exact: true }).click();
    await target.getByRole("button", { name: "Сортировка" }).click();
    assert(await target.getByRole("button", { name: "Вручную", exact: true }).getAttribute("aria-pressed") === "true");

  } finally { await Promise.all([origin.close(), restored.close()]); }
});

await test("Заметки: история из меню, вложения и общий мусор", async () => {
  const box = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true });
  try {
    await box.addInitScript(password => { if (window === window.top) localStorage.setItem("hubdev-keys", password); }, PASSWORD);
    await box.goto(URL0);
    await box.locator(".hub-lock").waitFor();
    await box.keyboard.press("Space");
    await box.fill(".hub-lock__form input", PASSWORD);
    await box.waitForFunction(() => window.__hubShell?.unlocked && window.__hubShell.host?.apps.has("knowledge"));
    await box.evaluate(() => window.__hubShell.openApp("knowledge"));
    await box.waitForFunction(() => window.__hubShell.host.frames.get("knowledge")?.watching);
    const app = box.frameLocator('iframe[data-app="knowledge"]');
    const openFiles = async () => {
      if (!(await app.locator("#file-panel").isVisible())) await app.getByRole("button", { name: "Файлы", exact: true }).click();
    };
    const title = app.getByRole("textbox", { name: "Название заметки" });
    const body = app.getByRole("textbox", { name: "Текст заметки" });
    await openFiles();
    await app.locator("#new-note").click();
    await title.fill("Конспект для восстановления");
    await title.press("Enter");
    await body.fill("Ключевой абзац");
    await app.getByText("Сохранено", { exact: true }).waitFor();
    const key = await box.evaluate(async () => Object.keys((await window.__hubShell.core.dump("knowledge", "notes")).json)[0]);
    const id = key.slice("notes/".length);
    await body.fill("Ключевой абзац и поправка");
    await app.getByText("Сохранено", { exact: true }).waitFor();

    const note = app.locator("#note-list").getByRole("button", { name: "Конспект для восстановления" });
    await openFiles();
    await note.click({ button: "right" });
    await app.getByRole("menuitem", { name: "История версий" }).click();
    const history = app.getByRole("dialog", { name: "История заметки" });
    await history.locator("summary").first().waitFor();
    await history.getByRole("button", { name: "Закрыть историю" }).click();
    await app.getByRole("button", { name: "Закрыть файлы" }).click();
    assert(await app.locator("#note-footer").count() === 0, "панель под заметкой убрана");
    assert(await app.locator("#document-toolbar").getByRole("button", { name: "Прикрепить файлы" }).isVisible(),
      "прикрепление доступно рядом с меню заметки");

    const move = async target => {
      await openFiles();
      await target.click({ button: "right" });
      await app.getByRole("menuitem", { name: "Удалить", exact: true }).click();
    };
    const openTrash = async () => {
      await openFiles();
      await app.getByRole("button", { name: "Действия с хранилищем" }).click();
      await app.getByRole("menuitem", { name: "Открыть мусор" }).click();
    };
    await move(note);
    await note.waitFor({ state: "hidden" });
    await openTrash();
    const lists = box.frameLocator('iframe[data-app="nine-lists"]');
    const row = lists.locator('[data-trash-origin="knowledge"]').filter({ hasText: "Конспект для восстановления" });
    await row.getByText("Заметки", { exact: true }).waitFor();
    await row.getByRole("button", { name: "Восстановить" }).click();
    await row.waitFor({ state: "hidden" });
    await box.evaluate(() => window.__hubShell.openApp("knowledge"));
    await openFiles();
    await note.click();
    eq(await body.innerText(), "Ключевой абзац и поправка");
    assert(await box.evaluate(async key => (await window.__hubShell.core.get("knowledge", key))?.body, key), "восстановлена заметка с прежним ключом");
    assert(await box.evaluate(async id => Object.keys((await window.__hubShell.core.dump("knowledge", `versions/${id}`)).json).length, id),
      "история заметки сохранена при восстановлении");

    await move(note);
    await openTrash();
    await row.getByRole("button", { name: "Удалить навсегда" }).click();
    const confirmation = lists.getByRole("dialog", { name: "Удалить запись навсегда?" });
    await box.evaluate(id => {
      const { core } = window.__hubShell;
      const original = core.remove.bind(core);
      core.remove = async (ns, key, ...args) => {
        if (ns === "knowledge" && key === `notes/${id}`) {
          core.remove = original;
          throw new Error("Пробная ошибка при удалении заметки");
        }
        return original(ns, key, ...args);
      };
    }, id);
    await confirmation.getByRole("button", { name: "Удалить навсегда" }).click();
    await confirmation.getByText("Пробная ошибка при удалении заметки").waitFor();
    await confirmation.getByRole("button", { name: "Отмена" }).click();
    await row.getByRole("button", { name: "Завершить удаление" }).click();
    await confirmation.getByRole("button", { name: "Удалить навсегда" }).click();
    await row.waitFor({ state: "hidden" });
    eq(await box.evaluate(async () => Object.keys((await window.__hubShell.core.dump("knowledge")).json)
      .filter(key => /^(notes|trash|versions)\//.test(key))), [],
      "заметка, отметка мусора и история удалены");

    await box.evaluate(() => window.__hubShell.openApp("knowledge"));
    await openFiles();
    await app.locator("#new-note").click();
    const blank = app.locator("#note-list").getByRole("button", { name: "Без названия", exact: true });
    await move(blank);
    await blank.waitFor({ state: "hidden" });
    await box.waitForFunction(async () => Object.values((await window.__hubShell.core.dump("knowledge", "trash")).json)
      .some(entry => entry.title === ""));

    await app.getByRole("button", { name: "Закрыть файлы" }).click();
    await app.locator("#mobile-add").click();
    await app.locator("#document-toolbar").getByRole("button", { name: "Прикрепить файлы" }).click();
    await box.getByRole("dialog", { name: "Файлы для приложения" }).getByLabel("Выбрать файлы")
      .setInputFiles({ name: "Материал.txt", mimeType: "text/plain", buffer: Buffer.from("Материал для заметки") });
    await openFiles();
    await app.locator("#note-list").getByRole("button", { name: "Материал.txt TXT" }).waitFor();
    await box.waitForFunction(async () => Object.values((await window.__hubShell.core.dump("knowledge", "notes")).json)
      .some(entry => entry.body.includes("Материал.txt")));
  } finally { await box.close(); }
});

await test("Хранилища и папки по умолчанию, перенос старой заметки с вложением", async () => {
  const box = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
  try {
    await box.goto(URL0);
    await box.getByRole("button", { name: /Начать без пароля/ }).click();
    await box.getByRole("button", { name: "Открыть Хаб", exact: true }).click();
    await box.waitForFunction(() => window.__hubShell?.unlocked && window.__hubShell.host?.apps.has("knowledge"));
    await box.evaluate(() => window.__hubShell.openApp("knowledge"));
    const app = box.frameLocator('iframe[data-app="knowledge"]');
    const picker = app.getByRole("dialog", { name: "Хранилища", exact: true });
    const files = app.getByRole("button", { name: "Файлы", exact: true });
    const menus = app.getByRole("button", { name: "Действия с хранилищем" });
    await files.click();
    await app.locator("#vault-select").click();
    eq(await picker.getByRole("button", { name: "Личное", exact: true }).getAttribute("aria-pressed"), "true");
    await picker.getByRole("button", { name: "Добавить хранилище" }).click();
    const create = app.getByRole("dialog", { name: "Новое хранилище" });
    await create.getByLabel("Название").fill("Учёба");
    await create.getByRole("button", { name: "Сохранить", exact: true }).click();
    await app.locator("#vault-label").getByText("Учёба", { exact: true }).waitFor();
    await app.locator("#new-folder").click();
    const folder = app.getByRole("textbox", { name: "Название папки" });
    await folder.fill("Конспекты");
    await folder.press("Enter");
    const folderRow = app.locator("#note-list").getByRole("button", { name: "Конспекты" });
    await folderRow.waitFor();
    assert((await folderRow.boundingBox()).height >= 44, "строка папки подходит для сенсорного ввода");
    await folderRow.dispatchEvent("pointerdown", { pointerType: "touch", isPrimary: true, clientX: 60, clientY: 165 });
    const touchMenu = app.getByRole("menuitem", { name: "Переименовать" });
    await touchMenu.waitFor();
    await touchMenu.press("Escape");
    await folderRow.dispatchEvent("pointerup", { pointerType: "touch", isPrimary: true });
    await menus.click();
    await app.getByRole("menuitem", { name: "Папки для новых заметок" }).click();
    const locations = app.getByRole("dialog", { name: "Папки для новых заметок" });
    for (const kind of ["manual", "incoming"]) {
      await locations.locator(`[name="${kind}Vault"]`).selectOption({ label: "Учёба" });
      await locations.locator(`[name="${kind}Folder"]`).selectOption({ label: "Конспекты" });
    }
    await locations.getByRole("button", { name: "Сохранить", exact: true }).click();
    await app.locator("#new-note").click();
    await app.getByRole("textbox", { name: "Название заметки" }).fill("Первый конспект");
    await app.getByText("Сохранено", { exact: true }).waitFor();
    assert(!(await app.locator("#file-panel").isVisible()), "телефон показывает редактор на всей ширине");
    const moved = await box.evaluate(async () => {
      const { core, host } = window.__hubShell;
      const key = "attachments/legacy-notebook/sample";
      const file = new Blob(["reference"], { type: "text/plain" });
      await core.set("nine-lists", key, file);
      await core.set("nine-lists", "records/legacy-notebook", { id: "legacy-notebook", list: "notes", text: "Старая заметка\nАбзац",
        created: "2026-10-01T10:00:00Z", attachments: [{ key, name: "Справка.txt", type: file.type, size: file.size }] });
      await host.migrateNotes(() => true);
      const old = await core.get("nine-lists", "records/legacy-notebook");
      const { json, blobs } = await core.dump("knowledge");
      const notes = Object.values(json).filter(entry => entry.body !== undefined);
      const note = notes.find(entry => entry.title === "Старая заметка");
      const copied = Object.keys(blobs).find(key => key.startsWith(`attachments/${note?.id}/`));
      return { removed: old == null, notes, file: copied && await (await core.get("knowledge", copied)).text() };
    });
    eq(moved.removed, true);
    eq(moved.file, "reference", "вложение скопировалось побайтно");
    eq(moved.notes.map(entry => entry.folderId), [moved.notes[0].folderId, moved.notes[0].folderId]);
    assert(moved.notes[0].folderId);
    const undone = await box.evaluate(async () => {
      const { core, state, host } = window.__hubShell;
      const raw = "  ## Многострочная заметка с длинным заголовком для списка, который целиком остаётся в тексте\n\nПродолжение с [[ссылкой]].";
      const item = await state.add(raw);
      const delivery = await state.deliver(item, { appId: "knowledge", type: "notes", name: "Заметки" }, 0);
      await host.flushDeliveries("knowledge");
      const notes = () => core.dump("knowledge", "notes").then(dump => Object.values(dump.json));
      const note = (await notes()).find(entry => entry.sourceCaptureId === item.id);
      if (!note) throw new Error("Заметка не принята");
      if ([...note.title].length > 60 || !note.title.endsWith("…") || !note.body.includes(raw.trim())) throw new Error("Заголовок и тело не сохранены раздельно");
      const restored = await host.undoTransfer(delivery);
      return { folder: note.folderId, restored, inbox: state.items.some(entry => entry.id === item.id),
        note: (await notes()).some(entry => entry.id === note.id) };
    });
    eq(undone, { folder: moved.notes[0].folderId, restored: true, inbox: true, note: false });
    await files.click();
    await app.locator("#vault-select").click();
    eq(await picker.getByRole("button", { name: "Учёба", exact: true }).getAttribute("aria-pressed"), "true");
    await picker.getByRole("button", { name: "Личное", exact: true }).click();
    await app.locator("#note-list").getByRole("button", { name: "Старая заметка" }).waitFor({ state: "hidden" });
    await app.locator("#vault-select").click();
    await picker.getByRole("button", { name: "Учёба", exact: true }).click();
    await menus.click();
    box.once("dialog", dialog => dialog.accept());
    await app.getByRole("menuitem", { name: "Удалить хранилище" }).click();
    await app.locator("#vault-label").getByText("Личное", { exact: true }).waitFor();
    await menus.click();
    await app.getByRole("menuitem", { name: "Открыть мусор" }).click();
    const trash = box.frameLocator('iframe[data-app="nine-lists"]').locator('[data-trash-origin="knowledge"]').filter({ hasText: "Учёба" });
    await trash.getByRole("button", { name: "Восстановить" }).click();
    await trash.waitFor({ state: "hidden" });
  } finally { await box.close(); }
});

await test("Проекты: шаги и задачи Корзины разделяют состояние выполнения", async () => {
  const box = await browser.newPage({ viewport: { width: 1000, height: 820 } });
  try {
    await box.addInitScript(password => {
      if (window !== window.top) return;
      localStorage.setItem("hubdev-keys", password);
      if (!sessionStorage.getItem("project-test")) {
        localStorage.setItem("hubdev:nine-lists:records/legacy-project", JSON.stringify({
          id: "legacy-project", list: "projects", text: "Поступление", outcome: "Получить документы", nextStep: "Собрать список вузов",
        }));
        sessionStorage.setItem("project-test", "1");
      }
    }, PASSWORD);
    async function openProjects() {
      await box.locator(".hub-lock").waitFor();
      await box.keyboard.press("Space");
      await box.fill(".hub-lock__form input", PASSWORD);
      await box.waitForFunction(() => window.__hubShell?.unlocked && window.__hubShell.host?.apps.has("nine-lists"));
      await box.evaluate(() => window.__hubShell.openApp("nine-lists"));
      await app.locator('[data-list="projects"]').click();
    }
    const app = box.frameLocator('iframe[data-app="nine-lists"]');
    await box.goto(URL0);
    await openProjects();
    eq(await app.getByLabel("Критерий завершения").inputValue(), "Получить документы");
    eq(await app.locator("#project-next-text").innerText(), "Собрать список вузов");
    await app.getByLabel("Декомпозиция").fill("Сроки\nДокументы");
    await app.getByRole("button", { name: "Добавить шаг" }).click();
    const second = app.getByRole("textbox", { name: "Шаг 2" });
    await second.fill("Записаться на консультацию");
    await second.press("Enter");
    await app.locator(".project-step").nth(1).getByRole("button", { name: "Перетащить шаг" }).press("ArrowUp");
    await app.locator("#project-next-text").getByText("Записаться на консультацию").waitFor();
    const first = app.locator(".project-step").first();
    await first.getByRole("button", { name: "Отправить шаг в Корзину" }).click();
    await first.getByText("В Корзине", { exact: true }).waitFor();
    eq(await box.evaluate(() => window.__hubShell.state.items.length), 1);
    assert(await first.getByRole("button", { name: "Отправить шаг в Корзину" }).isDisabled(), "повторная отправка недоступна");
    await box.evaluate(() => window.__hubShell.go("triage"));
    await box.getByRole("button", { name: "Готово", exact: true }).click();
    await box.waitForFunction(() => !window.__hubShell.state.items.length);
    await box.evaluate(() => window.__hubShell.openApp("nine-lists"));
    await first.getByRole("button", { name: "Отменить выполнение шага" }).waitFor({ timeout: 12000 });
    assert((await app.locator("#project-progress").innerText()).includes("50%"), "прогресс обновился из Корзины");
    await first.getByRole("button", { name: "Отменить выполнение шага" }).click();
    await app.locator('[data-list="backlog"]').click();
    await app.getByRole("button", { name: "Записаться на консультацию" }).waitFor();
    await box.reload();
    await openProjects();
    eq(await app.getByLabel("Декомпозиция").inputValue(), "Сроки\nДокументы");
    eq(await app.getByRole("textbox", { name: "Шаг 1" }).inputValue(), "Записаться на консультацию");
  } finally { await box.close(); }
});

await test("9 списков: направления разбора, календарь, сделано и восстановление мусора на телефоне", async () => {
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, deviceScaleFactor: 1 });
  try {
    await phone.addInitScript(password => { if (window === window.top) localStorage.setItem("hubdev-keys", password); }, PASSWORD);
    async function unlock() {
      await phone.locator(".hub-lock").waitFor();
      await phone.keyboard.press("Space");
      await phone.fill(".hub-lock__form input", PASSWORD);
      await phone.waitForFunction(() => window.__hubShell?.unlocked && window.__hubShell.host?.apps.has("nine-lists"));
    }
    await phone.goto(URL0);
    await unlock();
    const addThought = (text, attachment) => phone.evaluate(async ({ text, attachment }) => {
      const { state, go } = window.__hubShell;
      const item = attachment ? await state.addWithFiles(text, {}, [new File(["тест"], attachment, { type: "text/plain", lastModified: 1 })]) : await state.add(text);
      go("triage");
      return item;
    }, { text, attachment });
    await phone.locator('[data-act="expand-apps"]').click();
    await phone.locator('[data-card="nine-lists"]').getByText("Списки", { exact: true }).waitFor();
    const destinations = ["Бэклог", "Проекты", "Ожидание", "Когда-нибудь потом", "Заметки", "Календарь"];
    const byKey = ["Бэклог", "Когда-нибудь потом", "Заметки", "Календарь", "Ожидание", "Проекты"];
    const texts = ["Купить краску", "Собрать стеллаж", "Согласование", "Выучить итальянский", "Идея #конспект", "Встреча 31.12 в 15:00"];
    for (const [index, title] of destinations.entries()) {
      const item = await addThought(texts[index], index === 4 ? "идея.txt" : index === 0 ? "план.txt" : null);
      if (index === 0) eq(await phone.locator(".hub-target__name").allTextContents(), [...byKey, "Повторение", "Книги"]);
      const destination=phone.locator("[data-target]").filter({ has: phone.getByText(title, { exact: true }) });
      if(!await destination.isVisible())await phone.locator(".other-targets summary").click();
      await destination.click();
      await phone.waitForFunction(id => !window.__hubShell.state.items.some(item => item.id === id), item.id);
    }
    await addThought("Отправил документы");
    await phone.getByRole("button", { name: "Готово", exact: true }).click();
    await phone.waitForFunction(() => !window.__hubShell.state.items.length);
    await phone.evaluate(() => window.__hubShell.openApp("nine-lists"));
    const app = phone.frameLocator('iframe[data-app="nine-lists"]');
    const row = value => app.locator(".lists-record").filter({ hasText: value });
    eq((await app.locator("#tabs [data-list]").evaluateAll(tabs => tabs.map(tab => tab.dataset.list))).slice(0, 4),
      ["backlog", "projects", "waiting", "someday"], "порядок вкладок 9 списков");
    for (const index of [0, 2, 3, 1]) {
      await app.getByRole("button", { name: destinations[index], exact: true }).click();
      if (destinations[index] === "Проекты") await app.getByRole("button", { name: "Управление списком" }).click();
      await row(texts[index]).waitFor();
    }
    await row(texts[1]).getByRole("button", { name: "Действия записи" }).click();
    await app.getByRole("button", { name: "Изменить", exact: true }).click();
    await app.getByLabel("Результат проекта").fill("Полки стоят");
    await app.getByLabel("Первый шаг").fill("Снять размеры");
    await app.getByRole("button", { name: "Сохранить" }).click();
    await row(texts[1]).getByText("Снять размеры").waitFor();
    await app.getByRole("button", { name: "Ожидание", exact: true }).click();
    await row(texts[2]).getByRole("button", { name: "Готово" }).click();
    await app.getByRole("button", { name: "Сделано", exact: true }).click();
    await row("Отправил документы").waitFor();
    await row(texts[2]).waitFor();
    eq(await app.getByRole("button", { name: "Заметки", exact: true }).count(), 0);
    await phone.waitForFunction(async () => Object.values((await window.__hubShell.core.dump("knowledge", "notes")).json)
      .some(note => note.title === "Идея #конспект" && note.body.includes("идея.txt")));
    await app.getByRole("button", { name: "Бэклог", exact: true }).click();
    const search = app.getByRole("searchbox", { name: "Поиск по спискам" });
    await search.fill("РАЗМЕРЫ");
    await row(texts[1]).getByText("Проекты", { exact: true }).waitFor();
    await search.fill("краску ПЛАН.ТХТ");
    await app.getByText("Ничего не найдено").waitFor();
    await search.fill("краску ПЛАН.TXT");
    await row(texts[0]).getByText("Бэклог", { exact: true }).waitFor();
    eq(await app.locator(".lists-record").count(), 1);
    await app.getByRole("button", { name: "Очистить поиск" }).click();
    await app.getByRole("heading", { name: "Бэклог", exact: true }).waitFor();
    eq(await phone.evaluate(async () => Object.values((await window.__hubShell.core.dump("calendar")).json).find(event => event.title === "Встреча")?.time), "15:00");

    const discarded = await addThought("Черновик #вернуть", "черновик.txt");
    await phone.getByRole("button", { name: "В мусор" }).click();
    await phone.getByText("Корзина пуста").waitFor();
    await phone.getByRole("button", { name: "Мусор", exact: true }).click();
    await app.getByRole("heading", { name: "Мусор", exact: true }).waitFor();
    await row(discarded.text).getByRole("button", { name: "черновик.txt" }).waitFor();
    const box = await app.locator("body").evaluate(el => [el.scrollWidth, el.clientWidth]);
    assert(box[0] <= box[1], "списки не выходят за мобильный экран");
    await row(discarded.text).getByRole("button", { name: "Вернуть в Корзину" }).click();
    await app.getByText("Мусор пуст").waitFor();
    const restored = await phone.evaluate(async id => {
      const { state } = window.__hubShell;
      const item = state.items.find(entry => entry.id === id);
      return { item, bytes: await (await state.readAttachments(item))[0].text() };
    }, discarded.id);
    eq(restored.item, discarded, "восстановлена та же мысль с датой, метками и вложением");
    eq(restored.bytes, "тест");

    await app.getByRole("button", { name: "Бэклог", exact: true }).click();
    const permanentNote = row(texts[0]);
    const noteId = await permanentNote.getAttribute("data-id");
    const noteFile = `attachments/${noteId}/0`;
    assert(await phone.evaluate(async key => (await window.__hubShell.core.get("nine-lists", key)) instanceof Blob, noteFile), "вложение списка есть до удаления");
    await permanentNote.getByRole("button", { name: "Действия записи" }).click();
    await app.getByRole("button", { name: "В мусор", exact: true }).click();
    await app.getByRole("button", { name: "Мусор", exact: true }).click();
    await permanentNote.getByRole("button", { name: "Удалить навсегда" }).click();
    const confirmation = app.getByRole("dialog", { name: "Удалить запись навсегда?" });
    await confirmation.getByRole("button", { name: "Отмена" }).click();
    await permanentNote.getByRole("button", { name: "Восстановить" }).waitFor();
    await phone.evaluate(id => {
      const { core } = window.__hubShell;
      const original = core.remove.bind(core);
      core.remove = async (ns, key, ...args) => {
        if (ns === "nine-lists" && key === `records/${id}`) {
          core.remove = original;
          throw new Error("Пробная ошибка при удалении");
        }
        return original(ns, key, ...args);
      };
    }, noteId);
    await permanentNote.getByRole("button", { name: "Удалить навсегда" }).click();
    await confirmation.getByRole("button", { name: "Удалить навсегда" }).click();
    await confirmation.getByText("Пробная ошибка при удалении").waitFor();
    await confirmation.getByRole("button", { name: "Отмена" }).click();
    eq(await permanentNote.getByRole("button", { name: "Восстановить" }).count(), 0, "частично удалённую запись нельзя восстановить без вложений");
    await permanentNote.getByRole("button", { name: "Завершить удаление" }).click();
    await confirmation.getByRole("button", { name: "Удалить навсегда" }).click();
    await permanentNote.waitFor({ state: "hidden" });
    assert(await phone.evaluate(async id => {
      const { core } = window.__hubShell;
      return !await core.get("nine-lists", `records/${id}`) && !await core.get("nine-lists", `attachments/${id}/0`);
    }, noteId), "запись списка и её файл удалены из хранилища");

    const permanentInbox = await phone.evaluate(async () => {
      const { state } = window.__hubShell;
      const item = await state.addWithFiles("Удалить из Корзины", {}, [new File(["тест"], "мусор.txt", { type: "text/plain" })]);
      await state.setTrashed(item.id, true);
      return item;
    });
    const inboxRow = row(permanentInbox.text);
    await inboxRow.getByRole("button", { name: "мусор.txt" }).waitFor();
    await inboxRow.getByRole("button", { name: "Удалить навсегда" }).click();
    await confirmation.getByRole("button", { name: "Удалить навсегда" }).click();
    await inboxRow.waitFor({ state: "hidden" });
    assert(await phone.evaluate(async id => {
      const { core } = window.__hubShell;
      return !await core.get("hub", `inbox/${id}`) && !await core.get("hub", `inbox-files/${id}/0`);
    }, permanentInbox.id), "запись Корзины и её файл удалены из хранилища");

    const persisted = await addThought("Останется в мусоре");
    await phone.evaluate(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", code: "ArrowLeft", bubbles: true })));
    eq(await phone.locator("#triage-item").getAttribute("data-id"), persisted.id);
    await phone.getByRole("button", { name: "В мусор" }).click();
    await phone.waitForFunction(id => window.__hubShell.state.trashItems.some(item => item.id === id), persisted.id);
    await phone.reload();
    await unlock();
    await phone.evaluate(() => window.__hubShell.openApp("nine-lists"));
    await app.getByRole("button", { name: "Мусор", exact: true }).click();
    await row(persisted.text).waitFor();
    await app.getByRole("button", { name: "Проекты", exact: true }).click();
    await app.getByRole("button", { name: "Управление списком" }).click();
    await row(texts[1]).getByText("Снять размеры").waitFor();
    await phone.evaluate(async () => {
      const { core, host } = window.__hubShell;
      const key = "records/phone-change";
      await core.set("nine-lists", key, { id: "phone-change", list: "projects", text: "Проект с другого устройства", created: "2026-12-02T00:00:00Z" });
      await host.refreshData("nine-lists", [key]);
    });
    await row("Проект с другого устройства").waitFor();
  } finally { await phone.close(); }
});

await test("Задачи на день: только бэклог, переносы, поиск и выбор на нескольких страницах", async () => {
  const box = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
  try {
    await box.addInitScript(() => {
      if (top !== window) return;
      localStorage.setItem("hubdev-keys", "backlog-test");
      localStorage.setItem("hubdev-device-entry", "backlog-test");
    });
    await box.goto(URL0);
    await box.locator('[data-act="expand-apps"]').waitFor();
    const day = await box.evaluate(async () => {
      const { core } = window.__hubShell;
      const { dayDate } = await import("/js/my-day-data.js");
      const date = dayDate();
      const add = (id, list, text, extra = {}) => core.set("nine-lists", "records/"+id,
        {id,list,text,created:"2026-01-01T00:00:00Z",tags:[],...extra});
      await add("moved-in", "waiting", "Отчёт за неделю", {priority:2});
      await add("moved-out", "backlog", "Лишняя после переноса");
      await add("project", "projects", "Проект");
      await add("wait", "waiting", "Лишняя из ожидания");
      await add("later", "someday", "Лишняя на потом");
      await add("done", "done", "Лишняя завершённая");
      await add("already", "backlog", "Лишняя в плане", {planDate:date});
      await add("trash", "backlog", "Лишняя удалённая", {trashedAt:"2026-01-02"});
      await add("completed", "backlog", "Лишний шаг", {projectStep:{projectId:"project",stepId:"s"}});
      await core.set("nine-lists","project-steps/project/s",{completed:true});
      await core.set("nine-lists","organization",{
        sections:[{list:"backlog",id:"work",name:"Работа"}],
        placements:{"moved-in":{list:"backlog",sectionId:"work"},"moved-out":{list:"waiting"}}
      });
      for (let i=0;i<51;i++) await add("b"+i, "backlog", "Пункт "+i);
      return date;
    });
    await box.click('[data-act="expand-apps"]');
    const picker = box.getByRole("dialog",{name:"Добавить из бэклога"});
    await box.locator('[data-widget="backlog"]').click();
    const checks = picker.locator(".mw-choices input");
    await checks.first().waitFor();
    eq(await checks.count(),50);
    await picker.locator("[data-more-tasks]").click();
    eq(await checks.count(),52);
    eq(await picker.getByText(/Лишн/).count(),0);
    eq(await picker.locator("select[name=list]").count(),0);
    await picker.locator("label").filter({hasText:"Пункт 50"}).locator("input").check();
    await picker.locator("select[name=section]").selectOption("work");
    await picker.locator("select[name=priority]").selectOption("2");
    await picker.locator("[name=q]").fill("отчет");
    eq(await checks.count(),1);
    await checks.first().check();
    await picker.locator(".hub-btn--primary").click();
    await picker.waitFor({state:"detached"});
    const result = await box.evaluate(async () => {
      const {json} = await window.__hubShell.core.dump("nine-lists","records");
      return Object.values(json).filter(r=>r.planDate).map(r=>[r.id,r.planDate,r.list]).sort();
    });
    eq(result,[["already",day,"backlog"],["b50",day,"backlog"],["moved-in",day,"backlog"]]);
  } finally { await box.close(); }
});

await test("9 списков: 512 старых записей, подразделы, массовый перенос, поиск и восстановление", async () => {
  const box = await browser.newPage({ viewport: { width: 1140, height: 860 } });
  try {
    await box.addInitScript(password => { if (window === window.top) localStorage.setItem("hubdev-keys", password); }, PASSWORD);
    async function openLists() {
      await box.locator(".hub-lock").waitFor();
      await box.keyboard.press("Space");
      await box.fill(".hub-lock__form input", PASSWORD);
      await box.waitForFunction(() => window.__hubShell?.unlocked && window.__hubShell.host?.apps.has("nine-lists"));
    }
    await box.goto(URL0);
    await openLists();
    const legacy = { id: "legacy-0", list: "someday", text: "Старая запись 000", created: "2026-01-01T00:00:00.000Z", tags: ["идея"] };
    await box.evaluate(async first => {
      const { core, host, openApp } = window.__hubShell;
      for (let i = 0; i < 512; i++) {
        const id = `legacy-${i}`;
        await core.set("nine-lists", `records/${id}`, { ...first, id, text: `Старая запись ${String(i).padStart(3, "0")}` });
      }
      await host.reload("nine-lists");
      openApp("nine-lists");
    }, legacy);
    const app = box.frameLocator('iframe[data-app="nine-lists"]');
    const row = value => app.locator(".lists-record").filter({ hasText: value });
    const someday = app.getByRole("button", { name: "Когда-нибудь потом", exact: true });
    const section = name => app.locator("#section-nav").getByRole("button", { name: new RegExp(`^${name}( |$)`) });
    const menuAction = async (trigger, action) => {
      await trigger.click();
      await app.locator("#menu").getByRole("button", { name: action, exact: true }).click();
    };
    const createSection = async name => {
      const dialog = app.locator("#section-editor");
      await dialog.getByLabel("Название").fill(name);
      await dialog.getByRole("button", { name: "Сохранить" }).click();
    };
    await someday.click();
    await app.getByText("512 записей", { exact: true }).waitFor();
    eq(await app.locator(".lists-record").count(), 100);
    assert(!await app.locator("#sidebar").isVisible(), "нет пустой панели");
    await row(legacy.text).evaluate(element => { window.savedListRow = element; });
    await box.evaluate(()=>window.__hubShell.go("today"));
    await box.evaluate(()=>window.__hubShell.openApp("nine-lists"));
    assert(await row(legacy.text).evaluate(element => element === window.savedListRow), "возврат сохраняет строку");
    await app.locator("#lists-search").fill("Старая запись 000");
    await app.locator("#lists-search").fill("Старая запись 00");
    eq(await app.locator(".lists-record").count(), 15);
    await row(legacy.text).evaluate(element => { window.searchRow = element; });
    await app.locator("#lists-search").fill("Старая запись 000");
    assert(await row(legacy.text).evaluate(element => element === window.searchRow), "уточнение запроса сохраняет строку");
    await app.locator("#lists-search").fill("");
    eq(await app.locator(".lists-record").count(), 100);
    const height = await row(legacy.text).evaluate(element => element.getBoundingClientRect().height);
    assert(height >= 38 && height <= 42, `однострочная запись имеет высоту ${height}px`);
    await app.getByRole("button", { name: "Создать подраздел", exact: true }).click();
    await createSection("Чтение");
    await app.getByText("Подраздел пуст").waitFor();
    await section("Без подраздела").click();
    await row(legacy.text).waitFor();
    await menuAction(app.getByRole("button", { name: "Действия списка" }), "Создать подраздел");
    await createSection(" чтение ");
    await app.getByText("Подраздел с таким названием уже есть").waitFor();
    await createSection("Поездки");
    await section("Без подраздела").click();
    await app.getByRole("button", { name: "Распределить записи" }).click();
    await row(legacy.text).getByRole("checkbox").check();
    await row("Старая запись 001").getByRole("checkbox").check();
    await app.getByRole("button", { name: "Переместить", exact: true }).click();
    const move = app.locator("#move-dialog");
    await move.getByLabel("Подраздел назначения").selectOption({ label: "Чтение" });

    await box.evaluate(() => {
      const { core } = window.__hubShell;
      const original = core.set.bind(core);
      core.set = async (ns, key, ...args) => {
        if (ns === "nine-lists" && key === "organization") {
          core.set = original;
          throw new Error("Пробная ошибка записи");
        }
        return original(ns, key, ...args);
      };
    });
    await move.getByRole("button", { name: "Переместить", exact: true }).click();
    await move.getByText("Пробная ошибка записи").waitFor();
    eq(await app.locator("#section-nav [data-section][aria-pressed=true]").innerText(), "Без подраздела\n512");
    await move.getByRole("button", { name: "Переместить", exact: true }).click();
    await move.waitFor({ state: "hidden" });
    await app.getByRole("button",{name:"Отменить",exact:true}).click();
    await row(legacy.text).waitFor();
    await row("Старая запись 001").waitFor();
    eq(await app.locator("#section-nav [data-section][aria-pressed=true]").innerText(), "Без подраздела\n512");
    await app.getByRole("button", { name: "Распределить записи" }).click();
    await row(legacy.text).getByRole("checkbox").check();
    await row("Старая запись 001").getByRole("checkbox").check();
    await app.getByRole("button", { name: "Переместить", exact: true }).click();
    await move.getByLabel("Подраздел назначения").selectOption({ label: "Чтение" });
    await move.getByRole("button", { name: "Переместить", exact: true }).click();
    await move.waitFor({state:"hidden"});
    eq(await box.evaluate(id => window.__hubShell.core.get("nine-lists", `records/${id}`), legacy.id), legacy,
      "перенос не переписал исходную запись");
    await section("Чтение").click();
    await row(legacy.text).waitFor();
    eq(await app.locator(".lists-record").count(), 2);

    await app.getByRole("button", { name: "Обзор", exact: true }).click();
    const reading = app.locator(".lists-overview-card").filter({ hasText: "Чтение" });
    const unsorted = app.locator(".lists-overview-card").filter({ hasText: "Без подраздела" });
    eq(await unsorted.locator(".lists-preview > span").count(), 3);
    await menuAction(reading.getByRole("button", { name: "Действия подраздела" }), "Ниже");
    // saveOrganization renders after its asynchronous write, not when the menu closes.
    const headings = app.locator(".lists-overview-card strong");
    await waitFor(async () => (await headings.first().textContent()) === "Поездки", 6000, "новый порядок подразделов");
    eq((await headings.allTextContents()).slice(0, 2), ["Поездки", "Чтение"]);
    await box.reload();
    await openLists();
    await box.evaluate(() => window.__hubShell.openApp("nine-lists"));
    await someday.click();
    await reading.getByRole("button", { name: "Открыть подраздел «Чтение»" }).click();
    await row(legacy.text).waitFor();
    await row(legacy.text).getByRole("button", { name: "Готово", exact: true }).click();
    await app.getByRole("button", { name: "Отменить", exact: true }).click();
    await row(legacy.text).waitFor();

    await app.getByRole("searchbox", { name: "Поиск по спискам" }).fill("запись 000");
    await row(legacy.text).getByRole("button", { name: "Открыть в списке" }).click();
    await app.getByRole("heading", { name: "Чтение · 2" }).waitFor();
    await app.getByRole("button", { name: "Вернуться к результатам" }).click();
    await app.getByRole("heading", { name: "Результаты поиска" }).waitFor();
    await app.getByRole("button", { name: "Очистить поиск" }).click();

    await menuAction(row(legacy.text).getByRole("button", { name: "Действия записи" }), "В мусор");
    await row(legacy.text).waitFor({ state: "hidden" });
    await menuAction(app.locator("#content-menu"), "Удалить подраздел");
    await app.locator("#confirmation").getByRole("button", { name: "Удалить", exact: true }).click();
    await app.getByRole("button", { name: "Мусор", exact: true }).click();
    await row(legacy.text).getByRole("button", { name: "Восстановить" }).click();
    await row(legacy.text).waitFor({ state: "hidden" });
    await someday.click();
    await box.setViewportSize({ width: 360, height: 740 });
    await app.locator("#mobile-sections").click();
    await section("Без подраздела").click();
    await row(legacy.text).waitFor();
    assert(await app.locator("body").evaluate(el => el.scrollWidth <= el.clientWidth), "содержимое помещается на 360px");
    const restored = await box.evaluate(id => window.__hubShell.core.get("nine-lists", `records/${id}`), legacy.id);
    eq([restored.text, restored.created, restored.list, restored.sectionId, restored.trashedAt],
      [legacy.text, legacy.created, legacy.list, null, undefined]);

    await menuAction(row(legacy.text).getByRole("button", { name: "Действия записи" }), "Переместить");
    await move.getByLabel("Список назначения").selectOption({ label: "Сделано" });
    assert(!await move.getByLabel("Подраздел назначения").isVisible(), "подразделы исходного списка недоступны");
    await move.getByRole("button", { name: "Переместить", exact: true }).click();
    await row(legacy.text).waitFor({ state: "hidden" });
    await app.getByRole("button", { name: "Сделано", exact: true }).click();
    await row(legacy.text).waitFor();
    eq(await row(legacy.text).getByRole("button", { name: "Готово", exact: true }).count(), 0);
  } finally { await box.close(); }
});

await test("9 списков: перетаскивание вверх, вниз и на вкладку с сохранением порядка", async () => {
  const box = await browser.newPage({ viewport: { width: 1140, height: 860 } });
  try {
    await box.addInitScript(password => { if (window === window.top) localStorage.setItem("hubdev-keys", password); }, PASSWORD);
    async function unlock() {
      await box.locator(".hub-lock").waitFor();
      await box.keyboard.press("Space");
      await box.fill(".hub-lock__form input", PASSWORD);
      await box.waitForFunction(() => window.__hubShell?.unlocked && window.__hubShell.host?.apps.has("nine-lists"));
    }
    await box.goto(URL0);
    await unlock();
    await box.evaluate(async () => {
      const { core, host, openApp } = window.__hubShell;
      for (let i = 1; i <= 3; i++) {
        const id = `drag-${i}`;
        await core.set("nine-lists", `records/${id}`, { id, list: "backlog", text: `Запись ${i}`, created: `2026-01-0${i}T00:00:00Z` });
      }
      await host.reload("nine-lists");
      openApp("nine-lists");
    });
    const app = box.frameLocator('iframe[data-app="nine-lists"]');
    const row = i => app.locator(`#records [data-id="drag-${i}"]`);
    const order = () => app.locator("#records .lists-text").allTextContents();
    await row(3).waitFor();
    eq(await order(), ["Запись 3", "Запись 2", "Запись 1"]);
    const start = await row(1).getByRole("button", { name: "Запись 1" }).boundingBox();
    const end = await row(3).boundingBox();
    await box.mouse.move(start.x + 37, start.y + 13);
    await box.mouse.down();
    await box.mouse.move(end.x + 70, end.y + 3);
    const carried = app.locator(".lists-drag-preview");
    await carried.waitFor();
    eq((await carried.locator(".lists-text").textContent()).trim(), "Запись 1", "за курсором остаётся видна перетаскиваемая запись");
    const atFirst = await carried.boundingBox();
    await box.mouse.move(end.x + 110, end.y + 6);
    const atSecond = await carried.boundingBox();
    assert(Math.abs(atSecond.x - atFirst.x - 40) <= 1 && Math.abs(atSecond.y - atFirst.y - 3) <= 1, "карточка движется вместе с указателем");
    await box.mouse.up();
    await waitFor(async () => (await order()).join() === "Запись 1,Запись 3,Запись 2", 4000, "перетащили выше");
    await carried.waitFor({ state: "hidden" });
    await row(3).dragTo(row(2), { sourcePosition: { x: 115, y: 15 }, targetPosition: { x: 70, y: 35 } });
    await waitFor(async () => (await order()).join() === "Запись 1,Запись 2,Запись 3", 4000, "перетащили ниже");
    await box.reload();
    await unlock();
    await box.evaluate(() => window.__hubShell.openApp("nine-lists"));
    await row(1).waitFor();
    eq(await order(), ["Запись 1", "Запись 2", "Запись 3"], "ручной порядок после перезапуска");
    await row(2).getByRole("button", { name: "Действия записи" }).dragTo(app.getByRole("button", { name: "Ожидание", exact: true }));
    await app.getByRole("button", { name: "Ожидание", exact: true, pressed: true }).waitFor();
    eq(await order(), ["Запись 2"], "другой список открылся после переноса");
    await app.getByRole("button", { name: "Бэклог", exact: true }).click();
    eq(await order(), ["Запись 1", "Запись 3"], "перемещённой записи больше нет в бэклоге");
    eq(await box.evaluate(async () => (await window.__hubShell.core.get("nine-lists", "organization")).placements["drag-2"].list),
      "waiting", "перенос сохранён для синхронизации");
  } finally { await box.close(); }
});

await browser.close();
server.kill();
console.log(`\n${passed} прошло, ${failed} упало`);
process.exit(failed ? 1 : 0);
