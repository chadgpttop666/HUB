import { parseDocument, isMap, isScalar } from "yaml";

export const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export const reserved = ["hub_id","created","modified","hub_dates"];
const aliases={created:["created_at","createdAt","date_created"],modified:["modified_at","updatedAt","date_modified"]};

export function historic(value){
  if (typeof value !== "string") return null;
  const d=value.slice(0,10);
  if (!/^\d{4}-\d\d-\d\d$/.test(d)||!Number.isFinite(Date.parse(d))||new Date(d).toISOString().slice(0,10)!==d) return null;
  if(value===d)return d;
  if(!/^[Tt ]\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/i.test(value.slice(10)))return null;
  return Number.isFinite(Date.parse(value))?Date.parse(value):null;
}
export function iso(value){
  if(Number.isFinite(value)&&Math.abs(value)<=8640000000000000)return new Date(value).toISOString();
  return historic(value)!=null?value:null;
}
export function time(value){
  return Number.isFinite(value)?value:Date.parse(iso(value)||"");
}
export function origin(note,key){
  const value=key==="created"?note.createdAt:note.updatedAt;
  return iso(value)==null?"unknown":note.dateSources?.[key]||"confirmed";
}
export function parseProperties(yaml){
  if(yaml.length>1024*1024)throw Error("Блок свойств слишком большой");
  const doc=parseDocument(yaml||"{}",{schema:"core",strict:true,uniqueKeys:true,stringKeys:true,logLevel:"silent"});
  if(doc.errors.length||doc.warnings.length||!isMap(doc.contents))throw Error("Проверьте YAML. "+(doc.errors[0]?.message||"Ожидается список свойств без специальных тегов."));
  doc.toJS({maxAliasCount:50});
  doc.contents.flow=false;
  return doc;
}
export function split(body){
  if(!body.startsWith("---\n"))return {yaml:"",text:body};
  let pos=4;
  while(pos<body.length){
    const end=body.indexOf("\n",pos),line=body.slice(pos,end<0?undefined:end).trimEnd();
    if(line==="---"||line==="...")return {yaml:body.slice(4,pos),text:end<0?"":body.slice(end+1)};
    if(end<0||end>1024*1024)break;
    pos=end+1;
  }
  return {yaml:"",text:body,invalid:true};
}
export function join(yaml,text){return yaml.trim()?"---\n"+yaml.trimEnd()+"\n---\n"+text:text}
function preserve(doc,key){
  let name="original_"+key;
  while(doc.has(name))name+="_";
  doc.set(name,doc.get(key,true));
  doc.delete(key);
  return name;
}
export function fromMarkdown(body,fs={}){
  const block=split(body), warnings=[];
  let doc;
  try {if(block.invalid)throw Error(); doc=parseProperties(block.yaml)}
  catch {
    warnings.push("Некорректный YAML оставлен в тексте без изменений");
    doc=parseProperties("");
  }
  const id=doc.get("hub_id");
  const valid=typeof id==="string"&&uuid.test(id);
  const flags=doc.get("hub_dates",true);
  const dates={};
  const consumed=reserved.some(k=>doc.has(k));
  for(const key of ["created","modified"]){
    let value=null;
    for(const k of [key,...aliases[key]]){
      if(doc.has(k)&&doc.get(k)==null&&k===key)break;
      value=historic(doc.get(k));
      if(value!=null)break;
    }
    const explicitNull=doc.has(key)&&doc.get(key)==null;
    let source=valid&&isMap(flags)?flags.get(key):null;
    if(!["approximate","review"].includes(source))source="confirmed";
    if(value==null&&!explicitNull&&Number.isFinite(fs[key])){value=fs[key];source="approximate"}
    dates[key]={value,source:value==null?"unknown":source};
    if(doc.has(key)&&!explicitNull&&historic(doc.get(key))==null)
      warnings.push(key+" сохранено как "+preserve(doc,key));
    doc.delete(key);
  }
  if(doc.has("hub_id")&&!valid)warnings.push("hub_id сохранено как "+preserve(doc,"hub_id"));
  if(doc.has("hub_dates")&&(!valid||!isMap(flags)||flags.items.some(p=>!["created","modified"].includes(p.key.value)||!["confirmed","unknown","approximate","review"].includes(p.value?.value))))
    warnings.push("hub_dates сохранено как "+preserve(doc,"hub_dates"));
  doc.delete("hub_id");doc.delete("hub_dates");
  return {id:valid?id:null,body:consumed?join(doc.contents.items.length?doc.toString({lineWidth:0}):"",block.text):body,
    createdAt:dates.created.value,updatedAt:dates.modified.value,dateSources:{created:dates.created.source,modified:dates.modified.source},warnings};
}
export function toMarkdown(note,body=note.body,warnings=[]){
  let {yaml,text,invalid}=split(body),doc;
  try{if(invalid)throw Error();doc=parseProperties(yaml)}
  catch{doc=parseProperties("");text=body;warnings.push("Исходный YAML сохранён в тексте")}
  for(const key of reserved)if(doc.has(key)) warnings.push(key+" сохранено как "+preserve(doc,key));
  doc.set("hub_id",note.id);
  doc.set("created",iso(note.createdAt));
  doc.set("modified",iso(note.updatedAt));
  doc.set("hub_dates",doc.createNode({created:origin(note,"created"),modified:origin(note,"modified")}));
  return join(doc.toString({lineWidth:0}),text);
}
export function edited(previous,draft,now=Date.now()){
  if(!previous)return {...draft,createdAt:draft.createdAt??now,updatedAt:draft.updatedAt??draft.createdAt??now};
  if(previous.body===draft.body)return {...draft,revisedAt:now,updatedAt:previous.updatedAt??null};
  return {...draft,updatedAt:now,dateSources:{...draft.dateSources,modified:"confirmed"}};
}
export function propertyTypes(body){
  try{
    return Object.fromEntries(parseProperties(split(body).yaml).contents.items.map(({key,value})=>[key.value,
      isMap(value)?"object":!isScalar(value)?"list":historic(value.value)!=null?(value.value.length===10?"date":"datetime"):typeof value.value]));
  }catch{return {}}
}
export async function hash(content){
  const bytes=typeof content==="string"?new TextEncoder().encode(content):content;
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),n=>n.toString(16).padStart(2,"0")).join("");
}
