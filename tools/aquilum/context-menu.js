const { HubUI } = window;
const menu = document.getElementById("knowledge-menu");
let anchor;

export function closeContextMenu({ restoreFocus = false } = {}) {
  if (menu.hidden) return;
  menu.hidden = true;
  menu.replaceChildren();
  if (restoreFocus && anchor?.isConnected) anchor.focus({ preventScroll: true });
  anchor = undefined;
}

export function openContextMenu(event, entries, fallback) {
  event.preventDefault();
  event.stopPropagation();
  closeContextMenu();
  anchor = fallback || event.currentTarget;
  for (const entry of entries) {
    if (!entry) {
      const separator = document.createElement("hr");
      separator.setAttribute("role", "separator");
      menu.append(separator);
      continue;
    }
    const [label, icon, run, danger] = entry;
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("role", "menuitem");
    if (danger) button.classList.add("knowledge-danger");
    const mark = document.createElement("i");
    mark.dataset.icon = icon;
    button.append(mark, label);
    button.onclick = () => {
      closeContextMenu();
      Promise.resolve().then(run).catch(error => HubUI.toast(error.message || String(error), { tone: "warning", icon: "circle-alert" }));
    };
    menu.append(button);
  }
  HubUI.icons(menu);
  menu.hidden = false;
  const rect = anchor.getBoundingClientRect();
  const point = event.clientX || event.clientY ? event : { clientX: rect.left, clientY: rect.bottom };
  menu.style.left = `${Math.max(4, Math.min(point.clientX, innerWidth - menu.offsetWidth - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(point.clientY, innerHeight - menu.offsetHeight - 4))}px`;
  menu.querySelector("button")?.focus({ preventScroll: true });
}

menu.addEventListener("keydown", event => {
  if (event.key === "Escape" || event.key === "Tab") {
    event.preventDefault();
    closeContextMenu({ restoreFocus: true });
    return;
  }
  const buttons = [...menu.querySelectorAll("button")];
  const index = buttons.indexOf(document.activeElement);
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
    : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
  buttons[next]?.focus({ preventScroll: true });
});
document.addEventListener("pointerdown", event => { if (!menu.contains(event.target)) closeContextMenu(); }, true);
window.addEventListener("resize", () => closeContextMenu());
export function contextRow(element, handler) {
  let start, timer, held = false;
  const cancel = () => { clearTimeout(timer); start = undefined; };
  element.addEventListener("pointerdown", event => {
    held = false;
    if (event.pointerType !== "touch" || !event.isPrimary || event.target.closest(".tree-note-grip")) return;
    start = { clientX: event.clientX, clientY: event.clientY };
    timer = setTimeout(() => {
      if (element.isConnected) element.dispatchEvent(new MouseEvent("contextmenu", { ...start, bubbles: true, cancelable: true }));
    }, 500);
  });
  element.addEventListener("pointermove", event => {
    if (start && Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) > 10) cancel();
  });
  element.addEventListener("pointerup", cancel);
  element.addEventListener("pointercancel", cancel);
  element.addEventListener("contextmenu", event => {
    if (held) { event.preventDefault(); event.stopPropagation(); return; }
    held = !!start || event.pointerType === "touch";
    cancel();
    handler(event);
  });
  element.addEventListener("click", event => {
    if (!held || !event.detail) return;
    held = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  element.addEventListener("keydown", event => {
    if ((event.shiftKey && event.key === "F10") || event.key === "ContextMenu") handler(event);
  });
}
