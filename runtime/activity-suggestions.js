// Shared by the sandboxed journal, Today and the desktop quick window.
(() => {
  const clean = text => text.trim().replace(/\s+/gu," ").toLowerCase().replaceAll("ё","е");
  function index(records, pins) {
    const names = new Map();
    function add(name, time, pin) {
      if (typeof name !== "string" || name.length > 180) return;
      const key = clean(name);
      if (!key) return;
      let item = names.get(key);
      if (!item) {
        item = {key,name,count:0,at:0,pin:false};
        names.set(key,item);
      }
      if (!item.pin && (pin || time > item.at)) item.name = name;
      if (pin) item.pin = true;
      else { item.count++; item.at = Math.max(time,item.at); }
    }
    for (const pin of pins) add(pin,0,true);
    for (const row of records) if (row?.startedAt) add(row.name,row.startedAt,false);
    return query => {
      const q = clean(query), best = [];
      if (!q) return [];
      const word = " " + q;
      for (const item of names.values()) {
        if (!item.key.includes(q)) continue;
        const rank = item.key.startsWith(q) ? 0 : item.key.includes(word) ? 1 : 2;
        const pos = best.findIndex(b => (rank-b.rank || b.pin-item.pin || b.count-item.count ||
          b.at-item.at || item.key.localeCompare(b.key,"ru")) < 0);
        if (pos >= 0 || best.length < 5) best.splice(pos < 0 ? best.length : pos,0,{...item,rank});
        if (best.length > 5) best.pop();
      }
      return best.map(item => item.name);
    };
  }
  let serial = 0;
  function bind(input, lookup) {
    const list = document.createElement("div");
    list.className = "activity-options";
    list.hidden = true;
    list.id = "activity-options-" + ++serial;
    list.setAttribute("role","listbox");
    list.setAttribute("aria-label","Названия занятий");
    (input.closest("dialog") || document.body).append(list);
    input.autocomplete = "off";
    input.setAttribute("role","combobox");
    input.setAttribute("aria-autocomplete","list");
    input.setAttribute("aria-controls",list.id);
    let revision = 0, selected = -1, composing = false, timer;
    function close() {
      revision++;
      clearTimeout(timer);
      selected = -1;
      input.removeAttribute("aria-activedescendant");
      input.setAttribute("aria-expanded","false");
      list.hidden = true;
      list.replaceChildren();
    }
    function position() {
      if (list.hidden) return;
      const r = input.getBoundingClientRect(), viewport = window.visualViewport;
      const top = viewport?.offsetTop || 0, height = viewport?.height || innerHeight;
      const below = height + top - r.bottom, above = r.top - top;
      const up = below < 190 && above > below;
      list.style.width = Math.min(innerWidth - 16,Math.max(230,r.width)) + "px";
      list.style.left = Math.max(8,Math.min(r.left,innerWidth-list.offsetWidth-8)) + "px";
      list.style.maxHeight = Math.max(44,Math.min(250,(up ? above : below)-10)) + "px";
      list.style.top = (up ? r.top - list.offsetHeight - 4 : r.bottom + 4) + "px";
    }
    function update() {
      close();
      const request = revision, value = input.value;
      if (composing || !value.trim() || input.readOnly || input !== document.activeElement) return;
      timer = setTimeout(async () => {
        let options;
        try { options = await lookup(value); } catch { return; }
        if (request !== revision || input !== document.activeElement || value !== input.value || !options?.length) return;
        for (const name of options) {
          const option = document.createElement("div");
          option.id = list.id + "-" + list.childElementCount;
          option.setAttribute("role","option");
          option.setAttribute("aria-selected","false");
          option.textContent = name;
          list.append(option);
        }
        list.hidden = false;
        input.setAttribute("aria-expanded","true");
        position();
      },35);
    }
    function accept(option) {
      input.value = option.textContent;
      input.setSelectionRange(input.value.length,input.value.length);
      close();
    }
    // Keep the option mounted through the click. Removing it on touchstart
    // retargets the compatibility click to a quick-launch button underneath.
    list.onmousedown = event => event.preventDefault();
    list.onpointerdown = event => { if (event.button === 0) event.preventDefault(); };
    list.onclick = e => { if (e.target.parentElement === list) accept(e.target); };
    input.addEventListener("compositionstart",()=>{ composing = true; close(); });
    input.addEventListener("compositionend",()=>{ composing = false; update(); });
    input.addEventListener("input",update);
    input.addEventListener("blur",close);
    input.addEventListener("keydown",event => {
      if (event.isComposing || composing || event.keyCode === 229) return;
      const key = event.key, n = list.childElementCount;
      if (key === "Enter" && selected < 0) { close(); return; }
      if (!n || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
      if (!["ArrowDown","ArrowUp","Tab","Enter","Escape"].includes(key)) return;
      event.preventDefault();
      event.stopPropagation();
      if (key === "Escape") return close();
      if (key === "Tab" || key === "Enter") return accept(list.children[Math.max(0,selected)]);
      selected = (selected < 0 ? (key === "ArrowDown" ? 0 : n - 1) : (selected + (key === "ArrowDown" ? 1 : -1) + n) % n);
      for (const [i,el] of [...list.children].entries()) el.setAttribute("aria-selected",String(i === selected));
      const option = list.children[selected];
      input.setAttribute("aria-activedescendant",option.id);
      option.scrollIntoView({block:"nearest"});
    });
    const abort = new AbortController();
    const opts = {signal:abort.signal,capture:true};
    window.addEventListener("resize",position,opts);
    window.addEventListener("scroll",position,opts);
    window.visualViewport?.addEventListener("resize",position,opts);
    input.closest("form")?.addEventListener("submit",close);
    close();
    return {close,update,dispose(){ close(); abort.abort(); list.remove(); }};
  }
  window.HubActivitySuggestions = {index,bind};
})();
