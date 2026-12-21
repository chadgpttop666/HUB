export const types = { continuous:"Непрерывное испытание", daily:"Ежедневное действие", sum:"Накопление", limit:"Дневной лимит" };
export const states = { active:"Активно", pending:"Подвести итог", passed:"Пройдено", failed:"Не пройдено", stopped:"Прекращено" };
const dayMs = 86400000;
const dates = new Map();
export function day(time, zone) {
  if (!dates.has(zone)) dates.set(zone,new Intl.DateTimeFormat("sv-SE",{timeZone:zone,year:"numeric",month:"2-digit",day:"2-digit"}));
  return dates.get(zone).format(time);
}
export function start(template, now=Date.now()) {
  const {duration} = template;
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const end = new Date(now);
  if (duration.kind==="hours") end.setTime(now+duration.count*3600000);
  else {
    if (duration.kind==="until") end.setTime(new Date(duration.date+"T00:00:00").getTime());
    end.setDate(end.getDate()+(duration.kind==="until"?1:duration.count));
    end.setHours(0,0,0,0);
  }
  if (!(end>now)) throw Error("Выберите новую дату окончания в шаблоне");
  return {id:crypto.randomUUID(), challengeId:template.id, snapshot:structuredClone(template), startedAt:now,
    endsAt:+end, timeZone, status:"active", updatedAt:now, schemaVersion:1};
}
export function range(a,now=Date.now()) {
  return [day(a.startedAt,a.timeZone),day(Math.min(now,a.endsAt-1,a.finishedAt??Infinity),a.timeZone)];
}
export function summarize(a,events,now=Date.now()) {
  const {trackingType:type,target,unit} = a.snapshot;
  const [first,last] = range(a,now);
  const count = 1+Math.round((Date.parse(day(a.endsAt-1,a.timeZone))-Date.parse(first))/dayMs);
  const log = events.filter(e=>e.attemptId===a.id && e.date>=first && e.date<=last);
  const success = e => e.status!=="miss" && (!target || (type==="limit"?e.value<=target:e.value>=target));
  const bad = type!=="sum" && log.some(e=>!success(e));
  let total=count, value=log.filter(success).length, suffix="дн.";
  const continuous=type==="continuous", sum=type==="sum";
  if (continuous) {
    total=a.endsAt-a.startedAt;
    value=Math.max(0,Math.min(a.finishedAt??now,a.endsAt)-a.startedAt);
  } else if (sum) {
    total=target;
    value=log.reduce((n,e)=>n+Math.round(e.value*1e6),0)/1e6;
    suffix=unit;
  }
  const reached=value>=total;
  const percent=Math.max(0,Math.min(100,Math.floor(value*100/total)));
  const remaining=Math.ceil((a.endsAt-now)/60000);
  const left=remaining<60?remaining+" мин.":remaining<1440?Math.ceil(remaining/60)+" ч.":Math.ceil(remaining/1440)+" дн.";
  const label=continuous?"Время · "+percent+"%"+(bad?" · нарушение":""):value.toLocaleString("ru-RU",{maximumFractionDigits:6})+" из "+total+" "+suffix;
  const status=a.finishedAt ? a.status
    :now>=a.endsAt?"pending":"active";
  return {percent,label,log,status,bad,reached,success,left,canPass:continuous?now>=a.endsAt&&!bad:reached};
}
