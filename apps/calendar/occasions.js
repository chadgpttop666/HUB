"use strict";

(() => {
  const prefix = "occasions/";
  const kinds = { birthday: "День рождения", anniversary: "Годовщина", holiday: "Праздник", other: "Другое" };
  const idPattern = /^[a-zA-Z0-9_-]{1,90}$/;
  const months = new Intl.DateTimeFormat("ru", { month: "long" });
  const presets = new Map([[0, "В день"], [1, "За день"], [3, "За 3 дня"], [7, "За 7 дней"], [30, "За 30 дней"]]);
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
    const { id, title, kind, day, month, year, repeat, leap, note, time, offsets, task } = value;
    if (!idPattern.test(id) || typeof title !== "string" || !title.trim() || title.length > 180 || !Object.hasOwn(kinds, kind)
      || !Number.isInteger(day) || !Number.isInteger(month) || (year !== null && (!Number.isInteger(year) || year < 1 || year > 9999))
      || !["once", "yearly"].includes(repeat) || (repeat === "once" && !year)) throw Error("Проверьте название, дату и год");
    const reference = resultDate(year ?? 2000, month, day);
    if (iso(parseIso(reference)).padStart(10, "0") !== reference && !(repeat === "yearly" && month === 2 && day === 29)) throw Error("Такой даты нет в календаре");
    if (!validTime(time) || !Array.isArray(offsets) || offsets.length > 10 || offsets.some(x => !Number.isInteger(x) || x < 0 || x > 366)) {
      throw Error("Укажите до десяти интервалов от 0 до 366 дней и время уведомления");
    }
    return { v: 1, id, title: title.trim(), kind, day, month, year, repeat, leap: leap === "mar1" ? leap : "feb28",
      note: typeof note === "string" ? note.slice(0, 4000) : "", time, offsets: [...new Set(offsets)].sort((a, b) => a - b),
      ...(typeof task === "string" && task.trim() ? { task: task.trim().slice(0, 400) } : {}) };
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
  const reminders = new Set();
  const taskText = row => row.task || (row.kind === "birthday" ? "Купить подарок — " : "") + row.title;
  const when = (at, first) => {
    const distance = Math.round((Date.parse(at) - Date.parse(first)) / 86400000);
    if (distance === 0) return "Сегодня";
    if (distance === 1) return "Завтра";
    return distance > 1 ? `Через ${H.plural(distance, ["день", "дня", "дней"])}` : "Прошло";
  };
  const subline = (row, at, first) => [kinds[row.kind], when(at, first), age(row, at), row.repeat === "yearly" ? "Ежегодно" : ""].filter(Boolean).join(" · ");

  function read(key, item) {
    try {
      if (item?.v === 1 && key === prefix + item.id) records.set(item.id, normalize(item));
    } catch { /* Повреждённая запись не участвует в календаре. */ }
  }

  function renderList() {
    const query = $("occasions-search").value.trim().toLocaleLowerCase("ru");
    const kind = $("occasions-kind").value, date = today();
    const all = upcoming(date);
    const nearest = all.find(entry => entry.date >= date), hero = $("occasion-nearest");
    hero.hidden = !nearest;
    if (nearest) {
      const { row, date: at } = nearest;
      hero.innerHTML = `<section class="occasion-hero" aria-label="Ближайшая дата">
        <time datetime="${at}"><strong>${Number(at.slice(8))}</strong><span>${escape(months.format(parseIso(at)))}</span></time>
        <div><p class="hub-muted">Ближайшая дата</p><button class="hub-btn hub-btn--quiet" type="button" data-occasion-id="${row.id}">${escape(row.title)}</button><p class="hub-muted">${escape(subline(row, at, date))}</p></div>
        <button class="hub-btn hub-btn--sm" type="button" data-occasion-capture="${row.id}">${H.icon("plus")} В Корзину</button></section>`;
    } else hero.replaceChildren();
    const rows = all.filter(({ row }) => (!kind || row.kind === kind) && row.title.toLocaleLowerCase("ru").includes(query));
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
        <time datetime="${at}">${Number(at.slice(8))}</time><span><strong>${escape(row.title)}</strong>
        <span class="hub-row__meta">${escape(subline(row, at, date))}</span></span>${H.icon("chevron-right")}</button></li>`).join("")}</ul></section>`).join("")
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
  function parseDate() {
    const raw = fields.date.value.trim().replace(/^(\d{2})(\d{2})(\d{4})?$/, (_, day, month, year) => [day, month, year].filter(Boolean).join("."));
    const match = fields.yearly.checked ? /^(\d{1,2})\.(\d{1,2})$/.exec(raw) : /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(raw);
    if (!match) throw Error(fields.yearly.checked ? "Введите дату в виде ДД.ММ" : "Введите дату в виде ДД.ММ.ГГГГ");
    const [, day, month, fullYear] = match;
    const year = Number(fullYear || fields.year.value) || null;
    if (!fields.yearly.checked && !year) throw Error("Введите действительный год");
    return { day: Number(day), month: Number(month), year };
  }
  function updateFields() {
    const yearly = fields.yearly.checked;
    $("occasion-year").hidden = !yearly || (fields.kind.value !== "birthday" && !fields.year.value);
    $("occasion-year-label").textContent = fields.kind.value === "birthday" ? "Год рождения" : "Исходный год";
    fields.date.placeholder = yearly ? "ДД.ММ" : "ДД.ММ.ГГГГ";
    $("occasion-leap").hidden = !yearly || !/^29\.0?2$/.test(fields.date.value.trim());
    $("occasion-time").hidden = !reminders.size;
    fields.time.required = reminders.size > 0;
  }
  function renderReminders() {
    const choices = new Map([...presets, ...[...reminders].filter(value => !presets.has(value)).sort((a, b) => a - b)
      .map(value => [value, `За ${H.plural(value, ["день", "дня", "дней"])}`])]);
    $("occasion-offsets").innerHTML = [...choices].map(([value, name]) => `<button type="button" class="hub-btn hub-btn--sm" data-offset="${value}" aria-pressed="${reminders.has(value)}">${escape(name)}</button>`).join("");
    updateFields();
  }
  async function permissions(request = "") {
    const info = await hub.calendar.permissions(request).catch(() => null);
    if (dialog.open) $("occasion-permission").hidden = !reminders.size || !info?.supported || info.notifications;
  }
  function open(row) {
    if (dialog.open) return;
    editing = row || null;
    form.reset();
    fields.title.value = row?.title || "";
    fields.kind.value = row?.kind || "birthday";
    fields.yearly.checked = row?.repeat !== "once";
    const dayMonth = `${pad(row?.day || Number(selected.slice(8)))}.${pad(row?.month || Number(selected.slice(5, 7)))}`;
    fields.date.value = fields.yearly.checked ? dayMonth : `${dayMonth}.${String(row.year).padStart(4, "0")}`;
    fields.year.value = row?.year ?? "";
    fields.leap.value = row?.leap || "feb28";
    fields.note.value = row?.note || "";
    fields.time.value = row?.time || "09:00";
    reminders.clear();
    for (const value of row?.offsets || []) reminders.add(value);
    fields.task.value = row?.task || "";
    $("occasion-heading").textContent = row ? "Памятная дата" : "Новая памятная дата";
    $("occasion-delete").hidden = $("occasion-task").hidden = !row;
    $("occasion-extra").open = false;
    $("occasion-date-error").textContent = "";
    fields.date.removeAttribute("aria-invalid");
    $("occasion-permission").hidden = true;
    message("");
    renderReminders();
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
  form.addEventListener("input", event => {
    if (event.target === fields.yearly) {
      const values = fields.date.value.split(".");
      if (fields.yearly.checked) {
        if (values[2]) fields.year.value = Number(values[2]);
        fields.date.value = values.slice(0, 2).join(".");
      } else if (values.length === 2) fields.date.value += `.${String(fields.year.value || selected.slice(0, 4)).padStart(4, "0")}`;
    }
    $("occasion-date-error").textContent = "";
    fields.date.removeAttribute("aria-invalid");
    updateFields();
  });
  $("occasion-offsets").onclick = event => {
    const choice = event.target.closest("[data-offset]");
    if (!choice) return;
    const value = Number(choice.dataset.offset);
    if (reminders.has(value)) reminders.delete(value);
    else if (reminders.size < 10) reminders.add(value);
    else { message("Можно добавить до десяти напоминаний", true); return; }
    renderReminders();
    $("occasion-offsets").querySelector(`[data-offset="${value}"]`)?.focus();
    void permissions();
  };
  $("occasion-offset-add").onclick = () => {
    if (!fields.offset.value || !fields.offset.checkValidity()) { fields.offset.focus(); fields.offset.reportValidity(); return; }
    const value = Number(fields.offset.value);
    if (!reminders.has(value) && reminders.size >= 10) { message("Можно добавить до десяти напоминаний", true); return; }
    reminders.add(value);
    fields.offset.value = "";
    renderReminders();
    void permissions();
  };
  form.onsubmit = event => {
    event.preventDefault();
    void action(async () => {
      if (editing && editing !== records.get(editing.id)) throw Error("Дата изменилась на другом устройстве. Откройте её снова");
      let entry;
      try {
        entry = normalize({ id: editing?.id ?? uid(), title: fields.title.value, kind: fields.kind.value,
          repeat: fields.yearly.checked ? "yearly" : "once", ...parseDate(), leap: fields.leap.value, offsets: [...reminders],
          time: fields.time.value || "09:00", note: fields.note.value, task: fields.task.value });
      } catch (error) {
        $("occasion-date-error").textContent = error.message;
        fields.date.setAttribute("aria-invalid", "true");
        fields.date.focus(); return;
      }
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
    const task = fields.task.value.trim() || (editing && taskText(editing));
    if (!task) throw Error("Введите текст задачи");
    if (await hub.inbox.add(task)) message("Запись отправлена в Корзину");
  });
  $("occasion-permission").onclick = () => void permissions("notifications");
  $("schedule-tab").onclick = () => switchTab(false);
  $("occasions-tab").onclick = () => switchTab(true);
  let searchTimer;
  $("occasions-search").oninput = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(renderList,110);
  };
  $("occasions-kind").onchange = renderList;
  if (hub.resume) {
    $("occasions-search").value = hub.resume.query;
    $("occasions-kind").value = hub.resume.kind;
    if (hub.resume.occasions) switchTab(true);
  }
  button.addEventListener("click", event => {
    if ($("occasions-panel").hidden) return;
    event.stopImmediatePropagation();
    open();
  }, true);
  document.addEventListener("click", event => {
    const item = event.target.closest("[data-occasion-id]");
    if (item && records.has(item.dataset.occasionId)) open(records.get(item.dataset.occasionId));
  });
  $("occasion-nearest").onclick = async event => {
    const control = event.target.closest("[data-occasion-capture]");
    const row = records.get(control?.dataset.occasionCapture);
    if (!row || control.disabled) return;
    const status = $("occasion-list-status");
    control.disabled = true;
    try { if (await hub.inbox.add(taskText(row))) { status.hidden = false; status.textContent = "Запись отправлена в Корзину"; } }
    catch (error) { status.hidden = false; status.textContent = error.message; }
    finally { control.disabled = false; }
  };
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

  window.HubOccasions = Object.freeze({ actual, nextDate, normalize, onDate, busy:()=>busy,
    next: first => upcoming(first).find(item => item.date >= first),
    badges: date => onDate(date).map(row => `<button class="hub-btn hub-btn--sm hub-btn--quiet occasion-badge" type="button" data-occasion-id="${row.id}">
      <i data-icon="calendar"></i>${escape([row.title, age(row, date)].filter(Boolean).join(" · "))}</button>`).join("") });
})();
