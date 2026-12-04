/* Сочетания Хаба и редактор в настройках. */
const H = window.HubUI;
const K = window.HubKeys;
const groups = [
  ["Основные", [
    ["globalCapture", "Мысль из любой программы", "Ctrl+Alt+Space"],
    ["globalChronos", "Быстрое меню Хроноса", "Ctrl+Alt+KeyJ"],
    ["capture", "К строке ввода", "Ctrl+Space"],
    ["command", "Командная строка", "Ctrl+KeyK"],
    ["lock", "Заблокировать Хаб", "Ctrl+KeyL"],
  ]],
  ["Ввод и навигация", [
    ["submit", "Сохранить мысль из строки Хаба", "Enter"],
    ["undo", "Отменить запись или перенос из Корзины", "Ctrl+KeyZ"],
    ["todayCapture", "К строке ввода на «Сегодня»", "Slash"],
    ["back", "Назад из приложения или на «Сегодня»", "Escape"],
  ]],
  ["Открытие приложений по номеру", Array.from({ length: 9 }, (_, i) => [`app:${i + 1}`, `Открыть приложение №${i + 1}`, `Alt+Digit${i + 1}`])],
  ["Разбор корзины", [
    ["snooze", "Отложить мысль", "KeyS"],
    ["delete", "Переместить мысль в мусор", "Delete"],
    ["previous", "Предыдущая мысль", "ArrowLeft"],
    ["next", "Следующая мысль", "ArrowRight"],
    ...Array.from({ length: 9 }, (_, i) => [`target:${i + 1}`, `Перенести в пункт №${i + 1}`, `Digit${i + 1}`]),
  ]],
];
const entries = groups.flatMap(([, rows], scope) => rows.map(([id, label, value]) => ({ id, label, value, scope })));
const byId = new Map(entries.map(entry => [entry.id, entry]));
const pass = id => byId.get(id).scope === 0 || byId.get(id).scope === 2;
const isGlobal = id => id === "globalCapture" || id === "globalChronos";
const presets = Object.fromEntries(entries.map(({ id, value }) => [id, value]));
const caption = { Space: "Пробел", Escape: "Esc", Delete: "Del", Backspace: "Backspace", Slash: "/", Backslash: "\\", Meta: "Win",
  ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", ArrowDown: "↓", Period: ".", Comma: ",", Semicolon: ";",
  Quote: "'", Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Backquote: "`" };
const translations = parts => parts.split("+").map(key => caption[key] || key.replace(/^(Key|Digit)/, ""));
export const shortcutLabels = combo => translations(combo);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const shortcutKbd = combo => translations(combo).map(label => `<kbd class="hub-kbd">${esc(label)}</kbd>`).join("");
export const shortcutLabel = combo => translations(combo).join("+");

let bindings = { ...presets };
export const getShortcut = id => bindings[id];
export function loadShortcuts(local, desktop) {
  bindings = { ...presets };
  for (const { id } of entries) {
    const native = id === "globalCapture" ? desktop?.captureShortcut : id === "globalChronos" ? desktop?.chronosShortcut : undefined;
    const value = native ?? local?.[id];
    if (typeof value === "string" && value) bindings[id] = value;
  }
}
export const shellShortcuts = (chronosFallback = false) => Object.fromEntries(entries
  .filter(({ id }) => id === "back" || pass(id) && (!isGlobal(id) || id === "globalChronos" && chronosFallback)).map(({ id }) => [id, bindings[id]]));
export const matchShellKey = (event, keys) => K.match(event, keys);
export const matchesKey = (event, id) => K.chord(event) === bindings[id];
export function triageShortcut(event) {
  const keys = groups[3][1];
  const chord = K.chord(event);
  return keys.find(([id]) => bindings[id] === chord)?.[0];
}

export function renderShortcuts(desktop) {
  const rows = items => `<ul class="hub-list hub-list--divided shell-shortcut-list">${items.map(([id, label]) => `<li>
    <span>${esc(label)}</span><button type="button" class="hub-btn hub-btn--sm" data-shortcut="${id}" aria-label="Изменить сочетание для команды «${esc(label)}»">${shortcutKbd(getShortcut(id))}</button></li>`).join("")}</ul>`;
  return `<section class="shell-section" id="settings-shortcuts"><h2 class="hub-section-title">Горячие клавиши</h2>
    <p class="hub-muted">Нажмите на сочетание и задайте своё. Настройки действуют на этом компьютере.</p>
    ${desktop?.captureAvailable === false ? '<p class="hub-hint hub-hint--warning">Системное сочетание для записи мысли недоступно. Попробуйте назначить другое.</p>' : ""}
    ${desktop?.chronosAvailable === false ? '<p class="hub-hint hub-hint--warning">Сочетание Хроноса сейчас работает внутри Хаба. Чтобы вызвать меню из любой программы, назначьте свободное сочетание.</p>' : ""}
    ${rows(groups[0][1])}
    ${groups.slice(1).map(([title, items]) => `<details class="shell-details shell-shortcut-group"><summary>${title}</summary>${rows(items)}</details>`).join("")}
  </section>`;
}

export function editShortcut(id, save) {
  const entry = byId.get(id);
  if (!entry) return;
  const dlg = document.createElement("dialog");
  dlg.className = "hub-dialog";
  dlg.setAttribute("aria-labelledby", "shortcut-title");
  dlg.innerHTML = `<h2 class="hub-dialog__title" id="shortcut-title">${esc(entry.label)}</h2>
    <p class="hub-dialog__body">Выберите поле, затем нажмите новое сочетание.</p>
    <button type="button" class="hub-btn shell-shortcut-recorder" data-record aria-label="Нажмите новое сочетание" autofocus>${shortcutKbd(bindings[id])}</button>
    <p class="hub-hint" role="status" data-shortcut-message></p>
    <form method="dialog" class="hub-dialog__actions">
      <button class="hub-btn hub-btn--quiet" value="cancel">Отмена</button>
      <button type="button" class="hub-btn" data-default>По умолчанию</button>
      <button type="button" class="hub-btn hub-btn--primary" data-save disabled>Сохранить</button>
    </form>`;
  const recorder = dlg.querySelector("[data-record]");
  const message = dlg.querySelector("[data-shortcut-message]");
  const submit = dlg.querySelector("[data-save]");
  let next = bindings[id];
  function select(value) {
    next = value;
    recorder.innerHTML = shortcutKbd(value);
    const duplicate = entries.find(other => other.id !== id && bindings[other.id] === value
      && (pass(id) || pass(other.id) || (entry.scope === 3 && other.scope === 3)
        || (id === "back" && other.scope === 3) || (other.id === "back" && entry.scope === 3)
        || (["submit", "undo"].includes(id) && ["submit", "undo"].includes(other.id))));
    const hasModifier = /(?:^|\+)(Ctrl|Alt|Meta)\+/.test(value);
    const error = value.endsWith("F12") ? "F12 открывает инструменты разработчика."
      : isGlobal(id) && !hasModifier ? "Для системной клавиши добавьте Ctrl, Alt или Win."
      : pass(id) && !hasModifier && !/^(?:Shift\+)?F\d+$/.test(value) ? "Добавьте Ctrl, Alt или Win, либо выберите функциональную клавишу."
      : duplicate ? `Это сочетание уже назначено команде «${duplicate.label}».` : "";
    message.textContent = error;
    submit.disabled = !!error || value === bindings[id];
  }
  recorder.addEventListener("keydown", event => {
    const value = K.chord(event);
    if (!value) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) select(value);
  });
  dlg.querySelector("[data-default]").addEventListener("click", () => select(presets[id]));
  submit.addEventListener("click", async () => {
    const buttons = [...dlg.querySelectorAll("button")];
    buttons.forEach(b => { b.disabled = true; });
    dlg.setAttribute("aria-busy", "true");
    try {
      await save(id, next);
      dlg.close();
    } catch (error) {
      message.textContent = error.message || String(error);
      buttons.forEach(b => { b.disabled = false; });
    } finally {
      dlg.removeAttribute("aria-busy");
    }
  });
  dlg.addEventListener("cancel", event => { if (dlg.hasAttribute("aria-busy")) event.preventDefault(); });
  dlg.addEventListener("close", () => dlg.remove(), { once: true });
  document.body.appendChild(dlg);
  dlg.showModal();
}
