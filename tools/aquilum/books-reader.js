import { openReader } from "./reader.js";
import { openPdf } from "./pdf-reader.js";
import "./document-reader.css";

export function readBook(record, read, quote) {
  if (!/\.pdf$/i.test(record.name)) return openReader(record, quote, read);

  const dialog = document.getElementById("book-pdf");
  if (dialog.open) return;
  dialog.querySelector("h2").textContent = record.name;
  dialog.showModal();
  const panel = dialog.querySelector("[data-book-pdf]");
  const reader = openPdf(record, panel, read);
  dialog.addEventListener("close", () => { reader.destroy(); panel.replaceChildren(); }, { once: true });
}
