/* Логотип оболочки. Выбор хранится на устройстве и доступен на экране входа. */
const STORAGE = "hub:logo";
const options = { modular: "Модульный", orbit: "Орбита" };
const assets = { modular: "favicon.svg", orbit: "brand/orbit.svg" };
let selected = "modular";
let custom = "";
try {
  const saved = JSON.parse(localStorage.getItem(STORAGE));
  if (saved?.custom && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(saved.custom) && saved.custom.length < 200_000) custom = saved.custom;
  if (Object.hasOwn(assets, saved?.selected) || (saved?.selected === "custom" && custom)) selected = saved.selected;
} catch { /* первая загрузка */ }

const source = () => selected === "custom" ? custom : assets[selected];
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

function saveLogo(next, image = custom) {
  localStorage.setItem(STORAGE, JSON.stringify({ selected: next, custom: image }));
  selected = next;
  custom = image;
  applyBrand();
}

async function convert(file) {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) throw new Error("Выберите PNG, JPG или WebP.");
  if (file.size > 10 * 1024 * 1024) throw new Error("Размер файла должен быть до 10 МБ.");
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode().catch(() => { throw new Error("Не удалось открыть изображение. Проверьте файл."); });
    const factor = Math.min(1, 192 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * factor));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * factor));
    canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
    const png = canvas.toDataURL("image/png");
    if (png.length >= 200_000) throw new Error("Изображение слишком сложное. Попробуйте файл с более простым рисунком.");
    return png;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function renderBrand(el, toast) {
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
    <p class="hub-hint" role="status">Логотип виден внутри Хаба и на экране входа. PNG, JPG или WebP до 10 МБ.</p>`;
  const input = el.querySelector("input");
  el.onclick = event => {
    const button = event.target.closest("button");
    if (!button) return;
    if (button.hasAttribute("data-logo-upload")) { input.click(); return; }
    try {
      if (button.hasAttribute("data-logo-remove")) saveLogo(selected === "custom" ? "modular" : selected, "");
      else if (button.dataset.logo) saveLogo(button.dataset.logo);
      renderBrand(el, toast);
    } catch (err) { toast(err.message || String(err), { tone: "danger" }); }
  };
  input.onchange = async () => {
    const file = input.files[0];
    if (!file) return;
    const buttons = [...el.querySelectorAll("button")];
    buttons.forEach(button => { button.disabled = true; });
    try { saveLogo("custom", await convert(file)); renderBrand(el, toast); }
    catch (err) { toast(err.message || String(err), { tone: "danger" }); }
    finally { buttons.forEach(button => { button.disabled = false; }); input.value = ""; }
  };
}
