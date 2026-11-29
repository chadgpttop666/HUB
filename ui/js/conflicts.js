/* Сравнение сохранённых версий в настройках синхронизации. */
import { recordPreview } from "./core.js";
import { isCardConflict as isCard } from "./state.js";

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const timestamp = new Intl.DateTimeFormat("ru-RU", {
  day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit",
});
const changedAt = ms => ms && Number.isFinite(+ms) && !Number.isNaN(+new Date(ms)) ? timestamp.format(new Date(ms)) : "Время неизвестно";
const words = value => typeof value === "string" ? value : value == null ? "" : JSON.stringify(value);
const short = s => s.length > 85 ? s.slice(0, 84) + "…" : s;

function deviceName(id, here) {
  if (!id) return "Устройство неизвестно";
  const local = id === here;
  const [platform, code] = id.split("-", 2);
  if (platform === "pc" || platform === "phone") {
    const name = platform === "pc" ? "Компьютер" : "Телефон";
    return local ? `${name} (это устройство)` : `${name}${code ? ` · ${code}` : ""}`;
  }
  return local ? "Это устройство" : `Другое устройство · ${id}`;
}

const isDeleted = v => v.del || v.json?.deleted === true;
const content = v => v?.record ?? v;
function subject(c, appName) {
  const copies = c.variants?.map(v => v.json).reverse() || [c.value];
  const title = copies.map(content).map(v => v?.title || v?.name || v?.text).find(v => typeof v === "string" && v.trim());
  const label = c.ns === "calendar" && c.key.startsWith("events/") ? "Событие календаря"
    : c.ns === "repetition" && c.key === "localstorage/tb-records" ? "Список карточек «Повторения»"
    : c.ns === "repetition" && c.key.startsWith("localstorage/tb-record") ? "Карточка «Повторения»"
    : c.ns === "hub" && c.key.startsWith("inbox/") ? "Запись в корзине"
    : c.ns === "hub" && c.key === "settings" ? "Настройки Хаба"
    : c.ns === "hub" && c.key.startsWith("themes/") ? "Тема оформления"
    : isCard(c) ? appName(c.key.slice(6)) : appName(c.ns);
  return { label, title: title ? short(title) : "" };
}

function fields(value, card) {
  if (Array.isArray(value)) return [["Записи", value.map(v => v?.title || v?.name || words(v)).join("\n") || "Список пуст"]];
  if (typeof value === "string") return [["Текст", value]];
  if (!value || typeof value !== "object") return [["Значение", value === null ? "Пустое значение" : words(value)]];
  const v = content(value);
  if (card) return [["Заголовок", words(v.main)], ["Подпись", words(v.note)], ["Список", Array.isArray(v.list) ? v.list.map(x => x?.text).join("\n") : ""]];
  const date = typeof v.date === "string" && /^\d{4}-\d\d-\d\d$/.test(v.date) ? v.date.split("-").reverse().join(".") : words(v.date);
  return [
    ["Название", words(v.title || v.name)],
    ["Дата события", date],
    ["Время события", [v.time, v.endTime].filter(Boolean).join("–")],
    ["Текст", words(v.body || v.text || v.notes || v.description)],
    ["Место", words(v.location)],
    ["Метки", Array.isArray(v.tags) ? v.tags.join(", ") : ""],
    ["Темы", Array.isArray(v.topics) ? v.topics.join(", ") : ""],
    ["Вопросы", Array.isArray(v.questions) ? v.questions.map(q => [q.q, q.a].filter(Boolean).join(" — ")).join("\n") : ""],
    ["Напоминание", ({ none: "Без уведомления", normal: "Уведомление", important: "Важное", alarm: "Будильник", quiet: "Тихое уведомление" })[v.level] || ""],
  ];
}

function row(c, appName, here) {
  const { label, title } = subject(c, appName);
  const time = c.variants ? changedAt(c.at) : changedAt(c.ts);
  const source = c.variants ? `${c.variants.length} версии` : deviceName(c.dev, here);
  return `<li class="shell-conflict">
    <div><strong class="shell-conflict-title">${esc(title || label)}</strong>
    <div class="hub-muted">${title ? esc(label) + " · " : ""}${esc(source)}</div>
    <div class="hub-muted">${c.variants ? "Последняя правка" : "Сохранённая правка"} · ${esc(time)}</div></div>
    <button class="hub-btn hub-btn--sm" type="button" data-conflict-open="${esc(c.id)}">Сравнить</button>
  </li>`;
}

export function renderConflicts(conflicts, appName, here) {
  if (!conflicts.length) return "";
  const records = conflicts.filter(c => !isCard(c));
  const cards = conflicts.filter(isCard);
  const list = items => `<ul class="hub-list hub-list--divided hub-glass shell-conflict-list">${items.map(c => row(c, appName, here)).join("")}</ul>`;
  return `<section class="shell-section" id="sync-conflicts"><h2 class="hub-section-title">Конфликты данных</h2>
    ${records.length ? `<p class="hub-muted">Сравни версии записи и выбери, какую использовать. Выбор передастся на другие устройства.</p>${list(records)}` : ""}
    ${cards.length ? `<details class="shell-details shell-conflict-archive">
      <summary>Уведомления о карточках «Сегодня» · ${cards.length}</summary>
      <p class="hub-muted">Эти уведомления относятся к тому, что отображалось на главном экране. Записи, конспекты и события можно открыть в своих приложениях.</p>
      ${list(cards)}
      <button class="hub-btn hub-btn--sm" type="button" data-conflict-clear>Закрыть все уведомления о карточках (${cards.length})</button>
    </details>` : ""}
  </section>`;
}

function versionCopy(v, caption, here, comparedFields, otherFields) {
  const shown = comparedFields.filter(([name, value]) => value || otherFields.some(([other, text]) => name === other && text));
  const notes = v.unavailable ? "Содержимое старой копии недоступно."
    : isDeleted(v) ? "Запись удалена."
    : v.blob ? "Файл вложения." : "";
  return `<div class="shell-conflict-version">
    <h3>${esc(caption)}</h3>
    <div class="hub-muted">${v.ts ? `Изменено ${esc(changedAt(v.ts))}` : "Время правки неизвестно"}<br>${esc(deviceName(v.dev, here))}</div>
    ${notes ? `<p class="shell-conflict-excerpt">${esc(notes)}</p>` : ""}
    ${shown.length ? `<dl class="shell-conflict-fields">${shown.map(([label, value]) => `<div>
      <dt>${esc(label)}</dt><dd${otherFields.some(([name, text]) => label === name && text !== value) ? ' class="shell-conflict-difference"' : ""}>${esc(value || "—")}</dd></div>`).join("")}</dl>` : ""}
    ${Object.hasOwn(v, "json") && !isDeleted(v) ? `<details class="shell-details"><summary>Все данные версии</summary><pre class="shell-pre">${esc(JSON.stringify(v.json, null, 2))}</pre></details>` : ""}
  </div>`;
}

export async function handleConflict(button, ctx, here, dialog, confirmDialog) {
  const { state, toast } = ctx;
  if (button.hasAttribute("data-conflict-clear")) {
    const ids = state.conflicts.filter(isCard).map(c => c.id);
    if (ids.length && await confirmDialog("Закрыть уведомления о карточках?",
      "Сохранённые копии сводок исчезнут из раздела конфликтов.", "Закрыть уведомления")) {
      await state.dropConflicts(ids);
      toast("Уведомления закрыты", { icon: "check" });
    }
    return;
  }
  const c = state.conflicts.find(conflict => conflict.id === button.dataset.conflictOpen);
  if (!c) return;
  const { label, title } = subject(c, ctx.appName);
  const card = isCard(c);
  const legacy = !c.variants;
  const saved = c.value == null ? { unavailable: true } : { json: c.value };
  const current = legacy ? await recordPreview(c.ns, c.key) : c.variants.at(-1);
  const versions = legacy ? [current, { ...saved, ts: c.ts, dev: c.dev }] : [current, ...c.variants.slice(0, -1).reverse()];
  const versionFields = versions.map(v => isDeleted(v) || v.unavailable || v.blob ? [] : fields(v.json, card));
  const dlg = dialog(`<h2 class="hub-dialog__title" id="conflict-title">${esc(title || label)}</h2>
    ${title ? `<p class="hub-muted">${esc(label)}</p>` : ""}
    <p class="hub-dialog__body">${card
      ? "Это версии сводки на экране «Сегодня». Кнопка «Закрыть уведомление» удаляет его из списка конфликтов."
      : legacy ? "Формат старого уведомления сохранил одну копию. Её можно сравнить с текущей записью."
      : "Любую из этих версий можно сделать основной. Если выбрать удалённую запись, удаление передастся на другие устройства."}</p>
    <div class="shell-conflict-versions">${versions.map((v, i) => versionCopy(v,
      i === 0 ? (legacy ? "Сейчас на этом устройстве" : "Применённая при обмене")
        : legacy ? "Сохранённая копия" : `Другая правка${versions.length > 2 ? ` ${i}` : ""}`,
      here, versionFields[i], versionFields.flatMap((fields, index) => i === index ? [] : fields))).join("")}</div>
    <form method="dialog" class="hub-dialog__actions shell-conflict-actions">
      <button class="hub-btn hub-btn--quiet" value="cancel">Решить позже</button>
      ${versions.map((v, i) => v.unavailable || (card && i > 0) ? "" : `<button type="button" class="hub-btn ${i === 0 ? "hub-btn--primary" : ""}" data-pick="${i}">${card
        ? "Закрыть уведомление" : i === 0 ? (legacy ? "Оставить как сейчас" : isDeleted(v) ? "Оставить запись удалённой" : "Оставить применённую версию")
        : isDeleted(v) ? "Удалить запись" : legacy ? "Заменить сохранённой копией" : versions.length === 2 ? "Использовать другую правку" : `Использовать правку ${i}`}</button>`).join("")}
    </form>`);
  dlg.classList.add("shell-conflict-dialog");
  dlg.setAttribute("aria-labelledby", "conflict-title");
  let busy = false;
  dlg.addEventListener("cancel", event => { if (busy) event.preventDefault(); });
  dlg.addEventListener("click", async event => {
    const pick = event.target.closest("[data-pick]");
    if (!pick || busy) return;
    const i = Number(pick.dataset.pick);
    const choice = versions[i];
    busy = true;
    const buttons = [...dlg.querySelectorAll("button")];
    buttons.forEach(b => { b.disabled = true; });
    pick.setAttribute("aria-busy", "true");
    try {
      if (!card && i > 0 && !await confirmDialog(isDeleted(choice) ? "Удалить запись?" : "Заменить запись?",
        isDeleted(choice) ? "Запись будет удалена на этом устройстве и после синхронизации на остальных."
          : "Выбранная правка заменит текущую версию записи. Изменение передастся на другие устройства.",
        isDeleted(choice) ? "Удалить запись" : "Применить версию")) return;
      const latest = state.conflicts.find(item => item.id === c.id);
      if (!latest || JSON.stringify(latest.basis) !== JSON.stringify(c.basis)) throw new Error("Появились новые данные. Открой сравнение снова.");
      if (legacy && !card && i > 0 && JSON.stringify(await recordPreview(c.ns, c.key)) !== JSON.stringify(current)) {
        throw new Error("Запись обновилась. Открой сравнение снова.");
      }
      if (card || (legacy && i === 0)) await state.dropConflict(c.id);
      else ctx.afterRestore(await state.restoreConflict(c.id, legacy ? undefined : JSON.stringify([choice.ts, choice.dev]), current.basis));
      dlg.close();
      toast(card ? "Уведомление закрыто" : isDeleted(choice) && !(legacy && i === 0) ? "Запись удалена" : "Версия сохранена", { icon: "check" });
    } catch (error) {
      toast(error.message || String(error), { tone: "danger", icon: "circle-alert", timeout: 8000 });
    } finally {
      busy = false;
      buttons.forEach(b => { b.disabled = false; });
      pick.removeAttribute("aria-busy");
    }
  });
}
