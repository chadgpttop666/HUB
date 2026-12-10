"use strict";

const bookStatuses = { planned: "В планах", reading: "Читаю", read: "Прочитано", dropped: "Брошено" };
const bookFactors = [
  ["linguisticDifficulty", "Язык", "Сложность лексики, синтаксиса и стиля."],
  ["conceptualDifficulty", "Понятия", "Сложность понятий и уровень абстракции."],
  ["structuralComplexity", "Структура", "Сложность композиции и последовательности аргументов."],
  ["contextualDistance", "Контекст", "Объём предварительных знаний об эпохе и предмете."],
  ["clarityOfExposition", "Ясность", "Насколько последовательно и понятно изложена мысль. Высокая оценка снижает сложность."],
  ["ideaDensity", "Плотность идей", "Количество содержательных идей на единицу текста."],
  ["ideaDepth", "Глубина идей", "Насколько далеко автор развивает каждую идею."],
  ["originality", "Оригинальность", "Самостоятельность идей, подходов и выводов."],
  ["explanatoryPower", "Объяснительная сила", "Насколько хорошо идеи помогают понять предмет."],
];
const bookId = value => typeof value === "string" && /^[a-zA-Z0-9._-]{1,90}$/.test(value) && ![".", ".."].includes(value);
const bookText = (value, limit) => typeof value === "string" ? value.trim().slice(0, limit) : "";
const bookNumber = (value, limit, min = 0) => {
  if (value === "" || value == null) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= min && number <= limit ? number : null;
};
const bookDate = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value ? value : "";
const bookLabels = value => [...new Set((Array.isArray(value) ? value : bookText(value, 800).split(","))
  .map(word => bookText(word, 60)).filter(Boolean))].slice(0, 20);

function normalizeBook(raw) {
  if (!bookId(raw?.id) || !bookText(raw.title, 180)) throw Error("У книги отсутствуют идентификатор или название");
  const pages = bookNumber(raw.pages, 50000, 1);
  return { v: 1, id: raw.id, title: bookText(raw.title, 180), author: bookText(raw.author, 150),
    edition: bookText(raw.edition, 150), status: Object.hasOwn(bookStatuses, raw.status) ? raw.status : "planned",
    year: bookNumber(raw.year, 9999, 1), pages, wordsPerPage: bookNumber(raw.wordsPerPage, 100000, 1),
    progress: bookNumber(raw.progress, pages ?? 50000), genres: bookLabels(raw.genres), tags: bookLabels(raw.tags),
    started: bookDate(raw.started), finished: bookDate(raw.finished), cover: raw.cover === true };
}
function normalizeEvaluation(raw) {
  return { v: 1, formula: "bookmeter-v1", overallScore: bookNumber(raw?.overallScore, 10, 1),
    ...Object.fromEntries(bookFactors.map(([key]) => [key, bookNumber(raw?.[key], 5, 1)])) };
}
function normalizeReview(raw) {
  return { v: 1, title: bookText(raw?.title, 140), intro: bookText(raw?.intro, 600), body: bookText(raw?.body, 15000) };
}

const booksScore = window.HubBookScore;
