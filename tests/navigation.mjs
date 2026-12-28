import assert from "node:assert/strict";

export async function navigation(page, baseline) {
  await page.evaluate(() => {
    const toggle = document.querySelector("[data-act=expand-apps]");
    if (toggle?.ariaExpanded !== "true") toggle?.click();
    window.__hubShell.openApp("calendar");
  });
  await page.frameLocator("iframe[data-app=calendar]").locator("#today-btn").waitFor();
  await page.evaluate(()=>window.__hubShell.go("today"));
  await page.locator("[data-widget=next]").first().waitFor();
  await page.waitForTimeout(1000);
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
    await new Promise(resolve=>setTimeout(resolve,250));
    return {times, switches, reads, retained:button === document.querySelector(next), heap:performance.memory?.usedJSHeapSize};
  });
  console.log("navigation",result.reads,result.retained,result.heap);
  if (!baseline) {
    assert(result.retained, "Выбранный день и DOM календаря должны сохраниться");
    assert.equal(result.reads["dump/calendar"] || 0,0);
    assert.equal(result.reads["dump/nine-lists"] || 0,0);
  }
  return {home:result.times, switch:result.switches};
}
