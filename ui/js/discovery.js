// Оболочка хранит только данные сеанса. Встроенное ядро ведёт зашифрованный индекс.
import {core} from "./core.js";
export const labels={books:"Книги",knowledge:"Заметки",repetition:"Повторение",calendar:"Календарь",chronos:"Хронос","nine-lists":"9 списков",statistics:"Статистика",day:"Мой день"};
labels.inbox="Записи · Корзина";
const actions={books:"book",knowledge:"note",repetition:"record",calendar:"event",chronos:"record","nine-lists":"record",statistics:"dashboard"};
const norm=s=>String(s).toLowerCase().replace(/ё/g,"е");
const asText=v=>typeof v==="string"?v:"";
export const ref=(ns,id)=>ns+"/"+id;
const visible=v=>v && !["incubating","archived"].includes(v.list) && !v.hidden && !v.private && !v.deleted && !v.deletedAt && !v.trashedAt && !v.purging && !v.purged && !v.archived && !v.conflict;
export function dateOf(d){
  if(typeof d==="string" && /^\d{4}-\d\d-\d\d$/.test(d))return d;
  if(!d)return "";
  const t=new Date(d);
  return Number.isFinite(+t)?new Date(+t-t.getTimezoneOffset()*60000).toISOString().slice(0,10):"";
}
const sources = {
  knowledge: ["notes", "folders", "trash", "vaults"], books: ["books", "reviews"],
  calendar: ["events"], chronos: ["records"], "nine-lists": ["records"],
  statistics: ["dashboards", "dashboard-cards"], repetition: ["localstorage"],
  hub: ["day/review", "day/goal", "connections", "conflicts"],
};

export function affectsSearch(ns, keys) {
  if (!Object.hasOwn(sources, ns)) return false;
  return !keys?.length || keys.some(key => {
    if (ns === "knowledge" && key === "localstorage/active-vault") return true;
    if (ns === "repetition") return key === "localstorage/tb-records" || key.startsWith("localstorage/tb-record%2Fr-");
    if (ns === "hub" && /^(inbox|deliveries)(\/|$)/.test(key)) return true;
    return sources[ns].some(prefix => key === prefix || key.startsWith(prefix + "/"));
  });
}

const index = new Map(), changedKeys = new Map();
let generation = 0, metadata;
export function clearSearchIndex() {
  generation++;
  metadata = undefined;
  index.clear();
  changedKeys.clear();
}

function invalidate(ns, keys) {
  if (!affectsSearch(ns, keys)) return false;
  generation++;
  // Конфликты и связи могут изменить видимость и метки сразу в нескольких приложениях.
  if (ns === "hub" && (!keys?.length || keys.some(k => /^(conflicts|connections)(\/|$)/.test(k)))) {
    clearSearchIndex();
  } else if (index.has(ns) && ["chronos", "calendar", "nine-lists"].includes(ns) &&
      keys?.length && keys.every(k => /^(records|events)\/[^/]+$/.test(k))) {
    const dirty = changedKeys.get(ns) || new Set();
    for (const key of keys) dirty.add(key);
    changedKeys.set(ns, dirty);
    if (dirty.size > 256) { index.delete(ns); changedKeys.delete(ns); }
  } else {
    index.delete(ns);
    changedKeys.delete(ns);
  }
  return true;
}

export function recordsChanged(namespaces, keys) {
  let refresh = false;
  for (const ns of namespaces) if (invalidate(ns, keys[ns])) refresh = true;
  if (refresh) window.dispatchEvent(new CustomEvent("hub-search-refresh", {detail:{indexed:true}}));
}
window.addEventListener("hub-records-written", ({detail:{ns, keys}}) => recordsChanged([ns], {[ns]:keys}));
window.addEventListener("hub-search-refresh", event => { if (!event.detail?.indexed) clearSearchIndex(); });

function yieldToUI() {
  return globalThis.scheduler?.yield?.() ?? new Promise(resolve => void setTimeout(resolve, 0));
}

const nativeSources = new Set(["chronos","calendar","nine-lists","knowledge","repetition"]);
const alternatives = new WeakMap();
const partial = new WeakSet(), scoped = new WeakSet();
export const ranked = new WeakMap();
export const filtered = rows => partial.has(rows);

// Exact tags and dates can use the native index even without a text term.
// Unsupported forms still fall back to the full source and the JS predicate.
export function candidateQueries(raw, alternate) {
  if (!core.searchCandidates || !raw.trim()) return null;
  const queries = [...new Set([raw,alternate].map(s=>norm(s).trim()))].map(s=>
    s.split(/\s+/).filter(term=>/^#?[а-яa-z0-9._-]{1,80}$/.test(term) || /^@\d{4}(?:-\d\d(?:-\d\d)?)?$/.test(term)).slice(0,8));
  return queries.every(words=>words.length) ? queries : null;
}

export async function collect(enabled,active,items=[],queries=null,scope="",progress=null,query="",alternate=""){
  const all = new Map(), data = {}, staged = new Map(), epoch = generation;
  const current = active;
  active = () => generation === epoch && current();
  let versions = {};
  const narrowed = new Set();
  if (scope) scoped.add(all);
  const groups = core.searchKeys?.();
  const read = (ns, prefix, search) => core.dump(ns, prefix, search, false, groups);
  async function readSource(ns) {
    const prefixes = sources[ns];
    const records = data[ns] = Object.create(null);
    if (ns !== "hub") {
      const known = index.get(ns);
      const dirty = changedKeys.get(ns);
      const rows = known && !dirty ? known : new Map(known);
      staged.set(ns, rows);
      if (known) {
        if (dirty) {
          const keys = [...dirty];
          const { json } = await core.dumpKeys(ns, keys);
          if (!active()) return;
          for (const key of keys) rows.delete(ref(ns, key.split("/")[1]));
          Object.assign(records, json);
        }
        return;
      }
    }
    if (ns==="knowledge") records["localstorage/active-vault"]=await core.get(ns,"localstorage/active-vault");
    const narrow = queries && nativeSources.has(ns);
    if (narrow) {
      narrowed.add(ns);
      partial.add(all);
    }
    await Promise.all(prefixes.map(async prefix => {
      if (ns === "hub" && scope && scope !== "day" && prefix.startsWith("day/")) return;
      if (narrow && prefix === prefixes[0]) {
        const json = data.hub;
        const base = "connections/" + ns + "/";
        const linked = Object.keys(json).filter(k=>k.startsWith(base) && json[k]?.tags?.length)
          .map(k=>ns === "repetition" ? k.slice(base.length) : prefix + "/" + k.slice(base.length));
        const hits = await core.searchCandidates(ns,queries,linked);
        if (active()) Object.assign(records,hits);
        return;
      }
      const editable = ns === "hub" && prefix === "connections";
      const { json, basis } = await read(ns, prefix, !editable);
      if (!active()) return;
      if (editable) versions = basis || {};
      Object.assign(records, json);
    }));
  }
  // Check visibility and link versions before publishing any source.
  await readSource("hub");
  if (!active()) return all;
  // Перед повторным использованием сверяем версии редактируемых связей и
  // список конфликтов, даже если уведомление из другого окна ещё не пришло.
  const signature = JSON.stringify([versions, Object.entries(data.hub).filter(([k]) => /^(connections|conflicts)\//.test(k))]);
  if (index.size && metadata !== signature) {
    clearSearchIndex();
    return collect(enabled, current, items, queries, scope, progress, query, alternate);
  }
  metadata = signature;
  const conflicts=new Set(Object.entries(data.hub||{}).filter(([k])=>k.startsWith("conflicts/")).map(([,v])=>ref(v?.ns,v?.key)));
  function add(ns,id,v,title,text,origin,ex={}){
    const owner = ns === "day" || ns === "inbox" ? "hub" : ns;
    if (!id || !visible(v) || !asText(title).trim() || conflicts.has(ref(owner, origin))) return;
    const key = ref(ns, id), linkKey = "connections/" + key;
    const linkConflict = conflicts.has(ref("hub", linkKey));
    const props = linkConflict ? undefined : data.hub[linkKey];
    const tags=[...(Array.isArray(v.tags)?v.tags:[]),...(Array.isArray(v.topics)?v.topics:[]),...(Array.isArray(props?.tags)?props.tags:[])].filter(x=>typeof x==="string");
    let links = Array.isArray(props?.links) ? new Set(props.links) : null;
    if(v.sourceBookId||v.bookId)(links ??= new Set()).add(ref("books",v.sourceBookId||v.bookId));
    if(v.knowledgeNoteId)(links ??= new Set()).add(ref("knowledge",v.knowledgeNoteId));
    // Local date conversion is needed only for a date query or visible results.
    const date=v.date||v.finished||v.startedAt||v.updatedAt||v.updated||v.created||v.createdAt||v.started;
    const target = staged.get(ns) || all;
    target.set(key,{ns,id,key,title:title.trim().slice(0,180),date,tags,links,props,linkConflict,basis:versions[linkKey],
      text:norm([title,asText(text),asText(v.author),...tags].join(" ")),action:{open:actions[ns],id:ns==="chronos"&&"r-"+v.id===id?v.id:id,...ex}});
  }
  if (!scope || scope === "inbox") for (const item of items) add("inbox",item.id,item,item.text,"","inbox/"+item.id);
  async function processSource(ns) {
    let scanned = 0;
    const json = data[ns];
    let vault;
    if (ns==="knowledge") {
      const available = id => !json["trash/"+id] && !conflicts.has("knowledge/trash/"+id) &&
        !conflicts.has("knowledge/vaults/"+id) && (visible(json["vaults/"+id]) || (id==="default" && !json["vaults/default"]));
      vault=[json["localstorage/active-vault"],"default",...Object.keys(json).filter(k=>k.startsWith("vaults/")).sort().map(k=>k.slice(7))]
        .find(id=>id && available(id));
    }
    for (const path in json) {
      if (++scanned % 1000 === 0) {
        await yieldToUI();
        if (!active()) return new Map();
      }
      const v = json[path];
      if(!visible(v))continue;
      const [prefix,id,tail,sub]=path.split("/");
      if(ns==="knowledge"){
        if (prefix !== "notes" || !id || (v.vaultId||"default")!==vault || json["trash/"+id] || json["trash/"+v.vaultId] ||
            conflicts.has("knowledge/trash/"+id) || conflicts.has("knowledge/trash/"+v.vaultId)) continue;
        if (v.vaultId && (conflicts.has("knowledge/vaults/"+v.vaultId) ||
            ((v.vaultId !== "default" || json["vaults/default"]) && !visible(json["vaults/"+v.vaultId])))) continue;
        let folder=v.folderId;
        const seen=new Set();
        while (folder && !seen.has(folder) && visible(json["folders/"+folder]) && (json["folders/"+folder].vaultId||"default")===vault && !json["trash/"+folder] &&
            !conflicts.has("knowledge/folders/"+folder) && !conflicts.has("knowledge/trash/"+folder)) {
          seen.add(folder);folder=json["folders/"+folder].parent;
        }
        if(!folder)add(ns,id,v,v.title||"Без названия",v.body,path);
      }else if(ns==="hub"){
        if(prefix==="day"&&id==="goal"&&sub&&v.title)add("day",tail+"/"+sub,{...v,date:tail},v.title,"",path,{mode:"goals"});
        if(path==="day/review/"+tail+"/reflection" && asText(v.text))add("day",tail,{...v,date:tail},v.text,"",path);
      }else if(ns==="books"){
        if(prefix!=="books"||tail)continue;
        const review=json["reviews/"+id];
        const body=visible(review)&&!conflicts.has("books/reviews/"+id)?[review.intro,review.body].join(" "):"";
        add(ns,id,v,v.title,[v.note,v.description,body].join(" "),path);
      }else if(ns==="statistics"&&tail)add(ns,id+"/"+tail,v,v.title,"",path,{panel:id,card:tail});
      else if(!tail)add(ns,id,v,v.title||v.text||v.name,v.note||v.description||v.review,path);
    }
  }
  async function processRepetition() {
    let scanned = 0;
    const json = data.repetition;
    function unpack(value){
      if(typeof value!=="string")return value;
      try{return JSON.parse(value);}catch{return null;}
    }
    const legacy=unpack(json["localstorage/tb-records"]);
    const byId=new Map();
    if(Array.isArray(legacy))legacy.forEach((v,i)=>{
      const id=String(v?.id||("legacy-"+i));
      const key = "localstorage/tb-record%2Fr-" + encodeURIComponent(encodeURIComponent(id));
      if (!conflicts.has(ref("repetition", key))) byId.set(key, {v,id,path:"localstorage/tb-records"});
    });
    for(const [path,value] of Object.entries(json)){
      if(!path.startsWith("localstorage/tb-record%2Fr-"))continue;
      const item=unpack(value);
      byId.delete(path);
      if (visible(item) && item.record?.id && path === "localstorage/tb-record%2Fr-" + encodeURIComponent(encodeURIComponent(item.record.id))) {
        byId.set(path, { v: item.record, id: item.record.id, path });
      }
    }
    for (const {v,id,path} of byId.values()) {
      if (++scanned % 1000 === 0) {
        await yieldToUI();
        if (!active()) return new Map();
      }
      if(v)add("repetition",id,v,v.title,[v.body,v.text,v.description,...(Array.isArray(v.questions)?v.questions.flatMap(q=>[q?.q,q?.a]):[])].filter(Boolean).join(" "),path);
    }
  }
  // Keep the preview separate from the complete index and link graph.
  // Never publish a partial namespace (e.g. notes before trash and folders).
  const preview = new Map();
  function publish(rows) {
    if (!progress || !active()) return;
    const before = preview.size;
    for (const row of find(rows, progress.query)) preview.set(row.key, row);
    if (preview.size !== before) {
      const snapshot = new Map(preview);
      partial.add(snapshot);
      progress.update(snapshot);
    }
  }
  await processSource("hub");
  if (!active()) return new Map();
  publish(all);
  await Promise.all(Object.keys(sources).map(async ns => {
    if (ns === "hub" || (scope && ns !== scope) || !enabled(ns)) return;
    // In browser mode each storage read runs synchronously. Yield between
    // namespaces. Native commands already run on separate workers.
    if (groups && !index.has(ns)) await yieldToUI();
    if (!active()) return;
    await readSource(ns);
    if (!active()) return;
    if (ns === "repetition") await processRepetition();
    else await processSource(ns);
    delete data[ns];
    if (active()) publish(staged.get(ns));
  }));
  if(!active())return new Map();
  // Обратные связи принадлежат конкретной выдаче. В индексе храним только прямые.
  for (const ns of Object.keys(sources)) {
    const rows = staged.get(ns);
    if (!rows) { if (!scope || ns === scope) index.delete(ns); continue; }
    if (!narrowed.has(ns)) index.set(ns, rows);
    changedKeys.delete(ns);
    for (const [key, row] of rows) all.set(key, row);
  }
  if(core.rankSearch&&all.size){
    const rows=[...all.values()];
    const q=norm(query.trim());
    const filter=q ? {alternate:norm(alternate),fields:rows.map(r=>[r.text,r.tags,dateOf(r.date)])} : null;
    const [order,reverse,other]=await core.rankSearch(q,rows.map(r=>[r.key,r.title,q?[]:[...(r.links||[])]]),filter);
    if(!active())return new Map();
    const result=new Map(order.map(i=>[rows[i].key,rows[i]]));
    const cloned=new Set();
    for(const [to,from] of reverse){
      const key=rows[to].key;
      if(!cloned.has(key)){
        result.set(key,{...rows[to],links:new Set(rows[to].links)});
        cloned.add(key);
      }
      result.get(key).links.add(rows[from].key);
    }
    if(q) alternatives.set(result,{query:filter.alternate,rows:other.map(i=>rows[i])});
    if(q||partial.has(all))partial.add(result);
    if(scoped.has(all))scoped.add(result);
    ranked.set(result,q);
    return result;
  }
  const cloned = new Set();
  for (const row of all.values()) {
    if (!row.links) continue;
    for (const target of row.links) {
      let other = all.get(target);
      if (!other || other.links?.has(row.key)) continue;
      if (!cloned.has(target)) {
        other = {...other, links:new Set(other.links)};
        all.set(target, other);
        cloned.add(target);
      }
      other.links.add(row.key);
    }
  }
  return all;
}

export function* find(all, q, source = "") {
  const normalized=norm(q).trim(), alternative=alternatives.get(all);
  if (ranked.get(all)===normalized || alternative?.query===normalized) {
    const rows = ranked.get(all)===normalized ? all.values() : alternative.rows;
    for (const row of rows) if (!source || row.ns===source) yield row;
    return;
  }
  const terms = normalized.split(/\s+/);
  for (const row of all.values()) {
    if (source && row.ns !== source) continue;
    if (terms.every(term => {
      if (term.startsWith("#")) return row.tags.some(x => norm(x).replace(/^#/, "") === term.slice(1));
      if (term.startsWith("@")) return dateOf(row.date).startsWith(term.slice(1));
      return row.text.includes(term);
    })) yield row;
  }
}
export function visit(r,ctx){
  if(!ctx.active())return;
  if(r.ns==="inbox")ctx.openItem(r.id);else if(r.ns==="day")ctx.day(r.id,r.action.mode||"review");else ctx.openApp(r.ns,r.action,"app.open");
}
export async function openLinks(row,all,ctx) {
  if (!partial.has(all) && !scoped.has(all)) return connections(row,all,ctx);
  // Reverse links and lookup need records outside the current query.
  try {
    await ctx.ready();
    if (!ctx.active()) return;
    const complete = await collect(ctx.enabled,ctx.active,ctx.items());
    if (!ctx.active()) return;
    const latest = complete.get(row.key);
    if (latest && !latest.linkConflict) return connections(latest,complete,ctx);
    ctx.toast("Запись изменилась. Повторите поиск.");
  } catch {
    if (ctx.active()) ctx.toast("Не удалось прочитать связи");
  }
}

export function connections(row,all,ctx){
  if(!ctx.active())return;
  const dlg=document.createElement("dialog");
  dlg.className="hub-dialog";
  dlg.innerHTML='<form class="discovery-form"><h2 class="hub-dialog__title"></h2><label>Общие метки через запятую<input class="hub-input" maxlength="300" name="tags"></label><label>Связать с записью<input class="hub-input" name="lookup" autocomplete="off" placeholder="Поиск по названию"></label><div data-match></div><div data-linked></div><p role="status"></p><div class="hub-dialog__actions"><button type="button" class="hub-btn" data-cancel>Закрыть</button><button type="submit" class="hub-btn hub-btn--primary">Сохранить</button></div></form>';
  const form=dlg.querySelector("form"), {tags,lookup}=form.elements;
  const links = new Set(Array.isArray(row.props?.links) ? row.props.links : []);
  const incoming = [...(row.links || [])].filter(key => !links.has(key) || all.get(key)?.props?.links?.includes(row.key));
  dlg.querySelector("h2").textContent=row.title;
  tags.value = Array.isArray(row.props?.tags) ? row.props.tags.join(", ") : "";
  function draw(){
    const area=dlg.querySelector("[data-linked]"),matches=dlg.querySelector("[data-match]");
    area.replaceChildren();matches.replaceChildren();
    function button(container,text,fn){
      const b=document.createElement("button");b.type="button";b.className="hub-btn hub-btn--quiet";b.textContent=text;b.onclick=fn;container.append(b);
    }
    const shown = new Set([...links, ...incoming]);
    for(const k of shown){
      if (!all.has(k)) continue;
      const x=all.get(k), line=document.createElement("div");
      area.append(line);
      button(line,labels[x.ns]+" · "+x.title,()=>{dlg.close();visit(x,ctx);});
      if(links.has(k))button(line,"Убрать",()=>{links.delete(k);draw();});
    }
    if (!lookup.value.trim()) return;
    for (const x of find(all, lookup.value)) {
      if (x.key === row.key || shown.has(x.key)) continue;
      button(matches, "+ "+labels[x.ns]+" · "+x.title, () => { links.add(x.key); lookup.value=""; draw(); });
      if (matches.childElementCount === 8) break;
    }
  }
  lookup.oninput = draw;
  draw();
  const submit = form.querySelector('[type="submit"]');
  form.onsubmit = async event => {
    event.preventDefault();
    if (!ctx.active() || submit.disabled) return;
    submit.disabled = true;
    try {
      const key = "connections/" + row.key;
      const {json, basis} = await core.dumpKeys("hub", [key]);
      if (!ctx.active() || !dlg.open) return;
      const expected = row.basis || {}, current = basis?.[key] || {};
      if (row.linkConflict || JSON.stringify(json[key] ?? null) !== JSON.stringify(row.props ?? null) ||
          Object.keys(current).length !== Object.keys(expected).length ||
          Object.keys(expected).some(id => expected[id] !== current[id])) {
        clearSearchIndex();
        throw Error("Связи изменились. Откройте запись заново.");
      }
      await core.set("hub", key, {
        links: [...links],
        tags: [...new Set(tags.value.split(",").map(s => s.trim().replace(/^#/, "")).filter(Boolean))],
      }, expected);
      dlg.close();
    } catch (error) {
      dlg.querySelector("[role=status]").textContent = error.message || String(error);
    } finally { submit.disabled = false; }
  };
  dlg.querySelector("[data-cancel]").onclick=()=>dlg.close();
  dlg.onclose=()=>dlg.remove();document.body.append(dlg);dlg.showModal();
}
