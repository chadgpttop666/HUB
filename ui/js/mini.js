/* mini.js — мини-окно «мысль в корзину» поверх других программ (Ctrl+Alt+Пробел).
   Enter — в корзину и закрыть; Esc — закрыть, текст остаётся до следующего открытия.
   Хаб заперт — мысль запирается ключом этого устройства и попадёт в корзину после входа (src-tauri/src/quick.rs). */
import { core, inTauri } from "./core.js";
import { tagsOf } from "./state.js";

const H = window.HubUI;
const $ = s => document.querySelector(s);
const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const IDLE = "Enter — в корзину · Esc — закрыть";
const form = $("#mini"), input = $("#mini-input"), send = form.querySelector(".hub-capture__send"), note = $("#mini-note");
const attach = $("#mini-attach"), fileInput = $("#mini-files");
const canSend = () => !!(input.value.trim() || files.length);
let doneTimer = null, busy = false;
let files = [];
let themeRequest = 0, appliedTokens = [];

/* тема — та же, что у хаба (до входа своя тема недоступна: встроенная той же основы) */
async function applyTheme() {
  const request = ++themeRequest;
  const get = k => { try { return localStorage.getItem(k); } catch { return null; } };
  const id = get("hub:theme"), base = get("hub:theme-base") || "dark";
  document.documentElement.setAttribute("data-theme", base);
  for (const tid of [id, "forest", "mist", "solid"]) {
    if (!tid || !/^[a-z0-9-]+$/.test(tid)) continue;
    try {
      const t = await (await fetch(`hub/themes/${tid}/theme.json`)).json();
      if (t.base !== base) continue;
      if (request !== themeRequest) return;
      const tokens = t.tokens || {};
      for (const name of appliedTokens) if (!(name in tokens)) document.documentElement.style.removeProperty(`--${name}`);
      for (const [k, v] of Object.entries(tokens)) document.documentElement.style.setProperty(`--${k}`, v);
      appliedTokens = Object.keys(tokens);
      return;
    } catch { /* нет такой встроенной темы */ }
  }
}

function idle() {
  note.classList.remove("is-ok");
  const tags = tagsOf(input.value);
  if (files.length) note.innerHTML = `<span>${files.map(file => esc(file.name)).join(", ")}</span><button class="hub-btn hub-btn--quiet hub-btn--sm" type="button" data-clear>Убрать файлы</button>`;
  else if (tags.length) note.innerHTML = `<span>метки:</span>${tags.map(t => `<span class="hub-tag">#${esc(t)}</span>`).join("")}`;
  else note.textContent = IDLE;
}

function hide() {
  if (inTauri) void core.miniHide().catch(error => { note.textContent = String(error); });
}

function shown() {
  if (doneTimer) { clearTimeout(doneTimer); doneTimer = null; input.value = ""; }
  send.disabled = busy || !canSend();
  idle();
  input.focus();
  input.select();
}

const pickerDone = () => { if (inTauri) void core.miniPicking(false).catch(console.warn); };
attach.addEventListener("click", async () => {
  try {
    if (inTauri) await core.miniPicking(true);
    fileInput.click();
  } catch (error) {
    pickerDone();
    note.textContent = String(error);
  }
});
fileInput.addEventListener("cancel", pickerDone);
fileInput.addEventListener("change", () => {
  pickerDone();
  const picked = [...fileInput.files];
  fileInput.value = "";
  if (!picked.length) return;
  if (picked.length > 8 || picked.reduce((sum, file) => sum + file.size, 0) > 24 * 1024 * 1024) {
    note.textContent = "До 8 файлов общим размером до 24 МиБ";
    return;
  }
  files = picked;
  send.disabled = false;
  idle();
});
note.addEventListener("click", event => {
  if (!event.target.closest("[data-clear]")) return;
  files = [];
  send.disabled = !canSend();
  idle();
});

async function encodeFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += 32768) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 32768)));
  }
  return { name: file.name, type: file.type || "application/octet-stream", lastModified: file.lastModified, data: btoa(chunks.join("")) };
}

input.addEventListener("input", () => { send.disabled = busy || !canSend(); idle(); });
form.addEventListener("submit", async e => {
  e.preventDefault();
  const text = input.value.trim();
  if (!canSend()) { note.textContent = "Напишите мысль или прикрепите файл"; return; }
  if (busy) return;
  busy = true;
  send.disabled = attach.disabled = input.readOnly = true;
  try {
    const attachments = files.length ? await Promise.all(files.map(encodeFile)) : undefined;
    const r = await core.quickCapture(text, attachments);
    input.value = "";
    files = [];
    if (inTauri) { hide(); return; }
    note.classList.add("is-ok");
    note.innerHTML = r.status === "sealed"
      ? `${H.icon("lock")}<span>Сохранено — появится в корзине после входа</span>`
      : "Сохранено в корзину";
    doneTimer = setTimeout(() => { doneTimer = null; idle(); }, 1500);
  } catch (err) {
    note.classList.remove("is-ok");
    note.textContent = String(err && err.message || err);
  } finally {
    busy = false;
    attach.disabled = input.readOnly = false;
    send.disabled = !canSend();
  }
});
document.addEventListener("keydown", e => {
  if (e.key === "Escape") { e.preventDefault(); hide(); }
});

if (inTauri) window.__TAURI__.event.listen("mini://shown", shown);
window.addEventListener("storage", event => { if (event.key === "hub:theme" || event.key === "hub:theme-base") void applyTheme(); });
H.init(document);
void applyTheme();
shown();
