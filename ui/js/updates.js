import { core } from "./core.js";

let panel;
let available = null;
let busy = false;
let message = "";
let failed = false;

function refresh() {
  if (!panel?.isConnected) return;
  const button = panel.querySelector("[data-update]");
  const status = panel.querySelector("[role=status]");
  const windows = button.dataset.update === "windows";
  button.disabled = busy;
  button.textContent = windows ? "Обновить Хаб" : available ? `Установить ${available.version}` : "Проверить обновления";
  button.toggleAttribute("aria-busy", busy);
  status.textContent = message;
  status.classList.toggle("hub-hint--error", failed);
}

export function renderUpdates(el, currentVersion, mode) {
  const windows = mode === "windows";
  panel = el;
  panel.hidden = false;
  panel.innerHTML = `<h2 class="hub-section-title">Обновления Хаба</h2>
    <p class="hub-muted">Установленная версия <span data-current-version></span>.</p>
    <div class="hub-btn-row">
      <button class="hub-btn hub-btn--primary" type="button" data-update="${windows ? "windows" : "android"}"></button>
    </div>
    <p class="hub-hint" role="status"></p>
    <details class="shell-guide">
      <summary>Ручная установка</summary>
      <button class="hub-btn" type="button" data-update-releases>Открыть выпуски на GitHub</button>
    </details>`;
  panel.querySelector("[data-current-version]").textContent = currentVersion;
  panel.addEventListener("click", async e => {
    if (e.target.closest("[data-update-releases]")) {
      try { await core.openUrl("https://github.com/chadgpttop666/HUB/releases"); }
      catch (error) { message = String(error.message || error); failed = true; refresh(); }
      return;
    }
    const button = e.target.closest("[data-update]");
    if (!button || busy) return;
    const apply = button.dataset.update === "windows";
    const checking = apply || !available;
    busy = true;
    failed = false;
    if (checking) available = null;
    message = checking ? "Проверяем GitHub…" : "Скачиваем и проверяем установщик…";
    refresh();
    try {
      if (checking) {
        available = await core.updateCheck();
        message = available
          ? `Доступна версия ${available.version} · ${Math.max(1, Math.round(available.size / 1048576))} МБ`
          : "Установлена актуальная версия";
      }
      if (!checking || (apply && available)) {
        if (apply) {
          message = `Скачиваем и проверяем версию ${available.version}. После обновления Хаб откроется снова.`;
          refresh();
        }
        const result = await core.updateInstall();
        message = apply ? "Устанавливаем обновление. Хаб откроется снова."
          : result === "permission"
            ? "Разрешите Хабу устанавливать приложения, вернитесь сюда и снова нажмите «Установить»"
            : "Открылся системный установщик. Подтвердите обновление";
      }
    } catch (err) {
      message = String(err.message || err);
      failed = true;
    } finally {
      busy = false;
      refresh();
    }
  });
  refresh();
}
