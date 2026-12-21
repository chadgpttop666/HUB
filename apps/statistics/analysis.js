"use strict";

// Linked cards share a time range. Their input is the same clipped, local-day
// timeline as the reports, including timers, overlaps and midnight splits.
window.HubAnalysis = (() => {
  const M = window.HubDashboardModel;
  const presets = [
    { id:"distribution", title:"Время по дням", analysis:"days", chart:"bars", metric:"minutes" },
    { id:"breakdown", title:"Куда ушло время", analysis:"groups", chart:"rank", metric:"minutes", group:"category" },
    { id:"schedule", title:"Ритм занятий", analysis:"rhythm", chart:"bars", metric:"minutes" },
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
    let by = "category", priority = false, plan = false, share = false, focus, opener;
    function draw(data, ref, now, until, span, prev, error, cards, drawn) {
      const blocks = root.querySelectorAll("[data-analysis][data-card]");
      if (!blocks.length) return;
      if (priority && (!data.priorityCategories.size || !root.querySelector('[data-analysis="days"]'))) priority = false;
      const brief = root.hasAttribute("data-brief");
      const tracked = M.series({ metric:"minutes" },data,span,now);
      const all = tracked.rows;
      const calendar = M.series({metric:"plannedTime",chart:"bars",group:"day"},data,span,now);
      const schedule = calendar.daily.map(d=>d.value || 0);
      const priorSeries = ref ? M.series({metric:"minutes"},ref,prev,until) : null;
      const before = priorSeries?.rows || [];
      const cached = new Map();
      const dates = M.dates(span);
      const colors = M.activityColors([...all,...before]);
      const color = r => by==="activity" ? colors[r.activity] : data.categoryColors[r.category] || "var(--text-muted)";
      const dot = r => `<i class="swatch" style="--swatch:${esc(color(r))}"></i>`;
      const control = (key, name, on) => `<button type="button" data-filter="${key}" aria-pressed="${on}">${name}</button>`;
      const comparison = prev && ref ? `${date(prev.first)} – ${date(prev.through)}${span.partial ? " до "+stamp(until) : ""}` : "";
      const rate = M.series({metric:"processedDay"},data,span,now);
      function render() {
        const keep = row => !priority || data.priorityCategories.has(data.categoryFor(row.activity));
        const rows = all.filter(keep), past = before.filter(keep);
        const total = sum(rows), days = group(rows,"date"), groups = group(rows,by), earlier = group(past,by);
        const previous = sum(past);
        const ratio = (value, base) => base ? 100 * value / base : null;
        const percent = value => value == null ? "—" : M.format(value,"percent");
        const delta = (a,b) => a == null || b == null ? null : a-b;
        const signedNumber = n => n == null ? "—" : (n>0?"+":"") + M.format(n,"number");
        const ranked = [...new Set([...groups.keys(),...earlier.keys()])].map(key => {
          const values = groups.get(key) || [], old = earlier.get(key) || [];
          const value = sum(values), prior = sum(old);
          return {key, values, sample:values[0] || old[0], value, old:prior,
            current:share ? ratio(value,total) : value, prior:share ? ratio(prior,previous) : prior};
        }).sort((a,b)=> (ref && !brief ? Math.abs(delta(b.current,b.prior))-Math.abs(delta(a.current,a.prior)) : 0)
          || b.value-a.value || b.old-a.old);
        const diff = total - previous;
        const leaders = ranked.filter(r=> (r.value-r.old)*diff>0).sort((a,b)=>Math.abs(b.value-b.old)-Math.abs(a.value-a.old)).slice(0,2);
        const contribution = leaders.reduce((v,r)=>v+r.value-r.old,0);
        const movement = data.report.inbox || {};
        const flow = [["added","Добавлено"],["moved","Перенесено"],["trashed","В мусор"]]
          .map(([key,label])=>({label,value:(movement.days||[]).reduce((a,b)=>a+b[key],0)}));
        const metric = priority ? "priorityMinutes" : "minutes";
        // Keep menu details and downloads in sync with the linked view.
        for (const spec of cards.filter(c=>c.analysis)) {
          const kind = spec.analysis;
          const card = {...spec, metric, group:kind==="groups"?by:"day"};
          if (kind==="inbox") {
            const points = [...flow,
              {label:"Разобрано за 24 часа", value:rate.value, unit:"percent", num:rate.numerator, den:rate.denominator},
              {label:"В Корзине сейчас", value:movement.open},
              {label:"Возраст старейшей записи", value:movement.oldestHours == null ? null : movement.oldestHours*60, unit:"time"}];
            drawn.set(card.id,{card:{...spec,chart:"table",group:"summary"}, span, result:{points,unit:"count",value:null}});
            continue;
          }
          function series(input,period,time,old) {
            const key = metric + (old ? "-old" : "");
            if (!cached.has(key)) cached.set(key, priority
              ? M.series({metric,group:"day",chart:"bars"},input,period,time)
              : old ? priorSeries : tracked);
            const base = cached.get(key);
            const result = {...base, points:base.daily};
            if (kind==="rhythm") {
              const full = base.daily.filter(row => !span.partial || row.date !== period.through);
              const active = full.filter(row=>row.value>0);
              const values = base.samples;
              result.points = [
                {label:"Дней с записями · полные дни", value:full.length ? active.length : null, unit:"count"},
                {label:"Полных дней", value:full.length, unit:"count"},
                {label:"Среднее за активный полный день", value:active.length ? sum(active)/active.length : null},
                {label:"Медиана завершённых занятий", value:M.percentile(values,.5)},
                {label:"Завершённых занятий", value:values.length, unit:"count"},
              ];
              if (span.partial) result.points.push({label:"Последний день",value:base.daily.at(-1)?.value??0});
            }
            if (kind==="groups") {
              result.points=ranked.map(r=>({label:r.key, value:old?r.prior:r.current,
                ...(share?{num:old?r.old:r.value, den:old?previous:total}:{})}));
              if (share) {
                result.unit="percent";
                result.value=(old?previous:total)?100:null;
              }
            }
            return result;
          }
          if (kind==="rhythm") Object.assign(card,{chart:"table",group:"summary"});
          drawn.set(card.id,{card,span,result:series(data,span,now,false),reference:prev,
            against:ref?series(ref,prev,until,true):null, cutoff:ref&&span.partial?stamp(until):"",
            filter:priority?"Приоритет":"Всё"});
        }
        const cats = [...groups].sort((a,b)=>sum(b[1])-sum(a[1]));
        const max = Math.max(0,...dates.map(d=>sum(days.get(d)||[])));
        const earlierDays = group(past,"date");
        const oldDates = ref ? M.dates(prev) : [];
        drawn.delete("overview-plan");
        if (plan && root.querySelector('[data-analysis="days"]')) drawn.set("overview-plan",{
          card:{title:"План календаря",chart:"bars",group:"day",metric:"plannedTime"},span,result:calendar});
        const baseline = plan ? schedule : oldDates.map(d=>sum(earlierDays.get(d)||[]));
        const axis = window.HubBrief.scale(Math.max(max,...baseline),true);
        const scaleMax = brief ? axis.max : Math.max(1,max,...baseline);
        const activity = row => !focus || (focus.kind==="day" ? row.date===focus.key : row[by]===focus.key);
        const noTime = priority && !data.priorityCategories.size ? "" : `<p class="hub-muted">Нет записей за этот период. Выберите другие даты или добавьте занятие в Хроносе.</p>`;
        function bars() {
          const legend = cats.map(([name,items])=>`<span>${dot(items[0])}${esc(name)}</span>`).join("");
          const complete = span.partial ? dates.slice(0,-1) : dates;
          const gap = complete.reduce((n,d,i)=>n+sum(days.get(d)||[])-schedule[i],0);
          const planCaption = `План · ${hm(calendar.value)}${complete.length ? " · факт минус план за полные дни "+signed(gap) : " · день ещё идёт"}`;
          return `<div class="an-summary"><strong>${hm(total)}</strong>
            <div class="hub-segmented">${control("all","Всё",!priority&&!plan)}${control("priority","Приоритет",priority)}${control("plan","План",plan)}</div></div>
            ${plan?`<p class="an-caption">${planCaption}</p>`:ref?`<p class="an-caption">${signed(diff)}${previous ? " ("+signedNumber(ratio(diff,previous))+"%)" : ""} · ранее ${hm(previous)} · ${comparison}</p>`:error?`<p>${esc(error)}</p>`:""}
            ${tracked.overlap&&!priority?`<p class="an-caption">Пересечения · ${hm(tracked.overlap/60000)}. Общее время учтено один раз.</p>`:""}
            ${priority&&!data.priorityCategories.size?'<p class="hub-muted">В «Категориях» отметьте нужные категории как приоритетные.</p>':""}
            ${!total&&!(plan?calendar.value:previous)?noTime:`<div class="an-legend" tabindex="0" role="region" aria-label="Обозначения на графике">${legend}${plan?'<span><i class="an-key"></i>План</span>':ref?'<span><i class="an-key"></i>Ранее</span>':""}</div><div class="an-bars">${dates.map((d,i)=>{
              const entries=days.get(d)||[], value=sum(entries);
              const parts = group(entries,by);
              const label = new Date(d+"T12:00").toLocaleDateString("ru",{weekday:"short",day:"numeric"});
              const hint = date(d)+" · "+hm(value)+(plan ? " · план "+hm(schedule[i]) : ref ? " · "+date(oldDates[i])+" · "+hm(baseline[i])+" · "+signed(value-baseline[i]) : "");
              return `<button type="button" data-an-day="${d}" title="${hint}" aria-description="${hint}" aria-pressed="${focus?.kind==="day"&&focus.key===d}">
                <b>${duration(value)}</b><span style="height:calc(var(--plot-height,118px) * ${value/scaleMax})">${cats.map(([key])=>{
                  const section=parts.get(key)||[];
                  if (!section.length) return "";
                  const bright = sum(section.filter(activity)), v=sum(section);
                  return [bright,v-bright].map((n,i)=>n>0?`<i style="background:${esc(color(section[0]))};height:${100*n/value}%;opacity:${i?.22:1}"></i>`:"").join("");
                }).join("")}</span><small>${esc(label)}${plan||ref?`<i class="an-marker" style="bottom:calc(100% + var(--marker-gap,6px) + var(--plot-height,118px) * ${baseline[i]/scaleMax})"></i>`:""}</small></button>`;
            }).join("")}</div>`}`;
        }
        function table() {
          const value = n => share ? percent(n) : hm(n);
          const fraction = Math.abs(contribution) <= Math.abs(diff) && diff ? " · "+Math.round(100*contribution/diff)+"% изменения" : "";
          const change = r => {
            const d=delta(r.current,r.prior);
            return d==null?"—":share?signedNumber(d)+" п. п.":signed(d);
          };
          const scale = Math.max(1,...ranked.map(r=>ref?Math.abs(delta(r.current,r.prior)):r.value));
          if (brief) return `<div class="an-summary"><div class="hub-segmented">${control("category","Категории",by==="category")}${control("activity","Дела",by==="activity")}</div>
            <div class="hub-segmented">${control("time","Время",!share)}${control("share","Доля",share)}</div></div>
            ${!ranked.length?noTime:`<div class="brief-row an-caption"><span>${by==="activity"?"Занятие":"Категория"}</span><span>${share?"Доля":"Время"}</span><span>${ref?"Изменение":share?"Время":"Доля"}</span></div>
            <div class="brief-rows">${ranked.map((r,i)=>`<button type="button" class="brief-row" data-an-group="${i}" aria-pressed="${focus?.kind==="group"&&focus.key===r.key}" title="${ref?"Ранее · "+value(r.prior):r.values.length+" зап."}">
              <span style="--swatch:${esc(color(r.sample))}">${esc(r.key)}<i style="--pct:${100*r.value/(total||1)}%"></i></span>
              <b>${value(r.current)}</b><span>${ref?change(r):share?hm(r.value):percent(ratio(r.value,total))}</span></button>`).join("")}</div>`}`;
          return `<div class="an-summary"><div class="hub-segmented">${control("category","Категории",by==="category")}${control("activity","Дела",by==="activity")}</div>
            <div class="hub-segmented">${control("time","Время",!share)}${control("share","Доля",share)}</div></div>
            ${ref&&leaders.length?`<p class="an-caption">Наибольший ${diff>0?"прирост":"спад"} · ${leaders.map(r=>esc(r.key)).join(" и ")} · ${signed(contribution)}${fraction}</p>`:""}
            ${!ranked.length?noTime:`<div class="an-row an-label"><span>За период</span><span>${ref?"Было":"Записей"}</span><span>${ref?"Стало":"Итого"}</span><span>${ref?"Разница":share?"Время":"Доля"}</span></div>
            <div class="an-scroll">${ranked.map((r,i)=>`<button type="button" data-an-group="${i}" class="an-row" aria-pressed="${focus?.kind==="group"&&focus.key===r.key}">
              <span>${dot(r.sample)}${esc(r.key)}<i class="an-share" style="background:${esc(color(r.sample))};width:${100*(ref?Math.abs(delta(r.current,r.prior)):r.value)/scale}%"></i></span>
              <span>${ref?value(r.prior):r.values.length}</span><b>${value(r.current)}</b><span>${ref?change(r):share?hm(r.value):percent(ratio(r.value,total))}</span></button>`).join("")}</div>`}`;
        }
        function rhythm() {
          if (!days.size) return noTime;
          const peak = dates.find(d=>sum(days.get(d)||[])===max);
          const full = dates.filter(d=>!span.partial||d!==span.through);
          const active = full.filter(d=>days.has(d));
          const average = active.length ? hm(active.reduce((sumTime,d)=>sumTime+sum(days.get(d)),0)/active.length) : "—";
          const samples = (cached.get(metric)||tracked).samples;
          const important = rows.filter(r=>data.priorityCategories.has(data.categoryFor(r.activity)));
          return `<div class="an-inbox"><div>Дней с записями${span.partial?" · по вчерашний день":""}<strong>${full.length?active.length+" из "+full.length:"—"}</strong></div>
            <div>В среднем за активный день${span.partial?" · без текущего":""}<strong>${average}</strong></div></div>
            ${span.partial?`<p class="an-caption">Сегодня к ${stamp(now)} · ${hm(sum(days.get(span.through)||[]))}</p>`:""}
            ${samples.length?`<p class="an-caption">Медиана завершённых занятий · ${hm(M.percentile(samples,.5))} · всего ${samples.length}</p>`:""}
            ${!priority&&data.priorityCategories.size?`<p class="an-caption">Приоритет · ${hm(sum(important))} · ${percent(ratio(sum(important),total))}</p>`:""}
            <button type="button" class="an-drill" data-an-day="${peak}">Больше всего времени · ${date(peak)} · ${hm(max)} →</button>`;
        }
        function inbox() {
          const age=movement.oldestHours;
          return `<div class="an-inbox">${flow.map(({label,value})=>
            `<div>${label}<strong>${value}</strong></div>`).join("")}</div>
            <p class="an-caption">Разобрано за 24 часа · ${rate.denominator?percent(rate.value)+" · "+rate.numerator+" из "+rate.denominator:"нет данных"}</p>
            <p class="an-caption">Сейчас в Корзине · ${movement.open??"—"}${age!=null?" · старейшая запись "+(age===0?"менее часа":age+" ч"):""}</p>`;
        }
        for (const block of blocks) {
          const box = block.querySelector("[data-chart]");
          const kind = block.dataset.analysis;
          box.innerHTML = ({days:bars,groups:table,rhythm,inbox})[kind]();
          if (brief && kind==="days") {
            const bars = box.querySelector(".an-bars");
            if (bars) bars.outerHTML=axis.wrap(bars.outerHTML);
          }
          box.onclick = e=>{
            const btn=e.target.closest("button");
            if (!btn) return;
            const a=btn.dataset;
            opener=btn;
            if (a.filter) {
              if (["category","activity"].includes(a.filter)) by=a.filter;
              else if (["time","share"].includes(a.filter)) share=a.filter==="share";
              else { priority=a.filter==="priority"; plan=a.filter==="plan"; }
              focus=null;
              render();
              box.querySelector(`[data-filter="${a.filter}"]`)?.focus({preventScroll:true});
              return;
            }
            if (a.anDay) focus={kind:"day",key:a.anDay};
            if (a.anGroup) focus={kind:"group",key:ranked[a.anGroup].key};
            render();
            root.querySelector(".an-close")?.focus({preventScroll:true});
            const detail=root.querySelector(".an-detail");
            if (detail && detail.getBoundingClientRect().bottom>innerHeight) detail.scrollIntoView({block:"nearest"});
          };
        }
        const grid=root.querySelector(".dashboard-grid");
        if (brief) {
          const label = priority ? "На приоритетные занятия" : "На занятия";
          const lead = ref && Math.round(diff) ? `${label} ушло на ${hm(Math.abs(diff))} ${diff>0?"больше":"меньше"}, чем за период сравнения.` :
            `${label} ушло ${hm(total)}. Дней с занятиями · ${days.size} из ${dates.length}.`;
          const fraction = Math.abs(contribution)<=Math.abs(diff) && diff ? " ("+Math.round(100*contribution/diff)+" % изменения)" : "";
          const detail = ref && leaders.length && Math.round(diff) ?
            `${diff>0?"Наибольший прирост":"Наибольшее снижение"} — ${leaders.map(r=>"«"+r.key+"»").join(" и ")} · ${signed(contribution)}${fraction}.` :
            ranked[0]?.value ? `Больше всего времени заняло «${ranked[0].key}» · ${hm(ranked[0].value)}.` : "";
          window.HubBrief.story(grid,dates.length,[lead,detail]);
        }
        grid.querySelector(".an-detail")?.remove();
        grid.classList.toggle("an-inspecting",!!focus);
        if (!focus) return;
        const day=focus.kind==="day";
        const selected = rows.filter(activity);
        const oldDay=day && oldDates[dates.indexOf(focus.key)];
        const oldRows=past.filter(row=>day ? row.date===oldDay : row[by]===focus.key);
        const detail=document.createElement("aside");
        detail.className="an-detail stats-panel";
        detail.innerHTML=`<div class="an-summary"><h3>${day?date(focus.key):esc(focus.key)}</h3><button type="button" class="an-close hub-btn hub-btn--sm hub-btn--quiet">Закрыть ×</button></div>
          <strong>${hm(sum(selected))}</strong>
          ${day && plan ? `<p class="an-caption">В календаре · ${hm(schedule[dates.indexOf(focus.key)])}</p>
          ${data.report.plans.filter(p=>p.date===focus.key && p.minutes).map(p=>`<div class="an-line"><span>${esc(p.time)} · ${esc(p.title)}</span><b>${hm(p.minutes)}</b></div>`).join("")}` : ""}
          ${ref?`<p class="an-caption">Ранее · ${day?date(oldDay):comparison} · ${hm(sum(oldRows))} · изменение ${signed(sum(selected)-sum(oldRows))}</p>`:""}
          ${selected.map(r=>`<div class="an-line"><span>${dot(r)}${esc(r.activity)}<small>${day?esc(r.category):date(r.date)} · ${stamp(r.start)}–${stamp(r.end)}</small></span><b>${hm(r.value)}</b></div>`).join("")}`;
        if (oldRows.length) detail.insertAdjacentHTML("beforeend",`<details><summary>Предыдущие занятия · ${oldRows.length}</summary>
          ${oldRows.map(r=>`<div class="an-line"><span>${dot(r)}${esc(r.activity)}<small>${date(r.date)} · ${stamp(r.start)}–${stamp(r.end)}</small></span><b>${hm(r.value)}</b></div>`).join("")}</details>`);
        const paired = [...grid.children].filter(n=>["days","groups"].includes(n.dataset.analysis));
        const anchor = paired[1] || paired[0] || grid.querySelector("[data-analysis]");
        anchor.after(detail);
        detail.onclick = e=>{
          if (e.target.closest(".an-close")) {
            focus=null; render();
            const btns=[...grid.querySelectorAll("[data-an-group],[data-an-day]")];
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
