import { navigation } from "./navigation.mjs";
import { chromium } from "playwright";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { cards, fixture } from "../scripts/load-profile.mjs";

const baseline = process.env.HUB_BENCH_ROOT;
const startup = process.argv.includes("--startup");
const mixed = startup || process.argv.includes("--mixed");
const soak = process.argv.includes("--soak");
const navigationOnly = soak || mixed || process.argv.includes("--nav-only");
const full = mixed || process.argv.includes("--full");
const n = full ? 10000 : 100;
// Chromium блокирует часть портов 6500–7499, в том числе 6566.
const port = 16500 + process.pid % 1000;
const server = spawn(process.execPath, ["scripts/dev-server.mjs"], {
  cwd:baseline, env:{...process.env,PORT:String(port)}, stdio:["ignore","pipe","inherit"]
});
const results = {};
const sample = (name, value) => (results[name] ??= []).push(value);
const home = "#screen-today:not([hidden])";
const password = "тестовая фраза";
let browser;
try {
  for await (const line of server.stdout) { if (line.toString().includes("http://localhost:")) break; }
  assert.equal(server.exitCode,null,"Сервер остановлен");
  browser = await chromium.launch(soak ? {args:["--enable-precise-memory-info"]} : {});
  console.log(browser.version(), n);
  const page = await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  page.setDefaultTimeout(15000);
  const start = performance.now();
  await page.goto("http://localhost:"+port);
  await page.locator('[data-choose="new"]').waitFor();
  sample("firstScreen",performance.now()-start);
  await page.click('[data-choose="new"]');
  await page.fill("#su-name","Тест");
  await page.keyboard.press("Enter");
  await page.fill("#su-p1",password);
  await page.fill("#su-p2",password);
  await page.keyboard.press("Enter");
  await page.check("#su-saved");
  await page.click('.shell-setup [type="submit"]');
  await page.click('[data-step="skip"]');
  await page.waitForSelector(home);
  const data = [...fixture(mixed)];
  if (!mixed) {
    const records = data.find(([ns,key]) => ns === "repetition" && key === "localstorage/tb-records");
    assert(records, "В профиле отсутствует база Повторения");
    records[2] = cards(n);
    await page.evaluate(async rows => {
      for (const row of rows) await window.__hubShell.core.set(...row);
    },data);
  }
  for(let i=0;i<(startup ? 6 : navigationOnly ? 1 : 20);i++) {
    await page.reload();
    await page.locator(".hub-lock").waitFor();
    if (mixed) {
      // Only test data lives in this Map: 76k records exceed localStorage quota.
      // Keep the original browser API for credentials and actual writes.
      await page.evaluate(() => {
        const base = window.localStorage, records = new Map();
        let keys;
        window.seed = batch => { for (const [ns,k,v] of batch) records.set("hubdev:"+ns+":"+k,JSON.stringify(v)); };
        Object.defineProperty(window,"localStorage",{value:{
          get length(){return base.length + records.size;},
          getItem(k){return records.get(k) ?? base.getItem(k);},
          setItem(k,v){if(records.has(k)) records.set(k,String(v)); else base.setItem(k,v);},
          removeItem(k){if(records.delete(k)) keys = null; else base.removeItem(k);},
          key(i){if(i<base.length)return base.key(i); keys ??= [...records.keys()]; return keys[i-base.length] ?? null;}
        }});
      });
      for(let j=0;j<data.length;j+=5000) await page.evaluate(batch=>window.seed(batch),data.slice(j,j+5000));
      page.setDefaultTimeout(60000);
    }
    await page.keyboard.press("Space");
    await page.locator(".hub-lock__form input").waitFor();
    if (startup) await page.evaluate(selector => {
      // Capture the first frame from inside the page to exclude selector polling.
      document.querySelector(".hub-lock__form input").addEventListener("input", () => {
        const start = performance.now();
        requestAnimationFrame(function check() {
          if (!document.querySelector(selector)) return requestAnimationFrame(check);
          window.homeFrame = performance.now() - start;
        });
      }, {once:true});
    }, home);
    const t = performance.now();
    await page.fill(".hub-lock__form input",password);
    await page.waitForSelector(home);
    sample("unlock",performance.now()-t);
    if (startup) {
      const first = performance.now();
      await page.keyboard.press("Control+k");
      if (i%2) await page.selectOption(".cmd-filter select","knowledge");
      await page.fill("#cmd-q","Материал 9876");
      await page.locator("#cmd-list [data-title]").filter({hasText:"Запись 9876"}).first().waitFor();
      sample(i%2 ? "firstNotes" : "firstGlobal", performance.now()-first);
      if (!(i%2)) {
        await page.locator('#cmd-list[aria-busy="false"] [data-title]').filter({hasText:"Запись 9876"}).first().waitFor();
        sample("completeGlobal",performance.now()-first);
      }
      const frame = await page.evaluate(()=>window.homeFrame);
      assert(frame > 0);
      sample("homeFrame", frame);
      await page.keyboard.press("Escape");
    }
  }
  if (startup) {
    assert.equal(results.firstGlobal.length, 3);
    assert.equal(results.firstNotes.length, 3);
  } else if (navigationOnly) {
    if (mixed) await page.evaluate(async () => {
      const file = new Blob([new Uint8Array(8*1024*1024)]);
      for (let i=0;i<16;i++) await window.__hubShell.core.set("books","material-files/s0/"+i+"/0", file.slice());
    });
    Object.assign(results,await navigation(page,baseline,soak));
  }
  else {
  // В большой выдаче измеряем повторный ввод отдельно от построения списка.
  await page.keyboard.press("Control+k");
  await page.fill("#cmd-q", "Занятие");
  await page.waitForSelector(baseline ? "#cmd-list [data-links]" : "#cmd-list [data-more]");
  const command = await page.locator("#cmd-q").evaluate((input, count) => {
    const times = [];
    for (let i=0; i<20; i++) {
      const t = performance.now();
      input.value = i%2 ? "Занятие" : "Заняти";
      input.dispatchEvent(new Event("input", {bubbles:true}));
      times.push(performance.now()-t);
    }
    const list = document.querySelector("#cmd-list");
    return {times, rows:list.querySelectorAll("[data-links]").length,
      complete:list.textContent.includes("1–8 из "+count)};
  }, n);
  assert.equal(command.rows,8);
  if (!baseline) assert(command.complete,"Командная строка должна учитывать все карточки");
  results.command = command.times;
  await page.keyboard.press("Escape");
  if (!baseline) {
    await page.evaluate(() => {
      const core = window.__hubShell.core;
      const dump = core.dump.bind(core);
      window.cardReads = 0;
      core.dump = async (ns, ...args) => {
        if (ns === "repetition") window.cardReads++;
        return dump(ns, ...args);
      };
    });
    const target = "Занятие " + String(n - 1).padStart(5, "0");
    for (let i=0; i<10; i++) {
      const start = performance.now();
      await page.keyboard.press("Control+k");
      await page.fill("#cmd-q",target);
      await page.locator("#cmd-list [data-links]").first().waitFor();
      assert((await page.innerText("#cmd-list")).includes(target));
      sample("warmSearch",performance.now()-start);
      await page.keyboard.press("Escape");
      await page.waitForSelector("#cmd-q", {state:"detached"});
    }
    assert.equal(await page.evaluate(() => window.cardReads),0,"Индекс не должен перечитывать карточки");
  }
  await page.evaluate(()=>window.__hubShell.openApp("repetition"));
  const rep = page.frameLocator('iframe[data-app="repetition"]');
  await rep.locator("#tab-rep").waitFor();
  await page.waitForTimeout(600);
  const metrics = await rep.locator("#tab-base").evaluate(async (btn,n)=>{
    const $ = sel => document.querySelector(sel);
    const paint = ()=>new Promise(resolve=>void requestAnimationFrame(()=>void requestAnimationFrame(resolve)));
    const times = {grid:[],input:[],search:[]};
    const input = q=>{
      $("#q").value=q;
      $("#q").dispatchEvent(new Event("input",{bubbles:true}));
    };
    const measure = async (name,action)=>{
      const t=performance.now(); action(); await paint();
      times[name].push(performance.now()-t);
    };
    let count;
    for(let i=0;i<20;i++) {
      $("#tab-rep").click(); await paint();
      await measure("grid",()=>btn.click());
      count=document.querySelectorAll(".rgrid [data-card]").length;
      await measure("input",()=>input("З"));
      await measure("search",()=>input("Занятие"));
      input(""); await paint();
    }
    const last=String(n-1).padStart(5,"0");
    input(last); await paint();
    const loaded=JSON.parse(localStorage.getItem("tb-records")).length;
    const found=!!$("#section-search [data-sr='rec:i"+(n-1)+"']");
    input(""); await paint();
    return {times,count,found,loaded};
  },n,{timeout:180000});
  Object.assign(results,metrics.times);
  console.log("cards",metrics.loaded,metrics.count,metrics.found);
  assert.equal(metrics.loaded,n,"В редакторе должно быть ожидаемое количество карточек");
  assert(metrics.found && metrics.count>0);
  if (!baseline) {
    assert(metrics.count<=60);
    await rep.locator("[data-grid-page]").last().click();
    const card = rep.locator(".rgrid [data-card]").nth(20);
    const id = await card.getAttribute("data-card");
    await card.focus();
    await card.scrollIntoViewIfNeeded();
    const scroll = await card.evaluate(()=>window.scrollY);
    await card.press("Enter");
    await rep.locator("[data-back]").first().click();
    assert.equal(await card.evaluate(el=>document.activeElement===el),true);
    assert.equal(await card.getAttribute("data-card"),id);
    await card.evaluate(()=>new Promise(r=>void requestAnimationFrame(()=>requestAnimationFrame(r))));
    assert(Math.abs(await card.evaluate(()=>window.scrollY)-scroll)<3);
  }
  await page.evaluate(()=>window.__hubShell.openApp("statistics"));
  const stats = page.frameLocator('iframe[data-app="statistics"]');
  await stats.locator(".dashboard-card").first().waitFor();
  for(let i=0;i<20;i++) {
    const button = stats.locator('[data-dashboard-action="'+(i%2?"next":"previous")+'"]');
    const t = performance.now();
    await button.first().evaluate(b=>b.click());
    await stats.locator(".dashboard-card").first().waitFor();
    await stats.locator("body").evaluate(()=>new Promise(r=>void requestAnimationFrame(()=>void requestAnimationFrame(r))));
    sample("stats",performance.now()-t);
  }
  }
} finally {
  for(const [name,list] of Object.entries(results)) {
    list.sort((a,b)=>a-b);
    console.log(name,list.length,Math.round((list[Math.floor((list.length-1)/2)]+list[Math.floor(list.length/2)])/2),Math.round(list[Math.ceil(list.length*.95)-1]));
  }
  await browser?.close();
  server.kill();
}
if (!baseline && !navigationOnly) {
  // Миллисекунды, p95. Запас на общий CPU раннера и ожидание кадров.
  const limits = { unlock:2500, grid:250, input:250, search:250, command:100, warmSearch:750, stats:450 };
  for (const [name, budget] of Object.entries(limits)) {
    const times = results[name];
    assert.equal(times?.length, name === "warmSearch" ? 10 : 20, name);
    const p95 = times[Math.ceil(times.length * 0.95)-1];
    assert(p95 <= budget, name + " p95 " + Math.ceil(p95) + " мс превышает " + budget + " мс");
  }
}
