/* syncui.js — статус синхронизации в шапке и разделы настроек: синхронизация, папки, конфликты, безопасность. */
import { phoneOptions } from "./phone.js";
import { diagnostics, recordFailure } from "./diagnostics.js";
import { showPair } from "./pairing.js";
import { core, inTauri } from "./core.js";
import { bindDriveClient, driveClientFields, withDriveClient } from "./lock.js";
import { copyField } from "./help.js";
import { handleConflict, renderConflicts } from "./conflicts.js";
import { getShortcut, shortcutKbd } from "./shortcuts.js";

const H = window.HubUI;
const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const hm = d => `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
const hms = new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const fmtDay = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long" });
function when(ms, seconds = false) {
  if (!ms) return "";
  const d = new Date(ms), now = new Date();
  if (!Number.isFinite(d.getTime())) return "";
  const time = seconds ? hms.format(d) : hm(d);
  return d.toDateString() === now.toDateString() ? time : `${fmtDay.format(d)}, ${time}`;
}

export let syncStatus = { configured: false, state: "off", folders: [] };
export function setSyncStatus(s) { if (s) { syncStatus = s; recordFailure(s); } }
export function setSyncProgress(s) { syncStatus = { ...syncStatus, ...s }; }

const phases = {
  prepare: "Подготовка подключения",
  check: "Ищем новые пакеты в облаке",
  receive: "Получаем изменения",
  send: "Отправка местных изменений",
  rebuild: "Скачиваем базу для восстановления",
  keys: "Отправка ключей Хаба",
  folders: "Синхронизация папки",
  snapshot: "Резервное копирование",
  save: "Запись состояния на устройство",
};
function phaseText(st) {
  const label = phases[st.phase] || "Синхронизация";
  return st.detail ? `${label} · ${st.detail}` : label;
}
const problemText = st => st.problem?.message || st.message || "";
const pendingText = count => H.plural(count, ["изменение", "изменения", "изменений"]);
function transferText(transfer) {
  return transfer ? `${when(transfer.at, true)} · ${pendingText(transfer.count)}` : "—";
}

function drawTransfer(el, st) {
  const transfer = st.transfer || {};
  const total = transfer.journalsFound;
  const progress = el.querySelector("progress");
  const reading = st.state === "running" && ["check", "receive", "rebuild"].includes(st.phase);
  progress.hidden = !reading || total === 0;
  progress.max = total || 1;
  if (total == null) progress.removeAttribute("value");
  else progress.value = transfer.journalsApplied || 0;
  const summary = el.querySelector("[data-transfer-summary]");
  const counts = el.querySelector(".shell-sync-counts");
  counts.hidden = !total;
  summary.textContent = total == null ? (reading ? "Запрашиваем список пакетов с Drive…" : "Ждём проверки облака")
    : total === 0 ? "Новых пакетов в облаке нет" : "Пакеты из облака";
  for (const cell of counts.querySelectorAll("dd")) cell.textContent = transfer[cell.dataset.count] || 0;
  const records = el.querySelector("[data-transfer-records]");
  records.hidden = !total && !transfer.recordsSent && !transfer.recordsDownloaded && !transfer.recordsApplied;
  records.textContent = [
    `Записи · получено ${(transfer.recordsDownloaded || 0) - (transfer.filesReceived || 0)} · отправлено ${(transfer.recordsSent || 0) - (transfer.filesSent || 0)}`,
    `Вложения · ссылок получено ${transfer.filesReceived || 0} · отправлено ${transfer.filesSent || 0}`,
    `Всего применено ${transfer.recordsApplied || 0}`,
  ].join("\n");
  const attachment = el.querySelector("[data-transfer-attachment]");
  attachment.hidden = !transfer.attachment || st.state !== "running";
  const [namespace, key] = (transfer.attachment || "").split(" / ");
  const names = { books: "Книги", knowledge: "База знаний", "nine-lists": "9 списков", chronos: "Хронос", hub: "Хаб" };
  attachment.textContent = namespace ? `${st.phase === "send" ? "Отправляем" : "Скачиваем"} ${key?.startsWith("covers/") ? "обложку" : "вложение"} · ${names[namespace] || namespace}` : "";
  attachment.title = transfer.attachment || "";
}

const transferMarkup = `<progress class="hub-progress" aria-label="Применённые пакеты"></progress>
  <p data-transfer-summary></p>
  <dl class="shell-sync-counts" hidden>
    <div><dt>Найдено</dt><dd data-count="journalsFound"></dd></div>
    <div><dt>Скачано</dt><dd data-count="journalsDownloaded"></dd></div>
    <div><dt>Применено</dt><dd data-count="journalsApplied"></dd></div>
  </dl>
  <p class="hub-muted" data-transfer-records></p><p class="hub-hint" data-transfer-attachment></p>`;

let rebuildProgress = null;
function rebuildDialog(st, point = null) {
  let token = null;
  const dlg = dialog(`<h2 class="hub-dialog__title" id="rebuild-title">${point ? "Вернуться к состоянию от " + esc(when(point,true)) : "Сравнить с Drive"}</h2>
    <p>Перед заменой Хаб сохранит прежнюю базу и очередь на 7 дней. Изменения, которых нет в выбранной базе, останутся только в точке возврата.
    ${point ? "Обмен остановится до ручного возобновления." : "При подтверждении Хаб заново проверит облачную базу."}</p>
    <div data-diff></div>
    <div class="shell-sync-transfer" data-rebuild-progress hidden>${transferMarkup}</div>
    <p class="hub-hint hub-hint--error" role="alert"></p>
    <form method="dialog" class="hub-dialog__actions"><button class="hub-btn hub-btn--quiet">Отмена</button>
      <button class="hub-btn" type="button" data-rebuild-start>Сравнить</button></form>`);
  dlg.setAttribute("aria-labelledby","rebuild-title");
  const start = dlg.querySelector("[data-rebuild-start]");
  dlg.addEventListener("cancel", event => { if (rebuildProgress) event.preventDefault(); });
  start.onclick = async () => {
    const buttons = [...dlg.querySelectorAll("button")];
    buttons.forEach(button => { button.disabled = true; });
    rebuildProgress = dlg.querySelector("[data-rebuild-progress]");
    rebuildProgress.hidden = !!point;
    dlg.querySelector('[role="alert"]').textContent = "";
    drawTransfer(rebuildProgress, { state: "running", phase: "rebuild" });
    try {
      const result=await core.syncRebuild(token,point);
      if (result.installed) {location.reload();return;}
      token=result.token;
      dlg.querySelector("[data-diff]").textContent=`Только здесь — ${result.localOnly}. Только в выбранной базе — ${result.cloudOnly}. Различаются — ${result.changed}. Не отправлено — ${result.pending}. Конфликты на устройстве — ${result.conflicts}.`;
      start.textContent="Сохранить копию и заменить";
      start.classList.add("hub-btn--danger");
    } catch (error) {
      token=null;
      start.textContent="Сравнить снова";
      dlg.querySelector("[data-diff]").textContent="";
      dlg.querySelector('[role="alert"]').textContent = String(error.message || error);
    } finally {
      buttons.forEach(button => {button.disabled=false;});
      rebuildProgress.hidden=true;
      rebuildProgress = null;
    }
  };
}

export function folderConflicts(st = syncStatus) { return (st.folders || []).reduce((n, f) => n + (f.conflicts || []).length, 0); }
export function folderProblems(st = syncStatus) { return (st.folders || []).filter(f => !f.path || !f.started || f.problem).length; }

const recovery = {
  network: "Проверьте подключение к интернету. Когда сеть появится, повторите обмен.",
  timeout: "Проверьте соединение и повторите обмен через минуту.",
  space: "Проверьте свободное место на устройстве и в Google Drive. Освободите место и повторите обмен.",
  quota: "Google Drive ограничил число запросов. Подождите и повторите обмен позже.",
  authorization: "Проверьте доступ Хаба к вашему аккаунту Google и действительность разрешения.",
  access: "Проверьте права на папку Hub и доступ к Google Drive API.",
  "local-access": "Проверьте права Хаба на чтение и запись в выбранной папке.",
  rclone: "Проверьте установку Хаба и доступность rclone на устройстве.",
  journal: "Повторите обмен. Если журнал снова не читается, сохраните диагностику перед восстановлением базы.",
};
function recoveryText(st) {
  if (st.paused) return "Проверьте восстановленные данные. Чтобы продолжить, откройте «Управление синхронизацией» и выберите «Возобновить обмен».";
  if (st.state === "offline") return recovery.network;
  if (st.state === "error") return recovery[st.problem?.code] ||
    "Повторите обмен. Если ошибка повторится, сохраните диагностику в разделе «Управление синхронизацией».";
  if (st.state === "idle" && unapplied(st)) return "Повторите обмен, чтобы применить оставшиеся пакеты.";
  return "";
}

const unapplied = st => Math.max(0, (st.transfer?.journalsFound || 0) - (st.transfer?.journalsApplied || 0));

// Шапка и настройки используют один приоритет состояний, включая неполное применение.
function syncDisplay(st, dataConflicts) {
  const attention = folderProblems(st), conflicts = folderConflicts(st);
  const warning = (text, short, target = "sync") => ({state:"conflict", icon:"triangle-alert", text, short, target});
  const waiting = (text, short) => ({state:"pending", icon:"clock", text, short, target:"sync"});
  if (st.paused) return waiting("Обмен приостановлен после возврата базы", "Пауза");
  if (st.state === "running") return {state:"busy", icon:"refresh-cw", text:phaseText(st)+"…", short:"Обмен…", target:"sync"};
  if (st.state === "offline") return {state:"offline", icon:"cloud-off", text:"Нет связи с хранилищем", short:"Нет сети", target:"sync"};
  if (st.state === "error") return warning("Синхронизация не прошла", "Ошибка обмена");
  if (unapplied(st)) return waiting("Часть пакетов ждёт применения", "Не применено");
  if (st.pending) return waiting(pendingText(st.pending)+" в очереди отправки", "Ждёт отправки");
  if (st.maintenanceProblem) return warning("Снимок не создан", "Ошибка снимка");
  if (dataConflicts) return warning(H.plural(dataConflicts, ["конфликт данных", "конфликта данных", "конфликтов данных"]), "Конфликты", "sync-conflicts");
  if (conflicts) return warning(H.plural(conflicts, ["конфликт в папках", "конфликта в папках", "конфликтов в папках"]), "Конфликты", "folders");
  if (attention) return warning(H.plural(attention, ["папка ждёт решения", "папки ждут решения", "папок ждут решения"]), "Папки", "folders");
  if (!st.lastSync) return waiting("Ожидает первой синхронизации", "Ожидание");
  return {state:"ok", icon:"cloud-check", text:"Обмен завершён", target:"sync"};
}

export function syncPillTarget(dataConflicts) {
  return syncDisplay(syncStatus, dataConflicts).target;
}

export function syncPill(dataConflicts, style) {
  const st = syncStatus;
  if (!st.configured) return "";
  const display = syncDisplay(st, dataConflicts);
  const {state, icon, short} = display;
  const text = state === "ok" ? display.text + " · " + when(st.lastSync) : display.text;
  const visible = style === "phone" && short;
  const cls = style === "full" ? "" : visible ? " shell-sync-label" : " hub-sync--icon";
  const error = problemText(st);
  const description = ["offline","error"].includes(st.state) && error ? `${text} · ${error}` : text;
  const reason = visible && !description.includes(visible) ? `${visible} · ${description}` : description;
  return `<button class="hub-sync${cls}" type="button" data-state="${state}" data-go="sync" title="${esc(reason)}" aria-label="${esc(reason)}"><i data-icon="${icon}"></i><span>${esc(visible || text)}</span></button>`;
}

/* ───────── настройки ───────── */

export function renderSyncSettings(el, ctx) {
  const { state, platform, passwordOptional } = ctx;
  const st = syncStatus;
  const phone = platform === "phone";
  const conflicts = state.conflicts || [];

  el.innerHTML = `
    <section class="shell-section" id="sync"><h2 class="hub-section-title">Синхронизация</h2>
      ${!inTauri ? `<p class="hub-muted">В браузере синхронизации нет — только в приложении хаба.</p>` : passwordOptional ? `
        <p class="hub-muted">Для подключения Google Drive сначала включите пароль.</p>
        <button class="hub-btn" type="button" data-sec="open-password"><i data-icon="key-round"></i>Настроить пароль</button>` : !st.configured ? `
        <p class="hub-muted" style="margin:0 0 var(--space-4)">Данные хаба и помеченные папки — одинаковые на ПК и телефоне, через вашу папку «Hub» на Google Drive. Всё уходит зашифрованным, Google видит только число файлов и их размер.</p>
        ${driveClientFields()}
        <div class="hub-btn-row" style="margin-top:var(--space-4)"><button class="hub-btn hub-btn--primary" type="button" data-sync="connect" disabled><i data-icon="external-link"></i>Подключить Google Drive</button></div>
        <p class="hub-hint" id="sync-msg" role="status" style="margin-top:var(--space-3)"></p>` : `
        <div class="shell-sync-transfer hub-glass">
          <strong id="sync-state" role="status" aria-atomic="true"></strong>
          <p class="hub-hint" id="sync-recovery" hidden></p>
          <div id="sync-transfer">${transferMarkup}</div>
        </div>
        <div class="hub-btn-row" style="margin-block:var(--space-3)">
          <button class="hub-btn hub-btn--primary" type="button" data-sync="now"><i data-icon="refresh-cw"></i>Синхронизировать</button>
        </div>
        <dl class="shell-kv">
          <dt>На отправку</dt><dd id="sync-pending"></dd>
          <dt>Местная база</dt><dd class="shell-data-path">${esc(st.dataPath || "—")}</dd>
        </dl>
        <details class="shell-guide">
        <summary>История обмена и устройство</summary>
        <dl class="shell-kv">
          <dt>Последняя отправка</dt><dd id="sync-sent"></dd>
          <dt>Последнее получение</dt><dd id="sync-received"></dd>
          <dt>Последнее применение</dt><dd id="sync-applied"></dd>
          <dt>Последний обмен</dt><dd id="sync-last"></dd>
          <dt>Последняя попытка</dt><dd id="sync-attempt"></dd>
          <dt>Хранилище</dt><dd>${st.kind === "local" ? "папка (проверка)" : "Google Drive, папка «Hub»"}</dd>
          <dt>Это устройство</dt><dd>${esc(st.device)}</dd>
        </dl>
        <div id="sync-peers"></div>
        </details>
        <p class="hub-hint hub-hint--warning" id="sync-maintenance" hidden></p>
        <details class="shell-guide">
          <summary>Управление синхронизацией</summary>
          <div class="hub-btn-row" style="margin-top:var(--space-4)">
            <button class="hub-btn" type="button" data-sync="diagnostics">Сохранить диагностику без содержимого записей</button>
            ${(st.returnPoints || []).map(at=>`<button class="hub-btn" type="button" data-sync="return" data-point="${Number(at)}">Вернуть базу от ${esc(when(at,true))}</button>`).join("")}
            ${st.paused ? '<button class="hub-btn" type="button" data-sync="resume">Возобновить обмен</button>' : ""}
            <button class="hub-btn" type="button" data-sync="rebuild"><i data-icon="download"></i>Заменить базу с Drive</button>
            ${st.kind === "drive" ? `<button class="hub-btn" type="button" data-sync="drive-client"><i data-icon="key-round"></i>Показать ключи Google Drive</button>` : ""}
            <button class="hub-btn hub-btn--quiet" type="button" data-sync="rclone"><i data-icon="key-round"></i>Пароли для rclone</button>
            <button class="hub-btn hub-btn--quiet" type="button" data-sync="disconnect">Отключить на этом устройстве</button>
          </div>
        </details>
        <details class="shell-guide">
          <summary>Когда приходят изменения и что может задержать обмен</summary>
          <p>Хаб отправляет местные правки после короткой паузы. Открытый Хаб проверяет Drive примерно раз в 15 секунд и при возвращении в окно. Время отправки на других устройствах взято из полученных журналов. Более свежие правки могут ещё оставаться на этих устройствах.</p>
          ${phone ? "<p>Местная база находится во внутренней папке приложения Android. Для повторной загрузки используйте «Заменить базу с Drive».</p>" : ""}
          <p>Когда Android приостанавливает Хаб, очередь сохраняется на телефоне. При следующем открытии отправка продолжится. Для проверки можно нажать «Синхронизировать» сначала на телефоне, а после отправки — на ПК.</p>
          <p>Сеть и таймаут требуют устойчивого соединения. Ошибка входа может означать истёкшее разрешение Google. Ошибка доступа или квоты указывает на аккаунт либо настройки Google Drive API. Для помеченных папок проверьте также доступ к файлам и сообщения стоп-крана под папкой.</p>
        </details>
        <p class="hub-hint" style="margin-top:var(--space-3)">Хаб хранит данные в папке Hub на Drive. Журналы и вложения дополняют один архив. Для каждой помеченной папки хранятся 30 последних ежедневных снимков. Стоп-кран останавливает обмен, если удаляется больше половины файлов.</p>`}
    </section>

    ${renderConflicts(conflicts, ctx.appName, st.device)}

    ${inTauri && st.configured ? `<section class="shell-section" id="folders"><h2 class="hub-section-title">Помеченные папки</h2>
      <p class="hub-muted" style="margin:0 0 var(--space-3)">Например, хранилище Obsidian. Файлы лежат на диске открытыми — их читают другие программы; на Drive — зашифрованными.</p>
      <div id="sync-folder-list"></div>
      <div class="hub-btn-row" style="margin-top:var(--space-4)"><button class="hub-btn" type="button" data-folder-add="1"><i data-icon="folder-plus"></i>Синхронизировать папку</button></div>
      ${phone ? `<p class="hub-hint" style="margin-top:var(--space-3)">На телефоне папку указывают полным путём, например /storage/emulated/0/Documents/Obsidian. Хабу нужен «Доступ ко всем файлам»: Настройки Android → Приложения → Хаб.</p>` : ""}
    </section>` : ""}

    <section class="shell-section" id="security"><h2 class="hub-section-title">Безопасность</h2>
      ${passwordOptional ? '<p class="hub-muted">На этом устройстве Хаб открывается сразу. Пароль можно включить в любой момент.</p>' : `
      <div class="shell-form-row">
        <label class="hub-field"><span class="hub-label">Запирать хаб без дела через</span>
          <span class="hub-select"><select id="sec-autolock">${[[5, "5 минут"], [15, "15 минут"], [60, "час"], [0, "не запирать"]].map(([v, l]) =>
            `<option value="${v}"${Number(state.local.autolock) === v ? " selected" : ""}>${l}</option>`).join("")}</select></span></label>
        <button class="hub-btn" type="button" data-sec="lock"><i data-icon="lock"></i>Заблокировать ${phone ? "" : `<span data-lock-keys>${shortcutKbd(getShortcut("lock"))}</span>`}</button>
      </div>
      `}
      <details class="shell-details" id="security-password" style="margin-top:var(--space-5)"><summary>${passwordOptional ? "Включить пароль" : "Сменить пароль"}</summary>
        <form id="sec-pw" style="display:grid;gap:var(--space-3);max-width:420px;margin-top:var(--space-3)">
          ${passwordOptional ? "" : '<input class="hub-input hub-input--secret" type="password" id="sec-old" placeholder="Нынешний пароль" autocomplete="current-password">'}
          <input class="hub-input hub-input--secret" type="password" id="sec-new1" placeholder="Новый пароль" autocomplete="new-password">
          <input class="hub-input hub-input--secret" type="password" id="sec-new2" placeholder="Новый пароль ещё раз" autocomplete="new-password">
          <p class="hub-hint" id="sec-msg"></p>
          <div class="hub-btn-row"><button class="hub-btn hub-btn--primary" type="submit">${passwordOptional ? "Включить" : "Сменить"}</button></div>
        </form></details>
      ${passwordOptional ? "" : `<div class="hub-btn-row" style="margin-top:var(--space-4)">
        <button class="hub-btn" type="button" data-sec="rotate-recovery"><i data-icon="key-round"></i>Заменить ключ восстановления</button>
      </div>`}
    </section>`;
  H.icons(el);
  phoneOptions(el,passwordOptional);
  wire(el, ctx);
  updateSyncSettingsStatus(el, state.unresolvedCount);
  updateSyncFolderList(el, state.folders);
}

export function updateSyncSettingsStatus(el, dataConflicts) {
  if (rebuildProgress) drawTransfer(rebuildProgress, syncStatus);
  const status = el?.querySelector("#sync-state");
  if (!status) return;
  const st = syncStatus;
  const error = problemText(st);
  const display = syncDisplay(st, dataConflicts);
  const label = display.text;
  status.dataset.state = display.state;
  const help = el.querySelector("#sync-recovery");
  help.textContent = recoveryText(st);
  help.hidden = !help.textContent;
  const failed = st.state === "error" || st.state === "offline";
  const retry = failed && st.retryAt ? ` Автоповтор после ${when(st.retryAt, true)}.` : "";
  const reason = error && !/[.!?…]$/.test(error) ? `${error}.` : error;
  const message = failed && !st.paused ? label + (st.phase ? " · " + phaseText(st) : "") +
    (reason ? ". " + reason : ".") + retry : label;
  if (status.textContent !== message) status.textContent = message;
  drawTransfer(el.querySelector("#sync-transfer"), st);
  el.querySelector("#sync-pending").textContent = st.pending ? pendingText(st.pending) : "Очередь пуста";
  el.querySelector("#sync-sent").textContent = transferText(st.lastSent);
  el.querySelector("#sync-received").textContent = transferText(st.lastDownloaded);
  el.querySelector("#sync-applied").textContent = transferText(st.lastReceived);
  el.querySelector("#sync-last").textContent = when(st.lastSync, true) || "ещё не было";
  el.querySelector("#sync-attempt").textContent = when(st.lastAttempt, true) || "—";
  const peers = Object.entries(st.peers || {});
  el.querySelector("#sync-peers").innerHTML = peers.length ? `
    <h3 class="hub-label">Другие устройства</h3>
    <dl class="shell-kv">${peers.map(([id, peer]) => `<dt>${esc(id)}</dt>
      <dd>${esc(when(peer.sentAt, true) || "Время отправки неизвестно")} · получен журнал №${esc(peer.receivedSeq)}
      ${peer.appliedSeq ? `· применён №${esc(peer.appliedSeq)}` : ""}</dd>`).join("")}</dl>` : "";
  const maintenance = el.querySelector("#sync-maintenance");
  maintenance.hidden = !st.maintenanceProblem;
  maintenance.textContent = st.maintenanceProblem ? `Снимок не создан. ${st.maintenanceProblem.message}` : "";
  const button = el.querySelector('[data-sync="now"]');
  button.setAttribute("aria-describedby", help.hidden ? "sync-state" : "sync-state sync-recovery");
  button.disabled = st.state === "running" || !!st.paused;
  el.querySelector('[data-sync="disconnect"]').disabled = button.disabled;
  el.querySelector('[data-sync="rebuild"]').disabled = button.disabled;
  if (st.state === "running") button.setAttribute("aria-busy", "true");
  else button.removeAttribute("aria-busy");
}

export function updateSyncFolderList(el, defs = []) {
  const list = el?.querySelector("#sync-folder-list");
  if (!list) return;
  const statuses = new Map((syncStatus.folders || []).map(f => [f.id, f]));
  const folders = defs.map(def => ({ ...def, ...statuses.get(def.id) }));
  list.innerHTML = folders.length ? `<ul class="hub-list hub-list--divided hub-glass" style="padding:var(--space-1) var(--space-2)">${folders.map(folderRow).join("")}</ul>` : "";
  H.icons(list);
}

function folderRow(f) {
  const p = f.problem;
  let meta = [f.mode === "backup" ? "только копия в облако" : "в обе стороны", "зашифровано"];
  let tag = "", actions = "";
  if (!f.path) {
    meta.push("есть на Drive, но не на этом устройстве");
    actions = `<button class="hub-btn hub-btn--sm hub-btn--primary" type="button" data-folder-place="${esc(f.id)}">Выбрать, куда положить</button>`;
  } else if (!f.started) {
    meta.push(f.path);
    actions = `<button class="hub-btn hub-btn--sm hub-btn--primary" type="button" data-folder-preview="${esc(f.id)}">Пробный прогон</button>`;
  } else if (p && p.kind === "safety-abort") {
    meta.push(f.path);
    tag = `<span class="hub-tag hub-tag--warning"><i data-icon="triangle-alert"></i>стоп-кран</span>`;
    actions = `<button class="hub-btn hub-btn--sm" type="button" data-folder-action="start" data-id="${esc(f.id)}">Вернуть файлы</button>
      <button class="hub-btn hub-btn--sm hub-btn--danger" type="button" data-folder-action="force" data-id="${esc(f.id)}">Удалить везде</button>`;
  } else if (p && p.kind === "needs-resync") {
    meta.push(f.path);
    tag = `<span class="hub-tag hub-tag--warning"><i data-icon="triangle-alert"></i>нужна сверка</span>`;
    actions = `<button class="hub-btn hub-btn--sm" type="button" data-folder-preview="${esc(f.id)}">Пробный прогон</button>`;
  } else {
    meta.push(f.path);
    if (f.lastSync) meta.push(`синхронизирована ${when(f.lastSync)}`);
    if (p) tag = `<span class="hub-tag"><i data-icon="${p.kind === "offline" ? "cloud-off" : "circle-alert"}"></i>${p.kind === "offline" ? "нет сети" : "ошибка"}</span>`;
    actions = `<button class="hub-btn hub-btn--sm hub-btn--quiet" type="button" data-folder-action="sync" data-id="${esc(f.id)}">Сейчас</button>`;
  }
  const conflicts = (f.conflicts || []);
  return `<li><div class="hub-row"><span class="hub-row__lead"><i data-icon="folder-sync"></i></span>
    <span class="hub-row__body"><span class="hub-row__title">${esc(f.name)} ${tag}</span><span class="hub-row__meta">${esc(meta.join(" · "))}</span>
    ${p && p.message && p.kind !== "offline" ? `<span class="hub-row__meta">${esc(p.message)}</span>` : ""}</span>
    <span class="hub-row__trail">${actions}</span></div>
    ${conflicts.length ? `<ul class="hub-list" style="margin:0 0 var(--space-3) var(--space-10)">${conflicts.map(c => `<li><div class="hub-row">
      <span class="hub-row__body"><span class="hub-row__title">${esc(c)}</span><span class="hub-row__meta">конфликт: файл правили на двух устройствах</span></span>
      <span class="hub-row__trail"><button class="hub-btn hub-btn--sm" type="button" data-folder-keep="${esc(c)}" data-id="${esc(f.id)}">Оставить эту</button></span></div></li>`).join("")}</ul>` : ""}
  </li>`;
}

function dialog(html) {
  const dlg = document.createElement("dialog");
  dlg.className = "hub-dialog";
  dlg.innerHTML = html;
  document.body.appendChild(dlg);
  H.icons(dlg);
  dlg.addEventListener("close", () => dlg.remove());
  dlg.showModal();
  return dlg;
}

function showDriveClient() {
  const dlg = dialog(`<h2 class="hub-dialog__title" id="drive-client-title">Сохранённые ключи Google Drive</h2>
    <p class="hub-dialog__body">На другом устройстве введите эту пару и войдите в тот же аккаунт Google. Client Secret храните у себя.</p>
    <form class="shell-drive-copy">
      <label class="hub-field"><span class="hub-label">Пароль Хаба</span>
        <input class="hub-input hub-input--secret" name="password" type="password" autocomplete="current-password" required autofocus></label>
      <button class="hub-btn hub-btn--primary" type="submit">Показать</button>
    </form>
    <div class="shell-drive-copy" hidden>
      <label class="hub-field"><span class="hub-label">Client ID</span>
        <input class="hub-input" id="saved-client-id" readonly autocomplete="off" spellcheck="false"></label>
      <button class="hub-btn" type="button" data-copy-client="saved-client-id">Скопировать Client ID</button>
      <label class="hub-field"><span class="hub-label">Client Secret</span>
        <input class="hub-input" id="saved-client-secret" readonly autocomplete="off" spellcheck="false"></label>
      <button class="hub-btn" type="button" data-copy-client="saved-client-secret">Скопировать Client Secret</button>
      <button class="hub-btn" type="button" data-pair>Подключить устройство по QR</button>
      <div data-qr></div>
    </div>
    <p class="hub-hint" role="status" style="margin-top:var(--space-3)"></p>
    <form method="dialog" class="hub-dialog__actions"><button class="hub-btn hub-btn--quiet">Закрыть</button></form>`);
  dlg.setAttribute("aria-labelledby", "drive-client-title");
  dlg.querySelector("[data-pair]").onclick=async()=>{
    try {
      const fields=clientId.closest("div");
      await showPair(dlg.querySelector("[data-qr]"),{clientId:clientId.value,clientSecret:secret.value});
      for (const field of fields.querySelectorAll("label,[data-copy-client]")) field.hidden=true;
    } catch {msg.textContent="Не удалось создать QR. Проверьте OAuth-клиент.";}
  };
  const form = dlg.querySelector("form.shell-drive-copy");
  const password = form.elements.password;
  const submit = form.querySelector("button");
  const msg = dlg.querySelector('[role="status"]');
  const clientId = dlg.querySelector("#saved-client-id");
  const secret = dlg.querySelector("#saved-client-secret");
  dlg.addEventListener("close", () => { form.reset(); clientId.value = ""; secret.value = ""; });
  form.addEventListener("submit", async e => {
    e.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    submit.setAttribute("aria-busy", "true");
    msg.textContent = "";
    msg.className = "hub-hint";
    try {
      const data = await core.savedDriveClient(password.value);
      if (!dlg.open) return;
      clientId.value = data.clientId;
      secret.value = data.clientSecret;
      form.hidden = true;
      clientId.closest("div").hidden = false;
      dlg.querySelector('[data-copy-client="saved-client-id"]').focus();
    } catch (err) {
      if (!dlg.open) return;
      msg.className = "hub-hint hub-hint--error";
      msg.textContent = String(err.message || err);
      password.focus();
    } finally {
      form.reset();
      submit.disabled = false;
      submit.removeAttribute("aria-busy");
    }
  });
  dlg.addEventListener("click", async e => {
    const button = e.target.closest("[data-copy-client]");
    if (!button) return;
    const copied = await copyField(dlg.querySelector(`#${button.dataset.copyClient}`));
    if (dlg.open) msg.textContent = copied ? "Скопировано" : "Текст выделен. Выберите «Копировать».";
  });
}

function confirmDialog(title, body, action) {
  return new Promise(res => {
    const dlg = dialog(`<form method="dialog"><h2 class="hub-dialog__title">${esc(title)}</h2><p class="hub-dialog__body">${esc(body)}</p>
      <div class="hub-dialog__actions"><button class="hub-btn hub-btn--quiet" value="cancel">Отмена</button><button class="hub-btn hub-btn--danger" value="ok">${esc(action)}</button></div></form>`);
    dlg.addEventListener("close", () => res(dlg.returnValue === "ok"));
  });
}

function listPreview(title, items) {
  if (!items.length) return "";
  return `<p style="margin:var(--space-3) 0 var(--space-1)"><b>${esc(title)}</b> — ${items.length}</p>
    <p class="hub-hint" style="margin:0">${items.slice(0, 8).map(esc).join(", ")}${items.length > 8 ? ` и ещё ${items.length - 8}` : ""}</p>`;
}

async function preview(id, ctx) {
  const { toast, refresh } = ctx;
  let p;
  try { p = await core.folderPreview(id); }
  catch (e) { toast(`Пробный прогон не прошёл: ${e.message || e}`, { tone: "danger", icon: "circle-alert", timeout: 8000 }); return; }
  const blocked = p.differ.length || (p.backup && p.download.length);
  const dlg = dialog(`<form method="dialog">
    <h2 class="hub-dialog__title">Пробный прогон</h2>
    <p class="hub-dialog__body">${blocked
      ? "Файлы остались на месте. Чтобы сохранить обе версии, переименуйте местный файл и повторите сверку."
      : "Перед началом Хаб ещё раз сравнит содержимое файлов. Это может занять время и потребовать загрузки с Drive."}</p>
    ${listPreview("С устройства на Drive", p.upload)}${listPreview(p.backup ? "Только в резервной копии на Drive" : "С Drive на устройство", p.download)}
    ${listPreview("Содержимое различается, замена остановлена", p.differ)}
    ${p.backup && p.download.length ? '<p class="hub-hint">Для резервной копии выберите пустую папку на Drive или сначала восстановите недостающие файлы.</p>' : ""}
    ${p.same ? `<p class="hub-hint" style="margin-top:var(--space-3)">Совпадают: ${p.same}</p>` : ""}
    <div class="hub-dialog__actions"><button class="hub-btn hub-btn--quiet" value="cancel">${blocked ? "Закрыть" : "Отмена"}</button>
      ${blocked ? "" : '<button class="hub-btn hub-btn--primary" value="start">Начать синхронизацию</button>'}</div></form>`);
  dlg.addEventListener("close", async () => {
    if (blocked || dlg.returnValue !== "start") return;
    toast("Синхронизация папки пошла", { icon: "refresh-cw" });
    try { const c = await core.folderSync(id, "start"); toast(c.length ? `Готово, конфликтов: ${c.length}` : "Папка синхронизирована", { tone: "success", icon: "circle-check" }); }
    catch (e) { toast(`Не прошло: ${e.message || e}`, { tone: "danger", icon: "circle-alert", timeout: 8000 }); }
    refresh();
  });
}

async function askPath(title, text, ctx) {
  if (ctx.platform !== "phone") {
    const p = await core.pickFolder();
    if (p) return p;
  }
  return new Promise(res => {
    const dlg = dialog(`<form method="dialog">
      <h2 class="hub-dialog__title">${esc(title)}</h2><p class="hub-dialog__body">${esc(text)}</p>
      <input class="hub-input" id="ask-path" style="margin-top:var(--space-4);width:100%" placeholder="${ctx.platform === "phone" ? "/storage/emulated/0/Documents/Obsidian" : "C:\\Users\\…\\Obsidian"}" autocomplete="off">
      <div class="hub-dialog__actions"><button class="hub-btn hub-btn--quiet" value="cancel">Отмена</button><button class="hub-btn hub-btn--primary" value="ok">Выбрать</button></div></form>`);
    dlg.addEventListener("close", () => res(dlg.returnValue === "ok" ? dlg.querySelector("#ask-path").value.trim() || null : null));
  });
}

function rotateRecoveryDialog() {
  const dlg = dialog(`<h2 class="hub-dialog__title">Новый ключ восстановления</h2>
    <form id="recovery-rotate">
      <p class="hub-dialog__body">Старый ключ перестанет открывать Хаб. На других устройствах изменение вступит в силу после синхронизации.</p>
      <label class="hub-field"><span class="hub-label">Пароль Хаба</span>
        <input class="hub-input hub-input--secret" name="password" type="password" required autocomplete="current-password"></label>
      <p class="hub-hint hub-hint--error" id="recovery-rotate-error" role="alert"></p>
      <div class="hub-dialog__actions">
        <button class="hub-btn hub-btn--quiet" type="button" data-close>Отмена</button>
        <button class="hub-btn hub-btn--primary" type="submit">Создать новый ключ</button>
      </div>
    </form>
    <div id="recovery-rotate-result" hidden>
      <p class="hub-dialog__body">Сохраните ключ. После закрытия окна его можно будет только заменить снова.</p>
      <textarea class="hub-textarea" aria-label="Новый ключ восстановления" id="recovery-rotate-code" rows="2" readonly></textarea>
      <p id="recovery-copy-status" class="hub-hint" role="status"></p>
      <div class="hub-dialog__actions">
        <button class="hub-btn" type="button" id="recovery-copy">Копировать</button>
        <button class="hub-btn hub-btn--primary" type="button" data-close>Готово</button>
      </div>
    </div>`);
  const form = dlg.querySelector("form"), submit = form.querySelector('[type="submit"]');
  const field = dlg.querySelector("#recovery-rotate-code");
  dlg.querySelectorAll("[data-close]").forEach(button => button.onclick = () => { if (!submit.disabled) dlg.close(); });
  dlg.addEventListener("cancel", event => { if (submit.disabled) event.preventDefault(); });
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    const error = dlg.querySelector("#recovery-rotate-error");
    error.textContent = "";
    try {
      field.value = await core.rotateRecovery(form.elements.password.value);
      form.reset();
      form.hidden = true;
      dlg.querySelector("#recovery-rotate-result").hidden = false;
      field.focus();
      field.select();
    } catch (problem) { error.textContent = String(problem.message || problem); }
    finally { submit.disabled = false; }
  };
  dlg.querySelector("#recovery-copy").onclick = async () => {
    const status = dlg.querySelector("#recovery-copy-status");
    try { await navigator.clipboard.writeText(field.value); status.textContent = "Ключ скопирован."; }
    catch { field.focus(); field.select(); status.textContent = "Ключ выделен. Выберите «Копировать»."; }
  };
}

function wire(el, ctx) {
  const { state, toast, refresh, lockNow } = ctx;
  const connect = el.querySelector('[data-sync="connect"]');
  if (connect) bindDriveClient(el, connect);
  el.onclick = async e => {
    const b = e.target.closest("button");
    if (!b) return;
    const d = b.dataset;
    try {
      if (d.sync === "connect") {
        const msg = el.querySelector("#sync-msg");
        await withDriveClient(el, b, msg, async (client, token) => {
          msg.textContent = "Проверяем доступ к папке «Hub»…";
          const r = await core.syncConnect({ kind: "drive", token, ...client });
          toast(r === "first" ? "Google Drive подключён — первая синхронизация через пару секунд" : "Хаб снова подключён к Drive", { tone: "success", icon: "circle-check" });
          await refresh();
        });
      } else if (d.sync === "now") { await core.syncNow(); toast("Запрос на синхронизацию отправлен", { icon: "refresh-cw" }); }
      else if (d.sync === "rebuild") rebuildDialog(syncStatus);
      else if (d.sync === "return") rebuildDialog(syncStatus,Number(d.point));
      else if (d.sync === "resume") {
        if (await confirmDialog("Возобновить обмен?", "Изменения из возвращённой очереди отправятся на Drive. Проверьте копии и конфликты.", "Возобновить")) {
          await core.syncResume(); await refresh();
        }
      }
      else if (d.sync === "diagnostics") await core.saveExport("hub-diagnostics.json",new Blob([diagnostics(syncStatus)],{type:"application/json"}));
      else if (d.sync === "disconnect") { await core.syncDisconnect(); toast("Синхронизация на этом устройстве выключена. Данные на Drive остались", { icon: "cloud-off" }); refresh(); }
      else if (d.sync === "drive-client") showDriveClient();
      else if (d.sync === "rclone") {
        const dlg = dialog(`<form method="dialog"><h2 class="hub-dialog__title">Пароли для rclone</h2>
          <p class="hub-dialog__body">Чтобы достать данные без хаба: rclone, хранилище типа crypt поверх «Hub/crypt» на вашем Drive, с этими двумя паролями. Показываются после пароля хаба.</p>
          <input class="hub-input hub-input--secret" type="password" id="rp-pw" style="margin-top:var(--space-4);width:100%" placeholder="Пароль хаба" autocomplete="current-password">
          <pre class="shell-pre" id="rp-out" hidden></pre>
          <div class="hub-dialog__actions"><button class="hub-btn hub-btn--quiet" value="cancel">Закрыть</button><button class="hub-btn hub-btn--primary" type="button" id="rp-go">Показать</button></div></form>`);
        dlg.querySelector("#rp-go").addEventListener("click", async () => {
          try {
            const r = await core.rclonePasswords(dlg.querySelector("#rp-pw").value);
            const out = dlg.querySelector("#rp-out");
            out.hidden = false;
            out.textContent = `remote   = <ваш drive>:${r.remote}\npassword = ${r.password}\npassword2 = ${r.password2}\n\n(в rclone config — «Yes type in my own password» для обоих)`;
          } catch (err) { toast(String(err.message || err), { tone: "danger", icon: "circle-alert" }); }
        });
      } else if (d.conflictOpen || b.hasAttribute("data-conflict-clear")) {
        b.disabled = true;
        try { await handleConflict(b, ctx, syncStatus.device, dialog, confirmDialog); }
        finally { b.disabled = false; }
      }
      else if (d.folderAdd) {
        const path = await askPath("Какую папку синхронизировать", "Полный путь к папке. В неё ляжет файл-метка .hubsync.", ctx);
        if (!path) return;
        const id = await core.folderAdd(path, "", "two-way", [".obsidian/workspace*.json", ".trash/**"]);
        await refresh();
        preview(id, ctx);
      } else if (d.folderPlace) {
        const path = await askPath("Куда положить папку", "Пустая или новая папка на этом устройстве — туда придут файлы с Drive.", ctx);
        if (!path) return;
        await core.folderPlace(d.folderPlace, path);
        await refresh();
        preview(d.folderPlace, ctx);
      } else if (d.folderPreview) preview(d.folderPreview, ctx);
      else if (d.folderAction) {
        if (d.folderAction === "force" && !(await confirmDialog("Удалить эти файлы везде?", "Они исчезнут и на Drive, и на других устройствах. Копии останутся в ежедневных снимках на Drive.", "Удалить везде"))) return;
        b.setAttribute("aria-busy", "true");
        b.disabled = true;
        try {
          const c = await core.folderSync(d.id, d.folderAction);
          toast(d.folderAction === "start" ? "Файлы возвращены" : c.length ? `Готово, конфликтов: ${c.length}` : "Папка синхронизирована", { tone: "success", icon: "circle-check" });
          await refresh();
        } finally { b.removeAttribute("aria-busy"); b.disabled = false; }
      } else if (d.folderKeep) {
        const name = await core.folderResolve(d.id, d.folderKeep);
        toast(`Оставлена эта версия: ${name}`, { icon: "check" });
        refresh();
      } else if (d.sec === "open-password") {
        const panel = el.querySelector("#security-password");
        panel.open = true;
        panel.querySelector("input").focus();
      } else if (d.sec === "lock") lockNow();
      else if (d.sec === "rotate-recovery") rotateRecoveryDialog();
    } catch (err) {
      b.removeAttribute("aria-busy");
      toast(String(err.message || err), { tone: "danger", icon: "circle-alert", timeout: 8000 });
      refresh();
    }
  };
  const al = el.querySelector("#sec-autolock");
  if (al) al.addEventListener("change", async () => {
    if (await state.setLocal("autolock", Number(al.value))) toast("Сохранено на устройстве", { icon: "check" });
    else al.value = String(state.local.autolock);
  });
  const pw = el.querySelector("#sec-pw");
  if (pw) pw.addEventListener("submit", async e => {
    e.preventDefault();
    const msg = el.querySelector("#sec-msg");
    const o = el.querySelector("#sec-old")?.value ?? null, n1 = el.querySelector("#sec-new1").value, n2 = el.querySelector("#sec-new2").value;
    if (n1 !== n2) { msg.className = "hub-hint hub-hint--error"; msg.innerHTML = `${H.icon("circle-alert")}Новые пароли не совпадают`; return; }
    const button = pw.querySelector('[type="submit"]');
    if (button.disabled) return;
    button.disabled = true;
    try {
      const recovery = await core.changePassword(o, n1);
      pw.reset();
      msg.className = "hub-hint";
      if (ctx.passwordOptional) {
        ctx.onPasswordEnabled();
        dialog(`<h2 class="hub-dialog__title">Ключ восстановления</h2>
          <p class="hub-dialog__body">Сохраните этот ключ. Он поможет открыть Хаб, если вы забудете пароль.</p>
          <pre class="shell-pre" tabindex="0">${esc(recovery)}</pre>
          <form method="dialog" class="hub-dialog__actions"><button class="hub-btn hub-btn--primary">Готово</button></form>`);
      } else toast("Пароль сменён", { tone: "success", icon: "circle-check" });
    }
    catch (err) { msg.className = "hub-hint hub-hint--error"; msg.innerHTML = `${H.icon("circle-alert")}${esc(err.message || err)}`; }
    finally { button.disabled = false; }
  });
}
