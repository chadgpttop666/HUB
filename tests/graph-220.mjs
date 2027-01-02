import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
const folder = new URL("../apps/knowledge/assets/",import.meta.url);
const file = readdirSync(folder).find(name=>/^dataview-binary-.*\.js$/.test(name));
const {default:base64}=await import(new URL(file,folder));
const {instance}=await WebAssembly.instantiate(Buffer.from(base64,"base64"));
const {memory,input_buffer,graph,output_length}=instance.exports;
function snapshot(nodes,focus=null){
  const bytes=Buffer.from(JSON.stringify([nodes,focus]));
  const start=input_buffer(bytes.length);
  new Uint8Array(memory.buffer,start,bytes.length).set(bytes);
  const out=graph();
  return JSON.parse(Buffer.from(memory.buffer,out,output_length()).toString());
}
const notes=Array.from({length:10000},(_,i)=>["id"+i,"тема "+i,"раздел/тема "+i,[]]);
for(let i=0;i<notes.length-1;i++) notes[i][3].push(["id"+(i+1),"тема "+(i+1)]);
notes[0][3].push(["приватная","приватная"]);
const original=snapshot(notes);
assert.equal(original.edges.length,19998);
assert.deepEqual(original.degrees,[1,...Array(9998).fill(2),1]);
notes[5000][1]="новое название";
assert.deepEqual(snapshot(notes,5000),{incoming:[4999],outgoing:[5001]});
const [removed]=notes.splice(5000,1);
assert.equal(snapshot(notes).edges.length,19994);
notes.splice(5000,0,removed);
assert.deepEqual(snapshot(notes),original);
console.log("Граф WASM · 10 000 заметок, 9 999 рёбер, переименование, удаление и восстановление");
