import { iso, time } from "./metadata.js";

import { parseFrontmatter } from "../src/modules/docs/frontmatter";
import { editorMarkdownSupport } from "../src/components/Editor/extensions/markdownConfig";
import { wikiTargets } from "./graph-gateway.js";
import { folderPath } from "./folders.js";

let readNotes = () => [];
let resolveNote = () => null;
let toggle;
let engine;
const encoder = new TextEncoder(), decoder = new TextDecoder();
const tagPattern = /(?:^|\s)#([\p{L}\p{N}_/-]+)/gu;
const metadataCache = new WeakMap();

export function configureDataview(notes, resolve, toggleTask) {
  readNotes = notes;
  resolveNote = resolve;
  toggle = toggleTask;
}

export function notePath(note) {
  const name = (note.title.trim() || "Без названия").replace(/[\\/]/g, "∕") + ".md";
  return [folderPath(note.folderId), name].filter(Boolean).join("/");
}

function metadata(note) {
  if (metadataCache.has(note)) return metadataCache.get(note);
  const frontmatter = parseFrontmatter(note.body);
  const value = frontmatter?.data.tags;
  const tags = new Set(Array.isArray(value) ? value : typeof value==="string" ? value.split(/[,\s]+/) : []);
  const body = frontmatter ? note.body.slice(frontmatter.raw.length) : note.body;
  const excluded = [];
  editorMarkdownSupport.language.parser.parse(body).iterate({ enter(node) {
    if (["FencedCode", "CodeBlock", "InlineCode", "Link", "Image", "WikiLink"].includes(node.name)) {
      excluded.push([node.from, node.to]);
      return false;
    }
  } });
  let range = 0;
  for (const match of body.matchAll(tagPattern)) {
    const position = match.index + match[0].length - match[1].length - 1;
    while (excluded[range]?.[1] <= position) range++;
    if (!excluded[range] || excluded[range][0] > position) tags.add(match[1]);
  }
  const result = { tags: [...tags], links: [...wikiTargets(note.body)] };
  metadataCache.set(note, result);
  return result;
}

export async function runDataviewQuery(_workspace, _document, query) {
  const { instance } = await loadEngine();
  const notes = readNotes().map(note => {
    const { tags, links } = metadata(note);
    return {
      id: note.id, name: note.title.trim() || "Без названия", path: notePath(note), folder: folderPath(note.folderId),
      body: note.body, createdAt: time(note.createdAt)||0, updatedAt: time(note.updatedAt)||0, tags,
      created:iso(note.createdAt), modified:iso(note.updatedAt),
      links: links.map(target => resolveNote(target)?.id).filter(Boolean),
    };
  });
  const bytes = encoder.encode(JSON.stringify({ query, nowMs: Date.now(), tzOffsetMinutes: -new Date().getTimezoneOffset(), notes }));
  const { memory, input_buffer, evaluate_query, output_length } = instance.exports;
  const input = input_buffer(bytes.length);
  new Uint8Array(memory.buffer, input, bytes.length).set(bytes);
  const output = evaluate_query();
  const result = JSON.parse(decoder.decode(new Uint8Array(memory.buffer, output, output_length())));
  if (result.Err !== undefined) throw new Error(result.Err);
  return result.Ok;
}

export function dataviewErrorMessage(error) {
  return error?.message || String(error);
}

export async function toggleTaskInFile(_workspace, target, line) {
  await toggle(target, line);
}

function loadEngine(){
  return engine ??= import("./dataview-binary.js").then(({default:binary})=>
    WebAssembly.instantiate(Uint8Array.from(atob(binary), c=>c.charCodeAt(0))));
}

export async function graphData(notes,active){
  const {instance} = await loadEngine();
  const bytes=encoder.encode(JSON.stringify([notes,active]));
  const {memory,input_buffer,graph,output_length}=instance.exports;
  const input=input_buffer(bytes.length);
  new Uint8Array(memory.buffer,input,bytes.length).set(bytes);
  const output=graph();
  return JSON.parse(decoder.decode(new Uint8Array(memory.buffer,output,output_length())));
}
