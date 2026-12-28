import { core } from "./core.js";
import { importId } from "./knowledge-import.js";

const ns = "knowledge", lists = "nine-lists";
const valid = id => typeof id === "string" && /^[a-z0-9._-]{1,128}$/i.test(id) && ![".", ".."].includes(id);
const same = (a,b) => a.normalize().toLowerCase() === b.normalize().toLowerCase();
const conflict = () => { throw Error("Материалы изменились. Проверьте папку и повторите действие."); };

function validateName(name) {
    if (!name || name.length>180 || /[\\/:*?"<>|\x00-\x1f]|[. ]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) throw Error("Укажите допустимое имя папки");
}

export async function projectLinks() {
  const [{json}, organization] = await Promise.all([core.dump(lists,"records"),core.get(lists,"organization")]);
  return Object.entries(json).flatMap(([key,r]) => {
    if (!r?.knowledgeFolderId || r.trashedAt || key !== "records/"+r.id) return [];
    const p = organization?.placements?.[r.id];
    const state = p && (p.recordRevision ?? null) === (r.placementRevision ?? null) ? p.list : r.list;
    return [{folder:r.knowledgeFolderId,id:r.id,state,title:String(r.text || "").split("\n")[0]}];
  });
}

export async function projectMaterials({id, prepare}, active, refresh) {
  const [{json}, {json:trash}, saved, links] = await Promise.all([
    core.dump(ns,"folders"),core.dump(ns,"trash"),core.get(ns,"localstorage/active-vault"),projectLinks()
  ]);
  const available = f => {
    if (!f?.name || json["folders/"+f.id]!==f) return false;
    const seen = new Set();
    while (f) {
      if (!valid(f.id) || seen.has(f.id) || trash["trash/"+f.id] || trash["trash/"+f.vaultId]) return false;
      seen.add(f.id);
      if (!f.parent) return true;
      f = json["folders/"+f.parent];
    }
    return false;
  };
  const folders = Object.values(json).filter(available).map(({id,name,parent,vaultId}) =>
    ({id,name,parent:parent||null,vaultId:vaultId||"default",used:links.find(l=>l.folder===id)?.id}));
  const vault = saved || "default";
  if (!id) return {folders,vault};
  if (!valid(id)) conflict();
  const r = await core.get(lists,"records/"+id);
  if (!r || r.id !== id || r.trashedAt || r.projectStep) conflict();
  const meta = Object.values(await core.knowledgeNoteMetadata()).filter(n=>n?.folderId && !trash["trash/"+n.id]);
  const inFolder = async folder => {
    const keys=meta.filter(n=>n.folderId===folder).map(n=>"notes/"+n.id);
    return keys.length ? Object.values((await core.dumpKeys(ns,keys)).json) : [];
  };
  if (prepare?.archive || prepare?.rename) {
    const key="folders/"+r.knowledgeFolderId;
    const {json:data,basis}=await core.dumpKeys(ns,[key]);
    const old=data[key];
    if (!old || !available(json[key]) || JSON.stringify(old)!==JSON.stringify(json[key])) conflict();
    const next={...old};
    if (prepare.archive) {
      const root=folders.find(f=>f.id===prepare.archive && !f.parent && f.vaultId===(old.vaultId||"default") && /^(\d+[. ]+\s*)?архив$/iu.test(f.name));
      if (!root || old.id===root.id || r.list!=="done") conflict();
      next.parent=root.id;
    } else {
      next.name=r.text.split("\n")[0].trim();
      validateName(next.name);
    }
    if (folders.some(f=>f.id!==old.id && f.vaultId===(old.vaultId||"default") && f.parent===(next.parent||null) && same(f.name,next.name))) conflict();
    active();
    await core.set(ns,key,next,basis?.[key]||{});
    await refresh([key]);
    return true;
  }
  if (!prepare) return {folders,vault,files:(await inFolder(r.knowledgeFolderId)).slice(0,4).map(n=>({id:n.id,title:n.title}))};
  const op = r.materialRequest;
  if (!op || !valid(op.vault) || trash["trash/"+op.vault]) conflict();
  if (op.vault !== "default" && !(await core.get(ns,"vaults/"+op.vault))?.name) conflict();
  const changes = [];
  const add = (key,value) => changes.push({key,value,basis:{}});
  async function create(parent,name,seed) {
    validateName(name);
    const id = await importId("materials",op.vault,seed);
    if (trash["trash/"+id]) conflict();
    if (folders.some(f=>f.vaultId===op.vault && f.parent===parent && f.id!==id && same(f.name,name))) conflict();
    const existing = json["folders/"+id];
    if (existing && (existing.name!==name || existing.parent!==parent || existing.vaultId!==op.vault)) conflict();
    if (!existing) add("folders/"+id,{id,vaultId:op.vault,parent,name});
    return id;
  }
  const check = key => folders.find(f=>f.id===key && f.vaultId===op.vault) || conflict();
  const folder = op.folder ? check(op.folder).id :
    await create(op.root ? check(op.root).id : await create(null,"1. Проекты","root"),op.name,"project/"+id);
  if (links.some(l=>l.folder===folder && l.id!==id)) conflict();
  const body = r.description || String(r.text||"").split("\n").slice(1).join("\n").trim();
  if (!r.materialsCopied && (body || r.attachments?.length)) {
    const noteId = await importId("concept",id), key="notes/"+noteId;
    const existing = await core.get(ns,key);
    if (trash["trash/"+noteId] || (existing && (existing.folderId!==folder || existing.sourceProjectId!==id))) conflict();
    if (!existing) {
      const title = "Общий замысел";
      if ((await inFolder(folder)).some(n=>n.folderId===folder && same(n.title||"",title))) throw Error("«Общий замысел» уже существует. Выберите другую папку.");
      const parts = [body];
      for (const [i,file] of (r.attachments||[]).entries()) {
        if (!file.key?.startsWith("attachments/"+id+"/") || file.key.includes("..")) conflict();
        const blob = await core.get(lists,file.key);
        if (!(blob instanceof Blob) || blob.size!==file.size) throw Error("Дождитесь синхронизации вложений");
        const base="attachments/"+noteId+"/"+await importId(noteId,i), size=4194304, count=Math.ceil(blob.size/size);
        for(let j=0;j<count;j++) add(base+"/chunks/"+j,blob.slice(j*size,(j+1)*size));
        add(base+"/meta",{base,noteId,name:file.name,size:blob.size,count,type:blob.type});
        parts.push("[["+base+"/"+file.name.replace(/[\\/\[\]#|\n\r]/g,"_")+"]]");
      }
      add(key,{id:noteId,sourceProjectId:id,title,body:parts.filter(Boolean).join("\n\n"),folderId:folder,
        vaultId:op.vault,createdAt:Date.parse(r.created)||Date.now(),updatedAt:Date.now()});
    }
  }
  if (changes.length) {
    await core.batch(ns,changes,active);
    await refresh(changes.map(c=>c.key));
  }
  if ((await core.get(ns,"folders/"+folder))?.id!==folder) conflict();
  return {folder};
}
