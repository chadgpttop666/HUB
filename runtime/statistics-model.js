"use strict";

(() => {
  const minute = 60000;
  const namedAssignments = "activity-categories/";
  const legacyAssignments = "assignments/";
  const unassigned = "unassigned";
  const nameEncoder = new TextEncoder();
  const activityName = name => name.trim().replace(/\s+/g, " ").normalize("NFC");
  const isStudy = name => /^(учусь|уч[её]ба|уч[её]бный блок|уч[её]бные блоки|занимаюсь уч[её]бой)$/iu.test(name);

  function activityKey(name) {
    // Короткое имя файла и на ПК, и на телефоне. В значении хранится само название.
    let hash = 0xcbf29ce484222325n;
    for (const byte of nameEncoder.encode(name)) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
    return namedAssignments + hash.toString(16);
  }

  function activityCategories(records, categories, peek) {
    const legacy = new Map(), lookup = new Map();
    for (const { id, name, startedAt } of records) {
      const category = peek(legacyAssignments + id);
      if (!categories.has(category)) continue;
      const label = activityName(name);
      const previous = legacy.get(label);
      if (!previous || startedAt > previous.startedAt || (startedAt === previous.startedAt && id > previous.id)) {
        legacy.set(label, { category, startedAt, id });
      }
    }
    return name => {
      if (!lookup.has(name)) {
        const saved = peek(activityKey(name));
        const id = saved && Object.hasOwn(saved, name) ? saved[name] : legacy.get(name)?.category || (isStudy(name) ? "blocks" : unassigned);
        lookup.set(name, categories.has(id) ? id : unassigned);
      }
      return lookup.get(name);
    };
  }

  // Allocate overlaps before filtering. Keep the original bounds for session
  // counts and lengths, including sessions hidden entirely by another one.
  function* intervals(records, begin, finish, now = Date.now()) {
    let covered = begin;
    const sorted = records.filter(r => r.startedAt < finish && (r.endedAt ?? now) > begin)
      .sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
    for (const record of sorted) {
      const from = Math.max(begin, record.startedAt);
      const end = Math.min(finish, record.endedAt ?? now, now);
      if (end <= from) continue;
      const start = Math.min(end, Math.max(from, covered));
      covered = Math.max(covered, end);
      yield { record, start, end, overlap: start - from };
    }
  }

  function duration(ms) {
    if (ms < 0) return "−" + duration(-ms);
    const minutes = Math.floor(ms / minute);
    if (minutes < 1) return ms > 0 ? "< 1 мин" : "0 мин";
    const hours = Math.floor(minutes / 60);
    return hours ? `${hours} ч${minutes % 60 ? ` ${minutes % 60} мин` : ""}` : `${minutes} мин`;
  }

  function diaryDays(days, diary, columns, now = Date.now()) {
    const entries = new Map(diary.map(entry => [`${entry.date}/${entry.id}`, entry]));
    return days.filter(day => day.start <= now).map(({ date, start, tracked }) => {
      const cells = columns.map(column => {
        const entry = entries.get(`${date}/${column.id}`);
        const recorded = column.type === "blocks" && tracked.get(column.id);
        if (recorded) return { text: duration(recorded), source: "Хронос", ms: recorded };
        if (!entry) return { text: "—", ms: 0 };
        if (entry.type === "blocks" || entry.type === "minutes") return {
          text: duration(entry.minutes * minute), ms: entry.minutes * minute, source: entry.type === "blocks" ? "Дневник" : "",
        };
        if (entry.type === "check") return { text: entry.value ? "Да" : "Нет", active: entry.value };
        return { text: entry.value === column.rest ? "Отдых" : entry.value, active: entry.value !== column.rest };
      });
      const study = cells.reduce((sum, cell, i) => sum + (columns[i].type === "blocks" ? cell.ms || 0 : 0), 0);
      return { date, start, cells, study };
    });
  }

  window.HubStatisticsModel = Object.freeze({ intervals, activityName, activityKey, activityCategories, namedAssignments, legacyAssignments, unassigned, duration, diaryDays });
})();
