// The editor replaces tab nodes when a note opens, closes or changes title.
const strip = document.getElementById("note-tabs");
const back = document.getElementById("tabs-back");
const next = document.getElementById("tabs-next");
const observer = new ResizeObserver(measure);
observer.observe(strip);
observer.observe(strip.parentElement);
new MutationObserver(measure).observe(strip, { childList: true, subtree: true, characterData: true });

function measure() {
  // Count both arrow widths even when visible, so removing one tab can hide both.
  const gap = el => parseFloat(getComputedStyle(el).columnGap) || 0;
  const available = strip.clientWidth + back.offsetWidth + next.offsetWidth + (back.hidden ? 0 : 2 * gap(strip.parentElement));
  const items = Array.from(strip.children);
  const width = items.reduce((sum, item) => sum + item.offsetWidth, 0) + Math.max(0, items.length - 1) * gap(strip);
  const hide = !available || width <= available + 1;
  if (back.hidden !== hide) {
    back.hidden = next.hidden = hide;
    if (!hide) strip.querySelector('[aria-selected="true"]')?.parentElement.scrollIntoView({block:"nearest",inline:"nearest"});
  }
  updateArrows();
}
function updateArrows() {
  back.disabled = strip.scrollLeft < 1;
  next.disabled = strip.scrollLeft + strip.clientWidth >= strip.scrollWidth - 1;
}
function scroll(direction) {
  strip.scrollBy({ left: direction * Math.max(80, strip.clientWidth * 0.8) });
}
back.onclick = () => scroll(-1);
next.onclick = () => scroll(1);
strip.addEventListener("scroll", updateArrows, { passive: true });
strip.addEventListener("wheel", event => {
  if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
  const before = strip.scrollLeft;
  strip.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? strip.clientWidth : 1);
  if (before !== strip.scrollLeft) event.preventDefault();
}, { passive: false });
document.fonts.ready.then(measure);
