import { chromium } from "playwright";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
const port=7100+process.pid%1000;
const server=spawn(process.execPath,["scripts/dev-server.mjs"],{env:{...process.env,PORT:String(port)},stdio:["ignore","pipe","inherit"]});
const out="tests/out/rc";
const report=[];
let browser;
try {
  await mkdir(out,{recursive:true});
  for await (const line of server.stdout) if(line.toString().includes("http://localhost:")) break;
  browser=await chromium.launch();
  const page=await browser.newPage({viewport:{width:360,height:800}});
  page.setDefaultTimeout(6000);
  await page.goto("http://localhost:"+port);
  await page.getByRole("button",{name:/Начать без пароля/}).click();
  await page.check("#su-layout");
  await page.fill("#su-name","Проверка");
  await page.keyboard.press("Enter");
  await page.locator("#layout-title").waitFor();
  await page.keyboard.press("Escape");
  await page.locator("#layout-title").waitFor({state:"hidden"});
  await page.evaluate(()=>window.__hubShell.go("settings"));
  await page.fill("#settings-find","анимац");
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(()=>document.activeElement.id),"settings-celebrations");
  await page.evaluate(()=>localStorage.setItem("hub:safe-boot","1"));
  await page.reload();
  await page.waitForSelector("#screen-today:not([hidden])");
  await page.evaluate(()=>window.__hubShell.go("settings"));
  await page.getByText("Вернуть сторонние приложения",{exact:true}).click();
  await page.waitForSelector("#screen-today:not([hidden])");
  assert.equal(await page.evaluate(()=>localStorage.getItem("hub:safe-boot")),null);
  await page.addScriptTag({path:"node_modules/axe-core/axe.min.js"});
  for(const theme of ["forest","mist","solid","empire","marble"]){
    await page.evaluate(t=>window.__hubShell.state.setLocal("theme",t),theme);
    for(const screen of ["today","settings"]){
      await page.evaluate(s=>window.__hubShell.go(s),screen);
      for(const width of [320,360,390,911,1093,1366,1920]){
        await page.setViewportSize({width,height:width<400?800:900});
        await page.screenshot({path:out+"/"+theme+"-"+screen+"-"+width+".png",animations:"disabled"});
        const overflow=await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth);
        if(overflow>1) report.push({theme,screen,width,overflow});
        if(width!==360 && width!==1366) continue;
        const result=await page.evaluate(async()=>{
          const {violations,incomplete}=await window.axe.run({runOnly:{type:"tag",values:["wcag2a","wcag2aa","wcag21a","wcag21aa"]}});
          return {issues:violations.map(v=>[v.id,v.nodes.map(n=>n.target)]),manual:incomplete.map(v=>v.id)};
        });
        report.push({theme,screen,width,...result});
        console.log(theme,screen,width,result.issues.map(i=>i[0]));
      }
    }
  }
  await writeFile(out+"/axe.json",JSON.stringify(report,null,2));
  if(report.some(r=>r.overflow || r.issues?.length)) process.exitCode=1;
} finally { await browser?.close(); server.kill(); }
