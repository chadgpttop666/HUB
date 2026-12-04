import { core } from "./core.js";
import { attachmentLimits, checkedFiles } from "./app-api.js";

const photoTypes = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp",
  avif: "image/avif", bmp: "image/bmp" };
export function photoType({ name, type }) {
  if (Object.values(photoTypes).includes(type)) return type;
  const ext = name?.split(".").at(-1)?.toLowerCase();
  return Object.hasOwn(photoTypes, ext) ? photoTypes[ext] : "";
}
export const isFileDrag = event => Array.from(event.dataTransfer?.types || []).includes("Files");
export const droppedName = path => path.split(/[\\/]/).pop();

export async function readDroppedFiles(paths, capture = false) {
  if (capture && paths.length > attachmentLimits.count) throw new Error(`Выберите до ${attachmentLimits.count} файлов`);
  const files = [];
  let total = 0;
  for (const path of paths) {
    const bytes = await core.readDroppedFile(path);
    const name = droppedName(path), file = new File([bytes], name, { type: photoType({ name }) });
    total += file.size;
    if (!capture && total > attachmentLimits.bytes) throw new Error("Общий размер файлов должен быть до 128 МБ");
    files.push(file);
    if (capture) checkedFiles(files);
  }
  return files;
}
