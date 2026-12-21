// Take the entries synchronously, while the browser still grants access to the drop.
const markdown = /\.(md|markdown|txt)$/i;
const limit = 64 * 1024 * 1024;
const tooMany = () => new Error("Выберите до 4000 файлов и папок, до 64 МБ текста");
const readEntry = entry => new Promise((resolve,reject) => entry.file(resolve,reject));

export async function collectDrop(transfer) {
  const sources = [...(transfer.items || [])].filter(item=>item.kind==="file")
    .map(item=>item.webkitGetAsEntry?.() || item.getAsFile()).filter(Boolean);
  if (!sources.length) sources.push(...transfer.files);
  const files = [];
  let visited = 0, bytes = 0;
  async function visit(entry, parents) {
    if (++visited>4000 || parents.length>64) throw tooMany();
    if (entry.name.startsWith(".")) return;
    if (entry.isDirectory) {
      const reader = entry.createReader();
      // Chromium returns a directory in batches, usually 100 entries at a time.
      for (;;) {
        const batch = await new Promise((resolve,reject)=>reader.readEntries(resolve,reject));
        if (!batch.length) break;
        for (const child of batch) await visit(child, [...parents,entry.name]);
      }
    } else if (markdown.test(entry.name) || parents.length && !entry.name.startsWith(".")) {
      const file = entry.isFile ? await readEntry(entry) : entry;
      if ((bytes+=file.size)>limit) throw tooMany();
      files.push({file, parts:file.webkitRelativePath && file.webkitRelativePath.split("/") || [...parents,file.name]});
    }
  }
  for (const source of sources) await visit(source,[]);
  return files;
}

export async function readNotes(entries) {
  if (entries.length>4000) throw tooMany();
  const notes = [];
  let bytes = 0;
  for (const {file,parts,body,created,modified} of entries) {
    if (!Array.isArray(parts) || !parts.length || parts.length>65 ||
        parts.some(p=>typeof p!=="string" || !p || /[\\/\0]/.test(p) || p===".." || p===".")) {
      throw new Error("Не удалось прочитать путь к заметке");
    }
    const filename = parts.at(-1);
    if (!markdown.test(filename) || parts.some(p=>p.startsWith("."))) continue;
    if ((bytes+=file ? file.size : new TextEncoder().encode(body).length)>limit) throw tooMany();
    let text = body;
    if (file) {
      const data = new Uint8Array(await file.arrayBuffer());
      const encoding = data[0]===255 && data[1]===254 ? "utf-16le" : data[0]===254 && data[1]===255 ? "utf-16be" : "utf-8";
      try { text = new TextDecoder(encoding,{fatal:true}).decode(data); }
      catch { throw new Error(`Не удалось прочитать «${filename}». Сохраните файл в UTF-8.`); }
    }
    if (typeof text!=="string" || text.includes("\0")) throw new Error(`«${filename}» не похож на текстовую заметку`);
    notes.push({path:parts.join("/"),created,modified:modified??file?.lastModified,parts:parts.slice(0,-1), title:filename.replace(markdown,""), body:text.replace(/^\uFEFF/,"").replace(/\r\n?/g,"\n")});
  }
  if (!notes.length) throw new Error("Нет заметок .md, .markdown или .txt");
  return notes;
}
