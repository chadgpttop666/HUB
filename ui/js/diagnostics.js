// В отчёт допускаются только известные коды и числа.
const field = "hub:sync-failures-v1";
const integer = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
const category = name => ["authorization","network","offline","access","local-access","space","rclone","journal","needs-resync","safety-abort","quota","timeout","conflict"].includes(name) ? name : "other";
function history() {
  try {
    return JSON.parse(localStorage.getItem(field) || "[]").slice(-20)
      .map(e=>({at:integer(e.at),kind:category(e.kind)}));
  } catch {return [];}
}
export function recordFailure(status) {
  if (!["error","offline"].includes(status.state)) return;
  const items = history();
  const at=integer(status.lastAttempt);
  if (items.at(-1)?.at===at) return;
  items.push({at,kind: category(status.problem?.code || status.problem?.kind || status.state)});
  try {localStorage.setItem(field,JSON.stringify(items.slice(-20)));} catch { /* нет постоянного хранилища */ }
}
export function diagnostics(status) {
  return JSON.stringify({format:1, errors:history(), lastSync:integer(status.lastSync),
    pending:integer(status.pending), found:integer(status.transfer?.journalsFound),
    applied:integer(status.transfer?.journalsApplied)},null,2);
}
