// Воспроизводимый набор для изолированных профилей. Не подключается к пользовательской базе.
import { mkdir, open, statfs } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const time = i => Date.UTC(2021, 0, 1, 12) + (i * 197 % 1826) * 86400000;
const day = i => new Date(time(i)).toISOString().slice(0, 10);
/** @param {number} count Число карточек в одном массиве формата Повторения. */
export function cards(count, questions = false) {
  return Array.from({length: count}, (_, i) => ({
    id: "i" + i, title: "Занятие " + String(i).padStart(5, "0"), updated: day(i),
    topics: ["История" + i % 25, "Тема" + i % 75], questions: questions ? [{id:"q"+i,q:"Вопрос "+i,a:"Ответ "+i}] : []
  }));
}

/** @returns {Generator<[string,string,object]>} Пространство, ключ и значение Hub API. */
export function* fixture(full = false) {
  const scale = full ? 1 : 100;
  yield ["statistics", "dashboards/rc", {v:1,id:"rc",title:"Контрольная панель",period:"week"}];
  yield ["repetition", "localstorage/tb-records", cards(10000 / scale, true)];
  yield ["repetition", "localstorage/tb-meta", {version:2, inboxMarked:true}];
  for (let i=0; i<50000/scale; i++) {
    const id = "s" + i, at = time(i), date = day(i);
    yield ["chronos", "records/r-" + id, {id, name:"Урок " + i%12, startedAt:at, endedAt:at+600000}];
    if (i<10000/scale) {
      yield ["knowledge", "notes/" + id, {id, title:"Запись " + i, body:"Материал " + i, vaultId:"default", folderId:null, createdAt:at, updatedAt:at}];
      yield ["calendar", "events/" + id, {id, title:"Встреча " + i, date, time:"12:00", endTime:"12:30"}];
    }
    if (i<5000/scale) yield ["nine-lists", "records/" + id, {id,...(i%2 ? {list:"backlog"} : {list:"done",completedAt:new Date(at).toISOString()}),text:"Задача " + i,tags:[],created:new Date(at).toISOString()}];
    if (i<1000/scale) yield ["books", "books/" + id, {id,title:"Книга " + i,author:"Автор " + i%40, status:"reading",started:date}];
  }
}

async function generate(dir, full, mb) {
  if (!Number.isInteger(mb) || mb < 0 || mb > 5120) throw Error("Допустимо от 0 до 5120 МиБ");
  await mkdir(dir); // только новый каталог
  const space = await statfs(dir);
  if (space.bavail * space.bsize < (mb + 128)*1048576) throw Error("Недостаточно места для профиля с запасом 128 МиБ");
  const file = await open(join(dir,"records.jsonl"),"wx");
  try {
    let batch = "";
    for (const row of fixture(full)) {
      batch += JSON.stringify(row) + "\n";
      if (batch.length > 65536) { await file.writeFile(batch); batch = ""; }
    }
    await file.writeFile(batch);
    // Файлы идут отдельно от JSON, как двоичные записи Hub API.
    for (let i=0; i<mb; i+=32) {
      const index=i/32, id="t"+index, name=id+".bin", base="s0/"+id;
      const blob = await open(join(dir,name),"wx");
      try {
        for(let j=i; j<Math.min(mb,i+32); j++) await blob.writeFile(Buffer.alloc(1048576,j%251));
      } finally { await blob.close(); }
      await file.writeFile(JSON.stringify(["books","materials/"+base,{id,files:[name]}])+"\n");
      await file.writeFile(JSON.stringify(["books","material-files/"+base+"/0",null,name])+"\n");
    }
  } finally { await file.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await generate(process.argv[2] || "hub-fixture", process.argv.includes("--full"),
    Number(process.argv.find(arg=>arg.startsWith("--mb="))?.slice(5) ?? 0));
}
