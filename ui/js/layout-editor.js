export function arrange(items, order, key = item => item.id) {
  if (!Array.isArray(order)) return items;
  const byId = new Map(items.map(item => [key(item), item]));
  const sorted = [];
  for (const id of order) {
    if (!byId.has(id)) continue;
    sorted.push(byId.get(id));
    byId.delete(id);
  }
  return sorted.concat([...byId.values()]);
}

// A draft owns its own DOM. Incoming card updates can still refresh the live grid underneath.
export function editLayout({root, groups, initial, renderCard, icon, save, close}) {
  const H=window.HubUI;
  const draft=structuredClone(initial);
  const names=draft.names={...draft.names};
  const hidden=new Set(Array.isArray(draft.hiddenCards)?draft.hiddenCards:[]), wide=new Set(Array.isArray(draft.wideCards)?draft.wideCards:[]);
  const pages={todayOrder:"Карточки", menu:"Панель", todayBlocks:"Блоки", inbox:"Корзина"};
  const stage=document.createElement("section");
  stage.className="workshop";
  stage.innerHTML=`<header class="workshop-head hub-glass">
    <strong id="layout-title">Редактирование</strong>
    <div class="hub-segmented" role="group" aria-label="Что изменить"></div>
    <div class="hub-btn-row"><button type="button" class="hub-btn hub-btn--sm hub-btn--quiet" data-cancel>Отмена</button>
    <button type="button" class="hub-btn hub-btn--sm hub-btn--primary" data-save>Сохранить</button></div></header>
    <p class="hub-muted" role="status">Перетащите за ручку или используйте стрелки. Нажмите на название, чтобы изменить его.</p>
    <div class="workshop-body"></div>`;
  const panel=stage.querySelector(".workshop-body"),bar=stage.querySelector(".hub-segmented");
  const status=stage.querySelector("[role=status]");
  let page="todayOrder", drag;
  const abort=new AbortController();
  function end(){
    cancelDrag();abort.abort();stage.remove();root.removeAttribute("data-editing");close();
  }
  function button(label,markup,fn){
    const b=document.createElement("button");
    b.type="button";b.title=label;b.setAttribute("aria-label",label);
    b.className="hub-btn hub-btn--sm hub-btn--quiet hub-btn--icon";
    b.innerHTML=markup;b.onclick=fn;
    return b;
  }
  function move(list,from,to){
    const nodes=Array.from(list.children);
    if(from===to||to<0||to>=nodes.length)return;
    const rects=nodes.map(n=>n.getBoundingClientRect());
    list.insertBefore(nodes[from],from<to?nodes[to].nextSibling:nodes[to]);
    const order=Array.from(list.children,n=>n.dataset.key);
    const group=list.dataset.group||list.dataset.proxy;
    draft[group]=order;
    if(page==="menu"){
      const other=panel.querySelector(list.dataset.proxy?'[data-group="'+group+'"]':'[data-proxy="'+group+'"]');
      const nodesById=new Map(Array.from(other.children,n=>[n.dataset.key,n]));
      for(const id of order)other.append(nodesById.get(id));
    }
    if(!matchMedia("(prefers-reduced-motion: reduce)").matches)nodes.forEach((node,i)=>{
      const box=node.getBoundingClientRect(),old=rects[i];
      node.animate([{transform:`translate(${old.x-box.x}px,${old.y-box.y}px)`},{transform:"translate(0,0)"}],{duration:210,easing:"ease-out"});
    });
    (nodes[from].querySelector(".workshop-handle")||nodes[from]).focus({preventScroll:true});
    nodes[from].scrollIntoView({block:"nearest"});
    status.textContent=`Позиция ${to+1} из ${nodes.length}. Сохраните изменения, когда закончите.`;
  }
  function cancelDrag(){
    if(!drag)return;
    drag.box.classList.remove("moving");
    drag.target?.classList.remove("place");
    cancelAnimationFrame(drag.frame);
    drag.handle.onpointermove=drag.handle.onpointerup=drag.handle.onlostpointercapture=null;
    if(drag.handle.hasPointerCapture(drag.id))drag.handle.releasePointerCapture(drag.id);
    drag.ghost.remove();drag=null;
  }
  function grab(e,box,list){
    if(e.button!==0||drag)return;
    e.preventDefault();
    const rect=box.getBoundingClientRect(), ghost=box.cloneNode(true);
    ghost.inert=true;ghost.classList.add("workshop-ghost");
    Object.assign(ghost.style,{width:rect.width+"px",height:rect.height+"px",left:rect.left+"px",top:rect.top+"px"});
    document.body.append(ghost);
    const handle=e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    drag={box,ghost,handle,id:e.pointerId};
    box.classList.add("moving");
    function locate(x,y){
      let target=document.elementFromPoint(x,y);
      while(target && target.parentNode!==list)target=target.parentElement;
      if(target===box)target=null;
      if(target===drag.target)return;
      drag.target?.classList.remove("place");
      drag.target=target;
      drag.target?.classList.add("place");
    }
    function scroll(){
      if(drag?.id!==e.pointerId)return;
      const area=root.getBoundingClientRect();
      const {x,y}=drag, before=root.scrollTop;
      const speed=y>area.bottom-60?y-area.bottom+60:Math.min(0,y-area.top-95);
      root.scrollTop+=Math.max(-15,Math.min(15,Math.round(speed/4)));
      if(root.scrollTop!==before){
        locate(x,y);
        drag.frame=requestAnimationFrame(scroll);
      }
    }
    handle.onpointermove=ev=>{
      if(drag?.id!==ev.pointerId)return;
      const {clientX:x,clientY:y}=ev;
      ghost.style.transform=`translate(${x-e.clientX}px,${y-e.clientY}px) rotate(1.5deg)`;
      locate(x,y);
      drag.x=x;drag.y=y;
      cancelAnimationFrame(drag.frame);
      drag.frame=requestAnimationFrame(scroll);
    };
    handle.onlostpointercapture=cancelDrag;
    handle.onpointerup=ev=>{
      if(drag?.id!==ev.pointerId)return;
      locate(ev.clientX,ev.clientY);
      const target=drag.target;
      cancelDrag();
      if(target)move(list,[...list.children].indexOf(box),[...list.children].indexOf(target));
    };
  }
  function group(key,title){
    const h=document.createElement("h2");h.className="hub-section-title";h.textContent=title;
    const list=document.createElement("div");
    const cards=key==="todayOrder";
    list.className=cards?"hub-cards workshop-cards":"workshop-list";
    list.dataset.group=key;
    for(const row of arrange(groups[key],draft[key])){
      const box=document.createElement("article");
      box.className="hub-card workshop-item";
      box.dataset.key=row.id;
      box.onpointerdown=e=>{
        if(e.pointerType==="mouse"&&!e.target.closest("button,input,select"))grab(e,box,list);
      };
      const tools=document.createElement("div");tools.className="workshop-tools";
      const handle=button("Переместить · "+row.name,"⠿");
      handle.classList.add("workshop-handle");
      handle.onpointerdown=e=>grab(e,box,list);
      const shift=diff=>{const i=[...list.children].indexOf(box);move(list,i,i+diff);};
      handle.onkeydown=e=>{
        if(["ArrowDown","ArrowRight","ArrowUp","ArrowLeft"].includes(e.key)){
          e.preventDefault();shift(["ArrowUp","ArrowLeft"].includes(e.key)?-1:1);
        }
      };
      tools.append(handle);
      if(row.icon){
        const glyph=document.createElement("span");
        glyph.className="workshop-glyph";glyph.innerHTML=icon(row.icon);tools.append(glyph);
      }
      const editable=["todayOrder","appOrder","inboxTargets","railOrder"].includes(key);
      if(editable){
        const field=document.createElement("input"), alias=key+"/"+row.id;
        field.className="hub-input workshop-name";field.maxLength=40;
        field.setAttribute("aria-label","Название · "+row.name);
        field.value=names[alias]||row.name;field.placeholder=row.name;
        field.onfocus=()=>field.select();
        field.oninput=()=>{
          if(field.value.trim()&&field.value.trim()!==row.name)names[alias]=field.value.trim();
          else delete names[alias];
          if(page==="menu"){
            const proxy=panel.querySelector('[data-proxy="'+key+'"]');
            const tile=Array.from(proxy.children).find(n=>n.dataset.key===row.id);
            const b=tile.querySelector("button");
            b.title=names[alias]||row.name;b.setAttribute("aria-label",b.title);
          }
        };
        field.onkeydown=e=>{if(e.key==="Enter")field.blur();};
        tools.append(field);
      }else{
        const label=document.createElement("span");label.textContent=row.name;tools.append(label);
      }
      tools.append(button("Назад · "+row.name,H.icon("arrow-up"),()=>shift(-1)),
        button("Вперёд · "+row.name,H.icon("arrow-down"),()=>shift(1)));
      box.append(tools);
      if(cards){
        const preview=document.createElement("div");
        preview.className="workshop-preview";preview.inert=true;
        preview.innerHTML=renderCard(row);
        const card=preview.firstElementChild;
        card.removeAttribute("data-card");
        card.className="workshop-sample";
        card.querySelector(".hub-card__app span").textContent=row.name;
        card.querySelectorAll("button").forEach(b=>b.remove());
        const options=document.createElement("div");options.className="hub-btn-row";
        for(const [set,prop,label,alt] of [[wide,"wide","Расширить","Сузить"],[hidden,"muted","Скрыть","Вернуть"]]){
          const b=document.createElement("button");b.type="button";b.className="hub-btn hub-btn--sm hub-btn--quiet";
          function update(){
            box.classList.toggle(prop,set.has(row.id));
            b.textContent=set.has(row.id)?alt:label;
          }
          b.onclick=()=>{if(set.has(row.id))set.delete(row.id);else set.add(row.id);update();};
          update();options.append(b);
        }
        box.append(preview,options);
      }
      list.append(box);
    }
    panel.append(h,list);
    return list;
  }
  function rail(key="railOrder"){
    const strip=document.createElement("div");
    strip.dataset.proxy=key;
    for(const row of arrange(groups[key],draft[key])){
      const tile=document.createElement("div");
      tile.className="workshop-tile";tile.dataset.key=row.id;
      const b=button(names[key+"/"+row.id]||row.name,icon(row.icon));
      b.classList.add("workshop-handle");
      b.onpointerdown=e=>grab(e,tile,strip);
      b.onkeydown=e=>{
        if(e.key!=="ArrowUp"&&e.key!=="ArrowDown")return;
        e.preventDefault();
        const i=[...strip.children].indexOf(tile);
        move(strip,i,i+(e.key==="ArrowUp"?-1:1));
      };
      tile.append(b);
      if(key==="railOrder"&&row.id==="apps")tile.append(rail("appOrder"));
      strip.append(tile);
    }
    return strip;
  }
  function draw(){
    cancelDrag();panel.replaceChildren();delete panel.dataset.side;
    status.textContent=page==="menu"?"Перетащите значок на панели или строку за ручку. Приложения перемещаются внутри группы.":"Перетащите за ручку или используйте стрелки. Нажмите на название, чтобы изменить его.";
    for(const b of bar.children)b.setAttribute("aria-pressed",String(b.dataset.page===page));
    if(page==="menu"){
      const side=document.createElement("label");
      side.innerHTML='Панель на компьютере <select class="hub-input"><option value="left">Слева</option><option value="right">Справа</option></select>';
      const select=side.querySelector("select");select.value=draft.railSide||"left";
      select.onchange=()=>{draft.railSide=select.value;panel.dataset.side=select.value;};
      panel.dataset.side=select.value;panel.append(side);
      const preview=rail();preview.className="workshop-rail hub-glass";panel.append(preview);
      group("railOrder","Разделы");group("appOrder","Приложения");
    }else if(page==="inbox"){
      group("inboxBlocks","Блоки разбора");group("inboxActions","Действия");group("inboxTargets","Куда перенести");
    }else group(page,page==="todayOrder"?"Сегодня":"Порядок на главной");
    H.icons(panel);
  }
  for(const [key,text] of Object.entries(pages)){
    const b=document.createElement("button");b.type="button";b.dataset.page=key;b.textContent=text;
    b.onclick=()=>{page=key;root.scrollTop=0;draw();};bar.append(b);
  }
  const controls=stage.querySelector(".workshop-head");
  stage.querySelector("[data-cancel]").onclick=end;
  stage.querySelector("[data-save]").onclick=async ()=>{
    if(groups.todayOrder.every(r=>hidden.has(r.id))){status.textContent="Оставьте хотя бы одну карточку.";return;}
    draft.hiddenCards=[...hidden];draft.wideCards=[...wide];
    controls.inert=panel.inert=true;
    status.textContent="Сохраняем расположение…";
    const result=await save(draft);
    if(abort.signal.aborted)return;
    controls.inert=panel.inert=false;
    if(result==="failed"){
      status.textContent="Расположение не сохранено. Проверьте свободное место и нажмите «Сохранить» ещё раз.";
      stage.querySelector("[data-save]").focus();
      return;
    }
    if(result===false){
      status.textContent="Расположение изменилось на другом устройстве. Отмените правки и откройте редактор снова.";
      stage.querySelector("[data-cancel]").focus();
      return;
    }
    end();
  };
  document.addEventListener("keydown",e=>{
    if(e.key==="Escape"){e.preventDefault();e.stopPropagation();if(controls.inert)return;if(drag)cancelDrag();else end();}
    else if(stage.contains(e.target))e.stopPropagation();
  },{capture:false,signal:abort.signal});
  root.dataset.editing="";root.prepend(stage);draw();root.scrollTop=0;bar.firstChild.focus();
  return end;
}
