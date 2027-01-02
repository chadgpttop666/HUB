// Сквозной тест настоящего окна Tauri (Linux, WebKitGTK) через tauri-driver: два устройства,
// «Google Drive» изображает папка (HUB_SYNC_LOCAL). Нужны: tauri-driver, WebKitWebDriver, rclone, дисплей (Xvfb).
// Запуск: HUB_RCLONE=/путь/к/rclone DISPLAY=:99 node tests/tauri-e2e.mjs
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, rmSync, readdirSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const app = join(root, "src-tauri", "target", "debug", "hub");
const W = `/tmp/hub-e2e-${process.pid}`;
rmSync(W, { recursive: true, force: true });
for (const d of ["drive", "pc", "phone", "vault-pc", "vault-phone"]) mkdirSync(join(W, d), { recursive: true });
for (let i = 1; i <= 4; i++) writeFileSync(join(W, "vault-pc", `заметка ${i}.md`), `# Заметка ${i}\n`);

let failed = 0, passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.log(`  ✗ ${name}\n    ${String(e && e.stack || e).split("\n").slice(0, 3).join("\n    ")}`); }
}
const assert = (c, m) => { if (!c) throw new Error(m || "условие не выполнено"); };
const sleep = ms => new Promise(r => void setTimeout(r, ms));

function device(name, port) {
  const env = { ...process.env, HOME: join(W, name), XDG_DATA_HOME: join(W, name, "share"), HUB_SYNC_LOCAL: join(W, "drive") };
  const drv = spawn("dbus-run-session", ["--", "tauri-driver", "--port", String(port), "--native-port", String(port + 1)], { env, stdio: "ignore", detached: true });   // своя группа процессов — чтобы остановить и драйвер, и хаб
  const base = `http://127.0.0.1:${port}`;
  let sid = null;
  async function wd(method, path, body) {
    const r = await fetch(`${base}${path}`, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json();
    if (j.value && j.value.error) throw new Error(`${j.value.error}: ${j.value.message}`);
    return j.value;
  }
  return {
    name, drv,
    dataDir: join(W, name, "share", "local.hub.desktop"),
    async start() {
      // крестик в тестах закрывает хаб совсем, а не прячет в трей
      mkdirSync(this.dataDir, { recursive: true });
      writeFileSync(join(this.dataDir, "prefs.json"), JSON.stringify({ closeToTray: false, trayHintShown: true }));
      for (let i = 0; i < 50; i++) { try { await fetch(`${base}/status`); break; } catch { await sleep(200); } }
      const launch = performance.now();
      const s = await wd("POST", "/session", { capabilities: { alwaysMatch: { "tauri:options": { application: app } } } });
      sid = s.sessionId;
      if (process.env.HUB_TAURI_BENCH && name === "pc") {
        await this.until(has, 15000, "экран настройки", ".shell-setup");
        console.log("Tauri до первого экрана, мс", Math.round(performance.now()-launch));
      } else await sleep(2500);
    },
    js(fn, ...args) { return wd("POST", `/session/${sid}/execute/async`, { script: `const done = arguments[arguments.length - 1]; (${fn})(...Array.from(arguments).slice(0, -1)).then(v => done({ ok: v }), e => done({ err: String(e && e.message || e) }));`, args })
      .then(r => { if (r && r.err) throw new Error(r.err); return r && r.ok; }); },
    windows() { return wd("GET", `/session/${sid}/window/handles`); },
    currentWindow() { return wd("GET", `/session/${sid}/window`); },
    switchWindow(handle) { return wd("POST", `/session/${sid}/window`, { handle }); },
    async until(fn, ms = 20000, what = "условие", ...args) {
      const t0 = Date.now();
      for (;;) { try { if (await this.js(fn, ...args)) return; } catch { /* ещё нет */ } if (Date.now() - t0 > ms) throw new Error(`${this.name}: не дождались — ${what}`); await sleep(400); }
    },
    async shot(file) { const b64 = await wd("GET", `/session/${sid}/screenshot`); writeFileSync(join(root, "tests", "out", file), Buffer.from(b64, "base64")); },
    async stop() { try { await wd("DELETE", `/session/${sid}`); } catch { /* ничего */ } try { process.kill(-drv.pid, "SIGTERM"); } catch { drv.kill(); } },
  };
}

// заполнить поле и отправить форму — как пользователь, через DOM
const fill = async (sel, v) => { const el = document.querySelector(sel); el.focus(); el.value = v; el.dispatchEvent(new Event("input", { bubbles: true })); return true; };
const click = async sel => { document.querySelector(sel).click(); return true; };
const has = async sel => !!document.querySelector(sel);
const PW = "лес на рассвете у реки";

mkdirSync(join(root, "tests", "out"), { recursive: true });
console.log("Хаб в окне Tauri — два устройства");
const pc = device("pc", 4444), phone = device("phone", 4454);
let chronosWindow, miniWindow;
try {
  await pc.start();

  await test("ПК: первая настройка и подключение «Drive»", async () => {
    await pc.until(has, 15000, "экран настройки", ".shell-setup");
    await pc.js(click, '[data-choose="new"]');
    await pc.js(fill, "#su-name", "ПК");
    await pc.js(click, '.shell-setup [type="submit"]');
    await pc.until(has, 5000, "шаг пароля", "#su-p1");
    await pc.js(fill, "#su-p1", PW); await pc.js(fill, "#su-p2", PW);
    await pc.js(click, '.shell-setup [type="submit"]');
    await pc.until(has, 20000, "ключ восстановления", ".hub-key");
    await pc.js(async () => { const c = document.querySelector("#su-saved"); c.checked = true; c.dispatchEvent(new Event("change")); return true; });
    await pc.js(click, '.shell-setup [type="submit"]');
    await pc.until(has, 5000, "шаг Drive", '[data-step="drive"]');
    const canConnect = async () => !document.querySelector('[data-step="drive"]').disabled;
    assert(!(await pc.js(canConnect)), "Drive ждёт обе части OAuth-клиента");
    await pc.js(fill, "#gc-id", "hub-tests.apps.googleusercontent.com");
    assert(!(await pc.js(canConnect)), "одного Client ID недостаточно");
    await pc.js(fill, "#gc-secret", "hub-tests");
    await pc.js(click, '[data-step="drive"]');
    await pc.until(has, 20000, "«Сегодня»", "#screen-today:not([hidden])");
    for (let i = 0; i < 50 && !existsSync(join(W, "drive", "keys.json")); i++) await sleep(300);
    assert(existsSync(join(W, "drive", "keys.json")), "keys.json на «Drive»");
  });

  await test("Мелодия будильника сохраняется на устройстве и возвращается к системной", async () => {
    const result = await pc.js(async () => {
      const tone = (action, pcm) => window.__TAURI__.core.invoke("alarm_tone", { action, pcm });
      const samples = "\x01\x10".repeat(22050);
      try {
        await tone("save", btoa(samples));
        const wave = atob(await tone("read"));
        return wave.startsWith("RIFF") && wave.slice(44) === samples;
      } finally {
        await tone("reset");
      }
    });
    assert(result, "одна секунда моно PCM");
    assert(!existsSync(join(pc.dataDir, "alarm-tone.wav")), "запись удалена");
  });

  if (process.env.HUB_TAURI_BENCH) await test("Tauri, 20 разблокировок", async () => {
    const times = [];
    for (let i=0; i<20; i++) {
      await pc.js(async () => { window.__hubShell.lockNow(); return true; });
      await pc.until(has, 10000, "замок", ".hub-lock");
      await pc.js(click, ".shell-lock");
      await pc.until(has, 5000, "поле пароля", ".hub-lock__form:not([hidden]) input");
      times.push(await pc.js(async password => {
        const input = document.querySelector(".hub-lock__form input");
        const start = performance.now();
        input.focus();
        input.value = password;
        input.form.requestSubmit();
        while (!window.__hubShell.unlocked || !document.querySelector("#screen-today:not([hidden])")) {
          if (input.getAttribute("aria-invalid")==="true") throw Error("Ошибка входа");
          if (performance.now()-start>25000) throw Error("Нет главного экрана");
          await new Promise(resolve=>void setTimeout(resolve,30));
        }
        return performance.now()-start;
      }, PW));
      if ((i+1)%5===0) console.log("Пройдено разблокировок",i+1);
    }
    times.sort((a,b)=>a-b);
    console.log("Tauri вход, медиана и p95, мс", Math.round((times[9]+times[10])/2),Math.round(times[18]));
  });

  await test("ПК: карточка «Заметок» готова до открытия нативного iframe", async () => {
    await pc.until(async () => window.__hubShell.state.cards.knowledge?.main === "Заметок пока нет",
      10000, "карточка «Заметок» из хранилища");
    assert(await pc.js(async () => !window.__hubShell.host.frames.has("knowledge")), "iframe ещё не создан");
    await pc.js(async () => { window.__hubShell.openApp("knowledge"); return true; });
    await pc.until(async () => {
      const frame = window.__hubShell.host.frames.get("knowledge");
      return frame?.ticket && frame.watching;
    }, 10000, "Заметки открылись через нативный протокол");
    await pc.js(async () => { window.__hubShell.go("today"); return true; });
  });

  await test("ПК: мысль в корзину уходит на «Drive» зашифрованной", async () => {
    const t0 = await pc.js(async () => { await window.__hubShell.state.add("мысль с ПК для телефона"); return Date.now(); });
    await pc.until(async t0 => { const s = await window.__hubShell.core.syncStatus(); return s.lastSync > t0 + 500 && s.state === "idle"; }, 40000, "синхронизация после правки", t0)
      .catch(async e => { throw new Error(`${e.message}: ${JSON.stringify(await pc.js(async () => window.__hubShell.core.syncStatus()))}, t0=${t0}`); });
    const files = []; (function walk(d) { for (const f of readdirSync(d)) { const p = join(d, f); statSync(p).isDirectory() ? walk(p) : files.push(p); } })(join(W, "drive"));
    assert(files.length >= 2, `на «Drive» ключи и журнал: ${files.length}`);
    assert(!files.some(f => /changes|inbox|repetition/.test(f.slice(join(W, "drive", "crypt").length))), "имена зашифрованы");
    assert(!files.some(f => readFileSync(f).includes(Buffer.from("мысль с ПК"))), "содержимое зашифровано");
    const local = []; (function walk(d) { for (const f of readdirSync(d)) { const p = join(d, f); statSync(p).isDirectory() ? walk(p) : local.push(p); } })(join(pc.dataDir, "data"));
    assert(local.length && !local.some(f => readFileSync(f).includes(Buffer.from("мысль с ПК"))), "и на диске ПК данные зашифрованы");
    await pc.shot("t1-pc-today.png");
  });

  await test("ПК: поиск читает текст Корзины без служебных данных", async () => {
    const projection = await pc.js(async () => {
      const {core} = window.__hubShell;
      const full = await core.dump("hub", "inbox");
      const data = await core.dump("hub", "inbox", true);
      const key = Object.keys(full.json).find(k => full.json[k].text === "мысль с ПК для телефона");
      return Boolean(key && data.json[key]?.text === full.json[key].text &&
        full.json[key].device && !("device" in data.json[key]) &&
        Object.keys(data.basis).length === 0 && Object.keys(data.blobs).length === 0);
    });
    assert(projection, "текст доступен без данных об устройстве и истории версий");
  });

  await test("ПК: помеченная папка — пробный прогон и первая синхронизация", async () => {
    const id = await pc.js(async p => window.__hubShell.core.folderAdd(p, "Obsidian", "two-way", [".obsidian/workspace*.json"]), join(W, "vault-pc"));
    const pv = await pc.js(async id => window.__hubShell.core.folderPreview(id), id);
    assert(pv.upload.length === 5, `уйдёт 4 заметки и .hubsync: ${JSON.stringify(pv)}`);
    await pc.js(async id => window.__hubShell.core.folderSync(id, "start"), id);
    await pc.js(async () => { await window.__hubShell.core.syncNow(); return true; });
    await sleep(4000);
  });

  await phone.start();

  await test("Телефон: «Подключить к существующему» — ключи и данные с «Drive»", async () => {
    await phone.until(has, 15000, "экран настройки", ".shell-setup");
    await phone.js(click, '[data-choose="join"]');
    await phone.js(fill, "#gc-id", "hub-tests.apps.googleusercontent.com");
    await phone.js(fill, "#gc-secret", "hub-tests");
    await phone.js(click, '[data-step="google"]');
    await phone.until(async () => !document.querySelector('#screen-lock [type="submit"]').disabled, 8000, "вход в «Google»").catch(async e => {
      await phone.shot("t-fail-phone.png");
      throw new Error(`${e.message}: ${await phone.js(async () => document.querySelector("#su-jmsg") && document.querySelector("#su-jmsg").textContent)}`);
    });
    await phone.js(fill, "#su-jp", "не тот пароль");
    await phone.js(click, '#screen-lock [type="submit"]');
    await phone.until(async () => document.querySelector("#su-jmsg").textContent.includes("Неверный пароль"), 20000, "неверный пароль");
    await phone.js(fill, "#su-jp", PW);
    await phone.js(click, '#screen-lock [type="submit"]');
    await phone.until(has, 30000, "«Сегодня»", "#screen-today:not([hidden])");
    await phone.until(async () => window.__hubShell.state.items.some(i => i.text === "мысль с ПК для телефона"), 30000, "мысль с ПК пришла");
    await phone.until(async () => window.__hubShell.state.settings.name === "ПК", 10000, "имя с ПК не заменено пустым при подключении");
    await phone.shot("t2-phone-today.png");
  });

  await test("Телефон: папка с ПК — выбрать место, файлы приходят", async () => {
    await phone.until(async () => window.__hubShell.state.folders.length === 1, 10000, "описание папки пришло");
    const id = await phone.js(async () => window.__hubShell.state.folders[0].id);
    await phone.js(async (id, p) => window.__hubShell.core.folderPlace(id, p), id, join(W, "vault-phone"));
    const pv = await phone.js(async id => window.__hubShell.core.folderPreview(id), id);
    assert(pv.download.length === 5, `придёт 5: ${JSON.stringify(pv)}`);
    await phone.js(async id => window.__hubShell.core.folderSync(id, "start"), id);
    assert(readFileSync(join(W, "vault-phone", "заметка 3.md"), "utf8").includes("Заметка 3"), "заметка на месте");
    assert(existsSync(join(W, "vault-phone", ".hubsync")), "метка переехала");
  });

  await test("Обратно: мысль с телефона доходит до ПК, ПК перечитывает данные", async () => {
    // Сравниваем отметки ядра на каждом устройстве с его состоянием до записи.
    const progress = async () => {
      const { state, phase, pending, lastSent, lastReceived, problem, retryAt } = await window.__hubShell.core.syncStatus();
      return { state, phase, pending, lastSent, lastReceived, problem: problem?.kind, retryAt };
    };
    const before = await Promise.all([phone.js(progress), pc.js(progress)]);
    const id = await phone.js(async () => (await window.__hubShell.state.add("ответ с телефона")).id);
    assert(id, "телефон сохранил запись");
    try {
      await phone.until(async sent => {
        const s = await window.__hubShell.core.syncStatus();
        return s.lastSent?.at > sent && s.lastSent.count > 0 && s.pending === 0;
      }, 30000, "телефон отправил", before[0].lastSent?.at ?? 0);
      await pc.js(async () => { window.dispatchEvent(new Event("focus")); return true; });
      await pc.until(async (received, id) => {
        const { core, state } = window.__hubShell;
        const status = await core.syncStatus();
        return status.lastReceived?.at > received && state.items.some(i => i.id === id && i.text === "ответ с телефона");
      }, 40000, "ПК получил автоматически", before[1].lastReceived?.at ?? 0, id);
    } catch (error) {
      const after = await Promise.all([phone.js(progress), pc.js(progress)]);
      throw new Error(`${error.message}, телефон и ПК: ${JSON.stringify({ before, after })}`);
    }
  });

  await test("Пакет с вложением передаётся целиком, устаревшая правка отклоняется", async () => {
    const id = await pc.js(async () => {
      const { state, core } = window.__hubShell;
      const file = new File(["batch-120"], "пример.txt", { type:"text/plain" });
      const item = await state.addWithFiles("Проверка пакета", {}, [file]);
      const key = "inbox/" + item.id;
      const rejected = await core.batch("hub", [
        {key:"inbox/not-committed", value:{id:"not-committed"}, basis:{}},
        {key, value:{...item, text:"устаревшая"}, basis:{}},
      ]).then(() => false, () => true);
      if (!rejected || await core.get("hub","inbox/not-committed") || (await core.get("hub",key)).text !== item.text) {
        throw Error("Часть отклонённого пакета попала в базу");
      }
      await core.syncNow();
      return item.id;
    });
    await pc.until(async () => {
      const status = await window.__hubShell.core.syncStatus();
      return status.state === "idle" && status.pending === 0;
    }, 40000, "отправка пакета");
    await phone.js(async () => window.__hubShell.core.syncNow());
    await phone.until(async id => {
      const {state} = window.__hubShell;
      const item = state.items.find(entry => entry.id === id);
      return item?.text === "Проверка пакета" && await (await state.readAttachment(item, 0)).text() === "batch-120";
    }, 40000, "получены и запись, и файл", id);
    assert(await pc.js(async id => {
      const {state, core} = window.__hubShell;
      const removed = await state.take(id);
      return removed?.id === id && !await core.get("hub", "inbox-files/" + id + "/0") && !await core.get("hub", "inbox/" + id);
    }, id), "отмена удалила запись и вложение");

  });

  await test("Новый ключ восстановления доходит до Drive и второго устройства", async () => {
    const readKeys = dir => JSON.parse(readFileSync(join(dir, "keys.json"), "utf8"));
    const old = readKeys(pc.dataDir);
    const time = await pc.js(async password => {
      const start = Date.now();
      const code = await window.__hubShell.core.rotateRecovery(password);
      if (!/^(?:[0-9A-Z]{4}-){7}[0-9A-Z]{4}$/.test(code)) throw new Error("Неверный формат ключа");
      return start;
    }, PW);
    const next = readKeys(pc.dataDir);
    assert(next.byRecovery.ct !== old.byRecovery.ct, "новая обёртка ключа");
    assert(next.byPassword.ct === old.byPassword.ct, "пароль остался прежним");
    await pc.js(async () => window.__hubShell.core.syncNow());
    await pc.until(async time => {
      const state = await window.__hubShell.core.syncStatus();
      return state.lastSent?.at >= time && state.pending === 0;
    }, 40000, "обновление отправлено", time);
    const waitForKey = async (dir, label) => {
      const deadline = Date.now() + 40000;
      while (readKeys(dir).byRecovery.ct !== next.byRecovery.ct) {
        if (Date.now() >= deadline) throw new Error("Новый ключ не появился " + label);
        await sleep(500);
      }
    };
    await waitForKey(join(W, "drive"), "на Drive");
    await phone.js(async () => window.__hubShell.core.syncNow());
    await waitForKey(phone.dataDir, "на другом устройстве");
    assert(readKeys(phone.dataDir).byPassword.ct === old.byPassword.ct, "пароль второго устройства сохранён");
  });

  await test("9 списков: запись и мусор синхронизируются, восстановление доходит обратно", async () => {
    const ids = await pc.js(async () => {
      const { state, go } = window.__hubShell;
      const discarded = await state.add("Мусор с ПК");
      await state.setTrashed(discarded.id, true);
      const project = await state.add("Проект с ПК");
      go("triage");
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", code: "ArrowLeft", bubbles: true }));
      if (document.querySelector("#triage-item")?.dataset.id !== project.id) throw new Error("Выбрана другая мысль");
      const target = [...document.querySelectorAll("[data-target]")].find(button => button.querySelector(".hub-target__name")?.textContent === "Проекты");
      if (!target) throw new Error("Цель «Проекты» отсутствует");
      target.click();
      return { project: project.id, discarded: discarded.id };
    });
    await pc.until(async id => (await window.__hubShell.core.get("nine-lists", `records/${id}`))?.list === "projects",
      12000, "проект принят из Корзины", ids.project);
    await phone.js(async () => {
      window.__hubShell.openApp("nine-lists");
      return true;
    });
    const frame = await phone.js(async () => document.querySelector('iframe[data-app="nine-lists"]')?.title);
    assert(frame === "9 списков", "на втором устройстве есть приложение");
    await pc.js(async () => window.__hubShell.core.syncNow());
    await phone.js(async () => window.__hubShell.core.syncNow());
    await phone.until(async id => (await window.__hubShell.core.get("nine-lists", `records/${id}`))?.list === "projects",
      30000, "проект получен", ids.project);
    await phone.until(async id => window.__hubShell.state.trashItems.some(item => item.id === id),
      30000, "мусор получен", ids.discarded);
    assert(await phone.js(async id => !window.__hubShell.state.visibleItems().some(item => item.id === id), ids.discarded), "мусор не отображается во входящих");
    const restoredAt = await phone.js(async id => {
      const start = Date.now();
      if (!await window.__hubShell.state.setTrashed(id, false)) throw new Error("Запись не восстановлена");
      return start;
    }, ids.discarded);
    await phone.js(async () => window.__hubShell.core.syncNow());
    await phone.until(async at => {
      const status = await window.__hubShell.core.syncStatus();
      return status.lastSent?.at >= at && status.pending === 0;
    }, 40000, "телефон отправил восстановленную запись", restoredAt);
    await pc.js(async () => window.__hubShell.core.syncNow());
    await pc.until(async id => window.__hubShell.state.visibleItems().some(item => item.id === id && item.text === "Мусор с ПК"),
      40000, "на ПК вернулась та же запись", ids.discarded).catch(async error => {
      const status = await pc.js(async id => ({
        item: await window.__hubShell.core.get("hub", `inbox/${id}`),
        conflicts: window.__hubShell.state.conflicts.filter(conflict => conflict.key === `inbox/${id}`),
      }), ids.discarded);
      throw new Error(`${error.message}: ${JSON.stringify(status)}`);
    });
  });

  await test("ПК: отдельное окно Хроноса запускает занятие и обновляет главное окно", async () => {
    const main = await pc.currentWindow();
    const before = await pc.windows();
    await pc.js(async () => { window.__hubShell.go("settings"); await window.__hubShell.core.openChronosPopup(); return true; });
    for (let i = 0; i < 30 && !chronosWindow; i++) {
      chronosWindow = (await pc.windows()).find(handle => !before.includes(handle));
      if (!chronosWindow) await sleep(250);
    }
    assert(chronosWindow, "появилось новое нативное окно");
    try {
      await pc.switchWindow(chronosWindow);
      assert(await pc.js(async () => location.pathname.endsWith("/chronos-popup.html")), "окно открывает быстрые занятия");
      await pc.until(has, 10000, "форма готова", "[data-chronos-ready]");
      assert(await pc.js(async () => !document.querySelector("iframe")), "журнал не загружается в отдельном окне");
      await pc.js(async () => {
        document.querySelector("#quick-input").value = "Занятие из отдельного окна";
        document.querySelector("#quick-form").requestSubmit(document.querySelector("#quick-start"));
        return true;
      });
      await pc.until(async () => document.querySelector("#timer-name")?.textContent === "Занятие из отдельного окна" &&
        !document.querySelector('[data-action="pause"]').hidden, 5000, "таймер запустился");
      await pc.shot("t5-chronos-popup.png");
    } finally { await pc.switchWindow(main); }
    await pc.until(async () => window.__hubShell.state.cards.chronos?.main === "Занятие из отдельного окна",
      12000, "главное окно получило запись");
    assert(await pc.js(async () => document.documentElement.dataset.view === "settings"), "экран главного окна сохранился");
    assert(await pc.js(async () => {
      const now = Date.now(), bounds = [now-86400000,now+1];
      const {core} = window.__hubShell;
      const {json} = await core.dashboard("calendar",["2026-12-28"]);
      if (!json || !(await core.activitySuggestions("отдельного")).includes("Занятие из отдельного окна")) return false;
      const home = await core.historyReport(bounds,true,now);
      const report = await core.historyReport(bounds,false,now);
      const journal = await core.journal(bounds,now);
      if (!journal.current || journal.current.id !== home.facts.current) return false;
      if (!await core.categoryRange([],{},[],journal.current.name)) return false;
      const [range] = await core.calendarRange({bounds,now,hour:0,minute:0,layer:"fact",facts:true,
        dates:["2026-12-28","2026-12-29"],today:"2026-12-29"});
      if (!range.entries.some(r=>r.id===journal.current.id && !("taskId" in r))) return false;
      const series=await core.reportSeries({dates:["2026-12-28"],bounds,books:[],tasks:[]});
      if (series.reviews[0].answers!==0 || series.books[0].minutes!==null) return false;
      const [filtered]=await core.rankSearch("#елка @2026-12",[["a","Ёлка",[]],["b","Нет",[]]],
        {alternate:"",fields:[["елка",["Ёлка"],"2026-12-28"],["нет",["елка"],"2026-11-28"]]});
      if (filtered.join()!=="0") return false;
      const [order,back] = await core.rankSearch("елка",[["a","Ёлка дома",["b","none"]],["b","Ёлка",[]]]);
      if (order.join()!=="1,0" || JSON.stringify(back)!=="[[1,0]]") return false;
      const hits = await core.searchCandidates("chronos",[["отдельного","окна"]],[]);
      if (hits["records/r-"+home.facts.current]?.name !== "Занятие из отдельного окна") return false;
      if (Object.keys(await core.searchCandidates("chronos",[["__absent_190__"]],[])).length) return false;
      return home.facts.current && home.facts.current === report.facts.current
        && home.json["records/r-"+home.facts.current]?.name === "Занятие из отдельного окна"
        && report.json === undefined;
    }), "нативная сводка и статистика видят один таймер");
    await pc.js(async () => {
      await window.__hubShell.core.set("chronos", "settings/pinned", ["Закреплено в главном окне"]);
      await window.__hubShell.core.openChronosPopup();
      return true;
    });
    assert((await pc.windows()).length === before.length + 1, "повторное открытие использует то же окно");
    try {
      await pc.switchWindow(chronosWindow);
      await pc.until(async () => document.querySelector("#pinned")?.textContent.includes("Закреплено в главном окне"),
        5000, "закрепления обновляются и в отдельном окне");
      assert(await pc.js(async () => {
        const hits = await window.__TAURI__.core.invoke("activity_suggestions", {query:"отдельного"});
        return hits.includes("Занятие из отдельного окна") && hits.length <= 5;
      }), "быстрое окно получает только подходящие названия");
    } finally { await pc.switchWindow(main); }
  });

  await test("ПК: замок и вход", async () => {
    await pc.js(async () => window.__hubShell.core.desktopSet({ chronosWhenLocked: true }));
    await pc.js(async () => { window.__hubShell.lockNow(); return true; });
    await pc.until(has, 5000, "экран входа", ".hub-lock");
    await pc.shot("t3-pc-lock.png");
    const main = await pc.currentWindow();
    await pc.js(async () => window.__hubShell.core.openChronosPopup());
    assert((await pc.windows()).includes(chronosWindow), "при блокировке используется то же окно Хроноса");
    try {
      await pc.switchWindow(chronosWindow);
      await pc.until(async () => document.querySelector("#pinned")?.textContent.includes("Закреплено в главном окне"),
        5000, "закрепления доступны без пароля");
      assert(await pc.js(async () => {
        try {
          const hits = await window.__TAURI__.core.invoke("activity_suggestions", {query:"отдельного"});
          return !hits.length;
        } catch { return true; }
      }), "подсказки из истории недоступны под замком");
      await pc.js(async () => {
        document.querySelector("#quick-input").value = "Занятие без пароля";
        document.querySelector("#quick-form").requestSubmit(document.querySelector("#quick-start"));
        return true;
      });
      await pc.until(async () => document.querySelector("#timer-name")?.textContent === "Занятие без пароля",
        5000, "запустился запертый таймер");
      await pc.js(click, "#edit-start");
      const newStart = await pc.js(async () => {
        const start = new Date(Date.now() - 180000);
        const pad = n => String(n).padStart(2, "0");
        const local = `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}T${pad(start.getHours())}:${pad(start.getMinutes())}:${pad(start.getSeconds())}`;
        document.querySelector("#started-at").value = local;
        document.querySelector("#start-form").requestSubmit();
        return +new Date(local);
      });
      await pc.until(async () => !document.querySelector("#start-dialog").open, 5000, "время изменено");
      await pc.until(async start => {
        const { active } = await window.__TAURI__.core.invoke("chronos_quick_view");
        return active.name === "Занятие без пароля" && active.startedAt === start && active.endedAt === null;
      }, 5000, "тот же таймер продолжает работать", newStart);
    } finally { await pc.switchWindow(main); }
    // мини-окно при запертом хабе: мысль запечатана ключом устройства и ждёт входа
    const before = await pc.windows();
    execFileSync("xdotool", ["key", "ctrl+alt+space"]);
    for (let i = 0; i < 30 && !miniWindow; i++) {
      miniWindow = (await pc.windows()).find(handle => !before.includes(handle));
      if (!miniWindow) await sleep(250);
    }
    assert(miniWindow, "горячая клавиша открыла окно записи мысли");
    let r;
    try {
      await pc.switchWindow(miniWindow);
      assert(await pc.js(async () => location.pathname.endsWith("/mini.html")), "окно записи мысли");
      r = await pc.js(async () => window.__TAURI__.core.invoke("quick_capture", {
        text: "секрет из мини-окна #тайна",
        files: [{ name: "пример.txt", type: "text/plain", lastModified: 1, data: btoa("test") }],
      }));
    } finally { await pc.switchWindow(main); }
    assert(r.status === "sealed", JSON.stringify(r));
    const pend = readdirSync(join(pc.dataDir, "pending"));
    assert(pend.length === 1 && pend[0].endsWith(".bin"), String(pend));
    assert(!readFileSync(join(pc.dataDir, "pending", pend[0])).toString("latin1").includes("секрет"), "на диске не читается");
    await pc.js(async () => { document.querySelector(".shell-lock").click(); return true; });
    await pc.until(has, 3000, "поле пароля", ".hub-lock__form:not([hidden]) input");
    assert(await pc.js(async password => {
      const {core} = window.__hubShell;
      let seen = false;
      const opened = await core.autoUnlock(password, () => { seen = true; return false; });
      return seen && !opened && !(await core.status()).unlocked;
    }, PW), "отменённое подтверждение оставляет профиль закрытым");
    await pc.js(fill, ".hub-lock__form input", PW);
    await pc.until(has, 20000, "«Сегодня» после автоматического входа", "#screen-today:not([hidden])");
    await pc.until(async () => window.__hubShell.state.items.some(i => i.text === "секрет из мини-окна #тайна" && i.tags[0] === "тайна"), 5000, "мысль из мини-окна в корзине");
    assert(await pc.js(async () => window.__hubShell.state.items.find(i => i.tags.includes("тайна")).attachments[0].name === "пример.txt"), "файл пришёл вместе с мыслью");
    await pc.until(async () => window.__hubShell.state.cards.chronos?.main === "Занятие без пароля", 10000, "таймер из быстрого окна появился после входа");
    assert(readdirSync(join(pc.dataDir, "pending")).length === 0, "файл мысли удалён");
    let r2;
    try {
      await pc.switchWindow(miniWindow);
      r2 = await pc.js(async () => window.__TAURI__.core.invoke("quick_capture", { text: "открытая мысль" }));
    } finally { await pc.switchWindow(main); }
    assert(r2.status === "saved", JSON.stringify(r2));
    await pc.until(async () => window.__hubShell.state.items.some(i => i.text === "открытая мысль"), 5000, "оболочка увидела мысль из мини-окна");
  });
  await test("ПК: установка приложения из папки — проверка, установка, карточка", async () => {
    const dir = join(root, "templates", "app");
    const p = await pc.js(async d => window.__hubShell.core.inspectPackage(d), dir);
    assert(p.kind === "app" && p.id === "notes-template" && p.errors.length === 0 && p.warnings.length === 0, JSON.stringify(p));
    await pc.js(async token => window.__hubShell.core.installPackage(token), p.token);
    await pc.until(async () => (await window.__hubShell.core.apps()).some(a => a.id === "notes-template" && a.source === "installed"), 5000, "в списке приложений");
    await pc.js(async () => { window.__hubShell.openApp("notes-template"); return true; });
    await pc.until(async () => !!window.__hubShell.state.cards["notes-template"] || document.querySelector('[data-card="notes-template"]'), 15000, "приложение запустилось и прислало карточку").catch(async e => {
      await pc.shot("t-fail-install.png");
      console.log("    состояние:", await pc.js(async () => JSON.stringify({ view: document.documentElement.dataset.view, cards: Object.keys(window.__hubShell.state.cards), frames: [...document.querySelectorAll("iframe")].map(f => f.title + ":" + f.hidden), title: document.querySelector("#appbar-title").textContent })));
      throw e;
    });
    await pc.shot("t4-pc-installed.png");
  });

  await test("Телефон: установленное на ПК приложение приезжает синхронизацией", async () => {
    await pc.js(async () => { await window.__hubShell.core.syncNow(); return true; });
    await sleep(6000);
    await phone.js(async () => { await window.__hubShell.core.syncNow(); return true; });
    await phone.until(async () => (await window.__hubShell.core.apps()).some(a => a.id === "notes-template"), 40000, "приложение на телефоне");
  });

  await test("ПК: безопасный запуск изолирует установленное приложение без удаления данных", async () => {
    await pc.js(async () => {
      await window.__hubShell.core.set("notes-template","check-safe",{value:42});
      return true;
    });
    for (const safe of [true,false]) {
      await pc.js(async enabled => {
        if(enabled) localStorage.setItem("hub:safe-boot","1");
        else localStorage.removeItem("hub:safe-boot");
        window.beforeRestart=true;
        setTimeout(()=>location.reload(),100);
        return true;
      },safe);
      await pc.until(async enabled => {
        const shell=window.__hubShell;
        if(window.beforeRestart || !shell?.unlocked || !shell.host?.apps.has("calendar")) return false;
        return shell.host.apps.has("notes-template")===!enabled;
      },20000,"список приложений после перезапуска",safe);
      assert(await pc.js(async () => {
        const core=window.__hubShell.core;
        return (await core.apps()).some(a=>a.id==="notes-template" && a.source==="installed") &&
          (await core.get("notes-template","check-safe"))?.value===42;
      }),"данные расширения сохранены");
      if(safe) assert(await pc.js(async()=>!document.querySelector('iframe[data-app="notes-template"]')),"нет фонового фрейма");
    }
  });

  await test("ПК: удаление приложения", async () => {
    await pc.js(async () => window.__hubShell.core.uninstallApp("notes-template", true));
    await pc.until(async () => !(await window.__hubShell.core.apps()).some(a => a.id === "notes-template"), 5000, "приложение удалено");
  });
  await test("Телефон: заново скачать базу, сохранив местную тему и подключение", async () => {
    await phone.until(async () => (await window.__hubShell.core.syncStatus()).state === "idle", 30000, "завершён обычный обмен");
    const restored = await phone.js(async () => {
      const { core, state } = window.__hubShell;
      const key = "inbox/local-rebuild-test";
      await state.save("settings-local", { ...state.local, theme: "mist" });
      await core.set("hub", key, { id: "local-rebuild-test", text: "Только местная правка" });
      const preview = await core.syncRebuild();
      if (preview.installed || !preview.localOnly || !await core.get("hub", key)) throw Error("Нет безопасного сравнения");
      await core.syncRebuild(preview.token);
      const status = await core.syncStatus();
      const { json } = await core.dump("hub", "inbox");
      return {
        connected: status.configured,
        path: status.dataPath,
        local: Boolean(await core.get("hub", key)),
        remote: Object.values(json).some(item => item.text === "мысль с ПК для телефона"),
        theme: (await core.get("hub", "settings-local")).theme,
      };
    });
    assert(restored.connected && restored.remote && !restored.local, JSON.stringify(restored));
    await phone.js(async () => {
      const {core} = window.__hubShell;
      const [id] = (await core.syncStatus()).returnPoints;
      const diff = await core.syncRebuild(null, id);
      await core.syncRebuild(diff.token, id);
      if (!(await core.syncStatus()).paused || !await core.get("hub", "inbox/local-rebuild-test"))
        throw Error("После возврата потеряна правка или обмен не приостановлен");
      await core.syncResume();
      if ((await core.syncStatus()).paused) throw Error("Обмен остался на паузе");
    });
    assert(restored.theme === "mist" && restored.path.endsWith("/data"), JSON.stringify(restored));
  });
} finally {
  await pc.stop(); await phone.stop();
}
console.log(`\n${passed} прошло, ${failed} упало`);
process.exit(failed ? 1 : 0);
