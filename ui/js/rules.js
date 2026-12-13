import {core} from "./core.js";

const pref="device/rules-v1", history="rule-events/";
const defaults={books:false,calendar:false,notifyBooks:true,notifyCalendar:true,from:22,to:8};
const fresh=x=>x&&!x.hidden&&!x.private&&!x.trashedAt&&!x.deletedAt&&!x.deleted&&!x.conflict;
const keyOf=async text=>Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(text))),n=>n.toString(16).padStart(2,"0")).join("").slice(0,32);
const quiet=({from,to},hour)=>from>to?hour>=from||hour<to:hour>=from&&hour<to;
const unchanged=(a,b)=>a&&b&&Object.keys(a).length===Object.keys(b).length&&Object.keys(a).every(k=>JSON.stringify(a[k])===JSON.stringify(b[k]));
const booksRead=async()=>Object.values((await core.dump("books","books")).json).filter(b=>fresh(b)&&b.status==="read"&&b.id);
export function createRules({enabled,openApp,toast,refresh}){
  let session,interval,timer,tail=Promise.resolve();
  function stop(){
    session=null;clearInterval(interval);clearTimeout(timer);
  }
  function start(){
    stop();session={};
    tick();interval=setInterval(tick,30000);
  }
  function enqueue(fn){
    const s=session;
    tail=tail.then(()=>s&&session===s&&fn(()=>s===session)).catch(()=>{
      if(s===session)toast("Не удалось выполнить правило. Проверьте центр уведомлений.",{tone:"danger"});
    });
    return tail;
  }
  function tick(){
    clearTimeout(timer);
    if(session)timer=setTimeout(()=>enqueue(scan),250);
  }
  window.addEventListener("hub-rule-input",tick);
  document.addEventListener("visibilitychange",tick);

  async function scan(active){
    const p=await core.get("hub",pref);
    if(!active()||!p||(!p.books&&!p.calendar))return;
    const now=Date.now(),before=JSON.stringify(p);
    const conflicts=new Set(Object.values((await core.dump("hub","conflicts")).json).map(v=>v?.ns+"/"+v?.key));
    const notify=msg=>{if(active()&&!quiet(p,new Date().getHours()))toast(msg,{action:"Посмотреть",onAction:open});};
    if(p.books&&enabled("books")&&enabled("nine-lists")&&active()){
      const read=await booksRead(),seen=new Set(p.read);
      for(const b of read){
        if(!active())return;
        if(seen.has(b.id)||conflicts.has("books/books/"+b.id))continue;
        const id="review-"+await keyOf("books/"+b.id),key="records/"+id,path=history+id;
        if(await core.get("hub",path)||await core.get("nine-lists",key)||!active())continue;
        const stamp=/^\d{4}-\d\d-\d\d$/.test(b.finished)?b.finished+"T12:00:00.000Z":new Date(b.created||0).toISOString();
        const snapshot={id,list:"backlog",text:"Написать рецензию на «"+String(b.title).slice(0,200)+"»",created:stamp,tags:["рецензия"],sourceBookId:b.id};
        const entry={rule:"books",source:b.id,result:id,when:stamp,snapshot};
        // Claim before writing. An interrupted write needs explicit review, never a blind retry.
        await core.set("hub",path,entry);
        if(!active())return;
        await core.set("nine-lists",key,snapshot,{});
        if(active())await refresh(key);
        if(p.notifyBooks)notify("В «9 списках» появилась задача на рецензию");
      }
      p.read=read.filter(b=>!conflicts.has("books/books/"+b.id)).map(b=>b.id).sort();
    }
    if(p.calendar&&enabled("calendar")&&enabled("chronos")&&active()){
      const events=Object.values((await core.dump("calendar","events")).json);
      for(const e of events){
        if(!active())return;
        if(!fresh(e)||!e.id||!e.time||conflicts.has("calendar/events/"+e.id))continue;
        const time=Date.parse(e.date+"T"+e.time);
        if(!(time>p.since&&time<=now&&now-time<86400000))continue;
        const id="timer-"+await keyOf([e.id,e.date,e.time].join("/")),path=history+id;
        if(await core.get("hub",path)||!active())continue;
        await core.set("hub",path,{rule:"calendar",source:e.id,result:id,when:e.date+"T"+e.time});
        if(p.notifyCalendar)notify("Началось событие. Открыть Хронос?");
      }
      p.since=now;
    }
    if(active()&&before!==JSON.stringify(p))await core.set("hub",pref,p);
  }
  function open(){
    if(!session)return;
    const dlg=document.createElement("dialog");
    dlg.className="hub-dialog";
    dlg.innerHTML=`<form class="discovery-form">
      <h2 class="hub-dialog__title">Правила и уведомления</h2>
      <span>На этом устройстве, пока Хаб открыт. После разблокировки проверим пропущенные события за сутки.</span>
      <fieldset><legend>Календарь</legend>
      <label><input type="checkbox" name="calendar"> Предложить Хронос в начале события</label>
      <p>Пример. В 10:00 «Встреча» появится в центре. Таймер вы запускаете сами.</p>
      <label><input type="checkbox" name="notifyCalendar"> Показывать подсказку</label></fieldset>
      <fieldset><legend>Книги</legend>
      <label><input type="checkbox" name="books"> Создавать задачу после прочтения</label>
      <p>Пример. «Написать рецензию на „Кант“» → 9 списков, Бэклог. Один раз на книгу.</p>
      <label><input type="checkbox" name="notifyBooks"> Показывать подсказку</label></fieldset>
      <label>Тихие часы с <input type="number" min="0" max="23" required name="from"> до <input type="number" min="0" max="23" required name="to"></label>
      <div class="hub-dialog__actions"><button type="button" class="hub-btn" data-close>Закрыть</button><button class="hub-btn hub-btn--primary" disabled>Сохранить</button></div>
      <label>Уведомления <select class="hub-input" name="category"><option value="">Все</option><option value="books">Книги</option><option value="calendar">Календарь</option></select></label>
      <div data-log>Загрузка…</div></form>`;
    const form=dlg.querySelector("form"),fields=form.elements,log=form.querySelector("[data-log]");
    dlg.querySelector("[data-close]").onclick=()=>dlg.close();
    dlg.onclose=()=>dlg.remove();document.body.append(dlg);dlg.showModal();
    enqueue(async active=>{
      const p={...defaults,...await core.get("hub",pref)};
      if(!active()||!dlg.open)return;
      for(const k of Object.keys(defaults))fields[k][typeof defaults[k]==="boolean"?"checked":"value"]=p[k];
      dlg.querySelector("[disabled]").disabled=false;
    });
    form.onsubmit=e=>{
      e.preventDefault();
      enqueue(async active=>{
        const p={...defaults,...await core.get("hub",pref)};
        if(fields.books.checked&&!p.books)p.read=(await booksRead()).map(b=>b.id).sort();
        if(fields.calendar.checked&&!p.calendar)p.since=Date.now();
        for(const k of Object.keys(defaults))p[k]=typeof defaults[k]==="boolean"?fields[k].checked:fields[k].valueAsNumber;
        if(active()){await core.set("hub",pref,p);dlg.close();tick();}
      });
    };
    function draw(){enqueue(async active=>{
      const entries=Object.entries((await core.dump("hub","rule-events")).json).filter(([,x])=>x&&!x.dismissed&&(!fields.category.value||fields.category.value===x.rule)).sort((a,b)=>String(b[1].when).localeCompare(String(a[1].when)));
      if(!active()||!dlg.open)return;
      log.replaceChildren();
      for(const [path,x] of entries){
        const book=x.rule==="books";
        if(!["books","calendar"].includes(x.rule)||!enabled(x.rule)||!/^((review|timer)-[0-9a-f]{32})$/.test(x.result)||path!==history+x.result)continue;
        const source=await core.get(x.rule,(book?"books/":"events/")+x.source);
        if(!active()||!dlg.open)return;
        const row=document.createElement("section");log.append(row);
        row.textContent=(book?"Книга прочитана":"Началось событие")+" · "+(fresh(source)?source.title:"Источник недоступен")+" · "+String(x.when).slice(0,16).replace("T"," ");
        const actions=document.createElement("div");row.append(actions);
        function button(label,fn){
          const b=document.createElement("button");b.type="button";b.className="hub-btn hub-btn--sm hub-btn--quiet";b.textContent=label;b.onclick=fn;actions.append(b);
        }
        function go(ns,action){if(session&&enabled(ns)){dlg.close();openApp(ns,action,"app.open");}}
        if(fresh(source)){
          button("Источник",()=>go(x.rule,{open:book?"book":"event",id:x.source}));
          if(!book)button("В Хронос",()=>go("chronos",{open:"proposal",title:source.title}));
        }
        const key="records/"+x.result;
        if(book){
          const task=await core.get("nine-lists",key);
          if(!active())return;
          if(task&&!task.trashedAt)button("Задача",()=>go("nine-lists",{open:"record",id:x.result}));
          else actions.append("Задача недоступна · ");
        }
        const dismiss=async active=>{if(active()){await core.set("hub",path,{...x,dismissed:true});draw();}};
        if(book)button("Отменить задачу",()=>enqueue(async active=>{
          const org=await core.get("nine-lists","organization");
          const task=await core.get("nine-lists",key);
          if(!active())return;
          if(!unchanged(task,x.snapshot)||org?.placements?.[x.result]||task.id!==x.result||task.sourceBookId!==x.source){
            actions.prepend("Задача изменилась или недоступна. Отмена пропущена. ");return;
          }
          await core.set("nine-lists",key,{...task,trashedAt:new Date().toISOString()});
          if(active())await refresh(key);
          await dismiss(active);
        }));
        button("Скрыть",()=>enqueue(dismiss));
      }
      if(!log.childElementCount)log.textContent="Пока нет уведомлений";
    });}
    fields.category.onchange=draw;draw();
  }
  return {start,stop,tick,open};
}
