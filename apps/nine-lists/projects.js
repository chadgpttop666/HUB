"use strict";

window.HubProjects = function createProjects(api) {
  const H = window.HubUI;
  const $ = id => document.getElementById(id);
  const panel = $("project-workspace"), picker = $("project-picker");
  const list = $("project-steps"), projectName = $("project-name");
  const fields = [...panel.querySelectorAll("[data-project-field]")];
  const keyOf = (projectId, stepId) => `project-steps/${projectId}/${stepId}`;
  const snapshot = new Map(), writes = new Map(), drafts = new Map(), nodes = new Map();
  const inputTails = new Map(), byProject = new Map();
  let selected, currentRows = [], inbox = new Set(), request = 0, drag = null;

  function accept(key, value) {
    const previous = snapshot.get(key);
    if (previous) {
      const steps = byProject.get(previous.projectId);
      steps?.delete(key);
      if (steps?.size === 0) byProject.delete(previous.projectId);
    }
    if (!value?.id || key !== keyOf(value.projectId, value.id)) {
      snapshot.delete(key);
      return;
    }
    snapshot.set(key, value);
    if (value.deleted) return;
    if (!byProject.has(value.projectId)) byProject.set(value.projectId, new Map());
    byProject.get(value.projectId).set(key, value);
  }

  function read(link) {
    if (!link) return;
    const step = snapshot.get(keyOf(link.projectId, link.stepId));
    if (step && !step.deleted) return step;
  }

  function stepsOf(project) {
    const steps = [...(byProject.get(project.id)?.values() || [])];
    if (project.nextStep && !snapshot.has(keyOf(project.id, "first"))) {
      steps.push({ id: "first", projectId: project.id, text: project.nextStep, order: 0, completed: false });
    }
    return steps.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  }

  function summary(steps) {
    const done = steps.filter(step => step.completed).length;
    return { done, total: steps.length, percent: steps.length ? Math.round(100 * done / steps.length) : 0,
      next: steps.find(step => !step.completed && step.text.trim()) };
  }

  function enqueue(key, operation) {
    const queued = (writes.get(key) || Promise.resolve()).catch(() => {}).then(operation);
    writes.set(key, queued);
    void queued.finally(() => { if (writes.get(key) === queued) writes.delete(key); }).catch(() => {});
    return queued;
  }

  async function writeStep(step, patch) {
    const key = keyOf(step.projectId, step.id);
    return enqueue(key, async () => {
      const existing = snapshot.get(key) ?? step;
      if (existing.deleted) throw new Error("Шаг уже удалён");
      const next = { ...existing, ...patch };
      await hub.data.set(key, next);
      accept(key, next);
      api.render();
      return next;
    });
  }

  function editable(input, value) {
    if (document.activeElement !== input && input.value !== value) input.value = value;
  }

  function schedule(editKey, value, save) {
    clearTimeout(drafts.get(editKey)?.timer);
    const draft = { value, save, timer: setTimeout(() => flush(editKey), 320) };
    drafts.set(editKey, draft);
  }

  function flush(key) {
    const draft = drafts.get(key);
    if (!draft) return;
    clearTimeout(draft.timer);
    drafts.delete(key);
    const tail = (inputTails.get(key) || Promise.resolve()).catch(() => {}).then(() => draft.save(draft.value));
    inputTails.set(key, tail);
    void tail.catch(api.error).finally(() => { if (inputTails.get(key) === tail) inputTails.delete(key); });
    return tail;
  }

  async function refreshInbox() {
    if (!hub.visible || panel.hidden) return;
    const serial = ++request;
    try {
      const items = await hub.inbox.projectStep.list();
      if (serial === request && (items.length !== inbox.size || items.some(id => !inbox.has(id)))) { inbox = new Set(items); draw(); }
    } catch (error) { if (hub.visible && !panel.hidden) api.error(error); }
  }

  function action(label, icon, handle) {
    const button = document.createElement("button");
    button.className = "hub-btn hub-btn--sm hub-btn--quiet hub-btn--icon project-action";
    button.type = "button";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.innerHTML = H.icon(icon);
    button.onclick = handle;
    return button;
  }

  function updateStep(row, step, position, nextId) {
    row.step = step;
    row.closest("li").classList.toggle("is-complete", step.completed);
    row.classList.toggle("is-next", step.id === nextId);
    row.number.textContent = `${position + 1}.`;
    row.first.hidden = position !== 0;
    const draft = drafts.get(keyOf(step.projectId, step.id));
    editable(row.input, draft?.value ?? step.text);
    row.input.setAttribute("aria-label", `Шаг ${position + 1}`);
    row.done.innerHTML = H.icon(step.completed ? "circle-check" : "circle");
    row.done.setAttribute("aria-label", step.completed ? "Отменить выполнение шага" : "Отметить шаг выполненным");
    row.done.setAttribute("aria-pressed", String(step.completed));
    row.send.hidden = step.completed;
    row.send.disabled = Boolean(step.linkedTaskId && (inbox.has(step.linkedTaskId) || api.taskExists(step.linkedTaskId)));
    row.badge.hidden = !inbox.has(step.linkedTaskId);
  }

  function createStepRow(step) {
    const row = document.createElement("li");
    row.className = "project-step";
    row.dataset.step = step.id;
    row.number = action("Перетащить шаг. Стрелки вверх и вниз меняют порядок", "menu", () => {});
    row.number.classList.add("project-step-number");
    row.input = document.createElement("input");
    row.input.placeholder = "Что нужно сделать?";
    row.input.oninput = () => {
      const current = row.step;
      schedule(keyOf(current.projectId, current.id), row.input.value, value => writeStep(current, { text: value }));
      updateAction();
    };
    row.input.onblur = () => flush(keyOf(row.step.projectId, row.step.id));
    row.input.onkeydown = event => {
      if (event.key === "Enter") { event.preventDefault(); row.input.blur(); }
    };
    row.first = document.createElement("small");
    row.first.textContent = "Первый шаг";
    row.badge = document.createElement("small");
    row.badge.textContent = "В Корзине";
    row.badge.className = "project-inbox-badge";
    row.send = action("Отправить шаг в Корзину", "inbox", () => void run(async () => {
      const current = row.step;
      await flush(keyOf(current.projectId, current.id));
      let step = read({ projectId: current.projectId, stepId: current.id }) ?? current;
      if (!step.text.trim()) throw new Error("Введи текст шага");
      if (!step.linkedTaskId) step = await writeStep(step, { linkedTaskId: `project-step-${step.projectId}-${step.id}` });
      await hub.inbox.projectStep.send(step.projectId, step.id);
      await refreshInbox();
    }));
    row.done = action("Отметить шаг выполненным", "circle-check", () => void run(async () => {
      const step = row.step;
      const saved = await complete(step, !step.completed);
      if (saved.completed && saved.linkedTaskId) await hub.inbox.projectStep.completed(saved.projectId, saved.id);
    }));
    row.removeButton = action("Удалить шаг", "trash-2", () => {
      const step = row.step;
      api.confirm("Удалить шаг?", "Задача, уже отправленная в Корзину или список, сохранится.", "Удалить шаг", async () => {
        const key = keyOf(step.projectId, step.id);
        await flush(key);
        await api.detachTask(step.linkedTaskId);
        await writeStep(step, { deleted: true });
      }, { destructive: true });
    });
    row.number.onpointerdown = event => {
      if (event.button !== 0) return;
      row.number.setPointerCapture(event.pointerId);
      drag = { row, pointer: event.pointerId };
    };
    row.number.onpointermove = event => {
      if (drag?.pointer !== event.pointerId) return;
      const over = document.elementFromPoint(event.clientX, event.clientY)?.closest(".project-step");
      drag.over?.classList.remove("project-drop");
      drag.over = over && over !== row ? over : null;
      drag.over?.classList.add("project-drop");
    };
    row.number.onpointerup = event => {
      if (drag?.pointer !== event.pointerId) return;
      const over = drag.over;
      drag = null;
      over?.classList.remove("project-drop");
      if (over) void run(() => reorder(row.step, over.step, event.clientY >= over.getBoundingClientRect().top + over.offsetHeight / 2));
    };
    row.number.onpointercancel = () => { drag?.over?.classList.remove("project-drop"); drag = null; };
    row.number.onkeydown = event => {
      if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      const sibling = event.key === 'ArrowUp' ? row.previousElementSibling : row.nextElementSibling;
      if (sibling) void run(() => reorder(row.step, sibling.step, event.key === 'ArrowDown'));
    };
    const edit = document.createElement("div");
    edit.className = "project-step-edit";
    edit.append(row.first, row.input, row.badge);
    row.append(row.number, edit, row.send, row.removeButton, row.done);
    return row;
  }

  async function reorder(step, target, after) {
    const project = api.project(step.projectId);
    if (!project || step.projectId !== target.projectId) return;
    const order = stepsOf(project).filter(entry => entry.id !== step.id);
    const position = order.findIndex(entry => entry.id === target.id) + Number(after);
    const left = order[position - 1]?.order, right = order[position]?.order;
    const between = left === undefined ? right - 1024 : right === undefined ? left + 1024 : (left + right) / 2;
    if (Number.isFinite(between) && between !== left && between !== right) {
      await writeStep(step, { order: between });
      return;
    }
    order.splice(position, 0, step);
    for (const [index, entry] of order.entries()) await writeStep(entry, { order: index * 1024 });
  }

  async function complete(step, completed) {
    if (step.completed === completed) return step;
    return writeStep(step, { completed, completedAt: completed ? new Date().toISOString() : null });
  }

  function run(operation) { return Promise.resolve().then(operation).catch(api.error); }

  function updateAction() {
    const project = api.project(selected);
    if (!project) return;
    const liveSteps = stepsOf(project).map(step => ({ ...step, text: drafts.get(keyOf(step.projectId, step.id))?.value ?? step.text }));
    const next = summary(liveSteps).next;
    $("project-next-text").textContent = next?.text || (liveSteps.length && liveSteps.every(step => step.completed) ? "Все шаги выполнены" : "Добавь первый шаг");
    $("project-next").onclick = () => next ? nodes.get(next.id)?.input.focus() : $("project-add-step").focus();
  }

  function draw() {
    if (panel.hidden) return;
    const project = currentRows.find(row => row.id === selected);
    const fragments = currentRows.map(row => {
      const progress = summary(stepsOf(row));
      const button = document.createElement("button");
      button.type = "button";
      button.className = "project-select";
      button.setAttribute("aria-pressed", String(row.id === selected));
      button.onclick = () => { selected = row.id; draw(); picker.querySelector('[aria-pressed="true"]')?.focus(); };
      const title = document.createElement("span");
      title.textContent = row.knowledgeFolderId ? row.text.split("\n")[0] : row.text;
      const indicator = document.createElement("progress");
      indicator.max = 100;
      indicator.value = progress.percent;
      indicator.setAttribute("aria-label", "Прогресс проекта");
      const count = document.createElement("small");
      count.textContent = `${progress.done} из ${progress.total} шагов`;
      button.append(title, indicator, count);
      return button;
    });
    picker.replaceChildren(...fragments);
    $("project-detail").hidden = !project;
    $("project-empty").hidden = !!project;
    if (!project) return;
    void drawMaterials(project);
    const projectChanged = list.dataset.project !== project.id;
    if (projectChanged) { list.dataset.project = project.id; nodes.clear(); list.replaceChildren(); }
    const steps = stepsOf(project), progress = summary(steps);
    editable(projectName, drafts.get(`field:${project.id}:text`)?.value ?? (project.knowledgeFolderId ? project.text.split("\n")[0] : project.text));
    for (const field of fields) {
      const name = field.dataset.projectField;
      editable(field, drafts.get(`field:${project.id}:${name}`)?.value ?? project[name] ?? (name === "completionCriteria" ? project.outcome : "") ?? "");
    }
    $("project-progress").textContent = `Активный проект · ${progress.percent}%`;
    const keep = new Set(steps.map(step => step.id));
    for (const [id, row] of nodes) if (!keep.has(id)) { row.remove(); nodes.delete(id); }
    steps.forEach((step, index) => {
      const row = nodes.get(step.id) ?? createStepRow(step);
      nodes.set(step.id, row);
      if (list.children[index] !== row) list.insertBefore(row, list.children[index] || null);
      updateStep(row, step, index, progress.next?.id);
    });
    updateAction();
  }

  [...fields, projectName].forEach(field => {
    const name = field.dataset.projectField || "text";
    field.oninput = () => {
      const id = selected;
      schedule(`field:${id}:${name}`, field.value, value => api.saveField(id, name, value));
    };
    field.onblur = () => flush(`field:${selected}:${name}`);
  });
  projectName.onkeydown = event => { if (event.key === "Enter") { event.preventDefault(); projectName.blur(); } };
  $("project-add-step").onclick = () => void run(async () => {
    const project = api.project(selected);
    if (!project) return;
    const id = api.newId();
    const order = (stepsOf(project).at(-1)?.order ?? -1024) + 1024;
    const step = { projectId: project.id, id, order, text: "", completed: false, completedAt: null };
    await writeStep(step, {});
    nodes.get(id)?.input.focus();
  });
  $("project-menu").onclick = event => { if (selected) api.menu(selected, event.currentTarget); };
  $("project-layout-switch").onclick = api.switchLayout;
  hub.inbox.projectStep.watch(() => void refreshInbox());
  hub.on("app.visibility", visible => {
    if (visible) void refreshInbox();
    else { request++; for (const key of drafts.keys()) flush(key); }
  });
  document.addEventListener("visibilitychange", () => { if (document.hidden) for (const key of drafts.keys()) flush(key); });
  window.addEventListener("pagehide", () => { for (const key of drafts.keys()) flush(key); });

  return {
    async load() { for (const key of await hub.data.keys("project-steps/")) accept(key, hub.data.peek(key)); },
    archiveSteps(ids) { return [...snapshot.values()].filter(step => ids.has(step.projectId)); },
    accept, complete, read, stepsOf,
    select(id) { selected = id; },
    render(rows, visible) {
      const wasVisible = !panel.hidden;
      panel.hidden = !visible;
      if (!visible) return;
      currentRows = rows;
      if (!rows.some(row => row.id === selected)) selected = rows[0]?.id;
      draw();
      if (!wasVisible) void refreshInbox();
    },
  };
};
