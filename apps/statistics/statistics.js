"use strict";

const $ = id => document.getElementById(id);
const H = window.HubUI;
const dateFormat = new Intl.DateTimeFormat("ru", { day: "numeric", month: "long", year: "numeric" });
const shortDate = new Intl.DateTimeFormat("ru", { day: "numeric", month: "short" });
const esc = value => String(value).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pad = n => String(n).padStart(2, "0");
const dateKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => dateKey(new Date());
const startOfDay = date => new Date(date + "T00:00");
let selected = today(), period = "week", records = [], dirty = true, loading = false;

function inRange(record, start, end, now) {
  return Math.max(0, Math.min(record.endedAt ?? now, end) - Math.max(record.startedAt, start));
}
function duration(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return ms > 0 ? "< 1 мин" : "0 мин";
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours} ч${minutes % 60 ? ` ${minutes % 60} мин` : ""}` : `${minutes} мин`;
}
function range() {
  const d = startOfDay(selected);
  if (period === "month") d.setDate(1);
  if (period === "week") d.setDate(d.getDate() - (d.getDay() + 6) % 7);
  d.setHours(0, 0, 0, 0);
  const end = new Date(d);
  if (period === "month") end.setMonth(end.getMonth() + 1);
  else end.setDate(end.getDate() + (period === "week" ? 7 : 1));
  end.setHours(0, 0, 0, 0);
  return [d, end];
}
function renderStats() {
  const [start, end] = range(), now = Date.now(), groups = new Map();
  let count = 0, total = 0;
  for (const record of records) {
    const ms = inRange(record, +start, +end, now);
    if (!ms) continue;
    total += ms;
    count++;
    groups.set(record.name, (groups.get(record.name) || 0) + ms);
  }
  $("period-label").textContent = period === "day" ? dateFormat.format(start) : `${shortDate.format(start)} — ${dateFormat.format(new Date(+end - 1))}`;
  $("stats-total").textContent = duration(total);
  $("stats-count").textContent = count;
  $("stats-empty").hidden = !!count;
  $("stats-groups").innerHTML = [...groups].sort((a, b) => b[1] - a[1]).map(([name, ms]) => `<li><div class="stat-line"><span>${esc(name)}</span><b>${esc(duration(ms))} · ${Math.round(100 * ms / total)}%</b></div><progress value="${ms}" max="${total}" aria-label="${esc(name)}"></progress></li>`).join("");
}
function shiftPeriod(offset) {
  const [start] = range();
  if (period === "month") start.setMonth(start.getMonth() + offset);
  else start.setDate(start.getDate() + offset * (period === "week" ? 7 : 1));
  selected = dateKey(start);
  renderStats();
}
$("stats-prev").onclick = () => shiftPeriod(-1);
$("stats-next").onclick = () => shiftPeriod(1);

for (const button of document.querySelectorAll("[data-period]")) {
  button.onclick = () => {
    period = button.dataset.period;
    document.querySelectorAll("[data-period]").forEach(el => el.setAttribute("aria-pressed", String(el === button)));
    renderStats();
  };
}

async function refresh() {
  if (!hub.visible || !dirty || loading) return;
  loading = true;
  dirty = false;
  try {
    records = await hub.stats.activity();
    $("stats-error").hidden = true;
    renderStats();
  } catch (error) {
    dirty = true;
    $("stats-error").textContent = error.message || "Не удалось загрузить журнал Хроноса";
    $("stats-error").hidden = false;
    return;
  } finally { loading = false; }
  if (dirty) void refresh();
}
hub.on("stats.activity-changed", () => { dirty = true; void refresh(); });
hub.on("app.visibility", visible => { if (visible) { renderStats(); void refresh(); } });
setInterval(() => { if (hub.visible && records.some(record => record.endedAt === null)) renderStats(); }, 60000);
H.icons(document.body);
renderStats();
void refresh();
