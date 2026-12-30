import {layout,bounds,kinds,uuid} from "./visual-model.js";
const NS="http://www.w3.org/2000/svg";
export function svg(tag,attrs={},text){
  const el=document.createElementNS(NS,tag);
  for(const [key,value] of Object.entries(attrs))el.setAttribute(key,String(value));
  if(text!=null)el.textContent=text;
  return el;
}
export function fit(nodes,w,h,pad=40,max=1.35){
  const b=bounds(nodes);
  const k=Math.max(.005,Math.min(max,(w-2*pad)/b.w,(h-2*pad)/b.h));
  return {x:w/2-(b.x+b.w/2)*k,y:h/2-(b.y+b.h/2)*k,k};
}
function end(a,b){
  const x=a.x+a.w/2,y=a.y+a.h/2,dx=b.x+b.w/2-x,dy=b.y+b.h/2-y;
  const u=Math.abs(dx*2/a.w),v=Math.abs(dy*2/a.h);
  const r=a.shape==="oval"?Math.hypot(u,v):a.shape==="diamond"?u+v:Math.max(u,v);
  return [x+dx/(r||1),y+dy/(r||1)];
}
function wrap(text,width,size,limit){
  const lines=[],count=Math.max(2,Math.floor(width/(size*.61)));
  let rest=text.trim().slice(0,2000);
  while(rest&&lines.length<limit){
    let cut=rest.indexOf("\n");
    if(cut===-1||cut>count){
      cut=Math.min(count,rest.length);
      const gap=rest.lastIndexOf(" ",cut);
      if(gap>count*.45&&rest.length>count)cut=gap;
    }
    lines.push(rest.slice(0,cut));rest=rest.slice(cut).trimStart();
  }
  if(rest&&lines.length)lines[lines.length-1]=lines.at(-1).slice(0,-1)+"…";
  return lines;
}
function label(g,str,x,y,fill,size=15,weight=550,anchor="middle"){
  g.append(svg("text",{x,y,fill,"font-family":"system-ui, sans-serif","font-size":size,"font-weight":weight,"text-anchor":anchor},str));
}
function box(g,n,fill,stroke,weight){
  const {w,h}=n;
  const attrs={fill,stroke,"stroke-width":weight,"stroke-linejoin":"round"};
  g.append(n.shape==="oval"?svg("ellipse",{cx:w/2,cy:h/2,rx:w/2,ry:h/2,...attrs}):
    n.shape==="diamond"?svg("polygon",{points:[w/2,0,w,h/2,w/2,h,0,h/2].join(" "),...attrs}):
    svg("rect",{width:w,height:h,rx:13,...attrs}));
}
export function scene(doc,api,selected=new Set(),output=false){
  const {edges,nodes}=layout(doc),byId=new Map(nodes.map(n=>[n.id,n]));
  const dark=!output&&document.documentElement.dataset.theme==="dark";
  const bg=dark?"#232e38":"#ffffff",ink=dark?"#f3f5f8":"#203144",muted=dark?"#becad6":"#576579";
  const graph=svg("g",{"data-world":""}),id="tip"+uuid();
  const marker=svg("marker",{id,viewBox:"0 0 10 10",refX:9,refY:5,markerWidth:6,markerHeight:6,orient:"auto-start-reverse"});
  marker.append(svg("path",{d:"M0 0L10 5L0 10Z",fill:muted}));
  graph.append(marker);
  function card(n){
    const {w,h,color,shape}=n,chosen=selected.has(n.id),group=shape==="group";
    const g=svg("g",{"data-node":n.id,transform:"translate("+n.x+" "+n.y+")"});
    const linked=n.note&&api.note(n.note);
    const root=doc.kind==="map"&&!n.parent;
    const caption=n.note?(linked?linked.title||"Без названия":"Заметка недоступна"):n.text;
    g.append(svg("title",{},caption));
    const stroke=chosen?(dark?"#f4cd8a":"#085ac3"):color;
    const paper=shape==="text"&&doc.kind==="canvas";
    box(g,n,group?color+"14":root?color:shape==="text"&&!paper?"transparent":bg,shape==="text"&&!paper&&!chosen?"transparent":stroke,chosen?3.5:1.75);
    if(group)label(g,n.text,14,22,ink,14,650,"start");
    else if(shape==="drawing"){
      const inner=scene(n.drawing,api,new Set(),output);
      const p=fit(inner.nodes,w,h-26,12,1);
      inner.graph.setAttribute("pointer-events","none");
      inner.graph.setAttribute("transform","translate("+p.x+" "+p.y+") scale("+p.k+")");
      g.append(inner.graph);label(g,kinds[n.drawing.kind],w/2,h-12,muted,12);
    }else if(shape==="image"){
      label(g,"Изображение",w/2,h/2,muted,13);
      if(!output||api.rasters?.has(n.image)){
        const image=svg("image",{x:5,y:5,width:w-10,height:h-10,preserveAspectRatio:"xMidYMid meet"});
        g.append(image);
        if(output){image.setAttribute("href",api.rasters.get(n.image));image.previousSibling.remove();}
        else api.image(n.image).then(url=>{if(url){image.setAttribute("href",url);image.previousSibling.remove();}}).catch(()=>{});
      }
    }else{
      const isRef=shape==="note",lines=wrap(isRef?caption:n.text||"Без названия",w*(shape==="diamond"?.58:shape==="oval"?.73:.89),15,
        isRef?2:Math.max(1,Math.floor((h-(n.note||shape==="link"?30:12))/(shape==="diamond"?34:20))));
      const top=isRef?26:(h-(lines.length-1)*19)/2+(n.note||shape==="link"?-6:5);
      lines.forEach((s,i)=>label(g,s,isRef?15:w/2,top+i*19,root?"white":ink,15,root||isRef?680:550,isRef?"start":"middle"));
      if(isRef&&linked&&!output){
        const snippet=linked.body.split("\x60\x60\x60hub-visual")[0].replace(/^---\r?\n[\s\S]*?\n---\r?\n/,"").replace(/\s+/g," ");
        wrap(snippet,w-30,13,Math.floor((h-top-19*lines.length-6)/17)).forEach((s,i)=>label(g,s,15,top+6+lines.length*19+i*17,muted,13,400,"start"));
      }else if(!isRef&&(n.note||shape==="link")){
        label(g,wrap(n.note?"↗ "+caption:n.url||"",w-20,12,1)[0],w/2,h-10,root?"white":muted,12);
      }
    }
    if(n.folded)label(g,"+",w-12,18,ink);
    if(chosen&&doc.kind!=="map"&&api.editable)g.append(svg("rect",{x:w-9,y:h-9,width:18,height:18,rx:5,fill:stroke,"data-handle":"resize"}));
    graph.append(g);
  }
  nodes.filter(n=>n.shape==="group").forEach(card);
  for(const e of edges){
    const a=byId.get(e.from),b=byId.get(e.to);
    if(!a||!b)continue;
    const [x,y]=end(a,b),[u,v]=end(b,a),mx=(x+u)/2,my=(y+v)/2;
    const map=doc.kind==="map";
    const d=map?"M"+x+" "+y+"C"+mx+" "+y+" "+mx+" "+v+" "+u+" "+v:"M"+x+" "+y+"L"+u+" "+v;
    const g=svg("g",map?{}:{"data-edge":e.id});
    g.append(svg("path",{d,fill:"none",stroke:"transparent","stroke-width":16}));
    g.append(svg("path",{d,fill:"none",stroke:selected.has(e.id)?"#4395ea":map?b.color:muted,"stroke-width":selected.has(e.id)?4:2,
      "marker-end":e.line?"none":"url(#"+id+")"}));
    if(e.label){
      const size=Math.min(32,e.label.length)*8+16;
      g.append(svg("rect",{x:mx-size/2,y:my-12,width:size,height:24,rx:8,fill:bg}));
      label(g,e.label.slice(0,32),mx,my+4,ink,13);
    }
    graph.append(g);
  }
  nodes.filter(n=>n.shape!=="group").forEach(card);
  return {graph,nodes};
}
export function preview(el,doc,api){
  const {graph,nodes}=scene(doc,api),b=bounds(nodes);
  const root=svg("svg",{viewBox:[b.x-24,b.y-24,b.w+48,b.h+48].join(" "),"aria-label":kinds[doc.kind]});
  root.append(graph);el.replaceChildren(root);
  root.onclick=e=>{
    const n=nodes.find(n=>n.id===e.target.closest("[data-node]")?.dataset.node);
    if(n?.note&&api.note(n.note))api.open(n.note);
  };
}
export async function exportImage(doc,api){
  const rasters=new Map();
  for(const n of doc.nodes.filter(n=>n.shape==="image")){
    const url=await api.image(n.image);
    if(!url)continue;
    const image=new Image();image.src=url;await image.decode();
    const canvas=document.createElement("canvas"),ratio=Math.min(1,1400/Math.max(image.width,image.height));
    canvas.width=Math.max(1,Math.round(image.width*ratio));canvas.height=Math.max(1,Math.round(image.height*ratio));
    canvas.getContext("2d").drawImage(image,0,0,canvas.width,canvas.height);
    rasters.set(n.image,canvas.toDataURL());
  }
  const {graph,nodes}=scene(doc,{...api,rasters},new Set(),true),b=bounds(nodes);
  const root=svg("svg",{viewBox:[b.x-32,b.y-32,b.w+64,b.h+64].join(" "),width:b.w+64,height:b.h+64});
  root.append(svg("rect",{x:b.x-32,y:b.y-32,width:b.w+64,height:b.h+64,fill:"white"}),graph);
  await window.hub.files.save(kinds[doc.kind]+".svg",new Blob([new XMLSerializer().serializeToString(root)],{type:"image/svg+xml"}));
}
