import assert from "node:assert/strict";
import {fromMarkdown,toMarkdown,edited,origin,historic} from "../tools/aquilum/metadata.js";
import {start,day,summarize} from "../apps/challenges/model.js";
const id=crypto.randomUUID();
const original={id,body:"---\ntags: [проект, работа]\naliases: [А]\nproject:\n  open: true\n---\n# Глава",title:"Глава",
  createdAt:"2024-03-15",updatedAt:Date.parse("2026-12-21T14:00:00+05:00")};
const text=toMarkdown(original),n=fromMarkdown(text);
assert.equal(n.id,id);
assert.equal(n.createdAt,"2024-03-15");
assert.equal(n.updatedAt,original.updatedAt);
assert.match(n.body,/open: true/);
assert.equal(toMarkdown(n),text);
assert.equal(edited(original,{...original,folderId:"x",title:"Правка"}).updatedAt,original.updatedAt);
assert.equal(edited(original,{...original,body:"Новая версия"},42).updatedAt,42);
assert.equal(fromMarkdown("---\ndate: 2000-01-02\n---\n").createdAt,null);
assert.equal(historic("2024-02-31"),null);
assert.equal(fromMarkdown("---\ncreated_at: 2020-02-29\n---\nx").createdAt,"2020-02-29");
assert.equal(origin(fromMarkdown("abc",{modified:42}),"modified"),"approximate");
assert.equal(fromMarkdown(toMarkdown({...original,createdAt:null}),{created:42}).createdAt,null);
assert.match(fromMarkdown("---\nhub_id: мое\n---\n").body,/original_hub_id/);
const broken="---\nfoo: [\n---\nraw";
assert.equal(fromMarkdown(broken).body,broken);
assert.equal(fromMarkdown(toMarkdown({...original,body:broken})).body,broken);
const stamp=new Date("2026-03-07T17:00:00").getTime();
const a=start({id,duration:{kind:"hours",count:72},trackingType:"continuous"},stamp);
assert.equal(a.endsAt-stamp,72*3600000);
assert.equal(summarize(a,[],a.endsAt).status,"pending");
assert.equal(summarize(a,[],a.endsAt-1000).canPass,false);
const daily=start({id,duration:{kind:"days",count:2},trackingType:"daily",target:10},stamp);
assert.equal(day(daily.endsAt,daily.timeZone),"2026-03-09");
const check={attemptId:daily.id,date:"2026-03-07",value:12,status:"done"};
assert.equal(summarize(daily,[check],daily.endsAt).percent,50);
assert.equal(summarize(daily,[],daily.endsAt).bad,false);
assert.equal(summarize(daily,[{...check,status:"miss"}],daily.endsAt).bad,true);
daily.snapshot.trackingType="limit";
assert.equal(summarize(daily,[check],daily.endsAt).bad,true);
assert.equal(summarize(daily,[{...check,value:0}],daily.endsAt).percent,50);
daily.snapshot.trackingType="sum";
assert.equal(summarize(daily,[{...check,value:6.5},{...check,value:3.5}],stamp).canPass,true);

const evening=new Date(2026,11,28,18).getTime();
const trial=(kind,count)=>start({id,duration:{kind,count},trackingType:"continuous"},evening);
assert.equal(trial("days",3).endsAt,new Date(2026,11,31).getTime());
assert.equal(trial("hours",72).endsAt,new Date(2026,11,31,18).getTime());
assert.equal(summarize(daily,[{...check,value:6.5},{...check,value:3.5}],stamp).group,"finish");
daily.snapshot.trackingType="limit";
assert.equal(summarize(daily,[],stamp).group,"today");
assert.equal(summarize(daily,[{...check,value:0}],stamp).group,"running");
assert.equal(summarize(daily,[{...check,value:null}],stamp).percent,0);
assert.equal(summarize(daily,[{...check,status:"miss"}],stamp).bad,true);
assert.match(summarize(daily,[check],stamp).info,/превышен на 2/);

const db=new Map();
globalThis.window={hub:{data:{
  keys:async p=>[...db.keys()].filter(k=>k.startsWith(p)),peek:k=>db.get(k),get:async k=>db.get(k)
}}};
const {archive,unpack,prepare}=await import("../tools/aquilum/portable.js");
const base="attachments/"+id+"/"+crypto.randomUUID();
const file=new File(["data"],"Учебник.pdf",{type:"application/pdf"});
db.set(base+"/meta",{base,name:file.name,noteId:id,type:file.type,count:1,size:4});
db.set(base+"/chunks/0",file);
const one={...original,body:"[[Б/Кант]]\n[Книга]("+base+"/Учебник.pdf)",folderId:"a",title:"Кант"};
const two={...original,folderId:"b",title:"Кант",id:crypto.randomUUID()};
const zip=await archive([one,two],[["a","А"],["b","Б"]],name=>name==="Б/Кант"?two:null,[]);
const {entries,manifest}=await unpack(zip);
assert.equal(manifest.attachments.length,1);
assert.deepEqual(manifest.notes.map(n=>n.path),["А/Кант.md","Б/Кант.md"]);
const context={vaultId:"local",folders:{resolve:p=>p.join("/")},existing:()=>null,visible:[],warnings:[],decide:()=>assert.fail("Unexpected conflict")};
const {batch,pending}=await prepare(entries,manifest,context);
assert.equal(batch.length,2);
assert.equal(batch[0].value.id,id);
assert.match(batch[0].value.body,/\[\[Б\/Кант\]\]/);
assert.match(batch[0].value.body,/attachments\//);
assert.equal(await pending[0].value.text(),"data");
assert.deepEqual(context.warnings,[]);
const stored=batch.map(b=>b.value);
const again={...context,existing:id=>stored.find(n=>n.id===id),visible:stored};
assert.equal((await prepare(entries,manifest,again)).batch.length,0);
const changed=entries.find(e=>e.parts.at(0)==="Б");
changed.file=new File([await changed.file.text(),"Ещё текст"],"Кант.md");
for(const mode of ["skip","replace","merge","copy"]){
  const res=await prepare(entries,manifest,{...again,decide:()=>mode});
  if(mode==="skip")assert.equal(res.batch.length,0);
  else if(mode==="copy")assert.notEqual(res.batch[0].value.id,two.id);
  else{
    assert.equal(res.batch[0].value.id,two.id);
    assert.equal(res.pending.at(-1).value.body,stored[1].body);
    if(mode==="replace")assert.equal(res.batch[0].value.dateSources.modified,"review");
  }
}
console.log("Метаданные, перенос ZIP между хранилищами, конфликты и четыре типа челленджей проверены");
