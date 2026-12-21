"use strict";

// Each pair uses a common scale. Sums and rates are recomputed from the
// underlying days when drilling down, never averaged across percentages.
window.HubPanels = (() => {
  const M = window.HubDashboardModel;
  const panels = {
    main: ["goals", "tasks", "focus"],
    "time-report": ["plan", "focus"],
    "inbox-report": ["tasks", "flow", "goals", "notes", "speed"],
    "study-report": ["recall", "study", "goals"],
  };
  const time = value => M.format(value, "time");
  const change = value => (value > 0 ? "+" : "") + M.format(value, "count");
  const rate = (n, d) => d ? M.format(100*n/d, "percent") : "—";
  const topics = {
    goals: {
      title: "Цели дня", source: "my-day", names: ["В зачёте", "Достигнуто"],
      values: d => [d.goals.total, d.goals.done],
      read: (a,b,rows) => [a ? "Доля выполненных целей" : "Нет целей в зачёте",
        `Пропущено и исключено из расчёта · ${sum(rows.map(d=>d.goals.skipped))}.`],
    },
    tasks: {
      title: "Задачи", source: "lists", names: ["Создано", "Завершено"],
      values: d => d.lists ? [d.tasks.created,d.tasks.completed] : [null,null],
      read(a,b,rows) {
        const times = rows.flatMap(d=>d.tasks.leadTimes);
        return [a || b ? "Баланс задач · "+change(a-b) : "Нет движения задач",
          "Создано минус завершено. " + (times.length ? `Медиана срока выполнения · ${M.format(M.percentile(times,.5),"days")} по ${times.length} задачам с обеими датами.` : "Для расчёта срока нужны обе даты.")];
      },
    },
    focus: {
      title: "Приоритеты", source: "chronos", names: ["Учтено", "В приоритете"], unit: "time",
      values: d => [d.actual,d.priority],
      read: (a,b,rows) => [b == null ? "Приоритеты не выбраны" : a ? "Доля времени в приоритетных категориях" : "Нет записей Хроноса",
        b == null ? "Отметьте важные категории в разделе «Категории»." :
          `Дней с занятиями · ${rows.filter(d=>d.actual>0).length} из ${rows.length}. Из них с приоритетными занятиями · ${rows.filter(d=>d.priority>0).length}.`],
    },
    plan: {
      title: "План и факт", source: "calendar", names: ["Календарь", "Хронос"], unit: "time",
      values: d => [d.plan,d.actual],
      read(a,b,rows) {
        const complete = rows.filter(d=>!d.today);
        const gap = sum(complete.map(d=>d.actual-d.plan));
        const matched = complete.filter(d=>d.plan && d.actual).length;
        return [!complete.length ? "День ещё идёт" : !complete.some(d=>d.actual || d.plan) ? "Нет записей за полные дни" :
          "За полные дни факт минус план · "+(gap < 0 ? "−" : gap > 0 ? "+" : "")+time(Math.abs(gap)),
          `Дней с планом и фактом · ${matched} из ${complete.length}. ${rows.at(-1).today ? "В плане учтён весь сегодняшний день. " : ""}Состав занятий может отличаться.`];
      },
    },
    flow: {
      title: "Корзина", source: "inbox", names: ["Добавлено", "Перенесено"],
      values: d => [d.inbox.added,d.inbox.moved],
      read: (a,b,rows) => ["Новые записи в Корзине за выбранные дни",
        `Дней с переносами · ${rows.filter(d=>d.inbox.moved).length} из ${rows.length}. В переносы могут входить записи прошлых дней.`],
    },
    notes: {
      title: "Заметки", source: "knowledge", names: ["База знаний", "Списки"],
      values: d => [d.knowledge ? d.created.knowledgeNotes : null,d.lists ? d.created.listNotes : null],
      read: (a,b,rows) => ["Создано · "+((a||0)+(b||0)), `Дней с новыми заметками · ${rows.filter(d=>d.knowledge && d.created.knowledgeNotes || d.lists && d.created.listNotes).length} из ${rows.length}. Прочерк означает, что источник недоступен.`],
    },
    speed: {
      title: "За 24 часа", source: "inbox", names: ["Старше суток", "Разобрано за сутки"],
      values: d => [d.inbox.eligible,d.inbox.quick],
      read: (a,b,rows) => [a ? "Доля записей, разобранных за первые сутки" : "Нет записей старше суток",
        `По дате добавления. Ещё не прошло 24 часа · ${sum(rows.map(d=>d.inbox.added))-a}. Эти записи пока исключены.`],
    },
    recall: {
      title: "Повторение", source: "review", names: ["Оценено", "Помню"],
      values: d => [d.reviews.graded,d.reviews.remembered],
      read: (a,b,rows) => [a ? "Доля ответов «Помню» среди оценённых" : "Нет оценённых ответов",
        `«Не помню» · ${a-b}. Без оценки · ${sum(rows.map(d=>d.reviews.answers))-a}.`],
    },
    study: {
      title: "Дневник", source: "my-day", names: ["Учебные блоки", "Таймер повторения"], unit: "time",
      values: d => [d.study.minutes,d.reviews.seconds ? d.reviews.seconds/60 : null],
      read(a,b,rows) {
        const values = rows.map(d=>d.study.minutes).filter(Number.isFinite);
        return [values.length ? "Медиана · "+time(M.percentile(values,.5)) : "Блоки не заполнены",
          `Дней с данными о блоках · ${values.length} из ${rows.length}. Пустые дни исключены из медианы. Время таймера может входить в блоки.`];
      },
    },
  };
  const sum = values => M.aggregate(values, "sum");
  const stamp = date => date.slice(8)+"."+date.slice(5,7);
  const interval = rows => stamp(rows[0].date)+(rows.length>1 ? "–"+stamp(rows.at(-1).date) : "");
  const shortTime = value => value==null ? "—" : Math.floor(Math.round(value)/60)+":"+String(Math.round(value)%60).padStart(2,"0");
  function daily(report, days, today) {
    const index = rows => new Map(rows.map(d=>[d.date,d]));
    const created = index(report.creations);
    const goals = index(report.goals), tasks = index(report.tasks), inbox = index(report.inbox.days);
    const reviews = index(report.reviews), study = index(report.studyDays);
    return days.map(d => ({ ...d, today:d.date===today, goals:goals.get(d.date), tasks:tasks.get(d.date),
      created:created.get(d.date), knowledge:report.available.knowledge, lists:report.available.lists, inbox:inbox.get(d.date), reviews:reviews.get(d.date), study:study.get(d.date) }));
  }
  function prepare(data, span, now) {
    const series = metric => M.series({metric},data,span,+now).daily;
    const actual = series("minutes"), plan = series("plannedTime");
    const priority = data.priorityCategories.size ? series("priorityMinutes") : null;
    return daily(data.report,actual.map(({date,value},i)=>({date,actual:value || 0,plan:plan[i].value || 0,
      priority:priority ? priority[i].value || 0 : null})),M.localDate(now));
  }
  const choices = new Map();
  function draw(box, id, data, span, now, previous, reference, drawn) {
    const brief = box.closest("[data-brief]");
    const all = prepare(data,span,now);
    const past = previous && prepare(previous,reference,now);
    let key = choices.get(id) || panels[id][0], zoom = null, selected = null;
    function render() {
      const topic = topics[key], unit = topic.unit || "count";
      const format = value => value == null ? "—" : M.format(value,unit);
      const totals = rows => topic.names.map((_,i)=>sum(rows.map(d=>topic.values(d)[i])));
      const rows = zoom || all, scope = selected || rows;
      const values = totals(scope);
      const missing = (key==="tasks" || key==="notes") && values.every(v=>v==null);
      const [headline, note] = missing ? ["Нет источников","Встроенные приложения для этой темы недоступны."] : topic.read(...values,scope);
      const source = key==="notes" && !scope[0].knowledge ? "lists" : topic.source;
      const size = rows.length<=14 ? 1 : rows.length<=98 ? 7 : 28;
      const groups = [];
      for (let i=0;i<rows.length;i+=size) groups.push(rows.slice(i,i+size));
      const pairs = groups.map(totals);
      const peak = Math.max(0,...pairs.flat());
      const button = (cmd,label,pressed) => `<button type="button" data-topic="${cmd}" aria-pressed="${pressed}">${label}</button>`;
      const card = (name,title,html,actions="") => `<article class="stats-panel dashboard-card" data-analysis="${name}" data-size="wide">
        <div class="dashboard-card-head"><h2 class="hub-section-title">${title}</h2>${actions}</div>
        <div class="dashboard-chart">${html}</div></article>`;
      const caption = text => `<p class="an-caption">${text}</p>`;
      const numbers = items => `<div class="an-inbox">${items.map(([name,value])=>`<div>${name}<strong>${value}</strong></div>`).join("")}</div>`;
      const titles = {flow:"Движение записей",speed:"Разбор за сутки",notes:"Новые заметки",tasks:"Движение задач",
        recall:"Ответы по дням",study:"Время учёбы",goals:"Выполнение целей",plan:"План и факт",focus:"Приоритетное время"};
      const labels = {speed:"24 ч",recall:"Ответы",study:"Время",goals:"Цели",plan:"План",focus:"Приоритет"};
      const ratio = ["speed","recall","goals","focus"].includes(key);
      const result = ([a,b],bucket) => {
        if (key==="study") return bucket.filter(d=>d.study.minutes!=null).length;
        if (a==null || b==null) return "—";
        if (ratio) return rate(b,a);
        if (key==="notes") return format(a+b);
        if (key==="flow") return sum(bucket.map(d=>d.inbox.trashed));
        if (key==="plan" && bucket.at(-1).today) return "—";
        const diff=key==="tasks" ? a-b : b-a;
        return (diff>0?"+":"")+format(diff);
      };
      const last = ratio ? "Доля" : ({notes:"Всего",study:"Дней",flow:"Удалено",tasks:"Баланс",plan:"Разница"})[key];
      const groupsLabel = size===1 ? "По дням" : "По "+size+" дней";
      const names = ({speed:["Всего","За сутки"],study:["Блоки","Таймер"],flow:["Новые","Перенос"],tasks:["Новые","Готово"],
        goals:["Всего","Готово"],focus:["Всего","Важное"],notes:["База","Списки"],plan:["План","Факт"]})[key] || topic.names;
      const lead = ratio || key==="notes" ? result(values,scope) : format(values[key==="plan" ? 1 : 0]);
      const legend = topic.names.map((name,i)=>`<span><i class="swatch series-${i}"></i>${name} · <b>${format(values[i])}</b></span>`).join("");
      const offset=all.indexOf(scope[0]), count=scope.length-Number(scope.at(-1).today);
      let comparison="";
      if (past && count) {
        const base=past.slice(offset,offset+count), current=scope.slice(0,count);
        const a=totals(current), b=totals(base);
        comparison=caption(`Полные дни · ${interval(current)} и ${interval(base)} · ${names.map((label,j)=>{
          const diff=a[j]==null || b[j]==null ? "—" : (a[j]>b[j]?"+":"")+format(a[j]-b[j]);
          return label+" "+diff;
        }).join(" · ")}`);
      }
      const label = bucket => size===1 ? new Date(bucket[0].date+"T12:00").toLocaleDateString("ru",{weekday:"short",day:"numeric"}) : interval(bucket);
      const buttons = chart => groups.map((bucket,i)=>{
        const pair=pairs[i], selectedDay=selected?.[0]===bucket[0];
        const hint=interval(bucket)+" · "+topic.names.map((n,j)=>n+" "+format(pair[j])).join(" · ");
        const parts=pair.map((v,j)=>`<i class="series-${j}" style="height:${v ? 100*v/peak : 0}%"></i>`).join("");
        const text=unit==="time" ? shortTime(pair[0]) : format(pair[0]);
        return `<button type="button" class="${chart?"paired-day":"an-row"}" data-bucket="${i}" title="${hint}" aria-description="${hint}" aria-pressed="${selectedDay}">
          ${chart ? `<b>${text}</b><span>${parts}</span><small>${size===1 ? label(bucket) : stamp(bucket[0].date)}</small>`
            : `<span>${label(bucket)}<i class="an-share series-0" style="width:${peak ? 100*(pair[0]||0)/peak : 0}%"></i></span>
            <span>${format(pair[0])}</span><b>${format(pair[1])}</b><span>${result(pair,bucket)}</span>`}
        </button>`;
      }).join("");
      const visibleTopics = panels[id];
      const tabs=`<div class="hub-segmented" role="group" aria-label="Показатели">${visibleTopics.map(k=>button(k,labels[k]||topics[k].title,k===key)).join("")}</div>`;
      const back=zoom || selected ? '<button type="button" class="hub-btn hub-btn--sm hub-btn--quiet" data-topic="reset">Весь период</button>' : "";
      const open=scope.length===1 && !missing ? `<button type="button" class="an-drill" data-dashboard-source="${source}" data-date="${scope[0].date}">${interval(scope)} · Открыть в «${M.sourceNames[source]}» →</button>` : "";
      function mainChart() {
        const stacked = key==="recall";
        const scale = window.HubBrief.scale(peak,unit==="time");
        const series = stacked ? ["Помню","Не помню"] : topic.names;
        const split = ([a,b]) => stacked ? [b,a-b] : [a,b];
        const totals = split(values);
        const keys = series.map((name,i)=>`<span><i class="swatch series-${i}"></i>${name} · <b>${format(totals[i])}</b></span>`).join("");
        const bars = groups.map((bucket,i)=>{
          const pair = split(pairs[i]);
          const hint = interval(bucket)+" · "+series.map((n,j)=>n+" "+format(pair[j])).join(" · ");
          const parts = pair.map((v,j)=>`<i class="series-${j}" style="height:${100*v/scale.max}%">${stacked?"":`<b>${unit==="time"?shortTime(v):format(v)}</b>`}</i>`).join("");
          return `<button type="button" class="brief-day" data-bucket="${i}" title="${hint}" aria-description="${hint}" aria-pressed="${selected?.[0]===bucket[0]}">
            ${stacked ? `<b style="bottom:${100*pairs[i][0]/scale.max}%">${pairs[i][0]}</b>`:""}
            <span>${parts}</span><small>${size===1 ? label(bucket) : stamp(bucket[0].date)}</small></button>`;
        }).join("");
        const title = size===1 ? ({tasks:"Задачи по дням",recall:"Повторение по дням"})[key] || titles[key] : topic.title+" · по "+size+" дней";
        return card("paired",title,`
          <div class="an-legend pair-values">${keys}${back}</div>
          ${scale.wrap(`<div class="an-bars pair-chart${stacked?" stacked":""}${unit==="time"?" durations":""}">${bars}</div>`)}
          ${open || comparison || (!peak ? caption(missing ? note : "Нет записей за этот период") : "")}
          ${selected || zoom ? caption(headline+" · "+lead) : ""}`,tabs);
      }
      const chart=brief ? mainChart() : card("paired",titles[key],`
        <div class="an-summary"><strong>${lead}</strong>${tabs}</div>
        ${caption(headline)}
        <div class="an-legend pair-values">${legend}${size>1 ? "<span>Под столбцами — начало периода</span>" : ""}</div>
        <div class="an-bars pair-chart">${buttons(true)}</div>
        ${open || comparison || (!peak ? caption("Нет записей за этот период") : "")}`,back);
      const table=card("daily",groupsLabel,`
        <div class="an-row an-label"><span>Дата</span><span>${names[0]}</span><span>${names[1]}</span><span>${last}</span></div>
        <div class="an-scroll">${buttons(false)}</div>`,`<span class="an-caption">${interval(rows)}</span>`);
      const total = field => sum(scope.map(field));
      const active = scope.filter(d=>topic.values(d)[0]>0).length;
      const median = M.percentile(scope.map(d=>topic.values(d)[0]).filter(v=>v>0),.5);
      const stats = {
        flow:[["Дней с записями",active+" из "+scope.length],["Удалено",total(d=>d.inbox.trashed)]],
        speed:[["Дольше суток или в работе",values[0]-values[1]],["Младше суток",total(d=>d.inbox.added)-values[0]]],
        recall:[["Дней с ответами",scope.filter(d=>d.reviews.answers).length+" из "+scope.length],["Всего ответов",total(d=>d.reviews.answers)]],
        goals:[["Без отметки",total(d=>d.goals.pending)],["Не выполнено",total(d=>d.goals.missed)]],
        study:[["Дни с блоками",scope.filter(d=>d.study.minutes!=null).length+" из "+scope.length],["Медиана",time(M.percentile(scope.map(d=>d.study.minutes).filter(Number.isFinite),.5))]],
      }[key] || [["Дней с записями",active+" из "+scope.length],["Медиана · "+names[0].toLowerCase()+" за активный день",format(median)]];
      const detail=card("summary","Ритм · "+interval(scope),`<div aria-live="polite">${numbers(stats)}
        ${brief ? caption(headline) : ""}${caption(note)}${open ? comparison : ""}</div>`);
      const jump = (k,title) => brief ? "" : `<button type="button" class="an-drill" data-topic="${k}">${title} →</button>`;
      // Complement the selected pair with a different measure for the same dates.
      function related() {
        if (id==="study-report") {
          if (key==="study") {
            const n=total(d=>d.reviews.graded), hits=total(d=>d.reviews.remembered);
            return card("related","Повторение",numbers([["Помню",rate(hits,n)],["Оценено",n]])+
              caption("Без оценки · "+(total(d=>d.reviews.answers)-n))+jump("recall","Ответы по дням"));
          }
          const filled=scope.filter(d=>d.study.filled).length;
          const values=scope.map(d=>d.study.minutes).filter(Number.isFinite);
          return card("related","Регулярность учёбы",numbers([["Дневник",filled+" из "+scope.length],["Время блоков",time(sum(values))]])+
            caption("Медиана за день с данными · "+time(M.percentile(values,.5)))+jump("study","Учебные блоки"));
        }
        if (key==="flow" || key==="notes") {
          const n=total(d=>d.inbox.eligible), fast=total(d=>d.inbox.quick);
          return card("related","Скорость разбора",numbers([["За сутки",rate(fast,n)],["Разобрано",fast+" из "+n]])+
            caption("Учитываются записи, добавленные не менее суток назад.")+jump("speed","Разбор по дням"));
        }
        if (id==="time-report") {
          if (key==="plan") return card("related","Приоритеты",numbers([["За период",time(total(d=>d.priority))],["Доля",scope[0].priority==null ? "—" : rate(total(d=>d.priority),total(d=>d.actual))]])+
            jump("focus","Приоритеты по дням"));
          return card("related","Календарь",numbers([["В плане",time(total(d=>d.plan))],["Учтено",time(total(d=>d.actual))]])+jump("plan","План и факт"));
        }
        if (key!=="goals") {
          const done=total(d=>d.goals.done), n=total(d=>d.goals.total);
          return card("related","Цели дня",numbers([["Достигнуто",done+" из "+n],["Без отметки",total(d=>d.goals.pending)]])+
            caption("Пропущено · "+total(d=>d.goals.skipped))+jump("goals","Цели по дням"));
        }
        return card("related","Задачи",numbers([["Создано",scope[0].lists ? total(d=>d.tasks.created) : "—"],
          ["Завершено",scope[0].lists ? total(d=>d.tasks.completed) : "—"]])+jump("tasks","Задачи по дням"));
      }
      box.innerHTML=chart+table+detail+related();
      if (brief) window.HubBrief.breakdown(box,id,data.report,span,drawn);
      box.onclick = event => {
        const target = event.target.closest("[data-topic],[data-bucket]");
        if (!target) return;
        const next = target.dataset.topic;
        if (next) {
          if (next==="reset") zoom=selected=null;
          else { key=next; choices.set(id,key); }
        } else {
          const bucket=groups[Number(target.dataset.bucket)];
          if (bucket.length>1) { zoom=bucket; selected=null; }
          else selected=selected?.[0]===bucket[0] ? null : bucket;
        }
        const x=box.querySelector(".pair-chart").scrollLeft, y=box.querySelector(".an-scroll").scrollTop;
        const day=!next && groups[Number(target.dataset.bucket)].length===1;
        const list=target.closest(".an-scroll") ? ".an-scroll" : ".pair-chart";
        const link=target.classList.contains("an-drill");
        render();
        if (day || next && next!=="reset") {
          box.querySelector(".pair-chart").scrollLeft=x;
          box.querySelector(".an-scroll").scrollTop=y;
        }
        const focus=box.querySelector(next ? `[data-topic="${key}"]` : `${list} [data-bucket="${day ? target.dataset.bucket : 0}"]`);
        focus?.focus({preventScroll:true});
        if (link || !day && !next) box.querySelector("[data-analysis=paired]").scrollIntoView({block:"nearest"});
      };
      topic.names.forEach((name,i)=>{
        const series = days => {
          const points = days.map(d=>({label:d.date,date:d.date,value:topic.values(d)[i]}));
          return {points,daily:points,rows:points,unit,value:sum(points.map(p=>p.value)),samples:[],clipped:[]};
        };
        const trim = past && span.partial && all.length>1;
        const complete = range => trim ? {...range,partial:false,after:range.through,through:M.shift(range.through,-1)} : range;
        drawn.set("pair-"+i,{card:{title:topic.title+" · "+name,chart:"bars",group:"day"},
          span:complete(span),result:series(trim ? all.slice(0,-1) : all),
          ...(past && (!span.partial || trim) ? {reference:complete(reference),against:series(trim ? past.slice(0,-1) : past)} : {})});
      });
    }
    render();
  }
  return { daily, draw, supports:id=>Object.hasOwn(panels,id) };
})();
