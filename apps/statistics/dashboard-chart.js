"use strict";

(() => {
  const M = window.HubDashboardModel;
  const colors = ["--accent", "--text", "--warning", "--success", "--info", "--muted"];
  const fallback = ["--accent", "--text", "--muted", "--line"];
  function colorAt(style, index, alpha = 1) {
    const value = style.getPropertyValue(colors[index % colors.length]).trim()
      || style.getPropertyValue(fallback[index % fallback.length]).trim()
      || style.color;
    return alpha === 1 ? value : `color-mix(in srgb, ${value} ${Math.round(alpha * 100)}%, transparent)`;
  }
  const short = value => String(value).length > 18 ? String(value).slice(0, 17) + "…" : String(value);
  const numberOf = point => Number.isFinite(point?.value);
  const canvasFont = (ctx, style, px, weight = "400") => {
    ctx.font = `${weight} ${px}px ${style.getPropertyValue("--font-body").trim() || style.fontFamily || "sans-serif"}`;
  };
  const dateLabel = new Intl.DateTimeFormat("ru", { day: "numeric", month: "short" });
  const labelOf = value => /^20\d\d-\d\d-\d\d — /.test(value) ? dateLabel.format(new Date(value.slice(0,10)+"T12:00")) : /^20\d\d-\d\d-\d\d$/.test(value) ? dateLabel.format(new Date(`${value}T12:00`)) : value;

  function draw(canvas, card, result, span, options = {}) {
    const ctx = canvas.getContext("2d"), style = getComputedStyle(document.body);
    const w = options.width ?? canvas.width, h = options.height ?? canvas.height;
    const boxes = [], left = w < 400 ? 55 : 76, right = w - 18;
    const top = options.heading ? 80 : 24, bottom = h - 46;
    const colorIndex = Math.max(0, colors.indexOf(card.color)), accent = colorAt(style, colorIndex), text = style.color;
    ctx.setTransform(options.scale || 1, 0, 0, options.scale || 1, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = style.getPropertyValue("--bg").trim() || style.backgroundColor || "Canvas";
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = text;
    if (options.heading) {
      canvasFont(ctx, style, 23, "600");
      ctx.fillText(short(card.title || "Показатель"), 20, 33);
      canvasFont(ctx, style, 14);
      ctx.fillText(`${span.first} — ${span.through}${options.subtitle?" · "+options.subtitle:""}`, 20, 57, w-40);
    }
    canvasFont(ctx, style, 13);
    const rect = (x, y, width, height, token, tip) => {
      ctx.fillStyle = token;
      ctx.fillRect(x, y, width, height);
      if (tip) boxes.push({ x, y, width, height, tip });
    };

    let points = result.points || [];
    const available = points.filter(numberOf);
    if (!available.length && !result.samples?.length && !result.clipped?.length && !Number.isFinite(result.value)) {
      ctx.fillStyle = text;
      ctx.fillText("Нет данных за этот период", 20, top + 24);
      return boxes;
    }
    if (card.chart === "number" || card.chart === "table") {
      ctx.fillStyle = text;
      canvasFont(ctx, style, 40, "600");
      if (result.value != null) ctx.fillText(M.format(result.value, result.unit), 24, top + 52);
      canvasFont(ctx, style, 14);
      if (result.denominator) ctx.fillText(`${M.format(result.numerator, "number")} из ${M.format(result.denominator, "number")}`, 24, top + 79);
      if (card.chart === "table") {
        for (const [i, row] of available.slice(0, Math.max(0, Math.floor((bottom - top - 90) / 21))).entries()) {
          ctx.fillText(`${short(row.label)} · ${M.format(row.value, row.unit || result.unit)}`, 24, top + 104 + i * 21);
        }
      }
      return boxes;
    }
    if (card.chart === "ring") {
      const positive = available.filter(point => point.value > 0);
      const total = positive.reduce((sum, point) => sum + point.value, 0);
      const radius = Math.max(20, Math.min((right - left) / 3, (bottom - top) / 2 - 8));
      const x = Math.max(radius + 22, w * 0.27), y = (bottom + top) / 2;
      ctx.lineWidth = Math.max(12, radius / 3);
      let angle = -Math.PI / 2;
      for (const [index, point] of positive.entries()) {
        const length = Math.PI * 2 * point.value / total;
        ctx.beginPath();
        ctx.strokeStyle = result.categoryColors?.[point.label] || colorAt(style, index, Math.max(.4, 1 - 0.12 * Math.floor(index / colors.length)));
        ctx.arc(x, y, radius - ctx.lineWidth / 2, angle, angle + length);
        ctx.stroke();
        angle += length;
        if (index < 10) {
          ctx.fillStyle = text;
          const yy = top + 19 + index * 19;
          const share = 100 * point.value / total;
          const percent = share < 1 ? "<1" : new Intl.NumberFormat("ru", { maximumFractionDigits: 1 }).format(share);
          const label = `${short(point.label)} · ${percent}%`;
          rect(x + radius + 16, yy - 10, 10, 10, result.categoryColors?.[point.label] || colorAt(style, index), `${point.label} · ${M.format(point.value, result.unit)}`);
          ctx.fillStyle = text;
          ctx.fillText(label, x + radius + 32, yy, right - x - radius - 30);
        }
      }
      ctx.fillStyle = text;
      ctx.textAlign = "center";
      ctx.fillText(total ? M.format(total, result.unit) : "Нет долей", x, y + 4, radius * 1.4);
      ctx.textAlign = "start";
      return boxes;
    }

    if (card.chart === "calendar" || card.chart === "heat") {
      const calendar = card.chart === "calendar";
      const days = result.daily || [];
      const offset = calendar ? ((new Date(span.first + "T12:00").getDay() + 6) % 7) : 0;
      const maxDays = Math.min(days.length, 370), cols = calendar ? Math.ceil((maxDays + offset) / 7) : 24;
      const rows = 7, cellW = (right - left) / Math.max(1, cols), cellH = (bottom - top) / rows;
      const local = ms => card.utc ? new Date(ms).getUTCHours() : new Date(ms).getHours();
      const cells = calendar ? days.map((record, i) => ({ col: Math.floor((i + offset) / rows), row: (i + offset) % rows, value: record.value, label: record.date })) : [];
      if (!calendar) {
        const byCell = new Map();
        for (const record of result.clipped || []) {
          for (let from = record.start; from < record.end;) {
            const d = new Date(from), row = ((card.utc ? d.getUTCDay() : d.getDay()) + 6) % rows, col = local(from);
            const minute = card.utc ? d.getUTCMinutes() : d.getMinutes();
            const elapsed = minute * 60000 + d.getUTCSeconds() * 1000 + d.getUTCMilliseconds();
            const to = Math.min(record.end, from + 3600000 - elapsed);
            const label = `${["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"][row]} · ${String(col).padStart(2, "0")}:00`;
            const key = row * cols + col;
            const value = (byCell.get(key)?.value || 0) + (to - from) / 60000;
            byCell.set(key, { row, col, label, value });
            from = to;
          }
        }
        for (let row = 0; row < rows; row++) for (let col = 0; col < cols; col++) cells.push(byCell.get(row * cols + col) || { row, col });
        ctx.fillStyle = text;
        for (let col = 0; col < cols; col += 4) ctx.fillText(String(col).padStart(2, "0"), left + col * cellW, bottom + 22);
        for (const [row, name] of ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"].entries()) ctx.fillText(name, 28, top + (row + 0.55) * cellH);
      }
      const max = Math.max(1, ...cells.filter(numberOf).map(point => point.value));
      for (const cell of cells) {
        const paint = numberOf(cell) ? colorAt(style, colorIndex, Math.max(0.25, cell.value / max)) : colorAt(style, 1, 0.14);
        rect(left + cell.col * cellW, top + cell.row * cellH, Math.max(1, cellW - 2), cellH - 2,
          paint, cell.label && `${cell.label} · ${M.format(cell.value, result.unit)}`);
      }
      return boxes;
    }

    const samples = result.samples || [];
    if (card.chart === "histogram") {
      if (!samples.length) {
        ctx.fillStyle = text; ctx.fillText("Нет завершённых сессий", 20, top + 24); return boxes;
      }
      const upper = Math.max(...samples), step = Math.max(1, Math.ceil(upper / 8));
      points = Array.from({ length: 8 }, (_, i) => ({ label: `${i * step}–${(i + 1) * step} мин`, value: 0 }));
      for (const value of samples) points[Math.min(7, Math.floor(value / step))].value++;
    }
    if (card.chart === "box") {
      if (!samples.length) {
        ctx.fillStyle = text; ctx.fillText("Нет завершённых сессий", 20, top + 24); return boxes;
      }
      const [min, q1, median, q3, max] = [0, .25, .5, .75, 1].map(p => M.percentile(samples, p));
      const low = q1 - 1.5 * (q3 - q1), high = q3 + 1.5 * (q3 - q1);
      const whiskerStart = Math.min(...samples.filter(value => value >= low)), whiskerEnd = Math.max(...samples.filter(value => value <= high));
      const x = value => left + (right - left) * (value - min) / Math.max(1, max - min);
      const y = (top + bottom) / 2;
      rect(x(whiskerStart), y, Math.max(2, x(whiskerEnd) - x(whiskerStart)), 2, accent);
      rect(x(q1), y - 20, Math.max(4, x(q3) - x(q1)), 40, colorAt(style, colorIndex, .55), `Квартили · ${M.format(q1, "time")} — ${M.format(q3, "time")}`);
      rect(x(median), y - 22, 3, 44, accent, `Медиана · ${M.format(median, "time")}`);
      for (const value of samples.filter(value => value < low || value > high)) rect(x(value), y - 2, 4, 4, accent, `Выброс · ${M.format(value, "time")}`);
      ctx.fillStyle = text;
      ctx.fillText(`Медиана ${M.format(median, "time")} · ${samples.length} сессий`, left, bottom + 18);
      return boxes;
    }

    if (card.chart === "rank") {
      const rows = points.filter(numberOf).slice(0, 12);
      const max = Math.max(1, ...rows.map(row => row.value));
      const step = Math.min(42, (bottom - top) / Math.max(1, rows.length)), offset = w * 0.34;
      const labelWidth = Math.min(94, w * 0.26);
      for (const [index, point] of rows.entries()) {
        const y = top + index * step;
        ctx.fillStyle = text;
        ctx.fillText(short(point.label), 12, y + step / 2 + 5, offset - 30);
        ctx.textAlign = "right";
        ctx.fillText(M.format(point.value, result.unit), right, y + step / 2 + 5, labelWidth - 4);
        ctx.textAlign = "left";
        rect(offset, y + 4, Math.max(1, (right - offset - labelWidth) * point.value / max), step - 8, result.categoryColors?.[point.label] || accent, `${point.label} · ${M.format(point.value, result.unit)}`);
      }
      return boxes;
    }

    if (["stacked", "percent"].includes(card.chart)) {
      const days = M.dates(span);
      const labelFor = row => (card.group === "activity" ? row.activity : row.category) || "Все";
      const byDay = rows => {
        const data = new Map();
        for (const row of rows) {
          if (!data.has(row.date)) data.set(row.date, new Map());
          const items = data.get(row.date), kind = labelFor(row);
          items.set(kind, (items.get(kind) || 0) + row.value);
        }
        return data;
      };
      const prevDates = options.reference ? M.dates(options.reference) : [];
      const prevRows = options.against?.rows || [];
      const kinds = [...new Set([...result.rows, ...prevRows].map(labelFor))];
      const current = byDay(result.rows), previous = byDay(prevRows);
      const total = data => data ? [...data.values()].reduce((a, b) => a + b, 0) : 0;
      const percent = card.chart === "percent", max = Math.max(1, ...[...current.values(), ...previous.values()].map(total));
      const tick = percent ? 25 : Math.max(30, Math.ceil(max / 120) * 30);
      const upper = percent ? 100 : tick * 4;
      ctx.strokeStyle = colorAt(style, 1, .2);
      ctx.fillStyle = text;
      for (let grade = 0; grade <= 4; grade++) {
        const y = bottom - (bottom - top) * grade / 4;
        ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(right, y); ctx.stroke();
        ctx.fillText(M.format(grade * tick, percent ? "percent" : result.unit), 4, y - 3, left - 8);
      }
      for (const [index, date] of days.entries()) {
        const step = (right - left) / days.length;
        const width = Math.min(42, step * (prevDates.length ? .33 : .7));
        const center = left + (index + .5) * step;
        const columns = [[date, current.get(date)], [prevDates[index], previous.get(prevDates[index])]];
        for (const [side, [day, values]] of columns.entries()) {
          if (!values) continue;
          const sum = total(values), den = percent ? sum : upper;
          const x = center + (prevDates.length ? side ? step * .04 : -width - step * .04 : -width / 2);
          let y = bottom;
          ctx.globalAlpha = side ? .55 : 1;
          for (const [i, kind] of kinds.entries()) {
            const value = values.get(kind);
            if (!value || !den) continue;
            const height = (bottom - top) * value / den;
            rect(x, y -= height, Math.max(1, width), height, result.categoryColors?.[kind] || colorAt(style, i),
              `${labelOf(day)} · ${kind} · ${M.format(value, result.unit)} · ${M.format(sum, result.unit)} всего`);
          }
          ctx.globalAlpha = 1;
        }
        if (index % Math.max(1, Math.ceil(days.length / Math.max(2, Math.floor((right - left) / 70)))) === 0) {
          ctx.fillStyle = text;
          ctx.fillText(labelOf(date), left + index * step + 3, bottom + 19, Math.max(step, 51));
        }
      }
      return boxes;
    }

    const unit = card.chart === "histogram" ? "count" : result.unit;
    const comparison = card.group === "day" && ["line", "bars"].includes(card.chart) ? options.against?.points || [] : [];
    const comparisonColor = colorAt(style, 3);
    const values = [...points, ...comparison].filter(numberOf).flatMap(point => [point.value, point.trend].filter(Number.isFinite));
    const rawMax = Math.max(unit === "count" ? 2 : 1, ...values, card.target || 0), min = Math.min(0, ...values, card.target || 0);
    const max = unit === "count" && min === 0 ? Math.ceil(rawMax / 2) * 2 : rawMax;
    const y = val => bottom - (bottom - top) * (val - min) / (max - min);
    const gap = (right - left) / Math.max(1, points.length), x = i => left + gap * (i + .5);
    ctx.strokeStyle = colorAt(style, 1, .2);
    ctx.fillStyle = text;
    for (const grade of [0, .5, 1]) {
      const n = min + (max - min) * grade;
      ctx.beginPath(); ctx.moveTo(left, y(n)); ctx.lineTo(right, y(n)); ctx.stroke();
      ctx.fillText(M.format(n, unit), 6, y(n) - 3, left - 12);
    }
    const plot = (series, property, color, dashed) => {
        ctx.beginPath();
        ctx.setLineDash(dashed ? [7, 5] : []);
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        let continued = false;
        for (const [i, point] of series.slice(0, points.length).entries()) {
          if (!Number.isFinite(point[property])) { continued = false; continue; }
          if (continued) ctx.lineTo(x(i), y(point[property])); else ctx.moveTo(x(i), y(point[property]));
          continued = true;
        }
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.lineWidth = 1;
    };
    if (card.chart === "line") plot(points, "value", accent, false);
    for (const [i, point] of points.entries()) {
      if (i % Math.max(1, Math.ceil(points.length / 6)) === 0) {
        ctx.fillStyle = text;
        ctx.fillText(short(labelOf(point.label)), x(i) - 10, bottom + 19, Math.max(46, gap - 4));
      }
      const compared = comparison[i], bar = card.chart !== "line";
      const pair = comparison.length > 0;
      for (const [index, item] of [point, compared].entries()) {
        if (!numberOf(item)) continue;
        const pos = y(item.value), offset = pair ? (index ? .05 : -.35) : -.35;
        rect(bar ? x(i) + gap * offset : x(i) - 2, bar ? Math.min(y(0), pos) : pos - 2,
          bar ? Math.max(1, gap * (pair ? .3 : .7)) : 4, bar ? Math.max(1, Math.abs(pos - y(0))) : 4,
          index ? comparisonColor : accent);
      }
      const tip = [point, compared].filter(numberOf).map(item => `${item.label} · ${M.format(item.value, unit)}` +
        (item.den ? ` · ${item.num} из ${item.den}` : "") +
        (Number.isFinite(item.trend) ? ` · среднее ${M.format(item.trend, unit)} (дней с данными · ${item.observations})` : "")).join(" / ");
      if (tip) boxes.push({ x: x(i) - gap / 2, y: top, width: gap, height: bottom - top, tip });
    }
    if (points.some(point => Number.isFinite(point.trend)) && ["line", "bars"].includes(card.chart)) plot(points, "trend", text, true);
    if (card.chart === "line" && comparison.some(numberOf)) plot(comparison, "value", comparisonColor, true);
    if (Number.isFinite(card.target)) {
      ctx.strokeStyle = text; ctx.setLineDash([6, 6]); ctx.beginPath();
      ctx.moveTo(left, y(card.target)); ctx.lineTo(right, y(card.target)); ctx.stroke(); ctx.setLineDash([]);
    }
    return boxes;
  }

  window.HubDashboardChart = Object.freeze({ draw, colors });
})();
