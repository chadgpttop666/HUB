import { core } from "./core.js";
import { AppHost } from "./host.js";
import { HubState } from "./state.js";

const windowApi = window.__TAURI__.window.getCurrentWindow();
const status = document.querySelector("#status");
const pin = document.querySelector("#pin-window");
const setStatus = message => { status.textContent = message; status.hidden = !message; };
const close = () => windowApi.close();
const report = error => setStatus(error.message || String(error));
const activity = () => window.__TAURI__.event.emitTo("main", "hub://chronos-popup-activity").catch(console.warn);
let theme = { base: "dark", tokens: {} };

const host = new AppHost({
  state: new HubState(), container: document.querySelector("#frames"), getTheme: () => theme,
  getShortcuts: () => ({}), onHotkey: () => {}, onActivity: activity, toast: setStatus, closePopup: close,
});

document.querySelector("#close-window").onclick = () => void close().catch(report);
pin.onclick = async () => {
  const next = pin.getAttribute("aria-pressed") !== "true";
  try { await windowApi.setAlwaysOnTop(next); pin.setAttribute("aria-pressed", String(next)); }
  catch (error) { report(error); }
};
document.addEventListener("keydown", event => {
  if (event.key === "Escape") { event.preventDefault(); void close().catch(report); }
});

async function loadTheme() {
  const settings = await core.get("hub", "settings");
  const id = typeof settings?.theme === "string" && /^[a-z0-9._-]{1,64}$/.test(settings.theme) ? settings.theme : "forest";
  const custom = await core.get("hub", `themes/${id}`);
  if (custom) theme = custom;
  else {
    const response = await fetch(`hub/themes/${id}/theme.json`);
    if (response.ok) theme = await response.json();
  }
  document.documentElement.dataset.theme = theme.base || "dark";
  for (const [name, value] of Object.entries(theme.tokens || {})) document.documentElement.style.setProperty(`--${name}`, value);
}

async function start() {
  window.HubUI.icons(document.body);
  if (!(await core.status()).unlocked) { await close(); return; }
  await loadTheme();
  const chronos = (await core.apps()).find(app => app.id === "chronos" && app.source === "builtin");
  if (!chronos) throw Error("Встроенный Хронос недоступен");
  core.onDataChanged(({ namespaces, keys }) => {
    if (namespaces?.includes("chronos")) void host.refreshData("chronos", keys?.chronos);
  });
  host.setApps([chronos]);
  host.show("chronos");
  setStatus("");
  host.focus("chronos");
}
start().catch(report);
