"use strict";

// Each pair uses a common scale. Sums and rates are recomputed from the
// underlying days when drilling down, never averaged across percentages.
window.HubPanels = (() => {
  const M = window.HubDashboardModel;
  const panels = {
    main: ["goals", "tasks", "focus"],
    "time-report": ["plan", "focus"],
    "inbox-report": ["flow", "speed", "tasks", "notes"],
    "study-report": ["recall", "study", "goals"],
  };
  const time = value => M.format(value, "time");
  const change = value => (value > 0 ? "+" : "") + M.format(value, "count");
  const rate = (n, d) => d ? M.format(100*n/d, "percent") : "—";
  const topics = {
    goals: {
      title: "Цели дня", source: "my-day", names: ["В зачёте", "Достигнуто"],
      values: d => [d.goals.total, d.goals.done],
      read: (a,b,rows) => [a ? rate(b,a)+" выполнено" : "Нет целей в зачёте",
        `Без отметки · ${sum(rows.map(d=>d.goals.pending))}. Не выполнено · ${sum(rows.map(d=>d.goals.missed))}. Пропущено и исключено из расчёта · ${sum(rows.map(d=>d.goals.skipped))}.`],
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
      read: (a,b,rows) => [b == null ? "Приоритеты не выбраны" : a ? rate(b,a)+" в приоритете" : "Нет записей Хроноса",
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
      read: (a,b,rows) => [`Удалено · ${sum(rows.map(d=>d.inbox.trashed))}`,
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
      read: (a,b,rows) => [a ? rate(b,a)+" за сутки" : "Нет записей старше суток",
        `По дате добавления. Ещё не прошло 24 часа · ${sum(rows.map(d=>d.inbox.added))-a}. Эти записи пока исключены.`],
    },
    recall: {
      title: "Повторение", source: "review", names: ["Оценено", "Помню"],
      values: d => [d.reviews.graded,d.reviews.remembered],
      read: (a,b,rows) => [a ? rate(b,a)+" «Помню»" : "Нет оценённых ответов",
        `«Не помню» · ${a-b}. Без оценки · ${sum(rows.map(d=>d.reviews.answers))-a}. Доля рассчитана по ответам с оценкой.`],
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
  const fullRange = rows => rows[0].date+" — "+rows.at(-1).date;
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
      const axis = peak ? `<div class="pair-axis" aria-hidden="true"><span>${format(peak)}</span><span>0</span></div>` : "";
      const empty = values.every(v=>v==null) ? "Данных нет" : "Нет записей за этот период";
      const button = (cmd,label,pressed) => `<button type="button" class="hub-btn hub-btn--sm" data-topic="${cmd}" aria-pressed="${pressed}">${label}</button>`;
      // Use the same complete dates in both periods for mixed sources.
      const offset = all.indexOf(scope[0]), count = scope.length - Number(scope.at(-1).today);
      let comparison = "";
      if (past && count) {
        const base = past.slice(offset,offset+count);
        const a = totals(scope.slice(0,count)), b = totals(base);
        comparison = `<div class="pair-compare">Полные дни · ${fullRange(scope.slice(0,count))} и ${fullRange(base)}
          ${topic.names.map((name,i)=>{
            const delta = a[i]==null || b[i]==null ? "" : " ("+(a[i]>b[i]?"+":"")+format(a[i]-b[i])+")";
            return `<div>${name} · ${format(a[i])} и ${format(b[i])}${delta}</div>`;
          }).join("")}</div>`;
      }
      box.innerHTML = `<div class="pair-main">
        <div class="hub-btn-row">${panels[id].map(k=>button(k,topics[k].title,k===key)).join("")}
          ${zoom ? button("reset","Весь период",false) : ""}</div>
        <div class="pair-plot">${axis}<div class="pair-chart" role="group" aria-label="${topic.title} по дням">${groups.map((bucket,i)=>{
          const label = interval(bucket);
          const hint = label+" · "+topic.names.map((name,j)=>name+" "+format(pairs[i][j])).join(" · ");
          return `<button type="button" data-bucket="${i}" aria-label="${hint}" title="${hint}" aria-pressed="${selected?.[0]===bucket[0]}">
            <span>${pairs[i].map(v=>`<i style="height:${v ? Math.max(2,100*v/peak) : 0}%"></i>`).join("")}</span>
            <small>${bucket.length===1 ? `<span class="short-day">${label.slice(0,2)}</span><span class="long-day">${label}</span>` : label}</small></button>`;
        }).join("")}</div>${peak?"":`<div class="pair-empty">${empty}</div>`}</div></div>
        <aside aria-live="polite">
          <div class="pair-caption">${interval(scope)}${scope.at(-1).today ? " · сегодня неполный день":""}</div>
          <div class="pair-values">${topic.names.map((n,i)=>`<div>${n}<b>${format(values[i])}</b></div>`).join("")}</div>
          <strong>${headline}</strong><p>${note}</p>${comparison}
          ${scope.length===1 && !missing ? `<button type="button" class="hub-btn hub-btn--sm" data-dashboard-source="${source}" data-date="${scope[0].date}">Открыть · ${M.sourceNames[source]}</button>` : ""}
        </aside>`;
      box.onclick = event => {
        const target = event.target.closest("[data-topic],[data-bucket]");
        if (!target) return;
        const next = target.dataset.topic;
        if (next) {
          if (next!=="reset") { key=next; choices.set(id,key); }
          zoom=selected=null;
        } else {
          const bucket=groups[Number(target.dataset.bucket)];
          if (bucket.length>1) { zoom=bucket; selected=null; }
          else selected=selected?.[0]===bucket[0] ? null : bucket;
        }
        const scroll = box.querySelector(".pair-chart").scrollLeft;
        const day = !next && groups[Number(target.dataset.bucket)].length===1;
        render();
        if (day) box.querySelector(".pair-chart").scrollLeft=scroll;
        box.querySelector(next ? `[data-topic="${key}"]` : `[data-bucket="${day ? target.dataset.bucket : 0}"]`)?.focus({preventScroll:true});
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
