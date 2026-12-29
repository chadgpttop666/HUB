import {feed, todayCard, groups, dateAt, format, deadline, types, states, day, start, range, summarize} from "./model.js";
const {hub,HubUI:H}=window;
const stream=document.querySelector("#stream"), dialog=document.querySelector("dialog");
const records = new Map();
const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const icon=name=>'<i data-icon="'+name+'"></i>';
const icons={continuous:"timer",daily:"list-checks",sum:"chart-column",limit:"sliders-horizontal"};
const button=(act,label,id="",cls="")=>`<button type="button" class="hub-btn hub-btn--sm ${cls}" data-act="${act}" data-id="${esc(id)}">${label}</button>`;
const date=(t,z)=>new Date(t).toLocaleString("ru-RU",{day:"numeric",month:"short",year:"numeric",hour:"2-digit",minute:"2-digit",timeZone:z});
const local=()=>day(Date.now(),Intl.DateTimeFormat().resolvedOptions().timeZone);
const values=prefix=>[...records].filter(([k])=>k.startsWith(prefix+"/")).map(([,v])=>v);
const attempt=id=>records.get("attempts/"+id);
const template=id=>records.get("challenges/"+id);
const stats=a=>summarize(a,values(a.snapshot.trackingType==="sum"?"entries":"checkins"));
const period=d=>d.kind==="until"?"до "+d.date:d.count+(d.kind==="hours"?" ч.":" дн.");
let history=!!hub.resume?.history,busy=false,timer,opened;
function progress(s){
  return `<div class="progress"><div class="line"><b>${esc(s.label)}</b>${s.percent+"%"}</div>
    <progress aria-label="Прогресс" max="100" value="${s.percent}"></progress></div>`;
}
const undo=new Map();
function row(item,summary){
  const a=item.snapshot?item:null,t=a?a.snapshot:item,s=summary||(a&&stats(a));
  const title=a?(s.group==="finish"&&s.status==="active"?"Цель достигнута":states[s.status]):t.scheduledStart?"Запланировано":"Идея";
  const type=t.trackingType;
  const reversible=a&&!a.finishedAt&&undo.get(a.id)===s.log.find(e=>e.date===s.last)&&undo.has(a.id);
  const [action,label]=!a?["start","Начать"]:reversible&&s.group!=="finish"?["undo","Отменить отметку"]:s.action||[];
  const info=a?(a.finishedAt?date(a.finishedAt,a.timeZone):s.status==="pending"?"Срок истёк":"Осталось "+s.left):
    (t.scheduledStart?"Старт "+t.scheduledStart:"Без даты");
  const detail=a?"view":"plan";
  return `<article class="hub-glass" data-row="${detail}" data-id="${esc(item.id)}">
    <button class="name" data-act="${detail}" data-id="${esc(item.id)}"><span class="emblem">${icon(icons[type])}</span>
    <span><strong>${esc(t.title)}</strong><small>${esc(t.rule)}</small><small>${esc(info)} · ${a?date(a.endsAt,a.timeZone):esc(period(t.duration))}</small></span></button>
    ${a?'<div class="stack">'+progress(s)+(s.info&&!a.finishedAt?"<small>"+esc(s.info)+"</small>":"")+"</div>":`<small>${types[type]}</small>`}
    <div class="actions"><span class="badge">${title}</span>${action?button(action,label,item.id,action==="mark"&&type==="continuous"?"hub-btn--quiet":"hub-btn--primary"):""}
    ${reversible&&s.group==="finish"?button("undo","Отменить отметку",a.id,"hub-btn--quiet"):""}
    <button class="hub-btn hub-btn--quiet hub-btn--sm" data-act="${a?"menu":"plan"}" data-id="${esc(item.id)}" aria-label="Действия · ${esc(t.title)}">${icon("ellipsis")}</button></div>
  </article>`;
}
function render(){
  const all=values("attempts"),active=all.filter(a=>!a.finishedAt).sort((a,b)=>a.endsAt-b.endsAt||a.startedAt-b.startedAt);
  const done=all.filter(a=>a.finishedAt).sort((a,b)=>b.finishedAt-a.finishedAt);
  const plans=values("challenges").filter(t=>!active.some(a=>a.challengeId===t.id) && (!t.launched || t.scheduledStart));
  const sections=feed(active,[...values("checkins"),...values("entries")]);
  const first=active.find(a=>a.endsAt>Date.now());
  hub.today.set(todayCard(sections,plans.length));
  clearTimeout(timer);
  if(hub.visible)timer=setTimeout(render,Math.max(100,Math.min(60000,first?first.endsAt-Date.now()+10:60000)));
  document.querySelectorAll("nav button").forEach(b=>b.setAttribute("aria-pressed",String((b.dataset.act==="history")===history)));
  const section=(name,items,id="")=>items.length?`<section id="${id}"><h2>${name} <span>${items.length}</span></h2>${items.map(x=>x.a?row(x.a,x.summary):row(x)).join("")}</section>`:"";
  let html="";
  if(history) {
    for(const id of new Set(done.map(a=>a.challengeId))){
      const group=done.filter(a=>a.challengeId===id);
      html+=section(esc(template(id)?.title||group[0].snapshot.title)+" · Пройдено "+group.filter(a=>stats(a).status==="passed").length+" из",group);
    }
  } else html=Object.entries(groups).map(([id,name])=>section(name,sections[id],id)).join("")
    +section("Запланировано",plans.filter(t=>t.scheduledStart).sort((a,b)=>a.scheduledStart.localeCompare(b.scheduledStart)))
    +section("Идеи",plans.filter(t=>!t.scheduledStart));
  const focus=document.activeElement, key=stream.contains(focus)&&[focus.dataset.act,focus.dataset.id];
  stream.innerHTML=html||`<div class="hub-empty hub-glass"><h2>${history?"История пока пуста":"Попробуйте что-то на неделю"}</h2><p class="hub-muted">${history?"Здесь сохранятся завершённые и прекращённые попытки.":"Например, читать по 20 минут в день. Выберите условие и срок или сохраните идею на потом."}</p></div>`;
  H.icons(stream);
  if(key) [...stream.querySelectorAll("button")].find(b=>b.dataset.act===key[0]&&b.dataset.id===key[1])?.focus({preventScroll:true});
  if(opened&&dialog.open&&!busy&&attempt(opened)) details(attempt(opened));
}
function error(e){
  const field=dialog.open&&dialog.querySelector("[role=alert]");
  if(field)field.textContent=e.message||String(e);
  else H.toast(e.message||String(e),{tone:"warning",icon:"circle-alert"});
}
function modal(title,body,save,label="Сохранить"){
  opened=null;
  dialog.innerHTML=`<header><h2 id="heading">${esc(title)}</h2><button class="hub-btn hub-btn--quiet" data-act="close" aria-label="Закрыть">${icon("x")}</button></header>
  <form>${body}<div role="alert"></div>${save?`<div class="actions">${button("close","Отмена")}<button class="hub-btn hub-btn--primary" type="submit">${label}</button></div>`:""}</form>`;
  H.icons(dialog);
  dialog.querySelector("form").onsubmit=e=>{
    e.preventDefault();
    if(save) run(()=>save(Object.fromEntries(new FormData(e.target))));
  };
  if(!dialog.open) dialog.showModal();
  dialog.scrollTop=0;
  dialog.querySelector("input,select,form button")?.focus({preventScroll:true});
}
async function run(fn){
  if(busy)return;
  busy=true;
  try { await fn(); } catch(e){error(e)} finally {busy=false;}
}
dialog.oncancel=e=>{if(busy)e.preventDefault()};
const field=(key,label,value="",attrs="")=>`<label class="hub-field"><span class="hub-label">${esc(label)}</span><input class="hub-input" name="${key}" value="${esc(value)}" ${attrs}></label>`;
const select=(key,label,options,value)=>`<label class="hub-field"><span class="hub-label">${label}</span><select name="${key}" class="hub-input">${Object.entries(options).map(([k,v])=>`<option value="${k}" ${k===value?"selected":""}>${v}</option>`).join("")}</select></label>`;
const store=(prefix,value)=>({key:prefix+"/"+value.id,value});
async function launch(t,now=true){
  if(now && values("attempts").some(a=>a.challengeId===t.id&&!a.finishedAt)) throw Error("Попытка уже запущена");
  const a=now?start(t):null;
  const updated=now?{...t,launched:true,scheduledStart:null,updatedAt:Date.now()}:t;
  await hub.data.batch([store("challenges",updated),...(a?[store("attempts",a)]:[])]);
  dialog.close();history=false;render();
  if(a?.snapshot.reminder)await remind(a,true);
}
async function remind(a,enable){
  try {
    if(enable)await hub.reminders.schedule(a.id,{at:a.endsAt,kind:"normal"});
    else await hub.reminders.cancel(a.id);
  }catch{H.toast("Попытка сохранена. Проверьте разрешение на напоминания.",{tone:"warning"})}
}
const choices={
  continuous:["Продержаться без чего-то","Не есть сладкое 72 часа","Условие","Не есть сладкое"],
  daily:["Делать каждый день","Читать по 20 минут 7 дней","Действие","Читать"],
  sum:["Набрать за срок","Посвятить проекту 10 часов за неделю","Действие","Работать над проектом"],
  limit:["Не превышать лимит","До 60 минут в соцсетях в день","Что ограничить","Соцсети"]
};
function choose(){
  modal("Что хочешь попробовать?",Object.entries(choices).map(([id,[label,example]])=>
    `<button class="choice name" data-act="choose" type="button" data-id="${id}"><span class="emblem">${icon(icons[id])}</span><span><strong>${label}</strong><small>${example}</small></span></button>`).join(""));
}
const method=type=>({continuous:"Ежедневные отметки не нужны. В конце подтверди результат.",sum:"Добавляй каждый вклад. Завершить можно сразу после достижения цели.",daily:"Отмечай результат каждый день.",limit:"Записывай итог за день, в том числе ноль."})[type];
function edit(t={},type=t.trackingType){
  const duration=t.duration||{}, live=values("attempts").some(a=>a.challengeId===t.id&&!a.finishedAt);
  const daily=type==="daily", exact=["continuous","sum"].includes(type);
  const kinds={days:"Календарные дни",...(exact?{hours:"Точные часы"}:{}),until:"По дату включительно"};
  const [label,,prompt,example]=choices[type];
  modal(t.id?"Изменить шаблон":label,`
    ${field("title",prompt+" · название",t.title,'required maxlength="100" placeholder="'+example+'"')}
    ${daily?select("mode","Как отмечать",{check:"Сделано или пропуск",number:"Минимум в день"},t.target?"number":"check"):""}
    ${type!=="continuous"?`<div class="pair" id="amount">${field("target",daily?"Минимум":type==="limit"?"Максимум за день":"Общая цель",t.target,'type="number" step="0.000001" min="0.000001" required')}${field("unit","Единица",t.unit??(type==="sum"?"ч":"мин"),'required maxlength="24"')}</div>`:""}
    <div class="pair">${select("kind","Срок",kinds,duration.kind)}
    ${field("count","Длительность",duration.count||7,'type="number" min="1" max="87600" required')}
    ${field("date","Последний день",duration.date,'type="date" required min="'+local()+'"')}</div>
    <div class="quick">${[3,7,14,30,"Свой"].map(n=>button("days",n==="Свой"?n:n+" дн.",n,"hub-btn--quiet")).join("")}</div>
    ${live?'<p class="hub-muted">Изменения вступят в силу при следующем запуске.</p>':select("when","Начало",{now:"Сейчас",later:"Запланировать",idea:"Оставить как идею"},t.scheduledStart?"later":t.id?"idea":"now")}
    ${field("scheduledStart","Дата начала",t.scheduledStart,'type="date" required min="'+local()+'"')}
    ${field("rule","Условие · можно изменить",t.rule,'maxlength="280"')}
    <div class="summary"><p role="status"></p><small>${method(type)}</small>
    <small>Календарные дни включают день старта и заканчиваются в полночь.${exact?" Точные часы отсчитываются с минуты запуска.":""}</small></div>
    ${field("note","Заметка",t.note,'maxlength="1000"')}
    <label><input type="checkbox" name="reminder" ${t.reminder?"checked":""}> Напомнить в конце срока</label>`,async data=>{
    const {kind,when}=data;
    const title=data.title.trim(),rule=data.rule.trim()||suggested();
    if(!title)throw Error("Укажите название");
    if(data.target&&!data.unit.trim())throw Error("Укажите единицу измерения");
    if(data.date&&data.scheduledStart>data.date)throw Error("Начало позже окончания");
    if(t.id&&t!==template(t.id))throw Error("Шаблон изменился. Откройте его заново.");
    await launch({...t,id:t.id||crypto.randomUUID(),title,rule,trackingType:type,createdAt:t.createdAt??Date.now(),updatedAt:Date.now(),schemaVersion:1,
      unit:data.unit?.trim()||"",target:data.target?Number(data.target):null,scheduledStart:data.scheduledStart||null,
      duration:getDuration(),note:data.note,reminder:!!data.reminder,launched:live},when==="now");
  });
  const form=dialog.querySelector("form"),f=form.elements;
  let custom=!!t.rule;
  function getDuration(){
    const kind=f.kind.value;
    return kind==="until"?{kind,date:f.date.value}:{kind,count:Number(f.count.value)};
  }
  function suggested(){
    const title=f.title.value.trim()||example;
    if(type==="continuous")return title;
    if(f.mode?.value==="check")return title+" каждый день";
    const amount=(f.target.value?format(f.target.value):"…")+" "+f.unit.value.trim();
    return title+" — "+(daily?"не менее "+amount+" в день":type==="limit"?"не более "+amount+" в день":amount+" за весь срок");
  }
  function refresh(e){
    function show(input,on){input.disabled=!on;input.closest("label").hidden=!on}
    if(f.target){
      const simple=f.mode?.value==="check";
      f.target.disabled=f.unit.disabled=form.querySelector("#amount").hidden=simple;
    }
    show(f.count,f.kind.value!=="until");show(f.date,f.kind.value==="until");
    show(f.scheduledStart,f.when?.value==="later");
    if(e?.target===f.rule)custom=!!f.rule.value.trim();
    if(!custom&&e?.target!==f.rule)f.rule.value=suggested();
    const when=f.when?.value;
    form.querySelector("[type=submit]").textContent=({now:"Начать",later:"Запланировать",idea:"Сохранить идею"})[when]||"Сохранить";
    let end="Укажите срок";
    try{
      const duration=getDuration();
      if(duration.kind==="until"||duration.count>0)end=when==="now"?"До "+date(deadline(duration)):period(duration)+" · Старт вручную. Срок считается с момента запуска.";
    }catch{ /* незавершённый ввод */ }
    form.querySelector("[role=status]").textContent=(f.rule.value.trim()||suggested())+". "+end;
  }
  form.querySelector(".quick").onclick=e=>{
    const b=e.target.closest("button");if(!b)return;
    e.stopPropagation();
    if(b.dataset.id!=="Свой"){f.kind.value="days";f.count.value=b.dataset.id}
    refresh();const input=f.kind.value==="until"?f.date:f.count;input.focus();input.select();
  };
  form.oninput=refresh;refresh();
}

function dateStrip(a,s){
  const days=(Date.parse(s.last)-Date.parse(s.first))/86400000+1;
  const byDay=new Map(s.log.map(e=>[e.date,e]));
  const missing=[];
  for(let i=0;i<days&&missing.length<7;i++){
    const d=dateAt(s.first,i);if(!byDay.has(d))missing.push(d);
  }
  return `<div><h3>Дни попытки</h3>
    ${missing.length?`<small>Без отметки · ${missing.join(", ")}${days-byDay.size>7?" …":""}</small>`:""}
    <div class="actions">${button("older","Раньше")}${button("newer","Позже")}</div><div class="dates"></div></div>`;
}
function showWeek(a,s,end){
  const box=dialog.querySelector(".dates");
  const byDay=new Map(s.log.map(e=>[e.date,e]));
  const start=Math.max(0,end-6);
  const older=dialog.querySelector("[data-act=older]"),newer=dialog.querySelector("[data-act=newer]");
  older.disabled=start===0;newer.disabled=dateAt(s.first,end)>=s.last;
  older.onclick=e=>{e.stopPropagation();showWeek(a,s,start-1)};
  newer.onclick=e=>{e.stopPropagation();showWeek(a,s,end+7)};
  box.innerHTML=Array.from({length:end-start+1},(_,i)=>{
    const d=dateAt(s.first,start+i),e=byDay.get(d);
    const text=!e?"Без отметки":e.status==="miss"?"Пропуск":e.value==null?"Сделано":format(e.value)+" "+a.snapshot.unit+
      (s.success(e)?" · в норме":a.snapshot.trackingType==="limit"?" · превышение":" · ниже цели");
    return `<div class="log"><span>${d}<br><small>${esc(text)}</small></span>${button("onDate",e?"Исправить":"Заполнить",d,"hub-btn--quiet")}</div>`;
  }).join("");
}
function details(a,menu=false){
  const t=a.snapshot,s=stats(a),type=t.trackingType,ended=!!a.finishedAt;
  const [first,last]=range(a);
  const rows=s.daily?"":s.log.sort((x,y)=>y.date.localeCompare(x.date)||y.updatedAt-x.updatedAt).map(e=>
    `<div class="log"><span>${esc(e.date)} · ${e.status==="miss"?(type==="continuous"?"Нарушение":"Пропуск"):e.value==null?"Выполнено":esc(e.value+" "+t.unit)}
    ${!s.success(e)&&type!=="continuous"&&e.status!=="miss"?" · условие нарушено":""}<br><small>Изменено ${date(e.updatedAt,a.timeZone)}</small></span>
    ${button("correct","Исправить",e.id,"hub-btn--quiet")}</div>`).join("");
  const message=s.bad?"Условие нарушено. Можно исправить ошибочную запись, продолжить наблюдение или завершить попытку как непройденную.":
    type==="continuous"?"Процент показывает прошедшее время. Итог подтверждаете вы.":
    type==="sum"?"Сумма всех вкладов за срок.":"Дни без отметки остаются неизвестными.";
  modal(t.title,`
    <div><h3>${esc(t.rule)}</h3><p class="hub-muted">${types[type]} ${t.target?esc("· "+t.target+" "+t.unit):""} · ${states[s.status]}</p></div>
    ${progress(s)}<p>${esc(s.info)} ${esc(message)}</p>
    <small>${date(a.startedAt,a.timeZone)} — ${date(a.endsAt,a.timeZone)} · ${esc(a.timeZone)}
    ${ended?"<br>Завершено "+date(a.finishedAt,a.timeZone):""}</small>
    ${t.note?"<p>"+esc(t.note)+"</p>":""}
    <div class="actions">
    ${ended?button("repeat","Повторить",a.challengeId,"hub-btn--primary"):
      button("mark",type==="continuous"?"Зафиксировать нарушение":type==="sum"?"Добавить результат":"Отметить",a.id,"hub-btn--primary")+
      (s.canPass?button("passed","Подтвердить успех",a.id):"")+
      (s.status==="pending"||s.bad?button("failed","Не пройдено",a.id):"")+button("stop","Прекратить",a.id)}
    </div>
    ${s.daily?dateStrip(a,s):`<div><h3>Отметки</h3>${rows||'<p class="hub-muted">Пока нет отметок</p>'}</div>`}
    ${button("edit","Изменить шаблон",t.id,"hub-btn--quiet")}
    ${menu?button("history","История попыток"):""}`);
  if(s.daily)showWeek(a,s,(Date.parse(last)-Date.parse(first))/86400000);
  opened=a.id;
}
function mark(a,old,onDate){
  const t=a.snapshot, type=t.trackingType,sum=type==="sum",continuous=type==="continuous";
  const [first,last]=range(a);
  const accumulated=sum?stats(a).value:0;
  const key=date=>"checkins/"+a.id+"/"+date;
  let previous=old;
  modal(old?"Исправить отметку":continuous?"Нарушение":sum?"Добавить результат":"Отметить день",`
    <p>${esc(t.title)} · ${esc(t.rule)}</p>
    ${field("date","Дата",onDate||old?.date||last,`type="date" min="${first}" max="${last}" required ${old&&!sum?"readonly":""}`)}
    <small>${esc(a.timeZone)}</small>
    ${!sum&&!continuous?select("status","Отметка",{done:t.target?"Есть результат":"Выполнено",miss:"Пропуск"}):""}
    ${t.target?field("value",(sum?(old?"Размер вклада":"Сколько добавить"):"Всего за день")+" · "+t.unit,old?.value,`type="number" step="0.000001" min="${sum?"0.000001":"0"}" required`):""}
    <p class="hub-muted" id="existing"></p>
    ${old?button("remove","Убрать отметку",old.id,"hub-btn--quiet"):""}`,async data=>{
    if(attempt(a.id)!==a||previous!==(!sum?records.get(key(data.date)):old&&records.get("entries/"+a.id+"/"+old.id)))throw Error("Данные изменились. Откройте отметку заново.");
    const id=sum?old?.id||crypto.randomUUID():data.date;
    const value={id,attemptId:a.id,date:data.date,status:continuous?"miss":data.status||"done",value:data.value==null?null:Number(data.value),updatedAt:Date.now()};
    await changeLog(a,{key:sum?"entries/"+a.id+"/"+id:key(data.date),value});
  },continuous?"Подтвердить нарушение":"Сохранить");
  const f=dialog.querySelector("form").elements;
  function refresh(){
    if(!sum)previous=records.get(key(f.date.value));
    if(f.status)f.status.value=previous?.status||"done";
    if(f.value&&(!sum||!f.value.value))f.value.value=previous?.value??"";
    toggle();
  }
  function toggle(){
    if(f.value)f.value.disabled=f.value.closest("label").hidden=f.status?.value==="miss";
    const v=Number(f.value?.value);
    const message=previous?"Сохранение заменит предыдущую отметку. ":"";
    dialog.querySelector("#existing").textContent=message+(sum?"Будет набрано "+format(accumulated-(old?.value||0)+v)+" из "+format(t.target)+" "+t.unit:
      type==="limit"&&!f.value.disabled&&v>t.target?"Лимит превышен на "+format(v-t.target)+" "+t.unit:continuous?"Подтвердить нарушение за выбранную дату?":"");
  }
  if(f.value)f.value.oninput=toggle;
  f.date.onchange=refresh;if(f.status)f.status.onchange=toggle;refresh();
  if(old)dialog.querySelector("[data-act=remove]").onclick=async e=>{
    e.stopPropagation();
    const k=sum?"entries/"+a.id+"/"+old.id:key(old.date);
    await run(async()=>{
      if(records.get(k)!==old||attempt(a.id)!==a)throw Error("Отметка уже изменилась");
      await changeLog(a,{key:k,deleted:true});
    });
  };
}
async function changeLog(a,entry){
  const changes=[entry];
  if(a.finishedAt){
    const events=stats(a).log.filter(e=>e.id!==records.get(entry.key)?.id);
    if(entry.value)events.push(entry.value);
    const next=summarize(a,events);
    const status=a.status==="stopped"?"stopped":a.snapshot.trackingType==="continuous"?(next.bad?"failed":a.status):next.reached?"passed":"failed";
    changes.push(store("attempts",{...a,status,updatedAt:Date.now()}));
  }
  await hub.data.batch(changes);
  const current=attempt(a.id);
  if(current.finishedAt||stats(current).bad||stats(current).canPass)details(current);
  else {dialog.close();H.toast("Отметки обновлены",{icon:"check"})}
}
async function finish(a,status){
  if(!a||a.finishedAt||status==="passed"&&!stats(a).canPass)throw Error("Обновите данные попытки");
  await hub.data.set("attempts/"+a.id,{...a,status,finishedAt:Date.now(),updatedAt:Date.now()});
  dialog.close();
  if(a.snapshot.reminder)await remind(a,false);
  H.toast(states[status],{icon:"check"});
}
function tab(value){
  dialog.close();history=value;render();
}
function dispatch(act,id){
  const a=attempt(id),t=template(id);
  switch(act){
    case "feed":case "history":return tab(act==="history");
    case "create":return choose();
    case "choose":return edit({},id);
    case "onDate":{
      const current=attempt(opened);
      return mark(current,records.get("checkins/"+current.id+"/"+id),id);
    }
    case "done":case "undo":return quickMark(a,act);
    case "edit":return edit(t);
    case "close":return dialog.close();
    case "view":case "menu":return details(a,act==="menu");
    case "start":case "repeat":{
      if(t.duration.kind==="until"&&t.duration.date<local())return edit(t);
      return modal(t.title,`<p>${esc(t.rule)}</p><p>До ${date(deadline(t.duration))}</p><small>${method(t.trackingType)}</small>`,()=>{
        if(t!==template(id))throw Error("Шаблон изменился. Откройте его заново.");
        return launch(t);
      },"Начать");
    }
    case "correct":{
      const current=attempt(opened);
      return mark(current,stats(current).log.find(e=>e.id===id));
    }
    case "mark":return mark(a);
    case "plan":return modal(t.title,`<p>${esc(t.rule)}</p><p>${types[t.trackingType]} · ${esc(period(t.duration))}</p>
      <p>${esc(t.note)}</p><div class="actions">${button("edit","Изменить шаблон",id)}${button("start","Начать",id,"hub-btn--primary")}</div>`);
    case "stop":return modal("Прекратить попытку?",'<p>Отметки останутся в истории.</p>',()=>finish(attempt(id),"stopped"),"Прекратить");
    case "passed":case "failed":return finish(a,act);
  }
}
document.addEventListener("click",event=>{
  const el=event.target.closest("[data-act],[data-row]");
  if(el)run(()=>dispatch(el.dataset.act||el.dataset.row,el.dataset.id));
});
async function quickMark(a,act){
  if(!a||a.finishedAt)throw Error("Попытка уже завершена");
  const {last,group}=stats(a),key="checkins/"+a.id+"/"+last;
  if(act==="undo"){
    if(!undo.has(a.id)||records.get(key)!==undo.get(a.id))throw Error("Отметка уже изменилась");
    await hub.data.batch([{key,deleted:true}]);
    undo.delete(a.id);
  }else{
    if(group!=="today"||a.snapshot.target||records.has(key))throw Error("Проверьте отметку");
    const updatedAt=Date.now();
    await hub.data.set(key,{id:last,attemptId:a.id,date:last,status:"done",value:null,updatedAt});
    if(records.get(key)?.updatedAt===updatedAt)undo.set(a.id,records.get(key));
  }
  render();
}
function jump(action){
  tab(false);
  if(action?.id&&attempt(action.id))return details(attempt(action.id));
  if(Object.hasOwn(groups,action?.open))document.getElementById(action.open)?.scrollIntoView();
}
hub.today.onAction(jump);
hub.on("app.open",jump);
hub.on("app.visibility",show=>{if(show)render();else clearTimeout(timer)});
window.addEventListener("focus",render);
try{
  hub.data.watch("",changes=>{
    for(const {key,value,deleted} of changes){
      if(deleted) records.delete(key); else records.set(key,value);
      if(key.startsWith("checkins/"))undo.delete(key.split("/")[1]);
    }
    render();
  });
  for(const key of await hub.data.keys(""))records.set(key,hub.data.peek(key));
  hub.onSuspend?.(()=>busy ? null : {history});
  render();
}catch(e){error(e)}
