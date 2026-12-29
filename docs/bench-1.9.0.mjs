// Запуск из корня проекта. Необязательный аргумент — каталог другой версии.
// ms — до двух кадров, sync — обработчик клика, buttons — кнопки в DOM. Пары значений — медиана и p95.
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { spawn } from "node:child_process";

const port = 8100 + process.pid % 800;
const server = spawn(process.execPath, ["scripts/dev-server.mjs"], {
  cwd:process.argv[2], env:{...process.env,PORT:String(port)}, stdio:["ignore","pipe","inherit"]
});
let browser;
try {
  for await (const line of server.stdout) if (line.toString().includes("http://localhost:")) break;
  browser = await chromium.launch();
  const page = await browser.newPage({timezoneId:"UTC",viewport:{width:390,height:844},hasTouch:true});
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
  const app = id => page.frameLocator("iframe[data-app="+id+"]");
  const open = (id,action) => page.evaluate(([id,action])=>window.__hubShell.openApp(id,action,"app.open"),[id,action]);
  const calendar = app("calendar"), clock = app("chronos");
  const day = "2025-06-04";
  await open("calendar",{open:"date",date:day});

  const run = async (target,kind) => {
    const data = await target.evaluate(async (list,kind)=>{
      const times = [], creates = [], sizes = [];
      const paint = ()=>new Promise(resolve=>void requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const previous = document.getElementById(kind==="calendar"?"prev":"previous-day");
      const next = document.getElementById(kind==="calendar"?"next":"next-day");
      const selector = kind==="calendar"?"button[data-event]":"button[data-record]";
      await paint();
      for(let i=0;i<20;i++) {
        previous.click();
        await paint();
        if (list.querySelector(selector)) throw Error("not empty");
        const start = performance.now();
        next.click();
        creates.push(performance.now()-start);
        await paint();
        times.push(performance.now()-start);
        sizes.push(list.querySelectorAll(selector).length);
        if (!list.querySelector(selector)) throw Error("no rows");
      }
      const summary=values=>{
        values.sort((a,b)=>a-b);
        return [+((values[9]+values[10])/2).toFixed(2),+values[18].toFixed(2)];
      };
      return {ms:summary(times),sync:summary(creates),buttons:summary(sizes)};
    },kind,{timeout:160000});
    console.log(process.argv[2] || ".",kind,data);
  };
  await calendar.locator("#day-list [data-event]").first().waitFor();
  await run(calendar.locator("#day-list"),"calendar");
  await open("chronos",{open:"journal",date:day});
  await clock.locator("#log [data-record]").first().waitFor();
  await run(clock.locator("#log"),"chronos");
  assert.deepEqual(errors,[]);
} finally { await browser?.close();server.kill(); }
