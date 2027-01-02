export const types = { continuous:"Непрерывное испытание", daily:"Ежедневное действие", sum:"Накопление", limit:"Дневной лимит" };
export const states = { active:"Активно", pending:"Подвести итог", passed:"Пройдено", failed:"Не пройдено", stopped:"Прекращено" };
const dayMs = 86400000;
const dates = new Map();
export function day(time, zone) {
  if (!dates.has(zone)) dates.set(zone,new Intl.DateTimeFormat("sv-SE",{timeZone:zone,year:"numeric",month:"2-digit",day:"2-digit"}));
  return dates.get(zone).format(time);
}
export function deadline(duration, now=Date.now()) {
  const end = new Date(now);
  if (duration.kind==="hours") end.setTime(now+duration.count*3600000);
  else {
    if (duration.kind==="until") end.setTime(new Date(duration.date+"T00:00:00").getTime());
    end.setDate(end.getDate()+(duration.kind==="until"?1:duration.count));
    end.setHours(0,0,0,0);
  }
  if (!(end>now)) throw Error("Выберите новую дату окончания в шаблоне");
  return +end;
}
export function start(template, now=Date.now()) {
  const end=deadline(template.duration,now);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return {id:crypto.randomUUID(), challengeId:template.id, snapshot:structuredClone(template), startedAt:now,
    endsAt:+end, timeZone, status:"active", updatedAt:now, schemaVersion:1};
}
export function range(a,now=Date.now()) {
  return [day(a.startedAt,a.timeZone),day(Math.min(now,a.endsAt-1,a.finishedAt??Infinity),a.timeZone)];
}
export function summarize(a,events,now=Date.now()) {
  const {trackingType:type,target} = a.snapshot;
  const [first,last] = range(a,now);
  const count = 1+Math.round((Date.parse(day(a.endsAt-1,a.timeZone))-Date.parse(first))/dayMs);
  const log = events.filter(e=>e.attemptId===a.id && e.date>=first && e.date<=last);
  const success = e => e.status!=="miss" && (!target || (Number.isFinite(e.value) && (type==="limit"?e.value<=target:e.value>=target)));
  const bad = type!=="sum" && log.some(e=>!success(e));
  let total=count, value=log.filter(success).length;
  const continuous=type==="continuous", sum=type==="sum";
  if (continuous) {
    total=a.endsAt-a.startedAt;
    value=Math.max(0,Math.min(a.finishedAt??now,a.endsAt)-a.startedAt);
  } else if (sum) {
    total=target;
    value=log.reduce((n,e)=>n+Math.round(e.value*1e6),0)/1e6;
  }
  const reached=value>=total;
  const percent=Math.max(0,Math.min(100,Math.floor(value*100/total)));
  const remaining=Math.ceil((a.endsAt-now)/60000);
  const left=remaining<60?remaining+" мин.":remaining<1440||a.snapshot.duration?.kind==="hours"?Math.ceil(remaining/60)+" ч.":Math.ceil(remaining/1440)+" дн.";
  const status=a.finishedAt ? a.status : now>=a.endsAt?"pending":"active";
  const canPass=continuous?now>=a.endsAt&&!bad:reached&&!bad;
  const daily=!sum&&!continuous;
  const today=daily&&log.find(e=>e.date===last);
  const group=a.finishedAt?"history":status==="pending"||canPass?"finish":daily&&!today?"today":"running";
  const {label,info,action}=presentation(a,{total,value,group,status,canPass,today,bad});
  return {percent,label,log,status,bad,reached,success,left,canPass,group,info,action,daily,first,last,value};
}
export function presentation(a,{total,value,group,status,canPass,today,bad}){
  const {trackingType:type,target,unit}=a.snapshot;
  const continuous=type==="continuous",sum=type==="sum",daily=!sum&&!continuous;
  const suffix=sum?unit:"дн.";
  const label=continuous?"Прошло "+format(Math.floor(value/3600000))+" из "+format(Math.ceil(total/3600000))+" ч":
    (sum?"Набрано ":"Выполнено ")+format(value)+" из "+format(total)+" "+suffix;
  const remainingValue=sum?total-value:target-today?.value;
  let info=continuous?"Ежедневные отметки не нужны":sum?"":!today?"Сегодня без отметки":
    today.status==="miss"?"Сегодня пропуск":target?"Сегодня "+format(today.value)+" из "+format(target)+" "+unit:"Сегодня выполнено";
  if(sum||daily&&target&&today?.status==="done"){
    const message=remainingValue>0?"Осталось "+format(remainingValue)+" "+unit:
      type==="limit"&&remainingValue<0?"Лимит превышен на "+format(-remainingValue)+" "+unit:
      type==="limit"?"Лимит исчерпан":"Цель достигнута";
    info=[info,message].filter(Boolean).join(" · ");
  }
  if(status!=="active"&&!sum) info=bad?"Условие нарушено":continuous&&!a.finishedAt?"Нужно подтвердить итог":"";
  const action=group==="history"?null:group==="finish"?["view",canPass&&sum?"Завершить":"Подвести итог"]:
    continuous?["mark","Было нарушение"]:sum?["mark",/^(ч|час|мин)/i.test(unit)?"Добавить время":"Добавить результат"]:
    today?["mark","Изменить за сегодня"]:target?["mark","Отметить"]:["done","Сделано"];
  return {label,info,action};
}
export const format=n=>Number(n).toLocaleString("ru-RU",{maximumFractionDigits:6});
export const groups={finish:"Подвести итог",today:"На сегодня",running:"В процессе"};
export function feed(attempts,events,now=Date.now()){
  const byId=new Map();
  for(const e of events){
    if(!byId.has(e.attemptId))byId.set(e.attemptId,[]);
    byId.get(e.attemptId).push(e);
  }
  const sections={finish:[],today:[],running:[]};
  for(const a of attempts.filter(a=>!a.finishedAt).sort((a,b)=>a.endsAt-b.endsAt||a.startedAt-b.startedAt)){
    const summary=summarize(a,byId.get(a.id)||[],now);
    sections[summary.group].push({a,summary});
  }
  return sections;
}
export function todayCard({finish,today,running},plans,counts={finish:finish.length,today:today.length}){
  const first=running[0];
  return {main:"Отметить сегодня — "+counts.today+" · Подвести итог — "+counts.finish,
    note:first?first.a.snapshot.title+" · "+first.summary.label:"В планах · "+plans,
    action:{label:finish.length?"Подвести итог":today.length?"На сегодня":"К ленте",open:finish.length?"finish":today.length?"today":"feed"}};
}
export function dateAt(first,offset){
  return new Date(Date.parse(first)+offset*dayMs).toISOString().slice(0,10);
}
