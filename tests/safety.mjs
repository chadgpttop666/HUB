import { chromium } from "playwright";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { once } from "node:events";
const server=spawn(process.execPath,["scripts/dev-server.mjs"],{env:{...process.env,PORT:"6359"}});
await once(server.stdout,"data");
let browser;
try {
  browser=await chromium.launch();
  const page=await browser.newPage();
  page.setDefaultTimeout(6000);
  await page.goto("http://localhost:6359");
  const results=await page.evaluate(async () => {
    const {makePair,readPair,showPair}=await import("/js/pairing.js");
    const {diagnostics,recordFailure}=await import("/js/diagnostics.js");
    const sample={clientId:"test.apps.googleusercontent.com",clientSecret:"test-token",token:"forbidden"};
    const panel=document.createElement("section");document.body.append(panel);
    await showPair(panel,sample);
    const canvas=panel.querySelector("canvas");
    const {default:scan}=await import("/js/jsqr.js");
    const qr=scan(canvas.getContext("2d").getImageData(0,0,canvas.width,canvas.height).data,canvas.width,canvas.height).data;
    panel.querySelector("button").click();
    const code=panel.querySelector('[role="status"]').textContent;
    const good=await readPair(qr,code);
    const expired=await makePair(sample,Date.now()-400000);
    const failed=await Promise.all([[expired.qr,expired.code],["hub-drive-9."+qr,code],[qr,code.slice(1)],[qr.slice(0,-5),code]]
      .map(args=>readPair(...args).then(()=>false,()=>true)));
    const {setSyncStatus,syncPill}=await import("/js/syncui.js");
    setSyncStatus({configured:true,paused:true,state:"idle",lastSync:Date.now()});
    const paused=syncPill(0,"full").includes("Обмен приостановлен");
    const mock={state:"error",lastAttempt:123,problem:{kind:"my-secret",message:"test-token"},path:"/private/title",pending:3,transfer:{attachment:"mail@example.com"}};
    recordFailure(mock);
    recordFailure({...mock,lastAttempt:124,problem:{code:"space",kind:"error"}});
    return {paused,good,failed,log:diagnostics(mock),plain:qr.includes("test-token")||qr.includes(code)};
  });
  assert(results.paused);
  assert.deepEqual(results.good,{clientId:"test.apps.googleusercontent.com",clientSecret:"test-token"});
  assert(results.failed.every(Boolean) && !results.plain);
  assert(!/my-secret|test-token|private|title|@/.test(results.log));
  assert.equal(JSON.parse(results.log).errors[0].kind,"other");
  assert.equal(JSON.parse(results.log).errors[1].kind,"space");
  await page.getByRole("button",{name:/Подключить к существующему/}).click();
  await page.locator("[data-scan]").click();
  await page.getByText(/Камера недоступна/).waitFor();
  assert.equal(await page.locator("#gc-id").inputValue(),"");
  await page.addInitScript(()=>{window.__TAURI__={event:{listen:async()=>{}},core:{invoke:async cmd=>cmd==="hub_status"?{profileError:"Ошибка чтения",platform:"pc"}:undefined}};});
  await page.reload();
  await page.getByText("Не удалось открыть Хаб").waitFor();
  assert.equal(await page.locator("[data-choose]").count(),0);
  console.log("Профиль, QR, отказ камеры и обезличивание проверены");

  const hub = await browser.newPage({ viewport: { width: 1366, height: 800 } });
  hub.setDefaultTimeout(12000);
  await hub.addInitScript(() => { if (window === window.top) localStorage.setItem("hubdev-keys", "abc-test"); });
  await hub.goto("http://localhost:6359");
  async function unlock() {
    await hub.getByText("Нажмите любую клавишу").waitFor();
    await hub.keyboard.press("Space");
    await hub.fill(".hub-lock__form input", "abc-test");
    await hub.waitForFunction(() => window.__hubShell?.unlocked && window.__hubShell.host?.apps.has("knowledge"));
  }
  await unlock();
  await hub.evaluate(() => {
    const {core} = window.__hubShell;
    const set = core.set.bind(core);
    let failures = 2;
    core.set = async (ns, key, ...args) => {
      if (ns === "hub" && key.startsWith("inbox/") && failures-- > 0) throw new Error("Нет места");
      return set(ns, key, ...args);
    };
  });
  const capture = hub.locator("#capture-main .hub-capture__input");
  await capture.fill("Оставить текст");
  await capture.press("Enter");
  await hub.locator("#capture-main .hub-capture__note").filter({hasText: "Нет места"}).waitFor();
  assert.equal(await capture.inputValue(), "Оставить текст");
  assert.equal(await hub.evaluate(() => window.__hubShell.state.items.length), 0);
  await hub.keyboard.press("Control+k");
  const command = hub.locator("#cmd-q");
  await command.fill("Вторая мысль");
  await command.press("Control+Enter");
  await hub.locator("dialog.hub-command [role=alert]").filter({hasText:"Нет места"}).waitFor();
  assert.equal(await command.inputValue(), "Вторая мысль");
  assert.equal(await hub.evaluate(() => window.__hubShell.state.items.length), 0);
  await command.press("Control+Enter");
  await command.waitFor({state:"detached"});
  await capture.press("Enter");
  await hub.waitForFunction(() => window.__hubShell.state.items.length === 2);
  assert.equal(await capture.inputValue(), "");

  await hub.locator("#capture-main").evaluate(form => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["example"], "memo.txt", {type:"text/plain"}));
    form.dispatchEvent(new DragEvent("drop", {bubbles:true, cancelable:true, dataTransfer:transfer}));
  });
  await capture.fill("Запись с вложением");
  await capture.press("Enter");
  await hub.waitForFunction(() => window.__hubShell.state.items.length === 3);
  const fileKey = await hub.evaluate(() => "inbox-files/" + window.__hubShell.state.items.at(-1).id + "/0");
  assert.equal(await hub.evaluate(async key => (await window.__hubShell.core.get("hub", key))?.size, fileKey), 7);
  await capture.press("Control+z");
  await hub.waitForFunction(() => {
    const {state} = window.__hubShell;
    return state.items.length === 2 && state.pendingCaptures.size === 0;
  });
  assert.equal(await hub.evaluate(async key => !!await window.__hubShell.core.get("hub", key), fileKey), false);

  await hub.evaluate(() => window.__hubShell.openApp("knowledge"));
  const app = hub.frameLocator('iframe[data-app="knowledge"]');
  await hub.waitForFunction(() => window.__hubShell.host.frames.get("knowledge")?.watching);
  if (!await app.locator("#file-panel").isVisible()) await app.getByRole("button", {name:"Файлы",exact:true}).click();
  await app.locator("#new-note").click();
  const title = app.getByRole("textbox", {name:"Название заметки"});
  const body = app.getByRole("textbox", {name:"Текст заметки"});
  await title.fill("Контроль");
  await title.press("Enter");
  await body.fill("Начало");
  await app.getByText("Сохранено", {exact:true}).waitFor();
  // Задерживаем запись, вводим ещё текст и запираем до срабатывания таймера.
  await hub.evaluate(() => {
    const {core} = window.__hubShell;
    const set = core.set.bind(core);
    core.set = async (ns, key, ...args) => {
      if (ns === "knowledge" && key.startsWith("notes/") && !window.releaseNote) {
        await new Promise(resolve => { window.releaseNote = resolve; });
      }
      return set(ns, key, ...args);
    };
  });
  await body.fill("Изменение");
  await hub.waitForFunction(() => !!window.releaseNote);
  await body.fill("Последняя правка");
  await title.fill("Новое название");
  await hub.evaluate(() => { void window.__hubShell.lockNow(); window.releaseNote(); });
  await hub.waitForFunction(() => !window.__hubShell.unlocked);
  await unlock();
  const records = await hub.evaluate(async () => {
    const {core,state} = window.__hubShell;
    return {notes:Object.values((await core.dump("knowledge","notes")).json).map(v => [v.title,v.body]), items:state.items.length};
  });
  assert.deepEqual(records, {notes:[["Новое название","Последняя правка"]], items:2});
  console.log("Проверены повторная запись в Корзину и черновик при блокировке");

  await hub.evaluate(() => window.__hubShell.openApp("repetition"));
  const repetition = hub.frameLocator('iframe[data-app="repetition"]');
  await repetition.locator("#tab-rep").waitFor();
  await hub.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if ((key.endsWith("repetition:localstorage/rollback") && JSON.parse(value) === "bad") ||
          (key.includes("repetition:indexeddb/failure/s/") && JSON.parse(value)?.reject)) {
        throw new Error("Нет места");
      }
      return write.call(this, key, value);
    };
  });
  const atomic = await repetition.locator("body").evaluate(async () => {
    const { data } = hub;
    const notices = [];
    const stop = data.watch("batch/", (changes, source) => {
      if (source.source === "local") notices.push([changes.length, data.peek("batch/count")]);
    });
    await data.batch([{key:"batch/count", value:1}, {key:"batch/blob", value:new Blob(["abc"])}]);
    const file = await (await data.get("batch/blob")).text();
    const duplicate = await data.batch([{key:"batch/count", value:2}, {key:"batch/count", deleted:true}])
      .then(() => false, () => true);
    await data.batch([{key:"batch/count", value:3}, {key:"batch/blob", deleted:true}]);
    stop();
    return {notices, file, duplicate, keys:await data.keys("batch/")};
  });
  assert.deepEqual(atomic, {notices:[[2,1],[2,3]], file:"abc", duplicate:true, keys:["batch/count"]});
  const result = await repetition.locator("body").evaluate(async () => {
    localStorage.setItem("rollback", "first");
    localStorage.setItem("rollback", "bad");
    await hub.data.set("barrier", true);
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open("failure", 1);
      open.onupgradeneeded = () => open.result.createObjectStore("s");
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const tx = db.transaction("s", "readwrite");
    tx.objectStore("s").put({ ok:true }, 1);
    tx.objectStore("s").put({ reject:true }, 2);
    const outcome = await new Promise(resolve => {
      tx.oncomplete = () => resolve("complete");
      tx.onabort = () => resolve("abort");
    });
    return [localStorage.getItem("rollback"), hub.data.peek("localstorage/rollback"), outcome];
  });
  assert.deepEqual(result, ["first", "first", "abort"]);
  assert.deepEqual(await hub.evaluate(async () => {
    const {json} = await window.__hubShell.core.dump("repetition");
    return Object.keys(json).filter(key => key.startsWith("indexeddb/failure/s/"));
  }), []);
  console.log("Проверены отмена вложения, откат localStorage и отказ в середине транзакции IndexedDB");
} finally { await browser?.close();server.kill(); }
