const { hub } = window;
const prefix = "vaults/";
const select = document.getElementById("vault-select");
const dialog = document.getElementById("vault-dialog");
const form = document.getElementById("vault-form");
const input = document.getElementById("vault-name");
const error = document.getElementById("vault-error");
const vaults = new Map([["default", { id: "default", name: "Личное" }]]);
let active = "default";
let refreshWorkspace;

export const vaultOf = entry => entry?.vaultId || "default";
export const currentVault = () => active;
export const vaultName = () => vaults.get(active)?.name || "Личное";

export function selectVault(id) {
  if (!vaults.has(id)) return false;
  if (id !== active) {
    active = id;
    select.value = id;
    localStorage.setItem("active-vault", id);
    refreshWorkspace?.();
  }
  return true;
}

function render() {
  select.replaceChildren(...[...vaults.values()].map(vault => new Option(vault.name, vault.id)));
  select.value = active;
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

export async function initializeVaults(onSwitch) {
  refreshWorkspace = onSwitch;
  for (const key of await hub.data.keys(prefix)) update(key, hub.data.peek(key));
  const saved = localStorage.getItem("active-vault");
  if (vaults.has(saved)) active = saved;
  render();
  select.onchange = () => selectVault(select.value);
  hub.data.watch(prefix, (changes, { source }) => {
    if (source !== "external") return;
    for (const { key, value } of changes) update(key, value);
    if (!vaults.has(active)) selectVault("default");
    render();
    onSwitch({ sameVault: true });
  });
  document.getElementById("vault-new").onclick = () => showVaultDialog();
  form.onsubmit = async event => {
    event.preventDefault();
    const name = input.value.trim();
    if (!name) return;
    const button = form.querySelector('[type="submit"]');
    if (button.disabled) return;
    const mode = form.dataset.mode;
    const id = mode === "rename" ? active : crypto.randomUUID();
    if ([...vaults.values()].some(entry => entry.id !== id && entry.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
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
