const phrases = {
  task: "Задача выполнена",
  project: "Проект завершён",
  goals: "Все цели дня выполнены",
  review: "День завершён",
};

export function celebrate(kind, { enabled, parent = document.body } = {}) {
  const title = phrases[kind];
  if (!title || !enabled || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const layer = document.createElement("div");
  layer.className = "hub-celebration";
  layer.setAttribute("role", "status");
  const label = document.createElement("span");
  label.textContent = title;
  layer.append(label);
  const count = kind === "task" ? 11 : 22;
  for (let i = 0; i < count; i++) {
    const piece = document.createElement("i");
    piece.setAttribute("aria-hidden", "true");
    piece.style.setProperty("--x", ((i - (count - 1) / 2) * 15) + "px");
    piece.style.setProperty("--y", (22 + (i * 13) % 46) + "px");
    piece.style.setProperty("--r", ((i * 57) % 360) + "deg");
    piece.style.setProperty("--delay", ((i * 7) % 105) + "ms");
    layer.append(piece);
  }
  parent.querySelector(":scope > .hub-celebration")?.remove();
  parent.append(layer);
  setTimeout(() => layer.remove(), 1500);
}
