/* command.js — командная строка Ctrl+K: приложение, команда или запись из корзины, не трогая мышь.
   ↑/↓ — выбор, Enter — открыть, Tab — к следующей группе, Esc — закрыть, Ctrl+Enter — в корзину как мысль.
   Набрано не в той раскладке — хаб предлагает исправленный запрос («ktdbfafy» → «левиафан»).

   ctx: {
     apps(): [{ id, name, icon }]          — в порядке меню
     items(): [{ id, text, tags }]         — корзина
     commands: [{ id, label, icon, keys?, meta?, run() }]
     recent(): [id приложения]             — последние открытые
     openApp(id), openItem(id), capture(text)
     iconHTML(icon)
   } */
import {measure} from "./performance.js";
import {ranked,collect,find,dateOf,labels,openLinks,visit,candidateQueries,filtered} from "./discovery.js";
const H = window.HubUI;
const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const LIMIT = 8;

/* раскладка: латиница ↔ кириллица по клавишам */
const EN = "`qwertyuiop[]asdfghjkl;'zxcvbnm,.";
const RU = "ёйцукенгшщзхъфывапролджэячсмитьбю";
export function switchLayout(s) {
  let out = "";
  for (const ch of String(s)) {
    const low = ch.toLowerCase(), up = ch !== low;
    let i = EN.indexOf(low), r = null;
    if (i >= 0) r = RU[i];
    else if ((i = RU.indexOf(low)) >= 0) r = EN[i];
    out += r == null ? ch : up ? r.toUpperCase() : r;
  }
  return out;
}

const norm = s => String(s).toLowerCase().replace(/ё/g, "е");
/* совпадение: по началу слова лучше, чем в середине; ничего — -1 */
function score(text, q) {
  const t = norm(text), i = t.indexOf(q);
  if (i < 0) return -1;
  return (i === 0 ? 3 : /[\s«"(#-]/.test(t[i - 1]) ? 2 : 1) * 1000 - Math.min(i, 999);
}
function mark(text, q) {
  const i = norm(text).indexOf(q);
  if (!q || i < 0) return esc(text);
  return esc(text.slice(0, i)) + "<mark>" + esc(text.slice(i, i + q.length)) + "</mark>" + esc(text.slice(i + q.length));
}
const short = (s, n = 90) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

// Cache only the last few queries on this immutable result set. Equal ranks
// retain source order, including across keyboard pagination.
const recentResults = new WeakMap();
function matches(all,q,source) {
  const cache = recentResults.get(all) || new Map();
  const key = source + "/" + q;
  if (cache.has(key)) return cache.get(key);
  const groups = new Map();
  const ordered=ranked.get(all)===q;
  for (const hit of find(all,q,source)) {
    if(ordered){
      if(!groups.has(hit.ns))groups.set(hit.ns,[]);
      groups.get(hit.ns).push(hit);
      continue;
    }
    if (!groups.has(hit.ns)) groups.set(hit.ns,[[],[],[]]);
    const title = norm(hit.title);
    groups.get(hit.ns)[title===q ? 0 : title.startsWith(q) ? 1 : 2].push(hit);
  }
  if(!ordered) for (const [ns,buckets] of groups) groups.set(ns,buckets[0].concat(buckets[1],buckets[2]));
  if (cache.size>=4) cache.delete(cache.keys().next().value);
  cache.set(key,groups);
  recentResults.set(all,cache);
  return groups;
}

function search(ctx, raw, all, source="") {
  const q = norm(raw.trim());
  const groups = [];
  if (!q) {
    const recent = ctx.recent().map(id => ctx.apps().find(a => a.id === id)).filter(Boolean).slice(0, 4);
    if (recent.length) groups.push({ title: "Недавнее", rows: recent.map(a => ({ icon: a.icon, html: esc(a.name), meta: "приложение", run: () => ctx.openApp(a.id) })) });
    groups.push({ title: "Команды", rows: ctx.commands.map(c => ({ icon: c.icon, html: esc(c.label), meta: c.meta, keys: c.keys, run: c.run })) });
    return groups;
  }
  const pick = (list, text) => list.map(x => ({ x, s: score(text(x), q) })).filter(r => r.s >= 0).sort((a, b) => b.s - a.s).map(r => r.x);
  const apps = pick(ctx.apps(), a => a.name);
  if (!source && apps.length) groups.push({ title: "Приложения", rows: apps.map(a => ({ icon: a.icon, html: mark(a.name, q), meta: "приложение", run: () => ctx.openApp(a.id) })) });
  const cmds = pick(ctx.commands, c => c.label + " " + (c.words || ""));
  if (!source && cmds.length) groups.push({ title: "Команды", rows: cmds.map(c => ({ icon: c.icon, html: mark(c.label, q), meta: c.meta, keys: c.keys, run: c.run })) });
  if (all) {
    const bySource = matches(all,q,source);
    for (const [ns, title] of Object.entries(labels)) {
      const rows = bySource.get(ns);
      if (!rows) continue;
      groups.push({ title, rows, format: r => ({
        key: r.key,
        icon: ns === "inbox" ? "inbox" : "search",
        html: mark(short(r.title), q),
        meta: short([dateOf(r.date), ...r.tags.map(t => "#" + t)].filter(Boolean).join(" "), 35),
        run: () => visit(r, ctx),
        link: r.linkConflict ? null : () => openLinks(r, all, ctx),
      }) });
    }
  }
  return groups;
}

const kbd = keys => (keys || []).map(k => `<kbd class="hub-kbd">${esc(k)}</kbd>`).join("");

export function openCommand(ctx) {
  const old = document.querySelector("dialog.hub-command");
  if (old && old.open) { old.querySelector("#cmd-q").focus(); return; }
  if (old) old.remove();   // закрывается прямо сейчас
  const dlg = document.createElement("dialog");
  dlg.className = "hub-dialog hub-command";
  dlg.setAttribute("aria-label", "Команды");
  dlg.style.marginTop = "12vh";
  dlg.innerHTML = `<label class="hub-command__search"><i data-icon="search"></i>
      <input id="cmd-q" role="combobox" aria-haspopup="grid" aria-controls="cmd-list" aria-expanded="true" aria-autocomplete="list" placeholder="Поиск · #метка · @ГГГГ-ММ-ДД" aria-label="Поиск" autocomplete="off" spellcheck="false"><kbd class="hub-kbd">Esc</kbd></label>
    <label class="cmd-filter">Искать в<select class="hub-input" aria-label="Источник поиска"><option value="">Везде</option>
      ${Object.entries(labels).map(([id,title])=>`<option value="${esc(id)}">${esc(id==="inbox"?ctx.inboxName:ctx.apps().find(a=>a.id===id)?.name||title)}</option>`).join("")}</select></label>
    <p class="hub-hint hub-hint--error" role="alert" hidden></p>
    <div class="hub-command__list" aria-label="Результаты поиска" id="cmd-list"></div>
    <div class="hub-command__foot"><span>${kbd(["↑", "↓"])} выбрать</span><span>${kbd(["Enter"])} открыть</span><span>${kbd(["Tab"])} к следующей группе</span><span>${kbd(["Esc"])} закрыть</span></div>`;
  document.body.appendChild(dlg);
  H.icons(dlg);
  const input = dlg.querySelector("#cmd-q"), list = dlg.querySelector("#cmd-list");
  const failure = dlg.querySelector("[role=alert]");
  const scope=dlg.querySelector(".cmd-filter select");
  scope.onchange=()=>{
    if (loadedScope || pending) invalidate();
    else { pages.clear(); active=0; render(); }
    input.focus();
  };
  const pages = new Map();
  let all, preview, loadedScope="", pending=false, dirty=false, timer;
  let rows = [], active = 0, groupStarts = [], alt = null;

  const done = fn => {
    if (input.readOnly) return;
    if (fn === toInbox) return toInbox();
    dlg.close();
    if (fn) setTimeout(() => { if (ctx.active()) fn(); }, 0);
  };
  async function toInbox() {
    const text = input.value.trim();
    if (!text || input.readOnly || !ctx.active()) return;
    input.readOnly = true;
    failure.hidden = true;
    try {
      await ctx.capture(text);
      dlg.close();
    } catch (error) {
      failure.textContent = `Не удалось сохранить — ${error.message || error}`;
      failure.hidden = false;
      input.focus();
    } finally { input.readOnly = false; }
  }

  let started=performance.now(), first=false, complete=false;
  function timing(){
    if(!input.value.trim())return;
    if(!first&&rows.some(r=>r.key)){measure("searchFirst",started);first=true;}
    if(all&&!complete){measure("searchComplete",started);complete=true;}
  }
  function render(jumpTo, keepSelection = false) {
    const selected = keepSelection && rows[active]?.key;
    const focusLinks = selected && list.contains(document.activeElement) && document.activeElement.matches("[data-links]");
    input.removeAttribute("aria-activedescendant");
    const q = input.value;
    const groups = search(ctx, q, all || preview, scope.value);
    rows = []; groupStarts = []; alt = null;
    list.setAttribute("aria-busy", String((pending || !!timer) && !all));
    input.setAttribute("aria-expanded", String(groups.length > 0));
    list.setAttribute("role", groups.length ? "grid" : "group");
    if (!groups.length && (pending || timer) && !all) {
      list.innerHTML = '<p class="hub-hint" role="status">Ищем в приложениях…</p>';
      return;
    }
    if (!groups.length) {
      const fixed = switchLayout(q.trim());
      alt = fixed && search(ctx, fixed, all, scope.value).length ? fixed : null;
      list.innerHTML = `<div class="hub-empty"><i data-icon="search" class="hub-empty__icon"></i><h2 class="hub-empty__title" style="font-size:var(--font-size-2xl)">Ничего не нашлось</h2>
        <p class="hub-empty__text">${alt ? "Похоже, запрос набран в другой раскладке." : "Можно положить набранное в корзину, чтобы не пропало."}</p>
        <div class="hub-btn-row" style="justify-content:center;margin-top:var(--space-3)">
          ${alt ? `<button class="hub-btn hub-btn--primary" type="button" data-cmd="alt">Искать «${esc(alt)}» ${kbd(["Enter"])}</button>` : ""}
          <button class="hub-btn ${alt ? "hub-btn--quiet" : "hub-btn--primary"}" type="button" data-cmd="inbox">В корзину как мысль ${kbd(["Ctrl", "Enter"])}</button></div></div>`;
      H.icons(list);
      timing();
      return;
    }
    let html = "";
    const heading = title => `<div class="hub-menu__label" role="row"><span role="rowheader">${esc(title)}</span></div>`;
    function showPage(title, start) {
      pages.set(title, start);
      render(title);
      input.focus({preventScroll:true});
    }
    function pageControl(title, target, next) {
      const label = next ? "Следующие" : "Предыдущие";
      const index = rows.length;
      const icon = next ? "chevron-right" : "chevron-left";
      html += `<div class="hub-menu__item" role="row" data-more="${next ? "next" : "previous"}" data-row="${index}" aria-label="${label} · ${esc(title)}">${ctx.iconHTML(icon)}<span role="gridcell">${label}</span></div>`;
      rows.push({ page: () => showPage(title, target) });
    }
    for (const g of groups) {
      const count = g.rows.length;
      const start = pages.get(g.title) || 0, end = Math.min(start + LIMIT, count);
      const range = count > LIMIT ? ` · ${start + 1}–${end} из ${count}` : "";
      html += heading(g.title + range);
      groupStarts.push(rows.length);
      if (start) pageControl(g.title, start - LIMIT, false);
      if (jumpTo === g.title) active = rows.length;
      for (let i = start; i < end; i++) {
        const r = g.format ? g.format(g.rows[i]) : g.rows[i];
        const meta = r.keys ? kbd(r.keys) : esc(r.meta);
        const links = r.link ? '<span role="gridcell"><button class="hub-btn hub-btn--sm hub-btn--quiet" type="button" data-links aria-keyshortcuts="Alt+Enter" title="Alt+Enter">Связи</button></span>' : "";
        html += `<div class="hub-menu__item" role="row" data-row="${rows.length}">${ctx.iconHTML(r.icon)}
          <span class="cmd-entry" role="gridcell"><span data-title>${r.html}</span>${meta ? `<span class="hub-menu__meta">${meta}</span>` : ""}</span>${links}</div>`;
        rows.push(r);
      }
      if (end < count) pageControl(g.title, end, true);
    }
    if (q.trim()) {
      html += heading("Корзина") + `<div class="hub-menu__item" role="row" data-row="${rows.length}"><i data-icon="lightbulb"></i><span role="gridcell">Положить «${esc(short(q.trim(), 40))}» в корзину как мысль</span><span role="gridcell" class="hub-menu__meta">${kbd(["Ctrl", "Enter"])}</span></div>`;
      groupStarts.push(rows.length);
      rows.push({ run: toInbox });
    }
    list.innerHTML = html;
    H.icons(list);
    const restored = selected ? rows.findIndex(r=>r.key===selected) : -1;
    active = restored < 0 ? Math.min(active, rows.length - 1) : restored;
    if (focusLinks && restored >= 0) list.querySelector(`[data-row="${active}"] [data-links]`)?.focus({preventScroll:true});
    highlight();
    timing();
  }
  function highlight() {
    list.querySelectorAll("[data-row]").forEach(el => {
      const on = Number(el.dataset.row) === active;
      el.classList.toggle("is-active", on);
      el.setAttribute("aria-selected", on ? "true" : "false");
      if (on) {
        el.id = "cmd-row-" + active;
        input.setAttribute("aria-activedescendant", el.id);
        el.scrollIntoView({ block: "nearest" });
      }
    });
  }
  async function load(){
    if(!input.value.trim()||pending||all)return;
    pending=true;
    const query = input.value;
    const queries = candidateQueries(query,switchLayout(query.trim()));
    let live = true, previewTimer, latestHits;
    const current = () => live && !dirty && dlg.open && ctx.active();
    try{
      await ctx.ready();
      if (!current()) return;
      const source = scope.value;
      const progress = source ? null : {
        query: query.trim(),
        update(hits) {
          if (!current() || query !== input.value) return;
          latestHits = hits;
          // Coalesce fast sources. A quick search needs only the final paint.
          previewTimer ??= setTimeout(() => {
            previewTimer = undefined;
            if (!current() || query !== input.value) return;
            preview = latestHits;
            render(undefined, true);
          }, 45);
        }
      };
      const data = await collect(ctx.enabled, current, ctx.items(), queries, source, progress, query, switchLayout(query.trim()));
      if (current()) {
        if (filtered(data) && query !== input.value) dirty = true;
        else { all = data; loadedScope = source; render(undefined, true); }
      }
    } catch {
      if (dlg.open && !dirty) {
        failure.textContent = "Не удалось выполнить поиск в приложениях";
        failure.hidden = false;
      }
    } finally {
      clearTimeout(previewTimer);
      live = false;
      preview = null;
      pending = false;
      if (dirty && dlg.open) { dirty = false; if (!timer) void load(); }
      if (!all && dlg.open) render();
    }
  }
  function invalidate(){
    if(!dlg.open)return;
    all = preview = null;
    pages.clear();
    active = 0;
    if (pending) dirty = true; else void load();
    render();
  }
  window.addEventListener("hub-search-refresh",invalidate);
  input.addEventListener("input", () => {
    started=performance.now();first=complete=false;
    preview = null;
    pages.clear();
    active = 0;
    failure.hidden = true;
    clearTimeout(timer);
    timer = null;
    if (pending) dirty = true;
    if (filtered(all)) all = null;
    if (!all && candidateQueries(input.value,switchLayout(input.value.trim()))) {
      timer = setTimeout(() => { timer = null; if (dlg.open) void load(); }, 110);
    } else void load();
    render();
  });
  dlg.addEventListener("keydown", e => {
    if (e.key === "Escape") { e.preventDefault(); dlg.close(); dlg.remove(); return; }
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); toInbox(); return; }
    if (e.key === "Enter" && e.target.closest("button")) return;
    if (e.key === "Enter") {
      e.preventDefault();
      if (alt) { input.value = alt; active = 0; render(); return; }
      const r = rows[active];
      if (r?.page) r.page();
      else if (r) done(e.altKey&&r.link?r.link:r.run);
      return;
    }
    if (!rows.length) return;
    if (e.key === "ArrowDown") { e.preventDefault(); active = (active + 1) % rows.length; highlight(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); active = (active - 1 + rows.length) % rows.length; highlight(); }
    else if (e.key === "Tab") {
      e.preventDefault();
      const dir = e.shiftKey ? -1 : 1;
      let gi = groupStarts.findLastIndex(s => s <= active);
      gi = (gi + dir + groupStarts.length) % groupStarts.length;
      active = groupStarts[gi]; highlight();
    }
  });
  list.addEventListener("click", e => {
    const b = e.target.closest("[data-cmd]");
    if (b) { if (b.dataset.cmd === "alt") { input.value = alt; active = 0; render(); input.focus(); } else toInbox(); return; }
    const row = e.target.closest("[data-row]");
    const r = row && rows[Number(row.dataset.row)];
    if (r?.page) r.page();
    else if (r) done(e.target.closest("[data-links]") ? r.link : r.run);
  });
  list.addEventListener("pointermove", e => {
    const row = e.target.closest("[data-row]");
    if (row && Number(row.dataset.row) !== active) { active = Number(row.dataset.row); highlight(); }
  });
  dlg.addEventListener("close", () => {clearTimeout(timer);window.removeEventListener("hub-search-refresh",invalidate);all=preview=null;rows=[];input.value="";list.replaceChildren();dlg.remove();});
  dlg.addEventListener("click", e => { if (e.target === dlg) dlg.close(); });
  render();
  dlg.showModal();
  input.focus();
}
