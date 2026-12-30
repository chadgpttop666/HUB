// Run from the current checkout. HUB_BENCH_ROOT selects a second checkout to serve.
// No user profile, cloud account or signing credentials are used.
import {spawn} from "node:child_process";
import {cpus,platform} from "node:os";
import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import assert from "node:assert/strict";
import {chromium,_android} from "playwright";
import {fixture} from "../scripts/load-profile.mjs";
import {node,encode,create} from "../tools/aquilum/visual-model.js";

const root=process.env.HUB_BENCH_ROOT||process.cwd();
const version=JSON.parse(readFileSync(join(root,"package.json"))).version;
const android=process.argv.includes("--android"), phone=android||process.argv.includes("--phone");
const starts=Number(process.env.HUB_STARTS||7),batches=Number(process.env.HUB_BATCHES||10);
const port=android?5412:5430+process.pid%400;
const samples={},memory=[],metadata={version,host:platform(),cpu:cpus()[0].model,android};
const add=(key,value)=>(samples[key]??=[]).push(value);
const rows=[...fixture(true)];
const board=create("canvas");
board.id="canvas-test";
for(let i=0;i<100;i++){
  const n=node("Тезис "+i,i%10*245,Math.floor(i/10)*150,"text");
  n.id="item-"+i;board.nodes.push(n);
  if(i%10)board.edges.push({id:"edge-"+i,from:"item-"+(i-1),to:n.id,label:""});
}
rows.find(([ns,k])=>ns==="knowledge"&&k==="notes/s0")[2].body=encode(board);
const seed=rows.map(([ns,k,v])=>["hubdev:"+ns+":"+k,JSON.stringify(v)]);
let browser,device;
const server=spawn(process.execPath,["scripts/dev-server.mjs"],{cwd:root,env:{...process.env,PORT:String(port)},stdio:["ignore","pipe","inherit"]});
try{
  for await(const line of server.stdout)if(line.toString().includes("http://localhost:"))break;
  assert.equal(server.exitCode,null);
  let page;
  if(android){
    [device]=await _android.devices({omitDriverInstall:true});
    assert(device,"Нет тестового эмулятора");
    const web=await device.webView({pkg:"local.hub.lab"},{timeout:20000});
    page=await web.page();
  }else{
    browser=await chromium.launch({args:["--enable-precise-memory-info"]});
    page=await browser.newPage(phone?{viewport:{width:390,height:844},isMobile:true,hasTouch:true}:{viewport:{width:1366,height:850}});
  }
  page.setDefaultTimeout(90000);
  page.on("pageerror",error=>console.error(error.message.slice(0,200)));
  const url="http://127.0.0.1:"+port+"/";
  await page.goto(url);
  await page.evaluate(()=>localStorage.setItem("hubdev-keys","bench-user"));
  Object.assign(metadata,await page.evaluate(()=>({ua:navigator.userAgent,width:innerWidth,height:innerHeight})));
  console.log(metadata);
  for(let i=0;i<starts;i++){
    const t=performance.now();
    await page.reload();
    await page.locator(".hub-lock").waitFor();
    add("lockScreen",performance.now()-t);
    // Bulk seed outside the timed interval. The full profile exceeds browser storage quotas.
    await page.evaluate(()=>{
      const base=localStorage,data=new Map();
      let keys;
      window.seed=chunk=>{for(const [k,v] of JSON.parse(chunk))data.set(k,v);};
      Object.defineProperty(window,"localStorage",{value:{
        get length(){return base.length+data.size;},
        getItem:k=>data.get(k)??base.getItem(k),
        setItem(k,v){if(data.has(k))data.set(k,String(v));else base.setItem(k,v);},
        removeItem(k){if(data.delete(k))keys=null;else base.removeItem(k);},
        key(i){if(i>=data.size)return base.key(i-data.size);keys??=[...data.keys()];return keys[i]??null;}
      }});
    });
    for(let j=0;j<seed.length;j+=5000)await page.evaluate(chunk=>window.seed(chunk),JSON.stringify(seed.slice(j,j+5000)));
    await page.keyboard.press("Space");
    const input=page.locator(".hub-lock__form input");
    await input.evaluate(el=>el.addEventListener("input",()=>{
      const t=performance.now();
      requestAnimationFrame(function tick(){
        if(document.querySelector("#screen-today:not([hidden])"))window.firstHome??=performance.now()-t;
        if(!document.querySelector("#screen-today:not([hidden]) #today-cards [data-card]"))return requestAnimationFrame(tick);
        window.cardsFrame=performance.now()-t;
      });
    },{once:true}));
    await input.fill("bench-user");
    await page.waitForFunction(()=>window.cardsFrame>0);
    const [home,widgets]=await page.evaluate(()=>[window.firstHome,window.cardsFrame]);
    add("unlock",home);add("cards",widgets);
    await page.evaluate(async()=>{
      const file=new Blob([new Uint8Array(8*1024*1024)]);
      for(let j=0;j<16;j++)await window.__hubShell.core.set("books","material-files/s0/"+j+"/0",file.slice());
    });
    await page.keyboard.press("Control+k");
    const q=page.locator("#cmd-q");
    await q.evaluate(el=>el.addEventListener("input",()=>{
      const t=performance.now();
      requestAnimationFrame(function tick(){
        const list=document.querySelector("#cmd-list");
        if(list?.textContent.includes("Запись 9876")) {
          window.hit??=performance.now()-t;
          if(list.getAttribute("aria-busy")==="false"){window.complete=performance.now()-t;return;}
        }
        requestAnimationFrame(tick);
      });
    },{once:true}));
    await q.fill("Материал 9876");
    await page.waitForFunction(()=>window.complete>0);
    const [first,complete]=await page.evaluate(()=>[window.hit,window.complete]);
    add("first",first);add("search",complete);
    await page.keyboard.press("Escape");
    console.log("start",i+1,Math.round(home),Math.round(complete));
  }
  const open=id=>page.evaluate(id=>window.__hubShell.openApp(id),id);
  await open("repetition");
  const rep=page.frameLocator('iframe[data-app="repetition"]');
  await rep.locator("#tab-base").click();
  await rep.locator(".rgrid [data-card]").first().waitFor();
  const interaction=await rep.locator("#q").evaluate(async el=>{
    const paint=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
    const input=[],scroll=[];
    const type=s=>{el.value=s;el.dispatchEvent(new Event("input",{bubbles:true}));};
    for(let i=0;i<20;i++){
      const t=performance.now();type("Занятие 09"+String(i).padStart(2,"0"));await paint();
      input.push(performance.now()-t);
    }
    type("");await paint();
    for(let i=0;i<20;i++){
      const before=scrollY,t=performance.now();
      window.scrollTo(0,i%2?0:450);await paint();
      if(before===scrollY)throw Error("Прокрутка не изменилась");
      scroll.push(performance.now()-t);
    }
    return {input,scroll};
  });
  Object.assign(samples,interaction);
  await open("calendar");
  await page.frameLocator("iframe[data-app=calendar]").locator("#today-btn").waitFor();
  await page.evaluate(()=>{window.__hubShell.go("today");const btn=document.querySelector("[data-act=expand-apps]");if(btn?.ariaExpanded!=="true")btn?.click();});
  await page.locator("[data-card=calendar] [data-widget=next]").first().waitFor();
  await page.waitForTimeout(1000);
  for(let i=0;i<=batches;i++){
    if(i){
      const times=await page.evaluate(async()=>{
        const {openApp,go}=window.__hubShell;
        const paint=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
        const home=[],sw=[];
        for(let j=0;j<30;j++){
          const start=performance.now();openApp("calendar");await paint();
          const t=performance.now();sw.push(t-start);go("today");await paint();
          if(!document.querySelector("#screen-today:not([hidden]) [data-card=calendar] [data-widget=next]"))throw Error("Виджет не восстановлен");
          home.push(performance.now()-t);
        }
        return {home,sw};
      });
      if(i===1)Object.assign(samples,times);
    }
    await page.requestGC();
    memory.push(await page.evaluate(()=>({heap:performance.memory?.usedJSHeapSize,frames:document.querySelectorAll("iframe[data-app]").length,nodes:document.querySelectorAll("*").length})));
    console.log("memory",30*i,memory.at(-1));
  }
  const opening=performance.now();
  await page.evaluate(()=>window.__hubShell.openApp("knowledge",{open:"note",id:"s0"},"app.open"));
  const notes=page.frameLocator('iframe[data-app="knowledge"]');
  await notes.locator("#title").waitFor({timeout:180000});
  await notes.locator("#note-list .tree-note").first().waitFor({state:"attached",timeout:180000});
  metadata.treeRows=await notes.locator("#note-list .tree-note").count();
  metadata.noteOpen=performance.now()-opening;
  console.log("notes",metadata.treeRows,metadata.noteOpen);
  if(version!=="1.12.0"){
    assert(metadata.treeRows<=120);
    const canvas=page.frameLocator('iframe[data-app="knowledge"]').locator("#visual-board");
    await canvas.locator("[data-node]").nth(99).waitFor({state:"attached"});
    assert.equal(await canvas.locator("[data-edge]").count(),90);
    samples.zoom=await canvas.locator(".visual-zoom").evaluate(async el=>{
      const times=[];
      for(let i=0;i<20;i++){
        const t=performance.now();
        el.querySelectorAll("button")[i%2?0:2].click();
        await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
        times.push(performance.now()-t);
      }
      return times;
    });
  }
  await page.evaluate(()=>{void window.__hubShell.lockNow();});
  await page.locator(".hub-lock").waitFor();
  assert.equal(await page.locator("#today-cards > *, iframe[data-app], #cmd-list").count(),0);
  metadata.locked=true;
}finally{
  await browser?.close();await device?.close();server.kill();
  const summary={};
  for(const [key,values] of Object.entries(samples)){
    const a=values.slice().sort((x,y)=>x-y),n=a.length;
    summary[key]=[n,(a[Math.floor((n-1)/2)]+a[Math.floor(n/2)])/2,a[Math.ceil(.95*n)-1]];
  }
  console.log("summary",JSON.stringify(summary));
  if(process.env.HUB_REPORT)writeFileSync(process.env.HUB_REPORT,JSON.stringify({metadata,summary,memory,samples},null,2)+"\n");
}
