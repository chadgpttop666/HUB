// Labels affect presentation only. Never change app ids, delivery types or saved content.
const vocabulary = {
  inbox: ["Корзина", "Входящие"],
  trash: ["Мусор", "Удалённые"],
  "nine-lists": ["9 списков", "Задачи"],
  backlog: ["Бэклог", "Ближайшие"],
  chronos: ["Хронос", "Таймер"],
  review: ["Вечернее ревью", "Итоги дня"],
};
const modes = { classic:"Классика", clear:"Понятные", custom:"Свои" };
export function term(settings, key, fallback) {
  if (!Object.hasOwn(vocabulary,key)) return fallback;
  const [name,clear] = vocabulary[key];
  const value = settings?.customLabels?.[key];
  if (settings?.labelMode === "custom" && typeof value === "string" && value.trim()) return value.trim().slice(0,32);
  return settings?.labelMode === "clear" ? clear : fallback || name;
}

export function appLabels(settings,id) {
  const keys = id === "nine-lists" ? ["nine-lists","backlog","trash"] : id === "chronos" ? ["chronos"] : [];
  return Object.fromEntries(keys.map(key => [key,term(settings,key)]));
}

export const grouped = settings => settings.homeLayout === "grouped" ||
  (settings.homeLayout !== "classic" && !settings.layout?.todayOrder && !settings.layout?.hiddenCards?.length);

const descriptions = {
  inbox: "Здесь собираются быстрые записи. При разборе можно выбрать список, приложение или дату напоминания.",
  "my-day": "Выберите цели на сегодня. Вечером пройдите по этапам, чтобы подвести итоги дня.",
  repetition: "Добавьте вопросы к заметкам. Карточка покажет, какие пора повторить.",
  calendar: "Добавьте события и укажите время. Их длительность попадёт в план в статистике.",
  chronos: "Запустите таймер или внесите занятие вручную. Время появится в статистике.",
  statistics: "Выберите период и нажмите на день или категорию, чтобы увидеть записи занятий.",
  knowledge: "Создайте заметку. Свяжите её с другой с помощью двойных скобок [[Название]].",
  "nine-lists": "Разберите задачи по спискам. Для большого дела создайте проект и укажите первый шаг.",
  books: "Соберите библиотеку, отмечайте время чтения и сохраняйте цитаты к каждой книге.",
};

function modal(title) {
  const el=document.createElement("dialog");
  el.className="hub-dialog shell-guide";
  el.setAttribute("aria-label", title);
  el.addEventListener("close",()=>el.remove(),{once:true});
  document.body.append(el);
  return el;
}

export function explain(card, description, esc) {
  const el=modal(card.name);
  const text=Object.hasOwn(descriptions,card.key) ? descriptions[card.key] : description || "Откройте приложение, чтобы посмотреть свои записи.";
  el.innerHTML=`<h2 class="hub-dialog__title">${esc(card.name)}</h2><p>${esc(text)}</p>
    <form method="dialog" class="hub-dialog__actions"><button class="hub-btn hub-btn--primary">Понятно</button></form>`;
  el.showModal();
}

export function tour(settings, esc) {
  const entry=term(settings,"inbox"), backlog=term(settings,"backlog");
  const steps=[
    ["Сохраните мысль", "Введите «Забрать снимки» в строке на главной и нажмите стрелку вверх. Для начала достаточно одной строки.", "Забрать снимки ↑"],
    ["Вернитесь к записи", `Откройте карточку «${entry}» и нажмите «Разобрать». Увидите текст записи и варианты дальнейших действий.`, `${entry} → Разобрать`],
    ["Выберите следующий шаг", `Для задачи «Забрать снимки» выберите «${backlog}». Если уже знаете дату, перенесите запись в календарь.`, `Забрать снимки → ${backlog}`],
  ];
  const el=modal("Как пользоваться Хабом");
  function show(i) {
    const [title, body, sample]=steps[i];
    el.innerHTML=`<div class="guide-head"><span class="hub-muted">Знакомство с Хабом · ${i+1} из 3</span>
      <button class="hub-btn hub-btn--icon hub-btn--quiet" type="button" aria-label="Закрыть" data-close>${window.HubUI.icon("x")}</button></div>
      <h2 class="hub-dialog__title">${title}</h2><p>${esc(body)}</p><p class="guide-sample">${esc(sample)}</p>
      <div class="hub-dialog__actions">${i?'<button type="button" class="hub-btn" data-prev>Назад</button>':""}
      <button type="button" class="hub-btn hub-btn--primary" data-next>${i===2?"Готово":"Далее"}</button></div>`;
    el.querySelector("[data-close]").onclick=()=>el.close();
    el.querySelector("[data-next]").onclick=()=>i===2 ? el.close() : show(i+1);
    if(i)el.querySelector("[data-prev]").onclick=()=>show(i-1);
    el.querySelector("[data-next]").focus();
  }
  show(0);
  el.showModal();
}

export function interfaceOptions(state,esc) {
  const settings=state.settings;
  return `<div class="interface-options">
    <div><h3 class="interface-heading">Раскладка «Сегодня»</h3>
      <div class="hub-segmented" role="group" aria-label="Раскладка Сегодня">
      ${["С раскрытием","Как в 1.2.1"].map((text,i)=>`<button type="button" data-act="home-layout" data-choice="${i?"classic":"grouped"}" aria-pressed="${grouped(settings)===!i}">${text}</button>`).join("")}</div></div>
    <p class="hub-muted">${grouped(settings)?`«${esc(term(settings,"inbox"))}» и «Мой день» остаются на виду. Карточки приложений можно свернуть.`:"Все выбранные карточки видны сразу. Порядок и размеры сохранены."}</p>
    <div class="hub-btn-row"><button type="button" class="hub-btn" data-go="today">Посмотреть «Сегодня»</button>
    <button class="hub-btn" type="button" data-act="labels">Названия · ${Object.hasOwn(modes,settings.labelMode)?modes[settings.labelMode]:modes.classic}</button>
    <button class="hub-btn hub-btn--quiet" type="button" data-act="tour">Как пользоваться Хабом</button></div></div>`;
}

export function editLabels(state,esc) {
  const dlg=modal("Названия интерфейса");
  let mode=Object.hasOwn(modes,state.settings.labelMode)?state.settings.labelMode:"classic";
  const custom=Object.fromEntries(Object.keys(vocabulary).map(k=>[k,term({...state.settings,labelMode:"custom"},k)]));
  dlg.innerHTML=`<form><h2 class="hub-dialog__title">Названия</h2><div class="hub-segmented">
    ${Object.entries(modes).map(([k,label])=>`<button type="button" data-mode="${k}">${label}</button>`).join("")}</div>
    <div class="name-fields"></div><p class="hub-muted">Изменятся подписи в интерфейсе. Записи останутся прежними. Отдельные названия из редактора расположения имеют приоритет.</p>
    <div role="alert"></div><div class="hub-dialog__actions"><button type="button" class="hub-btn" data-cancel>Отмена</button>
    <button class="hub-btn hub-btn--primary" type="submit">Сохранить</button></div></form>`;
  const form=dlg.querySelector("form");
  function draw(){
    for(const b of form.querySelectorAll("[data-mode]")){
      b.setAttribute("aria-pressed", String(mode===b.dataset.mode));
      b.onclick=()=>{mode=b.dataset.mode;draw();};
    }
    form.querySelector(".name-fields").innerHTML=Object.entries(vocabulary).map(([k,[name,clear]])=>
      `<label><span>${name}</span>${mode==="custom"?`<input class="hub-input" name="${k}" required maxlength="32" value="${esc(custom[k])}">`:`<strong>${mode==="classic"?name:clear}</strong>`}</label>`).join("");
  }
  form.oninput=e=>{custom[e.target.name]=e.target.value;};
  form.querySelector("[data-cancel]").onclick=()=>dlg.close();
  form.onsubmit=async e=>{
    e.preventDefault();
    let error="";
    if(mode==="custom" && Object.values(custom).some(v=>!v.trim())) error="Введите название для каждой строки.";
    else if(!await state.updateSettings({labelMode:mode,customLabels:custom})) error="Не удалось сохранить названия.";
    if(error) form.querySelector('[role="alert"]').textContent=error;
    else dlg.close();
  };
  draw();
  dlg.showModal();
}
