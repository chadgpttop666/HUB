import { core } from "./core.js";
import { dayDate } from "./my-day-data.js";

export const metricPrefix = "metrics/";
const idPattern = /^[a-z][a-z0-9-]{0,31}$/;
const units = new Set(["count", "time", "percent", "days", "number"]);

function metricSample(id, input, date) {
  const title = typeof input?.title === "string" ? input.title.trim() : "";
  if (typeof id !== "string" || !idPattern.test(id) || !title || title.length > 80 || !units.has(input.unit)
    || typeof input.value !== "number" || !Number.isFinite(input.value) || Math.abs(input.value) > 1e12
    || input.unit === "percent" && (input.value < 0 || input.value > 100)
    || !window.HubCalendar.validDate(date) || date > dayDate()) throw Error("Проверьте название, единицы, дату и число показателя");
  return { v: 1, title, unit: input.unit, value: input.value };
}

export async function publishMetric(app, input) {
  const date = input.date ?? dayDate();
  const sample = metricSample(input.id, input, date);
  const key = `${metricPrefix}${input.id}/${date}`;
  await core.set(app, key, sample);
  return key;
}

export async function readMetrics(apps, first, after) {
  const result = {};
  const encoder = new TextEncoder();
  for (const app of apps.slice(0, 12)) {
    const { json } = await core.dump(app.id, "metrics");
    const namespace = [...encoder.encode(app.id)].map(n => n.toString(16).padStart(2, "0")).join("");
    const definitions = new Map();
    for (const [key, record] of Object.entries(json)) {
      const match = /^metrics\/([a-z][a-z0-9-]{0,31})\/(\d{4}-\d{2}-\d{2})$/.exec(key);
      if (!match || record?.v !== 1) continue;
      const [, id, date] = match;
      let sample;
      try { sample = metricSample(id, record, date); } catch { continue; }
      if (!definitions.has(id)) {
        if (definitions.size >= 24) continue;
        definitions.set(id, { title: sample.title, unit: sample.unit, date, rows: [] });
      }
      const def = definitions.get(id);
      if (date >= def.date) Object.assign(def, { date, title: sample.title, unit: sample.unit });
      if (date >= first && date < after) def.rows.push({ date, value: sample.value, unit: sample.unit });
    }
    for (const [id, def] of definitions) result[`ext_${namespace}_${id.replaceAll("-", "_")}`] = {
      title: `${app.manifest.name || app.id} · ${def.title}`, unit: def.unit,
      rows: def.rows.filter(row => row.unit === def.unit).map(({ date, value }) => ({ date, value })),
    };
  }
  return result;
}
