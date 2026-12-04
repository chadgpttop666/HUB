const { hub } = window;
const prefix = "vaults/";
const select = document.getElementById("vault-select");
const picker = document.getElementById("vault-picker");
const choices = document.getElementById("vault-options");
const dialog = document.getElementById("vault-dialog");
const form = document.getElementById("vault-form");
const input = document.getElementById("vault-name");
const error = document.getElementById("vault-error");
const vaults = new Map([["default", { id: "default", name: "Личное" }]]);
let active = "default";
let refreshWorkspace, isDeleted = () => false;

export const vaultOf = entry => entry?.vaultId || "default";
export const currentVault = () => active;
export const vaultName = () => vaults.get(active)?.name || "Личное";
export const vaultAvailable = id => vaults.has(id) && !vaults.get(id).purged && !isDeleted(id);
export const vaultChoices = () => [...vaults.values()].filter(vault => vaultAvailable(vault.id));

export function refreshVaults() {
  const available = vaultChoices();
  if (!vaultAvailable(active) && available.length) selectVault(available[0].id);
  render();
}

export function selectVault(id) {
  if (!vaultAvailable(id)) return false;
  if (id !== active) {
    active = id;
    render();
    localStorage.setItem("active-vault", id);
    refreshWorkspace?.();
  }
  return true;
}

function render() {
  for (const id of ["vault-label", "mobile-vault-label"]) document.getElementById(id).textContent = vaultName();
}

function showPicker() {
  const row = (label, action, selected) => {
    const button = document.createElement("button");
    button.type = "button";
    const text = document.createElement("span");
    text.textContent = label;
    const mark = document.createElement("i");
    if (selected === undefined) mark.dataset.icon = "plus";
    else {
      mark.dataset.icon = "check";
      mark.hidden = !selected;
      button.setAttribute("aria-pressed", String(selected));
    }
    button.append(text, mark);
    button.onclick = () => { picker.close(); action(); };
    return button;
  };
  const add = row("Добавить хранилище", () => showVaultDialog());
  add.className = "vault-add-choice";
  choices.replaceChildren(...vaultChoices().map(vault => row(vault.name, () => selectVault(vault.id), vault.id === active)), add);
  window.HubUI.icons(choices);
  const rect = select.getBoundingClientRect();
  picker.style.setProperty("--vault-x", `${rect.left}px`);
  picker.style.setProperty("--vault-bottom", `${innerHeight - rect.top + 6}px`);
  picker.showModal();
  choices.querySelector('[aria-pressed="true"]')?.focus();
}

function update(key, value) {
  const id = key.slice(prefix.length);
  if (value?.id === id && typeof value.name === "string" && value.name.trim()) vaults.set(id, value);
  else if (id === "default") vaults.set(id, { id, name: "Личное" });
  else vaults.delete(id);
}

export function showVaultDialog(mode = "create") {
  form.dataset.mode = mode;
  input.value = mode === "rename" ? vaultName() : "";
  error.textContent = "";
  document.getElementById("vault-title").textContent = mode === "rename" ? "Переименовать хранилище" : "Новое хранилище";
  dialog.showModal();
  input.select();
  input.focus();
}

export async function initializeVaults(onSwitch, hidden) {
  isDeleted = hidden;
  refreshWorkspace = onSwitch;
  for (const key of await hub.data.keys(prefix)) update(key, hub.data.peek(key));
  const saved = localStorage.getItem("active-vault");
  if (vaultAvailable(saved)) active = saved;
  else if (!vaultAvailable(active)) active = vaultChoices()[0]?.id || active;
  render();
  select.onclick = showPicker;
  picker.onclick = event => {
    if (event.target !== picker) return;
    const box = picker.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) picker.close();
  };
  hub.data.watch(prefix, (changes, { source }) => {
    if (source !== "external") return;
    for (const { key, value } of changes) update(key, value);
    refreshVaults();
    onSwitch({ sameVault: true });
  });
  form.onsubmit = async event => {
    event.preventDefault();
    const name = input.value.trim();
    if (!name) return;
    const button = form.querySelector('[type="submit"]');
    if (button.disabled) return;
    const mode = form.dataset.mode;
    const id = mode === "rename" ? active : crypto.randomUUID();
    if (vaultChoices().some(entry => entry.id !== id && entry.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
      error.textContent = "Хранилище с таким названием уже есть";
      return;
    }
    button.disabled = true;
    try {
      const vault = { id, name };
      await hub.data.set(prefix + id, vault);
      vaults.set(id, vault);
      render();
      selectVault(id);
      if (mode === "rename") onSwitch({ sameVault: true });
      dialog.close();
    } catch (issue) { error.textContent = issue.message; }
    finally { button.disabled = false; }
  };
}
