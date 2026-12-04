export function arrange(items, order, key = item => item.id) {
  if (!Array.isArray(order)) return items;
  const byId = new Map(items.map(item => [key(item), item]));
  const sorted = [];
  for (const id of order) {
    if (!byId.has(id)) continue;
    sorted.push(byId.get(id));
    byId.delete(id);
  }
  return sorted.concat([...byId.values()]);
}

export function editLayout({ tabs, railSide, onSave }) {
  const H = window.HubUI;
  const dialog = document.createElement("dialog");
  dialog.className = "hub-dialog layout-editor";
  dialog.setAttribute("aria-labelledby", "layout-title");
  dialog.innerHTML = `
    <div class="layout-editor__head">
      <div><h2 id="layout-title">Расположение интерфейса</h2><p>Перетащи строки или используй стрелки.</p></div>
      <button class="hub-btn hub-btn--quiet hub-btn--icon" type="button" aria-label="Закрыть" data-layout-close><i data-icon="x"></i></button>
    </div>
    <div class="layout-editor__tabs" role="group" aria-label="Раздел"></div>
    <div class="layout-editor__body"></div>
    <div class="layout-editor__foot">
      <button class="hub-btn hub-btn--quiet" type="button" data-layout-close>Отмена</button>
      <button class="hub-btn hub-btn--primary" type="button" data-layout-save>Применить</button>
    </div>`;
  const tabBar = dialog.querySelector(".layout-editor__tabs");
  const body = dialog.querySelector(".layout-editor__body");
  const draft = Object.fromEntries(tabs.flatMap(tab => tab.groups.map(group => [group.id, [...group.items]])));
  let side = railSide === "right" ? "right" : "left";
  let activeTab = 0;
  let dragging = null;

  function move(group, from, to) {
    const items = draft[group];
    if (to < 0 || to >= items.length || from === to) return false;
    items.splice(to, 0, items.splice(from, 1)[0]);
    render();
    return true;
  }

  function render() {
    const tab = tabs[activeTab];
    [...tabBar.children].forEach((button, index) => button.setAttribute("aria-pressed", index === activeTab));
    body.replaceChildren();
    if (tab.side) {
      const field = document.createElement("label");
      field.className = "layout-editor__side";
      field.innerHTML = '<span>Боковая панель на компьютере</span><select class="hub-input"><option value="left">Слева</option><option value="right">Справа</option></select>';
      const select = field.querySelector("select");
      select.value = side;
      select.onchange = () => { side = select.value; };
      body.append(field);
    }
    for (const group of tab.groups) {
      const section = document.createElement("section");
      const heading = document.createElement("h3");
      heading.textContent = group.name;
      const list = document.createElement("ol");
      list.dataset.layoutGroup = group.id;
      section.append(heading, list);
      body.append(section);
      const items = draft[group.id];
      items.forEach((item, index) => {
        const row = document.createElement("li");
        row.draggable = true;
        row.innerHTML = `
          <span class="layout-editor__grip" aria-hidden="true">⠿</span><span class="layout-editor__name"></span>
          <button class="hub-btn hub-btn--quiet hub-btn--icon" type="button"><i data-icon="arrow-up"></i></button>
          <button class="hub-btn hub-btn--quiet hub-btn--icon" type="button"><i data-icon="arrow-down"></i></button>`;
        row.querySelector(".layout-editor__name").textContent = item.name;
        const buttons = row.querySelectorAll("button");
        buttons.forEach((button, i) => {
          const direction = i === 0 ? -1 : 1;
          button.disabled = !items[index + direction];
          button.setAttribute("aria-label", `«${item.name}» ${i === 0 ? "выше" : "ниже"}`);
          button.onclick = () => {
            if (!move(group.id, index, index + direction)) return;
            const moved = body.querySelector(`[data-layout-group="${group.id}"]`).children[index + direction];
            const next = moved.querySelectorAll("button");
            (next[i].disabled ? next[1 - i] : next[i]).focus();
          };
        });
        row.ondragstart = event => {
          dragging = { group: group.id, index };
          event.dataTransfer.setData("text/plain", item.id);
          event.dataTransfer.effectAllowed = "move";
        };
        row.ondragover = event => {
          if (dragging?.group !== group.id) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          row.classList.toggle("layout-editor__drop", dragging.index !== index);
        };
        row.ondragleave = () => row.classList.remove("layout-editor__drop");
        row.ondrop = event => {
          if (dragging?.group !== group.id) return;
          event.preventDefault();
          move(group.id, dragging.index, index);
          dragging = null;
          row.classList.remove("layout-editor__drop");
        };
        row.ondragend = () => { dragging = null; row.classList.remove("layout-editor__drop"); };
        list.append(row);
      });
    }
    H.icons(body);
  }

  tabs.forEach((tab, index) => {
    const button = document.createElement("button");
    button.className = "hub-btn hub-btn--quiet";
    button.type = "button";
    button.textContent = tab.name;
    button.onclick = () => { activeTab = index; render(); body.scrollTop = 0; };
    tabBar.append(button);
  });
  const origin = document.activeElement;
  dialog.querySelectorAll("[data-layout-close]").forEach(button => { button.onclick = () => dialog.close(); });
  dialog.querySelector("[data-layout-save]").onclick = () => {
    dialog.close();
    onSave({ railSide: side, ...Object.fromEntries(Object.entries(draft).map(([id, items]) => [id, items.map(item => item.id)])) });
  };
  dialog.addEventListener("close", () => { dialog.remove(); origin?.focus(); }, { once: true });
  document.body.append(dialog);
  H.icons(dialog);
  render();
  dialog.showModal();
}
