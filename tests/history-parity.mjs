import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

globalThis.window = {};
await import("../runtime/chronos-time.js");
await import("../runtime/statistics-model.js");
const model = window.HubStatisticsModel;
const day = 86400000;
function summary(json, since, now) {
  const rows = window.HubChronosTime.timeline(Object.values(json), now);
  const current = rows.find(row=>row.endedAt === null);
  const series = current?.seriesId;
  const previous = series ? rows.filter(r=>r.endedAt !== null && (r.id === series || r.seriesId === series))
    .reduce((sum,r)=>sum+r.endedAt-r.startedAt,0) : 0;
  const days = [since, since+day].map(start => {
    const totals = {};
    for (const part of model.intervals(rows,start,start+day,now)) {
      const key = model.activityName(part.record.name);
      totals[key] = (totals[key] || 0) + part.end-part.start;
    }
    return totals;
  });
  return {current:current?.id, previous, days};
}

const cases = JSON.parse(readFileSync(0,"utf8"));
assert(cases.length > 0);
for (const {full, indexed, since, now, report, home} of cases) {
  assert(Object.keys(indexed).length < Object.keys(full).length);
  const expected = summary(full,since,now);
  assert.deepEqual(summary(indexed,since,now),expected);
  for (const native of [report,home]) {
    const {current,previous,days} = native;
    assert.deepEqual({current:current ?? undefined,previous,days},expected);
  }
}
console.log("Совпали таймеры, серии и время по дням и занятиям для выборок",cases.length);
