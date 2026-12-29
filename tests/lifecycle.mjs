import assert from "node:assert/strict";
import { chromium } from "playwright";
import { spawn } from "node:child_process";

const port = 8100 + process.pid % 800;
const server = spawn(process.execPath, ["scripts/dev-server.mjs"], {
  env:{...process.env,PORT:String(port)}, stdio:["ignore","pipe","inherit"]
});
let browser;
try {
  for await (const line of server.stdout) if (line.toString().includes("http://localhost:")) break;
  browser = await chromium.launch();
  const page = await browser.newPage({viewport:{width:390,height:844},hasTouch:true});
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror",error=>{console.error(error);errors.push(error.message);});
  await page.addInitScript(()=>{
    if (top!==window) return;
    localStorage.setItem("hubdev-keys","test-lifecycle");
    for (let i=0;i<512;i++) {
      const id="row"+i, startedAt=Date.UTC(2025,5,4,0,i);
      localStorage.setItem("hubdev:chronos:records/r-"+id,JSON.stringify({id,startedAt,endedAt:startedAt+50000,name:"Урок "+i}));
      localStorage.setItem("hubdev:calendar:events/"+id,JSON.stringify({id,date:"2025-06-04",title:"Событие "+i}));
    }
  });
  await page.goto("http://localhost:"+port);
  await page.waitForSelector(".hub-lock");
  await page.keyboard.press("x");
  await page.fill(".hub-lock__form input","test-lifecycle");
  await page.keyboard.press("Enter");
  await page.waitForSelector("#screen-today:not([hidden])");
  await page.evaluate(()=>{window.__hubShell.host.inactiveLimit=1;});
  const app = id => page.frameLocator("iframe[data-app="+id+"]");
  const open = (id,action) => page.evaluate(([id,action])=>window.__hubShell.openApp(id,action,"app.open"),[id,action]);
  const trim = () => page.evaluate(()=>window.__hubShell.host.trimFrames());
  const calendar = app("calendar"), clock = app("chronos");
  const day = "2025-06-04";
  await open("calendar",{open:"date",date:day});
  const events = calendar.locator("#day-list [data-event]");
  await events.first().waitFor();
  assert(await events.count()<=128);
  const edge = calendar.locator('[aria-posinset="32"] button');
  await edge.focus();
  await edge.press("Tab");
  assert(await calendar.locator('[aria-posinset="33"] button').evaluate(el=>el===document.activeElement));
  await calendar.locator("#day-list").evaluate(el=>window.scrollTo(0,el.offsetTop+el.offsetHeight/2));
  await calendar.locator('[aria-posinset="257"] button').waitFor();
  await calendar.locator("#occasions-tab").click();
  await calendar.locator("#occasions-search").fill("Семья");
  await open("chronos",{open:"journal",date:day});
  const records = clock.locator("#log [data-record]");
  await records.first().waitFor();
  assert(await records.count()<=128);
  await clock.locator("#journal-week").click();
  await clock.locator("#activity").fill("Несохранённое название");
  await open("challenges");
  await app("challenges").locator('[data-act="history"]').click();
  await trim();
  await page.waitForFunction(()=>window.__hubShell.host.views.has("calendar"));
  assert.equal(await page.locator("iframe[data-app=calendar]").count(),0);
  await open("calendar");
  await calendar.locator("#occasions-search").waitFor();
  assert.equal(await calendar.locator("#occasions-search").inputValue(),"Семья");
  await calendar.locator("#schedule-tab").click();
  await calendar.locator('[data-date="2025-06-04"][aria-pressed=true]').first().waitFor();
  await trim();
  await page.waitForTimeout(200);
  assert(!await page.evaluate(()=>window.__hubShell.host.views.has("chronos")));
  await open("chronos");
  assert.equal(await clock.locator("#activity").inputValue(),"Несохранённое название");
  await clock.locator("#activity").fill("");
  await clock.locator("#log").evaluate(()=>window.scrollTo(0,600));
  await page.waitForFunction(()=>window.__hubShell.host.frames.get("chronos")?.loaded);
  await clock.locator("#log").evaluate(()=>new Promise(resolve=>void requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(await clock.locator("#log").evaluate(()=>window.scrollY),600);
  await open("challenges");
  await open("calendar");
  await trim();
  await page.waitForFunction(()=>window.__hubShell.host.views.has("chronos"));
  assert.equal(await page.evaluate(()=>window.__hubShell.host.views.get("chronos").scroll),600);
  await open("chronos");
  await clock.locator("#journal-week[aria-pressed=true]").waitFor();
  assert.equal(await clock.locator("#journal-date").inputValue(),day);
  await page.waitForFunction(()=>window.__hubShell.host.frames.get("chronos")?.loaded);
  await clock.locator("#log").evaluate(()=>new Promise(resolve=>{
    let frames = 0;
    function inspect() {
      if (Math.abs(window.scrollY-600)<5 || ++frames>90) resolve();
      else requestAnimationFrame(inspect);
    }
    inspect();
  }));
  assert(Math.abs(await clock.locator("#log").evaluate(()=>window.scrollY)-600)<5);
  await clock.locator("#add").click();
  await clock.locator("#record-dialog[open]").waitFor();
  await open("challenges");
  await open("calendar");
  await trim();
  await page.waitForTimeout(200);
  await open("chronos");
  await clock.locator("#record-dialog[open]").waitFor();
  // Merge two notifications for the same key while editing another note.
  await page.evaluate(async ()=>{
    const {core}=window.__hubShell;
    for(const [id,title,body] of [["a","Первая","[[b]]"],["b","Вторая","[[Первая]]\n"+"Список дел\n".repeat(160)]])
      await core.set("knowledge","notes/"+id,{id,title,body,vaultId:"default",createdAt:Date.now(),updatedAt:Date.now()});
  });
  const notes=app("knowledge");
  await open("knowledge",{open:"note",id:"a"});
  await notes.locator("#title").waitFor();
  await open("knowledge",{open:"note",id:"b"});
  await notes.locator("#backlinks button").filter({hasText:"Первая"}).waitFor({state:"attached"});
  await notes.locator("#title").fill("Вторая правка");
  await page.evaluate(async ()=>{
    const {core,host}=window.__hubShell;
    const record=await core.get("knowledge","notes/a");
    await core.set("knowledge","notes/a",{...record,title:"После синхронизации"});
    host.syncChanged("knowledge",["notes/a"]);
    host.syncChanged("knowledge",["notes/a"]);
  });
  await notes.locator("#backlinks button").filter({hasText:"После синхронизации"}).waitFor({state:"attached"});
  await notes.locator("#status[data-saved]").waitFor({state:"attached"});
  await notes.locator(".cm-scroller").first().evaluate(el=>{el.scrollTop=500;});
  await page.waitForTimeout(170);
  await open("challenges");
  await open("calendar");
  await trim();
  await page.waitForFunction(()=>window.__hubShell.host.views.has("knowledge"));
  await open("knowledge");
  await notes.locator("#title").waitFor();
  assert.equal(await notes.locator("#title").inputValue(),"Вторая правка");
  assert.equal(await notes.locator("#note-tabs [role=tab]").count(),2);
  await notes.locator(".cm-scroller").first().evaluate(el=>new Promise(resolve=>{
    let n=0;
    function inspect(){if(el.scrollTop>400||++n>90)resolve();else requestAnimationFrame(inspect);}
    inspect();
  }));
  assert(await notes.locator(".cm-scroller").first().evaluate(el=>el.scrollTop>400));
  await page.evaluate(()=>{void window.__hubShell.lockNow();});
  await page.waitForSelector(".hub-lock");
  assert.equal(await page.evaluate(()=>window.__hubShell.host.views.size),0);
  assert.equal(await page.locator("iframe[data-app]").count(),0);
  assert.deepEqual(errors,[]);
  console.log("Проверены длинные списки, Tab, прокрутка, восстановление вкладок, черновик, открытая форма и блокировка");
} finally {
  await browser?.close();
  server.kill();
}
