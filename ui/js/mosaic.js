import { header, repetitionCard, reviewHeader } from "./home-cards.js";
import { measure } from "./performance.js";
import { importNote, visibleNotes } from "./knowledge-import.js";
import { core } from "./core.js";
import { dayDate, shiftDay } from "./my-day-data.js";
import { chronosCategories, homeTotals } from "./statistics-data.js";
import { range, feed, groups, presentation, todayCard } from "../apps/challenges/model.js";

const lists = "nine-lists";
const names = {
  backlog: "Бэклог",
  waiting: "Ожидание",
  someday: "Когда-нибудь",
  projects: "Проекты",
  done: "Готово",
};
const sizes = { 11: "1×1", 21: "2×1", 12: "1×2", 22: "2×2", full: "Во всю ширину" };
const defaults = ["inbox", "my-day", "chronos", lists, "calendar", "repetition", "challenges", "knowledge"];
const priority = ["Обычный", "Важный", "Срочный"];
const uuid = () => crypto.randomUUID();
const hm = (ms) => new Date(ms).toLocaleTimeString("ru", { hour: "2-digit", minute: "2-digit" });
const minute = (ms) =>
  ms > 0 && ms < 60000
    ? "меньше минуты"
    : Math.floor(ms / 3600000) + " ч " + Math.floor((ms / 60000) % 60) + " мин";
const values = (data, prefix) =>
  Object.entries(data)
    .filter(([k, v]) => k.startsWith(prefix + "/") && v && !v.deleted && !v.trashedAt)
    .map(([, v]) => v);
const progress = (n, total) =>
  `<progress class="hub-progress" max="${total || 1}" value="${n}" aria-label="Прогресс"></progress>`;

export function createMosaic({ state, host, builtIn, isPhone, esc, myDay, toast, openApp, transfer, changed }) {
  const box = document.querySelector("#today-cards");
  let catalog = [],
    config,
    active = false,
    mounted = false,
    simple = false,
    expanded = false,
    epoch = 0,
    timer,
    refreshTimer;
  let data = {},
    date = dayDate(),
    today = date,
    dialog,
    busy = false;
  // Store layout only in device preferences. Task and event edits use the original app records.
  const key = () => (isPhone() ? "homeWidgetsPhone" : "homeWidgetsDesktop");
  const icons = {
    play: "play",
    remove: "undo-2",
    task: "pencil",
    earlier: "arrow-up",
    later: "arrow-down",
    prev: "chevron-left",
    next: "chevron-right",
  };
  function labelIcon(act, label) {
    if (act === "done" || act === "goal")
      return label === "☐" ? '<span class="mw-check"></span>' : window.HubUI.icon("circle-check", { size: 18 });
    return icons[act] ? window.HubUI.icon(icons[act], { size: 16 }) : esc(label);
  }
  const btn = (act, label, id = "", title = label) =>
    `<button type="button" class="hub-btn hub-btn--sm hub-btn--quiet" data-widget="${act}" value="${esc(id)}" aria-label="${esc(title)}" title="${esc(title)}">${labelIcon(act, label)}</button>`;
  const options = (obj, current) =>
    Object.entries(obj)
      .map(([v, n]) => `<option value="${esc(v)}" ${String(current) === v ? "selected" : ""}>${esc(n)}</option>`)
      .join("");
  const input = (name, label, value = "", type = "text", attrs = "") =>
    `<label>${label}<input class="hub-input" name="${name}" type="${type}" value="${esc(value)}" ${attrs}></label>`;
  const select = (name, label, opts, v) =>
    `<label>${label}<select class="hub-input" name="${name}">${options(opts, v)}</select></label>`;
  const row = (body) => `<div class="mw-row">${body}</div>`;
  const note = (text) => `<small>${esc(text)}</small>`;
  const error = (e) => toast(e.message || "Не удалось сохранить", { tone: "danger" });
  const dirty = new Map(), pending = new Map(), repaint = new Set();
  let searchTimer, scrollTop = 0, firstPaint;
  function pause() {
    if (!active) return;
    scrollTop = box.parentElement.scrollTop;
    active = false;
    cancelAnimationFrame(firstPaint);
    firstPaint = undefined;
    clearInterval(timer);
    clearTimeout(refreshTimer);
    clearTimeout(searchTimer);
    dialog?.close();
  }
  function checkDate() {
    if (dayDate() === today) return;
    date = today = dayDate();
    invalidate("chronos");
    invalidate("calendar");
    invalidate("repetition");
    paint();
    void myDay.load();
  }
  function resume(restoreScroll = true) {
    if (active) return;
    active = true;
    if (restoreScroll) box.parentElement.scrollTop = scrollTop;
    checkDate();
    timer = setInterval(() => { checkDate(); tick(true); }, 1000);
  }
  function reset() {
    pause();
    mounted = false;
    scrollTop = 0;
    pending.clear();
    dirty.clear();
    repaint.clear();
    config = undefined;
    delete box.dataset.device;
    box.removeAttribute("data-pair");
    active = false;
    epoch++;
    clearInterval(timer);
    clearTimeout(refreshTimer);
    dialog?.close();
    dialog = null;
    data = {};
    catalog = [];
    date = today = dayDate();
    box.querySelector(".mw-tools")?.remove();
    box.querySelectorAll(".mw-body").forEach((el) => el.remove());
    box.querySelectorAll("[data-size]").forEach((el) => {
      delete el.dataset.size;
      delete el.dataset.pinned;
    });
  }
  function initial(legacy = {}) {
    const order = legacy.todayOrder || defaults;
    return catalog
      .map(({ key: id }) => ({
        id,
        size: legacy.wideCards?.includes(id)
          ? "full"
          : [lists, "knowledge"].includes(id)
            ? "21"
            : id === "calendar"
              ? "12"
              : "11",
        hidden: legacy.hiddenCards?.includes(id) || (!legacy.todayOrder && !defaults.includes(id)),
        pinned: ["inbox", "my-day"].includes(id),
      }))
      .sort((a, b) => (order.indexOf(a.id) + 1 || 100) - (order.indexOf(b.id) + 1 || 100));
  }
  function classic(cards) {
    if (!simple) reset();
    simple = true;
    expanded = true;
    config = cards.map(({key:id}) => ({id}));
  }
  function prepare(cards, legacy, open) {
    if (simple) reset();
    simple = false;
    catalog = [...cards];
    if (builtIn(lists))
      catalog.push({ key: "hub:projects", name: "Проекты", icon: "folder", main: "Ближайшие действия" });
    const available = new Map(initial(legacy).map((c) => [c.id, c]));
    config = [];
    for (const c of Array.isArray(state.local[key()]) ? state.local[key()] : []) {
      if (c && Object.hasOwn(sizes, c.size) && available.delete(c.id)) config.push(c);
    }
    config.push(...available.values());
    const visible = config.filter((c) => !c.hidden);
    const ordered = visible.map((c) => catalog.find((a) => a.key === c.id));
    const pinned = visible.filter((c) => c.pinned);
    box.toggleAttribute("data-pair", pinned.length === 2 && pinned.every((c) => c.size === "11"));
    expanded = open;
    if (box.dataset.device !== key()) box.dataset.device = key();
    return [ordered.filter((_, i) => visible[i].pinned), ordered.filter((_, i) => !visible[i].pinned)];
  }
  function sources(id) {
    if (simple && !["calendar","challenges","books","repetition"].includes(id)) return [];
    if (id === "hub:projects") return [lists];
    if (!builtIn(id)) return [];
    if (id === "chronos" || id === "statistics") return builtIn(lists) ? ["clock", lists] : ["clock"];
    return [lists, "knowledge", "calendar", "challenges", "books", "repetition"].includes(id) ? [id] : [];
  }
  function invalidate(ns, keys) {
    if (!mounted) return;
    const matches = pattern => !keys?.length || keys.some(k => pattern.test(k));
    const mark = (id, patch) => {
      const previous = dirty.get(id);
      dirty.set(id, !patch?.length || previous === null ? null : new Set([...(previous || []), ...patch]));
    };
    if ((ns === "chronos" && matches(/^(records|activity-colors)\//)) ||
        (ns === "statistics" && matches(/^(categories|category-display|activity-categories|assignments)\//)) ||
        (ns === "repetition" && matches(/^localstorage\/tb-plan$/))) mark("clock");
    if (ns === "knowledge" && matches(/^(notes|folders|vaults|trash)\/|^localstorage\/active-vault$/)) mark(ns);
    if (ns === "repetition" && matches(/^localstorage\/tb-(log|meta|record)/)) mark(ns);
    if (ns === "calendar" && matches(/^(events|occasions)\//) || ns === "books" && matches(/^books\//) ||
        ns === lists || ns === "challenges") mark(ns, keys);
    if (dirty.size) schedule();
  }
  function schedule() {
    if (!active) return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refresh, 60);
  }
  function calendarDays() {
    const monday = shiftDay(date, -((new Date(date + "T12:00").getDay() + 6) % 7));
    return Array.from({length:7},(_,i) => shiftDay(monday,i));
  }
  function selectDay(next) {
    date = next;
    if (core.dashboard && !calendarDays().every(d => data.calendar?.days?.includes(d))) invalidate("calendar");
    paint();
  }
  async function read(id, patch) {
    if (id === "clock") return chronosCategories(builtIn, undefined, undefined, true);
    if (core.dashboard) {
      const days = id === "calendar" ? [...calendarDays(),today,shiftDay(today,1)] : [];
      if (id === "repetition") {
        const reviewDay = dayDate(new Date(Date.now() - 4 * 3600000));
        days.push(reviewDay,shiftDay(reviewDay,1),today);
      }
      const snapshot = await core.dashboard(id,days);
      if (id === "knowledge") return snapshot;
      if (snapshot.progress) {
        const sections={finish:[],today:[],running:[]};
        for (const [id,stats] of snapshot.progress) {
          const a=snapshot.json["attempts/"+id];
          sections[stats.group].push({a,summary:{...stats,...presentation(a,stats)}});
        }
        return {...snapshot,sections,card:todayCard(sections,snapshot.plans,snapshot.counts)};
      }
      if (snapshot.review) return {...snapshot,card:reviewHeader(snapshot.review)};
      if (id === "repetition") return {card:repetitionCard(snapshot.json),json:{"localstorage/tb-log":snapshot.json["localstorage/tb-log"] || []}};
      return {...snapshot,days};
    }
    if (id === "knowledge") return { json: Object.fromEntries(await visibleNotes()) };
    if (id === "repetition") {
      const [cards, stats] = await Promise.all([core.dump(id,"localstorage",true), core.dumpKeys(id,["localstorage/tb-log","localstorage/tb-meta"])]);
      const json = {...cards.json,...stats?.json};
      return {card:repetitionCard(json),json:{"localstorage/tb-log":json["localstorage/tb-log"]}};
    }
    const prev = data[id];
    if (prev?.json && patch && patch.size <= 256) {
      const delta = await core.dumpKeys(id, [...patch]);
      // Keep old snapshots immutable for optimistic checks in open forms.
      const json = Object.assign(Object.create(null), prev.json);
      const basis = Object.assign(Object.create(null), prev.basis);
      for (const k of patch) { delete json[k]; delete basis[k]; }
      return { json: Object.assign(json, delta.json), basis: Object.assign(basis, delta.basis) };
    }
    if (id === "calendar") {
      const [events, occasions] = await Promise.all([core.dump(id,"events"),core.dump(id,"occasions")]);
      return {json:{...events.json,...occasions.json}, basis:events.basis};
    }
    return core.dump(id, id === "books" ? "books" : undefined);
  }
  function updateHeader(id) {
    const snapshot = data[id];
    if (!snapshot || snapshot.failed || host().frames.has(id)) return;
    try {
      const card = snapshot.card || header(id, snapshot.json, snapshot);
      if (card) state.setCard(id, card);
    } catch { snapshot.failed = true; }
  }
  async function load(id) {
    if (pending.has(id)) return pending.get(id);
    const version = epoch, start = performance.now(), patch = dirty.get(id);
    dirty.delete(id);
    const job = read(id, patch).catch(() => ({failed:true})).then(result => {
      if (epoch !== version) return;
      pending.delete(id);
      if (dirty.has(id)) {
        // A newer delta must also cover the keys from this abandoned request.
        if (!patch) dirty.set(id, null);
        else for (const k of patch) dirty.get(id)?.add(k);
        schedule();
        return;
      }
      data[id] = result;
      repaint.add(id);
      if (active) { updateHeader(id); paint(false); }
      measure("widget." + id, start);
    });
    pending.set(id, job);
    return job;
  }
  function refresh() {
    if (!active) return;
    for (const pinned of [true, false]) for (const c of config) {
      if (c.hidden || !!c.pinned !== pinned || (!expanded && !c.pinned)) continue;
      for (const id of sources(c.id)) if (!data[id] || dirty.has(id)) void load(id);
    }
  }
  async function write(id, changes, snapshot = data[id]) {
    if (!active || !builtIn(id) || !snapshot?.json) throw Error("Данные недоступны");
    const session = host(), version = epoch;
    const keysToCheck = changes.map((c) => c.key);
    if (id === lists) {
      keysToCheck.push("organization");
      for (const {value} of changes) {
        const step = value?.projectStep;
        if (step) keysToCheck.push("project-steps/" + step.projectId + "/" + step.stepId);
      }
    }
    // data_dump_keys accepts up to 256 keys. Keep the write atomic even
    // when several pages of tasks were selected.
    const edits = new Map(changes.map(c=>[c.key,c]));
    const unique = [...new Set(keysToCheck)];
    for (let start = 0; start < unique.length; start += 256) {
      const keys = unique.slice(start, start + 256);
      const fresh = await core.dumpKeys(id, keys);
      if (
        !active ||
        session !== host() || version !== epoch ||
        !builtIn(id) ||
        keys.some(k => {
          const basis = snapshot.basis?.[k];
          if (JSON.stringify(fresh.basis?.[k] || {}) !== JSON.stringify(basis || {})) return true;
          if (!snapshot.projects || !k.startsWith("records/") || !basis)
            return JSON.stringify(fresh.json[k]) !== JSON.stringify(snapshot.json[k]);
          return !fresh.json[k];
        })
      )
        throw Error("Данные изменились. Обновите выбор.");
      if (snapshot.projects) for (const k of keys) {
        const edit = edits.get(k);
        if (edit && k.startsWith("records/")) edit.value = {...fresh.json[k],...edit.value};
      }
    }
    await core.batch(
      id,
      changes.map((c) => ({ ...c, basis: snapshot.basis?.[c.key] || {} })),
      () => {
        if (!active || host() !== session || !builtIn(id)) throw Error("Профиль изменился");
      },
    );
    if (!active || host() !== session) return;
    const keys = changes.map((c) => c.key);
    changed([id], { [id]: keys });
    host().statisticsChanged(id, keys);
    await host().refreshData(id, keys);
    refresh();
  }
  function form(title, body, save, submit = "Сохранить") {
    dialog?.close();
    const el = (dialog = document.createElement("dialog"));
    el.className = "hub-dialog mw-dialog";
    el.setAttribute("aria-label", title);
    el.innerHTML = `<form><h2 class="hub-dialog__title">${esc(title)}</h2>${body}<p role="alert"></p>
      <div class="hub-dialog__actions"><button type="button" class="hub-btn" data-cancel>Отмена</button><button class="hub-btn hub-btn--primary">${submit}</button></div></form>`;
    document.body.append(el);
    el.onclose = () => {
      el.remove();
      if (dialog === el) dialog = null;
    };
    el.querySelector("[data-cancel]").onclick = () => el.close();
    el.onsubmit = async (e) => {
      e.preventDefault();
      if (busy || !active) return;
      busy = true;
      try {
        await save(new FormData(e.target));
        el.close();
      } catch (err) {
        el.querySelector("[role=alert]").textContent = err.message;
      } finally {
        busy = false;
      }
    };
    el.showModal();
    return el;
  }
  function editor() {
    const device = key();
    let draft = structuredClone(config),
      drag;
    const dlg = form(
      "Настроить главную",
      note(isPhone() ? "Раскладка телефона" : "Раскладка компьютера") +
        '<div class="mw-preview"></div><div class="mw-catalog"></div>' +
        btn("reset", "Стандартная компоновка"),
      async () => {
        if (draft.every((c) => c.hidden)) throw Error("Выберите хотя бы один виджет");
        if (!(await state.setLocal(device, draft))) throw Error("Не удалось сохранить");
      },
    );
    const list = dlg.querySelector(".mw-catalog");
    function move(i, j) {
      if (j >= 0 && j < draft.length) {
        draft.splice(j, 0, draft.splice(i, 1)[0]);
        draw();
      }
    }
    function draw() {
      const name = (c) => esc(c.id === lists ? "Задачи на день" : catalog.find((a) => a.key === c.id)?.name);
      const visible = draft.filter((c) => !c.hidden);
      const above = visible.filter((c) => c.pinned);
      dlg
        .querySelector(".mw-preview")
        .toggleAttribute("data-pair", above.length === 2 && above.every((c) => c.size === "11"));
      dlg.querySelector(".mw-preview").innerHTML = [true, false]
        .map((pin) =>
          visible
            .filter((c) => !!c.pinned === pin)
            .map((c) => `<span data-size="${c.size}" data-pin="${pin}">${name(c)}</span>`)
            .join(""),
        )
        .join("<b>С раскрытием</b>");
      list.innerHTML = draft
        .map(
          (c, i) => `<div class="mw-row" draggable="true" data-index="${i}">
        <label>⠿ <input type="checkbox" data-show ${c.hidden ? "" : "checked"}> ${name(c)}</label>
        <select aria-label="Размер — ${name(c)}">${options(sizes, c.size)}</select>
        <label><input type="checkbox" data-pin ${c.pinned ? "checked" : ""}> На виду</label>
        ${btn("up", "↑", i, "Выше")}${btn("down", "↓", i, "Ниже")}</div>`,
        )
        .join("");
    }
    const index = (e) => Number(e.target.closest("[data-index]")?.dataset.index);
    list.onchange = (e) => {
      const c = draft[index(e)],
        t = e.target;
      if (t.matches("select")) c.size = t.value;
      else if (t.hasAttribute("data-pin")) c.pinned = t.checked;
      else c.hidden = !t.checked;
      draw();
    };
    list.ondragstart = (e) => {
      drag = index(e);
      e.dataTransfer.setData("text/plain", String(drag));
    };
    list.ondragover = (e) => e.preventDefault();
    list.ondrop = (e) => {
      e.preventDefault();
      if (Number.isInteger(drag)) move(drag, index(e));
    };
    dlg.onclick = (e) => {
      const act = e.target.dataset.widget,
        i = index(e);
      if (act === "reset") {
        draft = initial();
        draw();
      }
      if (act === "up" || act === "down") move(i, i + (act === "up" ? -1 : 1));
    };
    draw();
  }
  // A bulk move overrides the stored list until an individual edit changes placementRevision.
  function tasks() {
    const db = data[lists]?.json || {};
    if (data[lists]?.tasks) return data[lists].tasks;
    const rows = values(db, "records")
      .filter((r) => db["records/" + r.id] === r && Object.hasOwn(names, r.list) && !r.private && !r.hidden && !r.conflict)
      .map((raw) => {
        const p = db.organization?.placements?.[raw.id];
        const r =
          p && (p.recordRevision ?? null) === (raw.placementRevision ?? null)
            ? {
                ...raw,
                list: p.list,
                sectionId: p.sectionId,
                completedAt: p.completedAt,
                completedFrom: p.completedFrom,
              }
            : { ...raw };
        const link = r.projectStep,
          step = link && db["project-steps/" + link.projectId + "/" + link.stepId];
        if (step && !step.deleted) {
          if (step.completed) {
            r.completedAt = step.completedAt;
            r.list = "done";
          } else if (r.list === "done") { r.list = r.completedFrom?.list || "backlog"; r.completedAt = null; }
        }
        return r;
      });
    rows.sort((a, b) => (a.planOrder || 0) - (b.planOrder || 0));
    if (data[lists]) data[lists].tasks = rows;
    return rows;
  }
  function change(r, patch) {
    return { key: "records/" + r.id, value: { ...r, ...patch, placementRevision: uuid() } };
  }
  function taskForm(r) {
    const snapshot = data[lists];
    form(
      r ? "Изменить задачу" : "Новая задача",
      input("text", "Задача", r?.text, "text", "required maxlength=500") +
        input("date", "День", r?.planDate || date, "date", "required") +
        select("priority", "Приоритет", priority, r?.priority || 0),
      (f) => {
        const text = f.get("text").trim();
        if (!text) throw Error("Введите задачу");
        return write(
          lists,
          [
            change(
              r || {
                id: uuid(),
                created: new Date().toISOString(),
                list: "backlog",
                tags: [],
                planOrder: Date.now(),
              },
              { text, planDate: f.get("date"), priority: Number(f.get("priority")) },
            ),
          ],
          snapshot,
        );
      },
    );
  }
  function backlog() {
    const snapshot = data[lists], targetDay = date, all = tasks();
    // tasks() resolves bulk moves and the current state of linked project steps.
    // Keep other lists out of both the picker and its submit handler.
    const rows = all.filter(r => r.list === "backlog" && r.planDate !== targetDay &&
      !r.purging && !r.purged && !r.deletedAt && !r.archived && !r.completedAt);
    const groups = snapshot.json.organization?.sections;
    const sections = new Map((Array.isArray(groups) ? groups : [])
      .filter(s => s?.list === "backlog" && s.id && s.name).map(s => [s.id, s.name]));
    const linked = new Set(rows.map(r => r.projectStep?.projectId));
    const projects = new Map(all.filter(r => r.list === "projects" && linked.has(r.id)).map(r => [r.id, r.text]));
    const normalize = value => String(value || "").toLowerCase().replaceAll("ё", "е");
    const title = r => r.text || r.attachments?.[0]?.name || "Без названия";
    const selected = new Set();
    const dlg = form(
      "Добавить из бэклога",
      input("q", "Поиск в бэклоге", "", "search") +
        row(
          (sections.size ? select("section", "Подраздел", { "": "Все", ...Object.fromEntries(sections) }, "") : "") +
          (projects.size ? select("project", "Проект", { "": "Все", ...Object.fromEntries(projects) }, "") : "") +
          select("priority", "Приоритет", { "": "Все", ...priority }, ""),
        ) +
        '<div class="mw-choices"></div><small data-empty></small>' +
        '<button type="button" class="hub-btn hub-btn--quiet" data-more-tasks>Показать ещё</button>',
      () => {
        if (!selected.size) throw Error("Выберите задачи");
        const start = Date.now();
        return write(lists, [...selected].map((i, n) =>
          change(rows[i], { planDate: targetDay, planOrder: start + n })), snapshot);
      },
      "Добавить",
    );
    const controls = dlg.querySelector("form").elements;
    const choices = dlg.querySelector(".mw-choices"), empty = dlg.querySelector("[data-empty]");
    const more = dlg.querySelector("[data-more-tasks]"), submit = dlg.querySelector(".hub-btn--primary");
    const pageSize = 50;
    let matches, offset;
    function updateCount() {
      submit.disabled = selected.size === 0;
      submit.textContent = selected.size ? "Добавить · " + selected.size : "Добавить";
    }
    function appendPage() {
      const page = matches.slice(offset, offset + pageSize);
      offset += page.length;
      choices.insertAdjacentHTML("beforeend", page.map(i => {
        const r = rows[i];
        const info = [sections.get(r.sectionId), projects.get(r.projectStep?.projectId), priority[r.priority || 0], r.planDate];
        return `<label><input type="checkbox" name="task" value="${i}"${selected.has(i) ? " checked" : ""}> ${esc(title(r))} ${note(info.filter(Boolean).join(" · "))}</label>`;
      }).join(""));
      more.hidden = offset >= matches.length;
    }
    function filter() {
      const q = normalize(controls.q.value.trim());
      const section = controls.section?.value, project = controls.project?.value, level = controls.priority.value;
      matches = [];
      rows.forEach((r, i) => {
        if (section && r.sectionId !== section) return;
        if (project && r.projectStep?.projectId !== project) return;
        if (level && String(r.priority || 0) !== level) return;
        if (!q || normalize(title(r)).includes(q)) matches.push(i);
      });
      offset = 0;
      choices.replaceChildren();
      empty.hidden = !!matches.length;
      empty.textContent = rows.length ? "Нет подходящих задач" : "В бэклоге нет задач для добавления на этот день";
      appendPage();
    }
    more.onclick = () => {
      const first = choices.children.length;
      appendPage();
      choices.children[first]?.querySelector("input")?.focus();
    };
    dlg.oninput = ({target}) => {
      if (target.name !== "task") return filter();
      const index = Number(target.value);
      if (target.checked) selected.add(index);
      else selected.delete(index);
      updateCount();
    };
    filter();
    updateCount();
  }
  function taskView(size) {
    const all = tasks(),
      plan = all.filter((r) => r.planDate === date),
      done = plan.filter((r) => r.list === "done").length;
    const projectNames = new Map(all.filter((p) => p.list === "projects").map((p) => [p.id, p.text]));
    const project = (r) => projectNames.get(r.projectStep?.projectId);
    const long = ["22", "full"].includes(size);
    const line = (r) =>
      row(
        btn("done", r.list === "done" ? "☑︎" : "☐", r.id, "Изменить статус задачи " + r.text) +
          `<span>${esc(r.text)}${note([priority[r.priority || 0], project(r) || names[r.list]].join(" · "))}</span>` +
          (builtIn("chronos") && r.list !== "done" ? btn("play", "▶︎", r.id, "Запустить Хронос") : "") +
          '<div class="mw-actions">' +
          btn("task", "✎", r.id, "Изменить или перенести") +
          (plan.length > 1 ? btn("earlier", "↑", r.id, "Выше") + btn("later", "↓", r.id, "Ниже") : "") +
          btn("remove", "↩︎", r.id, r.list === "done" ? "Убрать из плана" : "Вернуть в бэклог") +
          "</div>",
      );
    const overdue = (label) =>
      all.filter(
        (r) =>
          r.list !== "done" && r.planDate && r.planDate < today && (r.planDate === shiftDay(today, -1)) === label,
      );
    return (
      row(
        `<strong>${date === today ? "Сегодня" : esc(date)} · ${done} из ${plan.length}</strong>` +
          `<input type="date" aria-label="День плана" value="${esc(date)}" data-plan>` +
          btn("lists", "Списки"),
      ) +
      progress(done, plan.length) +
      (long
        ? '<input type="search" class="hub-input" placeholder="Поиск в плане" aria-label="Поиск в плане" data-filter>'
        : "") +
      (size === "11" ? "" : '<div class="mw-list">' + plan.map(line).join("") + "</div>") +
      row(btn("backlog", "+ Из бэклога", "", "Добавить из бэклога") + btn("new", "+ Задача")) +
      (date === today
        ? [true, false]
            .map((flag) => {
              const pending = overdue(flag);
              return pending.length
                ? `<details><summary>${flag ? "Не завершено вчера" : "Более ранние"} · ${pending.length}</summary>${pending.map((r) => row("<span>" + esc(r.text) + "</span>" + btn("carry", "Сегодня", r.id) + btn("remove", "↩︎", r.id, "В бэклог"))).join("")}</details>`
                : "";
            })
            .join("")
        : "")
    );
  }
  function projectProgress(db,p) {
    const steps=values(db,"project-steps").filter(s=>s.projectId===p.id).sort((a,b)=>a.order-b.order);
    if (p.nextStep && !db["project-steps/"+p.id+"/first"]) steps.unshift({id:"first",text:p.nextStep});
    return {next:steps.find(s=>!s.completed && s.text),done:steps.filter(s=>s.completed).length,total:steps.length};
  }
  function projects() {
    const db = data[lists].json,
      all = tasks();
    return (
      all
        .filter((r) => r.list === "projects")
        .map((p) => {
          const {next,done,total} = data[lists].projects?.[p.id] ?? projectProgress(db,p);
          return (
            "<strong>" +
            esc(p.text) +
            "</strong>" +
            progress(done,total) +
            (next
              ? row(
                  "<span>" +
                    esc(next.text) +
                    "</span>" +
                    btn("step", "+ В план", JSON.stringify([p.id, next.id, next.text])),
                )
              : note("Нет открытых шагов"))
          );
        })
        .join("") || note("Нет активных проектов")
    );
  }
  function calendar(size) {
    const {occurrences,days} = data.calendar;
    const week = calendarDays();
    if (days && !week.every(d => days.includes(d))) return note("Загружаем неделю…");
    const all = values(data.calendar.json, "events");
    const events = (d) =>
      all
        .filter((e) => occurrences ? occurrences["events/"+e.id]?.includes(d) : window.HubCalendar.occursOn(e, d))
        .sort((a, b) => (a.time || "99").localeCompare(b.time || "99"));
    const day = events(date),
      now = Date.now();
    const future = day.filter((e) => date !== today || !e.time || +new Date(date + "T" + e.time) >= now);
    const next = future.find((e) => e.time);
    const line = (e) => btn("event", (e.time || "Весь день") + " · " + e.title, e.id);
    return (
      row(
        btn("prev", "‹", "", "Предыдущий день") +
          btn("today", date === today ? "Сегодня" : date) +
          btn("next", "›", "", "Следующий день"),
      ) +
      (size === "11"
        ? ""
        : '<div class="mw-week">' +
          week
            .map(
              (d, i) =>
                `<button data-widget="date" value="${d}" aria-pressed="${d === date}">${["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"][i]}<br>${Number(d.slice(-2))}${events(d).length ? "•" : ""}</button>`,
            )
            .join("") +
          "</div>") +
      note((date === today ? hm(now) + " · " : "") + "Осталось событий · " + future.length) +
      (next && date === today
        ? note("Через " + Math.ceil((+new Date(date + "T" + next.time) - now) / 60000) + " мин · " + next.title)
        : "") +
      ((size === "11" ? future.slice(0, 1) : day).map(line).join("") || note("Нет событий")) +
      btn("event", "+ Событие")
    );
  }
  function eventForm(id) {
    const snapshot = data.calendar,
      e = snapshot.json["events/" + id];
    if (e?.repeat || e?.reminder || e?.sourceApp) return openApp("calendar", { open: "event", id, date }, "app.open");
    form(
      e ? "Изменить событие" : "Новое событие",
      input("title", "Название", e?.title, "text", "required maxlength=180") +
        input("date", "Дата", e?.date || date, "date", "required") +
        row(input("time", "Начало", e?.time, "time") + input("endTime", "Окончание", e?.endTime, "time")),
      (f) => {
        const normalized = window.HubCalendar.normalize({ ...e, ...Object.fromEntries(f) });
        const value = {
          ...e,
          ...normalized,
          id: e?.id || uuid(),
          created: e?.created || Date.now(),
          revised: uuid(),
        };
        return write("calendar", [{ key: "events/" + value.id, value }], snapshot);
      },
    );
  }
  function clockInfo() {
    const { settings, records, blocks } = data.clock,
      M = window.HubStatisticsModel;
    const categories = new Map([
      [M.unassigned, "Без категории"],
      ["blocks", "Учебные блоки"],
      ...blocks.map((b) => [b.id, b.name]),
    ]);
    for (const [k, v] of Object.entries(settings)) if (k.startsWith("categories/")) categories.set(k.slice(11), v);
    const category = M.activityCategories(records, categories, (k) => settings[k]);
    const label = (r) => categories.get(category(M.activityName(r.name)));
    const totals = new Map();
    const summary = homeTotals(records,today);
    if (summary) {
      for (const [name,ms] of summary.today) {
        const categoryName = label({name});
        totals.set(categoryName,(totals.get(categoryName)||0)+ms);
      }
      return {categories,records,label,totals,total:summary.total,yesterday:summary.yesterday};
    }
    const start = (d) => +new Date(d + "T00:00");
    let total = 0,
      yesterday = 0;
    for (const { record, start: a, end: b } of M.intervals(records, start(today), start(shiftDay(today, 1)))) {
      total += b - a;
      totals.set(label(record), (totals.get(label(record)) || 0) + b - a);
    }
    for (const { start: a, end: b } of M.intervals(records, start(shiftDay(today, -1)), start(today)))
      yesterday += b - a;
    return { categories, records, label, totals, total, yesterday };
  }
  function clockView(size, stats) {
    const { records, label, totals, total, yesterday } = clockInfo();
    const current = records.find((r) => r.endedAt === null);
    const large = size !== "11";
    const recent = records
      .filter((r) => r.endedAt)
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, large ? 5 : 2);
    return (
      (stats
        ? note(
            "Выполнено задач · " +
              tasks().filter(
                (r) => r.list === "done" && r.completedAt && dayDate(new Date(r.completedAt)) === today,
              ).length,
          )
        : current
          ? row(
              `<strong class="mw-clock" data-since="${Number(current.startedAt)}"></strong>` +
                btn("stop", "Завершить", current.id),
            ) +
            note(hm(current.startedAt) + " · " + label(current)) +
            (current.taskId
              ? note("Задача · " + (tasks().find((t) => t.id === current.taskId)?.text || current.name))
              : "")
          : btn("start", "Начать занятие")) +
      note("Сегодня · " + minute(total)) +
      (large && yesterday ? note("Вчера · " + minute(yesterday)) : "") +
      (large || stats || !current
        ? [...totals].map(([n, t]) => note(n + " · " + minute(t)) + progress(t, total)).join("")
        : "") +
      (!stats && (large || !current)
        ? recent.map((r) => row(btn("recent", r.name, r.name) + note(minute(r.endedAt - r.startedAt)))).join("")
        : "")
    );
  }
  function tick(periodic = false) {
    const el = box.querySelector("[data-since]");
    if (el) {
      const seconds = Math.max(0, Math.floor((Date.now() - Number(el.dataset.since)) / 1000));
      el.textContent = [Math.floor(seconds / 3600), Math.floor((seconds / 60) % 60), seconds % 60]
        .map((n) => String(n).padStart(2, "0"))
        .join(":");
    }
    if (periodic && new Date().getSeconds() === 0) {
      updateHeader("calendar");
      if (data.challenges?.progress?.length) { invalidate("challenges"); refresh(); }
      else updateHeader("challenges");
      if (new Date().getHours() === 4 && new Date().getMinutes() === 0) invalidate("repetition");
      for (const id of ["clock","calendar","challenges"]) repaint.add(id);
      paint(false);
    }
  }
  function start(name, category, taskId) {
    if (!builtIn("chronos")) throw Error("Хронос недоступен");
    const frame = host().ensure("chronos"),
      event = "chronos.today-start",
      value = { name: name.trim().slice(0, 180), category, taskId };
    if (!value.name) throw Error("Укажите занятие");
    if (frame.loaded) host().post("chronos", event, value);
    else frame.pendingAction = { event, value };
  }
  function challenges() {
    const db = data.challenges.json;
    const sections = data.challenges.sections ?? feed(values(db,"attempts"),[...values(db,"entries"),...values(db,"checkins")]);
    return Object.entries(sections).map(([id,items]) => items.length ?
      row(btn("challengeGroup",groups[id]+" · "+(data.challenges.counts?.[id] ?? items.length),id)) +
      items.slice(0,4).map(({a,summary:s}) => row("<span>"+esc(a.snapshot.title)+"</span>"+
        (id==="finish"?btn("challenge","Итог",a.id):btn("mark",s.action[0]==="done"?"Отметить":s.action[1],a.id)))+
        note(s.label+(s.info?" · "+s.info:""))+progress(s.percent,100)).join("") : "").join("") || note("Нет активных челленджей");
  }
  function mark(id) {
    const snapshot = data.challenges,
      a = snapshot.json["attempts/" + id],
      t = a.snapshot;
    const date = range(a)[1],
      sum = t.trackingType === "sum",
      continuous = t.trackingType === "continuous";
    const item = sum ? uuid() : date,
      k = (sum ? "entries/" : "checkins/") + id + "/" + item;
    form(
      t.title,
      (continuous
        ? note("Зафиксировать нарушение за сегодня?")
        : sum
          ? ""
          : select("status", "Сегодня", { done: "Выполнено", miss: "Пропуск" }, snapshot.json[k]?.status)) +
        (t.target
          ? input(
              "value",
              (sum?"Сколько добавить":"Всего за день")+" · "+t.unit,
              snapshot.json[k]?.value,
              "number",
              "required step=0.000001 min=" + (sum ? "0.000001" : "0"),
            )
          : ""),
      (f) =>
        write(
          "challenges",
          [
            {
              key: k,
              value: {
                id: item,
                attemptId: id,
                date,
                status: continuous ? "miss" : f.get("status") || "done",
                value: t.target ? Number(f.get("value")) : null,
                updatedAt: Date.now(),
              },
            },
          ],
          snapshot,
        ),
    );
  }
  function content(id, size) {
    const limit = { 11: 2, 21: 4, 12: 6, 22: 10, full: 16 }[size];
    if (id === "my-day")
      return (
        myDay
          .goals()
          .slice(0, limit)
          .map((g) =>
            row(
              btn("goal", g.status === "yes" ? "☑︎" : "☐", g.id, "Отметить " + g.title) +
                "<span>" +
                esc(g.title) +
                "</span>",
            ),
          )
          .join("") + btn("review", "Итоги дня")
      );
    if (id === "inbox")
      return state
        .visibleItems()
        .slice(-limit)
        .reverse()
        .map((i) =>
          row(
            "<span>" +
              esc((i.text || i.attachments?.[0]?.name || "Файл").slice(0, 90)) +
              "</span>" +
              (size !== "11" && builtIn(lists) ? btn("capture", "В бэклог", i.id) : ""),
          ),
        )
        .join("");
    const source = id === "hub:projects" ? lists : id;
    if (!builtIn(source)) return "";
    const db = data[["chronos", "statistics"].includes(id) ? "clock" : source];
    if (db?.failed) return btn("retry", "Повторить загрузку");
    if (!db) return "";
    switch (id) {
      case lists:
        return taskView(size);
      case "hub:projects":
        return projects();
      case "calendar":
        return calendar(size);
      case "chronos":
      case "statistics":
        return clockView(size, id === "statistics");
      case "challenges":
        return challenges();
      case "repetition": {
        if (db.review) {
          const {answers,correct} = db.review;
          return note("Ответов сегодня · " + answers + (answers ? " · Помню " + Math.round(100 * correct / answers) + "%" : ""));
        }
        const log = db.json["localstorage/tb-log"] || [];
        const answers = log.filter((e) => e?.[0] === Date.parse(today) / 86400000 && [0, 1].includes(e[2]));
        return note(
          "Ответов сегодня · " +
            answers.length +
            (answers.length
              ? " · Помню " + Math.round((100 * answers.reduce((n, e) => n + e[2], 0)) / answers.length) + "%"
              : ""),
        );
      }
      case "knowledge":
      case "books": {
        const knowledge = id === "knowledge";
        const rows = values(db.json, knowledge ? "notes" : "books")
          .filter((x) => knowledge || (!x.hidden && x.status === "reading"))
          .sort((a, b) => b.updatedAt - a.updatedAt);
        return (
          (knowledge
            ? '<input type="search" class="hub-input" placeholder="Поиск заметок" aria-label="Поиск заметок" data-filter>' +
              btn("note", "+ Заметка")
            : "") +
          '<div class="mw-list">' +
          rows
            .slice(0, limit)
            .map((x) =>
              row(
                btn(
                  knowledge ? "knowledge" : "books",
                  (x.title || "Без названия") + (!knowledge && x.progress ? " · " + x.progress + " стр." : ""),
                  x.id,
                ),
              ),
            )
            .join("") +
          "</div>"
        );
      }
    }
    return "";
  }
  function paint(force = true) {
    if (!active || simple) return;
    for (const card of box.querySelectorAll("article[data-card]")) {
      const id = card.dataset.card,
        c = config.find((x) => x.id === id);
      if (!c) continue;
      if (card.dataset.size !== c.size) card.dataset.size = c.size;
      card.toggleAttribute("data-pinned", !!c.pinned);
      let body = card.querySelector(".mw-body");
      if (card.hidden) {
        if (body && sources(id).some(source => repaint.has(source))) delete body._size;
        continue;
      }
      if (!body) {
        body = document.createElement("div");
        body.className = "mw-body";
        card.lastElementChild.before(body);
      }
      const deps = sources(id);
      if (!force && body._size === c.size && deps.length && !deps.some(source => repaint.has(source))) continue;
      body._size = c.size;
      let html;
      try {
        html = content(id, c.size);
      } catch {
        html = btn("retry", "Не удалось загрузить. Повторить");
      }
      if (body._markup !== html && !body.querySelector("input:focus")) {
        const focused = body.contains(document.activeElement) ? document.activeElement : null;
        const top = body.scrollTop;
        body.innerHTML = html;
        body._markup = html;
        body.scrollTop = top;
        if (focused?.dataset.widget) {
          const buttons = Array.from(body.querySelectorAll("button"));
          buttons
            .find((b) => b.dataset.widget === focused.dataset.widget && b.value === focused.value)
            ?.focus({ preventScroll: true });
        }
      }
    }
    repaint.clear();
    tick();
  }
  function restore() {
    // When leaving an app, Today still owns its layout and scroll position.
    // A read that finished during pause must update its header first.
    if (!mounted || repaint.size || dayDate() !== today) return false;
    resume(false);
    tick();
    refresh();
    return true;
  }
  function mount() {
    const first = !mounted;
    mounted = true;
    resume();
    for (const id of repaint) updateHeader(id);
    if (!simple && !box.querySelector(".mw-tools"))
      box.insertAdjacentHTML("beforeend", '<div class="mw-tools">' + btn("edit", "Настроить главную") + "</div>");
    paint(false);
    repaint.clear();
    // Display the encrypted card summaries before issuing widget reads.
    if (first) {
      const session = epoch;
      firstPaint = requestAnimationFrame(() => {
        firstPaint = undefined;
        if (session === epoch && active) {
          clearTimeout(refreshTimer);
          refreshTimer = setTimeout(refresh, 60);
        }
      });
    } else if (firstPaint === undefined) refresh();
  }
  async function act(action, id) {
    const all = ["task", "done", "earlier", "later", "remove", "carry", "step", "play"].includes(action)
      ? tasks()
      : [];
    const r = all.find((x) => x.id === id);
    switch (action) {
      case "lists":
        return openApp(lists);
      case "edit":
        return editor();
      case "retry":
        for (const [source, value] of Object.entries(data)) if (value.failed) dirty.set(source,null);
        return refresh();
      case "new":
        return taskForm();
      case "task":
        return taskForm(r);
      case "backlog":
        return backlog();
      case "done": {
        const done = r.list !== "done",
          stamp = done ? new Date().toISOString() : null;
        const changes = [
          change(
            r,
            done
              ? {
                  list: "done",
                  sectionId: null,
                  completedAt: stamp,
                  completedFrom: { list: r.list, sectionId: r.sectionId },
                }
              : {
                  list: r.completedFrom?.list || "backlog",
                  sectionId: r.completedFrom?.sectionId,
                  completedAt: null,
                  completedFrom: null,
                },
          ),
        ];
        if (r.projectStep) {
          const key = "project-steps/" + r.projectStep.projectId + "/" + r.projectStep.stepId,
            step = data[lists].json[key];
          if (step && !step.deleted)
            changes.push({ key, value: { ...step, completed: done, completedAt: stamp } });
        }
        return write(lists, changes);
      }
      case "earlier":
      case "later": {
        const plan = all.filter((x) => x.planDate === date),
          i = plan.indexOf(r),
          j = i + (action === "earlier" ? -1 : 1);
        if (!plan[j]) return;
        [plan[i], plan[j]] = [plan[j], plan[i]];
        return write(
          lists,
          plan.map((x, n) => change(x, { planOrder: n + 1 })),
        );
      }
      case "remove":
      case "carry":
        return write(lists, [
          change(
            r,
            action === "carry"
              ? { planDate: today }
              : {
                  planDate: null,
                  ...(r.list === "done"
                    ? {}
                    : { list: "backlog", sectionId: r.list === "backlog" ? r.sectionId : null }),
                },
          ),
        ]);
      case "step": {
        const [projectId, stepId, text] = JSON.parse(id);
        const existing = all.find(
          (x) => x.projectStep?.projectId === projectId && x.projectStep.stepId === stepId,
        );
        const key = "project-steps/" + projectId + "/" + stepId;
        const taskId = "project-step-" + projectId + "-" + stepId;
        if (
          !existing &&
          (data[lists].json["records/" + taskId] ||
            state.items.some((i) => i.id === taskId) ||
            state.trashItems.some((i) => i.id === taskId) ||
            state.deliveries.some((d) => d.item.id === taskId))
        )
          throw Error("Шаг уже в Корзине, в доставке или в мусоре");
        const changes = [
          change(
            existing || {
              id: taskId,
              created: new Date().toISOString(),
              text,
              list: "backlog",
              tags: [],
              projectStep: { projectId, stepId },
            },
            { planDate: date },
          ),
        ];
        const step = data[lists].json[key] || { id: stepId, projectId, text, order: 0, completed: false };
        changes.push({ key, value: { ...step, linkedTaskId: changes[0].value.id } });
        await write(lists, changes);
        toast("Шаг добавлен в план");
        return;
      }
      case "prev":
      case "next":
      case "today":
      case "date":
        selectDay(action === "today" ? today : action === "date" ? id : shiftDay(date, action === "prev" ? -1 : 1));
        return;
      case "event":
        return eventForm(id);
      case "goal":
        return myDay.toggleGoal(id);
      case "review":
        return myDay.open("review");
      case "capture":
        return transfer(state.visibleItems().find((i) => i.id === id));
      case "stop":
        return host().stopChronosTimer(id);
      case "start": {
        const dlg = form(
          "Начать занятие",
          input("name", "Занятие", "", "text", "required maxlength=180") +
            (builtIn("statistics")
              ? select("category", "Категория", {
                  "": "По названию",
                  ...Object.fromEntries(clockInfo().categories),
                })
              : ""),
          (f) => start(f.get("name"), f.get("category")),
          "Старт",
        );
        let index;
        const lookup = core.activitySuggestions || (query => {
          index ??= core.dump("chronos").then(({json}) => window.HubActivitySuggestions.index(
            values(json,"records"),json["settings/pinned"] || []));
          return index.then(find => find(query));
        });
        const hints = window.HubActivitySuggestions.bind(dlg.querySelector('[name="name"]'), lookup);
        const changed = ({detail}) => { if (detail.ns === "chronos") { index = null; hints.close(); } };
        window.addEventListener("hub-records-written",changed);
        dlg.addEventListener("close",() => {
          window.removeEventListener("hub-records-written",changed);
          hints.dispose();
        },{once:true});
        return dlg;
      }
      case "play":
        return start(r.text, null, r.id);
      case "recent":
        return start(id);
      case "challengeGroup":
        return openApp("challenges",{open:id},"app.open");
      case "challenge":
        return openApp("challenges",{open:"feed",id},"app.open");
      case "mark":
        return mark(id);
      case "knowledge":
      case "books":
        return openApp(action, { open: action === "books" ? "book" : "note", id }, "app.open");
      case "note":
        return form(
          "Новая заметка",
          '<textarea class="hub-input" name="body" aria-label="Текст" required></textarea>',
          async (f) => {
            const session = host();
            const text = f.get("body").trim();
            if (!text) throw Error("Введите текст");
            const keys = await importNote(uuid(), { text }, [], {
              active: () => {
                if (!active || session !== host() || !builtIn("knowledge")) throw Error("Недоступно");
              },
            });
            if (!active || session !== host()) return;
            host().knowledgeChanged(keys);
            await host().refreshData("knowledge", keys);
            refresh();
          },
        );
    }
  }
  box.addEventListener("click", async (e) => {
    const button = e.target.closest("[data-widget]");
    if (!button || !active || busy) return;
    busy = true;
    try {
      await act(button.dataset.widget, button.value);
    } catch (err) {
      error(err);
    } finally {
      busy = false;
    }
  });
  box.addEventListener("change", (e) => {
    if (active && e.target.matches("[data-plan]") && window.HubCalendar.validDate(e.target.value)) {
      e.target.blur();
      selectDay(e.target.value);
    }
  });
  box.addEventListener("input", (e) => {
    if (!active || !e.target.matches("[data-filter]")) return;
    const list = e.target.parentNode.querySelector(".mw-list"),
      q = e.target.value.trim().toLowerCase();
    if (e.target.closest('[data-card="knowledge"]')) {
      clearTimeout(searchTimer);
      const version = epoch;
      searchTimer = setTimeout(async () => {
        try {
          const notes = q ? await visibleNotes(true,null,q) : Object.entries(data.knowledge.json);
          if (!active || epoch !== version || !list.isConnected || q !== e.target.value.trim().toLowerCase()) return;
          const matches = [];
          for (const [,n] of notes) {
            if ((n.title + " " + n.body).toLowerCase().includes(q)) matches.push(row(btn("knowledge", n.title || "Без названия", n.id)));
            if (matches.length === 30) break;
          }
          list.innerHTML = matches.join("");
        } catch { if (active && epoch === version) list.textContent = "Не удалось загрузить заметки"; }
      }, 120);
    } else for (const item of list.children) item.hidden = !item.textContent.toLowerCase().includes(q);
  });
  return { prepare, classic, mount, pause, resume, restore, invalidate, reset };
}
