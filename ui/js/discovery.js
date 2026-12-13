// In-memory projection. No index, search text or result titles in localStorage.
import {core} from "./core.js";
export const labels={books:"Книги",knowledge:"База знаний",repetition:"Повторение",calendar:"Календарь",chronos:"Хронос","nine-lists":"9 списков",statistics:"Статистика",day:"Мой день"};
labels.inbox="Записи · Корзина";
const actions={books:"book",knowledge:"note",repetition:"record",calendar:"event",chronos:"record","nine-lists":"record",statistics:"dashboard"};
const norm=s=>String(s).toLowerCase().replace(/ё/g,"е");
const asText=v=>typeof v==="string"?v:"";
export const ref=(ns,id)=>ns+"/"+id;
const visible=v=>v && !v.hidden && !v.private && !v.deleted && !v.deletedAt && !v.trashedAt && !v.purging && !v.purged && !v.archived && !v.conflict;
function dateOf(d){
  if(typeof d==="string" && /^\d{4}-\d\d-\d\d$/.test(d))return d;
  if(!d)return "";
  const t=new Date(d);
  return Number.isFinite(+t)?new Date(+t-t.getTimezoneOffset()*60000).toISOString().slice(0,10):"";
}
export async function collect(enabled,active,items=[]){
  const all=new Map();
  const sources=[["knowledge","notes"],["knowledge","folders"],["knowledge","trash"],["knowledge","vaults"],["books","books"],["books","reviews"],["calendar","events"],["chronos","records"],["nine-lists","records"],["statistics","dashboards"],["statistics","dashboard-cards"],["hub","day/review"],["hub","day/goal"],["hub","connections"],["hub","conflicts"]];
  const data={};
  await Promise.all(sources.map(async ([ns,p])=>{
    if(ns!=="hub"&&!enabled(ns))return;
    const {json}=await core.dump(ns,p);
    Object.assign(data[ns]??={},json);
  }));
  if(!active())return all;
  const conflicts=new Set(Object.entries(data.hub||{}).filter(([k])=>k.startsWith("conflicts/")).map(([,v])=>ref(v?.ns,v?.key)));
  function add(ns,id,v,title,text,origin,ex={}){
    if(!id||!visible(v)||!asText(title).trim()||conflicts.has(ref(ns==="day"?"hub":ns,origin)))return;
    const key=ref(ns,id), props=data.hub?.["connections/"+key];
    const tags=[...(Array.isArray(v.tags)?v.tags:[]),...(Array.isArray(v.topics)?v.topics:[]),...(Array.isArray(props?.tags)?props.tags:[])].filter(x=>typeof x==="string");
    const links=new Set(Array.isArray(props?.links)?props.links:[]);
    if(v.sourceBookId||v.bookId)links.add(ref("books",v.sourceBookId||v.bookId));
    if(v.knowledgeNoteId)links.add(ref("knowledge",v.knowledgeNoteId));
    const date=dateOf(v.date||v.finished||v.startedAt||v.updatedAt||v.updated||v.created||v.createdAt||v.started);
    all.set(key,{ns,id,key,title:title.trim().slice(0,180),date,tags,links,props,
      text:norm([title,asText(text),asText(v.author),...tags].join(" ")),action:{open:actions[ns],id:ns==="chronos"&&"r-"+v.id===id?v.id:id,...ex}});
  }
  for(const item of items)add("inbox",item.id,item,item.text,"","items/"+item.id);
  for(const [ns,json] of Object.entries(data))for(const [path,v] of Object.entries(json)){
    if(!visible(v))continue;
    const [prefix,id,tail,sub]=path.split("/");
    if(ns==="knowledge"){
      if(prefix!=="notes"||!id||json["trash/"+id]||json["trash/"+v.vaultId])continue;
      if(v.vaultId && v.vaultId!=="default" && !visible(json["vaults/"+v.vaultId]))continue;
      let folder=v.folderId;
      const seen=new Set();
      while(folder&&!seen.has(folder)&&visible(json["folders/"+folder])&&!json["trash/"+folder]){
        seen.add(folder);folder=json["folders/"+folder].parent;
      }
      if(!folder)add(ns,id,v,v.title||"Без названия",v.body,path);
    }else if(ns==="hub"){
      if(prefix==="day"&&id==="goal"&&sub&&v.title)add("day",tail+"/"+sub,{...v,date:tail},v.title,"",path,{mode:"goals"});
      if(path==="day/review/"+tail+"/reflection" && asText(v.text))add("day",tail,{...v,date:tail},v.text,"",path);
    }else if(ns==="books"){
      if(prefix!=="books"||tail)continue;
      const review=json["reviews/"+id];
      const body=visible(review)&&!conflicts.has("books/reviews/"+id)?[review.intro,review.body].join(" "):"";
      add(ns,id,v,v.title,[v.note,v.description,body].join(" "),path);
    }else if(ns==="statistics"&&tail)add(ns,id+"/"+tail,v,v.title,"",path,{panel:id,card:tail});
    else if(!tail)add(ns,id,v,v.title||v.text||v.name,v.note||v.description||v.review,path);
  }
  if(enabled("repetition")&&active()){
    const {json}=await core.dump("repetition","localstorage");
    function unpack(value){
      if(typeof value!=="string")return value;
      try{return JSON.parse(value);}catch{return null;}
    }
    const legacy=unpack(json["localstorage/tb-records"]);
    const byId=new Map();
    if(Array.isArray(legacy))legacy.forEach((v,i)=>{
      const id=String(v?.id||("legacy-"+i));
      byId.set("localstorage/tb-record%2Fr-"+encodeURIComponent(encodeURIComponent(id)),{v,id,path:"localstorage/tb-records"});
    });
    for(const [path,value] of Object.entries(json)){
      if(!path.startsWith("localstorage/tb-record%2Fr-"))continue;
      const item=unpack(value);
      byId.delete(path);
      if(!item?.deleted&&item?.record?.id)byId.set(path,{v:item.record,id:item.record.id,path});
    }
    for(const {v,id,path} of byId.values())if(v)add("repetition",id,v,v.title,[v.body,v.text,v.description,...(Array.isArray(v.questions)?v.questions.flatMap(q=>[q?.q,q?.a]):[])].filter(Boolean).join(" "),path);
  }
  if(!active())return new Map();
  for(const r of all.values())for(const k of r.links)all.get(k)?.links.add(r.key);
  return all;
}
export function find(all,q){
  const terms=norm(q).trim().split(/\s+/);
  return [...all.values()].filter(r=>terms.every(t=>t.startsWith("#")?r.tags.some(x=>norm(x).replace(/^#/,"")===t.slice(1)):t.startsWith("@")?r.date.startsWith(t.slice(1)):r.text.includes(t)));
}
export function visit(r,ctx){
  if(!ctx.active())return;
  if(r.ns==="inbox")ctx.openItem(r.id);else if(r.ns==="day")ctx.day(r.id,r.action.mode||"review");else ctx.openApp(r.ns,r.action,"app.open");
}
export function connections(row,all,ctx){
  if(!ctx.active())return;
  const dlg=document.createElement("dialog");
  dlg.className="hub-dialog";
  dlg.innerHTML='<form class="discovery-form"><h2 class="hub-dialog__title"></h2><label>Общие метки через запятую<input class="hub-input" maxlength="300" name="tags"></label><label>Связать с записью<input class="hub-input" name="lookup" autocomplete="off" placeholder="Поиск по названию"></label><div data-match></div><div data-linked></div><p role="status"></p><div class="hub-dialog__actions"><button type="button" class="hub-btn" data-cancel>Закрыть</button><button type="submit" class="hub-btn hub-btn--primary">Сохранить</button></div></form>';
  const form=dlg.querySelector("form"), {tags,lookup}=form.elements;
  const links=new Set(row.props?.links||[]);
  dlg.querySelector("h2").textContent=row.title;
  tags.value=(row.props?.tags||[]).join(", ");
  function draw(){
    const area=dlg.querySelector("[data-linked]"),matches=dlg.querySelector("[data-match]");
    area.replaceChildren();matches.replaceChildren();
    function button(container,text,fn){
      const b=document.createElement("button");b.type="button";b.className="hub-btn hub-btn--quiet";b.textContent=text;b.onclick=fn;container.append(b);
    }
    const shown=new Set([...links,...[...all.values()].filter(x=>x.props?.links?.includes(row.key)||x.links.has(row.key)&&!row.props?.links?.includes(x.key)).map(x=>x.key)]);
    for(const k of shown){
      const x=all.get(k), line=document.createElement("div");
      area.append(line);
      if(x)button(line,labels[x.ns]+" · "+x.title,()=>{dlg.close();visit(x,ctx);});
      else line.textContent="Запись недоступна";
      if(links.has(k))button(line,"Убрать",()=>{links.delete(k);draw();});
    }
    if(lookup.value.trim())for(const x of find(all,lookup.value).filter(x=>x.key!==row.key&&!shown.has(x.key)).slice(0,8))
      button(matches,"+ "+labels[x.ns]+" · "+x.title,()=>{links.add(x.key);lookup.value="";draw();});
  }
  lookup.oninput=draw;draw();
  form.onsubmit=async e=>{
    e.preventDefault();
    try{
      const k="connections/"+row.key;
      const current=await core.get("hub",k);
      if(!ctx.active())return;
      if(JSON.stringify(current??null)!==JSON.stringify(row.props??null))throw Error("Связи изменились. Откройте запись заново.");
      await core.set("hub",k,{links:[...links],tags:[...new Set(tags.value.split(",").map(s=>s.trim().replace(/^#/,"")).filter(Boolean))]});
      dlg.close();
    }catch(error){dlg.querySelector("[role=status]").textContent=String(error);}
  };
  dlg.querySelector("[data-cancel]").onclick=()=>dlg.close();
  dlg.onclose=()=>dlg.remove();document.body.append(dlg);dlg.showModal();
}
