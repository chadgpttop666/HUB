"use strict";

(() => {
  const msDay = 86400000;
  const localDate = date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  const noon = date => new Date(date + "T12:00");
  const shift = (date, offset) => {
    const value = noon(date);
    value.setDate(value.getDate() + offset);
    return localDate(value);
  };
  const validDate = date => typeof date === "string" && /^20\d\d-\d\d-\d\d$/.test(date) && localDate(noon(date)) === date;
  const daysBetween = (a, b) => (Date.parse(b) - Date.parse(a)) / msDay;
  const dates = ({ first, after }) => Array.from({ length: Math.max(0, daysBetween(first, after)) }, (_, i) => shift(first, i));
  const startOf = (date, utc) => +new Date(date + (utc ? "T00:00Z" : "T00:00"));
  const units = { time: "мин", count: "", percent: "%", days: "дн", number: "" };
  const operations = { sum: "Сумма", avg: "Среднее", median: "Медиана", min: "Минимум", max: "Максимум", count: "Количество" };
  const measures = {
    minutes: { source: "chronos", title: "Время занятий", unit: "time" },
    priorityMinutes: { source: "chronos", title: "Время по приоритетным категориям", unit: "time" },
    sessions: { source: "chronos", title: "Сессии Хроноса", unit: "count" },
    duration: { source: "chronos", title: "Длительность завершённых сессий", unit: "time", default: "avg" },
    goalRate: { source: "my-day", title: "Выполнение целей", unit: "percent", ratio: true },
    marked: { source: "my-day", title: "Цели с отметкой", unit: "percent", ratio: true },
    dailyDone: { source: "my-day", title: "Достигнутые цели", unit: "count" },
    reviewsDone: { source: "my-day", title: "Завершённые ревью", unit: "count" },
    built: { source: "lists", title: "Создано задач", unit: "count" },
    taskDelta: { source: "lists", title: "Создано минус завершено", unit: "count" },
    diaryCoverage: { source: "my-day", title: "Заполнение дневника", unit: "percent", ratio: true },
    processedDay: { source: "inbox", title: "Разобрано за 24 часа", unit: "percent", ratio: true },
    completed: { source: "lists", title: "Завершено задач", unit: "count" },
    steps: { source: "lists", title: "Завершено шагов проектов", unit: "count" },
    lead: { source: "lists", title: "Дни до выполнения", unit: "days", default: "median" },
    answers: { source: "review", title: "Ответы в Повторении", unit: "count" },
    graded: { source: "review", title: "Оценённые ответы", unit: "count" },
    reviewSessions: { source: "review", title: "Подходы в Повторении", unit: "count" },
    remembered: { source: "review", title: "Доля ответов «Помню»", unit: "percent", ratio: true },
    study: { source: "review", title: "Время повторения", unit: "time" },
    studyDiary: { source: "my-day", title: "Время учебных блоков", unit: "time" },
    studyAverage: { source: "my-day", title: "Учёба за день с данными", unit: "time", default: "avg" },
    notes: { source: "knowledge", title: "Создано заметок", unit: "count" },
    notesCreated: { source: "knowledge", title: "Создано заметок в Хабе", unit: "count" },
    editedNotes: { source: "knowledge", title: "Последние изменения заметок", unit: "count" },
    captured: { source: "inbox", title: "Добавлено в Корзину", unit: "count" },
    moved: { source: "inbox", title: "Перенесено из Корзины", unit: "count" },
    discarded: { source: "inbox", title: "Удалено из Корзины", unit: "count" },
    inboxDestination: { source: "inbox", title: "Куда перенесены записи", unit: "count" },
    diaryMinutes: { source: "my-day", title: "Время в дневнике", unit: "time" },
    diaryMarks: { source: "my-day", title: "Отметки в дневнике", unit: "count" },
    diaryDays: { source: "my-day", title: "Дни с записями в дневнике", unit: "count" },
    obligations: { source: "calendar", title: "Обязательства календаря", unit: "count" },
    plannedTime: { source: "calendar", title: "Время по календарю", unit: "time" },
    activeDays: { source: "chronos", title: "Дни с занятиями", unit: "count" },
    activeAverage: { source: "chronos", title: "Среднее время в день с занятиями", unit: "time", default: "avg" },
    booksRead: { source: "books", title: "Прочитано книг", unit: "count" },
    readingTime: { source: "books", title: "Время чтения", unit: "time" },
    bookDifficulty: { source: "books", title: "Сложность прочитанных книг", unit: "number" },
    bookValue: { source: "books", title: "Ценность прочитанных книг", unit: "number" },
    bookEfficiency: { source: "books", title: "Сложность на единицу ценности", unit: "number", ratio: true, ratioScale: 1 },
    bookGenres: { source: "books", title: "Прочитанные книги по жанрам", unit: "count", default: "sum" },
  };
  const sourceNames = { chronos: "Хронос", "my-day": "Мой день", lists: "9 списков и проекты", review: "Повторение",
    knowledge: "База знаний", inbox: "Корзина", calendar: "Календарь", books: "Книги", external: "Другие приложения" };
  const registerMetrics = metrics => {
    for (const [id, item] of Object.entries(metrics || {})) {
      if (/^ext_[a-f0-9]+_[a-z0-9_]+$/.test(id) && ownUnit(item.unit) && typeof item.title === "string") {
        measures[id] = { source: "external", title: item.title, unit: item.unit };
      }
    }
  };
  const ownUnit = value => Object.hasOwn(units, value);
  const charts = { number: "Число", table: "Таблица", bars: "Столбцы", line: "Линия", rank: "Рейтинг", ring: "Кольцо",
    stacked: "Составные столбцы", percent: "Составные столбцы, %", heat: "День недели × час", calendar: "Календарь активности",
    histogram: "Распределение сессий", box: "Диаграмма размаха" };

  function activityColors(rows) {
    const names = [...new Set(rows.map(row=>row.activity))].sort();
    return Object.fromEntries(names.map((name,i)=>[name, `hsl(${(i*137.508+34)%360} 60% 65%)`]));
  }

  function range(settings, now = new Date()) {
    const today = settings.utc ? now.toISOString().slice(0, 10) : localDate(now);
    const anchor = validDate(settings.anchor) && settings.anchor < today ? settings.anchor : today;
    let first = anchor, through = anchor;
    const lengths = { week:7, month:30, quarter:90, year:365 };
    if (Object.hasOwn(lengths, settings.period)) {
      first = shift(anchor, 1 - lengths[settings.period]);
    } else if (settings.period === "custom") {
      if (!validDate(settings.first) || !validDate(settings.through)) throw Error("Укажите начало и конец диапазона");
      ({ first, through } = settings);
    } else if (settings.period !== "day") first = shift(anchor, -(Math.min(366, Math.max(1, Number(settings.recent) || 14)) - 1));
    through = through > today ? today : through;
    const after = shift(through, 1);
    const count = daysBetween(first, after);
    if (count < 1 || count > 366) throw Error("Выберите прошедший период от 1 до 366 дней");
    return { first, after, through, partial: through === today };
  }

  function comparison(settings, primary, now = new Date()) {
    if (!settings.compare || settings.compare === "off") return null;
    const days = daysBetween(primary.first, primary.after);
    if (settings.compare === "custom") {
      if (!validDate(settings.compareFrom)) throw Error("Выберите начало периода сравнения");
      const after = shift(settings.compareFrom, days);
      if (after > (settings.utc ? now.toISOString().slice(0, 10) : localDate(now))) throw Error("Выберите период сравнения из завершённых дней");
      return { first: settings.compareFrom, after, through: shift(after, -1), partial: false };
    }
    return { first: shift(primary.first, -days), after: primary.first, through: shift(primary.first, -1), partial: false };
  }

  function timeOnly(card) {
    const tracked = metric => measures[metric]?.source === "chronos";
    if (card.metric !== "formula") return tracked(card.metric);
    const check = node => node.metric ? tracked(node.metric) : !node.op || check(node.left) && check(node.right);
    return check(parseFormula(card.formula));
  }

  function cutoff(day, now, utc = false) {
    const clock = new Date(startOf(day, utc));
    return utc ? clock.setUTCHours(now.getUTCHours(), now.getUTCMinutes(), now.getUTCSeconds(), now.getUTCMilliseconds())
      : clock.setHours(now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds());
  }

  function percentile(values, proportion) {
    if (!values.length) return null;
    const xs = [...values].sort((a, b) => a - b);
    const p = (xs.length - 1) * proportion, i = Math.floor(p);
    return xs[i] + (xs[Math.ceil(p)] - xs[i]) * (p - i);
  }

  function aggregate(values, operation) {
    const xs = values.filter(Number.isFinite);
    if (!xs.length) return null;
    if (operation === "median") return percentile(xs, 0.5);
    if (operation === "min") return Math.min(...xs);
    if (operation === "max") return Math.max(...xs);
    if (operation === "count") return xs.length;
    const sum = xs.reduce((a, b) => a + b, 0);
    return operation === "avg" ? sum / xs.length : sum;
  }

  function tracked(data, card, span, now) {
    const rows = [], clipped = [];
    const begin = startOf(span.first, card.utc), finish = startOf(span.after, card.utc);
    const byDate = card.utc ? ms => new Date(ms).toISOString().slice(0, 10) : ms => localDate(new Date(ms));
    const labels = record => ({ category: data.categories.get(data.categoryFor(record.name)) || "Без категории", activity: record.name });
    const samples = [];
    let overlap = 0;
    for (const part of window.HubStatisticsModel.intervals(data.records, begin, finish, now)) {
      const { record, start, end } = part;
      if (card.activity && record.name !== card.activity) continue;
      if (card.category && data.categoryFor(record.name) !== card.category) continue;
      if (card.metric === "priorityMinutes" && !data.priorityCategories?.has(data.categoryFor(record.name))) continue;
      overlap += part.overlap;
      const group = labels(record);
      if (record.startedAt >= begin && record.startedAt < finish) {
        if (card.metric === "sessions") rows.push({ date: byDate(record.startedAt), value: 1, ...group });
        if (Number.isFinite(record.endedAt) && record.endedAt <= Math.min(now, finish)) {
          const value = (record.endedAt - record.startedAt) / 60000;
          samples.push(value);
          if (card.metric === "duration") rows.push({ date: byDate(record.startedAt), value, ...group });
        }
      }
      if (end <= start) continue;
      clipped.push({ start, end });
      if (!["minutes", "priorityMinutes", "activeDays", "activeAverage"].includes(card.metric)) continue;
      for (let cursor = start; cursor < end;) {
        const date = byDate(cursor), cut = Math.min(end, startOf(shift(date, 1), card.utc));
        if (cursor >= cut) break;
        rows.push({ date, start: cursor, end: cut, value: (cut - cursor) / 60000, ...group });
        cursor = cut;
      }
    }
    return { rows, clipped, samples, overlap };
  }

  function reported(data, metric) {
    const report = data.report;
    if (metric.startsWith("ext_")) return report.metrics?.[metric]?.rows || [];
    const flat = (key, value) => (report[key] || []).flatMap(row => {
      const result = value(row);
      return result == null ? [] : [{ date: row.date, value: result }];
    });
    const ratios = (key, numbers) => (report[key] || []).flatMap(row => {
      const [num, den] = numbers(row);
      return den > 0 ? [{ date: row.date, value: 100 * num / den, num, den }] : [];
    });
    switch (metric) {
      case "goalRate": return ratios("goals", row => [row.done, row.total]);
      case "marked": return ratios("goals", row => [row.total - row.pending, row.total]);
      case "dailyDone": return flat("goals", row => row.total || row.skipped ? row.done : null);
      case "reviewsDone": return flat("goals", row => row.closed ? 1 : row.total ? 0 : null);
      case "built": return flat("tasks", row => report.available?.lists ? row.created : null);
      case "taskDelta": return flat("tasks", row => report.available?.lists ? row.created - row.completed : null);
      case "diaryCoverage": return ratios("studyDays", row => [Number(row.filled), 1]);
      case "processedDay": return ratios("inboxDays", row => [row.quick, row.eligible]);
      case "completed": return flat("tasks", row => report.available?.lists ? row.completed : null);
      case "steps": return flat("tasks", row => report.available?.lists ? row.steps : null);
      case "lead": return (report.tasks || []).flatMap(row => row.leadTimes.map(value => ({ date: row.date, value })));
      case "answers": return flat("reviews", row => row.answers || null);
      case "graded": return flat("reviews", row => row.graded || null);
      case "reviewSessions": return flat("reviews", row => row.sessions || null);
      case "remembered": return ratios("reviews", row => [row.remembered, row.graded]);
      case "study": return flat("reviews", row => row.seconds ? row.seconds / 60 : null);
      case "studyDiary": return flat("studyDays", row => row.minutes);
      case "studyAverage": return flat("studyDays", row => row.minutes);
      case "notes": return flat("creations", row => report.available?.knowledge ? row.knowledgeNotes : null);
      case "notesCreated": return flat("creations", row => report.available?.knowledge || report.available?.lists ? row.knowledgeNotes + row.listNotes : null);
      case "editedNotes": return flat("creations", row => report.available?.knowledge ? row.knowledgeEdited : null);
      case "captured": return flat("inboxDays", row => row.added);
      case "moved": return flat("inboxDays", row => row.moved);
      case "discarded": return flat("inboxDays", row => row.trashed);
      case "inboxDestination": return (report.inbox?.destinationDays || []).map(row => ({ date: row.date, activity: row.title, value: row.count }));
      case "diaryMinutes": return (report.diary || []).filter(row => Number.isFinite(row.minutes))
        .map(row => ({ date: row.date, activity: row.title, value: row.minutes }));
      case "diaryMarks": return (report.diary || []).filter(row => typeof row.value === "boolean" || typeof row.value === "string")
        .map(row => ({ date: row.date, activity: row.title, value: Number(row.value !== false && row.value !== "Отдых") }));
      case "diaryDays": return flat("studyDays", row => Number(row.filled));
      case "obligations": return report.plans.filter(row => row.time).map(row => ({ date: row.date, value: 1 }));
      case "plannedTime": return flat("plans", row => row.minutes);
      case "booksRead": return flat("books", row => row.read);
      case "readingTime": return flat("books", row => row.minutes);
      case "bookDifficulty": return flat("books", row => row.difficulty);
      case "bookValue": return flat("books", row => row.value);
      case "bookEfficiency": return ratios("books", row => [row.pairedDifficulty, row.pairedValue]);
      case "bookGenres": return (report.books || []).flatMap(row => Object.entries(row.genres).map(([genre, value]) => ({ date: row.date, genre, value })));
      default: return [];
    }
  }

  function series(card, raw, span, now = Date.now()) {
    const data = { ...raw, report: { ...raw.report, inboxDays: raw.report.inbox?.days || [] } };
    if (card.metric === "formula") return evaluateFormula(card, data, span, now);
    const metric = measures[card.metric];
    if (!metric) return { points: [], rows: [], daily: [], samples: [], clipped: [], value: null, unit: "number" };
    const { rows, clipped, samples, overlap = 0 } = metric.source === "chronos" ? tracked(data, card, span, now)
      : { rows: reported(data, card.metric), clipped: [], samples: [] };
    let filtered = rows.filter(row => row.date >= span.first && row.date < span.after);
    if (["activeDays", "activeAverage"].includes(card.metric)) {
      const byDate = new Map();
      for (const { date, value } of filtered) byDate.set(date, (byDate.get(date) || 0) + value);
      filtered = [...byDate].map(([date, value]) => ({ date, value: card.metric === "activeDays" ? 1 : value }));
    }
    const numbered = card.op === "count";
    const unit = numbered ? "count" : metric.unit;
    const reduce = items => {
      if (!metric.ratio) return aggregate(items.map(item => item.value), card.op || metric.default || "sum");
      const den = items.reduce((sum, item) => sum + item.den, 0);
      return den ? (metric.ratioScale ?? 100) * items.reduce((sum, item) => sum + item.num, 0) / den : null;
    };
    const group = row => {
      if (["category", "activity", "genre"].includes(card.group)) return row[card.group] || "—";
      if (card.group === "month") return row.date.slice(0, 7);
      if (card.group === "seven") return shift(span.first, 7 * Math.floor(daysBetween(span.first, row.date) / 7));
      if (card.group === "week") return shift(row.date, -((noon(row.date).getDay() + 6) % 7));
      if (card.group === "weekday") return String((noon(row.date).getDay() + 6) % 7);
      return row.date;
    };
    const point = (label, items, date = items[0]?.date) => {
      const result = { label, date, value: reduce(items) };
      if (metric.ratio) {
        result.num = items.reduce((sum, item) => sum + item.num, 0);
        result.den = items.reduce((sum, item) => sum + item.den, 0);
      }
      return result;
    };
    const batches = new Map();
    for (const row of filtered) {
      const label = group(row);
      if (!batches.has(label)) batches.set(label, []);
      batches.get(label).push(row);
    }
    const labels = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
    let points = [...batches].map(([label, items]) => point(label, items))
      .sort((a, b) => a.label.localeCompare(b.label, "ru"));
    if (card.group === "seven") {
      points = dates(span).filter((_,i)=>i%7===0).map(date => {
        const last = shift(date,6);
        return point(date + " — " + (last > span.through ? span.through : last), batches.get(date)||[], date);
      });
    }
    if (card.group === "weekday") points = points.map(row => ({ ...row, label: labels[Number(row.label)] }));
    if (card.chart === "rank") points = points.sort((a, b) => b.value - a.value);
    const byDay = new Map();
    for (const row of filtered) {
      if (!byDay.has(row.date)) byDay.set(row.date, []);
      byDay.get(row.date).push(row);
    }
    const daily = dates(span).map(date => point(date, byDay.get(date) || [], date));
    if (card.group === "day" && ["line", "bars", "calendar"].includes(card.chart)) points = daily;
    if (card.trend === "cumulative") {
      let sum = 0, num = 0, den = 0;
      if (metric.ratio) {
        points = points.map(item => {
          num += item.num;
          den += item.den;
          return { ...item, num, den, value: den ? (metric.ratioScale ?? 100) * num / den : null };
        });
      } else if ((card.op || metric.default || "sum") === "sum" || numbered) {
        points = points.map(item => item.value === null ? item : { ...item, value: sum += item.value });
      }
    } else if (card.trend === "avg7" || card.trend === "avg30") {
      const width = card.trend === "avg7" ? 7 : 30;
      points = points.map((item, index) => {
        const window = points.slice(Math.max(0, index - width + 1), index + 1);
        const trend = metric.ratio ? reduce(window) : aggregate(window.map(row => row.value), "avg");
        return { ...item, trend, observations: window.filter(row => row.value != null).length };
      });
    }
    return { value: reduce(filtered), points, rows: filtered, daily, clipped, samples, overlap, unit, source: metric.source === "external" ? null : metric.source,
      numerator: metric.ratio ? filtered.reduce((sum, row) => sum + row.num, 0) : null,
      denominator: metric.ratio ? filtered.reduce((sum, row) => sum + row.den, 0) : null };
  }

  function parseFormula(input) {
    if (typeof input !== "string" || input.length > 200) throw Error("Введите формулу до 200 знаков");
    const tokens = input.match(/[a-zA-Z][a-zA-Z0-9_]*|\d+(?:\.\d+)?|[()+*/-]|[^\s]/g) || [];
    let i = 0;
    const term = () => {
      const token = tokens[i++];
      if (token === "(") {
        const value = expression();
        if (tokens[i++] !== ")") throw Error("Закройте скобку");
        return value;
      }
      if (/^\d+(?:\.\d+)?$/.test(token || "")) return { value: Number(token), unit: "number" };
      if (Object.hasOwn(measures, token || "")) return { metric: token, unit: measures[token].unit };
      throw Error(`Неизвестный показатель ${token || "в конце формулы"}`);
    };
    const combine = (left, op, right) => {
      const a = left.unit, b = right.unit;
      if ((op === "+" || op === "-") && a === b) return { left, op, right, unit: a };
      if (op === "*" && (a === "number" || b === "number")) return { left, op, right, unit: a === "number" ? b : a };
      if (op === "/" && (a === b || b === "number")) return { left, op, right, unit: a === b ? "number" : a };
      throw Error("Единицы показателей несовместимы для этой операции");
    };
    const product = () => {
      let node = term();
      while (tokens[i] === "*" || tokens[i] === "/") { const op = tokens[i++]; node = combine(node, op, term()); }
      return node;
    };
    const expression = () => {
      let node = product();
      while (tokens[i] === "+" || tokens[i] === "-") { const op = tokens[i++]; node = combine(node, op, product()); }
      return node;
    };
    const node = expression();
    if (i !== tokens.length) throw Error("Проверьте формулу после показателя");
    return node;
  }

  function evaluateFormula(card, data, span, now) {
    const node = parseFormula(card.formula), cache = new Map();
    const calc = (item, index) => {
      if (item.metric) {
        if (!cache.has(item.metric)) cache.set(item.metric, series({ metric: item.metric, group: "day", chart: "line" }, data, span, now));
        const metric = cache.get(item.metric);
        return index === undefined ? metric.value : metric.daily[index]?.value;
      }
      if (!item.op) return item.value;
      const a = calc(item.left, index), b = calc(item.right, index);
      if (!Number.isFinite(a) || !Number.isFinite(b) || item.op === "/" && b === 0) return null;
      const result = { "+": () => a + b, "-": () => a - b, "*": () => a * b, "/": () => a / b }[item.op]();
      return Number.isFinite(result) ? result : null;
    };
    const points = dates(span).map((date, index) => ({ date, label: date, value: calc(node, index) }));
    return { value: calc(node), points, daily: points, unit: node.unit, rows: [], clipped: [], samples: [] };
  }

  function format(value, unit) {
    if (!Number.isFinite(value)) return "Нет данных";
    if (unit === "time") return window.HubStatisticsModel.duration(value * 60000);
    return new Intl.NumberFormat("ru", { maximumFractionDigits: 2 }).format(value) + (units[unit] ? ` ${units[unit]}` : "");
  }

  window.HubDashboardModel = Object.freeze({ cutoff, timeOnly, activityColors, range, comparison, dates, shift, validDate, localDate, startOf, units, operations,
    measures, sourceNames, registerMetrics, charts, series, aggregate, percentile, parseFormula, format });
})();
