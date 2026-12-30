import {create,node,kinds,colors,uuid,bounds,layout,descendants,reparent,remove,duplicate,encode} from "./visual-model.js";
import {scene,fit,svg,exportImage} from "./visual-scene.js";
import "./visual.css";
const el=(tag,cls="",text="")=>{
  const e=document.createElement(tag);e.className=cls;e.textContent=text;return e;
};
const clamp=(v,min,max)=>Math.min(max,Math.max(min,v));
function button(label,run,text=label){
  const b=el("button","",text);b.type="button";b.title=label;b.setAttribute("aria-label",label);
  b.onclick=async e=>{try{await run(e);}catch(error){window.HubUI.toast(error.message||String(error),{tone:"warning"});}};
  return b;
}

export function popup(initial,options){
  const dialog=el("dialog","visual-dialog");
  dialog.setAttribute("aria-label",kinds[initial.kind]);
  document.body.append(dialog);dialog.showModal();
  const close=()=>{editor.flush();dialog.close();};
  const editor=mount(dialog,initial,{...options,close,open:id=>{close();options.open(id);}});
  dialog.oncancel=e=>{e.preventDefault();close();};
  dialog.onclose=()=>{editor.destroy();dialog.remove();options.done?.();};
  return editor;
}

export function mount(container,initial,api){
  const canvas=initial.kind==="canvas",map=initial.kind==="map";
  const root=el("div","visual-app"),bar=el("div","visual-bar"),stage=el("div","visual-stage");
  const controls=el("div","visual-zoom"),actions=el("div","visual-actions"),message=el("div","visual-hint");
  const surface=svg("svg",{width:"100%",height:"100%","aria-label":kinds[initial.kind]});
  const empty=el("div","visual-empty"),panel=el("div","visual-panel");
  empty.append(el("strong","","Добавьте первую карточку"),el("span","","Выберите заметку или дважды нажмите на фон, чтобы написать текст."));
  stage.tabIndex=0;stage.setAttribute("role","application");stage.setAttribute("aria-label",kinds[initial.kind]);
  message.setAttribute("role","status");
  stage.append(surface,empty,message,controls,panel);root.append(bar,stage,actions);container.replaceChildren(root);
  let doc=structuredClone(initial),selected=new Set(),graph,visible=[],mode="",source,editing,child,frame,closed=false;
  const back=[],forward=[],points=new Map();
  let drag,pinch,view,viewTimer,lastTap;
  const key=canvas&&api.key?"visual-view/"+api.key:null;
  if(key)try{
    const p=JSON.parse(localStorage.getItem(key));
    if(p&&[p.x,p.y,p.k].every(Number.isFinite)&&p.k>=.005&&p.k<=5)view=p;
  }catch{}
  const item=id=>doc.nodes.find(n=>n.id===id)||doc.edges.find(e=>e.id===id);
  const current=()=>item([...selected][0]);
  const startView=()=>fit(layout(doc).nodes,stage.clientWidth,stage.clientHeight,40,1);
  let changedView=false;
  function saveView(){
    clearTimeout(viewTimer);
    if(key&&view&&changedView){localStorage.setItem(key,JSON.stringify(view));changedView=false;}
  }
  function transform(){
    if(!view||!graph)return;
    graph.setAttribute("transform","translate("+view.x+" "+view.y+") scale("+view.k+")");
    scale.textContent=Math.round(100*view.k)+"%";
    stage.style.backgroundPosition=view.x+"px "+view.y+"px";
    stage.style.backgroundSize=clamp(22*view.k,10,60)+"px "+clamp(22*view.k,10,60)+"px";
    if(key&&JSON.stringify(view)!==localStorage.getItem(key)){changedView=true;clearTimeout(viewTimer);viewTimer=setTimeout(saveView,300);}
  }
  function zoom(k,x=stage.clientWidth/2,y=stage.clientHeight/2){
    k=clamp(k,.005,5);
    view={x:x-(x-view.x)*k/view.k,y:y-(y-view.y)*k/view.k,k};transform();
  }
  const scale=button("Сбросить масштаб",()=>zoom(1),"100%");
  controls.append(button("Уменьшить",()=>zoom(view.k/1.2),"−"),scale,button("Увеличить",()=>zoom(view.k*1.2),"+"),
    button("Показать всё",()=>{view=startView();transform();},"Вписать"));
  function render(){
    const s=scene(doc,api,selected);
    visible=s.nodes;graph=s.graph;surface.replaceChildren(graph);
    empty.hidden=!!visible.length||!api.editable;
    if(!view&&stage.clientWidth&&stage.clientHeight)view=startView();
    transform();
  }
  function focus(){stage.focus({preventScroll:true});}
  function select(ids=[]){
    selected=new Set(ids);mode="";source=null;panel.hidden=true;message.textContent="";
    render();toolbar();
  }
  function reveal(id){
    const n=visible.find(n=>n.id===id);
    if(!n||!view)return;
    const x=(n.x+n.w/2)*view.k+view.x,y=(n.y+n.h/2)*view.k+view.y;
    if(x<85||y<55||x>stage.clientWidth-85||y>stage.clientHeight-85){
      view.x+=stage.clientWidth/2-x;view.y+=stage.clientHeight/2-y;transform();
    }
  }
  const snapshot=()=>({doc:structuredClone(doc),ids:[...selected]});
  function publish(before,ids=[...selected]){
    try{
      encode(doc);
      api.change(structuredClone(doc));
      back.push(before);if(back.length>60)back.shift();
      forward.length=0;select(ids);focus();
      if(map)reveal(ids[0]);
    }catch(error){doc=before.doc;select(before.ids);message.textContent=error.message;}
  }
  function change(fn,ids){
    if(!api.editable)return;
    const before=snapshot();
    try{fn();publish(before,ids);}
    catch(error){doc=before.doc;select(before.ids);message.textContent=error.message;}
  }
  function undo(stack,other){
    if(!api.editable||!stack.length)return;
    const s=stack.at(-1);
    api.change(structuredClone(s.doc));
    other.push(snapshot());doc=stack.pop().doc;select(s.ids);focus();
  }
  function panelStart(name){
    panel.replaceChildren(el("strong","",name),button("Закрыть панель",()=>{panel.hidden=true;focus();},"×"));
    panel.hidden=false;
  }
  function input(label,value,accept,multiline=false){
    panelStart(label);
    const field=el(multiline?"textarea":"input");
    field.setAttribute("aria-label",label);field.value=value;field.maxLength=multiline?4000:300;
    function finish(cancel=false){
      if(!editing)return;
      editing=null;panel.hidden=true;focus();
      if(!cancel&&(field.value!==value||label==="Название заметки"))accept(field.value);
    }
    editing=finish;
    panel.querySelector("button").onclick=()=>finish(true);
    field.onkeydown=e=>{
      if(e.isComposing)return;
      if(e.key==="Escape"||(e.key==="Enter"&&!e.shiftKey)){
        e.preventDefault();e.stopPropagation();finish(e.key==="Escape");
      }
    };
    panel.append(field,button("Готово",()=>finish()));field.focus();field.select();
  }
  function rename(n=current()){
    if(!n||!api.editable)return;
    if(n.shape==="drawing")return nested(n);
    if(n.shape==="note")return pickNote(n);
    const prop=n.from?"label":n.shape==="link"?"url":"text";
    input(n.from?"Подпись связи":n.shape==="link"?"Адрес сайта":n.shape==="group"?"Название группы":"Текст узла",
      n[prop]||"",value=>{
        if(prop==="url"&&!/^https?:\/\/\S+$/i.test(value)){message.textContent="Допустим адрес http или https";return;}
        change(()=>{n[prop]=value;if(prop==="url")n.text=value.split("/")[2];});
      },prop==="text");
  }
  function pickNote(n){
    panelStart("Выбрать заметку");
    const q=el("input"),list=el("div","visual-list");
    q.placeholder="Поиск по названию";q.setAttribute("aria-label",q.placeholder);
    const all=api.notes();
    function draw(){
      list.replaceChildren();
      for(const note of all.filter(t=>t.title.toLowerCase().includes(q.value.toLowerCase())).slice(0,100)){
        list.append(button(note.title||"Без названия",()=>{
          if(!api.note(note.id))throw Error("Заметка недоступна");
          if(n)change(()=>{n.note=note.id;});
          else add("note",{note:note.id});
        }));
      }
      if(!list.children.length)list.textContent="Нет подходящих заметок";
    }
    q.oninput=draw;panel.append(q,list);draw();q.focus();
  }
  async function pickImage(){
    panelStart("Изображение");
    panel.append(button("Выбрать файл",async()=>{
      const file=await api.attach();
      if(!closed&&file)add("image",{image:file});
    }));
    for(const f of await api.images())panel.append(button(f.name,()=>add("image",{image:f.target})));
  }
  function noteFrom(n){
    input("Название заметки",n?.text.slice(0,100)||"",title=>{
      if(!title.trim())return;
      const id=api.make(title.trim(),n?.text||"");
      if(n)change(()=>{n.shape="note";n.note=id;n.text="";});
      else add("note",{note:id});
    });
  }
  function nested(n){
    child=popup(n.drawing,{...api,key:null,first:!n.drawing.nodes[0]?.text,
      change:d=>change(()=>{n.drawing=d;}),done:()=>{child=null;focus();}});
  }
  function world(x,y){return {x:(x-view.x)/view.k,y:(y-view.y)/view.k};}
  function add(shape,opts={},place){
    const p=place||world(stage.clientWidth/2,stage.clientHeight/2);
    const n=node("",0,0,shape);
    if(canvas){n.w=236;n.h=132;}
    if(shape==="diamond"){n.w=228;n.h=148;}
    if(shape==="text"&&!canvas)n.h=52;
    n.x=p.x-n.w/2;n.y=p.y-n.h/2;
    if(!place){
      const x=n.x,y=n.y;
      // Try the closest free slot before increasing the radius.
      const free=()=>!doc.nodes.some(a=>a.shape!=="group"&&n.x<a.x+a.w+20&&n.x+n.w+20>a.x&&n.y<a.y+a.h+20&&n.y+n.h+20>a.y);
      for(let r=1;r<=100&&!free();r++){
        const dx=n.w+62,dy=n.h+56;
        const slots=[[r,0],[-r,0],[0,r],[0,-r],[r,r],[-r,r],[r,-r],[-r,-r]];
        for(const [i,j] of slots){n.x=x+i*dx;n.y=y+j*dy;if(free())break;}
      }
    }
    Object.assign(n,opts);
    change(()=>doc.nodes.push(n),[n.id]);
    if(!place&&doc.nodes.length<9){view=startView();transform();}
    else reveal(n.id);
    if(!["image","note"].includes(shape))rename(n);
  }
  function branch(sibling=false){
    const from=current()||doc.nodes[0],parent=sibling&&from.parent?item(from.parent):from;
    const n=node("",0,0);n.parent=parent.id;
    n.color=parent.parent?parent.color:colors[(doc.nodes.filter(a=>a.parent===parent.id).length+1)%colors.length];
    change(()=>{parent.folded=false;doc.nodes.splice(sibling&&from.parent?doc.nodes.indexOf(from)+1:doc.nodes.length,0,n);},[n.id]);
    rename(n);
  }
  function moveBranch(direction){
    const n=current(),peers=doc.nodes.filter(a=>a.parent===n.parent),to=peers[peers.indexOf(n)+direction];
    if(to)change(()=>{
      const i=doc.nodes.indexOf(n),j=doc.nodes.indexOf(to);
      [doc.nodes[i],doc.nodes[j]]=[to,n];
    });
  }
  function expanded(){
    const ids=new Set(selected);
    for(const n of doc.nodes)if(ids.has(n.group))ids.add(n.id);
    return map?descendants(doc,current().id):ids;
  }
  function erase(){
    if(!current()||map&&!current().parent)return;
    const ids=map?expanded():selected;
    if(map&&!confirm("Удалить ветвь? Узлов — "+ids.size+". Действие можно отменить."))return;
    change(()=>remove(doc,ids),[]);
  }
  function copy(){
    if(!current()||current().from||map&&!current().parent)return;
    const ids=expanded(),copies=[];
    change(()=>copies.push(...duplicate(doc,ids)),copies);
  }
  function group(){
    const members=doc.nodes.filter(n=>selected.has(n.id)&&n.shape!=="group");
    if(!members.length)return;
    const b=bounds(members),g=node("Группа",b.x-24,b.y-46,"group");g.w=b.w+48;g.h=b.h+70;
    change(()=>{for(const n of members)n.group=g.id;doc.nodes.unshift(g);},[g.id]);rename(g);
  }
  function options(){
    const n=current();
    panelStart("Действия");
    const act=(name,fn)=>panel.append(button(name,fn));
    if(n&&!n.from){
      const palette=el("div","visual-palette");
      for(const [i,c] of colors.entries()){
        const b=button(["Бирюзовый","Синий","Фиолетовый","Оранжевый","Розовый","Серый"][i],()=>change(()=>{
          for(const row of doc.nodes)if(selected.has(row.id))row.color=c;
        }),"");b.style.background=c;palette.append(b);
      }
      panel.append(palette);
      if(!canvas){
        act("Связать с заметкой",()=>pickNote(n));
        if(n.note)act("Убрать ссылку",()=>change(()=>delete n.note));
      }
      if(map&&n.parent){
        act("Перенести ветвь",()=>connect("parent"));
        act("Выше",()=>moveBranch(-1));act("Ниже",()=>moveBranch(1));
      }
      if(canvas&&n.shape==="text")act("Превратить в заметку",()=>noteFrom(n));
      if(canvas&&n.shape==="group")act("Разгруппировать",erase);
      if(n.group)act("Вынести из группы",()=>change(()=>delete n.group));
      if(!map&&selected.size>1){
        if(canvas)act("Объединить в группу",group);
        for(const [key,name] of [["x","По левому краю"],["y","По верхнему краю"]])
          act(name,()=>change(()=>{for(const row of doc.nodes)if(selected.has(row.id))row[key]=n[key];}));
      }
      if(!map||n.parent)act("Дублировать",copy);
    }else if(n)act(n.line?"Стрелка":"Линия",()=>change(()=>{n.line=!n.line;}));
    if(n&&(!map||n.parent))act(n.from?"Удалить связь":canvas?"Убрать с холста":"Удалить",erase);
    if(!map)act("Выделить рамкой",()=>connect("box"));
    act("Экспорт SVG",()=>exportImage(doc,api));
  }
  function menu(){
    panelStart(canvas?"Добавить карточку":"Добавить фигуру");
    const act=(name,fn)=>panel.append(button(name,fn));
    if(canvas){
      act("Выбрать заметку",()=>pickNote());act("Текст",()=>add("text"));act("Новая заметка",()=>noteFrom());
      act("Изображение",pickImage);act("Ссылка",()=>add("link"));
      for(const type of ["diagram","map"])act(kinds[type],()=>add("drawing",{drawing:create(type)}));
    }else{
      for(const [shape,title] of [["box","Действие"],["diamond","Условие"],["oval","Начало или конец"],["text","Текст"]])
        act(title,()=>add(shape));
    }
  }
  function connect(which){
    panel.hidden=true;mode=which;source=which==="parent"?current()?.id:null;
    message.textContent=which==="parent"?"Выберите нового родителя":which==="box"?"Обведите карточки рамкой":"Выберите начало связи";
    focus();
  }
  function activate(n){
    if(n?.note&&api.note(n.note)){saveView();api.open(n.note);}
    else if(n?.shape==="drawing")nested(n);
    else if(n?.shape==="link"&&n.url)api.copy(n.url);
    else if(n&&api.editable)rename(n);
  }
  function toolbar(){
    bar.replaceChildren();actions.replaceChildren();
    const n=current();
    if(api.editable){
      if(map)bar.append(button("Добавить ветвь",()=>branch(),"+ Ветвь"));
      else bar.append(button("Добавить",menu,"＋"),button("Соединить",()=>connect("edge")));
      const undoBtn=button("Отменить",()=>undo(back,forward),"↶"),redoBtn=button("Повторить",()=>undo(forward,back),"↷");
      undoBtn.disabled=!back.length;redoBtn.disabled=!forward.length;
      bar.append(undoBtn,redoBtn,button("Действия",options,"•••"));
      if(n){
        if(n.shape!=="image")actions.append(button(n.from?"Подпись":n.shape==="note"?"Заменить":"Изменить",()=>rename(n)));
        if(map&&doc.nodes.some(a=>a.parent===n.id))actions.append(button(n.folded?"Развернуть ветвь":"Свернуть",()=>change(()=>{n.folded=!n.folded;})));
        if(selected.size>1&&canvas)actions.append(button("Сгруппировать",group));
        if(!map||n.parent)actions.append(button(n.from?"Удалить связь":canvas?"Убрать с холста":"Удалить",erase));
      }
    }else bar.append(button("Экспорт SVG",()=>exportImage(doc,api)));
    if(n?.note&&api.note(n.note))actions.prepend(button("Открыть заметку",()=>activate(n)));
    if(n?.shape==="link")actions.prepend(button("Скопировать ссылку",()=>activate(n)));
    if(!api.editable&&n?.shape==="drawing")actions.prepend(button("Развернуть",()=>activate(n)));
    if(api.close)bar.append(button("Закрыть редактор",api.close,"Закрыть"));
    actions.hidden=!actions.childElementCount;
  }
  function point(e){
    const r=stage.getBoundingClientRect();
    return {x:e.clientX-r.left,y:e.clientY-r.top};
  }
  function hit(target){
    const g=target.closest("[data-node],[data-edge]");
    return g?.dataset.node||g?.dataset.edge;
  }
  function distance(){
    const [a,b]=points.values();
    return {x:(a.x+b.x)/2,y:(a.y+b.y)/2,d:Math.hypot(a.x-b.x,a.y-b.y)||1};
  }
  function attach(id){
    if(!id||item(id)?.from)return;
    if(!source){
      source=id;selected=new Set([id]);render();message.textContent="Выберите конец связи";return;
    }
    const from=source;
    if(mode==="parent")change(()=>reparent(doc,from,id),[from]);
    else if(from!==id){
      const edge={id:uuid(),from,to:id,label:""};
      change(()=>doc.edges.push(edge),[edge.id]);
    }
  }
  function abort(){
    if(drag?.before)doc=drag.before.doc;
    drag=null;pinch=null;render();
  }
  function paint(){
    if(!frame)frame=requestAnimationFrame(()=>{frame=null;if(!closed)render();});
  }
  surface.onpointerdown=e=>{
    if(e.button!==0||!view)return;
    e.preventDefault();focus();
    const p=point(e),id=hit(e.target);
    points.set(e.pointerId,p);surface.setPointerCapture(e.pointerId);
    if(points.size>1){abort();pinch=distance();return;}
    if(editing){editing();return;}
    if(!panel.hidden){panel.hidden=true;return;}
    if(mode==="edge"||mode==="parent"){if(id)attach(id);else select();return;}
    const resizing=e.target.hasAttribute("data-handle");
    const box=api.editable&&!map&&(mode==="box"||e.shiftKey&&!id);
    if(!box&&id){
      if(e.shiftKey&&!map)select(selected.has(id)?[...selected].filter(k=>k!==id):[...selected,id]);
      else if(!selected.has(id))select([id]);
    }else if(!box)select();
    const move=api.editable&&!map&&id&&!item(id)?.from&&!box;
    drag={p,id,box,move,resizing,view:{...view},start:world(p.x,p.y),before:move?snapshot():null,
      ids:move?expanded():null};
  };
  surface.onpointermove=e=>{
    if(!points.has(e.pointerId))return;
    const p=point(e);points.set(e.pointerId,p);
    if(pinch&&points.size===2){
      const mid=distance();view.x+=mid.x-pinch.x;view.y+=mid.y-pinch.y;
      zoom(view.k*mid.d/pinch.d,mid.x,mid.y);pinch=mid;return;
    }
    if(!drag||points.size>1)return;
    const dx=p.x-drag.p.x,dy=p.y-drag.p.y;
    if(!drag.moved&&Math.hypot(dx,dy)<4)return;
    drag.moved=true;
    if(drag.box){
      const a=drag.start,b=world(p.x,p.y);
      surface.querySelector("[data-box]")?.remove();
      surface.append(svg("rect",{"data-box":"",x:Math.min(p.x,drag.p.x),y:Math.min(p.y,drag.p.y),
        width:Math.abs(dx),height:Math.abs(dy),fill:"#478bdf22",stroke:"#478bdf"}));
      selected=new Set(doc.nodes.filter(n=>n.shape!=="group"&&n.x<=Math.max(a.x,b.x)&&n.y<=Math.max(a.y,b.y)&&
        n.x+n.w>=Math.min(a.x,b.x)&&n.y+n.h>=Math.min(a.y,b.y)).map(n=>n.id));
    }else if(drag.move){
      for(const [i,n] of doc.nodes.entries()){
        const old=drag.before.doc.nodes[i];
        if(drag.resizing){
          if(drag.id===n.id){n.w=clamp(old.w+dx/view.k,100,3900);n.h=clamp(old.h+dy/view.k,50,3900);}
        }else if(drag.ids.has(n.id)){n.x=old.x+dx/view.k;n.y=old.y+dy/view.k;}
      }
      paint();
    }else{view.x=drag.view.x+dx;view.y=drag.view.y+dy;transform();}
  };
  function finishDrag(){
    const d=drag;drag=null;
    if(!d)return;
    if(d.box){select([...selected]);return;}
    if(d.moved){
      if(d.move)publish(d.before);
      lastTap=null;return;
    }
    if(lastTap&&performance.now()-lastTap.time<380&&d.id===lastTap.id&&
        Math.hypot(lastTap.x-d.p.x,lastTap.y-d.p.y)<12){
      lastTap=null;
      if(d.id)activate(item(d.id));else if(canvas&&api.editable)add("text",{},d.start);
    }else lastTap={...d.p,id:d.id,time:performance.now()};
  }
  surface.onpointerup=e=>{
    points.delete(e.pointerId);
    if(pinch){if(!points.size)pinch=null;return;}
    finishDrag();
  };
  surface.onpointercancel=e=>{points.delete(e.pointerId);abort();};
  surface.onwheel=e=>{
    e.preventDefault();
    const p=point(e);zoom(view.k*Math.exp(-e.deltaY*.0018),p.x,p.y);
  };
  root.addEventListener("pointerdown",e=>{
    if(editing&&!panel.contains(e.target)){e.stopPropagation();editing();}
  },true);
  stage.onkeydown=e=>{
    if(e.target!==stage||e.isComposing)return;
    const key=e.key,n=current(),ctrl=e.ctrlKey||e.metaKey;
    if(key==="Escape"&&(mode||!panel.hidden||selected.size))select();
    else if(ctrl&&(e.code==="KeyZ"||e.code==="KeyY")){
      if(e.shiftKey||e.code==="KeyY")undo(forward,back);else undo(back,forward);
    }else if(ctrl&&e.code==="KeyD")copy();
    else if(api.editable&&key==="F2")rename();
    else if(api.editable&&map&&key==="Tab"&&!e.shiftKey)branch();
    else if(api.editable&&key==="Enter"&&map)branch(true);
    else if(key==="Enter"&&n)activate(n);
    else if(key==="Delete"||key==="Backspace")erase();
    else if(key==="+"||key==="=")zoom(view.k*1.2);
    else if(key==="-")zoom(view.k/1.2);
    else if(key.startsWith("Arrow")&&visible.length){
      if(e.shiftKey&&api.editable&&n&&!map&&!n.from){
        const ids=expanded();
        change(()=>{for(const t of doc.nodes)if(ids.has(t.id)){
          t.x+=(key==="ArrowRight"?10:key==="ArrowLeft"?-10:0);
          t.y+=(key==="ArrowDown"?10:key==="ArrowUp"?-10:0);
        }});
      }else{
        const delta=key==="ArrowLeft"||key==="ArrowUp"?-1:1;
        const id=visible[(visible.findIndex(t=>t.id===n?.id)+delta+visible.length)%visible.length].id;
        select([id]);reveal(id);
      }
    }else return;
    e.preventDefault();e.stopPropagation();
  };
  let width=stage.clientWidth,height=stage.clientHeight;
  const observer=new ResizeObserver(()=>{
    const w=stage.clientWidth,h=stage.clientHeight;
    if(!w||!h)return;
    if(!view)render();
    else if(width&&height&&(width!==w||height!==h)){
      view.x+=(w-width)/2;view.y+=(h-height)/2;transform();
    }
    width=w;height=h;
  });
  observer.observe(stage);
  root.addEventListener("visual-drop",e=>{
    if(!api.editable||!canvas||!api.note(e.detail.id))return;
    const p=point(e.detail);add("note",{note:e.detail.id},world(p.x,p.y));
  });
  const flush=()=>{child?.flush();editing?.();finishDrag();saveView();};
  if(!canvas&&doc.nodes.length)selected.add(doc.nodes[0].id);
  select([...selected]);
  if(api.first&&api.editable&&current())rename();
  else if(api.close)focus();
  return {flush,refresh:render,destroy(){
    if(closed)return;
    closed=true;child?.close?.();saveView();observer.disconnect();cancelAnimationFrame(frame);root.remove();
  },close:api.close};
}
