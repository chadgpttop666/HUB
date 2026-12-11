const darkVeil = {
  "scrim-top": "rgba(6,12,9,0.82)",
  "scrim-mid": "rgba(6,12,9,0.70)",
  "scrim-bottom": "rgba(6,12,9,0.66)",
  "scrim-lock": "rgba(6,12,9,0.62)",
};

export const validThemeTime = value => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
export const canonicalThemeId = id => id === "forest-evening" ? "forest" : id;

export function themeScheduleFor(theme, saved) {
  const start = saved?.theme && saved.start === "18:00" ? "20:00" : saved?.start;
  return {
    enabled: saved?.enabled ?? Boolean(saved?.theme || theme?.evening),
    manual: saved?.manual === true,
    scope: theme?.id === "marble" ? (saved?.scope === "application" ? "application" : "review") : "application",
    start: validThemeTime(start) ? start : theme?.evening?.start || "20:00",
    end: validThemeTime(saved?.end) ? saved.end : theme?.evening?.end || "07:00",
  };
}

export function cachedThemeSchedule() {
  try { return JSON.parse(localStorage.getItem("hub:theme-schedule")); }
  catch { return null; }
}

export function themeAt(theme = { id: "forest", name: "Лес", base: "dark" }, saved, now = new Date(), context = "application") {
  const { enabled, start, end, manual, scope } = themeScheduleFor(theme, saved);
  const localTime = [now.getHours(), now.getMinutes()].map(n => String(n).padStart(2, "0")).join(":");
  const inRange = start < end ? localTime >= start && localTime < end : localTime >= start || localTime < end;
  if ((scope === "review" && context !== "review") || (!manual && (!enabled || start === end || !inRange))) return { ...theme, phase: "day" };
  const tokens = { ...(theme.base === "dark" ? theme.tokens : {}), ...darkVeil, ...theme.evening?.tokens };
  return { ...theme, name: theme.evening?.name || theme.name,
    photo: theme.evening?.photo || theme.photo, panorama: theme.evening?.panorama, base: "dark", tokens, phase: "evening" };
}
