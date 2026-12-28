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
  page.setDefaultTimeout(20000);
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
  await page.setViewportSize({width:1280,height:850});
  page.on("console",m=>{ if(m.type()==="error") console.log(m.text().slice(0,200)); });
  await page.evaluate(async()=>{
    const {core,openApp}=window.__hubShell;
    await core.set("nine-lists","attachments/idea/a",new Blob(["abc"]));
    await core.set("nine-lists","records/idea",{id:"idea",created:"2026-03-01",text:"Сад на крыше\nСобрать чертежи",list:"backlog",attachments:[{key:"attachments/idea/a",size:3,name:"План.txt"}]});
    await core.set("nine-lists","organization",{sections:[],placements:{idea:{list:"someday"}}});
    await core.set("nine-lists","project-steps/idea/step",{id:"step",projectId:"idea",text:"Смета",order:1,completed:true});
    const batch=core.batch.bind(core);
    core.batch=async (ns,changes,...args)=>{
      const result=await batch(ns,changes,...args);
      if(ns==="knowledge" && changes.some(c=>c.value?.sourceProjectId==="idea")) {
        core.batch=batch;
        throw Error("Сбой после записи материалов");
      }
      return result;
    };
    openApp("nine-lists");
  });
  const lists=page.frameLocator('iframe[data-app="nine-lists"]'), notes=page.frameLocator('iframe[data-app="knowledge"]');
  const read=()=>page.evaluate(()=>window.__hubShell.core.get("nine-lists","records/idea"));
  const click=(frame,label)=>frame.getByText(label,{exact:true}).first().click();
  await lists.locator('[data-list="someday"]').first().click();
  await lists.locator('[data-id="idea"] [aria-label="Действия записи"]').click();
  await click(lists,"Начать инкубацию проекта");
  await lists.locator("dialog[open]").getByText("Создать",{exact:true}).click();
  await lists.locator("#status").filter({hasText:"Сбой после записи"}).waitFor();
  assert.ok((await read()).materialRequest);
  await lists.locator('[data-id="idea"] [data-menu="record"]').click();
  await click(lists,"Начать инкубацию проекта");
  await click(lists,"Продолжить");
  const folder=notes.locator(".tree-folder").filter({hasText:"Сад на крыше"});
  await folder.waitFor();
  const entry=await read();
  assert.equal(entry.list,"incubating");
  assert.equal(entry.created,"2026-03-01");
  assert.equal(entry.id,"idea");
  assert.deepEqual(await page.evaluate(async()=>{
    const c=window.__hubShell.core;
    const notes=Object.values((await c.dump("knowledge","notes")).json).filter(n=>n.sourceProjectId==="idea");
    const a=Object.values((await c.dump("knowledge","attachments")).json).find(f=>f.noteId===notes[0].id);
    return [notes.length,notes[0].body.split("\n")[0],await (await c.get("knowledge",a.base+"/chunks/0")).text()];
  }),[1,"Собрать чертежи","abc"]);
  assert.match(await folder.innerText(),/Инкубация/);
  await page.screenshot({path:"tests/out/incubation.png"});
  await folder.click({button:"right"});
  await click(notes,"Активировать проект");
  await lists.locator("#project-name").waitFor();
  assert.match(await lists.locator("#project-progress").innerText(),/100%/);
  await click(lists,"Открыть папку");
  await folder.waitFor();
  await folder.click({button:"right"});
  await click(notes,"Открыть проект");
  await lists.locator("#project-materials button").first().waitFor();
  await page.screenshot({path:"tests/out/materials.png"});
  await page.setViewportSize({width:390,height:810});
  await lists.locator("#project-menu").click();
  await click(lists,"Вернуть в инкубацию");
  await folder.waitFor();
  await folder.click({button:"right"});
  await page.screenshot({path:"tests/out/mobile-incubation.png"});
  await click(notes,"Вернуть в Когда-нибудь потом");
  await lists.locator('[data-id="idea"]').waitFor();
  assert.equal((await read()).knowledgeFolderId,entry.knowledgeFolderId);
  assert.equal((await read()).list,"someday");
  console.log("Инкубация, активация, материалы и возврат проверены");
} finally {
  await browser?.close();
  server.kill();
}
