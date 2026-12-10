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
