"use strict";

// The header and the distributions always describe the whole selected range.
// Clicking a chart column only changes its own drill-down.
window.HubBrief = (() => {
  const H = window.HubUI, M = window.HubDashboardModel;
  const time = n => n == null ? "—" : M.format(n, "time");
  const number = new Intl.NumberFormat("ru", {maximumFractionDigits:1});
  const percent = (n,d) => d ? number.format(100*n/d)+" %" : "—";
  const sum = (rows,key) => rows.reduce((n,r)=>n+r[key],0);
  const esc = text => String(text).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
  const listNames = {backlog:"Бэклог",projects:"Проекты",waiting:"Ожидание",someday:"Когда-нибудь потом"};
  const ages = ["До 7 дней","8–14 дней","15–30 дней","Больше 30 дней","Нет даты"];

  function story(grid, length, lines) {
    const more = grid.hasAttribute("data-expanded");
    const panel = document.createElement("section");
    const title = length===7 ? "Итоги недели" : length===1 ? "Итоги дня" : "Итоги периода";
    panel.className = "stats-panel brief-story";
    panel.innerHTML = `<div><h2>${H.icon("chart-column")}${title}</h2>${lines.filter(Boolean).map(s=>`<p>${esc(s)}</p>`).join("")}</div>`;
    if (grid.querySelector('[data-analysis="rhythm"],[data-analysis="inbox"],[data-analysis="daily"]')) {
      const button = document.createElement("button");
      button.type="button";
      button.className="an-drill";
      const update = expanded => {
        grid.toggleAttribute("data-expanded",expanded);
        button.setAttribute("aria-expanded",String(expanded));
        button.textContent = expanded ? "Свернуть ↑" : "Подробнее →";
      };
      update(more);
      button.onclick = () => {
        update(!grid.hasAttribute("data-expanded"));
        if (grid.hasAttribute("data-expanded")) grid.querySelector('[data-analysis="rhythm"],[data-analysis="inbox"],[data-analysis="daily"]').scrollIntoView({block:"nearest"});
      };
      panel.append(button);
    }
    grid.querySelector(".brief-story")?.remove();
    const anchor = [...grid.children].filter(el=>el.matches('[data-analysis="days"],[data-analysis="groups"],.brief-rank')).at(-1);
    if (anchor) anchor.after(panel);
    else grid.prepend(panel);
  }

  function summary(root,id,data,span,now,previous,reference,until) {
    const r = data.report, rows = r.reviews, days = r.tasks.length;
    const graded = sum(rows,"graded"), hits = sum(rows,"remembered");
    const eligible = sum(r.inbox.days,"eligible"), quick = sum(r.inbox.days,"quick");
    const recall = ["layers",id==="overview" ? "Повторение" : "Помню",percent(hits,graded),
      graded ? hits+" из "+H.plural(graded,["ответа","ответов","ответов"]) : "Нет оценённых ответов"];
    const speed = ["inbox","Разбор за сутки",percent(quick,eligible),
      eligible ? quick+" из "+H.plural(eligible,["записи","записей","записей"]) : "Нет записей старше суток"];
    let cards;
    if (id==="overview") {
      const minutes = (data,span,end) => M.series({metric:"minutes"},data,span,end).value || 0;
      const total = minutes(data,span,+now);
      const change = previous && Math.round(total-minutes(previous,reference,until));
      const goals = sum(r.goals,"total"), done = sum(r.goals,"done");
      cards = [
        ["clock","Время занятий",time(total),previous ? change ? (change>0?"↑ ":"↓ ")+time(Math.abs(change)) : "Без изменений" : "По Хроносу"],
        ["circle-check","Цели",percent(done,goals),goals ? done+" из "+goals+" выполнено" : "Нет целей в зачёте"],recall,speed];
    } else if (id==="inbox-report") {
      const label = "за "+H.plural(days,["день","дня","дней"]);
      const available = r.available.lists;
      const count = (name,key) => {
        const n = days-Number(span.partial);
        const delta = previous?.report.available.lists && available && n ?
          sum(r.tasks.slice(0,n),key)-sum(previous.report.tasks.slice(0,n),key) : null;
        return [key==="created"?"list-checks":"circle-check",name,available ? sum(r.tasks,key) : "—",
          !available ? "Списки недоступны" : delta==null ? label : (delta>0?"+":"")+delta+" за полные дни"];
      };
      cards = [count("Новые задачи","created"),count("Завершено","completed"),
        ["layers","Открыто задач",available ? r.openTasks.count : "—","на сегодня"],speed];
    } else {
      const values = r.studyDays.map(d=>d.minutes).filter(Number.isFinite);
      const answers = sum(rows,"answers");
      cards = [
        ["clock","Время учёбы",time(M.aggregate(values,"sum")),"Дневник · "+values.length+" из "+days],
        ["layers","Ответы",answers,answers && answers===graded ? "Все с оценкой" : "С оценкой · "+graded],
        recall,["calendar","За учебный день",time(M.percentile(values,.5)),"Медиана по дневнику"]];
    }
    root.querySelector(".brief-values").innerHTML=cards.map(([icon,name,value,note])=>
      `<div><dt>${H.icon(icon)}${name}</dt><dd>${value}</dd><dd>${note}</dd></div>`).join("");
  }

  function breakdown(grid,id,report,span,drawn) {
    const study = id==="study-report";
    const open = report.openTasks;
    const topics = study ? report.reviewTopics.map(t=>({...t,rate:t.remembered/t.graded})) : [];
    const title = study ? "Результаты по темам" : "Открытые задачи";
    const options = study ? ["Ответы","Доля"] : ["Срок","Список"];
    const box = document.createElement("article");
    box.className="stats-panel dashboard-card brief-rank";
    grid.firstElementChild.after(box);
    function render(second) {
      grid.toggleAttribute("data-alternate",second);
      const rows = [];
      if (study) {
        topics.sort((a,b)=>(second ? b.rate-a.rate : 0) || b.graded-a.graded);
        for (const t of topics) rows.push([t.topic || "Без темы",t.remembered,t.graded]);
      } else if (report.available.lists && open.count) {
        if (second) for (const [key,label] of Object.entries(listNames)) rows.push([label,open.lists[key],open.count]);
        else open.age.forEach((value,i)=>{ if (value || i<4) rows.push([ages[i],value,open.count]); });
      }
      const heading = study ? "Тема" : second ? "Список" : "Возраст задачи";
      const empty = study ? "Нет оценённых ответов за выбранный период." : report.available.lists ? "На сегодня нет открытых задач." : "Списки недоступны.";
      box.innerHTML=`<div class="dashboard-card-head"><h2>${title}</h2>
        <div class="hub-segmented" role="group" aria-label="${study?"Сортировка тем":"Группировка задач"}">
        ${options.map((name,i)=>`<button type="button" aria-pressed="${second===!!i}">${name}</button>`).join("")}</div></div>
        ${rows.length ? `<div class="brief-row an-caption"><span>${heading}</span><span>${study?"Помню":"Кол-во"}</span><span>Доля</span></div>
        <div class="brief-rows" tabindex="0" role="region" aria-label="${title}">
        ${rows.map(([name,value,total])=>`<div class="brief-row"><span>${esc(name)}<i style="--pct:${100*value/total}%"></i></span>
          <b>${value}${study?" из "+total:""}</b><span>${percent(value,total)}</span></div>`).join("")}</div>` : `<p class="hub-muted">${empty}</p>`}`;
      box.querySelectorAll("button").forEach((btn,i)=>btn.onclick=()=>{
        render(!!i);
        box.querySelector('[aria-pressed=true]').focus({preventScroll:true});
      });
      const range = study ? span : {first:open.date,through:open.date,after:M.shift(open.date,1)};
      drawn.set("brief-rank",{card:{title:title+" · "+heading,chart:"table",group:"summary"},span:range,
        result:{unit:study?"percent":"count",value:null,points:rows.map(([label,num,den])=>({label,num,den,value:study?100*num/den:num}))}});
    }
    render(grid.hasAttribute("data-alternate"));
    let lines;
    if (study) {
      const days = report.reviews.filter(d=>d.answers).length;
      const ranked = topics.filter(t=>t.topic && t.graded>=5).sort((a,b)=>a.rate-b.rate);
      const weak = ranked[0];
      lines = [days ? `Вы дали ${H.plural(sum(report.reviews,"answers"),["ответ","ответа","ответов"])}. Дней с повторением — ${days} из ${report.reviews.length}.` : "За этот период повторений не было.",
        ranked.length>1 && weak.rate<ranked.at(-1).rate ? `Реже всего вы отмечали «Помню» в теме «${weak.topic}» — ${weak.remembered} из ${weak.graded} (среди тем с 5 и более ответами).` :
          topics.length ? "Ответы сгруппированы по первой теме карточки. В доле «Помню» учтены только ответы с оценкой." : ""];
    } else {
      const delta = sum(report.tasks,"created")-sum(report.tasks,"completed");
      lines = report.available.lists ? [delta ? `Задач создано на ${Math.abs(delta)} ${delta>0?"больше":"меньше"}, чем завершено.` :
        sum(report.tasks,"created") ? "Создано и завершено поровну задач." : "За этот период задачи не создавали и не завершали.",
        open.count ? `Открытых задач старше 30 дней — ${open.age[3]} из ${open.count}.` : "Открытых задач нет."] : ["Данные из Списков недоступны."];
    }
    story(grid,report.tasks.length,lines);
  }

  // Integer counts and minute durations share an axis with readable intervals.
  function scale(peak,minutes=false) {
    const raw = Math.max(1,peak/5);
    const base = 10**Math.floor(Math.log10(raw));
    const step = (minutes && [1,2,5,10,15,30,60,90,120,180,240,360,480,720,1440].find(v=>v>=raw)) ||
      [1,2,5,10].map(v=>v*base).find(v=>v>=raw);
    const ticks = Math.max(1,Math.ceil(peak/step));
    const axis = Array.from({length:ticks+1},(_,i)=>{
      const v = (ticks-i)*step;
      return `<span>${minutes ? Math.floor(v/60)+":"+String(v%60).padStart(2,"0") : v}</span>`;
    }).join("");
    return {max:step*ticks,wrap:html=>`<div class="brief-plot" style="--ticks:${ticks}"><div aria-hidden="true">${axis}</div>${html}</div>`};
  }
  return {summary,breakdown,story,scale};
})();
