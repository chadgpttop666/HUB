import { core } from "./core.js";

const phases = {
  export: "Собираем и шифруем записи",
  choose: "Выберите папку для сохранения",
  write: "Сохраняем архив",
  read: "Читаем архив",
  restore: "Проверяем и восстанавливаем записи",
};

export async function watchBackup(status) {
  return core.onBackupProgress(({ phase, count }) => {
    const message = phases[phase];
    if (message) status.textContent = count == null ? message : `${message} · ${count}`;
  });
}

export function openBackupExport(toast) {
  const dialog = document.createElement("dialog");
  dialog.className = "hub-dialog";
  dialog.setAttribute("aria-labelledby", "backup-export-title");
  dialog.innerHTML = `<form>
    <h2 class="hub-dialog__title" id="backup-export-title">Резервная копия Хаба</h2>
    <p class="hub-dialog__body">В архив войдут записи, история, настройки, вложения и установленные через Хаб приложения. Подключение Drive, настройки папок синхронизации, очередь обмена, конфликтующие копии и ключи этого устройства останутся в профиле. Файлы приложений из отдельной папки перенесите вручную.</p>
    <label class="hub-field"><span class="hub-label">Пароль для архива</span>
      <input class="hub-input hub-input--secret" name="password" type="password" autocomplete="new-password" minlength="8" required autofocus></label>
    <label class="hub-field"><span class="hub-label">Повторите пароль</span>
      <input class="hub-input hub-input--secret" name="repeat" type="password" autocomplete="new-password" minlength="8" required></label>
    <p class="hub-hint" data-backup-status role="status">Для восстановления понадобится этот пароль.</p>
    <div class="hub-btn-row"><button class="hub-btn hub-btn--quiet" type="button" data-backup-close>Отмена</button>
    <button class="hub-btn hub-btn--primary" type="submit">Сохранить копию</button></div>
  </form>`;
  document.body.append(dialog);
  dialog.addEventListener("close", () => dialog.remove());
  dialog.querySelector("[data-backup-close]").onclick = () => dialog.close();
  const form = dialog.querySelector("form");
  const controls = [...form.elements];
  const status = form.querySelector("[data-backup-status]");
  dialog.addEventListener("cancel", event => {
    if (form.getAttribute("aria-busy") === "true") event.preventDefault();
  });
  form.onsubmit = async event => {
    event.preventDefault();
    const { password, repeat } = form.elements;
    if (password.value !== repeat.value) {
      status.textContent = "Пароли не совпадают";
      repeat.focus();
      return;
    }
    form.setAttribute("aria-busy", "true");
    for (const control of controls) control.disabled = true;
    status.textContent = "Готовим резервную копию";
    let unlisten;
    try {
      unlisten = await watchBackup(status);
      if (await core.backupExport(password.value)) {
        dialog.close();
        toast("Резервная копия сохранена", { icon: "check" });
      } else {
        status.textContent = "Сохранение отменено";
      }
    } catch (error) {
      status.textContent = String(error.message || error);
    } finally {
      unlisten?.();
      form.reset();
      form.removeAttribute("aria-busy");
      for (const control of controls) control.disabled = false;
    }
  };
  dialog.showModal();
}

export function bindStorage(el) {
  const box = el.querySelector("[data-storage]");
  if (!box) return;
  const output = box.querySelector("p");
  box.querySelector("[data-check]").onclick = async event => {
    const button = event.currentTarget;
    button.disabled = true;
    output.textContent = "Проверяем записи и файлы…";
    try {
      const { modules } = await core.storageCheck();
      output.replaceChildren();
      for (const [id, info] of Object.entries(modules)) {
        const line = document.createElement("div");
        line.textContent = `${id} · записей — ${info.records}, файлов — ${info.files}, объём — ${info.bytes.toLocaleString("ru")} Б, совпадений по содержимому — ${info.duplicates}`;
        output.append(line);
        if (info.unlinked) {
          const warning = document.createElement("p");
          warning.className = "hub-hint";
          warning.textContent = `Файлов без связанной записи — ${info.unlinked}. Возможно, обмен ещё идёт. Повторите проверку после синхронизации. Файлы сохранены.`;
          output.append(warning);
        }
      }
      output.append("Проверены расшифровка и известные связи. Для старых пакетов проверен входной файл. Внутренние связи сторонних форматов не проверялись.");
    } catch (error) { output.textContent = String(error.message || error); }
    finally { button.disabled = false; }
  };
  core.autoBackup("status").then(status => {
    if (!status || !box.isConnected) return;
    const form = document.createElement("form");
    form.innerHTML = `<h3>Автокопии Windows</h3><p role="status"></p>
      <label class="hub-field">Период<select class="hub-input" name="period"><option value="1">Ежедневно</option>
      <option value="7">Раз в неделю</option><option value="30">Раз в 30 дней</option></select></label>
      <label class="hub-field">Отдельный пароль архива<input class="hub-input" type="password" minlength="8" required name="secret" autocomplete="new-password"></label>
      <label class="hub-field">Повторите пароль<input class="hub-input" type="password" required name="repeat" autocomplete="new-password"></label>
      <p class="hub-hint">Сохраните пароль отдельно. Пока Хаб открыт, храним до 7 дневных, 4 недельных и 3 месячных копий. Смена настроек начинает новую серию. Старые серии останутся в выбранной папке.</p>
      <button class="hub-btn" type="submit">Выбрать папку и включить</button>
      <button class="hub-btn" type="button">Отключить</button>`;
    box.append(form);
    const msg = form.querySelector("p");
    msg.textContent = status;
    form.onsubmit = async event => {
      event.preventDefault();
      const {secret, repeat, period} = form.elements;
      if (secret.value !== repeat.value) { msg.textContent = "Пароли не совпадают"; return; }
      const folder = await core.pickFolder();
      if (!folder || !form.isConnected) return;
      msg.textContent = "Проверяем первую копию…";
      try {
        const saving = core.autoBackup("enable", {folder, password:secret.value, period:Number(period.value)});
        secret.value = repeat.value = "";
        msg.textContent = await saving;
      } catch (e) { msg.textContent = String(e.message || e); }
    };
    form.querySelector('[type="button"]').onclick = async () => {
      try { msg.textContent = await core.autoBackup("off"); form.reset(); }
      catch (e) { msg.textContent = String(e.message || e); }
    };
  }).catch(() => { output.textContent = "Автокопии недоступны. Сохраните копию вручную."; });
}
