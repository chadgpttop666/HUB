// Run from the repository root with Playwright and ImageMagick installed.
import {chromium} from "playwright";
import {spawn,execFileSync} from "node:child_process";
import {mkdirSync,readFileSync} from "node:fs";
import assert from "node:assert/strict";
const out="docs/screenshots/v1";
mkdirSync(out,{recursive:true});
const port=7100+process.pid%1000;
const server=spawn(process.execPath,["scripts/dev-server.mjs"],{env:{...process.env,PORT:String(port)},stdio:["ignore","pipe","inherit"]});
let browser;
try {
  for await (const line of server.stdout) if(line.toString().includes("http://localhost:"))break;
  browser=await chromium.launch();
  async function demo(width,height,theme){
    const p=await browser.newPage({viewport:{width,height},locale:"ru-RU",timezoneId:"Europe/Moscow"});
    p.setDefaultTimeout(20000);
    p.on("pageerror",e=>console.error(e.message));
    await p.clock.setFixedTime(new Date("2026-12-11T16:24:00+03:00"));
    await p.addInitScript(theme=>{
      if(top!==window)return;
      localStorage.setItem("hubdev-keys","gallery");
      function put(ns,k,v){localStorage.setItem("hubdev:"+ns+":"+k,JSON.stringify(v));}
      put("hub","settings",{name:"Алиса"});
      put("hub","settings-local",{theme});
      localStorage.setItem("hub:theme-manual",theme);
      const titles=["Полевые записи","Городской архив","Работа с картой","Эскизы фасада","Консультация","Книжный клуб","Прогулка у реки"];
      const groups=["Чтение","Исследование","Проект","Встречи"];
      groups.forEach((g,i)=>put("statistics","categories/c"+i,g));
      const log=[];
      for(let d=0;d<7;d++){
        const date="2026-12-"+String(7+d).padStart(2,"0");
        for(let i=0;i<3;i++){
          const id="e"+d+i,time=(9+i*3+d%2+"").padStart(2,"0")+":00";
          const title=titles[(d+i*2)%7],minutes=45+((d+3*i)%4)*15;
          const start=Date.parse(date+"T"+time);
          const endTime=new Date(start+(180+minutes)*60000).toISOString().slice(11,16);
          put("calendar","events/"+id,{id,title,date,time,endTime,category:["work","study","personal"][i],note:"",created:start-86400000});
          if(d>4||start+minutes*60000>Date.now())continue;
          put("chronos","records/r-"+id,{id,name:title,startedAt:start,endedAt:start+minutes*60000});
          put("statistics","assignments/"+id,"c"+[1,1,2,2,3,0,3][(d+i*2)%7]);
        }
        if(d<=4)for(let j=0;j<5+d;j++)log.push([Date.parse(date)/86400000,"q"+j,j%4?1:0,0]);
      }
      put("repetition","localstorage/tb-log",log);
      put("chronos","records/r-prev",{id:"prev",name:"Исследование",startedAt:Date.parse("2026-12-01T09:00"),endedAt:Date.parse("2026-12-01T16:30")});
      const books=[["Города для людей","Ян Гейл"],["Образ города","Кевин Линч"],["Невидимые города","Итало Кальвино"]];
      books.forEach(([title,author],i)=>{
        put("books","books/b"+i,{id:"b"+i,title,author,status:"reading",pages:300,progress:85+i*63,tags:["архитектура"]});
        put("knowledge","notes/n"+i,{id:"n"+i,title:"Заметки · "+title,body:"Как меняется город на уровне глаз?",sourceBookId:"b"+i,createdAt:Date.now()});
      });
      ["Забрать снимки из фотолаборатории","Отправить макет в типографию","Сверить даты на старой карте"].forEach((text,i)=>{
        put("nine-lists","records/t"+i,{id:"t"+i,list:"backlog",text,created:new Date().toISOString(),tags:[]});
      });
    },theme);
    await p.goto("http://localhost:"+port);
    await p.waitForSelector(".hub-lock");await p.keyboard.press("Space");
    await p.fill(".hub-lock__form input","gallery");await p.keyboard.press("Enter");
    await p.waitForSelector("#screen-today:not([hidden])");
    await p.evaluate(async()=>{for(const t of ["Составить маршрут по набережной","Спросить у гида про водонапорную башню","Заказать сканы из архива"])await window.__hubShell.state.add(t);});
    await p.waitForTimeout(1400);
    return p;
  }
  async function shot(p,name){
    await p.mouse.move(0,0);await p.waitForTimeout(550);
    const input=await p.screenshot({animations:"disabled",caret:"hide"});
    execFileSync("convert",["png:-","-quality","90",out+"/"+name+".webp"],{input});
    console.log(name);
  }
  const p=await demo(1366,860,"empire");
  await shot(p,"today");
  await p.keyboard.press("Control+k");await p.fill("#cmd-q","город");await p.waitForSelector("[data-links]");
  await shot(p,"search");await p.keyboard.press("Escape");
  await p.evaluate(()=>window.__hubShell.go("settings"));
  await shot(p,"settings");
  await p.click('[data-section="settings-themes"]');
  await p.click('[data-theme-id="mist"]');
  await p.evaluate(()=>window.__hubShell.openApp("statistics",{open:"overview"},"app.open"));
  const frame=p.frameLocator("iframe[data-app=statistics]");
  await frame.locator("#priority-days .chart-bars").waitFor();
  await shot(p,"reports");
  await frame.locator('[data-date="2026-12-08"]').first().click();
  assert.equal(await frame.locator("#stats-date").inputValue(),"2026-12-08");
  await frame.locator("#stats-now").click();
  assert.equal(await frame.locator("#stats-date").inputValue(),"2026-12-11");
  await p.evaluate(()=>window.__hubShell.openApp("calendar"));
  const calendar=p.frameLocator("iframe[data-app=calendar]");
  await calendar.locator('[data-view="week"]').click();
  await calendar.locator("#week-view").waitFor();
  await shot(p,"calendar");
  await p.close();
  const phone=await demo(390,844,"forest");
  await shot(phone,"phone");
  await phone.evaluate(()=>window.__hubShell.go("settings"));
  await phone.selectOption("#settings-jump","settings-rules");
  await phone.click("#rules-open");
  await shot(phone,"rules");
  await phone.keyboard.press("Escape");
  await phone.evaluate(()=>window.__hubShell.openApp("statistics",{open:"overview"},"app.open"));
  await phone.frameLocator("iframe[data-app=statistics]").locator("#priority-days .chart-bars").waitFor();
  await shot(phone,"phone-reports");
  const cover=await browser.newPage({viewport:{width:1520,height:890}});
  const file=name=>"data:image/webp;base64,"+readFileSync(out+"/"+name+".webp").toString("base64");
  await cover.setContent(`<!doctype html><style>
    body{margin:0;background:radial-gradient(ellipse at 92% 23%,#a7ac83,transparent 58%),linear-gradient(145deg,#e4dfc9,#c4bea4 47%,#707e5d);height:100vh;overflow:hidden}
    body:before,body:after{content:"";position:absolute;border-radius:50%;border:2px solid #fff6cf66;width:1400px;height:1100px;top:-350px;left:-540px}
    body:after{top:160px;left:540px;width:1750px}
    img{position:absolute;z-index:1;box-shadow:0 40px 65px -24px #151b10aa,0 6px 18px #13180d33}
    .desktop{left:60px;top:69px;width:1180px;border-radius:19px;border:2px solid #232218}
    .phone{right:60px;top:109px;width:308px;border:9px solid #171912;border-radius:44px;outline:2px solid #61634c}
  </style><img class="desktop" src="${file("today")}"><img class="phone" src="${file("phone-reports")}">`);
  await shot(cover,"cover");
}finally{await browser?.close();server.kill();}
