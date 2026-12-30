import {StateField} from "@codemirror/state";
import {Decoration,EditorView,WidgetType} from "@codemirror/view";
import {blocks,encode,create,kinds,remap,board} from "./visual-model.js";

let modal,canvas,version=0,documentView;
export function flushVisual(){modal?.flush();canvas?.flush();}
export function refreshVisual(){canvas?.refresh();}
export function releaseVisual(){
  version++;
  modal?.close();modal=null;
  canvas?.destroy();canvas=null;documentView=null;
}
function replace(editor,block,data,api){
  if(!api.active()||editor.state.readOnly||editor.state.sliceDoc(block.from,block.to)!==block.raw)
    throw Error("Блок изменился. Откройте актуальную версию.");
  const raw=encode(data);
  if(raw===block.raw)return;
  editor.dispatch({changes:{from:block.from,to:block.to,insert:raw},userEvent:"input.visual"});
  block.raw=raw;block.to=block.from+raw.length;block.data=data;
}
export async function showBoard(editor,api){
  releaseVisual();
  const ticket=version,box=document.getElementById("visual-board");
  const block=board(editor.state.doc.toString());
  box.hidden=!block;
  document.getElementById("editor").hidden=!!block;
  document.getElementById("note").toggleAttribute("data-board",!!block);
  if(!block)return;
  documentView=editor;
  try{
    const {mount}=await import("./visual-editor.js");
    if(ticket!==version||!api.active())return;
    canvas=mount(box,block.data,{...api,editable:!editor.state.readOnly,
      change:d=>replace(editor,block,d,api)});
  }catch(error){
    box.hidden=true;document.getElementById("editor").hidden=false;
    window.HubUI.toast("Не удалось открыть холст. Исходный текст сохранён.",{tone:"warning"});
  }
}
async function expand(editor,api,index,editable,first=false){
  const {popup}=await import("./visual-editor.js");
  if(!api.active()||modal||documentView===editor)return;
  const block=blocks(editor.state.doc.toString())[index];
  if(!block)return;
  const top=editor.scrollDOM.scrollTop;
  const {anchor,head}=editor.state.selection.main;
  const next=block.to;
  modal=popup(block.data,{...api,editable:editable&&!editor.state.readOnly,first,
    change:d=>replace(editor,block,d,api),
    done(){
      modal=null;
      if(!api.active())return;
      const pos=x=>x>=next?x+block.to-next:x>block.from?block.to:x;
      editor.dispatch({selection:{anchor:pos(anchor),head:pos(head)}});
      editor.focus();editor.scrollDOM.scrollTop=top;
      api.save();
    }});
}
export function insertVisual(editor,api,kind){
  if(!editor||editor.state.readOnly||documentView===editor)return;
  const state=editor.state,from=state.selection.main.from;
  const body=state.doc.toString(),yaml=/^---\n[\s\S]*?\n---(?:\n|$)/.exec(body);
  if(yaml&&from<yaml[0].length||blocks(body).some(b=>from>b.from&&from<b.to))throw Error("Поместите курсор в текст заметки");
  const raw=encode(create(kind)),gap=from&&body[from-1]!=="\n"?"\n\n":"";
  const insert=gap+raw+"\n\n";
  editor.dispatch({changes:{from,insert},selection:{anchor:from+insert.length},userEvent:"input.visual",scrollIntoView:true});
  const index=blocks(editor.state.doc.toString()).findIndex(b=>b.from===from+gap.length);
  if(index<0)throw Error("Не удалось вставить блок");
  return expand(editor,api,index,true,true);
}
class Preview extends WidgetType {
  constructor(block,index,api,readOnly){
    super();Object.assign(this,{block,index,api,readOnly});
  }
  eq(other){return other.block.raw===this.block.raw&&other.index===this.index&&other.readOnly===this.readOnly;}
  toDOM(editor){
    const wrapper=document.createElement("section"),drawing=document.createElement("div"),bar=document.createElement("div");
    wrapper.className="visual-preview";wrapper.contentEditable="false";
    const caption=document.createElement("strong");caption.textContent=kinds[this.block.data.kind];
    bar.append(caption);
    for(const editable of this.readOnly?[false]:[false,true]){
      const b=document.createElement("button");b.type="button";b.textContent=editable?"Изменить":"Развернуть";
      b.onclick=()=>expand(editor,this.api,this.index,editable).catch(e=>window.HubUI.toast(e.message));
      bar.append(b);
    }
    wrapper.append(bar,drawing);
    import("./visual-scene.js").then(({preview})=>{
      if(wrapper.isConnected)preview(drawing,this.block.data,this.api);
    }).catch(()=>{drawing.textContent="Предпросмотр недоступен";});
    return wrapper;
  }
  ignoreEvent(){return true;}
}
export function visualBlocks(api){
  function decorate(state){
    const body=state.doc.toString();
    if(!body.includes("hub-visual")||board(body))return Decoration.none;
    return Decoration.set(blocks(body).map((b,i)=>Decoration.replace({
      widget:new Preview(b,i,api,state.readOnly),block:true,inclusive:false,
    }).range(b.from,b.to)));
  }
  const field=StateField.define({create:decorate,
    update:(value,tr)=>tr.docChanged||tr.reconfigured?decorate(tr.state):value,
    provide:f=>[EditorView.decorations.from(f),EditorView.atomicRanges.of(v=>v.state.field(f))]});
  return [field,EditorView.clipboardInputFilter.of(text=>remap(text,new Map(),new Map(),true))];
}
