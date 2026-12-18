import assert from "node:assert/strict";
import { PNG } from "pngjs";

const luminance = rgb => {
  const [r,g,b] = rgb.map(value => {
    const n = value/255;
    return n <= 0.04045 ? n/12.92 : ((n+0.055)/1.055)**2.4;
  });
  return 0.2126*r + 0.7152*g + 0.0722*b;
};

// axe оставляет ручную проверку текста на фото. Снимаем тот же экран без
// глифов, чтобы учесть изображение, градиент и полупрозрачную поверхность.
export async function cardContrast(page) {
  const selector = '#today-cards :is(.hub-card__main, .hub-card__note, .hub-card__app > span)';
  const areas = await page.evaluate(async selector => {
    await document.fonts.ready;
    const ctx = document.createElement('canvas').getContext('2d',{willReadFrequently:true});
    const bottom = document.querySelector('#screen-today').getBoundingClientRect().bottom;
    const areas = [];
    for (const node of document.querySelectorAll(selector)) {
      const style = getComputedStyle(node);
      ctx.clearRect(0,0,1,1);
      ctx.fillStyle = style.color;
      ctx.fillRect(0,0,1,1);
      const rgba = [...ctx.getImageData(0,0,1,1).data];
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const box of range.getClientRects()) {
        if (box.top<0 || box.bottom>bottom || !box.width) continue;
        areas.push({name:node.closest('[data-card]').dataset.card, field:node.parentElement.classList.contains('hub-card__app')?'app':node.className,
          left:box.left,right:Math.min(box.right,innerWidth),y:Math.floor((box.top+box.bottom)/2),rgba,
          large:parseFloat(style.fontSize)>=(Number(style.fontWeight)>=700?18.67:24)});
      }
    }
    return areas;
  },selector);
  assert(areas.some(area=>area.field==="hub-card__main"),"Не виден текст карточек");
  const shot = PNG.sync.read(await page.screenshot({animations:"disabled",caret:"hide",
    style:selector+" { -webkit-text-fill-color:transparent !important; text-shadow:none !important; }"}));
  const results = [];
  for (const {name,field,left,right,y,rgba,large} of areas) {
    const alpha=rgba[3]/255;
    let ratio=Infinity;
    for(let x=Math.ceil(left);x<right;x+=4) {
      const offset=(y*shot.width+x)*4;
      const bg=[...shot.data.subarray(offset,offset+3)];
      const fg=bg.map((channel,i)=>channel*(1-alpha)+rgba[i]*alpha);
      const a=luminance(fg),b=luminance(bg);
      ratio=Math.min(ratio,(Math.max(a,b)+0.05)/(Math.min(a,b)+0.05));
    }
    const limit=large?3:4.5;
    results.push({name,field,ratio:Math.floor(ratio*100)/100,limit});
  }
  return results;
}

export async function keyboardAndCards(page) {
  const focused = selector => page.waitForFunction(selector=>document.activeElement.matches(selector),selector);
  await page.evaluate(()=>window.__hubShell.go("settings"));
  const selected = '[data-theme-id][aria-checked=true]';
  assert.equal(await page.locator('[data-theme-id][tabindex="0"]').count(),1);
  await page.locator(selected).press("ArrowRight");
  await focused('[data-theme-id="mist"][aria-checked=true]');
  await page.keyboard.press("Home");
  await focused('[data-theme-id="forest"][aria-checked=true]');
  await page.keyboard.press("ArrowLeft");
  await focused('[data-theme-id="marble"][aria-checked=true]');
  await page.keyboard.press("ArrowRight");
  await focused('[data-theme-id="forest"][aria-checked=true]');
  await page.keyboard.press("Tab");
  await focused('[data-act="theme-new"]');

  const move = page.locator('[data-app-move][data-d="1"]').first();
  const id = await move.getAttribute("data-app-move");
  await move.press("Enter");
  await focused('[data-app-move="'+id+'"][data-d="1"]');
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  await focused('[data-app-move="'+id+'"][data-d="1"]');
  assert.equal(await move.getAttribute("data-app-move"),id);

  await page.evaluate(()=>window.__hubShell.go("today"));
  await page.locator('[data-card-action="inbox"]').focus();
  await page.evaluate(()=>{
    const {state}=window.__hubShell;
    state.items.push({id:"test-clip",text:"ОченьДлинныйТекст".repeat(4),created:new Date().toISOString()});
    state.changed("inbox");
  });
  await focused('[data-card-action="inbox"]');
  for(const width of [320,360,390]) {
    await page.setViewportSize({width,height:800});
    const clipped=await page.evaluate(()=>{
      const card=document.querySelector('[data-card="inbox"]');
      card.querySelector(".hub-card__app > span").textContent="ДлинноеНазваниеБезПробелов";
      card.querySelector(".hub-card__main").textContent="Очень длинная строка на главной карточке ".repeat(3);
      card.querySelector(".hub-card__note").textContent="Важное уточнение для сегодняшней задачи ".repeat(3);
      return [...document.querySelectorAll('#today-cards :is(.hub-card__main,.hub-card__note,.hub-card__app > span)')]
        .filter(el=>el.scrollWidth>el.clientWidth+1 || el.scrollHeight>el.clientHeight+1)
        .map(el=>el.textContent);
    });
    assert.deepEqual(clipped,[], "Обрезан текст на ширине "+width);
  }
  await page.evaluate(()=>{
    const {state}=window.__hubShell;
    state.items=state.items.filter(item=>item.id!=="test-clip");
    state.changed("inbox");
  });
  await page.keyboard.press("Control+k");
  await focused("#cmd-q");
  await page.keyboard.press("ArrowDown");
  await page.waitForSelector('#cmd-list [aria-selected="true"]');
  await page.keyboard.press("Escape");
  await focused('[data-card-action="inbox"]');
}

export async function failedPreferences(page) {
  await page.evaluate(()=>{
    const {core}=window.__hubShell;
    const original=core.set;
    core.set=async(ns,key,...args)=>{
      if(ns==="hub" && key==="settings" && !window.allowSettings) throw new Error("Пробная ошибка записи");
      return original(ns,key,...args);
    };
    window.__hubShell.go("settings");
  });
  await page.fill("#set-name","Новое имя");
  await page.locator("#set-name").press("Tab");
  await page.locator('#set-name[aria-invalid="true"]').waitFor();
  assert.equal(await page.evaluate(()=>window.__hubShell.state.settings.name),"Проверка");
  assert.equal(await page.getByText("Сохранено на устройстве",{exact:true}).count(),0);
  await page.evaluate(()=>{window.allowSettings=true;});
  await page.locator("#name-retry").press("Enter");
  await page.locator("#name-status").getByText("Сохранено на устройстве",{exact:true}).waitFor();
  await page.locator(".hub-toast--danger").filter({hasText:"Пробная ошибка записи"}).waitFor({state:"hidden",timeout:2000});
  assert.equal(await page.evaluate(()=>window.__hubShell.state.settings.name),"Новое имя");
  await page.evaluate(()=>{window.allowSettings=false;});
  await page.click('[data-act="edit-layout"]');
  const draft=page.locator('.workshop [data-group="todayOrder"] article input').first();
  await draft.fill("Проверка повтора");
  await page.click(".workshop [data-save]");
  await page.locator('.workshop [role="status"]').filter({hasText:"не сохранено"}).waitFor();
  assert.equal(await draft.inputValue(),"Проверка повтора");
  await page.evaluate(()=>{window.allowSettings=true;});
  await page.keyboard.press("Enter");
  await page.locator("#today-cards").getByText("Проверка повтора",{exact:true}).waitFor();
  const saved=await page.evaluate(()=>window.__hubShell.core.get("hub","settings"));
  assert.equal(saved.name,"Новое имя");
}
