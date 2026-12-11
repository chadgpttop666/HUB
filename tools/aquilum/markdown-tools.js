import { EditorSelection, Prec } from "@codemirror/state";
import { keymap } from "@codemirror/view";
import { indentMore, indentLess, moveLineUp, moveLineDown, toggleLineComment } from "@codemirror/commands";
import { insertNewlineContinueMarkup, deleteMarkupBackward } from "@codemirror/lang-markdown";
import { search, searchKeymap } from "@codemirror/search";

const wrap = (before, after = before, placeholder = "текст") => view => {
  view.dispatch(view.state.changeByRange(range => {
    const doc = view.state.doc;
    if (range.from >= before.length && doc.sliceString(range.from - before.length, range.from) === before &&
        doc.sliceString(range.to, range.to + after.length) === after) {
      return {
        changes: [{ from: range.from - before.length, to: range.from }, { from: range.to, to: range.to + after.length }],
        range: EditorSelection.range(range.anchor - before.length, range.head - before.length),
      };
    }
    const selected = doc.sliceString(range.from, range.to) || placeholder;
    return {
      changes: { from: range.from, to: range.to, insert: before + selected + after },
      range: EditorSelection.range(range.from + before.length, range.from + before.length + selected.length),
    };
  }));
  return true;
};

function toggleTask(view) {
  const match = /^(\s*(?:(?:[-+*]|\d+\.)\s+)?)(?:\[([ xX])\]\s+)?/;
  view.dispatch(view.state.changeByRange(range => {
    const line = view.state.doc.lineAt(range.head);
    const [prefix, bullet, checked] = line.text.match(match);
    const marker = /\S/.test(bullet) ? bullet : bullet + "- ";
    const replacement = marker + (checked?.toLowerCase() === "x" ? "[ ] " : checked === " " ? "[x] " : "[ ] ");
    const diff = replacement.length - prefix.length;
    return {
      changes: { from: line.from, to: line.from + prefix.length, insert: replacement },
      range: EditorSelection.cursor(Math.max(line.from + replacement.length, range.head + diff)),
    };
  }));
  return true;
}

const code = "`";
export const markdownEditing = [
  search({ top: true }),
  Prec.high(keymap.of([
    { key: "Enter", run: insertNewlineContinueMarkup },
    { key: "Backspace", run: deleteMarkupBackward },
    { key: "Tab", run: indentMore, shift: indentLess },
    { key: "Mod-]", run: indentMore },
    { key: "Mod-[", run: indentLess },
    { key: "Mod-b", run: wrap("**") },
    { key: "Mod-i", run: wrap("*") },
    { key: "Mod-k", run: wrap("[", "](https://)", "название ссылки") },
    { key: "Mod-Shift-k", run: wrap("[[", "]]", "Название заметки") },
    { key: "Mod-Shift-h", run: wrap("==") },
    { key: "Mod-Shift-x", run: wrap("~~") },
    { key: "Mod-Shift-c", run: wrap(code) },
    { key: "Mod-l", run: toggleTask },
    { key: "Alt-ArrowUp", run: moveLineUp },
    { key: "Alt-ArrowDown", run: moveLineDown },
    { key: "Mod-/", run: toggleLineComment },
    ...searchKeymap,
  ])),
];

const fence = code.repeat(3);
const examples = [
  ["Заголовки", "# Тема\n## Раздел", ""],
  ["Выделение", "**Жирный**\n*Курсив*\n~~Зачёркнутый~~\n==Подсветка==", "Ctrl+B / Ctrl+I / Ctrl+Shift+X / Ctrl+Shift+H"],
  ["Списки", "- Пункт\n  - Подпункт\n\n1. Первый\n2. Второй", "Enter продолжает список. На пустом пункте Enter завершает список. Tab и Shift+Tab меняют отступ."],
  ["Задачи", "- [ ] Сделать\n- [x] Выполнено", "Ctrl+L меняет отметку задачи."],
  ["Ссылки", "[Документация](https://example.com)\n[[Название заметки]]\n![[Название заметки]]", "Ctrl+K / Ctrl+Shift+K"],
  ["Цитаты", "> Текст цитаты", ""],
  ["Код", code + "код" + code + "\n\n" + fence + "js\nconsole.log('Пример');\n" + fence, "Ctrl+Shift+C оформляет выделение как код."],
  ["Таблица", "| Поле | Значение |\n| --- | --- |\n| Тема | История |", ""],
  ["Свойства", "---\ntags: [проект]\nstatus: черновик\n---", "Свойства размещаются в начале файла."],
];

export function wireMarkdownHelp(dialog, insert) {
  const list = dialog.querySelector("[data-markdown-examples]");
  examples.forEach(([heading, sample, hint]) => {
    const section = document.createElement("section");
    const title = document.createElement("h3");
    title.textContent = heading;
    const source = document.createElement("pre");
    source.textContent = sample;
    const note = document.createElement("p");
    note.className = "hub-hint";
    note.textContent = hint;
    if (!hint) note.hidden = true;
    const add = document.createElement("button");
    add.type = "button";
    add.className = "hub-btn hub-btn--sm hub-btn--quiet";
    add.textContent = "Вставить пример";
    add.onclick = () => { dialog.close(); insert(sample); };
    section.append(title, source, note, add);
    list.append(section);
  });
}
