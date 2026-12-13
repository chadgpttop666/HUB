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
    await c.set("chronos","records/c",{id:"c",name:"Кант таймер",bookId:"k"});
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
  await page.getByText("База знаний · Лекции").waitFor();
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
}finally{await browser?.close();server.kill();}
