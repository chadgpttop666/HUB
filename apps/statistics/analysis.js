"use strict";

// Linked cards share a time range. Their input is the same clipped, local-day
// timeline as the reports, including timers, overlaps and midnight splits.
window.HubAnalysis = (() => {
  const M = window.HubDashboardModel;
  const presets = [
    { id:"distribution", title:"Время по дням", analysis:"days", chart:"bars", metric:"minutes" },
    { id:"breakdown", title:"Куда ушло время", analysis:"groups", chart:"rank", metric:"minutes", group:"category" },
    { id:"schedule", title:"План и факт", analysis:"plan", chart:"bars", metric:"plannedTime" },
    { id:"inbox-flow", title:"Движение в Корзине", analysis:"inbox", chart:"bars", metric:"captured" },
  ].map(card => ({...card, size:"wide"}));
  const hm = minutes => M.format(minutes || 0, "time");
  const sum = rows => rows.reduce((a,b) => a + b.value, 0);
  const signed = n => (n > 0 ? "+" : n < 0 ? "−" : "") + hm(Math.abs(n));
  const date = d => new Date(d + "T12:00").toLocaleDateString("ru", { day:"numeric",month:"short" });
  const stamp = t => new Date(t).toLocaleTimeString("ru", { hour:"2-digit", minute:"2-digit" });
  const duration = m => Math.floor(Math.round(m)/60) + ":" + String(Math.round(m)%60).padStart(2,"0");
  const group = (rows, key) => {
    const groups = new Map();
    for (const row of rows) {
      if (!groups.has(row[key])) groups.set(row[key],[]);
      groups.get(row[key]).push(row);
    }
    return groups;
  };
  function bind(root, esc) {
    let by = "category", priority = false, focus, opener;
    function draw(data, ref, now, until, span, prev, error) {
      const blocks = root.querySelectorAll("[data-analysis]");
      if (!blocks.length) return;
      if (priority && !data.priorityCategories.size) priority = false;
      const all = M.series({ metric:"minutes" },data,span,now).rows;
      const before = ref ? M.series({metric:"minutes"},ref,prev,until).rows : [];
      const dates = M.dates(span);
      const full = group(all,"date");
      const planned = new Map(dates.map(d=>[d,0]));
      for (const p of data.report.plans) planned.set(p.date,planned.get(p.date)+(p.minutes||0));
      const color = r => data.categoryColors[r.category] || "var(--text-muted)";
      const dot = r => `<i class="swatch" style="--swatch:${esc(color(r))}"></i>`;
      const control = (key, name, on) => `<button type="button" data-filter="${key}" aria-pressed="${on}">${name}</button>`;
      const comparison = prev && ref ? `${date(prev.first)} – ${date(prev.through)}${span.partial ? " до "+stamp(until) : ""}` : "";
      function render() {
        const keep = row => !priority || data.priorityCategories.has(data.categoryFor(row.activity));
        const rows = all.filter(keep), past = before.filter(keep);
        const total = sum(rows), days = group(rows,"date"), groups = group(rows,by), earlier = group(past,by);
        const ranked = [...new Set([...groups.keys(),...earlier.keys()])].map(key => {
          const values = groups.get(key) || [], old = earlier.get(key) || [];
          return {key, values, sample:values[0] || old[0], value:sum(values), old:sum(old)};
        }).sort((a,b)=>b.value-a.value || b.old-a.old);
        const cats = [...group(rows,"category")].sort((a,b)=>sum(b[1])-sum(a[1]));
        const max = Math.max(1,...dates.map(d=>sum(days.get(d)||[])));
        const activity = row => !focus || (focus.kind==="day" ? row.date===focus.key : focus.kind==="plan" || row[by]===focus.key);
        const noTime = priority && !data.priorityCategories.size ? "" : `<p class="hub-muted">Нет записей за этот период. Выберите другие даты или добавьте занятие в Хроносе.</p>`;
        function bars() {
          const legend = cats.map(([name,items])=>`<span>${dot(items[0])}${esc(name)}</span>`).join("");
          return `<div class="an-summary"><strong>${hm(total)}</strong>
            <div class="hub-segmented">${control("all","Всё",!priority)}${control("priority","Приоритет",priority)}</div></div>
            ${ref?`<p class="an-caption">${signed(total-sum(past))} к периоду ${comparison}</p>`:error?`<p>${esc(error)}</p>`:""}
            ${priority&&!data.priorityCategories.size?'<p class="hub-muted">В «Категориях» отметьте нужные категории как приоритетные.</p>':""}
            ${!total?noTime:`<div class="an-legend">${legend}</div><div class="an-bars">${dates.map(d=>{
              const entries=days.get(d)||[], value=sum(entries);
              const parts = group(entries,"category");
              const label = new Date(d+"T12:00").toLocaleDateString("ru",{weekday:"short",day:"numeric"});
              return `<button type="button" data-an-day="${d}" aria-description="${date(d)} · ${hm(value)}" aria-pressed="${focus?.kind==="day"&&focus.key===d}">
                <b>${duration(value)}</b><span style="height:${value/max*118}px">${cats.map(([key])=>{
                  const section=parts.get(key)||[];
                  if (!section.length) return "";
                  const bright = sum(section.filter(activity)), v=sum(section);
                  return [bright,v-bright].map((n,i)=>n>0?`<i style="background:${esc(color(section[0]))};height:${100*n/value}%;opacity:${i?.22:1}"></i>`:"").join("");
                }).join("")}</span><small>${esc(label)}</small></button>`;
            }).join("")}</div>`}`;
        }
        function table() {
          return `<div class="hub-segmented">${control("category","Категории",by==="category")}${control("activity","Дела",by==="activity")}</div>
            ${!ranked.length?noTime:`<div class="an-row an-label"><span>За период</span><span>Доля</span><span>Время</span><span>${ref?"Разница":"Записей"}</span></div>
            <div class="an-scroll">${ranked.map((r,i)=>`<button type="button" data-an-group="${i}" class="an-row" aria-pressed="${focus?.kind==="group"&&focus.key===r.key}">
              <span>${dot(r.sample)}${esc(r.key)}<i class="an-share" style="background:${esc(color(r.sample))};width:${100*r.value/(ranked[0].value||1)}%"></i></span>
              <span>${total?Math.round(r.value*100/total)+"%":"—"}</span><b>${hm(r.value)}</b><span>${ref?signed(r.value-r.old):r.values.length}</span></button>`).join("")}</div>`}`;
        }
        function plan() {
          const t = sum(all), p = [...planned.values()].reduce((a,b)=>a+b,0);
          const diffs = dates.map(d=>({d,v:sum(full.get(d)||[])-planned.get(d)})).sort((a,b)=>Math.abs(b.v)-Math.abs(a.v));
          return `${[p,t].map((v,i)=>`<div class="an-meter"><span>${i?"Хронос":"Календарь"}</span><span><i style="background:var(${i?"--accent":"--info"});width:${100*v/Math.max(1,p,t)}%"></i></span><b>${hm(v)}</b></div>`).join("")}
          <button type="button" class="an-drill" data-an-plan>По дням · ${signed(t-p)} →</button>
          <p class="an-caption">${p && diffs[0].v?"Больше всего отличаются записи за "+date(diffs[0].d)+" · "+signed(diffs[0].v):p?"Длительности совпадают":"В календаре нет событий с длительностью"}</p>`;
        }
        function inbox() {
          const days=data.report.inbox?.days||[];
          return `<div class="an-inbox">${[["added","Добавлено"],["moved","Перенесено"],["trashed","В мусор"]].map(([key,title])=>
            `<div>${title}<strong>${days.reduce((a,b)=>a+b[key],0)}</strong></div>`).join("")}</div>`;
        }
        for (const block of blocks) {
          const box = block.querySelector("[data-chart]");
          const kind = block.dataset.analysis;
          box.innerHTML = ({days:bars,groups:table,plan,inbox})[kind]();
          box.onclick = e=>{
            const btn=e.target.closest("button");
            if (!btn) return;
            const a=btn.dataset;
            opener=btn;
            if (a.filter) {
              if (["category","activity"].includes(a.filter)) by=a.filter;
              else priority=a.filter==="priority";
              focus=null;
              render();
              box.querySelector(`[data-filter="${a.filter}"]`)?.focus({preventScroll:true});
              return;
            }
            if (a.anDay) focus={kind:"day",key:a.anDay};
            if (a.anGroup) focus={kind:"group",key:ranked[a.anGroup].key};
            if ("anPlan" in a) focus={kind:"plan"};
            render();
            root.querySelector(".an-close")?.focus({preventScroll:true});
            const detail=root.querySelector(".an-detail");
            if (detail && detail.getBoundingClientRect().bottom>innerHeight) detail.scrollIntoView({block:"nearest"});
          };
        }
        const grid=root.querySelector(".dashboard-grid");
        grid.querySelector(".an-detail")?.remove();
        grid.classList.toggle("an-inspecting",!!focus);
        if (!focus) return;
        const isPlan=focus.kind==="plan", day=focus.kind==="day";
        const selected = rows.filter(activity);
        const detail=document.createElement("aside");
        detail.className="an-detail stats-panel";
        detail.innerHTML=`<div class="an-summary"><h3>${isPlan?"План и факт":day?date(focus.key):esc(focus.key)}</h3><button type="button" class="an-close hub-btn hub-btn--sm hub-btn--quiet">Закрыть ×</button></div>
          ${isPlan?`<p class="an-caption">Календарь → Хронос</p>${dates.map(d=>`<button type="button" data-schedule="${d}" class="an-line"><span>${date(d)}</span><span>${duration(planned.get(d))} → ${duration(sum(full.get(d)||[]))}</span><b>${signed(sum(full.get(d)||[])-planned.get(d))}</b></button>`).join("")}`:
          `<strong>${hm(sum(selected))}</strong>${day&&!priority?`<p class="an-caption">Календарь · ${hm(planned.get(focus.key))} · разница ${signed(sum(selected)-planned.get(focus.key))}</p>`:""}
          ${selected.map(r=>`<div class="an-line"><span>${dot(r)}${esc(r.activity)}<small>${day?esc(r.category):date(r.date)} · ${stamp(r.start)}–${stamp(r.end)}</small></span><b>${hm(r.value)}</b></div>`).join("")}`}`;
        const paired = [...grid.children].filter(n=>["days","groups"].includes(n.dataset.analysis));
        const anchor = paired[1] || paired[0] || grid.querySelector("[data-analysis]");
        anchor.after(detail);
        detail.onclick = e=>{
          const pick=e.target.closest("[data-schedule]");
          if (pick) { priority=false; focus={kind:"day",key:pick.dataset.schedule}; render(); grid.querySelector(".an-close").focus(); }
          else if (e.target.closest(".an-close")) {
            focus=null; render();
            const btns=[...grid.querySelectorAll("[data-an-group],[data-an-day],[data-an-plan]")];
            btns.find(n=>n.getAttribute("data-an-day")===opener?.getAttribute("data-an-day") && n.getAttribute("data-an-group")===opener?.getAttribute("data-an-group"))?.focus({preventScroll:true});
          }
        };
      }
      focus=null;
      render();
    }
    return {draw};
  }
  return {bind,presets};
})();
