import { AlignCenter, Check, CodeXml, Crop, MoveDiagonal2, Trash2, X, ZoomIn } from "lucide";
import { createIconElement } from "../src/components/Common/iconElement";
import { formatImageEmbed, nextImageAlign, parseImageEmbed } from "../src/modules/docs/imageEmbeds";
import { startCropSession } from "../src/components/Editor/extensions/image/crop";
import { pickImage, showImageSource } from "../src/components/Editor/extensions/image/focus";
import { imageAreaWidth } from "../src/components/Editor/extensions/image/widgetDom";
import { attachmentByTarget, attachmentUrl } from "./attachments.js";

const preview = document.getElementById("image-preview");
const previewImage = document.getElementById("image-preview-content");
const previewTitle = document.getElementById("image-preview-title");
const previewStatus = document.getElementById("image-preview-status");

export function showImagePreview(url, name = "Изображение") {
  previewTitle.textContent = name;
  previewImage.alt = name;
  previewImage.hidden = !url;
  previewStatus.textContent = url ? "" : "Изображение пока недоступно";
  if (url) previewImage.src = url;
  if (!preview.open) preview.showModal();
}

previewImage.addEventListener("error", () => {
  previewImage.hidden = true;
  previewStatus.textContent = "Не удалось показать изображение";
});
preview.addEventListener("close", () => previewImage.removeAttribute("src"));

export function bindImageEmbedEvents(view, root) {
  const wrap = root.querySelector(".q-md-image-wrap");
  const clip = root.querySelector(".q-md-image-clip");
  const image = root.querySelector(".q-md-image-img");
  const tools = document.createElement("div");
  tools.className = "q-floating-actions knowledge-image-tools";
  tools.setAttribute("role", "group");
  tools.setAttribute("aria-label", "Действия с изображением");
  let crop;

  const current = () => {
    if (!root.isConnected) return null;
    const line = view.state.doc.lineAt(view.posAtDOM(root));
    const embed = parseImageEmbed(line.text);
    return embed && { line, embed };
  };
  const replace = change => {
    const value = current();
    if (!value) return;
    const { line, embed } = value;
    view.dispatch({ changes: { from: line.from, to: line.to, insert: formatImageEmbed(change(embed)) }, userEvent: "input" });
  };
  const control = (label, icon, handle) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "hub-btn hub-btn--sm hub-btn--quiet hub-btn--icon";
    button.dataset.tip = label;
    button.setAttribute("aria-label", label);
    button.append(createIconElement(icon));
    button.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      handle?.();
    });
    tools.append(button);
    return button;
  };
  const open = async () => {
    const src = current()?.embed.src;
    const file = src && attachmentByTarget(src);
    const url = file ? await attachmentUrl("knowledge", src) : image.getAttribute("src");
    if (root.isConnected) showImagePreview(url, file?.name);
  };
  if (root.dataset.kind !== "video") control("Открыть изображение", ZoomIn, open);
  control("Изменить выравнивание", AlignCenter, () => replace(embed => ({ ...embed, align: nextImageAlign(embed.align) })));
  const cropButton = control("Кадрировать", Crop, () => {
    if (crop) { finishCrop(true); return; }
    crop = startCropSession(clip, image, current()?.embed.crop ?? null);
    cropButton.replaceChildren(createIconElement(Check));
    labelCrop("Применить кадрирование");
    cancelCrop.hidden = false;
    document.addEventListener("keydown", cropKeys, true);
  });
  const cancelCrop = control("Отменить кадрирование", X, () => finishCrop(false));
  cancelCrop.hidden = true;
  function labelCrop(label) {
    cropButton.dataset.tip = label;
    cropButton.setAttribute("aria-label", label);
  }
  function finishCrop(keep) {
    if (!crop) return;
    const session = crop;
    crop = undefined;
    document.removeEventListener("keydown", cropKeys, true);
    cropButton.replaceChildren(createIconElement(Crop));
    labelCrop("Кадрировать");
    cancelCrop.hidden = true;
    if (keep && root.isConnected) {
      const result = session.apply();
      replace(embed => ({ ...embed, crop: result }));
    } else session.cancel();
  }
  function cropKeys(event) {
    if (!root.isConnected) { finishCrop(false); return; }
    if (!["Enter", "Escape"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    finishCrop(event.key === "Enter");
  }
  control("Показать Markdown", CodeXml, () => {
    finishCrop(false);
    const value = current();
    if (value) showImageSource(view, value.line.from);
  });
  let draggedSize = false;
  const size = control("Изменить размер", MoveDiagonal2, () => {
    if (draggedSize) return;
    const width = Math.round(wrap.getBoundingClientRect().width);
    replace(embed => ({ ...embed, width: embed.width ? null : Math.max(1, Math.round(width * 0.75)) }));
  });
  size.dataset.resizeImage = "";
  const clampedWidth = width => Math.max(1, Math.min(imageAreaWidth(root), Math.max(48, Math.round(width))));
  size.addEventListener("pointerdown", event => {
    if (event.button !== 0) return;
    const startX = event.clientX, startWidth = wrap.getBoundingClientRect().width;
    let width = startWidth;
    draggedSize = false;
    size.setPointerCapture(event.pointerId);
    const move = event => {
      if (Math.abs(event.clientX - startX) < 3 && !draggedSize) return;
      draggedSize = true;
      width = clampedWidth(startWidth + event.clientX - startX);
      wrap.style.width = `${width}px`;
    };
    const end = event => {
      size.removeEventListener("pointermove", move);
      size.removeEventListener("pointerup", end);
      size.removeEventListener("pointercancel", end);
      const original = current()?.embed.width;
      if (event.type === "pointercancel") wrap.style.width = original ? `${original}px` : "";
      else if (draggedSize) replace(embed => ({ ...embed, width }));
      setTimeout(() => { draggedSize = false; }, 0);
    };
    size.addEventListener("pointermove", move);
    size.addEventListener("pointerup", end);
    size.addEventListener("pointercancel", end);
  });
  size.addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const delta = event.key === "ArrowLeft" ? -16 : 16;
    const width = clampedWidth(wrap.getBoundingClientRect().width + delta);
    replace(embed => ({ ...embed, width }));
  });
  const remove = control("Удалить изображение", Trash2, () => {
    finishCrop(false);
    const value = current();
    if (!value) return;
    const file = attachmentByTarget(value.embed.src);
    if (file) root.dispatchEvent(new CustomEvent("hub:remove-attachment", { bubbles: true, detail: file }));
    else view.dispatch({ changes: { from: value.line.from, to: Math.min(value.line.to + 1, view.state.doc.length) }, userEvent: "delete" });
  });
  remove.dataset.removeImage = "";
  tools.addEventListener("mousedown", event => event.stopPropagation());
  clip.addEventListener("mousedown", event => {
    if (event.button !== 0 || crop) return;
    pickImage(root);
    if (root.dataset.kind !== "video") event.preventDefault();
    view.focus();
  });
  if (root.dataset.kind !== "video") clip.addEventListener("dblclick", () => { if (!crop) void open(); });
  root.append(tools);
}
