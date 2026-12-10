"use strict";

(() => {
  const resumeMs = 6 * 60 * 60 * 1000;
  const canResume = (record, now = Date.now()) => Number.isSafeInteger(record?.endedAt)
    && now >= record.endedAt && now - record.endedAt < resumeMs;
  const openedAt = record => Number.isSafeInteger(record.openedAt) && record.openedAt > 0 ? record.openedAt : record.startedAt;

  function timeline(records, now = Date.now()) {
    const valid = [...records].filter(record => record.startedAt <= now
      && (record.endedAt === null ? openedAt(record) <= now : record.endedAt <= now));
    const starts = valid.filter(record => record.timer || record.endedAt === null)
      .filter(record => openedAt(record) <= now)
      .sort((a, b) => openedAt(a) - openedAt(b) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    const superseded = new Map();
    for (let index = 0; index + 1 < starts.length; index++) {
      if (starts[index].endedAt === null) superseded.set(starts[index].id, openedAt(starts[index + 1]));
    }
    return valid.flatMap(record => {
      if (!superseded.has(record.id)) return [record];
      const end = superseded.get(record.id);
      return end > record.startedAt ? [{ ...record, endedAt: end, superseded: true }] : [];
    });
  }

  window.HubChronosTime = Object.freeze({ canResume, timeline });
})();
