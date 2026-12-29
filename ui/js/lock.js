/* lock.js — первая настройка (пароль, ключ восстановления, Google Drive) и экран входа.
   До ввода пароля ядро не читает ни одного файла данных: всё, что здесь видно, — фото темы, часы и дата. */
import { core, inTauri } from "./core.js";
import { applyBrand } from "./branding.js";
import { greetingText } from "./themes.js";
import { driveGuide } from "./help.js";
import { bindScanner } from "./pairing.js";
import { watchBackup } from "./backup.js";

const H = window.HubUI;
const $ = s => document.querySelector(s);
const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtLong = new Intl.DateTimeFormat("ru-RU", { weekday: "long", day: "numeric", month: "long" });
const hm = d => `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;

function scene(name) { document.querySelector(".hub-backdrop").setAttribute("data-scene", name); }
function screen() {
  let el = $("#screen-lock");
  if (!el) { el = document.createElement("div"); el.id = "screen-lock"; el.className = "shell-lock"; document.body.appendChild(el); }
  el.hidden = false;
  for (const id of ["#screen-today", "#screen-triage", "#screen-shell", "#screen-apps"]) { const s = $(id); if (s) s.hidden = true; }
  return el;
}
function close() { const el = $("#screen-lock"); if (el) { el.hidden = true; el.innerHTML = ""; } }
const name = () => { try { return localStorage.getItem("hub:name") || ""; } catch { return ""; } };
const greet = () => { let g = ""; try { g = localStorage.getItem("hub:greeting") || ""; } catch { /* нет */ } return greetingText(g, name()); };

/* ───────── первая настройка ───────── */

const STEPS = ["Имя", "Пароль", "Ключ", "Google Drive"];
function stepper(cur) {
  return `<ol class="hub-stepper" aria-label="Шаги">${STEPS.map((s, i) =>
    `<li${i < cur ? ' class="is-done"' : ""}${i === cur ? ' aria-current="step"' : ""}>${s}</li>`).join("")}</ol>`;
}
function card(inner) {
  return `<div class="shell-center"><div class="hub-glass hub-glass--strong shell-setup">${inner}</div></div>`;
}
function bar(back, next, nextDisabled) {
  return `<div class="hub-btn-row shell-setup__bar">
    ${back ? `<button class="hub-btn hub-btn--quiet" type="button" data-step="back"><i data-icon="arrow-left"></i>Назад</button>` : "<span></span>"}
    ${next ? `<button class="hub-btn hub-btn--primary" type="submit"${nextDisabled ? " disabled" : ""}>${next} <kbd class="hub-kbd" aria-hidden="true">Enter</kbd></button>` : ""}
  </div>`;
}

/* Сам выбор «новый хаб / подключить к существующему» и шаги. Возвращает промис, который
   разрешается, когда хаб настроен и открыт. */
export function runSetup(status) {
  return new Promise(resolve => {
    const el = screen();
    scene("pass");
    if (status.profileError) {
      el.innerHTML = card(`<form><h1 class="t-display">Не удалось открыть Хаб</h1>
        <p>${esc(status.profileError)}</p><p>Данные не изменены. Для восстановления выберите последнюю исправную копию keys.json именно этого Хаба. Вход будет работать с паролем и ключом восстановления этой копии.</p>
        <label class="hub-field">Файл ключей<input type="file" required></label>
        <label class="hub-field">Пароль копии<input class="hub-input" type="password" required></label>
        <p role="alert"></p><div class="hub-btn-row"><button type="button" class="hub-btn">Повторить</button>
        <button class="hub-btn hub-btn--primary">Восстановить ключи</button></div></form>`);
      el.querySelector("button").onclick = () => location.reload();
      el.querySelector("form").onsubmit = async event => {
        event.preventDefault();
        const [file, password] = el.querySelectorAll("input");
        try {
          if (file.files[0].size > 4096) throw Error("Выберите файл ключей Хаба");
          await core.repairKeys(await file.files[0].text(), password.value);
          location.reload();
        } catch (e) { el.querySelector('[role="alert"]').textContent = String(e.message || e); }
        finally { password.value = ""; }
      };
      return;
    }
    const s = { step: -1, name: name(), password: "", recovery: "", mode: "new" };

    function draw() {
      if (s.step === -1) {
        el.innerHTML = card(`
          <h1 class="t-display" style="margin:0">Хаб на этом устройстве</h1>
          <p class="hub-muted" style="margin:var(--space-2) 0 var(--space-5)">${status.hasOldData
            ? "На этом устройстве уже есть данные Хаба. Выберите способ входа."
            : "Можно начать сразу. Пароль и синхронизацию можно включить позже в настройках."}</p>
          <div class="shell-choice">
            <button class="hub-target" type="button" data-choose="local"><i data-icon="house"></i><span class="hub-target__name">Начать без пароля</span><span class="hub-target__what">На этом устройстве</span></button>
            <button class="hub-target" type="button" data-choose="new"><i data-icon="key-round"></i><span class="hub-target__name">Новый хаб с паролем</span><span class="hub-target__what">Пароль и ключ восстановления</span></button>
            <button class="hub-target" type="button" data-choose="join"${status.hasOldData ? " disabled" : ""}><i data-icon="monitor-smartphone"></i><span class="hub-target__name">Подключить к существующему</span><span class="hub-target__what">${status.hasOldData ? "здесь уже есть данные" : "ключи придут с Google Drive"}</span></button>
            ${inTauri && !status.hasOldData ? '<button class="hub-target" type="button" data-choose="restore"><i data-icon="file-archive"></i><span class="hub-target__name">Восстановить из копии</span><span class="hub-target__what">Файл и пароль архива</span></button>' : ""}
          </div>`);
      } else if (s.mode === "join") drawJoin();
      else if (s.mode === "restore" && s.step === 0) {
        el.innerHTML = card(`<form><h1 class="t-display" style="margin:0">Восстановить из копии</h1>
          <p class="hub-muted" style="margin:var(--space-2) 0 var(--space-5)">Архив развернётся в этом профиле. Его пароль станет паролем Хаба. Для профиля будет создан новый ключ восстановления.</p>
          <label class="hub-field"><span class="hub-label">Пароль архива</span>
            <input class="hub-input hub-input--secret" type="password" id="su-archive-password" autocomplete="current-password" minlength="8" required></label>
          <p class="hub-hint" id="su-archive-status" role="status"></p>
          ${bar(true, "Выбрать файл и восстановить")}</form>`);
      }
      else if (s.step === 0) {
        el.innerHTML = card(`<form>${s.mode === "local" ? "" : stepper(0)}<div class="shell-setup__body">
          <h1 class="t-display" style="margin:0">Как к вам обращаться?</h1>
          <p class="hub-muted" style="margin:var(--space-2) 0 var(--space-5)">Так хаб будет здороваться на экране входа. Можно оставить пустым.</p>
          <input class="hub-input hub-input--lg" id="su-name" value="${esc(s.name)}" aria-label="Имя" maxlength="40" autocomplete="off">
          <p class="hub-hint">Запишите мысль на «Сегодня». В Корзине она ждёт разбора. Отправьте её в «9 списков», чтобы сделать задачей. Удалённое хранится в Мусоре. Копии доступны в Настройках → Данные.</p>
          <label class="hub-check"><input type="checkbox" id="su-layout"${s.customize?" checked":""}> Настроить расположение при первом входе</label>
          <p id="su-local-error" class="hub-hint hub-hint--error" role="status"></p>
          ${bar(true, s.mode === "local" ? "Открыть Хаб" : "Дальше")}</div></form>`);
      } else if (s.step === 1) {
        el.innerHTML = card(`<form>${stepper(1)}<div class="shell-setup__body">
          <h1 class="t-display" style="margin:0">Придумайте пароль</h1>
          <p class="hub-muted" style="margin:var(--space-2) 0 var(--space-5)">Лучше длинная фраза, чем «цифра и символ»: «лес на рассвете у реки». Сохраните ключ восстановления, который появится дальше. Если включить биометрию, Android сохранит защищённую копию пароля на устройстве.</p>
          <div style="display:grid;gap:var(--space-4)">
            <label class="hub-field"><span class="hub-label">Пароль</span><input class="hub-input hub-input--lg hub-input--secret" type="password" id="su-p1" autocomplete="new-password"></label>
            <label class="hub-field"><span class="hub-label">Ещё раз</span><input class="hub-input hub-input--lg hub-input--secret" type="password" id="su-p2" autocomplete="new-password"><span class="hub-hint" id="su-hint"></span></label>
          </div>
          ${bar(true, "Дальше", true)}</div></form>`);
      } else if (s.step === 2) {
        el.innerHTML = card(`<form>${stepper(2)}<div class="shell-setup__body">
          <h1 class="t-display" style="margin:0">Запишите ключ восстановления</h1>
          <p class="hub-muted" style="margin:var(--space-2) 0 var(--space-5)">Единственный способ вернуть данные, если забудете пароль. Храните на бумаге — не в телефоне и не в облаке. Без пароля и без этого ключа данные не вернуть никак.</p>
          <div class="hub-key" aria-label="Ключ восстановления">${s.recovery.split("-").map(g => `<span>${esc(g)}</span>`).join("")}</div>
          <div class="hub-btn-row" style="margin-top:var(--space-4)"><button class="hub-btn" type="button" data-step="print"><i data-icon="printer"></i>Распечатать</button></div>
          <label class="hub-check" style="margin-top:var(--space-5)"><input type="checkbox" id="su-saved"><span>Я записал ключ и убрал бумагу</span></label>
          ${bar(false, "Дальше", true)}</div></form>`);
      } else if (s.step === 3) {
        el.innerHTML = card(`<form>${stepper(3)}<div class="shell-setup__body">
          <h1 class="t-display" style="margin:0">Google Drive</h1>
          <p class="hub-muted" style="margin:var(--space-2) 0 var(--space-5)">Чтобы данные были одинаковыми на ПК и телефоне.</p>
          <ul class="hub-list hub-list--divided">
            <li><div class="hub-row"><span class="hub-row__lead"><i data-icon="shield-check"></i></span><span class="hub-row__body"><span class="hub-row__title">Хаб видит только свою папку «Hub»</span><span class="hub-row__meta">остальной Drive ему недоступен</span></span></div></li>
            <li><div class="hub-row"><span class="hub-row__lead"><i data-icon="lock"></i></span><span class="hub-row__body"><span class="hub-row__title">Всё уходит зашифрованным</span><span class="hub-row__meta">Google видит число файлов и их размер, но не имена и не содержимое</span></span></div></li>
            <li><div class="hub-row"><span class="hub-row__lead"><i data-icon="cloud-off"></i></span><span class="hub-row__body"><span class="hub-row__title">Без интернета всё работает</span><span class="hub-row__meta">Drive догонит, когда появится связь</span></span></div></li>
          </ul>
          ${driveClientFields(s)}
          <p class="hub-hint" id="su-drive-msg" style="margin-top:var(--space-4)" role="status"></p>
          <div class="hub-btn-row shell-setup__bar">
            <button class="hub-btn hub-btn--quiet" type="button" data-step="skip">Позже — только на этом устройстве</button>
            <button class="hub-btn hub-btn--primary" type="button" data-step="drive" disabled><i data-icon="external-link"></i>Подключить Google Drive</button>
          </div></div></form>`);
      }
      H.icons(el);
      const first = el.querySelector("input:not([type=checkbox])");
      if (first) first.focus();
      wire();
    }

    function drawJoin(msg) {
      el.innerHTML = card(`<form>
        <h1 class="t-display" style="margin:0">Подключить к существующему хабу</h1>
        <p class="hub-muted" style="margin:var(--space-2) 0 var(--space-5)">Используйте тот же Google-аккаунт и OAuth-клиент, что на первом устройстве, затем введите пароль хаба.</p>
        ${driveClientFields(s)}
        ${!s.token ? '<button data-scan class="hub-btn" type="button">Сканировать QR с ПК</button><div role="status"></div>' : ''}
        <div class="hub-btn-row" style="margin-top:var(--space-4)"><button class="hub-btn" type="button" data-step="google" disabled><i data-icon="external-link"></i>${s.token ? "Google подключён" : "Войти в Google"}</button></div>
        <label class="hub-field" style="margin-top:var(--space-5)"><span class="hub-label">Пароль хаба</span><input class="hub-input hub-input--lg hub-input--secret" type="password" id="su-jp" autocomplete="current-password"></label>
        <p class="hub-hint${msg ? " hub-hint--error" : ""}" id="su-jmsg">${msg ? `${H.icon("circle-alert")}${esc(msg)}` : ""}</p>
        ${bar(true, "Подключить", !s.token)}</form>`);
      H.icons(el);
      wire();
    }

    function wire() {
      bindScanner(el);
      const form = el.querySelector("form");
      const layoutChoice=el.querySelector("#su-layout");
      if (layoutChoice) layoutChoice.onchange=()=>{s.customize=layoutChoice.checked;};
      el.querySelectorAll("[data-choose]").forEach(b => b.addEventListener("click", () => { s.mode = b.dataset.choose; s.step = 0; draw(); }));
      el.querySelectorAll("[data-step]").forEach(b => b.addEventListener("click", () => act(b.dataset.step, b)));
      if (s.step === 1 && s.mode === "new") {
        const p1 = $("#su-p1"), p2 = $("#su-p2"), hint = $("#su-hint"), next = form.querySelector("[type=submit]");
        const check = () => {
          const short = p1.value.length > 0 && [...p1.value].length < 8;
          const differ = p2.value && p1.value !== p2.value;
          p2.setAttribute("aria-invalid", differ ? "true" : "false");
          hint.className = "hub-hint" + (differ || short ? " hub-hint--error" : "");
          hint.innerHTML = differ ? `${H.icon("circle-alert")}Пароли не совпадают` : short ? `${H.icon("circle-alert")}Не короче 8 знаков` : "";
          next.disabled = !p1.value || p1.value !== p2.value || [...p1.value].length < 8;
        };
        p1.addEventListener("input", check); p2.addEventListener("input", check);
      }
      if (s.step === 2) {
        const cb = $("#su-saved"), next = form.querySelector("[type=submit]");
        cb.addEventListener("change", () => { next.disabled = !cb.checked; });
      }
      const driveButton = el.querySelector('[data-step="drive"], [data-step="google"]');
      if (driveButton && !s.token) bindDriveClient(el, driveButton);
      if (form) form.addEventListener("submit", e => { e.preventDefault(); act("next"); });
    }

    async function act(what, btn) {
      if (what === "back") {
        if (s.mode === "join" || s.step === 0) { s.step = -1; s.mode = "new"; s.token = ""; }
        else s.step--;
        return draw();
      }
      if (what === "print") return printKey(s.recovery);
      if (s.mode === "join") {
        if (what === "google") {
          const msg = $("#su-jmsg");
          const back = el.querySelector('[data-step="back"]');
          back.disabled = true;
          try {
            await withDriveClient(el, btn, msg, (client, token) => {
              Object.assign(s, client, { token });
              drawJoin();
            });
          } finally { back.disabled = false; }
          return;
        }
        if (what === "next") {
          const pw = $("#su-jp").value;
          const next = el.querySelector("[type=submit]");
          if (!s.token || !pw || next.disabled) return;
          const back = el.querySelector('[data-step="back"]');
          back.disabled = true;
          next.setAttribute("aria-busy", "true"); next.disabled = true;
          try {
            await core.setupJoin(targetOf(s), pw);
            try { localStorage.setItem("hub:name", ""); } catch { /* ничего */ }
            close(); resolve({ joined: true });
          } catch (e) { drawJoin(String(e.message || e)); }
          finally { next.removeAttribute("aria-busy"); next.disabled = false; back.disabled = false; }
        }
        return;
      }
      if (s.mode === "restore" && s.step === 0 && what === "next") {
        const form = el.querySelector("form");
        const status = $("#su-archive-status");
        const controls = [...form.elements];
        const password = $("#su-archive-password").value;
        if (form.getAttribute("aria-busy") === "true") return;
        form.setAttribute("aria-busy", "true");
        for (const control of controls) control.disabled = true;
        status.textContent = "Выберите архив Хаба";
        let unlisten;
        try {
          unlisten = await watchBackup(status);
          const recovery = await core.backupRestore(password);
          if (recovery) { s.recovery = recovery; s.step = 2; draw(); }
          else status.textContent = "Выбор файла отменён";
        } catch (error) {
          status.textContent = String(error.message || error);
        } finally {
          unlisten?.();
          form.reset();
          form.removeAttribute("aria-busy");
          for (const control of controls) control.disabled = false;
        }
        return;
      }
      if (s.step === 0 && what === "next") {
        s.name = $("#su-name").value.trim();
        try { localStorage.setItem("hub:name", s.name); } catch { /* ничего */ }
        if (s.mode === "local") {
          const next = el.querySelector("[type=submit]");
          if (next.disabled) return;
          const back = el.querySelector('[data-step="back"]');
          next.disabled = back.disabled = true;
          try {
            await core.setupCreate(null);
            close(); resolve({ customize:s.customize, name: s.name, passwordOptional: true });
          } catch (error) {
            $("#su-local-error").textContent = String(error.message || error);
            next.disabled = back.disabled = false;
          }
          return;
        }
        s.step = 1; return draw();
      }
      if (s.step === 1 && what === "next") {
        const p1 = $("#su-p1").value;
        if (p1 !== $("#su-p2").value || [...p1].length < 8) return;
        const next = el.querySelector("[type=submit]");
        next.setAttribute("aria-busy", "true"); next.disabled = true;
        try { s.recovery = await core.setupCreate(p1); s.step = 2; draw(); }
        catch (e) { next.removeAttribute("aria-busy"); $("#su-hint").className = "hub-hint hub-hint--error"; $("#su-hint").innerHTML = `${H.icon("circle-alert")}${esc(e.message || e)}`; }
        return;
      }
      if (s.step === 2 && what === "next") {
        if (!$("#su-saved").checked) return;
        s.recovery = "";
        if (s.mode === "restore") { close(); return resolve({ restored: true }); }
        s.step = 3;
        return draw();
      }
      if (s.step === 3) {
        if (what === "skip") { close(); return resolve({ customize:s.customize, name: s.name }); }
        if (what === "drive") {
          const skip = el.querySelector('[data-step="skip"]');
          skip.disabled = true;
          try {
            await withDriveClient(el, btn, $("#su-drive-msg"), async (client, token) => {
              Object.assign(s, client);
              $("#su-drive-msg").textContent = "Проверяем доступ к папке «Hub»…";
              await core.syncConnect({ kind: "drive", token, ...client });
              close(); resolve({ customize:s.customize, name: s.name, drive: true });
            });
          } finally { skip.disabled = false; }
        }
      }
    }
    draw();
  });
}

export function driveClientFields({ clientId = "", clientSecret = "", token } = {}) {
  return `<div class="shell-drive-fields">
    <p class="hub-hint">Вставьте данные своего OAuth-клиента из Google Cloud.</p>
    ${driveGuide()}
    <label class="hub-field"><span class="hub-label">Client ID</span>
      <input class="hub-input" id="gc-id" value="${esc(clientId)}" autocomplete="off" spellcheck="false" required${token ? " readonly" : ""}></label>
    <label class="hub-field"><span class="hub-label">Client Secret</span>
      <input class="hub-input hub-input--secret" type="password" id="gc-secret" value="${esc(clientSecret)}" autocomplete="off" required${token ? " readonly" : ""}></label>
    </div>`;
}
function readDriveClient(el) {
  return { clientId: el.querySelector("#gc-id").value.trim(), clientSecret: el.querySelector("#gc-secret").value.trim() };
}
const hasDriveClient = ({ clientId, clientSecret }) => !!clientId && !!clientSecret;
export function bindDriveClient(el, button) {
  const update = () => { button.disabled = button.hasAttribute("aria-busy") || !hasDriveClient(readDriveClient(el)); };
  el.querySelector(".shell-drive-fields").addEventListener("input", update);
  update();
}
export async function withDriveClient(el, button, msg, connect) {
  const client = readDriveClient(el);
  if (button.disabled || !hasDriveClient(client)) return;
  const inputs = [...el.querySelectorAll(".shell-drive-fields input")];
  inputs.forEach(input => { input.readOnly = true; });
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  msg.className = "hub-hint";
  msg.textContent = "Завершите вход в Google в браузере…";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "hub-btn hub-btn--sm hub-btn--quiet";
  cancel.textContent = "Отменить вход";
  cancel.addEventListener("click", () => {
    cancel.disabled = true;
    core.driveCancel().catch(() => { cancel.disabled = false; });
  });
  msg.after(cancel);
  try {
    const token = await core.driveAuthorize(client);
    cancel.remove();
    if (msg.isConnected) await connect(client, token);
  } catch (err) {
    msg.className = "hub-hint hub-hint--error";
    msg.innerHTML = `${H.icon("circle-alert")}${esc(err.message || err)}`;
  } finally {
    cancel.remove();
    inputs.forEach(input => { input.readOnly = false; });
    button.removeAttribute("aria-busy");
    button.disabled = false;
  }
}
function targetOf({ token, clientId, clientSecret }) { return { kind: "drive", token, clientId, clientSecret }; }

function printKey(code) {
  const w = window.open("", "_blank", "width=600,height=400");
  if (!w) { H.toast("Печать недоступна — перепишите ключ вручную", { icon: "info" }); return; }
  w.document.write(`<!doctype html><meta charset="utf-8"><title>Ключ восстановления хаба</title>
    <body style="font:16px system-ui;padding:40px"><h1 style="font-weight:400">Ключ восстановления хаба</h1>
    <p style="font:28px monospace;letter-spacing:.12em">${esc(code)}</p>
    <p>Создан ${esc(fmtLong.format(new Date()))}. Нужен, если забыт пароль. Храните на бумаге.</p></body>`);
  w.document.close(); w.focus(); w.print();
}

/* ───────── экран входа ───────── */

export function runLock() {
  return new Promise(resolve => {
    const el = screen();
    scene("lock");
    let mode = "lock", idleTimer = null, clockTimer = null, autoTimer = null;
    let checking = false, committing = false, finished = false;
    let scheduleCurrent = () => {};

    function draw(msg) {
      clearTimeout(autoTimer);
      scheduleCurrent = () => {};

      const now = new Date();
      if (mode === "recover") {
        scene("pass");
        el.innerHTML = card(`<form>
          <h1 class="t-display" style="margin:0">Вход ключом восстановления</h1>
          <p class="hub-muted" style="margin:var(--space-2) 0 var(--space-5)">32 знака с бумаги, которую вы записали при настройке. Потом придумайте новый пароль.</p>
          <div style="display:grid;gap:var(--space-4)">
            <label class="hub-field"><span class="hub-label">Ключ восстановления</span><input class="hub-input hub-input--lg" id="rc-code" autocomplete="off" spellcheck="false" placeholder="XXXX-XXXX-…"></label>
            <label class="hub-field"><span class="hub-label">Новый пароль</span><input class="hub-input hub-input--lg hub-input--secret" type="password" id="rc-p1" autocomplete="new-password"></label>
            <label class="hub-field"><span class="hub-label">Ещё раз</span><input class="hub-input hub-input--lg hub-input--secret" type="password" id="rc-p2" autocomplete="new-password"></label>
          </div>
          <p class="hub-hint${msg ? " hub-hint--error" : ""}" style="margin-top:var(--space-3)">${msg ? H.icon("circle-alert") + esc(msg) : ""}</p>
          <div class="hub-btn-row shell-setup__bar"><button class="hub-btn hub-btn--quiet" type="button" data-act="back"><i data-icon="arrow-left"></i>Назад</button>
            <button class="hub-btn hub-btn--primary" type="submit">Войти <kbd class="hub-kbd">Enter</kbd></button></div></form>`);
        H.icons(el);
        el.querySelector("[data-act=back]").addEventListener("click", () => { mode = "pass"; draw(); });
        el.querySelector("form").addEventListener("submit", async e => {
          e.preventDefault();
          const code = $("#rc-code").value, p1 = $("#rc-p1").value, p2 = $("#rc-p2").value;
          if (p1 !== p2) return draw("Новые пароли не совпадают");
          try { await core.unlockWithRecovery(code, p1); finish(); }
          catch (err) { draw(String(err.message || err)); }
        });
        $("#rc-code").focus();
        return;
      }
      const phone = document.documentElement.dataset.platform === "phone" || (!inTauri && window.matchMedia("(max-width: 600px) and (pointer: coarse)").matches);
      el.innerHTML = `<main class="hub-lock${phone ? " hub-lock--phone" : ""}" aria-label="Вход в хаб">
          <div class="lock-face"><img class="shell-brand" src="brand/orbit.svg" alt="" width="42" height="42">
          <div class="hub-lock__clock">${hm(now)}</div>
          <div class="hub-lock__date">${esc(fmtLong.format(now))}</div></div>
          <h1 class="hub-lock__greet"><span>${esc(greet())}</span></h1>
          ${mode==="lock" && phone?`<button type="button" class="hub-btn hub-btn--primary lock-start"><i data-icon="lock-open"></i>Войти</button>`:""}
          <form class="hub-lock__form"${mode === "lock" ? " hidden" : ""}>
            <div class="hub-lock__row">
              <input class="hub-input hub-input--line hub-input--secret" type="password" placeholder="Пароль" aria-label="Пароль" autocomplete="current-password">
              <button class="hub-btn hub-btn--quiet hub-btn--icon hub-lock__go" type="submit" aria-label="Войти"><i data-icon="arrow-right"></i></button>
            </div>
            <p class="hub-lock__caps hub-hint hub-hint--warning" id="lock-caps" aria-live="polite" hidden></p>
            <p class="hub-lock__msg" data-tone="" aria-live="polite"></p>
            <button class="hub-btn hub-btn--quiet hub-btn--sm" type="button" data-act="recover" hidden>Войти ключом восстановления</button>
            <button class="hub-btn hub-btn--quiet" type="button" data-safe>${localStorage.getItem("hub:safe-boot")==="1"?"Вернуть обычный запуск":"Войти без сторонних приложений"}</button>
          </form>
        </main>
        <p class="hub-lock__hint">${mode === "lock" ? (phone?"":"Нажмите любую клавишу") : "Хаб откроется после ввода пароля · Esc — назад"}</p>`;
      applyBrand();
      H.icons(el);
      el.querySelector("[data-safe]").onclick=()=>{if(localStorage.getItem("hub:safe-boot")==="1") localStorage.removeItem("hub:safe-boot"); else localStorage.setItem("hub:safe-boot","1");location.reload();};
      const form = el.querySelector("form"), input = form.querySelector("input");
      const button = form.querySelector(".hub-lock__go");
      const message = form.querySelector(".hub-lock__msg");
      let revision = 0, lastChecked = "", preserveSelection = false, composing = false, manualRequested = false;
      if (mode==="pass" && inTauri && document.documentElement.dataset.platform==="phone") {
        core.phone("available").then(ok=>{
          if (!ok || !current()) return;
          const bio=document.createElement("button");
          bio.type="button";bio.className="hub-btn";bio.textContent="Войти по биометрии";
          form.append(bio);
          bio.onclick=async()=>{
            if (checking || committing) return;
            committing=true;bio.disabled=true;input.readOnly=true;
            try {await core.phone("login");finish();}
            catch (err) {message.textContent=String(err);}
            finally {committing=false;bio.disabled=false;input.readOnly=false;}
          };
        }).catch(()=>{});
      }
      const current = () => !finished && mode === "pass" && input.isConnected;
      function schedule(delay = 600) {
        clearTimeout(autoTimer);
        if (current() && (manualRequested || (input.value && !composing && input.value !== lastChecked))) {
          autoTimer = setTimeout(() => attempt(manualRequested), manualRequested ? 0 : delay);
        }
      }
      scheduleCurrent = schedule;
      function error(text, shake, latin) {
        input.setAttribute("aria-invalid", "true");
        message.dataset.tone = "danger";
        message.innerHTML = H.icon("circle-alert") + esc(text + (latin ? ". Возможно, включена английская раскладка" : ""));
        form.querySelector("[data-act=recover]").hidden = false;
        if (shake) {
          preserveSelection = true;
          const row = form.querySelector(".hub-lock__row");
          row.classList.add("hub-shake");
          setTimeout(() => row.classList.remove("hub-shake"), 450);
        }
      }
      async function attempt(manual) {
        clearTimeout(autoTimer);
        if (!current() || !input.value || composing) return;
        if (checking || committing) { if (manual) manualRequested = true; return; }
        manualRequested = false;
        const pw = input.value, checkedRevision = revision;
        if (!manual && pw === lastChecked) return;
        lastChecked = pw;
        checking = true;
        button.setAttribute("aria-busy", "true");
        try {
          const unchanged = () => current() && !composing && input.value === pw && revision === checkedRevision;
          if (!manual && core.autoUnlock) {
            let live = true;
            let opened;
            try {
              opened = await core.autoUnlock(pw, () => {
                if (!live || !unchanged()) return false;
                committing = true;
                input.readOnly = true;
                return true;
              });
            } finally { live = false; }
            if (opened) { finish(); return; }
            if (!unchanged()) return;
            if (manualRequested) error("Неверный пароль", true, /[a-z]/i.test(pw) && !/[а-яё]/i.test(pw));
            manualRequested = false;
            return;
          }
          if (!manual) {
            const valid = await core.passwordMatches(pw);
            if (!unchanged()) return;
            manual = manualRequested;
            manualRequested = false;
            if (!valid) {
              if (manual) error("Неверный пароль", true, /[a-z]/i.test(pw) && !/[а-яё]/i.test(pw));
              return;
            }
          }
          // Фиксируем пароль только после успешной проверки текущего ввода.
          committing = true;
          input.readOnly = true;
          await core.unlock(pw);
          finish();
        } catch (err) {
          if (current() && input.value === pw) error(String(err.message || err), manual,
            manual && /[a-z]/i.test(pw) && !/[а-яё]/i.test(pw));
        } finally {
          checking = false;
          committing = false;
          input.readOnly = false;
          button.removeAttribute("aria-busy");
          if (preserveSelection && current()) { preserveSelection = false; input.select(); }
          scheduleCurrent();
        }
      }
      form.addEventListener("submit", e => { e.preventDefault(); attempt(true); });
      function onInput(event) {
        revision++;
        armIdle();
        if (input.value !== lastChecked || checking) {
          lastChecked = "";
          input.removeAttribute("aria-invalid");
          message.dataset.tone = "";
          message.textContent = "";
        }
        // Whole-password paste or autofill needs no typing pause.
        const filled = input.value.length >= 8 && event?.data === input.value;
        schedule(filled ? 100 : 600);
      }
      input.addEventListener("input", onInput);
      input.addEventListener("change", () => schedule());
      input.addEventListener("compositionstart", () => { composing = true; clearTimeout(autoTimer); });
      input.addEventListener("compositionend", () => { composing = false; onInput(); });
      const caps = form.querySelector("#lock-caps");
      caps.innerHTML = H.icon("triangle-alert") + "Включён Caps Lock";
      const updateCaps = e => { caps.hidden = !e.getModifierState("CapsLock"); };
      input.addEventListener("keydown", updateCaps);
      input.addEventListener("keyup", updateCaps);
      const rec = el.querySelector("[data-act=recover]");
      rec.addEventListener("click", () => { if (!committing) { mode = "recover"; draw(); } });
      if (mode === "pass") { input.focus(); armIdle(); }
    }

    function toPass(firstChar) {
      if (mode !== "lock") return;
      mode = "pass"; scene("pass"); draw();
      const input = el.querySelector(".hub-lock__form input");
      if (firstChar) { input.value = firstChar; scheduleCurrent(); }
    }
    function armIdle() {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (committing) armIdle();
        else if (mode === "pass") { mode = "lock"; scene("lock"); draw(); }
      }, 30e3);
    }
    function onKey(e) {
      if (e.target.closest?.("#widget-capture")) return;
      if (mode === "lock") {
        if (e.ctrlKey || e.altKey || e.metaKey) return;
        e.preventDefault();
        toPass(e.key.length === 1 ? e.key : "");
      } else if (mode === "pass") {
        armIdle();
        if (e.key === "Escape" && !committing) { mode = "lock"; scene("lock"); draw(); }
      }
    }
    function onClick() { if (mode === "lock") toPass(""); }
    function finish() {
      finished = true;
      clearTimeout(autoTimer);
      clearTimeout(idleTimer); clearInterval(clockTimer);
      document.removeEventListener("keydown", onKey, true);
      el.removeEventListener("click", onClick);
      scene("open");
      close();
      resolve();
    }
    document.addEventListener("keydown", onKey, true);
    el.addEventListener("click", onClick);
    clockTimer = setInterval(() => { const c = el.querySelector(".hub-lock__clock"); if (c) c.textContent = hm(new Date()); }, 15e3);
    draw();
    if (!inTauri && new URLSearchParams(location.search).has("pass")) toPass("");
  });
}
