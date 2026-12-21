import {cardContrast,keyboardAndCards,failedPreferences} from "./accessibility.mjs";
import { chromium } from "playwright";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { PNG } from "pngjs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
const port=7100+process.pid%1000;
const server=spawn(process.execPath,["scripts/dev-server.mjs"],{env:{...process.env,PORT:String(port)},stdio:["ignore","pipe","inherit"]});
const out="tests/out/rc";
const report=[];
const moduleAudit=await readFile("node_modules/axe-core/axe.min.js","utf8");
const moduleResults=[];
const contrast=[];
const themes=["forest","mist","solid","empire","marble"];
let browser;
const baseline=process.env.HUB_VISUAL_BASELINE;
const widths=[320,360,390,911,1093,1366,1920];
async function capture(page,name) {
  const shot=await page.screenshot({path:out+"/"+name+".png",animations:"disabled",caret:"hide"});
  if(!baseline) return;
  const before=PNG.sync.read(await readFile(baseline+"/"+name+".png"));
  const now=PNG.sync.read(shot);
  assert.deepEqual([now.width,now.height],[before.width,before.height],name);
  let changed=0;
  for(let i=0;i<now.data.length;i+=4){
    if([0,1,2].some(c=>Math.abs(now.data[i+c]-before.data[i+c])>20)) changed++;
  }
  if(changed>now.width*now.height*0.005) report.push({name,changed});
}
try {
  await mkdir(out,{recursive:true});
  for await (const line of server.stdout) if(line.toString().includes("http://localhost:")) break;
  browser=await chromium.launch();
  const page=await browser.newPage({timezoneId:"UTC",locale:"ru-RU",viewport:{width:360,height:800}});
  page.setDefaultTimeout(10000);
  await page.clock.setFixedTime(new Date("2026-12-10T12:15:00Z"));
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
  await page.locator("#today-cards .shell-card-skeleton").first().waitFor({state:"hidden",timeout:20000});
  await keyboardAndCards(page);
  await page.addScriptTag({path:"node_modules/axe-core/axe.min.js"});
  for(const theme of themes){
    await page.evaluate(t=>window.__hubShell.state.setLocal("theme",t),theme);
    for(const screen of ["today","settings"]){
      await page.evaluate(s=>window.__hubShell.go(s),screen);
      for(const width of widths){
        await page.setViewportSize({width,height:width<400?800:900});
        await capture(page,theme+"-"+screen+"-"+width);
        const overflow=await page.evaluate(name=>{const el=document.querySelector(name==="today"?"#screen-today":"#settings");return Math.max(document.documentElement.scrollWidth-innerWidth,el ? el.scrollWidth-el.clientWidth : 0);},screen);
        if(overflow>1) report.push({theme,screen,width,overflow});
        if(width!==360 && width!==1366) continue;
        if(screen==="today") {
          const samples=await cardContrast(page);
          const failures=samples.filter(r=>r.ratio<r.limit);
          contrast.push({theme,width,samples});
          if(failures.length) {
            report.push({theme,width,issues:failures});
            console.log("Недостаточный контраст",theme,width,failures);
          }
          await writeFile(out+"/contrast.json",JSON.stringify(contrast,null,2));
        }
        const result=await page.evaluate(async()=>{
          const {violations,incomplete}=await window.axe.run({runOnly:{type:"tag",values:["wcag2a","wcag2aa","wcag21a","wcag21aa"]}});
          return {issues:violations.map(v=>[v.id,v.nodes.map(n=>[n.target,n.failureSummary])]),manual:incomplete.map(v=>v.id)};
        });
        report.push({theme,screen,width,...result});
        console.log(theme,screen,width,result.issues.map(i=>i[0]));
      }
    }
  }
  // Run inside each sandboxed document, not only the shell.
  for(const theme of themes) {
    await page.evaluate(t=>window.__hubShell.state.setLocal("theme",t),theme);
    for(const id of ["calendar","repetition","chronos","nine-lists","books","statistics","knowledge","challenges"]) {
      await page.evaluate(id=>window.__hubShell.openApp(id),id);
      const frame=page.frameLocator('iframe[data-app="'+id+'"]');
      const body=frame.locator("body");
      await body.waitFor({state:"visible",timeout:20000});
      await body.evaluate(async el=>{await el.ownerDocument.fonts.ready;});
      await frame.locator("html").evaluate(async (el,theme)=>{
        const win=el.ownerDocument.defaultView;
        for(let i=0;i<120;i++) {
          if(win.hub?.theme.get().id===theme) return;
          await new Promise(resolve=>{win.requestAnimationFrame(resolve);});
        }
        throw new Error("Приложение не применило тему "+theme);
      },theme);
      if (id==="repetition") {
        await frame.locator("#tab-rep").press("ArrowRight");
        await frame.locator('#tab-base[aria-selected="true"]').waitFor();
        await frame.locator("#tab-base").press("Home");
        await frame.locator('#tab-rep[aria-selected="true"]').waitFor();
      }
      for(const width of [320,360,390,1366,1920]) {
        await page.setViewportSize({width,height:width<400?800:900});
        // Проверяем содержимое каждого встроенного документа отдельно от оболочки.
        if (width===360 || width===1366) {
          const child=await (await page.locator('iframe[data-app="'+id+'"]').elementHandle()).contentFrame();
          if (!await child.evaluate(()=>!!window.axe)) await child.evaluate(moduleAudit);
          const findings=await child.evaluate(async()=>{
            const {violations,incomplete}=await window.axe.run({runOnly:{type:"tag",values:["wcag2a","wcag2aa","wcag21a","wcag21aa"]}});
            return {issues:violations.map(v=>[v.id,v.nodes.map(n=>[n.target,n.failureSummary])]),manual:incomplete.map(v=>v.id)};
          });
          moduleResults.push({id,theme,width,...findings});
          if (findings.issues.length) console.log(theme, id, width, JSON.stringify(findings.issues));
          await writeFile(out+"/modules.json",JSON.stringify(moduleResults,null,2));
        }
        if (id==="statistics" && width===320) {
          await frame.locator(".panel-choose").selectOption("main");
          await frame.locator('[data-panel="main"] .extra-cards').waitFor();
          if (!await frame.locator(".extra-cards[open]").count()) await frame.locator(".extra-cards > summary").click();
          const card=frame.locator('.dashboard-card[data-kind="number"][data-size="small"]').first();
          await card.waitFor();
          assert(await card.evaluate(el=>el.clientWidth>el.parentElement.clientWidth*0.9),"Слишком узкая карточка статистики");
        }
        await capture(page,theme+"-"+id+"-"+width);
        const overflow=await body.evaluate(el=>el.ownerDocument.documentElement.scrollWidth-el.ownerDocument.documentElement.clientWidth);
        if(overflow>1) report.push({theme,screen:id,width,overflow});
      }
    }
  }
  await failedPreferences(page);
  await writeFile(out+"/axe.json",JSON.stringify(report,null,2));
  if(moduleResults.some(r=>r.issues.length) || report.some(r=>r.overflow || r.changed || r.issues?.length)) process.exitCode=1;
} finally { await browser?.close(); server.kill(); }
