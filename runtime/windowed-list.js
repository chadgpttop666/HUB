// Only built-in lists of single-button rows use this renderer. Off-screen
// groups retain their measured height, not their buttons or detached DOM.
(() => {
  const size = 32;
  const observers = new WeakMap();
  window.HubRows = function (list, rows, render) {
    observers.get(list)?.disconnect();
    observers.delete(list);
    if (list._rowFocus) list.removeEventListener("focusin",list._rowFocus);
    list._rowFocus = null;
    const previous = list.contains(document.activeElement) ? document.activeElement : null;
    const attr = ["data-record","data-event","data-activity"].find(key=>previous?.hasAttribute(key));
    const key = attr && previous.getAttribute(attr);
    const oldIndex = Number(previous?.closest("li")?.getAttribute("aria-posinset")) - 1;
    const restore = () => {
      if (!key) return;
      const match = Array.from(list.querySelectorAll("button["+attr+"]")).find(b=>b.getAttribute(attr)===key);
      match?.focus({preventScroll:true});
    };
    if (rows.length <= 96 || !window.IntersectionObserver) {
      list.innerHTML = rows.map(render).join("");
      restore();
      return;
    }
    const parts = [];
    function fill(part) {
      if (!part || part.firstElementChild) return;
      const start = Number(part.dataset.offset);
      const group = document.createElement("ul");
      group.setAttribute("role","presentation");
      group.className = list.className;
      group.innerHTML = rows.slice(start,start+size).map(render).join("");
      let i = start;
      for (const row of group.children) {
        row.setAttribute("aria-setsize",rows.length);
        row.setAttribute("aria-posinset",++i);
      }
      window.HubUI.icons(group);
      part.style.height = "";
      part.append(group);
    }
    const visible = new Set();
    function release(part) {
      if (part===parts[0] || part===parts.at(-1) || visible.has(part) || !part.firstElementChild || part.contains(document.activeElement)) return;
      const height = part.getBoundingClientRect().height;
      if (!height) return;
      part.style.height = height + "px";
      part.replaceChildren();
    }
    const observer = new IntersectionObserver(entries=>{
      if (observers.get(list) !== observer) return;
      for (const entry of entries) {
        const part = entry.target;
        if (entry.isIntersecting) { visible.add(part); fill(part); }
        else { visible.delete(part); release(part); }
      }
    },{rootMargin:"1100px 0px"});
    observers.set(list,observer);
    const fragment = document.createDocumentFragment();
    for (let i=0; i<rows.length; i+=size) {
      const part = document.createElement("li");
      part.dataset.offset = i;
      part.setAttribute("role","presentation");
      part.style.display = "block";
      part.style.height = Math.min(size,rows.length-i)*80+"px";
      parts.push(part);
      fragment.append(part);
      observer.observe(part);
    }
    fill(parts[0]);
    fill(parts.at(-1));
    if (key) fill(parts[Math.floor(oldIndex/size)]);
    list.replaceChildren(fragment);
    // Materialize the next group before Tab crosses a group boundary, even
    // when the user types faster than IntersectionObserver runs.
    list._rowFocus = event=>{
      const part = event.target.closest("[data-offset]");
      if (!part) return;
      const row = event.target.closest("li");
      if (!row.previousElementSibling) fill(part.previousElementSibling);
      if (!row.nextElementSibling) fill(part.nextElementSibling);
      const prior = event.relatedTarget?.closest?.("[data-offset]");
      if (prior && prior !== part && list.contains(prior)) release(prior);
    };
    list.addEventListener("focusin",list._rowFocus);
    restore();
  };
})();
