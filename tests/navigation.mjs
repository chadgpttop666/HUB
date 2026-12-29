import assert from "node:assert/strict";

export async function navigation(page, baseline, soak) {
  if (!baseline) assert.equal(await page.locator("iframe[data-app]").count(),0,"Нет фоновых приложений для карточек");
  await page.evaluate(() => {
    const toggle = document.querySelector("[data-act=expand-apps]");
    if (toggle?.ariaExpanded !== "true") toggle?.click();
    window.__hubShell.openApp("calendar");
  });
  await page.frameLocator("iframe[data-app=calendar]").locator("#today-btn").waitFor();
  await page.evaluate(()=>window.__hubShell.go("today"));
  await page.locator("[data-widget=next]").first().waitFor();
  await page.waitForTimeout(1000);
  if (soak) await checkMemory(page);
  const result = await page.evaluate(async () => {
    const {core, go, openApp} = window.__hubShell;
    const reads = {}, times = [], switches = [];
    for (const name of ["dump", "dumpKeys", "get"]) {
      const read = core[name];
      core[name] = function(ns,...args) {
        const key = name + "/" + ns;
        reads[key] = (reads[key] || 0) + 1;
        return read.call(this, ns, ...args);
      };
    }
    const paint = () => new Promise(resolve => void requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    const next = "[data-card=calendar] [data-widget=next]";
    document.querySelector(next).click();
    await paint();
    const button = document.querySelector(next);
    const screen = document.querySelector("#screen-today");
    screen.scrollTop = Math.min(120,screen.scrollHeight - screen.clientHeight);
    const scroll = screen.scrollTop;
    for (let i=0; i<30; i++) {
      const t = performance.now();
      openApp("calendar");
      await paint();
      const start = performance.now();
      switches.push(start-t);
      go("today");
      do { await paint(); } while (!document.querySelector(next) && performance.now()-start < 5000);
      times.push(performance.now()-start);
    }
    await new Promise(resolve=>void setTimeout(resolve,250));
    const retained = button === document.querySelector(next);
    const before = {...reads}; window.sourceReads = reads;
    await core.set("chronos","records/r-test",{id:"test",name:"Точечная правка",startedAt:Date.now()-1000,endedAt:null});
    return {times, switches, reads:before, retained, scroll, afterScroll:screen.scrollTop, heap:performance.memory?.usedJSHeapSize};
  });
  console.log("navigation",result.reads,result.retained,result.heap);
  if (!baseline) {
    assert.equal(result.scroll,result.afterScroll,"Прокрутка главной должна сохраниться");
    assert(result.retained, "Выбранный день и DOM календаря должны сохраниться");
    assert.equal(result.reads["dump/calendar"] || 0,0);
    assert.equal(result.reads["dump/nine-lists"] || 0,0);
    await page.waitForSelector("[data-card=chronos] [data-widget=stop][value=test]");
    for (const ns of ["calendar","nine-lists","knowledge"]) assert.equal(await page.evaluate(ns=>window.sourceReads["dump/"+ns] || 0, ns),0);
    await page.evaluate(()=>{ void window.__hubShell.lockNow(); });
    await page.waitForSelector(".hub-lock");
    assert.equal(await page.locator("#today-cards > *, iframe[data-app]").count(),0);
  }
  return {home:result.times, switch:result.switches};
}

// Separate from the timed run. Garbage collection would distort its p95.
async function checkMemory(page) {
  let initialFrames;
  for (let batch = 0; batch <= 10; batch++) {
    if (batch) await page.evaluate(async () => {
      const {openApp, go} = window.__hubShell;
      const paint = () => new Promise(resolve => void requestAnimationFrame(() => requestAnimationFrame(resolve)));
      for (let i=0; i<30; i++) {
        openApp("calendar");
        await paint();
        go("today");
        await paint();
      }
    });
    await page.requestGC();
    const counts = await page.evaluate(() => ({
      bytes:performance.memory.usedJSHeapSize,
      nodes:document.querySelectorAll("*").length,
      frames:document.querySelectorAll("iframe[data-app]").length,
      calendars:document.querySelectorAll("[data-card=calendar] [data-widget=next]").length
    }));
    initialFrames ??= counts.frames;
    assert.equal(counts.frames,initialFrames);
    assert.equal(counts.calendars,1);
    console.log("memory",batch*30,counts);
  }
}
