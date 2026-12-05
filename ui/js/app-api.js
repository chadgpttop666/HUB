/* Разрешённые операции приложений над календарём, напоминаниями и выбранными файлами. */
import { core } from "./core.js";

const idPattern = /^[a-z0-9_-]{1,32}$/;
const appPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const reminderKinds = new Set(["silent", "normal", "alarm"]);
const maxDate = 32_503_680_000_000;
export const attachmentLimits = { count: 8, bytes: 128 * 1024 * 1024 };
const esc = text => String(text ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Префикс длины отделяет пространство приложения от ключа даже при наличии дефиса.
function ownedKey(owner, id) {
  if (!appPattern.test(owner) || typeof id !== "string" || !idPattern.test(id)) {
    throw new Error("Укажите id из строчных букв, цифр, дефисов или подчёркиваний, до 32 знаков");
  }
  const encoded = btoa(owner).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  return `${encoded.length}-${encoded}-${id}`;
}

export async function calendarAction(owner, method, id, fields, confirmAlarm) {
  const key = `events/app-${ownedKey(owner, id)}`;
  const snapshot = await core.dumpKeys?.("calendar", [key]);
  const previous = snapshot ? snapshot.json[key] : await core.get("calendar", key);
  const basis = snapshot ? snapshot.basis?.[key] || {} : undefined;
  if (snapshot?.blobs[key]) throw new Error("Этот идентификатор уже занят в календаре");
  if (previous !== undefined && previous?.sourceApp !== owner) throw new Error("Этот идентификатор уже занят в календаре");
  if (method === "calendar.get") return { value: previous };
  if (method === "calendar.remove") {
    if (previous === undefined) return { value: false };
    await core.remove("calendar", key, basis);
    return { value: true, key };
  }
  if (!fields || Array.isArray(fields) || typeof fields !== "object") throw new Error("Укажите данные события");
  const event = window.HubCalendar.normalize({
    ...previous, ...fields,
    repeat: previous?.repeat,
    reminder: Object.hasOwn(fields, "reminder") ? fields.reminder : previous?.reminder,
  });
  if (previous && Object.keys(event).every(field => JSON.stringify(previous[field]) === JSON.stringify(event[field]))
    && !!previous.reminder === !!event.reminder && !!previous.color === !!event.color) return { value: previous };
  if (event.reminder?.kind === "alarm" && (previous?.reminder?.kind !== "alarm" || previous.reminder.at !== event.reminder.at)) {
    await confirmAlarm(event.reminder.at);
  }
  const value = {
    ...event, id: key.slice(7), sourceApp: owner, sourceId: id,
    ...(previous?.attachments ? { attachments: previous.attachments } : {}),
    created: previous?.created || Date.now(), revised: crypto.randomUUID?.() || Date.now().toString(36),
  };
  await core.set("calendar", key, value, basis);
  return { value, key };
}

export async function reminderAction(owner, method, id, fields, confirmAlarm) {
  const key = `app-reminders/${ownedKey(owner, id)}`;
  if (method === "reminders.cancel") {
    if (await core.get("hub", key) === undefined) return false;
    await core.remove("hub", key);
    return true;
  }
  const { at, kind = "normal" } = fields || {};
  if (!Number.isSafeInteger(at) || at <= Date.now() || at > maxDate || !reminderKinds.has(kind)) {
    throw new Error("Укажите будущее время и уровень silent, normal или alarm");
  }
  const previous = await core.get("hub", key);
  if (kind === "alarm" && (previous?.kind !== kind || previous.at !== at)) await confirmAlarm(at);
  if (previous?.at !== at || previous.kind !== kind) await core.set("hub", key, { at, kind });
  return { id, at, kind };
}

function modal(content) {
  if (document.querySelector("dialog[open]")) throw new Error("Сначала закройте открытое диалоговое окно");
  const dialog = document.createElement("dialog");
  dialog.className = "hub-dialog";
  dialog.setAttribute("aria-labelledby", "app-api-dialog-title");
  dialog.innerHTML = content;
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  document.body.appendChild(dialog);
  dialog.showModal();
  return dialog;
}

export async function confirmAppAlarm(name, at) {
  if (at <= Date.now()) throw new Error("Время будильника уже прошло");
  const dialog = modal(`<form method="dialog"><h2 class="hub-dialog__title" id="app-api-dialog-title">Поставить будильник?</h2>
    <p class="hub-dialog__body">${esc(name)} запрашивает звуковой будильник на ${esc(new Date(at).toLocaleString("ru-RU"))}.</p>
    <div class="hub-dialog__actions"><button class="hub-btn" value="cancel">Отмена</button><button class="hub-btn hub-btn--primary" value="ok">Поставить</button></div></form>`);
  const allowed = await new Promise(resolve => dialog.addEventListener("close", () => resolve(dialog.returnValue === "ok"), { once: true }));
  if (!allowed) throw new Error("Будильник отменён пользователем");
}

export function checkedFiles(input) {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > attachmentLimits.count || input.some(file => !(file instanceof File))) {
    throw new Error(`Выберите до ${attachmentLimits.count} файлов`);
  }
  if (input.reduce((bytes, file) => bytes + file.size, 0) > attachmentLimits.bytes) throw new Error("Общий размер файлов должен быть до 128 МБ");
  return input;
}

const acceptTokens = value => (typeof value === "string" ? value : "").split(",")
  .map(token => token.trim().toLowerCase()).filter(token => /^\.[\w+.-]+$|^[\w.+-]+\/(?:\*|[\w.+-]+)$/.test(token)).slice(0, 24);
function matches(file, tokens) {
  const name = file.name.toLowerCase(), type = file.type.toLowerCase();
  return !tokens.length || tokens.some(token => token.startsWith(".") ? name.endsWith(token)
    : token.endsWith("/*") ? type.startsWith(token.slice(0, -1)) : token === type);
}

export function clipboardFiles(event) {
  const data = event.clipboardData;
  const files = Array.from(data?.files || []);
  if (files.length) return files;
  return Array.from(data?.items || []).filter(item => item.kind === "file")
    .map(item => item.getAsFile()).filter(Boolean);
}

let filePicker;
export const openFilePicker = () => filePicker?.dialog.open ? filePicker : null;

export function pickFiles(name, { accept, multiple = false, paste = false } = {}) {
  const tokens = acceptTokens(accept);
  const dialog = modal(`<h2 class="hub-dialog__title" id="app-api-dialog-title">Файлы для приложения</h2>
    <p class="hub-dialog__body">«${esc(name)}» получит выбранные файлы.</p>
    ${paste ? '<p class="hub-hint">Перетащите файлы сюда или вставьте их через Ctrl+V.</p>' : ""}
    <p><input type="file" aria-label="Выбрать файлы"${multiple === true ? " multiple" : ""} accept="${esc(tokens.join(","))}"></p>
    <p class="hub-hint hub-hint--error" role="status"></p>
    <form method="dialog" class="hub-dialog__actions"><button class="hub-btn" value="cancel">Отмена</button></form>`);
  const input = dialog.querySelector("input");
  let picked = [];
  return new Promise(resolve => {
    const showError = error => {
      dialog.querySelector('[role="status"]').textContent = error.message;
      input.value = "";
    };
    const select = files => {
      if (!dialog.open || !files.length) return;
      try {
        checkedFiles(files);
        if (!multiple && files.length > 1) throw new Error("Выберите один файл");
        if (files.some(file => !matches(file, tokens))) throw new Error("Выберите файлы указанных типов");
        picked = files;
        dialog.close();
      } catch (error) {
        showError(error);
      }
    };
    input.addEventListener("change", () => select([...input.files]));
    const picker = { dialog, select, showError };
    if (paste) {
      filePicker = picker;
      dialog.addEventListener("paste", event => {
        const files = clipboardFiles(event);
        if (!files.length) return;
        event.preventDefault();
        select(files);
      });
      for (const type of ["dragover", "drop"]) dialog.addEventListener(type, event => {
        if (!Array.from(event.dataTransfer?.types || []).includes("Files")) return;
        event.preventDefault();
        event.stopPropagation();
        if (type === "dragover") event.dataTransfer.dropEffect = "copy";
        else select(Array.from(event.dataTransfer.files));
      });
    }
    dialog.addEventListener("close", () => {
      if (filePicker === picker) filePicker = null;
      resolve(picked);
    }, { once: true });
  });
}
