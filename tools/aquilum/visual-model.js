// One self-contained fenced Markdown block per drawing. No HTML payload.
export const kinds={map:"Майнд-карта",diagram:"Схема",canvas:"Холст"};
export const colors=["#25867c","#5272c4","#8457b3","#bb6741","#a04465","#60737e"];
export const uuid=()=>crypto.randomUUID();
export function node(text,x,y,shape="box"){
  return {id:uuid(),text,x,y,w:180,h:84,shape,color:colors[0]};
}
export function create(kind,text=""){
  const root=node(text,0,0,kind==="diagram"?"oval":"box");
  return {v:1,id:uuid(),kind,nodes:kind==="canvas"?[]:[root],edges:[]};
}
const safeId=s=>typeof s==="string"&&/^[\w.-]{1,128}$/.test(s);
const coordinate=n=>Number.isFinite(n)&&Math.abs(n)<1e7;
function validate(doc,depth=0){
  if(!doc||depth>1||doc.v!==1||!Object.hasOwn(kinds,doc.kind)||!safeId(doc.id)||
    !Array.isArray(doc.nodes)||!Array.isArray(doc.edges)||doc.nodes.length>4000||doc.edges.length>12000)return false;
  const ids=new Map();
  for(const n of doc.nodes){
    if(!n||!safeId(n.id)||ids.has(n.id)||typeof n.text!=="string"||
      ![n.x,n.y,n.w,n.h].every(coordinate)||n.w<40||n.h<24||n.w>4000||n.h>4000||
      !["box","oval","diamond","text","note","image","link","group","drawing"].includes(n.shape)||
      !colors.includes(n.color)||n.note!=null&&!safeId(n.note)||n.url!=null&&typeof n.url!=="string"||
      n.image!=null&&typeof n.image!=="string"||n.shape==="drawing"&&(!validate(n.drawing,depth+1)||n.drawing.kind==="canvas"))return false;
    ids.set(n.id,n);
  }
  const lines=new Set();
  for(const e of doc.edges){
    if(!e||!safeId(e.id)||lines.has(e.id)||ids.has(e.id)||!ids.has(e.from)||!ids.has(e.to)||e.from===e.to||typeof e.label!=="string")return false;
    lines.add(e.id);
  }
  if(doc.nodes.some(n=>n.group!=null&&(n.shape==="group"||ids.get(n.group)?.shape!=="group")))return false;
  if(doc.kind==="map"){
    if(doc.nodes.filter(n=>!n.parent).length!==1)return false;
    for(const n of doc.nodes){
      let p=n;
      for(let i=0;p.parent;i++){
        p=ids.get(p.parent);
        if(!p||i>256)return false;
      }
    }
  }
  return true;
}
export function encode(doc){
  if(!validate(doc))throw Error("Проверьте размер документа и связи между узлами");
  const json=JSON.stringify(doc).replaceAll("\x60","\\u0060").replaceAll("<","\\u003c");
  if(json.length>4000000)throw Error("Блок превышает допустимый размер");
  return "\x60\x60\x60hub-visual "+kinds[doc.kind]+"\n"+json+"\n\x60\x60\x60";
}
export function blocks(body){
  const found=[];
  if(!body?.includes("hub-visual"))return found;
  for(const m of body.matchAll(/^\x60{3}hub-visual[^\r\n]*\r?\n([^\r\n]+)\r?\n\x60{3}[ \t]*$/gm)){
    if(m[1].length>4000000)continue;
    try{
      const data=JSON.parse(m[1]);
      if(validate(data))found.push({data,from:m.index,to:m.index+m[0].length,raw:m[0]});
    }catch{ /* Keep the original Markdown readable, including unknown versions. */ }
  }
  return found;
}
export function board(body){
  if(!body?.includes("hub-visual Холст"))return null;
  const [b]=blocks(body);
  if(b?.data.kind!=="canvas"||body.slice(b.to).trim())return null;
  const before=body.slice(0,b.from).trim();
  return !before||/^---\r?\n(?:(?!---[ \t]*\r?\n)[^\r\n]*\r?\n)*---$/.test(before)?b:null;
}
export function remap(body,ids,assets=new Map(),copy=false){
  for(const b of blocks(body).reverse()){
    let changed=false;
    function apply(d){
      if(copy){d.id=uuid();changed=true;}
      for(const n of d.nodes){
        if(ids.has(n.note)&&ids.get(n.note)!==n.note){n.note=ids.get(n.note);changed=true;}
        if(assets.has(n.image)){n.image=assets.get(n.image);changed=true;}
        if(n.shape==="drawing")apply(n.drawing);
      }
    }
    apply(b.data);
    if(changed)body=body.slice(0,b.from)+encode(b.data)+body.slice(b.to);
  }
  return body;
}
export function descendants(doc,id){
  const set=new Set([id]);
  for(const p of set)for(const n of doc.nodes)if(n.parent===p)set.add(n.id);
  return set;
}
export function reparent(doc,id,parent){
  const n=doc.nodes.find(n=>n.id===id),target=doc.nodes.find(n=>n.id===parent);
  if(!n?.parent||!target||descendants(doc,id).has(parent))throw Error("Нельзя перенести ветвь в саму себя");
  n.parent=parent;target.folded=false;
}
export function layout(doc){
  if(doc.kind!=="map")return {nodes:doc.nodes,edges:doc.edges};
  const children=new Map(),nodes=[],edges=[];
  for(const n of doc.nodes){
    if(!children.has(n.parent))children.set(n.parent,[]);
    children.get(n.parent).push(n);
  }
  let y=0;
  function branch(n,x){
    const row={...n,x};
    row.h=Math.max(n.h,40+Math.ceil(n.text.length/17)*20);
    const list=n.folded?[]:children.get(n.id)||[];
    nodes.push(row);
    if(n.parent)edges.push({from:n.parent,to:n.id,id:"branch-"+n.id,label:"",line:true});
    const top=y;
    for(const child of list)branch(child,x+row.w+78);
    y=Math.max(top+row.h+30,y);
    row.y=top+(y-top-30-row.h)/2;
  }
  branch(doc.nodes.find(n=>!n.parent),0);
  return {nodes,edges};
}
export function bounds(nodes){
  if(!nodes.length)return {x:0,y:0,w:1,h:1};
  const x=Math.min(...nodes.map(n=>n.x)),y=Math.min(...nodes.map(n=>n.y));
  return {x,y,w:Math.max(...nodes.map(n=>n.x+n.w))-x,h:Math.max(...nodes.map(n=>n.y+n.h))-y};
}
export function remove(doc,ids){
  doc.nodes=doc.nodes.filter(n=>!ids.has(n.id));
  for(const n of doc.nodes)if(ids.has(n.group))delete n.group;
  doc.edges=doc.edges.filter(e=>!ids.has(e.id)&&!ids.has(e.from)&&!ids.has(e.to));
}
export function duplicate(doc,ids){
  const copies=new Map(),selected=[];
  for(const n of [...doc.nodes]){
    if(!ids.has(n.id))continue;
    const c=structuredClone(n);
    c.id=uuid();c.x+=30;c.y+=30;
    if(c.drawing)c.drawing.id=uuid();
    copies.set(n.id,c.id);selected.push(c);
  }
  for(const n of selected){
    if(copies.has(n.parent))n.parent=copies.get(n.parent);
    if(copies.has(n.group))n.group=copies.get(n.group);
    doc.nodes.push(n);
  }
  for(const e of [...doc.edges])if(copies.has(e.from)&&copies.has(e.to))
    doc.edges.push({...e,id:uuid(),from:copies.get(e.from),to:copies.get(e.to)});
  return selected.map(n=>n.id);
}
