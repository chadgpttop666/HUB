"use strict";

(() => {
  const keys = ["linguisticDifficulty", "conceptualDifficulty", "structuralComplexity", "contextualDistance", "clarityOfExposition", "ideaDensity", "ideaDepth", "originality", "explanatoryPower"];
  function booksScore(evaluation, pages, words) {
    const values = keys.map(name => evaluation?.[name]);
    const complete = slice => slice.every(Number.isFinite);
    const a = values.slice(0, 5), b = values.slice(5);
    const difficulty = complete(a) ? a[0] * a[1] * a[2] * a[3] / Math.max(1, a[4]) : null;
    const value = complete(b) ? b.reduce((product, n) => product * n, 1) : null;
    const volume = Number.isFinite(pages) && pages > 0 && Number.isFinite(words) && words > 0 ? pages * words / 100 : 1;
    const round = number => Math.round(number * 10) / 10;
    const calculate = raw => {
      if (raw == null) return null;
      const base = round(raw);
      return { base, index: round(raw * volume), normalized: round(Math.min(10, base ** 0.25)) };
    };
    return { difficulty: calculate(difficulty), value: calculate(value), volume };
  }
  window.HubBookScore = booksScore;
})();
