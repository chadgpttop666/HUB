"use strict";

(() => {
  const prefix = "occasions/";
  const kinds = { birthday: "День рождения", anniversary: "Годовщина", holiday: "Праздник", other: "Другое" };
  const idPattern = /^[a-zA-Z0-9_-]{1,90}$/;
  const months = new Intl.DateTimeFormat("ru", { month: "long" });
  const resultDate = (year, month, day) => String(year).padStart(4, "0") + "-" + pad(month) + "-" + pad(day);
  function actual(row, year) {
    if (row.year && (row.year > year || row.repeat === "once" && row.year !== year)) return null;
    const date = resultDate(year, row.month, row.day);
    if (iso(parseIso(date)).padStart(10, "0") === date) return date;
    if (row.month === 2 && row.day === 29 && row.repeat === "yearly") {
      return row.leap === "mar1" ? resultDate(year, 3, 1) : resultDate(year, 2, 28);
    }
    return null;
  }

  function normalize(value) {
    const { id, title, kind, day, month, year, repeat, leap, note, time, offsets } = value;
    if (!idPattern.test(id) || typeof title !== "string" || !title.trim() || title.length > 180 || !Object.hasOwn(kinds, kind)
      || !Number.isInteger(day) || !Number.isInteger(month) || (year !== null && (!Number.isInteger(year) || year < 1 || year > 9999))
      || !["once", "yearly"].includes(repeat) || (repeat === "once" && !year)) throw Error("Проверьте название, дату и год");
    const reference = resultDate(year ?? 2000, month, day);
    if (iso(parseIso(reference)).padStart(10, "0") !== reference && !(repeat === "yearly" && month === 2 && day === 29)) throw Error("Такой даты нет в календаре");
    if (!validTime(time) || !Array.isArray(offsets) || offsets.length > 10 || offsets.some(x => !Number.isInteger(x) || x < 0 || x > 366)) {
      throw Error("Укажите до десяти интервалов от 0 до 366 дней и время уведомления");
    }
    return { v: 1, id, title: title.trim(), kind, day, month, year, repeat, leap: leap === "mar1" ? leap : "feb28",
      note: typeof note === "string" ? note.slice(0, 4000) : "", time, offsets: [...new Set(offsets)].sort((a, b) => a - b) };
  }

  function nextDate(row, first) {
    if (row.repeat === "once") return actual(row, row.year);
    const year = Math.max(Number(first.slice(0, 4)), row.year || 1);
    const date = actual(row, year);
    return date && date >= first ? date : actual(row, year + 1);
  }

  const stored = () => [...records.values()];
  const onDate = date => stored().filter(row => actual(row, Number(date.slice(0, 4))) === date);
  const upcoming = (first = today()) => stored().map(row => ({ row, date: nextDate(row, first) }))
    .filter(x => x.date).sort((a, b) => a.date.localeCompare(b.date) || a.row.title.localeCompare(b.row.title, "ru"));
  const age = (row, date) => row.kind === "birthday" && row.year && Number(date.slice(0, 4)) > row.year
    ? H.plural(Number(date.slice(0, 4)) - row.year, ["год", "года", "лет"]) : "";
  const records = new Map(), form = $("occasion-form"), dialog = $("occasion-dialog");
  const fields = form.elements, button = $("add-btn");
  let editing = null, busy = false;

  function read(key, item) {
    try {
      if (item?.v === 1 && key === prefix + item.id) records.set(item.id, normalize(item));
    } catch { /* Повреждённая запись не участвует в календаре. */ }
  }

  function renderList() {
    const query = $("occasions-search").value.trim().toLocaleLowerCase("ru");
    const kind = $("occasions-kind").value, date = today();
    const rows = upcoming(date).filter(({ row }) => (!kind || row.kind === kind) && row.title.toLocaleLowerCase("ru").includes(query));
    const future = rows.filter(entry => entry.date >= date);
    const past = rows.filter(entry => entry.date < date);
    const groups = new Map();
    for (const entry of [...future, ...past]) {
      const month = entry.date.slice(0, 7);
      if (!groups.has(month)) groups.set(month, []);
      groups.get(month).push(entry);
    }
    $("occasions-list").innerHTML = rows.length ? [...groups].map(([month, entries]) => `<section class="occasion-group">
      <h2 class="hub-section-title">${escape(cap(months.format(parseIso(month + "-01"))))} ${month.slice(0, 4)}</h2>
      <ul class="hub-list">${entries.map(({ row, date: at }) => `<li><button class="occasion-row" type="button" data-occasion-id="${row.id}">
        <time datetime="${at}">${escape(shortDate.format(parseIso(at)))}</time><span><strong>${escape(row.title)}</strong>
        <span class="hub-row__meta">${escape([kinds[row.kind], age(row, at), row.offsets.length ? "Есть напоминания" : ""].filter(Boolean).join(" · "))}</span>
        ${row.note ? `<span class="hub-row__meta">${escape(row.note)}</span>` : ""}</span></button></li>`).join("")}</ul></section>`).join("")
      : '<p class="hub-muted">Памятные даты не найдены.</p>';
  }

  function switchTab(occasions) {
    $("schedule-panel").hidden = occasions;
    $("occasions-panel").hidden = !occasions;
    $("schedule-tab").setAttribute("aria-pressed", String(!occasions));
    $("occasions-tab").setAttribute("aria-pressed", String(occasions));
    $("import-btn").hidden = occasions;
    $("today-btn").hidden = occasions;
    button.setAttribute("aria-label", occasions ? "Добавить памятную дату" : "Добавить событие");
    if (occasions) renderList();
    else render();
  }

  const message = (text, error = false) => {
    $("occasion-status").textContent = text;
    $("occasion-status").classList.toggle("hub-hint--error", error);
  };
  function updateFields() {
    fields.year.required = fields.repeat.value === "once";
    $("occasion-leap").hidden = fields.repeat.value !== "yearly" || +fields.month.value !== 2 || +fields.day.value !== 29;
  }
  async function permissions(request = "") {
    const info = await hub.calendar.permissions(request).catch(() => null);
    if (dialog.open) $("occasion-permission").hidden = !info?.supported || info.notifications;
  }
  function open(row) {
    if (dialog.open) return;
    editing = row || null;
    form.reset();
    fields.title.value = row?.title || "";
    fields.kind.value = row?.kind || "birthday";
    fields.day.value = row?.day || Number(selected.slice(8));
    fields.month.value = row?.month || Number(selected.slice(5, 7));
    fields.year.value = row?.year ?? "";
    fields.repeat.value = row?.repeat || "yearly";
    fields.leap.value = row?.leap || "feb28";
    fields.note.value = row?.note || "";
    fields.time.value = row?.time || "09:00";
    fields.offsets.value = row?.offsets.join(", ") || "";
    fields.task.value = row ? (row.kind === "birthday" ? "Купить подарок — " : "") + row.title : "";
    $("occasion-delete").hidden = $("occasion-task").hidden = $("occasion-task-field").hidden = !row;
    $("occasion-permission").hidden = true;
    message("");
    updateFields();
    dialog.showModal();
    void permissions();
  }
  async function action(run) {
    if (busy) return;
    busy = true;
    message("");
    try { await run(); }
    catch (error) { message(error.message || String(error), true); }
    finally { busy = false; }
  }

  fields.kind.innerHTML = Object.entries(kinds).map(([id, label]) => `<option value="${id}">${label}</option>`).join("");
  $("occasions-kind").innerHTML = '<option value="">Все типы</option>' + fields.kind.innerHTML;
  fields.month.innerHTML = Array.from({ length: 12 }, (_, i) => `<option value="${i + 1}">${cap(months.format(new Date(2000, i, 1)))}</option>`).join("");
  form.addEventListener("input", updateFields);
  form.onsubmit = event => {
    event.preventDefault();
    void action(async () => {
      if (editing && editing !== records.get(editing.id)) throw Error("Дата изменилась на другом устройстве. Откройте её снова");
      const offsets = fields.offsets.value.trim();
      const entry = normalize({ id: editing?.id ?? uid(), title: fields.title.value, kind: fields.kind.value, repeat: fields.repeat.value,
        year: fields.year.value ? Number(fields.year.value) : null, month: Number(fields.month.value), day: Number(fields.day.value),
        leap: fields.leap.value, offsets: offsets ? offsets.split(/[,;\s]+/).map(x => /^\d+$/.test(x) ? Number(x) : NaN) : [],
        time: fields.time.value, note: fields.note.value });
      await hub.data.set(prefix + entry.id, entry);
      records.set(entry.id, entry);
      dialog.close(); renderList(); render();
    });
  };
  $("occasion-delete").onclick = () => void action(async () => {
    if (editing !== records.get(editing?.id)) throw Error("Дата уже изменилась. Откройте её снова");
    if (!confirm("Удалить памятную дату?")) return;
    await hub.data.remove(prefix + editing.id);
    records.delete(editing.id);
    dialog.close(); renderList(); render();
  });
  $("occasion-task").onclick = () => void action(async () => {
    const task = fields.task.value.trim();
    if (!task) throw Error("Введите текст задачи");
    if (await hub.inbox.add(task)) { message("Запись отправлена в Корзину"); fields.task.value = ""; }
  });
  $("occasion-permission").onclick = () => void permissions("notifications");
  $("schedule-tab").onclick = () => switchTab(false);
  $("occasions-tab").onclick = () => switchTab(true);
  $("occasions-search").oninput = $("occasions-kind").onchange = renderList;
  button.addEventListener("click", event => {
    if ($("occasions-panel").hidden) return;
    event.stopImmediatePropagation();
    open();
  }, true);
  document.addEventListener("click", event => {
    const item = event.target.closest("[data-occasion-id]");
    if (item && records.has(item.dataset.occasionId)) open(records.get(item.dataset.occasionId));
  });
  hub.data.keys(prefix).then(keys => {
    for (const key of keys) read(key, hub.data.peek(key));
    renderList(); render();
  });
  hub.data.watch(prefix, (changes, { source }) => {
    if (source !== "external") return;
    for (const change of changes) {
      records.delete(change.key.slice(prefix.length));
      if (!change.deleted) read(change.key, change.value);
    }
    renderList(); render();
  });
  hub.apps.onOpen(action => { if (["date", "event", "today"].includes(action.open)) switchTab(false); });

  window.HubOccasions = Object.freeze({ actual, nextDate, normalize, onDate,
    next: first => upcoming(first).find(item => item.date >= first),
    badges: date => onDate(date).map(row => `<button class="hub-btn hub-btn--sm hub-btn--quiet occasion-badge" type="button" data-occasion-id="${row.id}">
      <i data-icon="calendar"></i>${escape([row.title, age(row, date)].filter(Boolean).join(" · "))}</button>`).join("") });
})();
