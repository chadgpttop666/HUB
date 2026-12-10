import { unzip } from "fflate";

const maxFile = 20 * 1024 * 1024;
const maxInflated = 48 * 1024 * 1024;
const sheetLimit = 64;
const cellLimit = 200_000;
const ownParts = /^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|styles\.xml|worksheets\/[a-z\d_.-]+\.xml)$/i;
const elements = (doc, tag) => [...doc.getElementsByTagNameNS("*", tag)];
const text = (node, tag) => elements(node, tag).map(part => part.textContent).join("");
const attrNumber = (node, key) => Number(node?.getAttribute(key) ?? 0);
const formatDate = new Intl.DateTimeFormat("ru", { timeZone: "UTC", dateStyle: "short" });

function xml(bytes, name, optional = false) {
  if (!bytes) {
    if (optional) return null;
    throw Error("Нет части книги Excel: " + name);
  }
  const input = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (/<!\s*(DOCTYPE|ENTITY)/i.test(input)) throw Error("Недопустимый XML в книге Excel");
  const parsed = new DOMParser().parseFromString(input, "application/xml");
  if (elements(parsed, "parsererror").length) throw Error("XML книги Excel повреждён");
  return parsed;
}

function relativeSheet(path) {
  const clean = path?.startsWith("/xl/") ? path.slice(1) : "xl/" + path;
  return ownParts.test(clean) && clean.startsWith("xl/worksheets/") ? clean : "";
}

const columnNumber = label => [...label].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0) - 1;
export const columnName = index => index < 26 ? String.fromCharCode(index + 65) : columnName(Math.floor(index / 26) - 1) + columnName(index % 26);

export function readRange(input) {
  const source = input.trim().toUpperCase();
  if (!source) return null;
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})(?::([A-Z]{1,3})([1-9]\d{0,6}))?$/.exec(source);
  if (!match) throw Error("Укажите диапазон Excel в виде A1:F50");
  const [, left, from, right = left, to = from] = match;
  const bounds = { left: columnNumber(left), right: columnNumber(right), from: Number(from), to: Number(to) };
  if (bounds.left > bounds.right || bounds.from > bounds.to || bounds.right >= 16384 || bounds.to > 1_048_576) throw Error("Диапазон Excel недопустим");
  return bounds;
}

async function unpack(file) {
  if (file.size < 22 || file.size > maxFile) throw Error("Размер файла Excel должен быть до 20 МБ");
  const source = new Uint8Array(await file.arrayBuffer());
  let unpacked = 0, count = 0;
  let invalid = false;
  const files = await new Promise((resolve, reject) => {
    unzip(source, { filter(entry) {
      if (!ownParts.test(entry.name)) return false;
      unpacked += entry.originalSize;
      count++;
      if (count > sheetLimit + 4 || unpacked > maxInflated) invalid = true;
      return !invalid;
    } }, (error, output) => error ? reject(Error("Архив Excel повреждён")) : resolve(output));
  });
  if (invalid || Object.values(files).reduce((size, data) => size + data.length, 0) > maxInflated) {
    throw Error("Данные книги Excel превышают предел распаковки");
  }
  return files;
}

export async function readWorkbook(file) {
  const files = await unpack(file);
  const book = xml(files["xl/workbook.xml"], "книга");
  const rels = xml(files["xl/_rels/workbook.xml.rels"], "связи листов");
  const relationships = new Map(elements(rels, "Relationship")
    .filter(node => node.getAttribute("TargetMode") !== "External")
    .map(node => [node.getAttribute("Id"), relativeSheet(node.getAttribute("Target"))]));
  const sheets = elements(book, "sheet").map(node => ({
    name: node.getAttribute("name")?.slice(0, 100),
    path: relationships.get(node.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "id")
      || node.getAttribute("r:id")),
  })).filter(sheet => sheet.name && sheet.path && files[sheet.path]);
  if (!sheets.length || sheets.length > sheetLimit) throw Error("В книге нет доступных листов");
  const shared = xml(files["xl/sharedStrings.xml"], "строки", true);
  const strings = shared ? elements(shared, "si").map(node => text(node, "t").slice(0, 4000)) : [];
  const styles = xml(files["xl/styles.xml"], "форматы", true);
  const custom = styles ? new Map(elements(styles, "numFmt").map(node => [attrNumber(node, "numFmtId"), node.getAttribute("formatCode") || ""])) : new Map();
  const formats = styles ? [...(elements(styles, "cellXfs")[0]?.children || [])].map(node => attrNumber(node, "numFmtId")) : [];
  const date1904 = ["true", "1"].includes(elements(book, "workbookPr")[0]?.getAttribute("date1904"));

  function cellValue(cell) {
    const kind = cell.getAttribute("t"), raw = text(cell, "v").slice(0, 4000);
    if (kind === "inlineStr") return text(cell, "t").slice(0, 4000);
    if (!raw) return elements(cell, "f").length ? "Результат формулы не сохранён" : "";
    if (kind === "s") return strings[Number(raw)] ?? "";
    if (kind === "b") return raw === "1" ? "Да" : "Нет";
    if (["e", "str", "d"].includes(kind)) return raw;
    const value = Number(raw), format = formats[attrNumber(cell, "s")] ?? 0;
    const pattern = (custom.get(format) || "").replace(/"[^"]*"|\\./g, "").toLowerCase();
    if (Number.isFinite(value)) {
      if ([9, 10].includes(format) || pattern.includes("%")) return new Intl.NumberFormat("ru", { style: "percent", maximumFractionDigits: 2 }).format(value);
      if ((format >= 14 && format <= 22 || /(?:y{2,}|d{1,4}[-/.]m)/.test(pattern)) && value >= 0 && value <= 2_958_465) {
        const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, value < 60 ? 31 : 30);
        return formatDate.format(new Date(epoch + Math.floor(value) * 86400000));
      }
      return value;
    }
    return raw;
  }

  return { sheets, read: async (sheet, range) => {
    const page = xml(files[sheet.path], sheet.name);
    const all = page.getElementsByTagNameNS("*", "c");
    if (all.length > cellLimit) throw Error("На листе больше 200 000 ячеек. Сократите исходный лист.");
    const rows = new Map();
    const left = range?.left ?? 0;
    let right = left;
    for (let index = 0; index < all.length; index++) {
      if (index && index % 1500 === 0) await new Promise(resolve => setTimeout(resolve, 0));
      const cell = all[index], match = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(cell.getAttribute("r") || "");
      if (!match) continue;
      const column = columnNumber(match[1]), row = Number(match[2]);
      if (column < left || column > (range?.right ?? left + 127) || row < (range?.from ?? 1) || row > (range?.to ?? 1048576)) continue;
      if (column - left >= 128) throw Error("Выберите диапазон до 128 столбцов");
      if (!rows.has(row)) rows.set(row, []);
      rows.get(row)[column - left] = cellValue(cell);
      right = Math.max(right, column);
    }
    return { rows: [...rows].sort(([a], [b]) => a - b), left, right };
  } };
}
