/* Логотип хранится на устройстве и доступен на экране входа. */
import { core, inTauri } from "./core.js";

const STORAGE = "hub:logo";
const options = { modular: "Модульный", orbit: "Орбита" };
const assets = { modular: "favicon.svg", orbit: "brand/orbit.svg" };
let selected = "modular";
let custom = "";
let launcherQueue = Promise.resolve();
try {
  const saved = JSON.parse(localStorage.getItem(STORAGE));
  if (saved?.custom && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(saved.custom) && saved.custom.length < 200_000) custom = saved.custom;
  if (Object.hasOwn(assets, saved?.selected) || (saved?.selected === "custom" && custom)) selected = saved.selected;
} catch { /* первая загрузка */ }

const source = (id = selected, image = custom) => id === "custom" ? image : assets[id];
export function applyBrand() {
  for (const image of document.querySelectorAll(".shell-brand")) {
    if (image.getAttribute("src") !== source()) image.src = source();
  }
  const favicon = document.querySelector('link[rel="icon"]');
  if (favicon) {
    favicon.href = source();
    favicon.type = selected === "custom" ? "image/png" : "image/svg+xml";
  }
}

async function rasterize(url) {
  const image = new Image();
  image.src = url;
  await image.decode().catch(() => { throw new Error("Не удалось открыть изображение. Проверьте файл."); });
  const factor = Math.min(1, 192 / Math.max(image.naturalWidth, image.naturalHeight));
  const width = Math.max(1, Math.round(image.naturalWidth * factor));
  const height = Math.max(1, Math.round(image.naturalHeight * factor));
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = Math.max(width, height);
  canvas.getContext("2d").drawImage(image, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height);
  const png = canvas.toDataURL("image/png");
  if (png.length >= 200_000) throw new Error("Изображение слишком сложное. Попробуйте файл с более простым рисунком.");
  return png;
}

async function convert(file) {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) throw new Error("Выберите PNG, JPG или WebP.");
  if (file.size > 10 * 1024 * 1024) throw new Error("Размер файла должен быть до 10 МБ.");
  const url = URL.createObjectURL(file);
  try { return await rasterize(url); }
  finally { URL.revokeObjectURL(url); }
}

function launcherIcon(platform, variant, customImage, pin = false) {
  const phone = platform === "phone";
  const windows = /Windows/i.test(navigator.userAgent);
  if (!inTauri || (!phone && !windows)) return Promise.resolve();
  const next = launcherQueue.then(async () => {
    const image = windows ? await rasterize(source(variant, customImage)) : variant === "custom" ? customImage : null;
    return core.setLauncherIcon(variant, image ? image.split(",", 2)[1] : null, pin);
  });
  launcherQueue = next.catch(() => {});
  return next;
}

export function restoreLauncherBrand(platform) {
  launcherIcon(platform, selected, custom).catch(err => console.warn("[хаб] значок запуска", err));
}

async function saveLogo(platform, next, image = custom) {
  await launcherIcon(platform, next, image);
  localStorage.setItem(STORAGE, JSON.stringify({ selected: next, custom: image }));
  selected = next;
  custom = image;
  applyBrand();
}

export function renderBrand(el, toast, platform) {
  const phone = platform === "phone";
  el.innerHTML = `<h2 class="hub-section-title">Логотип</h2>
    <div class="shell-brand-options" role="group" aria-label="Логотип Хаба">
      ${Object.entries(options).map(([id, label]) => `<button class="hub-btn shell-brand-option" type="button" data-logo="${id}" aria-pressed="${selected === id}">
        <img src="${assets[id]}" alt="" width="40" height="40">${label}</button>`).join("")}
      ${custom ? `<button class="hub-btn shell-brand-option" type="button" data-logo="custom" aria-pressed="${selected === "custom"}">
        <img src="${custom}" alt="" width="40" height="40">Свой</button>` : ""}
    </div>
    <div class="hub-btn-row shell-brand-actions"><button type="button" class="hub-btn" data-logo-upload>Загрузить изображение</button>
      <input type="file" accept="image/png,image/jpeg,image/webp" hidden>
      ${custom ? '<button type="button" class="hub-btn hub-btn--quiet" data-logo-remove>Удалить свой логотип</button>' : ""}</div>
    <p class="hub-hint">PNG, JPG или WebP до 10 МБ. ${phone
      ? "Встроенные варианты меняют значок в списке приложений."
      : "Выбор применяется к значку Хаба на этом устройстве."}</p>
    ${phone ? `<div class="hub-btn-row shell-brand-actions"><button type="button" class="hub-btn" data-logo-pin>Добавить или обновить ярлык на главном экране</button></div>
      <p class="hub-hint">Подтвердите добавление в лаунчере Android. Ярлык появится на главном экране телефона.</p>` : ""}`;
  const input = el.querySelector("input");
  async function run(action) {
    const buttons = [...el.querySelectorAll("button")];
    buttons.forEach(button => { button.disabled = true; });
    el.setAttribute("aria-busy", "true");
    try {
      await action();
      if (el.isConnected) renderBrand(el, toast, platform);
    } catch (err) {
      toast(err.message || String(err), { tone: "danger" });
    } finally {
      buttons.forEach(button => { button.disabled = false; });
      el.removeAttribute("aria-busy");
    }
  }
  el.onclick = event => {
    const button = event.target.closest("button");
    if (!button || el.hasAttribute("aria-busy")) return;
    if (button.hasAttribute("data-logo-upload")) { input.click(); return; }
    if (button.hasAttribute("data-logo-pin")) {
      run(async () => {
        const result = await launcherIcon(platform, selected, custom, true);
        toast(result?.requested ? "Подтвердите добавление ярлыка на главном экране Android" : "Ярлык обновлён", { icon: "check" });
      });
    } else if (button.hasAttribute("data-logo-remove")) run(() => saveLogo(platform, selected === "custom" ? "modular" : selected, ""));
    else if (button.dataset.logo) run(() => saveLogo(platform, button.dataset.logo));
  };
  input.onchange = async () => {
    const file = input.files[0];
    if (file) await run(async () => saveLogo(platform, "custom", await convert(file)));
    input.value = "";
  };
}
