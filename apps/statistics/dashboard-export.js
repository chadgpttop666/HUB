"use strict";

(() => {
  const encoder = new TextEncoder();
  const encode = text => encoder.encode(text);
  const M = window.HubDashboardModel;
  const xml = text => String(text ?? "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f&<>"']/g, char =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[char] || ""));
  const cell = value => {
    const s = String(value ?? "");
    return '"' + (/^[\s]*[=+@-]/.test(s) && typeof value !== "number" ? "'" : "") + s.replaceAll('"', '""') + '"';
  };
  const doc = ({ rows }) => [[ "Карточка", "Период с", "Период по", "Группа", "Дата", "Значение", "Единицы",
    "Период", "Отбор", "Группировка", "Часовой пояс", "Последний день до", "Числитель", "Знаменатель", "Среднее" ], ...rows];
  const csv = data => new Blob(["\uFEFF" + doc(data).map(row => row.map(cell).join(",")).join("\r\n")], { type: "text/csv;charset=utf-8" });

  const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
    for (let bit = 0; bit < 8; bit++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
    return n >>> 0;
  });
  const crc32 = bytes => (bytes.reduce((crc, byte) => crcTable[(crc ^ byte) & 255] ^ (crc >>> 8), 0xffffffff) ^ 0xffffffff) >>> 0;
  function zip(files) {
    const parts = [], directory = [];
    let offset = 0;
    for (const [path, content] of files) {
      const name = encode(path), bytes = encode(content), crc = crc32(bytes);
      const local = new DataView(new ArrayBuffer(30)), central = new DataView(new ArrayBuffer(46));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);
      local.setUint16(12, 0x21, true);
      local.setUint32(14, crc, true);
      local.setUint32(18, bytes.length, true);
      local.setUint32(22, bytes.length, true);
      local.setUint16(26, name.length, true);
      central.setUint32(0, 0x02014b50, true);
      central.setUint16(4, 20, true);
      central.setUint16(6, 20, true);
      central.setUint16(14, 0x21, true);
      central.setUint32(16, crc, true);
      central.setUint32(20, bytes.length, true);
      central.setUint32(24, bytes.length, true);
      central.setUint16(28, name.length, true);
      central.setUint32(42, offset, true);
      offset += local.byteLength + name.length + bytes.length;
      parts.push(local.buffer, name, bytes);
      directory.push(central.buffer, name);
    }
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.length, true);
    end.setUint16(10, files.length, true);
    end.setUint32(12, directory.reduce((sum, part) => sum + part.byteLength, 0), true);
    end.setUint32(16, offset, true);
    return new Blob([...parts, ...directory, end.buffer], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  }
  function xlsx(data) {
    const office = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    const spreadsheet = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
    const rels = "http://schemas.openxmlformats.org/package/2006/relationships";
    const rows = doc(data).map((row, i) => `<row r="${i + 1}">${row.map((value, j) => {
      const address = String.fromCharCode(65 + j) + (i + 1);
      return typeof value === "number" && Number.isFinite(value)
        ? `<c r="${address}"><v>${value}</v></c>` : `<c r="${address}" t="inlineStr"><is><t xml:space="preserve">${xml(value)}</t></is></c>`;
    }).join("")}</row>`).join("");
    return zip([
      ["[Content_Types].xml", '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'],
      ["_rels/.rels", `<Relationships xmlns="${rels}"><Relationship Id="rId1" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
      ["xl/workbook.xml", `<workbook xmlns="${spreadsheet}" xmlns:r="${office}"><sheets><sheet name="Статистика" sheetId="1" r:id="rId1"/></sheets></workbook>`],
      ["xl/_rels/workbook.xml.rels", `<Relationships xmlns="${rels}"><Relationship Id="rId1" Type="${office}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`],
      ["xl/worksheets/sheet1.xml", `<worksheet xmlns="${spreadsheet}"><sheetData>${rows}</sheetData></worksheet>`],
    ]);
  }

  const image = (canvas, type) => new Promise((resolve, reject) =>
    canvas.toBlob(blob => blob ? resolve(blob) : reject(Error("Не удалось выгрузить изображение")), type, .92));
  function renderCanvas({card, result, span, against, reference, filter, cutoff}) {
    const canvas = document.createElement("canvas");
    canvas.width = 820;
    canvas.height = 420;
    window.HubDashboardChart.draw(canvas, card, result, span, { heading: true, against, reference,
      subtitle: [filter, card.utc ? "UTC" : "", cutoff ? "до " + cutoff : ""].filter(Boolean).join(" · ") });
    return canvas;
  }

  async function pdf(cards) {
    const pages = [];
    for (const entry of cards) {
      const canvas = renderCanvas(entry);
      pages.push({ width: canvas.width, height: canvas.height, image: await (await image(canvas, "image/jpeg")).arrayBuffer() });
    }
    const parts = [], offsets = [0];
    let length = 0;
    const append = value => { const bytes = typeof value === "string" ? encode(value) : value; length += bytes.byteLength; parts.push(bytes); };
    const object = (number, ...body) => {
      offsets[number] = length;
      append(`${number} 0 obj\n`);
      body.forEach(append);
      append("\nendobj\n");
    };
    append("%PDF-1.4\n%Хаб\n");
    object(1, "<< /Type /Catalog /Pages 2 0 R >>");
    object(2, `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${3 + 3 * i} 0 R`).join(" ")}] >>`);
    for (const [i, page] of pages.entries()) {
      const id = 3 + i * 3, w = 595, h = Math.round(595 * page.height / page.width);
      const content = encode(`q\n${w} 0 0 ${h} 0 0 cm\n/Chart Do\nQ\n`);
      object(id, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Chart ${id + 1} 0 R >> >> /Contents ${id + 2} 0 R >>`);
      object(id + 1, `<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.image.byteLength} >>\nstream\n`,
        page.image, "\nendstream");
      object(id + 2, `<< /Length ${content.byteLength} >>\nstream\n`, content, "endstream");
    }
    const xref = length;
    append(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
    for (const offset of offsets.slice(1)) append(`${String(offset).padStart(10, "0")} 00000 n \n`);
    append(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    return new Blob(parts, { type: "application/pdf" });
  }

  async function save(format, cards) {
    const groups = { summary:"Сводка", day:"Дни", week:"Недели", month:"Месяцы", weekday:"Дни недели", category:"Категории",
      activity:"Дела", genre:"Жанры", seven:"По 7 дней" };
    const rows = cards.flatMap(({card,result,span,against,reference,filter,cutoff}) => {
      const selection = filter || [card.metric === "priorityMinutes" && "Приоритет", card.category, card.activity].filter(Boolean).join(" · ");
      const zone = card.utc ? "UTC" : Intl.DateTimeFormat().resolvedOptions().timeZone;
      const values = (series,period,name) => (series.points.length ? series.points : [{ label: "Итого", value: series.value }])
        .map(row => [card.title, period.first, period.through, row.label, row.date, row.value, M.units[row.unit || series.unit],
          name, selection, groups[card.group], zone, cutoff, row.num, row.den, row.trend]);
      return [...values(result,span,"Выбранный"), ...(against ? values(against,reference,"Сравнение") : [])];
    });
    const blob = format === "pdf" ? await pdf(cards) : format === "xlsx" ? xlsx({ rows }) :
      format === "png" ? await image(renderCanvas(cards[0]), "image/png") : csv({ rows });
    return hub.files.save(`Хаб-статистика-${cards[0].span.through}.${format}`, blob);
  }

  window.HubDashboardExport = Object.freeze({ save });
})();
