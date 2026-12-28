"use strict";

function materialChoice(title, options, initial) {
  return new Promise(resolve => {
    const dialog = document.createElement("dialog");
    dialog.className = "hub-dialog lists-dialog";
    dialog.setAttribute("aria-label", title);
    const heading = document.createElement("h2");
    heading.className = "hub-dialog__title";
    heading.textContent = title;
    dialog.append(heading);
    const input = document.createElement("input");
    if (initial !== undefined) {
      input.className = "hub-input";
      input.value = initial;
      input.maxLength = 180;
      input.setAttribute("aria-label","Имя папки");
      dialog.append(input);
    }
    let result;
    for (const [label,value] of [...options,["Отмена",undefined]]) {
      const button = document.createElement("button");
      button.className = "hub-btn";
      button.textContent = label;
      button.onclick = () => {
        result = value && initial !== undefined ? input.value.trim() : value;
        dialog.close();
      };
      dialog.append(button);
    }
    dialog.onclose = () => { dialog.remove(); resolve(result); };
    document.body.append(dialog);
    dialog.showModal();
  });
}

function materialPath(folders,folder) {
  const parts=[];
  while (folder && parts.length<=folders.length) {
    parts.unshift(folder.name);
    folder=folders.find(f=>f.id===folder.parent);
  }
  return parts.join(" / ");
}

async function chooseMaterials(entry,mode) {
  const {folders,vault} = await hub.apps.materials();
  if (entry.knowledgeFolderId && !mode) {
    if (folders.some(f=>f.id===entry.knowledgeFolderId)) return {existing:true};
    mode=await materialChoice("Папка не найдена",[["Восстановить связь","link"]]);
    if (!mode) return;
  }
  const available=folders.filter(f=>!f.used || f.used===entry.id);
  if (!mode && available.length) mode=await materialChoice("Материалы проекта",[["Создать папку","new"],["Связать существующую","link"]]);
  if (!mode && available.length) return;
  if (mode==="link") {
    const folder=await materialChoice("Выберите папку",available.map(f=>[materialPath(folders,f),f]));
    if (folder) return {folder:folder.id,vault:folder.vaultId};
    return;
  }
  const roots=folders.filter(f=>!f.parent && f.vaultId===vault && /^(\d+[. ]+\s*)?проекты$/iu.test(f.name));
  const root=roots.length>1 ? await materialChoice("Корень проектов",roots.map(f=>[f.name,f.id])) : roots[0]?.id;
  if (roots.length && !root) return;
  const name=await materialChoice(root?"Имя папки проекта":"Создать «1. Проекты» и папку проекта?",[["Создать",true]],
    titleOf(entry).split("\n")[0].replace(/[\\/:*?"<>|]/g,"-").slice(0,180));
  if (!name) return;
  const match=folders.find(f=>root && f.parent===root && f.name.normalize().toLowerCase()===name.normalize().toLowerCase());
  if (!match) return {vault,root,name};
  if (match.used && match.used!==entry.id) throw Error("Папка уже связана с другим проектом");
  if (await materialChoice("Папка уже существует",[["Связать без замены файлов",true]])) return {vault,folder:match.id};
}

async function openMaterial(id,open="folder") {
  try { await hub.apps.open("knowledge",{open,id}); }
  catch (error) {
    H.toast(errorText(error),{action:"Открыть",onAction:()=>void openMaterial(id,open)});
  }
}

// The visible record doubles as a durable request until the knowledge batch succeeds.
async function linkMaterials(id,target,mode,resume=false) {
  await projectWrites.get(id);
  let snapshot=capture(id);
  const entry=snapshot.entry;
  if (resume && (entry.materialRequest?.source!==entry.list || entry.materialRequest?.target!==target)) return;
  if (!["someday","projects"].includes(entry.list) || entry.trashedAt || entry.projectStep) return;
  if (target==="incubating" && entry.list==="projects" && !resume &&
      projects.stepsOf(entry).some(step=>step.linkedTaskId && !step.completed)) {
    if (!await materialChoice("Открытые задачи останутся в Корзине или бэклоге",[["Сохранить задачи и продолжить",true]])) return;
  }
  let request=entry.materialRequest;
  if (request && (request.source!==entry.list || request.target!==target)) request=null;
  if (request && !resume) {
    const choice=await materialChoice("Есть незавершённое сохранение",[["Продолжить","retry"],["Выбрать папку заново","change"]]);
    if (!choice) return;
    if (choice==="change") request=null;
  }
  if (!request) {
    const choice=await chooseMaterials(entry,mode);
    if (!choice) return;
    requireCurrent(snapshot);
    request={...choice,target,source:entry.list};
    if (!choice.existing) {
      await save({...entry,materialRequest:request},{changed:true});
      snapshot=capture(id);
    }
  }
  const folder=request.existing ? entry.knowledgeFolderId : (await hub.apps.materials(id,true)).folder;
  requireCurrent(snapshot);
  const next=classify(snapshot.entry,request.target,request.target===entry.list ? entry.sectionId : null);
  if (entry.list==="someday") next.originSection=entry.sectionId;
  if (entry.list==="projects") next.projectSection=entry.sectionId;
  delete next.materialRequest;
  next.knowledgeFolderId=folder;
  next.materialsCopied=true;
  if (!next.description && next.text?.includes("\n")) next.description=next.text.split("\n").slice(1).join("\n");
  next.placementRevision=newId();
  await save(next,{changed:true});
  if (request.target==="incubating" && !resume) await openMaterial(folder);
}

async function projectAction({open,id}) {
  if (open==="adopt") {
    const {folders}=await hub.apps.materials();
    const folder=folders.find(f=>f.id===id && !f.used);
    if (!folder || !await materialChoice("Активировать «"+folder.name+"» как проект?",[["Активировать",true]])) return;
    const projectId="folder-"+id;
    if (records.has(projectId)) throw Error("Проект уже существует. Проверьте мусор.");
    await save({id:projectId,list:"projects",text:folder.name,created:new Date().toISOString(),tags:[],knowledgeFolderId:id,materialsCopied:true});
    id=projectId;
  }
  if (!records.has(id)) return;
  const snapshot=capture(id), e=snapshot.entry;
  if (!e.knowledgeFolderId || e.trashedAt || e.projectStep) return;
  if (open==="incubate" && e.list==="projects") return linkMaterials(id,"incubating");
  if (open==="project" || open==="adopt") {
    if (e.list!=="projects") return;
  } else {
    let list,section;
    if (open==="activate" && ["incubating","archived","done","someday"].includes(e.list)) {
      list="projects"; section=e.projectSection;
    } else if (open==="return" && e.list==="incubating") {
      list="someday"; section=e.originSection;
      if (section && !validSection(list,section)) {
        section=await materialChoice("Выберите подраздел",[["Без подраздела",null],...sectionsFor(list).map(s=>[s.name,s.id])]);
        if (section===undefined) return;
      }
    } else if (open==="archive" && e.list==="incubating") list="archived";
    else return;
    requireCurrent(snapshot);
    await save({...classify(e,list,section),placementRevision:newId()},{changed:true});
    if (list==="archived") return openMaterial(e.knowledgeFolderId);
    if (list==="someday") return locate(currentRecord(records.get(id)));
  }
  projects.select(id);
  manageProjectList=false;
  select("projects",{section:"all"});
  $("project-name").focus();
}

let materialGeneration=0;
async function drawMaterials(project) {
  const generation=++materialGeneration, box=$("project-materials");
  box.replaceChildren();
  const button=(label,action)=>{
    const node=document.createElement("button");
    node.className="hub-btn hub-btn--sm hub-btn--quiet";
    node.textContent=label;
    node.onclick=action;
    box.append(node);
  };
  const link=()=>void run(()=>linkMaterials(project.id,"projects","link"));
  const id=project.knowledgeFolderId;
  if (!id) {
    button("Создать папку",()=>void run(()=>linkMaterials(project.id,"projects","new")));
    button("Связать существующую",link);
    return;
  }
  try {
    const {folders,files}=await hub.apps.materials(project.id);
    if (generation!==materialGeneration) return;
    const folder=folders.find(f=>f.id===id);
    if (!folder) {
      box.append("Папка не найдена");
      button("Восстановить связь",link);
      return;
    }
    box.append(materialPath(folders,folder));
    const name=project.text.split("\n")[0].trim();
    if (name && name!==folder.name) button("Переименовать папку",()=>void run(async()=>{
      if (await materialChoice("Переименовать папку в «"+name+"»?",[["Переименовать",true]])) {
        await hub.apps.materials(project.id,{rename:true});
        render();
      }
    }));
    for (const file of files) button(file.title||"Без названия",()=>openMaterial(file.id,"note"));
    button("Открыть папку",()=>openMaterial(id));
    button("Новая заметка",()=>openMaterial(id,"folder-note"));
  } catch (error) { if (generation===materialGeneration) box.append(errorText(error)); }
}

async function offerArchive(entry) {
  const {folders}=await hub.apps.materials();
  const folder=folders.find(f=>f.id===entry.knowledgeFolderId);
  if (!folder) return;
  const roots=folders.filter(f=>!f.parent && f.vaultId===folder.vaultId && /^(\d+[. ]+\s*)?архив$/iu.test(f.name) && folder.parent!==f.id);
  if (!roots.length) return;
  const archive=await materialChoice("Перенести материалы в архив?",roots.map(f=>[f.name,f.id]));
  if (archive) await hub.apps.materials(entry.id,{archive});
}
