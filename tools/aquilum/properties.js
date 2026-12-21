import {origin,iso,split,join,parseProperties,reserved,historic} from "./metadata.js";
const {HubUI}=window;
const captions={confirmed:"подтверждена",approximate:"приблизительная",unknown:"неизвестна",review:"требует уточнения"};
function dialog(title,text){
  const el=document.createElement("dialog");
  el.className="hub-dialog portability";
  el.setAttribute("aria-label",title);
  el.innerHTML='<h2 class="hub-dialog__title"></h2><p></p><div class="hub-dialog__actions"></div>';
  el.querySelector("h2").textContent=title;
  el.querySelector("p").textContent=text;
  document.body.append(el);
  el.addEventListener("close",()=>el.remove());
  return el;
}
export function question(title,text,choices){
  const el=dialog(title,text);
  return new Promise(resolve=>{
    for(const [id,label] of choices){
      const b=document.createElement("button");
      b.className="hub-btn"+(id==="ok"?" hub-btn--primary":"");
      b.textContent=label;b.onclick=()=>el.close(id);
      el.lastElementChild.append(b);
    }
    el.onclose=()=>resolve(el.returnValue);
    el.showModal();
  });
}
export async function decide(prior,raw,identity,canReplace){
  const choice=await question(identity?"Совпадает UUID":"Возможный дубликат",
    "«"+raw.title+"» и «"+prior.title+"». "+(identity?"Содержимое отличается.":"Совпадают путь и хеш файла.")+
    (canReplace?" При замене сохраняется предыдущая версия.":" Запись находится вне текущего хранилища или в мусоре."),
    [["skip","Пропустить"],["copy","Отдельная копия"],...(canReplace?[["merge","Объединить"],["replace","Заменить"]]:[])]);
  if(!choice)throw Error("Импорт отменён");
  return choice;
}
export function properties(note,save){
  const el=dialog("Свойства заметки",note.title||"Без названия");
  const block=split(note.body);
  const describe=(key,value)=>[iso(value),captions[origin(note,key)]].filter(Boolean).join(" · ");
  el.lastElementChild.insertAdjacentHTML("beforebegin",`
    <label class="hub-field"><span class="hub-label">Пользовательские свойства · YAML</span>
      <textarea class="hub-textarea" rows="6" placeholder="tags: [книги, философия]&#10;прочитано: true"></textarea></label>
    <div class="prop-add"><input class="hub-input" aria-label="Имя свойства" placeholder="Имя свойства">
      <input class="hub-input" aria-label="Значение" placeholder="Значение YAML"><button class="hub-btn" data-add>Добавить</button></div>
    <details><summary>Системные свойства</summary>
      <p data-uuid></p><button class="hub-btn hub-btn--sm" data-copy>Копировать UUID</button>
      <p>Создано · ${describe("created",note.createdAt)}</p>
      <p>Изменено · ${describe("modified",note.updatedAt)}</p>
      ${note.importedAt?"<p>Импорт · "+iso(note.importedAt)+"</p>":""}
      <button class="hub-btn hub-btn--sm" data-edit>Исправить дату создания</button>
      <label class="hub-field" hidden><span>Дата или ISO 8601 с часовым поясом</span><input class="hub-input" data-date placeholder="ГГГГ-ММ-ДД"></label>
    </details><p role="alert"></p>`);
  const q=s=>el.querySelector(s),field=q("textarea"),date=q("[data-date]"),error=q("[role=alert]");
  field.value=block.yaml;
  q("[data-uuid]").textContent="UUID · "+note.id;
  date.value=iso(note.createdAt)||"";
  q("[data-copy]").onclick=async()=>{
    try{await navigator.clipboard.writeText(note.id);HubUI.toast("UUID скопирован",{icon:"copy"})}
    catch{const tmp=document.createElement("input");tmp.value=note.id;el.append(tmp);tmp.select();document.execCommand("copy");tmp.remove()}
  };
  q("[data-edit]").onclick=()=>{date.parentElement.hidden=false;date.focus()};
  q("[data-add]").onclick=()=>{
    try{
      const [k,v]=el.querySelectorAll(".prop-add input"),name=k.value.trim(),doc=parseProperties(field.value);
      if(!name||reserved.includes(name)||doc.has(name))throw Error("Укажите новое имя пользовательского свойства");
      doc.set(name,parseProperties("value: "+v.value).get("value",true));
      field.value=doc.toString({lineWidth:0});k.value=v.value=error.textContent="";
    }catch(e){error.textContent=e.message}
  };
  el.lastElementChild.innerHTML='<button class="hub-btn">Отмена</button><button class="hub-btn hub-btn--primary">Сохранить</button>';
  el.lastElementChild.firstChild.onclick=()=>el.close();
  el.lastElementChild.lastChild.onclick=async event=>{
    const button=event.currentTarget;
    button.disabled=true;
    try{
      const createdAt=date.parentElement.hidden?note.createdAt:historic(date.value.trim());
      if(!date.parentElement.hidden&&date.value.trim()&&createdAt==null)throw Error("Укажите дату в формате ГГГГ-ММ-ДД или ISO 8601 с часовым поясом");
      let body=note.body;
      if(field.value!==block.yaml){
        const doc=parseProperties(field.value);
        if(reserved.some(k=>doc.has(k)))throw Error("hub_id, created, modified и hub_dates — системные поля");
        body=join(field.value,block.text);
      }
      const dateSources=date.parentElement.hidden?note.dateSources:{...note.dateSources,created:createdAt==null?"unknown":"confirmed"};
      await save({...note,body,createdAt,dateSources});el.close();
    }catch(e){button.disabled=false;error.textContent=e.message}
  };
  el.showModal();
}
export function treePreferences(settings,changed){
  const el=dialog("Порядок и даты","Фильтр по исторической дате заметки");
  el.lastElementChild.insertAdjacentHTML("beforebegin",`
  <label class="hub-field">Сортировка<select class="hub-input" name="order"><option value="">Вручную и по названию</option><option value="createdAt">Сначала новые по созданию</option><option value="updatedAt">Сначала недавно изменённые</option></select></label>
  <label class="hub-field">Отбирать по<select name="field" class="hub-input"><option value="createdAt">Дате создания</option><option value="updatedAt">Дате изменения</option></select></label>
  <label class="hub-field">С<input class="hub-input" name="from" type="date"></label>
  <label class="hub-field">По<input class="hub-input" name="to" type="date"></label>`);
  const fields=[...el.querySelectorAll("[name]")];
  for(const input of fields)input.value=settings[input.name]??input.value;
  el.lastElementChild.innerHTML='<button class="hub-btn">Сбросить</button><button class="hub-btn hub-btn--primary">Применить</button>';
  el.lastElementChild.firstChild.onclick=()=>{changed({});el.close()};
  el.lastElementChild.lastChild.onclick=()=>{changed(Object.fromEntries(fields.map(i=>[i.name,i.value])));el.close()};
  el.showModal();
}
