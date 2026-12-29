import { measure } from "./performance.js";
import { createMosaic } from "./mosaic.js";
import { term, grouped, editLabels, tour, explain, interfaceOptions, appLabels } from "./interface.js";
/* main.js — оболочка хаба: «Сегодня», строка ввода, разбор корзины, панель приложений, настройки, клавиши. */
import { core, inTauri } from "./core.js";
import { alarmSettings } from "./alarm-settings.js";
import { settingsSearch, settingsNavigation } from "./settings-search.js";
import { phoneLifecycle } from "./phone.js";
import { arrange, editLayout } from "./layout-editor.js";
import { HubState, captureNeedsReview, setDevice, DEVICE } from "./state.js";
import { AppHost } from "./host.js";
import { runSetup, runLock } from "./lock.js";
import { renderSyncSettings, setSyncStatus, syncPill, syncPillTarget, syncStatus, setSyncProgress, updateSyncFolderList, updateSyncSettingsStatus } from "./syncui.js";
import { watchSecrets } from "./secret.js";
import { pickAndInstall, uninstall, watchDrops } from "./install.js";
import { themeEditor, greetingText } from "./themes.js";
import { openCommand } from "./command.js";
import { clearSearchIndex, recordsChanged } from "./discovery.js";
import { aiGuide, showAiPrompt } from "./help.js";
import { renderUpdates } from "./updates.js";
import { cachedThemeSchedule, canonicalThemeId, themeAt, themeScheduleFor, validThemeTime } from "./theme-time.js";
import { applyBrand, restoreLauncherBrand, renderBrand } from "./branding.js";
import { bindStorage, openBackupExport } from "./backup.js";
import { createMyDay } from "./my-day.js";
import { dayDate, dayPrefix, shiftDay } from "./my-day-data.js";
import { dayReviewSources, readChronosActivity, homeActivity, invalidateHistory } from "./statistics-data.js";
import { createCapture } from "./inbox-capture.js";
import { photoType } from "./capture-files.js";
import { createVoiceCapture, voiceBlob } from "./voice.js";
import { celebrate } from "./celebration.js";
import { editShortcut, getShortcut, loadShortcuts, matchesKey, matchShellKey, renderShortcuts,
  shellShortcuts, shortcutKbd, shortcutLabel, shortcutLabels, triageShortcut } from "./shortcuts.js";

const H = window.HubUI;
const $ = sel => document.querySelector(sel);
const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const plural = (n, forms) => H.plural(n, forms);
const UNSORTED = ["неразобранная", "неразобранные", "неразобранных"];
const html = document.documentElement;

document.addEventListener("contextmenu", event => event.preventDefault());

const state = new HubState();
let host = null;
let themes = [];
let view = { name: "today", app: null };
let desktopKeys;
let activeShellKeys = shellShortcuts();
import {createRules} from "./rules.js";
const builtIn = id => host?.apps.get(id)?.source === "builtin";
const showAchievement = (kind, parent) => celebrate(kind, { enabled: state.settings.celebrations !== false, parent });
const rules=createRules({enabled:builtIn,openApp,toast,refresh:key=>host.refreshData("nine-lists",[key])});
let dayReady = false;
let homeValidUntil = 0;
const myDay = createMyDay({
  reviewLabel:()=>term(state.settings,"review"),
  builtIn,
  unlocked: () => unlocked,
  inboxCount: () => state.visibleCount(),
  celebrate: showAchievement,
  changed: () => {
    if (!unlocked || locking) return;
    dayReady = true;
    homeValidUntil = 0;
    const {main, note, progress} = myDay.card();
    state.setCard("_day", {date:dayDate(),main,note,progress}, false);
    if (view.name === "today") renderToday();
  },
  onData: () => host?.statisticsChanged("hub", [dayPrefix]),
  sources: date => dayReviewSources(date, builtIn),
  activity: (settings, full) => full ? readChronosActivity(builtIn) : homeActivity(builtIn, settings),
  reviewTheme: applyReviewTheme,
  source: (step, date) => {
    if (step === "inbox") go("triage");
    else if (step === "calendar") openApp("calendar", { open: "date", date: shiftDay(date, 1) }, "app.open");
    else if (step === "chronos") openApp("chronos", { open: "journal", date }, "app.open");
    else openApp("nine-lists", { open: step === "projects" ? "projects" : "backlog" }, "app.open");
  },
  returnButton: visible => { $("#my-day-return").hidden = !visible; },
});
const refreshMyDay = () => myDay.load().catch(error => console.warn("Не удалось прочитать «Мой день»", error));
const voiceCapture = createVoiceCapture({
  container: document.body,
  unlocked: () => unlocked && !locking,
  requestMicrophone: () => inTauri && platform === "phone" ? core.requestMicrophone() : undefined,
  save: async (text, { durationMs, value }) => {
    const item = await state.addWithFiles(text, { voiceDurationMs: durationMs }, [value], () => {
      if (!unlocked || locking) throw Error("Сначала откройте Хаб");
    });
    if (item) toast("Голосовая запись в Корзине", { icon: "inbox" });
  },
});
for (const button of document.querySelectorAll("[data-voice-open]")) button.onclick = () => void voiceCapture.open();

/* ───────── даты ───────── */
const fmtLong = new Intl.DateTimeFormat("ru-RU", { weekday: "long", day: "numeric", month: "long" });
const fmtDayMonth = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long" });
const fmtCreated = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "short" });
const hm = d => `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
const dayStart = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());
function whenText(iso) {
  const d = new Date(iso), now = new Date();
  const days = Math.round((dayStart(now) - dayStart(d)) / 864e5);
  if (days === 0) return `сегодня, ${hm(d)}`;
  if (days === 1) return `вчера, ${hm(d)}`;
  if (days === -1) return `завтра, ${hm(d)}`;
  const dm = fmtDayMonth.format(d) + (d.getFullYear() !== now.getFullYear() ? ` ${d.getFullYear()}` : "");
  return `${dm}, ${hm(d)}`;
}
function ms(token) {
  if (H.reducedMotion()) return 0;
  const v = getComputedStyle(html).getPropertyValue(token).trim();
  return v.endsWith("ms") ? parseFloat(v) : v.endsWith("s") ? parseFloat(v) * 1000 : 0;
}
const wait = t => new Promise(r => void setTimeout(r, t));

/* ───────── уведомления ───────── */
function toast(text, opts) { return H.toast(text, opts); }
state.onError = e => toast(`Не сохранилось: ${e.message || e}`, { tone: "danger", icon: "circle-alert", timeout: 8000 });

const preferenceFailures = new Map();
state.onPreferenceResult = (key, error) => {
  preferenceFailures.get(key)?.();
  preferenceFailures.delete(key);
  if (error) preferenceFailures.set(key, state.onError(error));
};

/* ───────── темы ───────── */
const THEME_IDS = ["forest", "mist", "solid", "empire", "marble"];
async function loadThemes() {
  themes = (await Promise.all(THEME_IDS.map(async id => {
    try { return await (await fetch(`hub/themes/${id}/theme.json`)).json(); }
    catch (e) { console.warn("тема не загрузилась", id, e); return null; }
  }))).filter(Boolean);
  if (!themes.length) themes.push({ id: "forest", name: "Лес", base: "dark", photo: null, tokens: {} });
}
const cached = k => { try { return localStorage.getItem(k); } catch { return null; } };
const allThemes = () => (unlocked ? themes.concat(state.themes || []) : themes);
const manualThemeId = () => canonicalThemeId(unlocked ? state.local.theme : cached("hub:theme-manual") || cached("hub:theme"));
function savedThemeSchedule() {
  if (!unlocked) return cachedThemeSchedule();
  const id = manualThemeId(), schedules = state.local.themeSchedules;
  return schedules?.[id] ?? (id === "forest" ? schedules?.["forest-evening"] : undefined);
}
function selectedTheme() {
  const t = allThemes().find(theme => theme.id === manualThemeId());
  if (t) return t;
  // Своя тема до входа недоступна: её фото зашифровано.
  const base = cached("hub:theme-day-base") || cached("hub:theme-base");
  return themes.find(theme => theme.base === base && theme.photo) || themes[0];
}
function currentTheme() {
  return themeAt(selectedTheme(), savedThemeSchedule());
}
let unlocked = false;
let hubReady = false;
const receivedDuringStartup = new Map();
let hubDataQueue = { tail: Promise.resolve() };
const customPhotos = new Map();   // id своей темы → blob: URL её фото
async function loadCustomPhotos() {
  const session = hubDataQueue;
  for (const t of state.themes || []) {
    if (customPhotos.has(t.id) || !t.photo) continue;
    try { const b = await core.get("hub", `themes/${t.id}/photo`); if (session === hubDataQueue && unlocked && b instanceof Blob) customPhotos.set(t.id, URL.createObjectURL(b)); }
    catch (e) { console.warn("фото темы не открылось", t.id, e); }
  }
}
const themeImage = (id, name) => name ? `url('${new URL(`hub/themes/${id}/${name}`, location.href).href}')` : "none";
// url() внутри переменной разрешается относительно hub.css, где она используется, поэтому адрес абсолютный.
const themePhoto = t => {
  if (t.custom) return customPhotos.has(t.id) ? `url('${customPhotos.get(t.id)}')` : "none";
  const source = themes.find(theme => theme.id === t.photoTheme) || t;
  return themeImage(source.id, source.photo);
};
function applyReviewTheme(dialog, review) {
  const theme = themeAt(selectedTheme(), savedThemeSchedule(), new Date(), "review");
  const senate = review && theme.id === "marble" && theme.phase === "evening";
  if (!senate) {
    if (dialog.hasAttribute("data-senate")) { dialog.removeAttribute("style"); dialog.removeAttribute("data-senate"); }
    return;
  }
  dialog.dataset.senate = "";
  for (const [name, value] of Object.entries(theme.tokens || {})) dialog.style.setProperty(`--${name}`, value);
  dialog.style.setProperty("--senate-stone", themePhoto(theme));
  dialog.style.setProperty("--senate-panorama", themeImage(theme.id, theme.panorama));
}
function themePayload() { const t = currentTheme(); return { id: t.id, name: t.name, base: t.base, tokens: t.tokens || {} }; }
let appliedTokens = {}, appliedTheme;
let lastBarColor;
function updateSystemBar() {
  if (!inTauri || platform !== "phone" || !/Android/i.test(navigator.userAgent)) return;
  const background = getComputedStyle(html).getPropertyValue("--bg").trim();
  if (background === lastBarColor) return;
  lastBarColor = background;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d");
  if (!context) return;
  context.fillStyle = "#0d1511";
  context.fillRect(0, 0, 1, 1);
  context.fillStyle = background;
  context.fillRect(0, 0, 1, 1);
  const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
  const color = "#" + [r, g, b].map(x => x.toString(16).padStart(2, "0")).join("");
  core.setSystemBarColor(color).catch(() => { if (lastBarColor === background) lastBarColor = undefined; });
}
function applyTheme() {
  const t = currentTheme();
  const photo = themePhoto(t), position = t.photoPosition || "50% 38%";
  const next = JSON.stringify([t.id, t.phase, t.base, t.name, t.tokens, photo, position]);
  if (appliedTheme !== next) {
    appliedTheme = next;
    html.dataset.theme = t.base || "dark";
    html.dataset.activeTheme = t.id;
    html.dataset.themePhase = t.phase;
    const tokens = t.tokens || {};
    for (const k of Object.keys(appliedTokens)) if (!(k in tokens)) html.style.removeProperty(`--${k}`);
    for (const [k, v] of Object.entries(tokens)) if (appliedTokens[k] !== v) html.style.setProperty(`--${k}`, v);
    appliedTokens = tokens;
    html.style.setProperty("--hub-photo", photo);
    html.style.setProperty("--hub-photo-pos", position);
    html.style.setProperty("--hub-panorama", themeImage(t.id, t.panorama));
    updateSystemBar();
    if (host) host.broadcastTheme();
  }
  try {
    localStorage.setItem("hub:theme", t.id); localStorage.setItem("hub:theme-base", t.base);
    localStorage.setItem("hub:theme-phase", t.phase);
    if (unlocked) {
      const selected = selectedTheme();
      localStorage.setItem("hub:theme-manual", manualThemeId());
      localStorage.setItem("hub:theme-day-base", selected?.base || t.base);
      localStorage.setItem("hub:theme-schedule", JSON.stringify(themeScheduleFor(selected, savedThemeSchedule())));
      localStorage.setItem("hub:greeting", t.greeting || "auto");
      if (typeof state.settings.name === "string") localStorage.setItem("hub:name", state.settings.name);
    }
  } catch { /* ничего */ }
}
const themeModeLabel = theme => theme.phase === "evening" ? `Вечернее оформление · ${theme.name}` : `Дневное оформление · ${theme.name}`;
function refreshScheduledTheme() {
  if (!themes.length) return;
  const day = $("#my-day-dialog[open]");
  if (day) applyReviewTheme(day, ["review", "result"].includes(day.dataset.dayScreen));
  const active = currentTheme();
  if (html.dataset.activeTheme === active.id && html.dataset.themePhase === active.phase) return;
  applyTheme();
  const status = $("#theme-schedule-status");
  if (status) status.textContent = themeModeLabel(active);
}
window.addEventListener("focus", refreshScheduledTheme);
document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshScheduledTheme(); });

/* ───────── экраны ───────── */
function showScreen(name) {
  if(name!=="today"){stopEditing?.();mosaic.pause();}
  if (name !== "shell" && host) host.show(null);
  if (name !== "triage") clearTriagePhotos();
  const home = $("#screen-today");
  if (home.inert !== (name !== "today")) home.inert = name !== "today";
  home.hidden = name !== "today";
  $("#screen-triage").hidden = name !== "triage";
  $("#screen-shell").hidden = name !== "shell";
  $("#screen-apps").hidden = name !== "apps";
}
/* история — для системной кнопки «назад» на Android (и кнопок мыши) */
let fromHistory = false;
function remember() {
  html.dataset.view = view.name;
  renderNavbar();
  renderTitlebar();
  if (fromHistory) return;
  const s = { v: view.name, app: view.app || null, screen: view.screen || null };
  const cur = history.state;
  if (cur && cur.v === s.v && cur.app === s.app && (cur.screen || null) === s.screen) return;
  history.pushState(s, "");
}
window.addEventListener("popstate", e => {
  if (!unlocked) return;
  const s = e.state || { v: "today" };
  fromHistory = true;
  try { if (s.v === "app" && s.app) openApp(s.app, s.screen ? { open: s.screen } : undefined, "app.open"); else go(s.v === "app" ? "today" : s.v); }
  finally { fromHistory = false; }
});
/* заголовок окна: где мы, кнопки панелей, окно */
function renderTitlebar() {
  const place = view.name === "app" ? appTitle(view.app) : view.name === "settings" ? "Настройки" : view.name === "triage" ? triageTitle() : view.name === "apps" ? "Приложения" : "";
  $("#titlebar-place").textContent = place ? ` · ${place}` : "";
  const local = state.local || {};
  for (const key of ["rail","top"]) {
    const value = local[key] ? "on" : "off";
    if (html.dataset[key] !== value) html.dataset[key] = value;
  }
  document.querySelectorAll("[data-panel]").forEach(b => b.setAttribute("aria-pressed", String(!!local[b.dataset.panel])));
}
function renderNavbar() {
  const nav = $("#navbar");
  if (!nav || !unlocked) { if (nav) { nav.innerHTML = ""; delete nav._markup; } return; }
  const n = state.visibleCount();
  const item = (go, icon, label, badge) => `<button class="hub-navbar__item" type="button" data-go="${go}">
    <span class="hub-navbar__icon"><i data-icon="${icon}"></i>${badge ? `<span class="hub-navbar__badge">${badge > 99 ? "99+" : badge}</span>` : ""}</span>${label}</button>`;
  const catalog={today:["today","house"],inbox:["triage","inbox"],apps:["apps","layout-grid"],settings:["settings","settings"]};
  const markup=arrange(railGroups,layout().railOrder).map(({id,name})=>
    item(...catalog[id],esc(layoutName("railOrder",id,name)),id==="inbox"?n:0)).join("");
  if (nav._markup !== markup || !nav.firstElementChild) {
    nav._markup = markup;
    nav.innerHTML = markup;
    H.icons(nav);
  }
  for (const button of nav.querySelectorAll("[data-go]")) {
    if (button.dataset.go === view.name) button.setAttribute("aria-current","page");
    else button.removeAttribute("aria-current");
  }
}
function renderApps() {
  const grid = $("#apps-grid");
  grid.innerHTML = appsInOrder().map(a => `<button class="shell-app-tile" type="button" data-open="${esc(a.id)}">
    <span class="hub-app-icon">${iconHTML(a.manifest.icon)}</span><span>${esc(layoutName("appOrder",a.id,a.manifest.name || a.id))}</span></button>`).join("")
    || `<p class="hub-muted">Приложений нет.</p>`;
  H.icons(grid);
}
function go(name) {
  const started = performance.now();
  closeSnoozeMenu();
  if (name === "back") { history.length > 1 ? history.back() : go("today"); return; }
  if (name === "apps") { view = { name: "apps", app: null }; showScreen("apps"); renderApps(); remember(); return; }
  if (name === "today") {
    const returning = view.name === "app" && unlocked && !locking && Date.now() < homeValidUntil;
    view = { name: "today", app: null };
    showScreen("today");
    if (returning && mosaic.restore()) renderSyncPills();
    else renderToday();
    remember();
    if (!isPhone()) focusCapture();
    measure("home",started);
  }
  else if (name === "triage") startTriage();
  else if (name === "sync") {
    go("settings");
    const section = $(`#${syncPillTarget(state.unresolvedCount)}`);
    const heading = section?.querySelector("h2");
    if (heading) { heading.tabIndex = -1; heading.focus({preventScroll:true}); }
    section?.scrollIntoView({ block: "start" });
  }
  else if (name === "lock") lockNow();
  else if (name === "settings") {
    view = { name: "settings", app: null };
    showScreen("shell"); host.show(null);
    $("#settings").hidden = false;
    $("#appbar-title").textContent = "Настройки";
    renderRail(); renderSettings(); remember();
  }
}
const phoneMQ = window.matchMedia("(max-width: 600px)");
const isPhone = () => platform === "phone" || phoneMQ.matches;
const updatePhoneLayout = () => html.toggleAttribute("data-phone-layout", isPhone());
function phoneCapture() {
  updatePhoneLayout();
  const f = $("#capture-main");
  f.classList.toggle("hub-capture--phone", isPhone());
  f.querySelector(".hub-capture__input").placeholder = isPhone() ? "Мысль…" : "Мысль в корзину…";
  const send = f.querySelector(".hub-capture__send");
  if (isPhone()) { send.innerHTML = H.icon("arrow-up", { label: "В корзину" }); }
  else if (!send.textContent.trim()) send.textContent = "В корзину";
  document.querySelectorAll(".hub-card").forEach(c => c.classList.toggle("hub-card--compact", isPhone()));
}
phoneMQ.addEventListener("change", () => { homeValidUntil = 0; phoneCapture(); if (unlocked && view.name === "today") renderToday(); });
function openApp(id, action, event) {
  const started = performance.now();
  if (!host.apps.has(id)) return;
  if (id === "statistics" && action?.open === "categories" && builtIn("statistics") && builtIn("chronos")) {
    id = "chronos";
  }
  recentApps.splice(0, recentApps.length, id, ...recentApps.filter(x => x !== id).slice(0, 5));
  closeSnoozeMenu();
  const screen = id === "statistics" && ["dashboard", "overview", "planner", "review", "categories", "diary-settings"].includes(action?.open) ? action.open : null;
  const repeatScreen = ["planner", "review", "diary-settings"].includes(screen) && host.apps.get("repetition")?.source === "builtin"
    && host.apps.get(id)?.source === "builtin";
  const target = repeatScreen ? "repetition" : id;
  view = { name: "app", app: id, screen };
  showScreen("shell"); $("#settings").hidden = true;
  if (target === "repetition" && !action) host.show(target, { open: "library" }, "app.open");
  else if (target === "statistics" && !action) host.show(target, { open: "dashboard" }, "app.open");
  else host.show(target, action, event, screen);
  const title = appTitle(id);
  if ($("#appbar-title").textContent !== title) $("#appbar-title").textContent = title;
  renderRail(); remember();
  requestAnimationFrame(() => { host.focus(target); measure("switch",started); });
}
/* порядок в меню — свой (настройки → приложения, ↑↓); он же задаёт Alt+1…9 */
function appsInOrder() {
  return arrange(host.list(), state.settings.appOrder);
}

const layout = () => state.settings.layout || {};
const railGroups = [
  { id: "today", name: "Сегодня" }, { id: "inbox", name: "Корзина" },
  { id: "apps", name: "Приложения" }, { id: "settings", name: "Настройки" },
];
const todayBlocks = [
  { id: "capture", name: "Строка ввода" }, { id: "note", name: "Статус дня" },
  { id: "cards", name: "Карточки приложений" },
];
const inboxBlocks = [
  { id: "item", name: "Текущая запись" }, { id: "actions", name: "Действия с записью" },
  { id: "destinations", name: "Куда перенести" },
];
const inboxActions = [
  { id: "done", name: "Готово" }, { id: "snooze", name: "Отложить" },
  { id: "trash", name: "В мусор" }, { id: "skip", name: "Пропустить" },
];

function reorderChildren(container, elements, order) {
  if (!Array.isArray(order)) return;
  let next = elements[0]?.node;
  for (const { node } of arrange(elements, order)) {
    if (node !== next) container.insertBefore(node, next);
    next = node.nextElementSibling;
  }
}
function moveApp(id, d) {
  const ids = appsInOrder().map(a => a.id);
  const i = ids.indexOf(id), j = i + d;
  if (i < 0 || j < 0 || j >= ids.length || i === j) return;
  ids.splice(j, 0, ids.splice(i, 1)[0]);
  state.setSetting("appOrder", ids);
}
const recentApps = [];

function iconHTML(icon, cls) {
  icon = icon || "package";
  if (/\.svg$/i.test(icon)) return `<i data-icon="package"${cls ? ` class="${cls}"` : ""}></i>`;
  return `<i data-icon="${esc(icon)}"${cls ? ` class="${cls}"` : ""}></i>`;
}

/* ───────── «Сегодня» ───────── */
/* имя — в общих настройках (синхронизируется); копия в localStorage нужна экрану входа */
function userName() {
  if (unlocked && typeof state.settings.name === "string") return state.settings.name;
  try { return localStorage.getItem("hub:name") || ""; } catch { return ""; }
}
function renderHello() {
  const now = new Date(), name = userName();
  for (const id of ["today", "triage"]) {
    const hello = $(`#${id}-hello`), date = $(`#${id}-date`);
    const greeting = greetingText(currentTheme().greeting, name, now), formatted = fmtLong.format(now);
    if (hello.textContent !== greeting) hello.textContent = greeting;
    if (date.textContent !== formatted) date.textContent = formatted;
  }
  renderSyncPills();
}
function renderSyncPills() {
  const conflicts = state.unresolvedCount;
  for (const [sel, style] of [["#today-sync", isPhone() ? "phone" : "full"], ["#shell-sync", "icon"], ["#appbar-sync", "phone"], ["#titlebar-sync", "icon"]]) {
    const el = $(sel);
    if (!el) continue;
    const markup = syncPill(conflicts, style);
    if (el._pill === markup && el.firstElementChild) continue;
    el._pill = markup;
    const focused = el.contains(document.activeElement);
    el.innerHTML = markup;
    H.icons(el);
    if (focused) el.querySelector("button")?.focus({preventScroll:true});
  }
}
function cardHTML(c, help = false) {
  const list = c.list || null;
  const action = c.action && !c.done ? c.action : null;
  return `<article class="hub-card shell-open-card${isPhone() ? " hub-card--compact" : ""}${c.done ? " hub-card--done" : ""}" data-card="${esc(c.key)}">
    <div class="hub-card__app">${iconHTML(c.icon)}<span>${esc(c.name)}</span>${help?`<button type="button" class="card-help" data-act="card-help" aria-label="Что означает карточка «${esc(c.name)}»?">${iconHTML("info")}</button>`:""}</div>
    ${c.loading
      ? `<div class="shell-card-skeleton"><div class="hub-skeleton hub-skeleton--title"></div><div class="hub-skeleton hub-skeleton--text"></div></div>`
      : `<div class="hub-card__main" title="${esc(c.main)}">${esc(c.main)}</div>`}
    ${c.note ? `<p class="hub-card__note" title="${esc(c.note)}">${esc(c.note)}</p>` : ""}
    ${c.progress != null ? `<progress class="hub-progress" aria-label="Выполнение целей" max="1" value="${c.progress}"></progress>` : ""}
    ${list ? `<ul class="hub-card__list">${list.slice(0, 4).map(x =>
      `<li><label class="hub-check${x.done ? " hub-check--done" : ""}"><input type="checkbox" tabindex="-1" ${x.done ? "checked" : ""} onclick="return false"><span>${esc(x.text)}</span></label></li>`).join("")}</ul>
      ${list.length > 4 ? `<p class="hub-card__more">ещё ${list.length - 4}</p>` : ""}` : ""}
    ${isPhone() && c.key === "chronos" && builtIn("chronos") ? `<button class="hub-btn hub-btn--sm today-timer-action" type="button" data-act="today-chronos" data-timer="${esc(c.timer || "")}">${c.timer ? "Стоп" : "Старт"}</button>` : ""}
    <div class="${action ? "hub-card__action" : ""}"><button class="${action ? "hub-btn hub-btn--sm" : "shell-card__action--hidden"} shell-card__action" type="button" data-card-action="${esc(c.key)}" aria-label="${esc(action ? `${action.label} — ${c.name}` : `Открыть «${c.name}»`)}">${action ? esc(action.label) : ""}</button></div>
  </article>`;
}
function inboxCard() {
  const items = state.visibleItems(), snoozed = state.openItems().length - items.length;
  const last = items[items.length - 1];
  const short = s => (s.length > 42 ? s.slice(0, 41).trimEnd() + "…" : s);
  if (!items.length) {
    return { key: "inbox", icon: "inbox", name: "Корзина", main: "Пусто", done: true,
             note: snoozed === 1 ? "1 отложена — вернётся сама" : snoozed ? `${plural(snoozed, ["отложена", "отложены", "отложено"])} — вернутся сами` : "всё разобрано" };
  }
  return { key: "inbox", icon: "inbox", name: "Корзина", main: plural(items.length, UNSORTED),
           note: `последнее: «${short(last.text || last.attachments?.[0]?.name || "Файл")}»${snoozed ? ` · ещё ${snoozed} отложено` : ""}`,
           action: { label: "Разобрать" } };
}
function appCard(a) {
  const card = state.cards[a.id];
  const base = { key: a.id, icon: a.manifest.icon, name: a.manifest.name || a.id };
  if (card) return Object.assign(base, card, { action: card.action || (card.done ? null : { label: "Открыть" }) });
  if (a.manifest.card) return Object.assign(base, { loading: true, action: { label: "Открыть" } });
  return Object.assign(base, { main: a.manifest.description || "Открыть приложение", action: { label: "Открыть" } });
}
const cardMarkup = new WeakMap();
let appsExpanded = localStorage.getItem("hub:today-apps")==="open";
const mosaic=createMosaic({state,host:()=>host,builtIn,isPhone,esc,myDay,toast,openApp,changed:recordsChanged,
  transfer:async item=>{
    const target=listAction("backlog");
    if(!item||!target||captureNeedsReview(item)||item.attachments?.length&&!target.files)throw Error("Откройте разбор Корзины");
    await host.transfer(item,target);
    toast("Перенесено в бэклог");
  },
});
window.addEventListener("hub-records-written", ({detail:{ns, keys}}) => mosaic.invalidate(ns, keys));
function renderToday() {
  if (locking || !unlocked) return;
  // The next minute or a snoozed item can change a card without a write.
  const now = Date.now();
  homeValidUntil = Math.min(now - now % 60000 + 60000, state.nextSnoozeEnd(now) ?? Infinity);
  html.toggleAttribute("data-hide-tips", state.settings.showTips === false);
  renderHello();
  const hidden=new Set(Array.isArray(layout().hiddenCards)?layout().hiddenCards:[]);
  const day = myDay.card(), cachedDay = state.cards._day;
  if (!dayReady && cachedDay?.date === dayDate()) {
    day.main = cachedDay.main;
    day.note = cachedDay.note;
    day.progress = Number.isFinite(cachedDay.progress) ? cachedDay.progress : null;
  }
  const allCards = arrange([inboxCard(), ...appsInOrder().map(appCard), day], layout().todayOrder, card => card.key);
  const compact = grouped(state.settings);
  if (!compact) mosaic.classic(allCards.filter(c=>!hidden.has(c.key)));
  const [primary,extra]=compact?mosaic.prepare(allCards,layout(),appsExpanded):[[],[]];
  const cards=compact ? primary.concat(extra) : allCards.filter(c=>!hidden.has(c.key));
  if(!cards.length)cards.push(inboxCard());
  const box = $("#today-cards");
  box.toggleAttribute("data-arranged",compact || !!layout().todayOrder);
  box.toggleAttribute("data-grouped",compact);
  let expand=box.querySelector("[data-act=expand-apps]");
  if (compact && extra.length) {
    if (!expand) {
      expand = document.createElement("button");
      expand.type = "button";
      expand.dataset.act="expand-apps";
      expand.className="hub-btn today-expand";
      box.append(expand);
    }
    const label=(appsExpanded?"Свернуть виджеты":"Показать виджеты")+" · "+extra.length;
    if(expand.getAttribute("aria-expanded")!==String(appsExpanded) || expand.textContent!==label) {
      expand.setAttribute("aria-expanded",String(appsExpanded));
      expand.innerHTML=iconHTML("layout-grid")+label+iconHTML(appsExpanded?"chevron-up":"chevron-down");
      H.icons(expand);
    }
  } else { expand?.remove(); expand=null; }
  const existing = new Map([...box.children].filter(el=>el.dataset.card).map(el => [el.dataset.card, el]));
  const template = document.createElement("template");
  const focused = document.activeElement;
  const focusedKey = focused.closest("[data-card]")?.dataset.card;
  let next = box.firstElementChild;
  for (const card of cards) {
    if (expand && card === extra[0]) {
      if(next!==expand) box.insertBefore(expand,next);
      next=expand.nextElementSibling;
    }
    const taskWidget=compact&&card.key==="nine-lists"&&builtIn(card.key);
    const name=taskWidget?"Задачи на день":card.name;
    const markup = cardHTML({...card,main:taskWidget?"":card.main,name:layoutName("todayOrder",card.key,name)},true);
    const old = existing.get(card.key);
    existing.delete(card.key);
    let el = old;
    if (!el || cardMarkup.get(el) !== markup) {
      template.innerHTML = markup;
      el = template.content.firstElementChild;
      const body = old?.querySelector(".mw-body");
      if (compact && body) el.lastElementChild.before(body);
      cardMarkup.set(el, markup);
      H.icons(el);
      if (old === next && old) { old.replaceWith(el); next = el; }
      else old?.remove();
    }
    const collapsed = !!expand && extra.includes(card) && !appsExpanded;
    if (el.hidden !== collapsed) el.hidden = collapsed;
    el.toggleAttribute("data-wide",Array.isArray(layout().wideCards)&&layout().wideCards.includes(card.key));
    if (el !== next) box.insertBefore(el, next);
    if (card.key === focusedKey && !focused.isConnected) {
      const selector = focused.matches(".today-timer-action") ? ".today-timer-action" : "[data-card-action]";
      el.querySelector(selector)?.focus({preventScroll:true});
    }
    next = el.nextElementSibling;
  }
  existing.forEach(el => el.remove());
  mosaic.mount();
  const note = $("#today-note");
  const allDone = cards.every(c => c.done);
  note.hidden = !allDone;
  if (allDone) note.textContent = "На сегодня всё.";
  const container = $("#screen-today");
  const blockIds = new Map([
    [container.querySelector(".shell-capture-wrap"), "capture"], [note, "note"], [box, "cards"],
  ]);
  reorderChildren(container, [...container.children].filter(node => blockIds.has(node))
    .map(node => ({ id: blockIds.get(node), node })), layout().todayBlocks || todayBlocks.map(block => block.id));
}

function bumpInboxCard() {
  const el = document.querySelector('[data-card="inbox"]');
  if (!el || el.classList.contains("is-bumped")) return;
  el.classList.add("is-bumped");
  el.addEventListener("animationend", () => el.classList.remove("is-bumped"), { once: true });
}

/* ───────── строка ввода ───────── */
const { setupCapture, attachCapture, captureAt, focusCapture, undoCapture, rememberCapture, resetCapture } = createCapture({
  state, isUnlocked: () => unlocked, screen: () => view.name, focusApp: () => host.focus(host.active),
  go, toast, esc, bumpInboxCard, UNSORTED,
});

/* ───────── панель приложений ───────── */
function renderRail() {
  const n = state.visibleCount();
  const cur = (name, app) => (view.name === name && (!app || view.app === app) ? ' aria-current="page"' : "");
  const settings = layout();
  const side = settings.railSide === "right" ? "right" : "left";
  if (html.dataset.railSide !== side) html.dataset.railSide = side;
  const groups = {
    today: `<button class="hub-rail__item" type="button" data-go="today" title="Сегодня" aria-label="Сегодня"><i data-icon="house"></i></button>`,
    inbox: `<button class="hub-rail__item" type="button" data-go="triage" title="${esc(layoutName("railOrder","inbox","Корзина"))}" aria-label="${esc(layoutName("railOrder","inbox","Корзина"))}${n ? `, ${n}` : ""}"><i data-icon="inbox"></i>${n ? `<span class="hub-rail__badge">${n > 99 ? "99+" : n}</span>` : ""}</button>`,
    apps: `<div class="hub-rail__sep"></div>${appsInOrder().map((a, i) => `<button class="hub-rail__item" type="button" data-open="${esc(a.id)}"
        title="${esc(appTitle(a.id))}${i < 9 ? ` · ${esc(shortcutLabel(getShortcut(`app:${i + 1}`)))}` : ""}" aria-label="${esc(appTitle(a.id))}"${cur("app", a.id)}>${iconHTML(a.manifest.icon)}</button>`).join("")}`,
    settings: `<button class="hub-rail__item" type="button" data-go="settings" title="Настройки" aria-label="Настройки"${cur("settings")}><i data-icon="settings"></i></button>`,
  };
  const ordered = arrange(railGroups, settings.railOrder);
  if (ordered.at(-1)?.id === "settings") groups.settings = `<div class="hub-rail__end">${groups.settings}</div>`;
  const rail = $("#rail");
  const markup = ordered.map(({ id }) => groups[id]).join("");
  const names = JSON.stringify(settings.names);
  if (rail._markup === markup && rail._names === names && rail.firstElementChild) return;
  rail._markup = markup;
  rail._names = names;
  rail.innerHTML = markup;
  for(const node of $("#rail").querySelectorAll("button")){
    const key=node.dataset.open?"appOrder/"+node.dataset.open:"railOrder/"+(node.dataset.go==="triage"?"inbox":node.dataset.go);
    const name=settings.names?.[key];
    if(name){node.title=name;node.setAttribute("aria-label",name);}
  }
  H.icons($("#rail"));
}

/* ───────── разбор корзины ───────── */
let lastMove = null, undoingMove = false;
const tri = { pos: 0, busy: false, stats: { moved: 0, snoozed: 0, trashed: 0 }, menu: null };
const primaryTargets = [
  ["nine-lists", "backlog", "Бэклог", "list-checks"],
  ["nine-lists", "someday", "Когда-нибудь потом", "archive"],
  ["knowledge", "notes", "Заметки", "notebook-pen"],
  ["calendar", "event", "Календарь", "calendar"],
  ["nine-lists", "waiting", "Ожидание", "hourglass"],
  ["nine-lists", "projects", "Проекты", "folder"],
];
function sectionName(key, classic, format) {
  const name = term(state.settings, key);
  return name === term({}, key) ? classic : format(name);
}
function triageTitle() {
  return sectionName("inbox", "Разбор корзины", name => `Разбор · ${name}`);
}
function startTriage() {
  view = { name: "triage", app: null };
  tri.pos = 0; tri.busy = false; tri.stats = { moved: 0, snoozed: 0, trashed: 0 }; tri.menu = null;
  showScreen("triage");
  remember();
  renderHello();
  renderTriage();
}
function listAction(type) {
  if (host.apps.get("nine-lists")?.source !== "builtin") return null;
  return host.targets().find(t => t.appId === "nine-lists" && t.type === type);
}
const targetId = target => `${target.appId}/${target.type}`;
function triageTargets(item, order = layout().inboxTargets) {
  const targets = host.targets().filter(t => (!item?.attachments?.length || t.files) && (!item?.projectStep || t.appId === "nine-lists"));
  const builtin = t => host.apps.get(t.appId)?.source === "builtin";
  const primary = primaryTargets.flatMap(([app, type, name, icon]) => {
    const index = targets.findIndex(t => t.appId === app && t.type === type && builtin(t));
    if (index < 0) return [];
    const [target] = targets.splice(index, 1);
    return [{ ...target, name, icon, primary: true }];
  });
  const destinations = primary.concat(targets.filter(t => !(builtin(t) && t.appId === "nine-lists" && t.type === "done")));
  return arrange(destinations, Array.isArray(order) ? order.map(id => id === "nine-lists/notes" ? "knowledge/notes" : id) : order, targetId);
}
function originHTML(item) {
  if (item.source) return `${iconHTML((host.apps.get(item.source) || { manifest: {} }).manifest.icon, "hub-icon--sm")}из «${esc(host.name(item.source))}»`;
  const phone = String(item.device || "").startsWith("phone");
  const here = item.device === DEVICE || (item.device === "pc" && DEVICE.startsWith("pc"));
  if (phone) return `${iconHTML("smartphone", "hub-icon--sm")}${here ? "с этого телефона" : "с телефона"}`;
  return `${iconHTML("monitor", "hub-icon--sm")}${here ? "с этого ПК" : "с другого ПК"}`;
}
const triagePhotos = new Map();
let triagePhotoItem = null;
function clearTriagePhotos() {
  document.querySelectorAll("#triage audio[data-voice-preview]").forEach(audio => audio.pause());
  for (const url of triagePhotos.values()) URL.revokeObjectURL(url);
  triagePhotos.clear();
  triagePhotoItem = null;
}
function triageAttachments(item) {
  if (!item.attachments?.length) return "";
  return `<ul class="hub-list triage-files" aria-label="Вложения">${item.attachments.map((file, index) =>
    `<li>${!item.createdWhileLocked && photoType(file) ? `<img class="triage-photo" data-preview="${index}" alt="${esc(file.name)}" hidden>` : ""}
      ${!item.createdWhileLocked && item.voice?.v === 1 && item.voice.index === index ? `<div class="triage-voice"><audio data-voice-preview="${index}" controls preload="metadata" hidden></audio><p class="hub-hint" role="status">Проверяем аудиофайл…</p></div>` : ""}
      <span>${iconHTML("paperclip")} ${esc(file.name)}</span></li>`).join("")}</ul>`;
}
async function showTriageVoice(audio, item) {
  const index = Number(audio.dataset.voicePreview);
  const status = audio.nextElementSibling;
  try {
    const file = await voiceBlob(await state.readAttachment(item, index));
    if (!audio.isConnected || !unlocked) return;
    const key = `voice:${index}`;
    if (!triagePhotos.has(key)) triagePhotos.set(key, URL.createObjectURL(file));
    audio.src = triagePhotos.get(key);
    audio.onerror = () => { status.hidden = false; status.textContent = "Не удалось воспроизвести аудио"; };
    audio.hidden = false;
    status.hidden = true;
  } catch (error) { if (status.isConnected) status.textContent = error.message; }
}
async function showTriagePhoto(img, item) {
  const index = Number(img.dataset.preview);
  try {
    let url = triagePhotos.get(index);
    if (!url) {
      const file = await state.readAttachment(item, index);
      if (!img.isConnected || !unlocked) return;
      url = URL.createObjectURL(new Blob([file], { type: photoType(item.attachments[index]) }));
      triagePhotos.set(index, url);
    }
    img.onload = () => { img.hidden = false; };
    img.src = url;
  } catch { /* Имя остаётся видно, пока вложение не синхронизировалось. */ }
}
function renderTriage() {
  const el = $("#triage");
  const items = state.visibleItems();
  if (!items.length) {
    clearTriagePhotos();
    const s = tri.stats, parts = [];
    if (s.moved) parts.push(`${s.moved} перенесено`);
    if (s.snoozed) parts.push(`${s.snoozed} отложено`);
    if (s.trashed) parts.push(`${s.trashed} в мусоре`);
    const waiting = state.items.length;
    el.innerHTML = `<div class="hub-glass" style="margin-top:8vh"><div class="hub-empty" style="padding:var(--space-12) var(--space-6)">
      <i data-icon="inbox" class="hub-empty__icon"></i>
      <h2 class="hub-empty__title">${esc(sectionName("inbox", "Корзина пуста", n => `${n} · пока пусто`))}</h2>
      <p class="hub-empty__text">Всё разобрано${parts.length ? `: ${parts.join(", ")}` : ""}.${waiting ? ` Отложенные вернутся сами.` : ""}
        ${platform !== "phone" && desktopKeys?.captureAvailable !== false ? `Новая мысль из любой программы · ${shortcutKbd(getShortcut("globalCapture"))}.` : ""}</p>
      <div class="hub-empty__action"><button class="hub-btn hub-btn--primary" type="button" data-go="today">На «Сегодня» <span class="shell-desktop">${shortcutKbd(getShortcut("back"))}</span></button></div>
    </div></div>`;
    H.icons(el);
    return;
  }
  tri.pos = Math.min(Math.max(tri.pos, 0), items.length - 1);
  const item = items[tri.pos], targets = triageTargets(item);
  const review = captureNeedsReview(item);
  if (triagePhotoItem !== item.id) { clearTriagePhotos(); triagePhotoItem = item.id; }
  const tile = (t, i) => `<button class="hub-target" type="button" data-target="${i}">
    ${iconHTML(t.icon)}<span class="hub-target__name">${esc(layoutName("inboxTargets",targetId(t),t.name))}</span><span class="hub-target__what">${esc(t.label)}</span>${i < 9 ? `<span class="shell-desktop">${shortcutKbd(getShortcut(`target:${i + 1}`))}</span>` : ""}</button>`;
  const settings = layout();
  const primary = isPhone() ? targets.slice(0,4) : Array.isArray(settings.inboxTargets) ? targets : targets.filter(t => t.primary);
  const other = targets.slice(primary.length);
  const actions = {
    done: listAction("done") ? '<button class="hub-btn hub-btn--primary" type="button" data-tri="done"><i data-icon="check"></i>Готово</button>' : "",
    snooze: `<button class="hub-btn" type="button" data-tri="snooze" aria-haspopup="listbox" aria-expanded="false"><i data-icon="alarm-clock"></i>Отложить <span class="shell-desktop">${shortcutKbd(getShortcut("snooze"))}</span></button>`,
    trash: `<button class="hub-btn hub-btn--quiet" type="button" data-tri="trash"><i data-icon="trash-2"></i>${esc(sectionName("trash", "В мусор", n=>`В «${n}»`))} <span class="shell-desktop">${shortcutKbd(getShortcut("delete"))}</span></button>`,
    skip: `<button class="hub-btn hub-btn--quiet" type="button" data-tri="skip">Пропустить <span class="shell-desktop">${shortcutKbd(getShortcut("next"))}</span></button>`,
  };
  el.innerHTML = `
    <div class="hub-triage__head">
      <h1 class="hub-triage__title">${esc(triageTitle())}</h1>
      <div class="hub-meter" style="width:240px"><div class="hub-meter__head"><span>элемент</span><b>${tri.pos + 1} из ${items.length}</b></div>
        <progress class="hub-progress" max="${items.length}" value="${tri.pos + 1}"></progress></div>
    </div>
    <article class="hub-glass hub-triage__item" id="triage-item" data-layout-block="item" data-id="${esc(item.id)}">
      <p class="hub-triage__text">${esc(item.text)}</p>
      ${triageAttachments(item)}
      <div class="hub-triage__meta"><span class="shell-row">${originHTML(item)}</span><time datetime="${esc(item.created)}" title="${esc(Number.isFinite(Date.parse(item.created)) ? fmtCreated.format(new Date(item.created)) : "")}">${esc(whenText(item.created))}</time>${(item.tags || []).map(t => `<span class="hub-tag">#${esc(t)}</span>`).join("")}
        ${review ? "" : '<button type="button" class="hub-btn hub-btn--sm hub-btn--quiet" data-tri="edit"><i data-icon="pencil"></i>Изменить</button>'}
      </div>
    </article>
    <div class="hub-triage__actions" data-layout-block="actions">
      ${review ? `<div><p class="hub-muted">Эта запись была добавлена без авторизации. Вы добавляли её?</p>
        <div class="hub-btn-row">
          <button class="hub-btn hub-btn--primary" type="button" data-tri="capture-yes">Да</button>
          <button class="hub-btn" type="button" data-tri="capture-no">Нет, в мусор</button>
          <button class="hub-btn hub-btn--quiet" type="button" data-tri="capture-later">Решить позже</button>
        </div></div>` : arrange(inboxActions, settings.inboxActions).map(({ id }) => actions[id]).join("")}
    </div>
    ${review ? "" : `<section data-layout-block="destinations">
      <div class="hub-triage__label" style="margin-bottom:var(--space-3)">Куда перенести</div>
      ${primary.length ? `<div class="hub-targets">${primary.map(tile).join("")}</div>` : ""}
      ${other.length ? `${isPhone()?`<details class="other-targets"><summary>Ещё вариантов · ${other.length}</summary>`:primary.length?'<h2 class="triage-other-title hub-triage__label">Другие приложения</h2>':""}
        <div class="hub-targets">${other.map((t, i) => tile(t, i + primary.length)).join("")}</div>${isPhone()?"</details>":""}` : ""}
      ${targets.length ? "" : '<p class="hub-muted">Пока ни одно приложение не принимает элементы корзины.</p>'}
    </section>`}
    ${platform !== "phone" ? `<p class="hub-hint" style="justify-content:center">${shortcutKbd(getShortcut("previous"))} — предыдущая мысль</p>` : ""}`;
  reorderChildren(el, [...el.querySelectorAll("[data-layout-block]")]
    .map(node => ({ id: node.dataset.layoutBlock, node })), settings.inboxBlocks);
  H.icons(el);
  el.querySelectorAll("img[data-preview]").forEach(img => { void showTriagePhoto(img, item); });
  el.querySelectorAll("[data-voice-preview]").forEach(audio => { void showTriageVoice(audio, item); });
}
function currentItem() { const items = state.visibleItems(); return items[Math.min(tri.pos, items.length - 1)] || null; }

async function leave(kind, targetEl) {
  const el = $("#triage-item");
  if (!el) return;
  if (kind === "move" && targetEl) {
    const a = el.getBoundingClientRect(), b = targetEl.getBoundingClientRect();
    el.style.setProperty("--dx", `${(b.left + b.width / 2) - (a.left + a.width / 2)}px`);
    el.style.setProperty("--dy", `${(b.top + b.height / 2) - (a.top + a.height / 2)}px`);
  } else el.style.setProperty("--dy", "8px");
  el.classList.add("is-leaving");
  await wait(kind === "move" ? ms("--duration-slow") : ms("--duration-base"));
}
async function moveTo(i, completed = false) {
  const item = currentItem(), target = completed ? listAction("done") : triageTargets(item)[i];
  const t = completed && target ? { ...target, name: "Сделано" } : target;
  if (!t || !item || captureNeedsReview(item) || tri.busy || undoingMove) return;
  tri.busy = true;
  const tile = $(completed ? '[data-tri="done"]' : `[data-target="${i}"]`);
  if (tile) tile.classList.add("is-chosen");
  let d;
  try {
    await leave("move", tile);
    if (!unlocked || view.name !== "triage" || !state.items.some(entry => entry.id === item.id)) return;
    d = await host.transfer(item, t);
    tri.stats.moved++;
  } catch { return; }
  finally { tri.busy = false; if (unlocked && view.name === "triage") renderTriage(); }
  if (!unlocked) return;
  const move = { delivery: d, name: t.name, stats: tri.stats };
  lastMove = move;
  move.close = toast(`Перенесено в «${t.name}»`, { tone: "accent", icon: "check", action: "Отменить", timeout: 4000,
    onAction: () => undoMove(move) });
}
async function undoMove(move = lastMove) {
  if (!unlocked || !move || tri.busy || undoingMove) return;
  undoingMove = true;
  try {
    const restored = await host.undoTransfer(move.delivery);
    if (lastMove === move) lastMove = null;
    move.close?.();
    if (!unlocked) return;
    if (restored) {
      move.stats.moved = Math.max(0, move.stats.moved - 1);
      if (view.name === "triage") {
        closeSnoozeMenu();
        tri.pos = Math.max(0, state.visibleItems().findIndex(item => item.id === move.delivery.item.id));
        renderTriage();
      }
      toast("Карточка вернулась в Корзину", { icon: "inbox" });
    } else toast(`«${move.name}» уже приняло карточку`, { icon: "info" });
  } catch (error) {
    if (unlocked) toast(`Не удалось отменить перенос. ${error.message || error}`, { tone: "warning", icon: "triangle-alert" });
  } finally { undoingMove = false; }
}
function editCurrentCapture() {
  const item = currentItem();
  if (!item || captureNeedsReview(item) || tri.busy || undoingMove) return;
  closeSnoozeMenu();
  const dialog = document.createElement("dialog");
  dialog.className = "hub-dialog";
  dialog.setAttribute("aria-labelledby","edit-capture-heading");
  dialog.innerHTML = `<form>
    <h2 class="hub-dialog__title" id="edit-capture-heading">Изменить запись</h2>
    <label class="hub-field"><span class="hub-label">Текст записи</span>
      <textarea class="hub-textarea" rows="7" maxlength="4000" autofocus></textarea></label>
    <p class="hub-muted">${item.attachments?.length ? "Вложения сохранятся. " : ""}Ctrl+Enter — сохранить</p>
    <p class="hub-hint hub-hint--error" role="alert"></p>
    <div class="hub-dialog__actions">
      <button type="button" class="hub-btn hub-btn--quiet">Отмена</button>
      <button type="submit" class="hub-btn hub-btn--primary">Сохранить</button>
    </div></form>`;
  const form = dialog.querySelector("form"), field = form.querySelector("textarea");
  const save = form.querySelector("[type=submit]"), cancel = form.querySelector("[type=button]");
  field.value = item.text || "";
  const validate = () => { save.disabled = !field.value.trim() && !item.attachments?.length; };
  validate();
  field.oninput = validate;
  field.onkeydown = event => {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      if (!save.disabled) form.requestSubmit();
    }
  };
  cancel.onclick = () => dialog.close();
  dialog.oncancel = event => { if (field.readOnly) event.preventDefault(); };
  dialog.onclose = () => dialog.remove();
  form.onsubmit = async event => {
    event.preventDefault();
    if (save.disabled || !unlocked) return;
    save.disabled = cancel.disabled = field.readOnly = true;
    try {
      await state.editCapture(item, field.value);
      dialog.close();
      if (unlocked && currentItem()?.id === item.id) document.querySelector('[data-tri="edit"]')?.focus({preventScroll:true});
    } catch (issue) {
      form.querySelector("[role=alert]").textContent = issue.message || String(issue);
      save.disabled = cancel.disabled = field.readOnly = false;
      field.focus();
    }
  };
  document.body.append(dialog);
  dialog.showModal();
  field.setSelectionRange(field.value.length, field.value.length);
}

async function reviewCapture() {
  const item = currentItem();
  if (!captureNeedsReview(item) || tri.busy) return;
  tri.busy = true;
  try { await state.confirmCapture(item.id); }
  catch { /* Хранилище уже показало ошибку. */ }
  finally {
    tri.busy = false;
    if (unlocked && view.name === "triage") renderTriage();
  }
}

async function trashCurrent(rejectCapture = false) {
  const item = currentItem();
  if (!item || tri.busy || captureNeedsReview(item) !== rejectCapture) return;
  tri.busy = true;
  try {
    await leave("trash");
    if (!unlocked || view.name !== "triage" || !await state.setTrashed(item.id, true)) return;
    tri.stats.trashed++;
  } catch { return; }
  finally { tri.busy = false; if (unlocked && view.name === "triage") renderTriage(); }
  toast("Перемещено в мусор", { icon: "trash-2", action: "Отменить", timeout: 4000, onAction: async () => {
    if (!unlocked) return;
    try {
      if (await state.setTrashed(item.id, false)) { tri.stats.trashed--; if (view.name === "triage") renderTriage(); }
    } catch { /* ошибку показывает хранилище */ }
  } });
}
async function snoozeCurrent(until) {
  const item = currentItem();
  if (!item || tri.busy || captureNeedsReview(item)) return;
  closeSnoozeMenu();
  tri.busy = true;
  await leave("snooze");
  const before = state.snooze(item.id, until);
  tri.stats.snoozed++;
  tri.busy = false;
  renderTriage();
  toast(`Отложено до ${whenText(until.toISOString()).replace(/^сегодня, /, "")}`, { icon: "alarm-clock", action: "Отменить", timeout: 4000, onAction: () => {
    state.unsnooze(item.id, before); tri.stats.snoozed--; if (view.name === "triage") renderTriage();
  } });
}
function step(delta) {
  const n = state.visibleItems().length;
  if (!n || tri.busy) return;
  tri.pos = (tri.pos + delta + n) % n;
  renderTriage();
}

/* меню «Отложить до» */
function snoozeOptions(now = new Date()) {
  const at = (days, h) => { const d = new Date(now); d.setDate(d.getDate() + days); d.setHours(h, 0, 0, 0); return d; };
  const out = [];
  const evening = at(0, 19);
  if (evening - now > 30 * 60e3) out.push({ icon: "sunrise", label: "Сегодня вечером", meta: "19:00", at: evening });
  else out.push({ icon: "sunrise", label: "Завтра вечером", meta: "19:00", at: at(1, 19) });
  out.push({ icon: "sun", label: "Завтра утром", meta: "9:00", at: at(1, 9) });
  const week = at(7, 9);
  out.push({ icon: "calendar-days", label: "Через неделю", meta: fmtDayMonth.format(week), at: week });
  out.push({ icon: "calendar", label: "Выбрать дату…", pick: true });
  return out;
}
function openSnoozeMenu() {
  const item = currentItem();
  if (!item || tri.busy || captureNeedsReview(item)) return;
  const btn = document.querySelector('[data-tri="snooze"]');
  closeSnoozeMenu();
  tri.menu = { idx: 0, opts: snoozeOptions() };
  const ul = document.createElement("ul");
  ul.className = "hub-menu"; ul.id = "snooze-menu";
  ul.setAttribute("role", "listbox"); ul.setAttribute("aria-label", "Отложить до");
  ul.style.left = `${btn.offsetLeft}px`;
  btn.parentElement.appendChild(ul);
  btn.setAttribute("aria-expanded", "true");
  drawSnoozeMenu();
}
function drawSnoozeMenu() {
  const ul = $("#snooze-menu");
  if (!ul || !tri.menu) return;
  const { idx, opts } = tri.menu;
  ul.innerHTML = `<li class="hub-menu__label">Отложить до</li>` + opts.map((o, i) =>
    `${o.pick ? `<li class="hub-menu__sep" role="separator"></li>` : ""}<li class="hub-menu__item${i === idx ? " is-active" : ""}" role="option" aria-selected="${i === idx}" data-snooze="${i}">${iconHTML(o.icon)}${esc(o.label)}${o.meta ? `<span class="hub-menu__meta">${esc(o.meta)}</span>` : ""}</li>`).join("");
  H.icons(ul);
}
function closeSnoozeMenu() {
  const ul = $("#snooze-menu");
  if (ul) ul.remove();
  const btn = document.querySelector('[data-tri="snooze"]');
  if (btn) btn.setAttribute("aria-expanded", "false");
  tri.menu = null;
}
function chooseSnooze(i) {
  const o = tri.menu && tri.menu.opts[i];
  if (!o) return;
  if (o.pick) { closeSnoozeMenu(); pickDate(); return; }
  snoozeCurrent(o.at);
}
function pickDate() {
  const dlg = document.createElement("dialog");
  dlg.className = "hub-dialog";
  dlg.setAttribute("aria-labelledby", "pick-title");
  const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1);
  const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  dlg.innerHTML = `<form method="dialog">
    <h2 class="hub-dialog__title" id="pick-title">Отложить до</h2>
    <p class="hub-dialog__body">Элемент вернётся в корзину в этот день в 9:00.</p>
    <div class="hub-field" style="margin-top:var(--space-4)"><label class="hub-label" for="pick-date">Дата</label>
      <input class="hub-input" type="date" id="pick-date" required min="${iso(new Date())}" value="${iso(tomorrow)}"></div>
    <div class="hub-dialog__actions">
      <button class="hub-btn hub-btn--quiet" type="button" value="cancel">Отмена</button>
      <button class="hub-btn hub-btn--primary" type="submit" value="ok">Отложить</button>
    </div></form>`;
  document.body.appendChild(dlg);
  dlg.querySelector('[value="cancel"]').addEventListener("click", () => dlg.close("cancel"));
  dlg.addEventListener("close", () => {
    const v = dlg.querySelector("#pick-date").value, ok = dlg.returnValue === "ok";
    dlg.remove();
    if (!ok || !v) return;
    const [y, m, d] = v.split("-").map(Number);
    const at = new Date(y, m - 1, d, 9, 0, 0, 0);
    if (at <= new Date()) { toast("Это время уже прошло — выберите дату позже", { icon: "info" }); return; }
    snoozeCurrent(at);
  });
  dlg.showModal();
}

function triageKey(e) {
  if (e.target.closest && e.target.closest("dialog")) return;
  if (tri.menu) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = tri.menu.opts.length;
      tri.menu.idx = (tri.menu.idx + (e.key === "ArrowDown" ? 1 : -1) + n) % n;
      drawSnoozeMenu();
    } else if (e.key === "Enter") { e.preventDefault(); chooseSnooze(tri.menu.idx); }
    else if (e.key === "Escape") { e.preventDefault(); closeSnoozeMenu(); }
    return;
  }
  if (matchesKey(e, "back")) { e.preventDefault(); go("today"); return; }
  if (!state.visibleItems().length || isTyping(e.target)) return;
  const action = triageShortcut(e);
  if (!action) return;
  e.preventDefault();
  if ((e.repeat || captureNeedsReview(currentItem())) && action !== "previous" && action !== "next") return;
  if (action.startsWith("target:")) moveTo(Number(action.slice(7)) - 1);
  else if (action === "snooze") openSnoozeMenu();
  else if (action === "delete") trashCurrent();
  else step(action === "next" ? 1 : -1);
}

/* ───────── настройки ───────── */
let stopEditing;
function layoutName(group,id,fallback) {
  const key=id==="nine-lists/backlog"?"backlog":id;
  return layout().names?.[group+"/"+id] || term(state.settings,key,fallback);
}
const appTitle = id => layoutName("appOrder",id,host.name(id));
function openLayoutEditor() {
  if(stopEditing)return;
  go("today");
  const apps=appsInOrder().map(a=>({id:a.id,name:a.manifest.name||a.id,icon:a.manifest.icon}));
  const cards=[inboxCard(),...appsInOrder().map(appCard),myDay.card()];
  const snapshot=()=>JSON.stringify([layout(),state.settings.appOrder]);
  const original=snapshot();
  const initial={...layout(),appOrder:apps.map(a=>a.id)};
  const wasGrouped=grouped(state.settings);
  if(!wasGrouped&&isPhone()&&!initial.todayOrder)initial.todayOrder=["chronos",...cards.filter(c=>c.key!=="chronos").map(c=>c.key)];
  stopEditing=editLayout({
    root:$("#screen-today"),initial,renderCard:cardHTML,icon:iconHTML,
    groups:{
      todayOrder:cards.map(c=>({...c,id:c.key})),todayBlocks,inboxBlocks,inboxActions,
      railOrder:railGroups.map((r,i)=>({...r,icon:["house","inbox","layout-grid","settings"][i]})),appOrder:apps,
      inboxTargets:triageTargets(null,null).map(t=>({id:targetId(t),name:t.name,icon:t.icon})),
    },
    save:async ({appOrder,...layout})=>{
      if(original!==snapshot())return false;
      if (!await state.updateSettings({appOrder,layout,homeLayout:wasGrouped?"grouped":"classic"})) return "failed";
      toast("Расположение сохранено",{icon:"check"});
    },
    close:()=>{
      stopEditing=null;
      renderToday(); renderRail(); renderNavbar();
      if (view.name==="today" && !locking && !isPhone()) focusCapture();
    },
  });
}

const settingsSyncDescription = () => syncStatus.paused
  ? "данные зашифрованы · обмен приостановлен до проверки"
  : syncStatus.configured
  ? "данные зашифрованы · синхронизация настроена"
  : "данные зашифрованы · только на этом устройстве";

function renderSettings() {
  const el = $("#settings");
  const focused = el.contains(document.activeElement) ? document.activeElement : null;
  const mobileData = inTauri && platform === "phone";
  const syncPanel = $("#settings-sync");
  const keepConnection = !syncStatus.configured && !!syncPanel?.querySelector("#gc-id");
  const cur = selectedTheme();
  const schedule = themeScheduleFor(cur, savedThemeSchedule());
  const apps = appsInOrder();
  const openGroups = [...el.querySelectorAll(".shell-shortcut-group")].map(group => group.open);
  el.innerHTML = `
    <div class="settings-grid">
    <aside class="settings-side">
      <h1 class="hub-page-title">Настройки</h1>
      <label class="hub-field"><span class="hub-label">Поиск по настройкам</span><input id="settings-find" type="search" class="hub-input" placeholder="Пароль, тема, копии…"></label>
      <div id="settings-matches" aria-live="polite"></div>
      <nav aria-label="Разделы настроек" id="settings-sections"></nav>
      <select class="hub-input" id="settings-jump" aria-label="Перейти к разделу"></select>
    </aside>
    <div class="settings-content">
    <section class="shell-section" id="settings-profile"><h2 class="hub-section-title">Профиль</h2>
      <p class="hub-muted" id="settings-sync-description">${settingsSyncDescription()}</p>
      <label class="hub-field" style="max-width:360px"><span class="hub-label">Как к вам обращаться</span>
        <input class="hub-input" id="set-name" aria-describedby="name-status" maxlength="40" value="${esc(userName())}" placeholder="Имя для приветствия"></label>
      <p class="hub-hint" role="status" id="name-status"></p>
      <button type="button" class="hub-btn hub-btn--sm" id="name-retry" hidden>Повторить сохранение</button>
      <p class="hub-hint" style="margin-top:var(--space-3)">Видно в приветствии на «Сегодня» и на экране входа. Своё приветствие можно задать в теме.</p>
    </section>
    <section class="shell-section" id="settings-rules"><h2 class="hub-section-title">Автоматизация</h2>
      <p class="hub-hint">Задачи после прочтения книг, запуск Хроноса и тихие часы на этом устройстве.</p>
      <button class="hub-btn" id="rules-open" type="button">Правила и уведомления</button>
    </section>
    <section class="shell-section" id="settings-alarm"></section>
    <section class="shell-section" id="settings-layout"><h2 class="hub-section-title">Расположение интерфейса</h2>
      <label class="hub-row"><input id="show-tips" type="checkbox" ${state.settings.showTips === false ? "" : "checked"}> Показывать подсказки на главной</label>
      ${interfaceOptions(state,esc)}
      <button class="hub-btn" type="button" data-act="edit-layout"><i data-icon="sliders-horizontal"></i>Редактировать расположение</button>
      <label class="hub-check"><input id="settings-celebrations" type="checkbox"${state.settings.celebrations !== false ? " checked" : ""}><span>Анимации достижений</span></label>
    </section>
    <section class="shell-section" id="settings-brand"></section>
    <section class="shell-section" id="settings-themes"><h2 class="hub-section-title">Тема</h2>
      <div class="hub-themes" role="radiogroup" aria-label="Тема">${allThemes().map(t => `
        <button class="hub-theme" type="button" role="radio" tabindex="${t.id === cur.id ? 0 : -1}" aria-checked="${t.id === cur.id}" data-theme-id="${esc(t.id)}">
          <div class="hub-theme__shot shell-theme-shot" data-theme="${esc(t.base)}"
            style="--hub-photo:${esc(themePhoto(t))};--hub-photo-pos:${esc(t.photoPosition || "50% 38%")}">
            <span class="shell-theme-preview__label">${iconHTML("lightbulb")}Мысль в корзину…</span>
          </div>
          <span class="hub-theme__name">${esc(t.name)}${t.id === cur.id ? `<i data-icon="check"></i>` : ""}</span>
          <span class="hub-theme__meta">${t.base === "light" ? "светлая" : t.base === "solid" ? "сплошной цвет" : "тёмная"}${t.custom ? " · своя" : ""}</span>
        </button>`).join("")}
        <button class="hub-theme hub-theme--new" type="button" data-act="theme-new"><i data-icon="image-plus" class="hub-icon--lg"></i><span>Новая тема</span><span class="hub-theme__meta">фото или сплошной цвет</span></button>
      </div>
      <button class="hub-btn hub-btn--sm" type="button" data-act="theme-copy"><i data-icon="copy"></i>Настроить копию выбранной темы</button>
      <form class="shell-theme-schedule" id="theme-schedule">
        <h3 class="hub-label">Вечерний режим</h3>
        <label><input type="checkbox" name="enabled"${schedule.enabled ? " checked" : ""}> Включать по расписанию</label>
        ${cur.id === "marble" ? `<label class="hub-check"><input type="checkbox" name="manual"${schedule.manual ? " checked" : ""}><span>Включить Сенат вручную</span></label>
          <label class="hub-field"><span class="hub-label">Где показывать Сенат</span><select name="scope" class="hub-input">
            <option value="review">В вечернем ревью</option><option value="application"${schedule.scope === "application" ? " selected" : ""}>Во всём Хабе</option></select></label>` : ""}
        <div class="shell-form-row">
          <label class="hub-field"><span class="hub-label">С</span><input class="hub-input" type="time" name="start" value="${esc(schedule.start)}" required></label>
          <label class="hub-field"><span class="hub-label">До</span><input class="hub-input" type="time" name="end" value="${esc(schedule.end)}" required></label>
          <button class="hub-btn hub-btn--sm" type="submit">Сохранить расписание темы</button>
        </div>
        <p class="hub-hint" id="theme-schedule-status" role="status">${themeModeLabel(currentTheme())}</p>
      </form>
      ${(state.themes || []).length ? `<div class="hub-btn-row" style="margin-top:var(--space-3)">${state.themes.map(t => `<button class="hub-btn hub-btn--sm" type="button" data-theme-edit="${esc(t.id)}"><i data-icon="pencil"></i>Изменить «${esc(t.name)}»</button><button class="hub-btn hub-btn--sm hub-btn--quiet" type="button" data-theme-remove="${esc(t.id)}"><i data-icon="trash-2"></i>Удалить</button>`).join("")}</div>` : ""}
      ${aiGuide("theme")}
    </section>
    <div id="settings-sync"></div>
    <section class="shell-section" id="settings-apps"><h2 class="hub-section-title">Приложения</h2>
      ${aiGuide("app")}
      <ul class="hub-list hub-list--divided hub-glass" id="settings-app-order" style="padding:var(--space-1) var(--space-2)">${apps.map((a, i) => `
        <li data-settings-app="${esc(a.id)}"><div class="hub-row">
          ${platform !== "phone" ? `<span class="shell-app-grip" draggable="true" aria-hidden="true" title="Перетащите приложение">${iconHTML("ellipsis-vertical")}</span>` : ""}
          <span class="hub-row__lead">${iconHTML(a.manifest.icon)}</span>
          <button class="hub-row__body shell-row-open" type="button" data-open="${esc(a.id)}"><span class="hub-row__title">${esc(a.manifest.name || a.id)}</span>
            <span class="hub-row__meta">${esc([a.manifest.version ? `версия ${a.manifest.version}` : "", { user: "из папки приложений", installed: "установлено" }[a.source] || "встроено",
              (a.manifest.accepts || []).length ? `принимает: ${(a.manifest.accepts || []).map(x => x.label).join(", ")}` : "",
              (a.manifest.permissions && (a.manifest.permissions.network || []).length) ? "сеть" : ""].filter(Boolean).join(" · "))}</span></button>
          <span class="hub-row__trail">${i < 9 && platform !== "phone" ? shortcutKbd(getShortcut(`app:${i + 1}`)) : ""}
            <button class="hub-btn hub-btn--sm hub-btn--quiet hub-btn--icon" type="button" data-app-move="${esc(a.id)}" data-d="-1" aria-label="Выше" title="Выше"${i === 0 ? " disabled" : ""}><i data-icon="arrow-up"></i></button>
            <button class="hub-btn hub-btn--sm hub-btn--quiet hub-btn--icon" type="button" data-app-move="${esc(a.id)}" data-d="1" aria-label="Ниже" title="Ниже"${i === apps.length - 1 ? " disabled" : ""}><i data-icon="arrow-down"></i></button>
            ${a.source === "installed" ? `<button class="hub-btn hub-btn--sm hub-btn--quiet hub-btn--icon" type="button" data-app-remove="${esc(a.id)}" aria-label="Удалить ${esc(a.manifest.name || a.id)}" title="Удалить"><i data-icon="trash-2"></i></button>` : ""}</span>
        </div></li>`).join("") || `<li class="hub-muted" style="padding:var(--space-3)">Приложений нет.</li>`}
      </ul>
      ${inTauri && platform !== "phone" ? `<div class="hub-btn-row" style="margin-top:var(--space-4)">
        <button class="hub-btn" type="button" data-act="install-folder"><i data-icon="folder-plus"></i>Установить из папки</button>
        <button class="hub-btn" type="button" data-act="install-zip"><i data-icon="file-archive"></i>Из zip</button></div>` : ""}
      <p class="hub-hint" style="margin-top:var(--space-3)">${platform === "phone" ? "Приложения ставятся на ПК и приезжают сюда с синхронизацией." : "Перетащите папку или ZIP в «Настройки», чтобы установить приложение."}</p>
    </section>
    <section class="shell-section" id="settings-pc" hidden></section>
    <section class="shell-section" id="settings-data"><h2 class="hub-section-title">Данные</h2>
      <button class="hub-btn" id="safe-boot" type="button">${safeBoot?"Вернуть сторонние приложения":"Перезапустить без сторонних приложений"}</button>
      <p class="hub-hint">Данные приложений сохранятся. Перед перезапуском сохраните открытые черновики.</p>
      <dl class="shell-kv">
        <dt>Папка данных</dt><dd class="shell-data-path" data-info="dataDir">—</dd>
        ${mobileData ? "" : `<dt>Папка приложений</dt><dd data-info="appsDir">—</dd>`}
        <dt data-version-row>Версия хаба</dt><dd data-info="version" data-version-row>—</dd>
      </dl>
      <p class="hub-hint" style="margin-top:var(--space-3)">${mobileData
        ? "Записи зашифрованы и хранятся во внутреннем хранилище приложения."
        : "Каждая запись — отдельный файл, зашифрованный ключом данных. Ключ открывается паролем или ключом восстановления."}</p>
      ${inTauri ? `<div class="hub-btn-row" style="margin-top:var(--space-4)">${mobileData
        ? '<button class="hub-btn" type="button" data-go="sync"><i data-icon="cloud"></i>К настройкам синхронизации</button>'
        : '<button class="hub-btn" type="button" data-act="open-data"><i data-icon="folder"></i>Открыть папку</button>'}
      </div>
      <details class="shell-guide" data-storage><summary>Хранилище и автокопии</summary>
        <button class="hub-btn" type="button" data-check>Проверить хранилище</button><p role="status"></p>
      </details>
      <details class="shell-guide"><summary>Резервная копия</summary>
        <button class="hub-btn" type="button" data-act="backup-export"><i data-icon="file-archive"></i>Сохранить резервную копию</button>
      </details>` : ""}
    </section>
    <section class="shell-section" id="settings-updates" hidden></section>
    ${inTauri && platform !== "phone" ? `<section class="shell-section" id="settings-devtools">
      <h2 class="hub-section-title">Инструменты разработчика</h2>
      <p class="hub-muted">Для замера задержек откройте DevTools, выберите Performance, включите Screenshots и запишите переключение экранов.</p>
      <div class="hub-btn-row"><button class="hub-btn" type="button" data-act="devtools">Открыть DevTools</button></div>
    </section>` : ""}
    ${platform !== "phone" ? renderShortcuts(desktopKeys) : ""}</div></div>`;
  bindStorage(el);
  settingsSearch(el);
  alarmSettings($("#settings-alarm"),platform==="phone");
  $("#rules-open").onclick=rules.open;
  $("#safe-boot").onclick=()=>{
    if(safeBoot) {localStorage.removeItem("hub:safe-boot");history.replaceState(null,"",location.pathname);} else localStorage.setItem("hub:safe-boot","1");
    location.reload();
  };
  renderBrand($("#settings-brand"), toast, platform);
  el.querySelectorAll(".shell-shortcut-group").forEach((group, i) => { group.open = !!openGroups[i]; });
  $("#settings-shortcuts")?.addEventListener("click", event => {
    const button = event.target.closest("[data-shortcut]");
    if (button) editShortcut(button.dataset.shortcut, saveShortcut);
  });
  H.icons(el);
  const appOrder = $("#settings-app-order");
  let draggedApp, dropApp;
  const clearDrop = () => { dropApp?.removeAttribute("data-app-drop"); dropApp = null; };
  appOrder.ondragstart = event => {
    if (!event.target.closest(".shell-app-grip")) return;
    draggedApp = event.target.closest("[data-settings-app]").dataset.settingsApp;
    event.dataTransfer.setData("text/plain", draggedApp);
    event.dataTransfer.effectAllowed = "move";
  };
  appOrder.ondragover = event => {
    if (!draggedApp) return;
    const row = event.target.closest("[data-settings-app]");
    if (row && row === dropApp) { event.preventDefault(); event.dataTransfer.dropEffect = "move"; return; }
    clearDrop();
    if (!row || row.dataset.settingsApp === draggedApp) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    dropApp = row;
    row.setAttribute("data-app-drop", "");
  };
  appOrder.ondrop = event => {
    if (!draggedApp || !dropApp) return;
    event.preventDefault();
    const ids = appsInOrder().map(app => app.id);
    const offset = ids.indexOf(dropApp.dataset.settingsApp) - ids.indexOf(draggedApp);
    clearDrop();
    moveApp(draggedApp, offset);
    draggedApp = null;
  };
  appOrder.ondragend = () => { draggedApp = null; clearDrop(); };
  $("#show-tips").onchange = async event => {
    const showTips = event.target.checked;
    if (!await state.updateSettings({showTips})) {
      event.target.checked = !showTips;
      toast("Не удалось сохранить настройку", {tone:"danger"});
    }
  };
  $("#settings-celebrations").onchange = async event => {
    const field = event.target;
    if (!await state.setSetting("celebrations", field.checked)) field.checked = state.settings.celebrations !== false;
  };
  el.querySelector(".hub-themes").onkeydown = event => {
    if (!event.target.matches("[data-theme-id]") || event.altKey || event.ctrlKey || event.metaKey) return;
    const radios = [...el.querySelectorAll("[data-theme-id]")];
    const i = radios.indexOf(event.target), last = radios.length - 1;
    const index = { ArrowRight:i+1, ArrowDown:i+1, ArrowLeft:i-1, ArrowUp:i-1, Home:0, End:last }[event.key];
    if (typeof index !== "number") return;
    event.preventDefault();
    const next = radios[(index + radios.length) % radios.length];
    next.focus();
    next.click();
  };
  $("#theme-schedule").onsubmit = async event => {
    event.preventDefault();
    const { enabled, start, end, manual, scope } = Object.fromEntries(new FormData(event.currentTarget));
    if (enabled && (!validThemeTime(start) || !validThemeTime(end) || start === end)) {
      $("#theme-schedule-status").textContent = "Укажите разное время начала и окончания.";
      return;
    }
    const schedules = { ...state.local.themeSchedules };
    schedules[cur.id] = { enabled: Boolean(enabled), start, end, ...(cur.id === "marble" ? { manual: Boolean(manual), scope } : {}) };
    if (cur.id === "forest") delete schedules["forest-evening"];
    if (!await state.setLocal("themeSchedules", schedules)) return;
    toast("Расписание темы сохранено", { icon: "check" });
  };
  const nm = $("#set-name"), note = $("#name-status"), retry = $("#name-retry");
  const clearNameStatus = () => {
    nm.removeAttribute("aria-invalid");
    note.textContent = "";
    retry.hidden = true;
  };
  let savingName = false;
  async function saveName() {
    if (savingName || nm.value.trim() === userName()) return;
    savingName = true;
    nm.readOnly = true;
    clearNameStatus();
    note.textContent = "Сохраняем имя…";
    const saved = await state.setSetting("name", nm.value.trim());
    nm.readOnly = savingName = false;
    if (saved) {
      note.textContent = "Сохранено на устройстве";
    } else {
      nm.setAttribute("aria-invalid", "true");
      note.textContent = "Имя не сохранено. Проверьте доступ к хранилищу и повторите попытку.";
      retry.hidden = false;
    }
  }
  nm.addEventListener("input", clearNameStatus);
  nm.addEventListener("change", saveName);
  retry.onclick = () => { nm.focus(); void saveName(); };
  const syncSlot = $("#settings-sync");
  if (keepConnection) syncSlot.replaceWith(syncPanel);
  else renderSyncSettings(syncSlot, syncCtx());
  settingsNavigation(el);
  // При перерисовке возвращаем фокус на тот же элемент, включая крайние позиции списка.
  if (focused && !focused.isConnected) {
    let next;
    if (focused.dataset.themeId) next = el.querySelector('[data-theme-id][aria-checked="true"]');
    else if (focused.dataset.appMove) {
      const buttons = [...el.querySelectorAll("[data-app-move]:enabled")].filter(b => b.dataset.appMove === focused.dataset.appMove);
      next = buttons.find(b => b.dataset.d === focused.dataset.d) || buttons[0];
    } else if (focused.id) next = document.getElementById(focused.id);
    if (next && el.contains(next)) next.focus({preventScroll:true});
  }
  const infoFields = [...el.querySelectorAll("[data-info]")];
  const updates = $("#settings-updates");
  core.info().then(info => {
    for (const field of infoFields) field.textContent = info[field.dataset.info] || "—";
    if (updates.isConnected && info.updatesSupported) {
      for (const row of el.querySelectorAll("[data-version-row]")) row.hidden = true;
      renderUpdates(updates, info.version, info.updateMode);
    }
  }).catch(() => {});
  if (inTauri && platform !== "phone") {
    const pc = $("#settings-pc");
    core.desktopPrefs().then(desk => {
      if (pc.isConnected) renderDesktopPrefs(pc, desk);
    }).catch(() => {});
  }
}
function renderDesktopPrefs(el, desk) {
  el.hidden = false;
  el.innerHTML = `<h2 class="hub-section-title">Этот компьютер</h2>
      <div style="display:grid;gap:var(--space-4)">
        <label class="hub-switch"><input type="checkbox" role="switch" id="pc-autostart"${desk.autostart ? " checked" : ""}><span>Открывать хаб при входе в Windows</span></label>
        <label class="hub-switch"><input type="checkbox" role="switch" id="pc-tray"${desk.closeToTray ? " checked" : ""}><span>Крестик прячет хаб в трей</span></label>
        <label class="hub-switch"><input type="checkbox" role="switch" id="pc-chronos-locked"${desk.chronosWhenLocked ? " checked" : ""}><span>Быстрые занятия Хроноса при заблокированном Хабе</span></label>
      </div>
      <p class="hub-hint" style="margin-top:var(--space-3)">${desk.closeToTray ? "Хаб остаётся в трее после закрытия окна." : "Крестик завершает работу Хаба."}
        ${desk.captureAvailable === false ? "" : `${shortcutKbd(getShortcut("globalCapture"))} открывает мини-окно поверх других программ.`}</p>
`;
  for (const [sel, key] of [["#pc-autostart", "autostart"], ["#pc-tray", "closeToTray"], ["#pc-chronos-locked", "chronosWhenLocked"]]) {
    const sw = el.querySelector(sel);
    sw.addEventListener("change", async () => {
      sw.disabled = true;
      try {
        await core.desktopSet({ [key]: sw.checked });
        desk[key] = sw.checked;
        toast("Сохранено", { icon: "check" });
        if (key === "closeToTray") renderDesktopPrefs(el, desk);
      } catch (err) {
        sw.checked = desk[key];
        toast(String(err.message || err), { tone: "danger", icon: "circle-alert" });
      } finally { sw.disabled = false; }
    });
  }
}

let passwordOptional = false;
function setPasswordOptional(value) {
  passwordOptional = value === true;
  html.toggleAttribute("data-device-entry", passwordOptional);
}

function syncCtx() {
  return {
    state, toast, platform, passwordOptional,
    onPasswordEnabled: () => { setPasswordOptional(false); renderSettings(); },
    appName: ns => (ns === "hub" ? "Хаб" : host && host.apps.has(ns) ? host.name(ns) : ns),
    refresh: async () => { clearSearchIndex(); setSyncStatus(await core.syncStatus().catch(() => null)); await state.load(); if (view.name === "settings") renderSettings(); renderSyncPills(); },
    lockNow,
    afterRestore: c => {
      if (c && c.ns !== "hub" && host) {
        host.reload(c.ns);
        if (c.ns === "chronos") host.activityChanged([c.key]);
        host.statisticsChanged(c.ns, [c.key]);
      }
      state.load().then(() => { if (view.name === "settings") renderSettings(); });
    },
  };
}

/* ───────── клавиши ───────── */
function refreshShortcuts() {
  loadShortcuts(state.local?.shortcuts, desktopKeys);
  activeShellKeys = shellShortcuts(platform !== "phone" && (!inTauri || desktopKeys?.chronosAvailable !== true));
  host?.broadcastShortcuts();
  for (const b of document.querySelectorAll('button[data-go="lock"]')) b.title = `Заблокировать · ${shortcutLabel(getShortcut("lock"))}`;
  const top = document.querySelector('button[data-panel="top"]');
  top.title = `Строка ввода сверху · ${shortcutLabel(getShortcut("capture"))}`;
  $("#triage-back-key").innerHTML = shortcutKbd(getShortcut("back"));
  const lockHint = $("[data-lock-keys]");
  if (lockHint) lockHint.innerHTML = shortcutKbd(getShortcut("lock"));
  const input = $("#capture-main .hub-capture__input");
  const note = $("#capture-main .hub-capture__note");
  if (!input.value && note.classList.contains("is-idle")) note.textContent = `${shortcutLabel(getShortcut("submit"))} — сохранить, разобрать можно потом`;
}

async function saveShortcut(id, value) {
  if (id === "globalCapture" && inTauri) {
    await core.desktopCaptureShortcut(value);
    desktopKeys = { ...desktopKeys, captureShortcut: value, captureAvailable: true };
  } else if (id === "globalChronos" && inTauri) {
    await core.desktopChronosShortcut(value);
    desktopKeys = { ...desktopKeys, chronosShortcut: value, chronosAvailable: true };
  } else {
    const shortcuts = { ...state.local.shortcuts, [id]: value };
    if (!await state.setLocal("shortcuts", shortcuts)) throw new Error("Сочетание не сохранено. Повторите попытку.");
  }
  refreshShortcuts();
  renderRail();
  if (view.name === "settings") renderSettings();
  toast("Сочетание сохранено", { icon: "check" });
}

function openChronosQuick() {
  if (inTauri && platform !== "phone") {
    void core.openChronosPopup().catch(error => toast(error.message || String(error), { tone: "danger" }));
  } else if (unlocked && host?.apps.has("chronos") && !$("dialog[open]")) openApp("chronos", { open: "quick" }, "app.open");
}
function handleHotkey(k) {
  if ($("dialog[aria-labelledby=shortcut-title][open]")) return;
  if (k === "globalChronos") { openChronosQuick(); return; }
  if (!unlocked) return;
  if (k === "capture") focusCapture();
  else if (k === "undo") void undoMove();
  else if (k === "lock") lockNow();
  else if (k === "back" && view.name === "app" && !$("dialog[open]")) go("back");
  else if (k.startsWith("app:")) { const a = appsInOrder()[Number(k.slice(4)) - 1]; if (a) openApp(a.id); }
  else if (k === "command") openPalette();
}
function openPalette() {
  const session=hubDataQueue;
  openCommand({
    toast,
    apps: () => appsInOrder().map(a => ({ id: a.id, name: appTitle(a.id), icon: a.manifest.icon })),
    inboxName:term(state.settings,"inbox"),
    items: () => state.visibleItems(),
    ready: () => session.tail,
    recent: () => recentApps,
    iconHTML: icon => iconHTML(icon),
    openApp, enabled:builtIn, day:(id,mode)=>myDay.open(mode,id.split("/")[0]), active:()=>unlocked&&hubReady&&!locking&&hubDataQueue===session,
    openItem: id => { startTriage(); const i = state.visibleItems().findIndex(x => x.id === id); if (i >= 0) { tri.pos = i; renderTriage(); } },
    capture: async text => {
      const item = await state.add(text);
      if (!item || !unlocked) return;
      rememberCapture(item.id);
      toast(`В корзине — ${plural(state.visibleItems().length, UNSORTED)}`, { icon: "check", tone: "accent", action: "Отменить", onAction: () => undoCapture(item.id), timeout: 2600 });
    },
    commands: [
      { id:"rules", label:"Правила и уведомления", icon:"bell", run:rules.open },
      { id: "capture", label: "Новая мысль", icon: "lightbulb", keys: shortcutLabels(getShortcut("capture")), words: "корзина ввод", run: () => focusCapture() },
      { id: "today", label: "Сегодня", icon: "house", words: "главная", run: () => go("today") },
      { id: "triage", label: sectionName("inbox", "Разобрать корзину", n=>`Разобрать · ${n}`), icon: "inbox", meta: plural(state.visibleItems().length, ["элемент", "элемента", "элементов"]), words: "разбор", run: () => go("triage") },
      ...(syncStatus.configured && !syncStatus.paused && syncStatus.state !== "running" ? [{ id: "sync", label: "Синхронизировать сейчас", icon: "refresh-cw", words: "drive google", run: async () => {
        try {
          await core.syncNow();
          toast("Запрос на синхронизацию отправлен", { icon: "refresh-cw" });
        } catch (error) {
          toast("Не удалось запустить обмен. " + (error.message || error), { tone:"danger" });
        }
      } }] : []),
      { id: "theme", label: "Сменить тему…", icon: "palette", words: "фон фото", run: () => { go("settings"); setTimeout(() => { const s = $("#settings-themes"); if (s) s.scrollIntoView({ block: "start" }); }, 80); } },
      ...(inTauri && platform !== "phone" ? [{ id: "install", label: "Установить приложение…", icon: "package", words: "zip папка", run: () => pickAndInstall("folder", installCtx()) }] : []),
      { id: "settings", label: "Настройки", icon: "settings", run: () => go("settings") },
      { id: "lock", label: "Заблокировать", icon: "lock", keys: shortcutLabels(getShortcut("lock")), words: "запереть", run: () => lockNow() },
    ],
  });
}
const isTyping = t => t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
document.addEventListener("keydown", e => {
  if (!unlocked || e.defaultPrevented || e.isComposing || e.target.closest?.("dialog")) return;
  if (stopEditing) {
    if(matchShellKey(e, activeShellKeys)==="lock"){e.preventDefault();if(!e.repeat)handleHotkey("lock");}
    return;
  }
  if (e.key === "F12" && inTauri && platform !== "phone") {
    e.preventDefault();
    core.openDevTools().catch(err => toast(String(err.message || err), { tone: "danger", icon: "circle-alert" }));
    return;
  }
  if (lastMove && !isTyping(e.target) && matchesKey(e, "undo")) {
    e.preventDefault();
    if (!e.repeat) void undoMove();
    return;
  }
  const k = matchShellKey(e, activeShellKeys);
  if (k && (k !== "back" || view.name === "app")) { e.preventDefault(); if (!e.repeat) handleHotkey(k); return; }
  if (!inTauri && matchesKey(e, "globalCapture")) { e.preventDefault(); if (!e.repeat) handleHotkey("capture"); return; }
  if (view.name === "triage") { triageKey(e); return; }
  if (view.name === "today" && matchesKey(e, "todayCapture") && !isTyping(e.target)) { e.preventDefault(); focusCapture(); return; }
  if (["settings", "apps"].includes(view.name) && matchesKey(e, "back")) { e.preventDefault(); go("today"); }
});

/* ───────── клики ───────── */
document.addEventListener("click", e => {
  const t = e.target.closest("[data-go],[data-open],[data-card-action],[data-target],[data-tri],[data-snooze],[data-theme-id],[data-act]");
  if (!t) { if (tri.menu && !e.target.closest("#snooze-menu")) closeSnoozeMenu(); return; }
  const d = t.dataset;
  if (d.go) go(d.go);
  else if (d.open) openApp(d.open);
  else if (d.cardAction) {
    if (d.cardAction === "inbox") go("triage");
    else if (d.cardAction === "hub:projects" && grouped(state.settings)) openApp("nine-lists",{open:"projects"},"app.open");
    else if (d.cardAction === "my-day") myDay.open();
    else { const c = state.cards[d.cardAction]; openApp(d.cardAction, c?.action); }
  }
  else if (d.act === "my-day-return") myDay.open("review");
  else if (d.act === "today-chronos" && unlocked && builtIn("chronos")) {
    if (d.timer) host.stopChronosTimer(d.timer);
    else openApp("chronos", { open: "quick" }, "app.open");
  }
  else if (d.target) moveTo(Number(d.target));
  else if (d.tri === "edit") editCurrentCapture();
  else if (d.tri === "snooze") { tri.menu ? closeSnoozeMenu() : openSnoozeMenu(); }
  else if (d.tri === "done") moveTo(null, true);
  else if (d.tri === "trash") trashCurrent();
  else if (d.tri === "capture-yes") reviewCapture();
  else if (d.tri === "capture-no") trashCurrent(true);
  else if (d.tri === "capture-later" && !tri.busy) {
    if (state.visibleItems().length > 1) step(1);
    else go("today");
  }
  else if (d.tri === "open-trash") openApp("nine-lists", { open: "trash" }, "app.open");
  else if (d.tri === "skip") step(1);
  else if (d.snooze) chooseSnooze(Number(d.snooze));
  else if (d.themeId) { state.setLocal("theme", d.themeId); }
  else if (d.act === "devtools" && unlocked) core.openDevTools().catch(err => toast(String(err.message || err), { tone: "danger", icon: "circle-alert" }));
  else if (d.act === "open-data") core.openDataDir().catch(err => toast(`Не открылась: ${err.message || err}`, { tone: "danger" }));
  else if (d.act === "backup-export" && unlocked) openBackupExport(toast);
  else if (d.act === "install-folder") pickAndInstall("folder", installCtx());
  else if (d.act === "install-zip") pickAndInstall("zip", installCtx());
  else if (d.act === "labels" && unlocked) editLabels(state,esc);
  else if (d.act === "home-layout" && unlocked) {
    void state.updateSettings({homeLayout:d.choice}).then(saved=>{
      if(!saved) toast("Не удалось сохранить раскладку",{tone:"danger"});
      else $("#settings-layout")?.querySelector(`[data-choice="${d.choice}"]`)?.focus({preventScroll:true});
    });
  }
  else if (d.act === "tour" && unlocked) tour(state.settings,esc);
  else if (d.act === "expand-apps" && unlocked) {
    appsExpanded=!appsExpanded;
    localStorage.setItem("hub:today-apps",appsExpanded?"open":"closed");
    renderToday();
  }
  else if (d.act === "card-help" && unlocked) {
    const key=t.closest("[data-card]").dataset.card;
    explain({key,name:t.parentNode.querySelector("span").textContent},host.apps.get(key)?.manifest.description,esc);
  }
  else if (d.act === "edit-layout") openLayoutEditor();
  else if (d.act === "theme-new") themeEditor(themeCtx());
  else if (d.act === "theme-copy") editTheme(allThemes().find(t => t.id === manualThemeId()) || currentTheme(), true);
  else if (d.act === "ai-app" || d.act === "ai-theme") showAiPrompt(d.act.slice(3), toast);
});
document.addEventListener("click", async e => {
  const t = e.target.closest("[data-app-remove],[data-theme-remove],[data-theme-edit],[data-app-move]");
  if (!t || !unlocked) return;
  if (t.dataset.appMove) moveApp(t.dataset.appMove, Number(t.dataset.d));
  else if (t.dataset.themeEdit) editTheme(state.themes.find(x => x.id === t.dataset.themeEdit));
  else if (t.dataset.appRemove) { const a = host.apps.get(t.dataset.appRemove); if (a) uninstall(a, installCtx()); }
  else {
    const id = t.dataset.themeRemove;
    if (state.local.theme === id && !await state.setLocal("theme", "forest")) return;
    await core.removeTheme(id);
    if (customPhotos.has(id)) { URL.revokeObjectURL(customPhotos.get(id)); customPhotos.delete(id); }
    await state.load();
    applyTheme();
    if (view.name === "settings") renderSettings();
    toast("Тема удалена", { icon: "trash-2" });
  }
});
async function editTheme(theme, copy = false) {
  if (!theme) return;
  let photo;
  try {
    if (theme.photo || theme.photoTheme) {
      if (theme.custom) photo = await core.get("hub", `themes/${theme.id}/photo`);
      else {
        const source = themes.find(t => t.id === theme.photoTheme) || theme;
        const res = await fetch(`hub/themes/${source.id}/${source.photo}`);
        if (res.ok) photo = await res.blob();
      }
      if (!(photo instanceof Blob)) throw new Error("Фото ещё не загрузилось");
    }
    if (unlocked) themeEditor(themeCtx(), { theme, photo, copy });
  } catch (err) { toast(String(err.message || err), { tone: "warning", icon: "triangle-alert" }); }
}
function themeCtx() {
  return {
    toast, name: userName,
    afterSave: async id => {
      if (customPhotos.has(id)) { URL.revokeObjectURL(customPhotos.get(id)); customPhotos.delete(id); }
      await state.load(); await loadCustomPhotos();
      if (state.local.theme === id) applyTheme(); else if (!await state.setLocal("theme", id)) return;
      if (view.name === "settings") renderSettings();
      renderHello();
      toast("Тема сохранена", { tone: "success", icon: "circle-check" });
    },
  };
}
function installCtx() {
  return {
    toast,
    unlocked: () => unlocked,
    openApp: id => openApp(id),
    captureAt: pos => captureAt(pos && document.elementFromPoint(pos.x / window.devicePixelRatio, pos.y / window.devicePixelRatio)),
    attachCapture,
    knowledgeAt: pos => {
      if (!pos || view.app !== "knowledge" || !builtIn("knowledge")) return null;
      const frame = host.frames.get("knowledge");
      const x = pos.x / window.devicePixelRatio, y = pos.y / window.devicePixelRatio;
      if (!frame || document.elementFromPoint(x,y) !== frame.iframe) return null;
      const box = frame.iframe.getBoundingClientRect();
      return {frame, point:{x:x-box.left, y:y-box.top}};
    },
    knowledgeEvent: (frame,event,payload) => {
      if (unlocked && frame === host.frames.get("knowledge") && builtIn("knowledge")) host.post("knowledge",event,payload);
    },
    repetitionAt: pos => {
      if (!pos || view.app !== "repetition" || host.apps.get("repetition")?.source !== "builtin") return false;
      const el = document.elementFromPoint(pos.x / window.devicePixelRatio, pos.y / window.devicePixelRatio);
      return el?.matches('iframe[data-app="repetition"]') ? el : null;
    },
    importRepetition: (target, files) => {
      if (unlocked && host.frames.get("repetition")?.iframe === target) host.importRepetition(files);
    },
    afterInstall: async p => { await state.load(); await loadCustomPhotos(); await reloadApps(p?.kind === "app" ? p.id : null); },
  };
}
/* список приложений поменялся: установка, удаление, синхронизация с другого устройства */
const safeBoot=localStorage.getItem("hub:safe-boot")==="1" || location.hash==="#safe";
const availableApps=list=>safeBoot?list.filter(a=>a.source==="builtin"):list;
async function reloadApps(updatedId, active = () => unlocked) {
  if (!host) return;
  let list = [];
  try { list = availableApps(await core.apps()); } catch (e) { console.error(e); return; }
  if (!active()) return;
  const ids = new Set(list.map(a => a.id));
  for (const id of host.frames.keys()) if (!ids.has(id)) host.remove(id);
  const changed = list.filter(a => {
    const old = host.apps.get(a.id);
    return a.id === updatedId || (old && (old.source !== a.source || JSON.stringify(old.manifest) !== JSON.stringify(a.manifest)));
  });
  invalidateHistory();
  host.apps.clear();
  homeValidUntil = 0;
  mosaic.reset();
  clearSearchIndex();
  host.setApps(list);
  window.dispatchEvent(new Event("hub-search-refresh"));
  if (changed.some(app => app.id === "chronos")) host.activityChanged();
  for (const a of changed) host.reload(a.id);
  host.startBackgroundApps();
  host.flushAll();
  if (view.name === "app" && !host.apps.has(view.app)) go("today");
  else if (view.name === "today") renderToday();
  else if (view.name === "settings") renderSettings();
  else if (view.name === "apps") renderApps();
  renderRail();
}
/* кнопки заголовка: панели и окно */
document.addEventListener("click", e => {
  const p = e.target.closest("[data-panel]");
  if (p && unlocked) { state.setLocal(p.dataset.panel, !state.local[p.dataset.panel]).then(renderTitlebar); return; }
  const w = e.target.closest("[data-win]");
  if (w) core.windowAction(w.dataset.win);
});
document.addEventListener("mouseover", e => {
  const li = e.target.closest && e.target.closest("[data-snooze]");
  if (li && tri.menu && tri.menu.idx !== Number(li.dataset.snooze)) { tri.menu.idx = Number(li.dataset.snooze); drawSnoozeMenu(); }
});

/* ───────── изменения данных ───────── */
state.addEventListener("change", e => {
  const what = e.detail;
  homeValidUntil = 0;
  if (unlocked && ["inbox", "inbox-metrics", "deliveries"].includes(what)) {
    host?.statisticsChanged("hub", [what === "inbox-metrics" ? "inbox-metrics/" : `${what}/`]);
  }
  if (what === "trash" && unlocked) host?.trashChanged();
  if ((what === "inbox" || what === "deliveries") && unlocked) host?.projectInboxChanged();
  if (what === "inbox") {
    recordsChanged(["hub"], {hub:["inbox"]});
    renderNavbar();
    if (view.name === "today") renderToday();
    if (view.name === "triage" && !tri.busy && !tri.menu) renderTriage();
    if (view.name === "app" || view.name === "settings") renderRail();
  } else if (what === "cards") {
    if (view.name === "today") renderToday();
  } else if (what === "profile") {
    applyTheme();
    renderHello();
  } else if (what === "settings") {
    applyTheme();
    if (unlocked && host) {
      renderNavbar();
      if(view.name==="apps") renderApps();
      if(view.name==="app") { $("#appbar-title").textContent=appTitle(view.app); renderTitlebar(); }
      for(const id of ["chronos","nine-lists"]) if(builtIn(id) && host.frames.get(id)?.loaded) host.post(id,"interface.labels",appLabels(state.settings,id));
    }
    if (unlocked && host) {
      renderRail();
      if (view.name === "today") renderToday();
      if (view.name === "triage" && !tri.busy && !tri.menu) renderTriage();
    }
    if (view.name === "settings") renderSettings();
  } else if (what === "conflicts") {
    renderSyncPills();
    if (view.name === "settings") renderSettings();
  }
});

/* отложенные возвращаются, приветствие и дата меняются */
let lastSnoozeCheck = Date.now();
setInterval(() => {
  refreshScheduledTheme();
  const now = Date.now();
  const back = state.openItems().some(i => i.snoozeUntil && Date.parse(i.snoozeUntil) > lastSnoozeCheck && Date.parse(i.snoozeUntil) <= now);
  lastSnoozeCheck = now;
  if (!unlocked) return;
  if (back) state.changed("inbox");
  else if (view.name === "today") { void host?.refreshChronosCard(); renderToday(); }
  else renderHello();
}, 30e3);

/* ───────── замок ───────── */
let lastActivity = Date.now(), locking = false;
const touch = () => { lastActivity = Date.now(); };
["keydown", "pointerdown", "wheel", "touchstart"].forEach(ev => document.addEventListener(ev, touch, { capture: true, passive: true }));
setInterval(() => {
  const min = Number(state.local && state.local.autolock);
  if (unlocked && min > 0 && Date.now() - lastActivity > min * 60e3) lockNow();
}, 15e3);

async function lockNow() {
  if (!unlocked || locking || passwordOptional) return;
  homeValidUntil = 0;
  mosaic.reset();
  clearTimeout(retryBackup);
  locking = true;
  clearSearchIndex();
  for (const close of preferenceFailures.values()) close();
  preferenceFailures.clear();
  stopEditing?.();
  rules.stop();
  voiceCapture.lock();
  // Сразу скрываем открытые документы. Зависший модуль не должен отменять блокировку.
  document.body.inert = true;
  document.body.style.visibility = "hidden";
  let timer;
  const saved = await Promise.race([
    Promise.allSettled([host?.flushBeforeLock(), myDay.flushNote(), ...state.pendingCaptures, ...state.pendingSettings])
      .then(results => results.every(r => r.status === "fulfilled" && r.value !== false)),
    new Promise(resolve => { timer = setTimeout(() => resolve(false), 5000); }),
  ]);
  clearTimeout(timer);
  unlocked = false;
  hubReady = false;
  clearTimeout(refreshTimer);
  refreshTimer = null;
  receivedDuringStartup.clear();
  dayReady = false;
  myDay.reset();
  hubDataQueue = { tail: Promise.resolve() };
  lastMove?.close?.();
  lastMove = null;
  resetCapture();
  clearTriagePhotos();
  for (const capture of [$("#capture-main"), $("#capture-compact")]) {
    capture.reset();
    capture.querySelector(".hub-capture__input").dispatchEvent(new Event("input"));
  }
  for (const photo of customPhotos.values()) URL.revokeObjectURL(photo);
  customPhotos.clear();
  state.inboxMetrics.clear();
  state.revisions.clear();
  state.resolved.clear();
  state.folders = [];
  state.themes = [];
  html.dataset.view = "none"; renderNavbar();
  closeSnoozeMenu();
  captureDialog?.querySelector("form").reset();
  document.querySelectorAll("dialog").forEach(d => d.close());
  if (host) host.reset();
  const rail = $("#rail");
  rail.replaceChildren();
  delete rail._markup;
  delete rail._names;
  invalidateHistory();
  window.HubActivityColors.clear();
  core.driveCancel().catch(() => {});
  try { await core.lock(); } catch (e) { console.error(e); }
  $("#settings").onscroll=null;
  state.items = []; state.trashItems = []; state.cards = {}; state.deliveries = []; state.conflicts = [];
  for (const sel of ["#today-cards", "#triage", "#settings"]) { const el = $(sel); if (el) el.innerHTML = ""; }
  applyTheme();
  const unlock = runLock();
  document.body.style.visibility = "";
  document.body.inert = false;
  await unlock;
  locking = false;
  await enterHub();
  if (!saved) toast("При блокировке не все записи удалось подтвердить. Проверьте последние правки.", { tone: "danger", timeout: 10000 });
}

core.onQuickCapture?.(capture => {
  if (unlocked) state.applyCapture(capture);
});

/* синхронизация: статус и чужие правки */
function applySyncStatus(st) {
  if (!st) return;
  const previous = syncStatus;
  setSyncStatus(st);
  if (!unlocked) return;
  setDevice(st.device || platform);
  renderSyncPills();
  if (view.name !== "settings") return;
  const panel = $("#settings-sync");
  const description = $("#settings-sync-description");
  if (description) description.textContent = settingsSyncDescription();
  if (previous.configured !== st.configured || previous.kind !== st.kind || previous.dataPath !== st.dataPath
      || !!previous.paused !== !!st.paused || JSON.stringify(previous.returnPoints || []) !== JSON.stringify(st.returnPoints || [])) {
    if (panel && (st.configured || !panel.querySelector("#gc-id"))) renderSyncSettings(panel, syncCtx());
  } else {
    updateSyncSettingsStatus(panel, state.unresolvedCount);
    if (JSON.stringify(previous.folders) !== JSON.stringify(st.folders)) updateSyncFolderList(panel, state.folders);
  }
}
core.onSync(applySyncStatus);
if (inTauri) {
  core.onSyncProgress(progress => {
    if (!unlocked || !syncStatus.configured) return;
    setSyncProgress(progress);
    renderSyncPills();
    updateSyncSettingsStatus($("#settings-sync"), state.unresolvedCount);
  });
  const reportActivity = event => core.syncActivity(!document.hidden, event.type === "online").catch(() => {});
  document.addEventListener("visibilitychange", reportActivity);
  window.addEventListener("focus", reportActivity);
  window.addEventListener("online", reportActivity);
}
// Merge repeated sync notifications. A namespace without a key list always
// wins over narrower patches. Flush once per burst, even during a long sync.
let refreshTimer;
core.onDataChanged(({namespaces = [], keys = {}} = {}) => {
  if (locking && !hubReady) return;
  for (const ns of namespaces) {
    if (!keys[ns]?.length) receivedDuringStartup.set(ns,null);
    else if (receivedDuringStartup.get(ns) !== null) {
      if (!receivedDuringStartup.has(ns)) receivedDuringStartup.set(ns,new Set());
      const set = receivedDuringStartup.get(ns);
      for (const key of keys[ns]) set.add(key);
    }
  }
  if (hubReady && !refreshTimer) refreshTimer = setTimeout(flushChanges, 40);
});
function flushChanges() {
  clearTimeout(refreshTimer);
  refreshTimer = null;
  if (!hubReady || !receivedDuringStartup.size) return;
  const queued = [...receivedDuringStartup];
  receivedDuringStartup.clear();
  receiveDataChanged({namespaces:queued.map(([ns])=>ns), keys:Object.fromEntries(queued.map(([ns,set])=>[ns,set ? [...set] : undefined]))});
}
function receiveDataChanged({ namespaces = [], keys = {} } = {}) {
  if(namespaces.some(ns=>ns==="books"||ns==="calendar"))rules.tick();
  if (namespaces.includes("hub")) {
    const queue = hubDataQueue;
    const active = () => unlocked && queue === hubDataQueue;
    queue.tail = queue.tail.then(() => refreshHubData(keys.hub, active)).catch(console.error);
  }
  if (namespaces.includes("chronos")) invalidateHistory();
  recordsChanged(namespaces, keys);
  for (const ns of namespaces) mosaic.invalidate(ns, keys[ns]);
  if (namespaces.includes("chronos")) host.activityChanged(keys.chronos);
  if (namespaces.includes("knowledge")) host.knowledgeChanged(keys.knowledge);
  if (namespaces.includes("nine-lists")) host.migrateNotes(() => unlocked);
  for (const ns of namespaces) {
    if (ns === "hub") continue;
    host.statisticsChanged(ns, keys[ns]);
    if (!host.frames.has(ns)) continue;
    const shown = view.name === "app" && host.active === ns;
    const watching = host.frames.get(ns).watching;
    void host.refreshData(ns, keys[ns]);
    if (shown && !watching) toast(`Пришли изменения с другого устройства — «${host.name(ns)}» обновлено`, { icon: "refresh-cw" });
  }
}

async function refreshHubData(keys, active) {
  if (!active()) return;
  const full = !keys?.length || keys.some(key => key === "inbox" || key === "deliveries");
  const touched = pattern => full || keys.some(key => pattern.test(key));
  if (!full && keys.every(key => key.startsWith("app-reminders/"))) return;
  homeValidUntil = 0;
  if (full) await state.load(active);
  else await state.loadChanges(keys, active);
  if (!active()) return;
  homeValidUntil = 0;
  if (touched(/^day\//)) void refreshMyDay();
  host.statisticsChanged("hub", keys);
  if (touched(/^themes\//)) {
    for (const key of keys || []) {
      const id = /^themes\/([^/]+)(?:\/photo)?$/.exec(key)?.[1];
      if (!customPhotos.has(id)) continue;
      URL.revokeObjectURL(customPhotos.get(id));
      customPhotos.delete(id);
    }
    await loadCustomPhotos();
    if (!active()) return;
  }
  if (touched(/^(?:settings(?:-local)?$|themes\/)/)) applyTheme();
  if (touched(/^apps\//)) {
    await reloadApps(undefined, active);
    if (!active()) return;
  } else if (view.name === "settings") renderSettings();
  if (view.name === "today") renderToday();
  else if (view.name === "triage" && !tri.busy && !tri.menu) renderTriage();
  else if (view.name === "apps") renderApps();
  renderNavbar(); renderRail(); renderSyncPills();
  if (touched(/^inbox\//)) {
    host.trashChanged();
    host.projectInboxChanged();
  }
  if (touched(/^(inbox|deliveries|inbox-metrics)\//)) host.flushAll();
}

/* ───────── запуск ───────── */
let platform = "pc", wired = false;
let checkingWidget = false, widgetsReady = false, captureDialog;
function showWidgetCapture() {
  if (!captureDialog) {
    captureDialog = $("#widget-capture-template").content.firstElementChild.cloneNode(true);
    document.body.append(captureDialog);
    const form = captureDialog.querySelector("form"), input = form.elements.text;
    const alert = form.querySelector("[role=alert]");
    const send = form.querySelector("[type=submit]");
    const cancel = form.querySelector("[data-widget-cancel]");
    cancel.onclick = () => captureDialog.close();
    captureDialog.oncancel = event => { if (send.disabled) event.preventDefault(); };
    captureDialog.onclose = () => { alert.hidden = true; };
    form.onsubmit = async event => {
      event.preventDefault();
      const text = input.value.trim();
      if (!text || send.disabled) return;
      input.readOnly = send.disabled = cancel.disabled = true;
      alert.hidden = true;
      try {
        const result = await core.quickCapture(text, []);
        input.value = "";
        captureDialog.close();
        toast(result?.status === "sealed" ? "Мысль сохранена и появится в Корзине после входа" : "Мысль в Корзине", { icon: "check" });
      } catch (error) {
        alert.textContent = error.message || String(error);
        alert.hidden = false;
        input.focus();
      } finally { input.readOnly = send.disabled = cancel.disabled = false; }
    };
  }
  if (!captureDialog.open) captureDialog.showModal();
  captureDialog.querySelector("input").focus();
}

async function openFromWidget() {
  if (!inTauri || platform !== "phone" || !widgetsReady || checkingWidget) return;
  if (hubReady) host.refreshPhoneChronos();
  checkingWidget = true;
  try {
    if (await core.inboxWidgetTakeOpen()) {
      showWidgetCapture();
      await core.inboxWidgetShowKeyboard();
    } else if (unlocked && host?.apps.has("chronos") && await core.chronosWidgetTakeOpen() && unlocked) {
      openApp("chronos", { open: "quick" }, "app.open");
    }
  } catch { /* виджет доступен в Android */ }
  finally { checkingWidget = false; }
}
window.addEventListener("focus", openFromWidget);
document.addEventListener("visibilitychange", () => { if (!document.hidden) void openFromWidget(); });
async function start() {
  watchSecrets();
  core.onHotkey(handleHotkey);
  core.onChronosActivity?.(touch);
  const [st] = await Promise.all([core.status(), loadThemes()]);
  measure("startup",0);
  applyTheme();
  platform = st.platform || "pc";
  html.dataset.platform = platform;
  phoneLifecycle({ready:()=>unlocked && hubReady,lock:lockNow,report:toast,show:item=>new Promise(resolve=>{
    const dlg=document.createElement("dialog");
    dlg.className="hub-dialog";
    dlg.innerHTML=`<h2 class="hub-dialog__title">Передать в Корзину Хаба?</h2><p></p><form method="dialog"><button class="hub-btn">Отмена</button><button class="hub-btn hub-btn--primary" value="yes">Открыть черновик</button></form>`;
    dlg.querySelector("p").textContent=[item.name,item.text?.slice(0,200)].filter(Boolean).join(" · ");
    dlg.onclose=()=>{
      dlg.remove();
      if (!unlocked || locking) return resolve(false);
      if (dlg.returnValue!=="yes") return resolve(true);
      go("today");
      const form=$("#capture-main"),input=form.querySelector(".hub-capture__input");
      try {
        if(typeof item.data==="string") attachCapture(form,[new File([Uint8Array.from(atob(item.data),c=>c.charCodeAt(0))],(item.name||"document").replace(/[\\/]/g,"_"),{type:item.mime})]);
        if(item.text) input.value=[input.value,item.text].filter(Boolean).join("\n");
        input.dispatchEvent(new Event("input"));input.focus();
        resolve(true);
      } catch(e) {toast(String(e));resolve(false);}
    };
    document.body.append(dlg);dlg.showModal();
  })});
  updatePhoneLayout();
  updateSystemBar();
  html.dataset.view = "none";
  if (core.nativeWindow) html.dataset.nativeWindow = "";
  H.icons($("#titlebar"));
  applyBrand();
  restoreLauncherBrand(platform);
  window.__hubShell = { state, core, go, openApp, lockNow, get host() { return host; }, get unlocked() { return unlocked; } };   // для тестов и отладки
  setPasswordOptional(st.passwordOptional);
  if (!st.setupDone) {
    const setup = await runSetup(st);
    setPasswordOptional(setup?.passwordOptional);
    if (setup?.customize) {
      await enterHub();
      openLayoutEditor();
      return;
    }
  } else if (!st.unlocked) {
    if (passwordOptional) await core.unlock(null);
    else {
      const unlock = runLock();
      widgetsReady = true;
      void openFromWidget();
      await unlock;
    }
  }
  await enterHub();
}

/* после пароля: данные, приложения, «Сегодня» */
let retryBackup;
function checkAutoBackup() {
  clearTimeout(retryBackup);
  if (inTauri && unlocked && Date.now() - lastActivity < 5000) { retryBackup = setTimeout(checkAutoBackup, 15000); return; }
  if (inTauri && unlocked) core.autoBackup("due").then(result=>{
    if (result==="deferred" && unlocked) retryBackup=setTimeout(checkAutoBackup,60000);
  }).catch(() => {
    if (unlocked) toast("Не удалось создать автокопию. Проверьте папку и место на диске");
  });
}
setInterval(checkAutoBackup, 3600000);
async function enterHub() {
  const started = performance.now();
  let apps;
  [, desktopKeys, apps] = await Promise.all([
    state.load(),
    inTauri && platform !== "phone" ? core.desktopPrefs().catch(() => undefined) : undefined,
    core.apps().catch(error => {
      console.error(error);
      toast(`Список приложений не прочитался: ${error.message || error}`, { tone: "danger", icon: "circle-alert" });
      return [];
    }),
  ]);
  if (typeof state.local.theme !== "string") {
    await state.setLocal("theme", canonicalThemeId(cached("hub:theme-manual") || state.settings.theme));
    if (state.settings.themeSchedules) await state.setLocal("themeSchedules", state.settings.themeSchedules);
  }
  refreshShortcuts();
  unlocked = true; lastActivity = Date.now();
  retryBackup = setTimeout(checkAutoBackup, 30000);
  // При подключении к существующему Хабу имя ещё едет с другого устройства.
  // Пустая строка из кэша не должна создавать встречную правку общих настроек.
  if (typeof state.settings.name !== "string") {
    const initialName = cached("hub:name");
    if (initialName?.trim()) await state.setSetting("name", initialName);
  }
  setDevice(syncStatus.device || (platform === "phone" ? "phone" : "pc"));
  applyTheme();
  if (!host) {
    host = new AppHost({
      state,
      container: $("#frames"),
      getTheme: themePayload,
      getShortcuts: () => ({ ...activeShellKeys, undo: getShortcut("undo") }),
      toast,
      onHotkey: handleHotkey,
      onOpenApp: openApp,
      onOpenMyDay: date => myDay.open("goals", date),
      onOpenInbox: () => go("triage"),
      onPlanChange: () => { if (unlocked) void refreshMyDay(); },
      onCelebrate: showAchievement,
      onCard: () => {},
      onActivity: touch,
    });
  }
  host.reset();
  invalidateHistory();
  host.apps.clear();
  host.setApps(availableApps(apps));
  hubReady = true;
  window.dispatchEvent(new Event("hub-ready"));
  if (!wired) {
    wired = true;
    setupCapture($("#capture-main"));
    setupCapture($("#capture-compact"));
    core.onLockRequest(() => lockNow());
    watchDrops(installCtx());
    history.replaceState({ v: "today", app: null }, "");
  }
  phoneCapture();
  document.querySelector(".hub-backdrop").setAttribute("data-scene", "open");
  go("today");
  measure("cachedCards",started);
  widgetsReady = true;
  void openFromWidget();
  const session = hubDataQueue;
  const active = () => unlocked && !locking && session === hubDataQueue;
  // Let Today paint before reading encrypted app data or initializing hidden frames.
  requestAnimationFrame(() => setTimeout(() => {
    if (!active()) return;
    measure("firstHome",started);
    rules.start();
    flushChanges();
    if (inTauri) void core.syncActivity(!document.hidden, true).catch(() => {});
    void core.syncStatus().then(status => {
      if (active()) applySyncStatus(status);
    }).catch(() => {});
    void loadCustomPhotos().then(() => { if (active() && selectedTheme().custom) applyTheme(); });
    host.flushAll();
    host.startBackgroundApps();
    // Give input and navigation a turn between independent reads. Keep
    // notifications and outstanding deliveries independent of this queue.
    const jobs = [
      () => { void host.refreshChronosCard(); void refreshMyDay(); },
      () => host.refreshKnowledgeCard(),
      () => host.migrateNotes(active),
    ];
    const deadline = performance.now() + 1800;
    function next() {
      if (!active()) return;
      if (performance.now() < deadline && document.querySelector(".hub-command[open]")) {
        setTimeout(next, 120);
        return;
      }
      jobs.shift()();
      if (jobs.length) setTimeout(next, 100);
    }
    setTimeout(next, 120);
  }, 0));
}
start().catch(e => {
  console.error(e);
  document.body.insertAdjacentHTML("beforeend", `<div class="hub-overlay"><div class="hub-dialog"><h2 class="hub-dialog__title">Хаб не запустился</h2><p class="hub-dialog__body">${esc(e.message || e)}</p></div></div>`);
});
