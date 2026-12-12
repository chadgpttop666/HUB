// Compare synthetic records.jsonl directories, never a live profile or a backup archive.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";

function normalize(value) {
  if(Array.isArray(value)) return value.map(normalize);
  if(!value || typeof value!=="object") return value;
  return Object.fromEntries(Object.keys(value).sort().map(key=>[key,normalize(value[key])]));
}
async function inventory(dir) {
  const root=await realpath(dir);
  const rows=new Map();
  const lines=createInterface({input:createReadStream(join(root,"records.jsonl")),crlfDelay:Infinity});
  for await (const line of lines) {
    const [ns,key,value,file]=JSON.parse(line);
    const id=JSON.stringify([ns,key]);
    assert(ns && key && value!==undefined && !rows.has(id),"Повтор или ошибка ключа "+id);
    const hash=createHash("sha256");
    if(file!==undefined) {
      assert(/^[a-zA-Z0-9._-]+$/.test(file));
      const path=await realpath(join(root,file));
      assert.equal(dirname(path),root);
      hash.update("blob:");
      for await (const part of createReadStream(path)) hash.update(part);
    } else hash.update("json:"+JSON.stringify(normalize(value)));
    rows.set(id,hash.digest("hex"));
  }
  assert(rows.size,"Нет записей");
  return rows;
}
const before=await inventory(process.argv[2]);
if(process.argv[3]) {
  const after=await inventory(process.argv[3]);
  const changes=[...new Set([...before.keys(),...after.keys()])].filter(id=>before.get(id)!==after.get(id));
  if(changes.length) {
    console.error("Отличаются ключи",changes.length,changes.slice(0,20));
    process.exitCode=1;
  } else console.log("Совпали все записи и файлы",before.size);
} else console.log(JSON.stringify([...before].sort(),null,2));
