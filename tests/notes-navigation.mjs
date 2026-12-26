import { chromium } from "playwright";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
const port = 8100 + process.pid % 1000;
const server = spawn(process.execPath, ["scripts/dev-server.mjs"], {
  env: {...process.env,PORT:String(port)}, stdio:["ignore","pipe","inherit"]
});
let browser;
try {
  for await (const line of server.stdout) if (line.toString().includes("http://localhost:")) break;
  browser = await chromium.launch({ignoreDefaultArgs:["--hide-scrollbars"]});
  const page = await browser.newPage({viewport:{width:1360,height:728}});
  page.setDefaultTimeout(9000);
  const errors = [];
  page.on("pageerror", e => { errors.push(e.message); console.error(e); });
  await page.addInitScript(() => {
    if (top !== window) return;
    localStorage.setItem("hubdev-keys","notes");
    localStorage.setItem("hubdev-device-entry","notes");
  });
  await page.goto("http://localhost:" + port);
  await page.waitForSelector("#screen-today:not([hidden])");
  await page.evaluate(async () => {
    const {core,state,openApp}=window.__hubShell;
    await state.setLocal("theme","empire");
    for(let i=1;i<=35;i++) {
      const id="test-"+i;
      await core.set("knowledge","notes/"+id,{id,title:"Материалы семинара "+i,body:"План работы",createdAt:Date.now(),updatedAt:Date.now()});
    }
    openApp("knowledge");
  });
  const a=page.frameLocator('iframe[data-app="knowledge"]');
  const tabs=a.locator("#note-tabs");
  await a.getByRole("heading",{name:"Заметки",exact:true}).waitFor();
  await a.locator(".tree-note").first().click();
  assert(await a.locator("#tabs-back").isHidden());
  for(let i=0;i<7;i++)await a.locator("#tab-new").click();
  await a.locator("#tabs-back:enabled").waitFor();
  assert.equal(await tabs.evaluate(el=>getComputedStyle(el).scrollbarWidth),"none");
  await a.locator("#tabs-back").click();
  await a.locator("#tabs-next:enabled").waitFor();
  await a.locator("#tabs-next").click();
  await tabs.hover();
  await page.mouse.wheel(0,-510);
  await a.locator("#tabs-next:enabled").waitFor();
  await a.locator("#note-list").evaluate(el=>el.scrollTop=180);
  assert(await a.locator("#note-list").evaluate(el=>el.scrollTop>0 && el.scrollWidth<=el.clientWidth));
  await page.mouse.move(750,420);
  await page.screenshot({path:"tests/out/notes-desktop.png"});
  await page.setViewportSize({width:390,height:844});
  await a.locator("#mobile-files").click();
  await a.locator("#new-note").waitFor();
  await page.screenshot({path:"tests/out/notes-mobile.png"});
  await a.locator("#new-note").click();
  await a.locator("#title").waitFor();
  assert.deepEqual(errors,[]);
  console.log("Заметки, вкладки и дерево файлов проверены");
} finally { await browser?.close(); server.kill(); }
