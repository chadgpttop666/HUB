"use strict";

window.HubListArchive = (() => {
  const magic = new TextEncoder().encode("HUBLIST\n");
  const headerSize = magic.length + 4;
  const maxIndex = 64 * 1024 * 1024;
  const invalid = () => new Error("Повреждён файл списка Хаба");

  function create(index, files) {
    const metadata = new TextEncoder().encode(JSON.stringify({ version: 1, ...index }));
    if (metadata.length > maxIndex) throw new Error("Список слишком велик для выгрузки");
    const header = new Uint8Array(headerSize);
    header.set(magic);
    new DataView(header.buffer).setUint32(magic.length, metadata.length);
    return new Blob([header, metadata, ...files], { type: "application/octet-stream" });
  }

  async function read(file) {
    const header = new Uint8Array(await file.slice(0, headerSize).arrayBuffer());
    if (header.length !== headerSize || !magic.every((byte, index) => byte === header[index])) {
      throw new Error("Выберите файл .hub-list, выгруженный из «9 списков»");
    }
    const length = new DataView(header.buffer).getUint32(magic.length);
    let offset = headerSize + length;
    if (length > maxIndex || offset > file.size) throw invalid();
    let index;
    try { index = JSON.parse(await file.slice(headerSize, offset).text()); }
    catch { throw invalid(); }
    if (index?.version !== 1 || !Array.isArray(index.records) || !Array.isArray(index.sections) || !Array.isArray(index.steps)) {
      throw new Error("Этот формат списка пока не поддерживается");
    }
    const records = index.records.map(item => {
      if (!item || !Array.isArray(item.files)) throw invalid();
      const files = item.files.map(meta => {
        if (typeof meta?.name !== "string" || !meta.name || meta.name.length > 255 || typeof meta.type !== "string" ||
            meta.type.length > 200 || !Number.isSafeInteger(meta.size) || meta.size < 0 || meta.size > file.size - offset) {
          throw invalid();
        }
        const slice = file.slice(offset, offset + meta.size, meta.type);
        offset += meta.size;
        return { name: meta.name, blob: slice };
      });
      return { entry: item.entry, files };
    });
    if (offset !== file.size) throw invalid();
    return { ...index, records };
  }

  async function readText(file) {
    if (file.size > 16 * 1024 * 1024) throw Error("Текстовый файл больше 16 МБ");
    const text = (await file.text()).replace(/\r\n?/g, "\n").trim();
    // В ранней выгрузке использовались маркеры и строки с метаданными.
    if (/^• /m.test(text)) {
      const clean = text.replace(/\\$/gm, "").replace(/^&#x20; ?/gmi, " ");
      const metadata = /\n(?:\s*(?:Создано|Завершено|Выполнено|Метки|Вложение|От кого ждём|Результат|Первый шаг|Декомпозиция|Критерий завершения|С кем обсудить):|\s*\n)/;
      return clean.split(/^• /m).slice(1).map(block => block.split(metadata)[0].trim()).filter(Boolean);
    }
    const paragraphs = text.split(/\n[ \t]*\n+/).map(line => line.trim()).filter(Boolean);
    if (paragraphs.length === 1 && /^(?:[-*+] |\d+[.)] )/m.test(text)) {
      return text.split(/\n(?=(?:[-*+] |\d+[.)] ))/).map(line => line.replace(/^(?:[-*+] |\d+[.)] )/, "").trim()).filter(Boolean);
    }
    return paragraphs;
  }

  return { create, read, readText };
})();
