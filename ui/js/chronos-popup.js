import { cachedThemeSchedule, canonicalThemeId, themeAt } from "./theme-time.js";

const T = window.__TAURI__;
const windowApi = T.window.getCurrentWindow();
const H = window.HubUI;
const $ = id => document.getElementById(id);
const { canResume } = window.HubChronosTime;
const pin = $("pin-window"), input = $("quick-input"), dialog = $("start-dialog");
const suggestions = window.HubActivitySuggestions.bind(input,query => T.core.invoke("activity_suggestions",{query}));
const buttons = [...document.querySelectorAll("[data-action]")];
const sameName = (a, b) => a.toLocaleLowerCase("ru") === b?.toLocaleLowerCase("ru");
let view = { pins: [] }, busy = false, refreshing = false, dirty = false, loaded = false, editedId, renderedPins;
let revision = 0, lastActivity = 0;
let themeRequest = 0, appliedTokens = [];

function message(id, text = "") {
  $(id).textContent = text;
  $(id).hidden = !text;
}
const report = error => message("status", error.message || String(error));
const close = () => windowApi.close();
function activity() {
  if (Date.now() - lastActivity < 15000) return;
  lastActivity = Date.now();
  void T.event.emitTo("main", "hub://chronos-popup-activity").catch(console.warn);
}
const pad = n => String(n).padStart(2, "0");
function localInput(value) {
  const d = new Date(value);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function tick() {
  const record = view.active || (canResume(view.latest) ? view.latest : null);
  const s = record ? Math.max(0, Math.floor((record.precedingMs + (record.endedAt ?? Date.now()) - record.startedAt) / 1000)) : 0;
  $("elapsed").textContent = `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
  $("timer-name").textContent = record?.name || "Таймер свободен";
  for (const button of buttons) if (button.dataset.action === "resume") button.hidden = !!view.active || !record;
}
function render() {
  const current = view.active;
  $("timer-name").textContent = current?.name || view.latest?.name || "Таймер свободен";
  $("quick-start").textContent = current ? "Следующее" : "Старт";
  $("edit-start").hidden = !current;
  for (const button of buttons) button.hidden = button.dataset.action === "resume" ? !!current || !view.latest : !current;
  tick();
  const next = JSON.stringify([view.pins, current?.name]);
  if (renderedPins === next) return;
  renderedPins = next;
  $("pinned").replaceChildren(...view.pins.map(name => {
    const row = document.createElement("li");
    const running = sameName(name, current?.name);
    row.dataset.active = String(running);
    const launch = document.createElement("button");
    launch.type = "button";
    launch.className = "popup-choice";
    launch.dataset.launch = name;
    launch.innerHTML = H.icon(running ? "timer" : "play");
    const label = document.createElement("span");
    label.textContent = name;
    launch.append(label);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "hub-btn hub-btn--sm hub-btn--quiet hub-btn--icon";
    remove.dataset.unpin = name;
    remove.setAttribute("aria-label", `Открепить ${name}`);
    remove.innerHTML = H.icon("x");
    row.append(launch, remove);
    return row;
  }));
  $("empty-pins").hidden = !!view.pins.length;
}

async function refresh() {
  dirty = true;
  if (refreshing || busy) return;
  refreshing = true;
  try {
    while (dirty && !busy) {
      dirty = false;
      const requestRevision = revision;
      const next = await T.core.invoke("chronos_quick_view");
      if (busy || requestRevision !== revision) { dirty = true; continue; }
      view = next;
      if (!loaded) {
        loaded = true;
        for (const button of $("quick-form").querySelectorAll("button")) button.disabled = false;
        document.documentElement.dataset.chronosReady = "";
      }
      render();
    }
  } catch (error) { report(error); }
  finally { refreshing = false; }
}
async function apply(action) {
  if (busy || !loaded) return false;
  busy = true;
  revision++;
  message("status");
  try {
    view = await T.core.invoke("chronos_quick_action", { action });
    render();
    return true;
  } catch (error) { message(dialog.open ? "start-error" : "status", error.message || String(error)); return false; }
  finally { busy = false; if (dirty) void refresh(); }
}

$("quick-form").onsubmit = async event => {
  event.preventDefault();
  const name = input.value;
  const saved = await apply({ type: event.submitter?.value === "pin" ? "pin" : "start", name });
  if (saved && input.value === name) input.value = "";
};
$("pinned").onclick = event => {
  const button = event.target.closest("button");
  if (button?.hasAttribute("data-launch")) void apply({ type: "start", name: button.dataset.launch });
  if (button?.hasAttribute("data-unpin")) void apply({ type: "unpin", name: button.dataset.unpin });
};
for (const button of buttons) button.onclick = () => void apply({ type: button.dataset.action === "resume" ? "resume" : "stop" });
$("edit-start").onclick = () => {
  if (!view.active || dialog.open) return;
  editedId = view.active.id;
  $("started-at").value = localInput(view.active.startedAt);
  message("start-error");
  dialog.showModal();
};
$("cancel-start").onclick = () => dialog.close();
$("start-form").onsubmit = async event => {
  event.preventDefault();
  message("start-error");
  const startedAt = +new Date($("started-at").value);
  if (!Number.isSafeInteger(startedAt) || startedAt <= 0) { message("start-error", "Укажите дату и время"); return; }
  if (await apply({ type: "setStart", id: editedId, startedAt })) dialog.close();
};
$("close-window").onclick = () => void close().catch(report);
pin.onclick = async () => {
  const next = pin.getAttribute("aria-pressed") !== "true";
  try { await windowApi.setAlwaysOnTop(next); pin.setAttribute("aria-pressed", String(next)); }
  catch (error) { report(error); }
};
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && !dialog.open) { event.preventDefault(); void close().catch(report); }
  if (!dialog.open && ["ArrowDown", "ArrowUp"].includes(event.key) && event.target !== input) {
    const choices = [...$("pinned").querySelectorAll("[data-launch]")];
    if (!choices.length) return;
    event.preventDefault();
    const index = choices.indexOf(document.activeElement);
    const step = event.key === "ArrowDown" ? 1 : -1;
    choices[index < 0 ? (step > 0 ? 0 : choices.length - 1) : (index + step + choices.length) % choices.length].focus();
  }
});
document.addEventListener("pointerdown", activity);
document.addEventListener("keydown", activity);

async function loadTheme() {
  const request = ++themeRequest;
  const cached = name => { try { return localStorage.getItem(name); } catch { return null; } };
  const settings = await T.core.invoke("data_get", { ns: "hub", key: "settings" }).catch(() => null);
  const candidate = canonicalThemeId(cached("hub:theme") || settings?.theme) || "forest";
  const id = /^[a-z0-9._-]{1,64}$/.test(candidate) ? candidate : "forest";
  let theme = await T.core.invoke("data_get", { ns: "hub", key: `themes/${id}` }).catch(() => null);
  if (!theme) {
    const response = await fetch(`hub/themes/${id}/theme.json`);
    if (response.ok) theme = await response.json();
  }
  if (request !== themeRequest) return;
  if (theme) theme = themeAt(theme, settings?.themeSchedules?.[id] ?? cachedThemeSchedule());
  const root = document.documentElement, tokens = theme?.tokens || {};
  root.dataset.theme = theme?.base || cached("hub:theme-base") || "dark";
  for (const name of appliedTokens) if (!(name in tokens)) root.style.removeProperty(`--${name}`);
  for (const [name, value] of Object.entries(tokens)) root.style.setProperty(`--${name}`, value);
  appliedTokens = Object.keys(tokens);
}

H.icons(document.body);
const refreshTheme = () => void loadTheme().catch(console.warn);
T.event.listen("hub://chronos-store", () => { suggestions.close(); input.value = ""; void refresh(); refreshTheme(); });
T.event.listen("hub://data-changed", ({ payload }) => { if (payload?.namespaces?.includes("chronos")) { suggestions.close(); void refresh(); } });
T.event.listen("hub://chronos-shown", () => { if (!dialog.open) input.focus(); if (!loaded) void refresh(); });
window.addEventListener("storage", event => { if (["hub:theme", "hub:theme-phase", "hub:theme-schedule"].includes(event.key)) refreshTheme(); });
setInterval(tick, 1000);
refreshTheme();
void refresh();
