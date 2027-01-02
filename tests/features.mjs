import assert from "node:assert/strict";
import { chromium } from "playwright";
import { spawn } from "node:child_process";
const port=7100+process.pid%1000;
const server=spawn(process.execPath,["scripts/dev-server.mjs"],{env:{...process.env,PORT:String(port)},stdio:["ignore","pipe","inherit"]});
let browser;
try {
  for await (const line of server.stdout) if(line.toString().includes("http://localhost:")) break;
  browser=await chromium.launch();
  const page=await browser.newPage({viewport:{width:539,height:362}});
  page.setDefaultTimeout(6000);
  page.on("pageerror",error=>console.error(error));
  await page.addInitScript(()=>{if(top===window)localStorage.setItem("hubdev-keys","test-feature");});
  await page.goto("http://localhost:"+port);
  await page.waitForSelector(".hub-lock");
  assert(await page.locator(".shell-lock").evaluate(el=>el.offsetWidth===el.clientWidth&&el.scrollHeight<=el.clientHeight));
  async function login(){
    await page.keyboard.press("x");
    await page.waitForSelector("[data-safe]");
    await page.fill(".hub-lock__form input","test-feature");
    await page.keyboard.press("Enter");
    await page.waitForSelector("#screen-today:not([hidden])");
  }
  await login();
  await page.setViewportSize({width:1100,height:800});
  await page.evaluate(async()=>{
    const c=window.__hubShell.core;
    await c.set("books","books/k",{id:"k",title:"Кант",status:"reading",created:1});
    await c.set("books","books/x",{id:"x",title:"Кант скрытый",hidden:true});
    await c.set("knowledge","notes/n",{id:"n",title:"Лекции",sourceBookId:"k"});
    await c.set("repetition","localstorage/tb-records",[{id:"r",title:"Кант старый"}]);
    await c.set("repetition","localstorage/tb-record%2Fr-r",{record:{id:"r",title:"Кант новый",knowledgeNoteId:"n"}});
    await c.set("chronos","records/r-c",{id:"c",name:"Кант таймер",bookId:"k"});
  });
  async function search(q){
    await page.keyboard.press("Control+k");await page.fill("#cmd-q",q);
    await page.waitForSelector("#cmd-list [data-links]");
  }
  await page.evaluate(async()=>{
    const c=window.__hubShell.core;
    await c.set("hub","day/goal/2026-03-01/g",{title:"План тест"});
    await c.set("statistics","dashboards/p",{title:"Панель тест",date:"2026-03-01"});
    await c.set("nine-lists","records/t",{id:"t",list:"backlog",text:"Список тест",created:"2026-03-01"});
    await c.set("calendar","events/t",{id:"t",title:"Встреча тест",date:"2026-03-01"});
  });
  await search("тест @2026-03-01");
  assert.equal(await page.locator("#cmd-list [data-links]").count(),4);
  await page.evaluate(async()=>{
    await window.__hubShell.core.set("nine-lists","records/t",{id:"t",list:"backlog",text:"Список тест",created:"2026-03-01",trashedAt:1});
    window.dispatchEvent(new Event("hub-search-refresh"));
  });
  await page.waitForFunction(()=>document.querySelectorAll("#cmd-list [data-links]").length===3);
  await page.keyboard.press("Escape");
  await search("кант");
  assert.equal(await page.locator("#cmd-list [data-links]").count(),3);
  assert.doesNotMatch(await page.innerText("#cmd-list"),/скрытый|старый/);
  await page.locator("[data-links]").first().click();
  await page.getByText("Заметки · Лекции").waitFor();
  await page.fill(".discovery-form [name=tags]","философия");
  await page.fill("[name=lookup]","новый");
  await page.getByText("+ Повторение · Кант новый").click();
  await page.locator(".discovery-form [type=submit]").click();
  await page.waitForSelector(".discovery-form",{state:"detached"});
  await page.evaluate(()=>window.__hubShell.core.set("books","books/k",{id:"k",title:"Иммануил",status:"reading",created:1}));
  await search("#философия");
  assert.match(await page.innerText("#cmd-list"),/Иммануил/);
  await page.evaluate(()=>{void window.__hubShell.lockNow();});
  await page.waitForSelector(".hub-lock");
  await page.waitForSelector("#cmd-q",{state:"detached"});
  await login();
  await search("новый");
  await page.locator("[data-links]").first().click();
  await page.getByText("Книги · Иммануил").waitFor();
  await page.keyboard.press("Escape");
  await page.evaluate(()=>window.__hubShell.go("settings"));
  await page.click('[data-section="settings-themes"]');
  assert(await page.locator("#settings-themes h2").evaluate(el=>document.activeElement===el));
  await page.setViewportSize({width:360,height:800});
  await page.selectOption("#settings-jump","settings-rules");
  assert(await page.locator("#settings-rules h2").evaluate(el=>document.activeElement===el));
  assert(await page.locator("#settings").evaluate(el=>el.clientWidth>=el.scrollWidth-1));
  await page.click("#rules-open");
  await page.check('[name=books]');
  await page.check('[name=calendar]');
  await page.click(".discovery-form .hub-btn--primary");
  await page.waitForSelector(".discovery-form",{state:"detached"});
  await page.evaluate(async()=>{
    const c=window.__hubShell.core;
    await c.set("books","books/k",{id:"k",title:"Иммануил",status:"read",finished:"2026-03-01"});
    const p=await c.get("hub","device/rules-v1");
    await c.set("hub","device/rules-v1",{...p,since:Date.now()-120000});
    const d=new Date(),iso=new Date(+d-d.getTimezoneOffset()*60000).toISOString();
    await c.set("calendar","events/e",{id:"e",title:"Конференция",date:iso.slice(0,10),time:iso.slice(11,16)});
    window.dispatchEvent(new Event("hub-rule-input"));
  });
  await page.waitForFunction(()=>Object.keys(localStorage).filter(k=>k.includes(":rule-events/")).length===2);
  await page.reload();await page.waitForSelector(".hub-lock");await login();
  await page.evaluate(()=>window.__hubShell.go("settings"));
  await page.click("#rules-open");
  await page.getByText("В Хронос",{exact:true}).waitFor();
  const tasks=()=>page.evaluate(async()=>Object.values((await window.__hubShell.core.dump("nine-lists","records")).json).filter(t=>t.id.startsWith("review-")));
  assert.equal((await tasks()).length,1);
  const task=(await tasks())[0];
  const setTask=t=>page.evaluate(t=>window.__hubShell.core.set("nine-lists","records/"+t.id,t),t);
  await setTask({...task,text:"Исправлено"});
  await page.getByText("Отменить задачу").click();
  await page.getByText(/Отмена пропущена/).waitFor();
  assert.equal((await tasks())[0].text,"Исправлено");
  await setTask(task);
  await page.getByText("Отменить задачу").click();
  await page.waitForFunction(()=>Object.keys(localStorage).some(k=>k.includes("records/review-")&&JSON.parse(localStorage[k]).trashedAt));
  console.log("OK · lock, search, links, rules, restart and undo");

  await page.evaluate(async () => {
    const {core, state, go} = window.__hubShell;
    go("today");
    for (let n = 0; n < 18; n++) {
      await core.set("books", "books/page-"+n, {id:"page-"+n, title:"Страничная выдача "+n});
    }
    const item = await state.add("Страничная выдача в Корзине");
    await core.set("hub", "conflicts/causal/inbox", {ns:"hub", key:"inbox/"+item.id});
    await core.set("knowledge", "folders/unknown", {id:"unknown", parent:null});
    await core.set("knowledge", "notes/unsafe", {title:"Страничная выдача в папке", folderId:"unknown"});
    await core.set("hub", "conflicts/causal/folder", {ns:"knowledge", key:"folders/unknown"});
    await core.set("knowledge","vaults/inactive",{id:"inactive",name:"Другое"});
    await core.set("knowledge","notes/inactive",{title:"Страничная выдача в другом хранилище",vaultId:"inactive"});
    await core.set("knowledge","folders/private",{id:"private",name:"Личное",private:true});
    await core.set("knowledge","notes/invisible",{title:"Страничная выдача в закрытой папке",folderId:"private"});
    await core.set("books", "books/private", {title:"Страничная выдача личная", private:true});
  });
  await search("Страничная выдача");
  const controls = page.locator("#cmd-list [data-links]");
  const titles = () => controls.evaluateAll(buttons => buttons.map(b => b.closest("[data-row]").querySelector("[data-title]").textContent));
  await page.addScriptTag({path:"node_modules/axe-core/axe.min.js"});
  const issues = await page.evaluate(async () => (await window.axe.run(".hub-command", {
    runOnly:{type:"tag",values:["wcag2a","wcag2aa","wcag21a","wcag21aa"]},
  })).violations.map(v => v.id));
  assert.deepEqual(issues, []);
  const first = await titles();
  assert.equal(first.length, 8);
  assert.match(await page.innerText("#cmd-list"), /1–8 из 18/);
  await page.locator('[data-more="next"]').click();
  const second = await titles();
  assert.match(await page.innerText("#cmd-list"), /9–16 из 18/);
  await page.locator('[data-more="previous"]').click();
  assert.deepEqual(await titles(), first);
  for (let i=0; i<2; i++) {
    for (let j=0; j<8; j++) await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
  }
  assert.match(await page.innerText("#cmd-list"), /17–18 из 18/);
  assert.deepEqual(new Set([...first, ...second, ...await titles()]),
    new Set(Array.from({length:18}, (_, i) => "Страничная выдача "+i)));
  await page.fill("#cmd-q", "Страничная выдача 11");
  assert.deepEqual(await titles(), ["Страничная выдача 11"]);
  await page.keyboard.press("Escape");

  // Значение связей могло измениться и вернуться к прежнему между открытием и сохранением.
  await page.evaluate(() => {
    const {core} = window.__hubShell;
    const key = "connections/books/k";
    const dump = core.dump.bind(core), keys = core.dumpKeys.bind(core), set = core.set.bind(core);
    window.testClock = 1;
    window.linkVersions = [];
    core.dump = async (ns,prefix,...args) => {
      const result = await dump(ns,prefix,...args);
      if (ns === "hub" && prefix === "connections") result.basis = {[key]:{pc:window.testClock}};
      return result;
    };
    core.dumpKeys = async (ns, list) => {
      const result = await keys(ns,list);
      if (ns === "hub" && list.includes(key)) result.basis = {[key]:{pc:window.testClock}};
      return result;
    };
    core.set = async (ns,k,value,basis) => {
      if (ns === "hub" && k === key) window.linkVersions.push(basis);
      return set(ns,k,value,basis);
    };
  });
  await search("#философия");
  await controls.first().click();
  const form = page.locator(".discovery-form:has([name=tags])");
  await form.locator("[name=tags]").fill("Черновик");
  await page.evaluate(() => { window.testClock++; });
  await form.locator("[type=submit]").click();
  await form.getByText("Связи изменились. Откройте запись заново.").waitFor();
  assert.equal(await form.locator("[name=tags]").inputValue(), "Черновик");
  assert.deepEqual(await page.evaluate(() => window.linkVersions), []);
  await page.keyboard.press("Escape");
  await form.waitFor({state:"detached"});
  await search("#философия");
  await controls.first().click();
  await form.locator("[type=submit]").click();
  await form.waitFor({state:"detached"});
  assert.deepEqual(await page.evaluate(() => window.linkVersions), [{pc:2}]);
  console.log("Проверены страницы поиска, скрытие конфликтов и версия связей");
  const incremental = await page.evaluate(async () => {
    const {core} = window.__hubShell;
    const {collect, find, clearSearchIndex, recordsChanged} = await import("/js/discovery.js");
    const enabled = ns => ns === "calendar" || ns === "books";
    const query = () => collect(enabled, () => true);
    clearSearchIndex();
    await core.set("calendar", "events/refresh", {id:"refresh", title:"Старый сеанс"});
    await query();
    const calls = [], dump = core.dump.bind(core), keys = core.dumpKeys.bind(core);
    core.dump = (ns, ...args) => { if (ns !== "hub") calls.push(ns); return dump(ns, ...args); };
    core.dumpKeys = (ns, list) => { calls.push(...list); return keys(ns, list); };
    await core.set("calendar", "events/refresh", {id:"refresh", title:"Обновлённый сеанс"});
    const rows = await query();
    const matched = [...find(rows, "обновленный сеанс")].map(r => r.id);
    localStorage.removeItem("hubdev:calendar:events/refresh");
    recordsChanged(["calendar"], {calendar:["events/refresh"]});
    const after = await query();
    const reads = calls.slice();
    clearSearchIndex();
    await query();
    return {matched, removed:!after.has("calendar/refresh"), reads, rebuilt:calls.includes("books")};
  });
  assert.deepEqual(incremental, {matched:["refresh"], removed:true, reads:["events/refresh","events/refresh"], rebuilt:true});
  console.log("Индекс перечитывает изменённую запись и удаляет её при внешнем обновлении");
  // Keep the real dialog and discovery pipeline. Replace only the native
  // prefilter to control response order and count transferred rows.
  await page.evaluate(async () => {
    const {core} = window.__hubShell;
    const {clearSearchIndex} = await import("/js/discovery.js");
    clearSearchIndex();
    await core.set("knowledge","notes/title",{title:"Ёлка"});
    await core.set("knowledge","notes/body",{title:"История",body:"Елка"});
    await core.set("knowledge","notes/other",{title:"Другая запись"});
    await core.set("hub","connections/knowledge/other",{tags:["ёлка"]});
    await core.set("knowledge","notes/private",{title:"Ёлка личная",private:true});
    const prefixes = {knowledge:"notes",chronos:"records",calendar:"events","nine-lists":"records",repetition:"localstorage"};
    window.calls = [];
    core.searchCandidates = async (ns,queries,linked) => {
      window.calls.push([ns,queries]);
      const {json} = await core.dump(ns,prefixes[ns],true);
      if (ns==="chronos" && !window.releaseSlow) await new Promise(resolve=>{ window.releaseSlow = resolve; });
      if (ns==="knowledge" && queries[0][0]==="история") await new Promise(resolve=>{ window.releaseQuery = resolve; });
      return Object.fromEntries(Object.entries(json).filter(([key,value])=>linked.includes(key) ||
        queries.some(words=>words.every(word=>JSON.stringify(value).toLowerCase().replace(/ё/g,"е").includes(word)))));
    };
    const {candidateQueries}=await import("/js/discovery.js");
    window.filterTerms=[candidateQueries("#Ёлка","#Ёлка"),candidateQueries("@2026-03-01","@2026-03-01"),candidateQueries("@2026","@2026")];
  });
  assert.deepEqual(await page.evaluate(()=>window.filterTerms),[[["#елка"]],[["@2026-03-01"]],[["@2026"]]]);
  await page.keyboard.press("Control+k");
  await page.selectOption(".cmd-filter select", "knowledge");
  await page.fill("#cmd-q","история");
  await page.waitForFunction(()=>!!window.releaseQuery);
  assert.deepEqual(await page.evaluate(()=>window.calls.map(([ns])=>ns)), ["knowledge"]);
  await page.fill("#cmd-q","Елка");
  await page.evaluate(()=>window.releaseQuery());
  await page.waitForFunction(()=>document.querySelector("#cmd-list [data-title]")?.textContent==="Ёлка");
  assert.deepEqual(new Set(await titles()),new Set(["Ёлка","История","Другая запись"]));
  await page.selectOption(".cmd-filter select", "");
  await page.waitForFunction(()=>!!window.releaseSlow);
  await page.waitForFunction(()=>document.querySelector('#cmd-list[aria-busy="true"] [data-title]')?.textContent==="Ёлка");
  assert.deepEqual(new Set(await titles()),new Set(["Ёлка","История","Другая запись"]));
  await page.keyboard.press("ArrowDown");
  const selected = page.locator('#cmd-list [aria-selected="true"] [data-title]');
  assert.equal(await selected.textContent(),"История");
  await page.evaluate(()=>window.releaseSlow());
  await page.locator('#cmd-list[aria-busy="false"]').waitFor();
  assert.equal(await selected.textContent(),"История");
  console.log("Проверены ранняя выдача, приватность и выбор при задержке Хроноса");
  await controls.first().click();
  await page.fill(".discovery-form [name=lookup]","кант");
  await page.getByText("+ Повторение · Кант новый").waitFor();
  await page.keyboard.press("Escape");
  console.log("Проверены смена запроса во время чтения, общая метка и связи за пределами выборки");
}finally{await browser?.close();server.kill();}
