import { checkedFiles, clipboardFiles, pickFiles } from "./app-api.js";
import { isFileDrag } from "./capture-files.js";
import { tagsOf } from "./state.js";
import { getShortcut, matchesKey, shortcutKbd, shortcutLabel } from "./shortcuts.js";

export function createCapture({ state, isUnlocked, screen, focusApp, go, toast, esc, bumpInboxCard, UNSORTED }) {
  const H = window.HubUI, html = document.documentElement;
  const $ = sel => document.querySelector(sel);
  const plural = (n, forms) => H.plural(n, forms);
  let lastAdded = null;
  const captureFiles = new Map();
  function attachCapture(form, files) {
    if (!isUnlocked() || !form?.isConnected || !files.length) return;
    captureFiles.set(form, checkedFiles([...(captureFiles.get(form) || []), ...files]));
    form.querySelector(".hub-capture__input").dispatchEvent(new Event("input"));
  }
  function captureAt(element) {
    if ($("dialog[open]")) return null;
    return element?.closest?.("#capture-main, #capture-compact") || (screen() === "today" ? $("#capture-main") : null);
  }
  document.addEventListener("dragover", event => {
    if (!isUnlocked() || !isFileDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = captureAt(event.target) ? "copy" : "none";
  });
  document.addEventListener("drop", event => {
    if (!isUnlocked() || !isFileDrag(event)) return;
    event.preventDefault();
    try { attachCapture(captureAt(event.target), Array.from(event.dataTransfer.files)); }
    catch (error) { toast(error.message, { tone: "danger", icon: "circle-alert" }); }
  });

  function setupCapture(form) {
    const input = form.querySelector(".hub-capture__input");
    const send = form.querySelector(".hub-capture__send");
    const note = form.querySelector(".hub-capture__note");
    const compact = form.classList.contains("hub-capture--compact");
    const attach = form.querySelector("[data-capture-files]");
    const files = () => captureFiles.get(form) || [];
    let saving = false, picking = false;
    const idle = () => compact ? "" : `${shortcutLabel(getShortcut("submit"))} — сохранить, разобрать можно потом`;
    let okTimer = null;
    function showIdle() {
      note.classList.remove("is-ok");
      const tags = tagsOf(input.value);
      note.classList.toggle("is-idle", !tags.length && !files().length);
      if (tags.length) note.innerHTML = `<span>метки:</span>${tags.map(t => `<span class="hub-tag">#${esc(t)}</span>`).join("")}`;
      else note.textContent = idle();
      if (files().length) note.innerHTML = `<span>${files().map(file => esc(file.name)).join(", ")}</span><button class="hub-btn hub-btn--quiet hub-btn--sm" type="button" data-capture-clear>Убрать файлы</button>`;
    }
    form.addEventListener("paste", event => {
      const pasted = clipboardFiles(event);
      if (!pasted.length || saving) return;
      event.preventDefault();
      try { attachCapture(form, pasted); }
      catch (error) { toast(error.message, { tone: "danger", icon: "circle-alert" }); }
    });
    attach?.addEventListener("click", async () => {
      picking = true;
      try {
        const picked = await pickFiles("Корзина", { multiple: true, paste: true });
        attachCapture(form, picked);
      } catch (error) { toast(error.message, { tone: "danger" }); }
      finally {
        picking = false;
        if (compact && html.dataset.topPeek && isUnlocked() && !form.closest("[hidden]")) input.focus({ preventScroll: true });
      }
    });
    if (compact) form.addEventListener("focusout", () => {
      setTimeout(() => {
        if (!picking && !form.contains(document.activeElement)) delete html.dataset.topPeek;
      }, 150);
    });
    note.addEventListener("click", event => {
      if (!event.target.closest("[data-capture-clear]")) return;
      captureFiles.delete(form);
      send.disabled = !input.value.trim();
      showIdle();
    });
    input.addEventListener("input", () => {
      send.disabled = saving || (!input.value.trim() && !files().length);
      if (okTimer) { clearTimeout(okTimer); okTimer = null; }
      showIdle();
    });
    form.addEventListener("submit", async e => {
      e.preventDefault();
      if (saving) return;
      const text = input.value.trim();
      if (!text && !files().length) { note.classList.remove("is-idle"); note.textContent = "Напишите мысль или прикрепите файл"; return; }
      let item;
      saving = true; attach.disabled = true; send.disabled = true; input.readOnly = true;
      try {
        item = await state.addWithFiles(text, {}, files(), () => { if (!isUnlocked()) throw new Error("Хаб заперт"); });
      } catch (error) {
        note.classList.remove("is-ok", "is-idle");
        note.textContent = `Не удалось сохранить — ${error.message || error}`;
        return;
      } finally {
        saving = false; attach.disabled = false; input.readOnly = false; send.disabled = !input.value.trim() && !files().length;
      }
      if (!item || !isUnlocked()) return;
      captureFiles.delete(form);
      lastAdded = item.id;
      input.value = ""; send.disabled = true;
      const n = state.visibleCount();
      if (compact) {
        showIdle();
        toast(`В корзине — ${plural(n, UNSORTED)}`, { icon: "check", tone: "accent", action: "Отменить", onAction: () => undoCapture(item.id), timeout: 2600 });
        return;
      }
      clearTimeout(okTimer);
      note.classList.remove("is-idle");
      note.classList.add("is-ok");
      note.innerHTML = `${H.icon("check")}<span>В корзине — ${esc(plural(n, UNSORTED))} · ${shortcutKbd(getShortcut("undo"))} — отменить</span>`;
      okTimer = setTimeout(() => { okTimer = null; showIdle(); }, 2600);
      bumpInboxCard();
    });
    input.addEventListener("keydown", async e => {
      if (e.isComposing) return;
      if (matchesKey(e, "submit")) {
        e.preventDefault();
        if (!e.repeat) form.requestSubmit();
      } else if (matchesKey(e, "undo") && !input.value && lastAdded) {
        e.preventDefault();
        if (!await undoCapture() || !isUnlocked() || input.value || lastAdded) return;
        clearTimeout(okTimer); okTimer = null;
        note.classList.remove("is-ok", "is-idle"); note.textContent = "Убрано из корзины";
        okTimer = setTimeout(() => { okTimer = null; showIdle(); }, 2600);
      } else if (matchesKey(e, "back") && screen() === "app") {
        e.preventDefault();
        input.blur(); focusApp();
      } else if (e.key === "Enter" && getShortcut("submit") !== "Enter") e.preventDefault();
    });
    showIdle();
  }
  async function undoCapture(id = lastAdded) {
    if (!id) return;
    try {
      const item = await state.take(id);
      if (item && lastAdded === id) lastAdded = null;
      return item;
    } catch {
      // HubState уже показал причину ошибки. Успех подтверждаем только после удаления.
      return null;
    }
  }
  function focusCapture() {
    if (screen() === "triage") { go("today"); return; }
    if (screen() !== "today" && !(state.local && state.local.top)) {
      // строка ввода спрятана — показать на время ввода
      html.dataset.topPeek = "1";
    }
    const input = screen() === "today" ? $("#capture-main .hub-capture__input") : $("#capture-compact .hub-capture__input");
    input.focus({ preventScroll: true });
  }

  return {
    setupCapture, attachCapture, captureAt, focusCapture, undoCapture,
    rememberCapture(id) { lastAdded = id; },
    resetCapture() { lastAdded = null; captureFiles.clear(); },
  };
}
