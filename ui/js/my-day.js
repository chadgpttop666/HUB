import { core } from "./core.js";
import { dayDate, dayModel, goalStatuses, readDayModel, shiftDay } from "./my-day-data.js";

const H = window.HubUI;
const esc = value => String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
const format = new Intl.DateTimeFormat("ru", { weekday: "long", day: "numeric", month: "long" });
const steps = [
  ["inbox", "Корзина"], ["goals", "Ежедневные цели"], ["lists", "Задачи и списки"],
  ["projects", "Проекты"], ["chronos", "Хронос"], ["calendar", "Календарь на завтра"], ["notes", "Рефлексия"],
];
const dayLabels = ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];
const button = (action, label, cls = "") => `<button type="button" class="hub-btn ${cls}" data-day-action="${action}">${label}</button>`;
const dateLabel = date => format.format(new Date(date + "T12:00"));
const goalId = () => crypto.randomUUID();

export function createMyDay(ctx) {
  let model = dayModel(), date = dayDate(), screen = "goals", step = "inbox", data, error = "", running = false;
  let dialog, edited, unlockSession = 0, request = 0, reading = 0, draftTimer;
  let returnToReview = false, noteWrites = Promise.resolve();
  const drafts = new Map();

  function card() {
    const current = new Date(), result = model.summary(dayDate(current));
    const evening = current.getHours() >= (model.settings.evening ?? 19);
    return {
      key: "my-day", icon: "sun", name: "Мой день",
      main: result.closed ? "День завершён" : result.total ? `Цели ${result.done} из ${result.total}` : "Нет целей",
      progress: result.total ? result.done / result.total : null,
      note: result.closed && result.total ? `Цели ${result.done} из ${result.total}` : "",
      action: { label: result.closed ? "Открыть итоги" : evening ? "Вечернее ревью" : "Открыть цели" },
    };
  }

  async function load() {
    const own = ++reading;
    const updated = await readDayModel(ctx.builtIn("repetition"), true);
    if (own !== reading) return;
    model = updated;
    ctx.changed();
    if (dialog?.open && !dialog.querySelector("form")?.contains(document.activeElement) &&
        document.activeElement?.id !== "my-day-reflection") render();
  }

  const activeSteps = () => steps.filter(([id]) => id !== "projects"
    || !model.settings.projectDays?.length || model.settings.projectDays.includes(new Date(date + "T12:00").getDay()));
  const statusOf = id => model.review(date)[id]?.status || (id === "inbox" && ctx.inboxCount() === 0 ? "done" : "");
  const atDate = () => model.summary(date);
  const reviewMode = () => atDate().closed ? "result" : "review";

  function header(title) {
    return `<header class="my-day-heading">
      <h2 class="hub-dialog__title" id="my-day-title">${title}</h2>
      ${button("close", "Закрыть", "hub-btn--quiet")}
    </header>
    <div class="hub-btn-row">
      ${button("previous", "‹ Предыдущий день", "hub-btn--sm hub-btn--quiet")}
      <label class="hub-field"><span class="hub-label">${esc(dateLabel(date))}</span><input id="my-day-date" class="hub-input" aria-label="Дата «Моего дня»" type="date" max="${dayDate()}" value="${date}"></label>
      ${date < dayDate() ? button("next", "Следующий день ›", "hub-btn--sm hub-btn--quiet") : ""}
    </div>`;
  }

  function progress() {
    const { done, total, pending } = atDate();
    if (!total) return '<p class="hub-muted">Нет целей</p>';
    return `<div class="hub-meter"><div class="hub-meter__head"><strong>${done} из ${total}</strong>
      <span>${Math.round(100 * done / total)}%${pending ? " · есть неотмеченные" : ""}</span></div>
      <progress class="hub-progress" aria-label="Выполнение целей" max="${total}" value="${done}"></progress></div>`;
  }

  function goalList() {
    const goals = model.goals(date);
    return goals.length ? `<ul class="hub-list hub-list--divided">${goals.map(goal => `<li class="my-day-goal">
      <span>${esc(goal.title)}</span>
      <select class="hub-input" data-goal-status="${esc(goal.id)}" aria-label="Статус цели «${esc(goal.title)}»">
        ${Object.entries(goalStatuses).map(([id, name]) => `<option value="${id}"${goal.status === id ? " selected" : ""}>${name}</option>`).join("")}</select></li>`).join("")}</ul>` : "";
  }

  function settings() {
    const list = model.regular(dayDate(), true);
    return `${header("Настройка целей")}
      <ul class="hub-list hub-list--divided">${list.map((goal, index) => `<li class="my-day-goal" data-goal="${esc(goal.id)}">
        <div><strong>${esc(goal.title)}</strong><p class="hub-muted">${goal.archived ? "В архиве" : goal.days?.length ? goal.days.map(n => dayLabels[n]).join(", ") : "Каждый день"}</p></div>
        <div class="hub-btn-row">
          ${button("edit", "Изменить", "hub-btn--sm")}
          ${!goal.archived && index > 0 ? button("up", "Выше", "hub-btn--sm hub-btn--quiet") : ""}
          ${!goal.archived && index + 1 < list.length ? button("down", "Ниже", "hub-btn--sm hub-btn--quiet") : ""}
          ${button("archive", goal.archived ? "Восстановить" : "В архив", "hub-btn--sm hub-btn--quiet")}
        </div></li>`).join("")}</ul>
      <div class="hub-btn-row">${button("new", "Добавить цель", "hub-btn--primary")}${button("goals", "К целям", "hub-btn--quiet")}</div>
      <form data-day-form="options" class="my-day-editor">
        <label class="hub-field"><span class="hub-label">Начинать вечерний режим в</span><input name="evening" class="hub-input" type="number" min="0" max="23" value="${model.settings.evening ?? 19}" required></label>
        <fieldset><legend>Проверять проекты по дням</legend><div class="hub-btn-row">
          ${weekInputs(model.settings.projectDays || [])}</div><p class="hub-hint">Пустой выбор — ежедневно.</p></fieldset>
        <button type="submit" class="hub-btn">Сохранить расписание ревью</button>
      </form>`;
  }

  const weekInputs = days => [1, 2, 3, 4, 5, 6, 0].map(n => `<label class="hub-check">
    <input type="checkbox" name="weekday" value="${n}"${days.includes(n) ? " checked" : ""}><span>${dayLabels[n]}</span></label>`).join("");

  function editor() {
    const once = screen === "once";
    return `${header(once ? "Разовая цель" : edited ? "Изменить цель" : "Новая цель")}
      <form class="my-day-editor" data-day-form="${once ? "once" : "template"}">
        <label class="hub-field"><span class="hub-label">Название цели</span><input name="title" class="hub-input" maxlength="160" value="${esc(edited?.title)}" required autofocus></label>
        ${once ? "" : `<fieldset><legend>Выбранные дни</legend><div class="hub-btn-row">${weekInputs(edited?.days || [])}</div>
        <p class="hub-hint">Пустой выбор — ежедневно.</p></fieldset>`}
        <div class="hub-btn-row"><button type="submit" class="hub-btn hub-btn--primary">Сохранить</button>
        ${button(once ? "goals" : "settings", "Отмена", "hub-btn--quiet")}</div>
      </form>`;
  }

  const rows = entries => entries?.length ? `<ul class="hub-list hub-list--divided">${entries.map(entry =>
    `<li class="my-day-goal"><span>${esc(entry.title)}</span><span class="hub-muted">${esc(entry.detail)}</span></li>`).join("")}</ul>`
    : '<p class="hub-muted">Нет записей за этот день.</p>';
  function stageBody() {
    if (step === "inbox") return `<p class="hub-muted">${ctx.inboxCount() ? H.plural(ctx.inboxCount(), ["запись", "записи", "записей"]) + " к разбору" : "Корзина пуста"}</p>${ctx.inboxCount() ? button("source", "Разобрать записи") : ""}`;
    if (step === "goals") return progress() + goalList();
    if (step === "notes") return `<label class="hub-field"><span class="hub-label">Что получилось и что изменить</span>
      <textarea class="hub-input" id="my-day-reflection" rows="5" maxlength="4000">${esc(drafts.get(date) ?? model.review(date).reflection?.text ?? "")}</textarea></label>`;
    const labels = { lists: "Открыть 9 списков", projects: "Открыть проекты", chronos: "Открыть журнал Хроноса", calendar: "Открыть календарь на завтра" };
    return `${data ? rows(data[step]) : '<p class="hub-muted" role="status">Загружаем данные…</p>'}${button("source", labels[step])}`;
  }
  function review() {
    const sequence = activeSteps(), index = Math.max(0, sequence.findIndex(([id]) => id === step));
    const ready = sequence.every(([id]) => id === "notes" || statusOf(id));
    return `${header("Вечернее ревью")}
      <div class="my-day-heading"><p class="hub-muted">Этап ${index + 1} из ${sequence.length}</p>${button("goals", "К целям", "hub-btn--quiet")}</div>
      <div class="my-day-review">
        <nav class="my-day-steps" aria-label="Этапы ревью">${sequence.map(([id, title]) =>
          `<button type="button" class="hub-btn hub-btn--quiet" data-review-step="${id}" aria-pressed="${id === step}">${statusOf(id) === "done" ? "✓ " : statusOf(id) === "skip" ? "— " : ""}${title}</button>`).join("")}</nav>
        <section>
          <h3 class="hub-section-title">${sequence[index][1]}</h3>
          ${stageBody()}
          <div class="hub-btn-row">
            ${index ? button("step-back", "Назад", "hub-btn--quiet") : ""}
            ${button("step-done", index + 1 < sequence.length ? "Готово, следующий этап" : "Готово", "hub-btn--primary")}
            ${button("step-skip", "Пропустить этап", "hub-btn--quiet")}
            ${ready ? button("finish", "Завершить день") : ""}
          </div>
        </section>
      </div>`;
  }
  function result() {
    const info = atDate();
    return `${header("День завершён")}
      <dl class="my-day-summary"><div><dt>Цели</dt><dd>${info.total ? `${info.done} из ${info.total}` : "Нет целей"}</dd></div>
      <div><dt>Занятия</dt><dd>${data ? H.plural(Math.floor(data.ms / 60000), ["минута", "минуты", "минут"]) : "—"}</dd></div>
      <div><dt>Задач сделано</dt><dd>${data?.completed ?? "—"}</dd></div></dl>
      <div class="hub-btn-row">${button("reopen", "Открыть ревью снова")}${button("goals", "К целям", "hub-btn--quiet")}${button("close", "На главную", "hub-btn--quiet")}</div>`;
  }

  function render() {
    if (!dialog?.open) return;
    const focused = document.activeElement?.closest("#my-day-dialog");
    const control = focused ? document.activeElement : null;
    const focusQuery = control?.dataset.reviewStep ? `[data-review-step="${control.dataset.reviewStep}"]` :
      control?.id === "my-day-date" ? "#my-day-date" : null;
    let content;
    if (screen === "settings") content = settings();
    else if (screen === "edit" || screen === "once") content = editor();
    else if (screen === "review") content = review();
    else if (screen === "result") content = result();
    else content = `${header("Мой день")}${progress()}${goalList()}
      <div class="hub-btn-row">${button("once", "Добавить на этот день")}${button("settings", "Настроить цели")}
      ${button("review", atDate().closed ? "Итоги дня" : "Вечернее ревью", "hub-btn--primary")}</div>`;
    const animation = dialog.querySelector(":scope > .hub-celebration");
    dialog.innerHTML = content + `<p role="status" class="hub-hint hub-hint--error" id="my-day-error"${error ? "" : " hidden"}>${esc(error)}</p>`;
    if (animation) dialog.append(animation);
    if (focusQuery) dialog.querySelector(focusQuery)?.focus({ preventScroll: true });
    else if (screen === "edit" || screen === "once") dialog.querySelector('[name="title"]')?.focus();
  }

  async function loadSources() {
    const own = ++request;
    data = undefined;
    try {
      const loaded = await ctx.sources(date);
      if (own !== request) return;
      data = loaded;
      if (document.activeElement?.id !== "my-day-reflection") render();
    } catch (failure) {
      if (own === request) {
        error = String(failure.message || failure);
        if (document.activeElement?.id !== "my-day-reflection") render();
      }
    }
  }

  function init() {
    dialog = document.createElement("dialog");
    dialog.id = "my-day-dialog";
    dialog.className = "hub-dialog my-day-dialog";
    dialog.setAttribute("aria-labelledby", "my-day-title");
    document.body.append(dialog);
    dialog.addEventListener("close", () => { void flushNote(); });
    dialog.addEventListener("input", event => {
      if (event.target.id !== "my-day-reflection") return;
      drafts.set(date, event.target.value);
      clearTimeout(draftTimer);
      draftTimer = setTimeout(() => { void flushNote(); }, 350);
    });
    dialog.addEventListener("click", event => {
      const action = event.target.closest("[data-day-action]")?.dataset.dayAction;
      const stage = event.target.closest("[data-review-step]")?.dataset.reviewStep;
      if (stage && !running) { void flushNote(); step = stage; render(); }
      if (action) void act(action, event.target.closest("[data-goal]")?.dataset.goal);
    });
    dialog.addEventListener("change", event => {
      const target = event.target;
      if (target.id === "my-day-date") { if (window.HubCalendar.validDate(target.value) && target.value <= dayDate()) chooseDate(target.value); else render(); }
      const id = target.dataset.goalStatus;
      if (id) void run(async () => {
        const goal = model.goals(date).find(candidate => candidate.id === id);
        if (!goal || !Object.hasOwn(goalStatuses, target.value)) return;
        const allDone = goal.status !== "yes" && target.value === "yes"
          && model.goals(date).every(item => item.id === id || item.status === "yes");
        await put(`goal/${date}/${id}`, { title: goal.title, order: goal.order, status: target.value, once: Boolean(goal.once) });
        if (allDone) ctx.celebrate?.("goals", dialog);
      });
    });
    dialog.addEventListener("submit", event => {
      event.preventDefault();
      const f = new FormData(event.target);
      const days = f.getAll("weekday").map(Number);
      void run(async () => {
        if (event.target.dataset.dayForm === "options") {
          await put("options", { evening: Number(f.get("evening")), projectDays: days });
          return;
        }
        const title = String(f.get("title") || "").trim();
        if (!title) throw Error("Укажите название цели");
        if (screen === "once") {
          await put(`goal/${date}/${goalId()}`, { title, order: model.goals(date).length, status: "unset", once: true });
          screen = "goals";
        } else {
          await template({ ...edited, id: edited?.id || goalId(), title, days, order: edited?.order ?? model.regular(dayDate(), true).length });
          screen = "settings";
        }
      });
    });
  }

  const put = (key, value) => core.set("hub", `day/${key}`, { ...value, v: 1 });
  const template = goal => put(`template/${goal.id}/${dayDate()}`, { title: goal.title, days: goal.days || [], order: goal.order,
    archived: goal.archived || false });

  async function flushNote() {
    clearTimeout(draftTimer);
    const target = date, text = drafts.get(target), session = unlockSession;
    if (text === undefined || !ctx.unlocked()) return noteWrites;
    drafts.delete(target);
    try {
      const save = noteWrites.then(() => {
        if (session === unlockSession) return put(`review/${target}/reflection`, { text });
      });
      noteWrites = save.catch(() => {});
      await save;
    } catch (failure) {
      if (session === unlockSession && !drafts.has(target)) drafts.set(target, text);
      if (session === unlockSession) {
        error = String(failure.message || failure);
        const status = dialog?.querySelector("#my-day-error");
        if (status) { status.textContent = error; status.hidden = false; }
      }
    }
  }

  async function run(work) {
    if (running) return;
    running = true;
    const session = unlockSession;
    error = "";
    try {
      await work();
      if (session === unlockSession) await load();
      if (session === unlockSession) ctx.onData();
    } catch (failure) {
      if (session === unlockSession) error = String(failure.message || failure);
    } finally {
      running = false;
      if (session === unlockSession) render();
    }
  }

  function chooseDate(next) {
    void flushNote();
    date = next;
    if (screen === "result" || screen === "review") {
      screen = reviewMode();
      step = "inbox";
      void loadSources();
    }
    render();
  }

  function open(mode, chosen) {
    if (!ctx.unlocked()) return;
    if (!dialog) init();
    if (chosen && window.HubCalendar.validDate(chosen) && chosen <= dayDate()) date = chosen;
    else if (!returnToReview) date = dayDate();
    error = "";
    if (!returnToReview || chosen) step = "inbox";
    screen = mode === "goals" ? "goals" : mode === "review" || new Date().getHours() >= (model.settings.evening ?? 19) || atDate().closed
      ? reviewMode() : "goals";
    returnToReview = false;
    ctx.returnButton(false);
    if (!dialog.open) dialog.showModal();
    render();
    if (screen === "review" || screen === "result") void loadSources();
  }

  async function act(action, id) {
    if (running) return;
    const goal = model.regular(dayDate(), true).find(candidate => candidate.id === id);
    if (action === "close") { await flushNote(); dialog.close(); return; }
    if (action === "previous" || action === "next") { chooseDate(shiftDay(date, action === "next" ? 1 : -1)); return; }
    if (action === "source") {
      await flushNote();
      returnToReview = true;
      dialog.close();
      ctx.source(step, date);
      ctx.returnButton(true);
      return;
    }
    if (["goals", "settings", "once", "edit", "new", "review"].includes(action)) {
      edited = action === "edit" ? goal : null;
      screen = action === "edit" || action === "new" ? "edit" : action === "review" ? reviewMode() : action;
      if (screen === "review" || screen === "result") void loadSources();
      render();
      return;
    }
    const sequence = activeSteps();
    const index = sequence.findIndex(([id]) => id === step);
    if (action === "step-back") { await flushNote(); if (index > 0) step = sequence[index - 1][0]; render(); return; }
    await run(async () => {
      if (action === "step-skip" || action === "step-done") {
        await flushNote();
        if (action === "step-done" && step === "goals" && atDate().pending) throw Error("Отметьте оставшиеся цели или пропустите этап");
        await put(`review/${date}/${step}`, { status: action === "step-skip" ? "skip" : "done" });
        if (sequence[index + 1]) step = sequence[index + 1][0];
      } else if (action === "finish" && sequence.every(([id]) => statusOf(id) || id === "notes")) {
        await flushNote();
        await put(`review/${date}/done`, { at: new Date().toISOString() });
        ctx.celebrate?.("review", dialog);
        screen = "result";
        void loadSources();
      } else if (action === "reopen") {
        await put(`review/${date}/done`, { at: null });
        screen = "review";
      } else if (action === "archive" && goal) await template({ ...goal, archived: !goal.archived });
      else if ((action === "up" || action === "down") && goal) {
        const list = model.regular(dayDate(), true);
        const i = list.findIndex(entry => entry.id === goal.id);
        const other = list[i + (action === "up" ? -1 : 1)];
        if (!other) return;
        [list[i], list[i + (action === "up" ? -1 : 1)]] = [other, goal];
        for (const [order, entry] of list.entries()) {
          if (entry.order !== order) await template({ ...entry, order });
        }
      }
    });
  }

  function reset() {
    unlockSession++;
    reading++;
    request++;
    clearTimeout(draftTimer);
    drafts.clear();
    model = dayModel();
    returnToReview = false;
    dialog?.close();
    if (dialog) dialog.replaceChildren();
    ctx.returnButton(false);
  }
  return { card, load, open, reset, flushNote };
}
