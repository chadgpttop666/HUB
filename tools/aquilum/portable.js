import {remap} from "./visual-model.js";
import {zipSync,unzipSync,strToU8,strFromU8} from "fflate";
import {iso,hash,toMarkdown,fromMarkdown,propertyTypes,split,join,parseProperties} from "./metadata.js";
import {listAttachments,readAttachment,attachmentTarget} from "./attachments.js";
import {readNotes} from "./note-import.js";

const max=128*1024*1024;
const fold=s=>s.normalize().toLowerCase();
export function safeName(s){
  const value=Array.from(s.normalize().replace(/[\\/:*?"<>|\x00-\x1f#\[\]^%]/g,"_").trim().replace(/^\.+/,"_")).slice(0,160).join("").replace(/[ .]+$/,"");
  return (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(value)?"_":"")+(value||"Без названия");
}
function paths(){
  const taken=new Set(["attachments",".hub"]);
  return (dir,name,ext="")=>{
    const prefix=dir?dir+"/":"";
    let p=prefix+safeName(name)+ext,n=1;
    while(taken.has(fold(p)))p=prefix+safeName(name)+" ("+(++n)+")"+ext;
    taken.add(fold(p));
    return p;
  };
}
function relative(from,to){
  const a=from.split("/").slice(0,-1),b=to.split("/");
  while(a.length&&a[0]===b[0]){a.shift();b.shift()}
  return "../".repeat(a.length)+b.join("/");
}
function resolve(path,target){
  const parts=path.split("/").slice(0,-1);
  for(const s of target.split("/")){
    if(s===".."){if(!parts.length)return "";parts.pop()}
    else if(s&&s!==".")parts.push(s);
  }
  return parts.join("/");
}
const safeDecode=value=>{try{return decodeURIComponent(value)}catch{return value}};
function rewrite(body,link){
  // Keep fenced examples and inline code literal. Wiki paths are vault-rooted,
  // Markdown destinations are relative to the document.
  return body.replace(/\x60{3}[\s\S]*?\x60{3}|~~~[\s\S]*?~~~|\x60[^\n\x60]*\x60|\[\[([^\]\n|#]+)([^\]\n]*)\]\]|(!?\[[^\]\n]*\]\()(<[^>\n]+>|[^\s)]+)(\))/g,
    (raw,wiki,suffix,left,dest)=>{
      if(wiki)return link(wiki.trim(),true,suffix,raw)||raw;
      if(!left)return raw;
      const decoded=dest.replace(/^<|>$/g,""),[path,...frag]=decoded.split("#");
      if(/^(?:[a-z]+:|\/\/|#)/i.test(path))return raw;
      const replacement=link(safeDecode(path),false,frag.length?"#"+frag.join("#"):"",raw,left);
      return replacement||raw;
    });
}
function md(left,path,suffix=""){
  return left+"<"+path+suffix+">)";
}
export async function archive(all,folders,find,warnings){
  const files=Object.create(null),unique=paths(),dirs=new Map(),notes=new Map(),assets=new Map();
  const manifest={format:1,folders:[],notes:[],attachments:[]};
  const types={hub_id:"string",created:"datetime",modified:"datetime"};
  let size=0;
  function put(path,data){
    size+=data.length;
    if(size>max||Object.keys(files).length>=4000)throw Error("Архив превышает 128 МБ или 4000 файлов");
    files[path]=data;
  }
  for(const [id,path] of folders.sort((a,b)=>a[1].split("/").length-b[1].split("/").length)){
    const parts=path.split("/"),name=parts.pop();
    const out=unique(dirs.get(parts.join("/")),name);
    dirs.set(path,out);
    manifest.folders.push({id,path:out,original:path});
    put(out+"/",new Uint8Array());
  }
  for(const n of all){
    const folder=folders.find(([id])=>id===n.folderId)?.[1];
    notes.set(n.id,unique(dirs.get(folder),n.title,".md"));
  }
  for(const f of await listAttachments()){
    if(!notes.has(f.noteId))continue;
    const dot=f.name.lastIndexOf("."),path=unique("attachments",dot>0?f.name.slice(0,dot):f.name,dot>0?safeName("x"+f.name.slice(dot)).slice(1):"");
    const bytes=new Uint8Array(await (await readAttachment(f)).arrayBuffer());
    put(path,bytes);
    assets.set(attachmentTarget(f),path);
    manifest.attachments.push({noteId:f.noteId,name:f.name,path,type:f.type,sha256:await hash(bytes)});
  }
  for(const n of all){
    const path=notes.get(n.id), links=[];
    const content=rewrite(n.body,(target,wiki,suffix,raw,left)=>{
      let result;
      if(assets.has(target)){
        const asset=assets.get(target);
        result=wiki?"[["+asset+suffix+"]]":md(left,relative(path,asset),suffix);
      }else{
        const other=find(wiki?target:resolve(path,target))||find(target);
        const dst=notes.get(other?.id);
        if(!dst)return;
        result=wiki?"[["+dst.slice(0,-3)+suffix+"]]":md(left,relative(path,dst),suffix);
        if(result!==raw)links.push([result,raw]);
      }
      return result;
    });
    let text=content;
    for(const [target,asset] of assets)if(text.includes(target))text=text.replaceAll(target,()=>asset);
    const data=toMarkdown(n,text,warnings);
    put(path,strToU8(data));
    manifest.notes.push({id:n.id,path,title:n.title,links,sourceHash:await hash(n.body),dateHash:await hash(String(iso(n.updatedAt))),sha256:await hash(fromMarkdown(data).body)});
    for(const [name,type] of Object.entries(propertyTypes(n.body)))if(!Object.hasOwn(types,name))Object.defineProperty(types,name,{value:type,enumerable:true});
  }
  put(".hub/manifest.json",strToU8(JSON.stringify(manifest,null,2)));
  put(".hub/property-types.json",strToU8(JSON.stringify(types,null,2)));
  return new Blob([zipSync(files,{level:1})],{type:"application/zip"});
}
export async function unpack(file){
  if(file.size>max)throw Error("ZIP больше 128 МБ");
  const entries=[];
  let size=0,count=0;
  const seen=new Set();
  const data=unzipSync(new Uint8Array(await file.arrayBuffer()),{filter:f=>{
    if((size+=f.originalSize)>max||++count>4000)throw Error("Распакованный архив превышает 128 МБ или 4000 файлов");
    if(f.name.endsWith("/"))return false;
    if(seen.has(f.name)||f.name.split("/").some(s=>!s||s==="."||s===".."||/[\\\0]/.test(s)))throw Error("Некорректный путь в ZIP");
    seen.add(f.name);
    return true;
  }});
  let manifest;
  if(data[".hub/manifest.json"]){
    manifest=JSON.parse(strFromU8(data[".hub/manifest.json"]));
    if(manifest.format!==1||!Array.isArray(manifest.notes)||!Array.isArray(manifest.attachments))throw Error("Неизвестный формат архива HUB");
  }
  for(const [path,bytes] of Object.entries(data)){
    if(path.startsWith("."))continue;
    const parts=path.split("/");
    entries.push({parts,file:new File([bytes],parts.at(-1),{lastModified:0})});
  }
  return {entries,manifest};
}
function linkedFiles(raw,entries,manifest,noteId){
  const links=new Map(),available=new Map(),extra=new Map();
  for(const a of manifest?.attachments||[])if(a.noteId===noteId)extra.set(a.path,a);
  for(const e of entries){
    const path=e.parts.join("/");
    if(!e.parts.some(s=>s.startsWith("."))&&(!/\.(md|markdown|txt)$/i.test(path)||extra.has(path)))available.set(path,e);
  }
  const lookup=target=>{
    for(const p of [target,resolve(raw.path,target),raw.parts[0]+"/"+target]){
      if(available.has(p)){links.set(p,available.get(p));return p}
    }
  };
  rewrite(raw.body,target=>{lookup(target)});
  for(const path of extra.keys()){
    if(!lookup(path))throw Error("В архиве отсутствует вложение "+path);
  }
  return {links,lookup,extra};
}
function mergeBodies(a,b){
  const first=split(a),second=split(b),doc=parseProperties(first.yaml),other=parseProperties(second.yaml);
  for(const pair of other.contents.items){
    let name=pair.key.value;
    while(doc.has(name))name="imported_"+name;
    doc.set(name,pair.value);
  }
  return join(doc.contents.items.length?doc.toString({lineWidth:0}):"",first.text+"\n\n---\n\n"+second.text);
}
export async function prepare(entries,manifest,context){
  const {vaultId,folders,existing,visible,decide,warnings}=context;
  const incoming=await readNotes(entries.filter(e=>!manifest?.attachments.some(a=>a.path===e.parts.join("/"))));
  const redirects=new Map(),assets=new Map(),copies=new Set();
  const pending=[],batch=[],checks=[],used=new Set(),ids=new Set(),names=new Map();
  const key=(dir,title)=>JSON.stringify([dir||null,fold(title)]);
  for(const n of visible){used.add(key(n.folderId,n.title));names.set(n.id,n)}
  const folderPaths=new Map();
  for(const f of manifest?.folders||[]){
    const parts=f.original.split("/");
    if(parts.length>64||parts.some(s=>!s||s===".."||s==="."||/[\\\0]/.test(s)))throw Error("Недопустимый путь папки");
    folderPaths.set(f.path,parts);
    folders.resolve(parts);
  }
  for(const raw of incoming){
    const fields=fromMarkdown(raw.body,{created:raw.created,modified:raw.modified||undefined});
    warnings.push(...fields.warnings.map(w=>raw.title+" · "+w));
    const meta=manifest?.notes.find(n=>n.id===fields.id&&n.path===raw.path);
    const {links,lookup,extra}=linkedFiles(raw,entries,manifest,fields.id);
    const fingerprints=[],sources=[];
    for(const [path,e] of links){
      const def=extra.get(path);
      const file=e.file??new Blob([Uint8Array.from(atob(e.binary),s=>s.charCodeAt(0))]);
      const digest=await hash(await file.arrayBuffer());
      const name=def?.name||e.parts.at(-1);
      fingerprints.push([path,digest]);
      sources.push({path,file,name,type:def?.type||file.type});
    }
    const digest=await hash(JSON.stringify([fields.body,fingerprints]));
    const prior=fields.id?existing(fields.id):[...names.values()].find(n=>n.importPath===raw.path&&n.importHash===digest);
    let sameArchive=false;
    if(prior&&meta&&meta.sourceHash===await hash(prior.body)&&meta.sha256===await hash(fields.body)){
      const local=await listAttachments(prior.id);
      if(local.length===fingerprints.length){
        const localHashes=[];
        for(const file of local)localHashes.push(await hash(await (await readAttachment(file)).arrayBuffer()));
        sameArchive=JSON.stringify(localHashes.sort())===JSON.stringify(fingerprints.map(f=>f[1]).sort());
      }
    }
    const unchanged=prior&&(sameArchive||
      (!links.size&&(prior.body===fields.body||fromMarkdown(toMarkdown(prior)).body===fields.body))||
      prior.importHash===digest&&prior.importBody===await hash(prior.body)||
      (meta&&meta.sha256===await hash(fields.body)&&!links.size&&
        (meta.links||[]).reduce((s,[to,from])=>s.replace(to,()=>from),fields.body)===prior.body)
    );
    if(fields.id&&unchanged)continue;
    let mode="new";
    if(prior){
      mode=await decide(prior,raw,!!fields.id,names.has(prior.id)&&!ids.has(prior.id));
      if(mode==="skip")continue;
    }
    const replace=mode==="replace"||mode==="merge";
    const id=replace?prior.id:mode==="copy"||!fields.id?crypto.randomUUID():fields.id;
    if(ids.has(id))throw Error("В выбранных файлах повторяется UUID. Импортируйте их по отдельности.");
    ids.add(id);
    if(fields.id)redirects.set(fields.id,id);
    if(mode==="copy")copies.add(id);
    const folderId=replace?prior.folderId:folders.resolve(folderPaths.get(raw.parts.join("/"))||raw.parts);
    const base=String(meta?.title??raw.title).trim().slice(0,160)||"Без названия";
    let name=replace?prior.title:base,n=1;
    while(!replace&&used.has(key(folderId,name))){
      const suffix=" ("+(++n)+")";
      name=base.slice(0,160-suffix.length)+suffix;
    }
    used.add(key(folderId,name));
    const targets=new Map();
    for(const {path,file,name,type} of sources){
      const base="attachments/"+id+"/"+crypto.randomUUID(),size=file.size,chunk=4*1024*1024;
      const record={name:String(name).replace(/[\\/\0]/g,"_"),type:String(type||"application/octet-stream"),base,noteId:id,size,count:Math.ceil(size/chunk)};
      for(let i=0;i<record.count;i++)pending.push({key:base+"/chunks/"+i,value:file.slice(i*chunk,(i+1)*chunk)});
      pending.push({key:base+"/meta",value:record});
      targets.set(path,attachmentTarget(record));
      assets.set(path,attachmentTarget(record));
    }
    let body=rewrite(fields.body,(target,wiki,suffix,raw,left)=>{
      const dest=targets.get(lookup(target));
      if(dest)return (wiki?"":left.startsWith("!")?"!":"")+"[["+dest+suffix+"]]";
    });
    if(meta){
      for(const [path,target] of targets)body=body.replaceAll(JSON.stringify(path),()=>JSON.stringify(target));
      for(const [out,original] of meta.links||[])if(typeof out==="string"&&out&&typeof original==="string"&&out.length<2048&&original.length<2048)
        body=body.replace(out,()=>original);
    }
    const now=Date.now();
    const note={...(replace?{...prior,revisedAt:now}:{}),id,vaultId,folderId,title:name,body,createdAt:fields.createdAt,updatedAt:fields.updatedAt,
      dateSources:fields.dateSources,importedAt:now,importPath:raw.path,importHash:digest,importBody:await hash(body)};
    if(mode==="copy"){
      note.createdAt=note.updatedAt=now;note.dateSources={created:"confirmed",modified:"confirmed"};
    }else if(mode==="merge"){
      note.body=mergeBodies(prior.body,body);note.createdAt=prior.createdAt;note.updatedAt=now;
      note.dateSources={created:prior.dateSources?.created||"confirmed",modified:"confirmed"};
    }else if((replace&&iso(prior.updatedAt)===iso(note.updatedAt)&&prior.body!==body)||
      (meta&&meta.sha256!==await hash(fields.body)&&meta.dateHash===await hash(String(iso(note.updatedAt))))){
      note.dateSources.modified="review";
      warnings.push(name+" · уточните дату изменения");
    }
    if(replace){
      checks.push(prior);
      pending.push({key:"versions/"+id+"/"+now+"-"+crypto.randomUUID(),value:{...prior,time:now}});
    }
    batch.push({key:"notes/"+id,value:note});
    names.set(id,note);
  }
  // Cross-note targets may appear after the canvas in the archive.
  for(const {value} of batch){
    const body=remap(value.body,redirects,assets,copies.has(value.id));
    if(body!==value.body){value.body=body;value.importBody=await hash(body);}
  }
  return {batch,pending,checks};
}
