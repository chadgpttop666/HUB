//! Напоминания вытаскивают из зашифрованного календаря только время и уровень сигнала.
use crate::store::Store;

const APP_PREFIX: &str = "app-reminders/";
const OCCASION_PREFIX: &str = "occasions/";

pub fn is_reminder_key(ns: &str, key: &str) -> bool {
    (ns == "calendar" && (key.starts_with("events/") || key.starts_with(OCCASION_PREFIX)))
        || (ns == "hub" && key.starts_with(APP_PREFIX))
}
#[cfg(any(windows, target_os = "android"))]
use crate::store::now_ms;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(any(windows, target_os = "android"))]
use std::time::Duration;
use tauri::{AppHandle, Manager};

#[cfg(any(windows, target_os = "android", test))]
const MAX_REMINDERS: usize = 512;
#[cfg(windows)]
const LATE_MS: u64 = 120_000;

#[derive(Default)]
pub struct Reminders(AtomicBool);

impl Reminders {
    pub fn changed(&self) {
        self.0.store(true, Ordering::Release);
    }
}

#[cfg(any(windows, target_os = "android", test))]
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Silent,
    Normal,
    Alarm,
}

#[cfg(any(windows, target_os = "android", test))]
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
struct Scheduled {
    id: String,
    at: u64,
    kind: Kind,
}

#[cfg(any(windows, target_os = "android", test))]
#[derive(Deserialize)]
struct Reminder {
    at: u64,
    kind: Kind,
    #[serde(default)]
    minutes: u64,
}

#[cfg(any(windows, target_os = "android", test))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Repeat {
    kind: String,
    time_zone: String,
    until: Option<jiff::civil::Date>,
    #[serde(default)]
    skip: Vec<jiff::civil::Date>,
}

#[cfg(any(windows, target_os = "android", test))]
fn occurrences(id: &str, event: &serde_json::Value, reminder: Reminder, now: u64) -> Option<Vec<Scheduled>> {
    use jiff::{civil::{Date, DateTime, Time}, tz::TimeZone, Timestamp};
    let rule = Repeat::deserialize(event.get("repeat")?).ok()?;
    let start: Date = event.get("date")?.as_str()?.parse().ok()?;
    let time: Time = event.get("time")?.as_str()?.parse().ok()?;
    let tz = TimeZone::get(&rule.time_zone).ok()?;
    let look_ahead = 60 * 86_400_000;
    let lead = reminder.minutes.min(10080) * 60_000;
    let min = now.saturating_sub(3_600_000);
    let max = now.saturating_add(look_ahead);
    let local_date = |at: u64| Timestamp::from_millisecond(at as i64).ok().map(|t| t.to_zoned(tz.clone()).date());
    let mut day = local_date(min + lead)?.max(start);
    let last = local_date(max + lead)?;
    let last = last.min(rule.until.unwrap_or(last));
    let mut entries = Vec::new();
    while day <= last {
        let matches = match rule.kind.as_str() {
            "daily" => true,
            "weekdays" => day.weekday().to_monday_zero_offset() < 5,
            "weekly" => day.weekday() == start.weekday(),
            "monthly" => day.day() == start.day(),
            "yearly" => day.day() == start.day() && day.month() == start.month(),
            _ => return None,
        };
        if matches && !rule.skip.contains(&day) {
            let wall_time = DateTime::from_parts(day, time);
            if let Ok(instant) = wall_time.to_zoned(tz.clone()) {
                let at = (instant.timestamp().as_millisecond().max(0) as u64).saturating_sub(lead);
                if instant.datetime() == wall_time && (min..=max).contains(&at) {
                    entries.push(Scheduled { id: format!("{id}:{day}"), at, kind: reminder.kind });
                }
            }
        }
        day = day.tomorrow().ok()?;
    }
    Some(entries)
}

#[cfg(any(windows, target_os = "android", test))]
#[derive(Deserialize)]
struct Occasion {
    v: u32,
    day: i8,
    month: i8,
    year: Option<i16>,
    repeat: String,
    leap: String,
    time: jiff::civil::Time,
    offsets: Vec<u16>,
}

#[cfg(any(windows, target_os = "android", test))]
fn occasion_reminders(
    id: &str,
    occasion: Occasion,
    now: u64,
    zone: &jiff::tz::TimeZone,
) -> Vec<Scheduled> {
    use jiff::{civil::{Date, DateTime}, Span, Timestamp};
    if occasion.v != 1 || occasion.offsets.len() > 10 || occasion.offsets.iter().any(|offset| *offset > 366) {
        return Vec::new();
    }
    let Ok(timestamp) = Timestamp::from_millisecond(now as i64) else { return Vec::new(); };
    let current_year = timestamp.to_zoned(zone.clone()).year();
    let mut offsets = occasion.offsets;
    offsets.sort_unstable();
    offsets.dedup();
    let mut result = Vec::new();
    for year in current_year.saturating_sub(1)..=current_year.saturating_add(2) {
        if match occasion.repeat.as_str() {
            "once" => occasion.year != Some(year),
            "yearly" => occasion.year.is_some_and(|origin| origin > year),
            _ => true,
        } {
            continue;
        }
        let day = Date::new(year, occasion.month, occasion.day).or_else(|error| {
            if occasion.repeat != "yearly" || occasion.month != 2 || occasion.day != 29 { return Err(error); }
            if occasion.leap == "mar1" { Date::new(year, 3, 1) } else { Date::new(year, 2, 28) }
        });
        let Ok(day) = day else { continue; };
        for &offset in &offsets {
            let Ok(date) = day.checked_sub(Span::new().days(i64::from(offset))) else { continue; };
            let Ok(instant) = DateTime::from_parts(date, occasion.time).to_zoned(zone.clone()) else { continue; };
            let at = instant.timestamp().as_millisecond().max(0) as u64;
            if (now.saturating_sub(3_600_000)..=now.saturating_add(60 * 86_400_000)).contains(&at) {
                result.push(Scheduled { id: format!("occasion:{id}:{year}:{offset}"), at, kind: Kind::Normal });
            }
        }
    }
    result
}

#[cfg(any(windows, target_os = "android", test))]
fn schedule(store: &Store, now: u64) -> Result<Vec<Scheduled>, String> {
    let calendar = store.dump_prefix("calendar", "events")?.json;
    let apps = store.dump_prefix("hub", APP_PREFIX.trim_end_matches('/'))?.json;
    let mut entries = calendar.into_iter().chain(apps).filter_map(|(key, event)| {
        let (id, raw, app) = if let Some(id) = key.strip_prefix("events/") {
            (id, event.get("reminder")?, false)
        } else {
            (key.strip_prefix(APP_PREFIX)?, &event, true)
        };
        if id.is_empty() || id.len() > 128 || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
            return None;
        }
        let reminder = Reminder::deserialize(raw).ok()?;
        if !app && event.get("repeat").is_some() {
            return occurrences(id, &event, reminder, now);
        }
        // Сохраняем оригинал ненадолго для повтора после «Отложить».
        if reminder.at < now.saturating_sub(3_600_000) || reminder.at > 32_503_680_000_000 {
            return None;
        }
        let id = if app { format!("app:{id}") } else { id.to_owned() };
        Some(vec![Scheduled { id, at: reminder.at, kind: reminder.kind }])
    }).flatten().collect::<Vec<_>>();
    let zone = jiff::tz::TimeZone::system();
    for (key, value) in store.dump_prefix("calendar", "occasions")?.json {
        let Some(id) = key.strip_prefix(OCCASION_PREFIX) else { continue; };
        if id.is_empty() || id.len() > 90 || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') { continue; }
        if let Ok(occasion) = Occasion::deserialize(&value) {
            entries.extend(occasion_reminders(id, occasion, now, &zone));
        }
    }
    entries.sort_by(|a, b| a.at.cmp(&b.at).then(a.id.cmp(&b.id)));
    entries.truncate(MAX_REMINDERS);
    Ok(entries)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Permissions {
    supported: bool,
    platform: String,
    notifications: bool,
    exact: bool,
}

#[tauri::command]
pub async fn calendar_permissions(app: AppHandle, request: String) -> Result<Permissions, String> {
    if !app.state::<Store>().is_open() {
        return Err(crate::store::LOCKED.into());
    }
    #[cfg(target_os = "android")]
    {
        if !["", "notifications", "exact", "fullscreen"].contains(&request.as_str()) {
            return Err("Неизвестное разрешение".into());
        }
        app.state::<Android>()
            .0
            .run_mobile_plugin_async("permissions", serde_json::json!({ "request": request }))
            .await
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = request;
        Ok(Permissions {
            supported: cfg!(windows),
            platform: "pc".into(),
            notifications: cfg!(windows),
            exact: cfg!(windows),
        })
    }
}

#[cfg(target_os = "android")]
struct Android(tauri::plugin::PluginHandle<tauri::Wry>);

#[cfg(target_os = "android")]
pub fn android_plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("hub-calendar-reminders")
        .setup(|app, api| {
            app.manage(Android(api.register_android_plugin("local.hub.mobile2", "CalendarReminders")?));
            Ok(())
        })
        .build()
}

pub fn start(app: AppHandle) {
    #[cfg(any(windows, target_os = "android"))]
    std::thread::spawn(move || {
        let mut entries = Vec::new();
        let mut previously_open = false;
        let mut last_schedule = 0;
        #[cfg(windows)]
        let mut desktop = windows::Desktop::default();
        loop {
            let store = app.state::<Store>();
            let open = store.is_open();
            let dirty = app.state::<Reminders>().0.swap(false, Ordering::AcqRel);
            let now = now_ms();
            if open && (dirty || !previously_open || now.abs_diff(last_schedule) >= 3_600_000) {
                last_schedule = now;
                match schedule(&store, now) {
                    Ok(next) if next != entries || !previously_open => {
                        #[cfg(windows)]
                        {
                            desktop.replace(next.clone());
                            entries = next;
                        }
                        #[cfg(target_os = "android")]
                        {
                            let output = app.state::<Android>().0.run_mobile_plugin::<()>("replace", serde_json::json!({ "entries": &next }));
                            if let Err(error) = output {
                                eprintln!("[календарь] {error}");
                                app.state::<Reminders>().changed();
                            } else {
                                entries = next;
                            }
                        }
                    }
                    Err(error) => eprintln!("[календарь] {error}"),
                    _ => {}
                }
            }
            previously_open = open;
            #[cfg(windows)]
            desktop.poll(&app);
            std::thread::sleep(Duration::from_millis(500));
        }
    });
    #[cfg(not(any(windows, target_os = "android")))]
    let _ = app;
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::collections::{BTreeMap, HashSet};
    use std::sync::{Arc, Mutex};
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogResult};
    use tauri_plugin_notification::NotificationExt;

    const SNOOZE_MS: u64 = 5 * 60_000;
    const MAX_RING_MS: u64 = 10 * 60_000;

    #[derive(Default)]
    pub struct Desktop {
        entries: Vec<Scheduled>,
        fired: HashSet<(String, u64)>,
        snoozed: BTreeMap<String, (u64, u64)>,
        active: Option<(Scheduled, u64, Arc<Mutex<Option<bool>>>, Option<String>)>,
    }

    #[link(name = "winmm")]
    extern "system" {
        fn PlaySoundW(sound: *const u16, module: *mut std::ffi::c_void, flags: u32) -> i32;
    }

    fn stop_sound() {
        // Null stops the current asynchronous sound for the process.
        unsafe { PlaySoundW(std::ptr::null(), std::ptr::null_mut(), 0); }
    }

    fn ring(app: &AppHandle) {
        const SND_ALIAS: u32 = 0x0001_0000;
        const SND_ASYNC: u32 = 0x0001;
        const SND_LOOP: u32 = 0x0008;
        if let Ok(path) = crate::alarm::path(app) {
            if path.is_file() {
                use std::os::windows::ffi::OsStrExt;
                let file: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
                // SND_FILENAME | SND_NODEFAULT. Fall back to the system sound on error.
                if unsafe { PlaySoundW(file.as_ptr(), std::ptr::null_mut(), 0x0002_0002 | SND_ASYNC | SND_LOOP) } != 0 { return; }
            }
        }
        let alias: Vec<u16> = "SystemExclamation\0".encode_utf16().collect();
        // SND_ALIAS resolves the system alias on this call. No audio buffer is borrowed.
        unsafe { PlaySoundW(alias.as_ptr(), std::ptr::null_mut(), SND_ALIAS | SND_ASYNC | SND_LOOP); }
    }

    impl Desktop {
        pub fn replace(&mut self, entries: Vec<Scheduled>) {
            self.fired.retain(|(id, at)| entries.iter().any(|e| &e.id == id && e.at == *at));
            self.snoozed.retain(|id, (at, _)| entries.iter().any(|e| &e.id == id && e.at == *at && e.kind == Kind::Alarm));
            if self.active.as_ref().is_some_and(|(e, _, _, _)| !entries.contains(e)) { stop_sound(); }
            self.entries = entries;
        }

        pub fn poll(&mut self, app: &AppHandle) {
            let now = now_ms();
            if let Some((entry, started, choice, label)) = &self.active {
                let mut result = *choice.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(label) = label {
                    let answers = app.state::<crate::alarm::Answer>();
                    let mut answer = answers.0.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some((id, snooze)) = answer.take() {
                        if id == *label { result = Some(snooze); }
                    }
                    if app.get_webview_window(label).is_none() { result = Some(false); }
                }
                if result.is_some() || !self.entries.contains(entry) || now.saturating_sub(*started) >= MAX_RING_MS {
                    if let Some(win) = label.as_ref().and_then(|id| app.get_webview_window(id)) { let _ = win.destroy(); }
                    stop_sound();
                    if result == Some(true) && self.entries.contains(entry) {
                        self.snoozed.insert(entry.id.clone(), (entry.at, now + SNOOZE_MS));
                    }
                    self.active = None;
                }
            }
            for entry in &self.entries {
                let key = (entry.id.clone(), entry.at);
                let snooze = self.snoozed.get(&entry.id);
                let due = snooze.map(|(_, due)| *due).unwrap_or(entry.at);
                if now < due || (snooze.is_none() && self.fired.contains(&key)) { continue; }
                if entry.kind == Kind::Alarm && self.active.is_some() && now.saturating_sub(due) <= LATE_MS { continue; }
                self.fired.insert(key);
                self.snoozed.remove(&entry.id);
                if now.saturating_sub(due) > LATE_MS { continue; }
                if entry.kind == Kind::Alarm {
                    ring(app);
                    let choice = Arc::new(Mutex::new(None));
                    let label = format!("alarm-{now}");
                    if crate::alarm::present(app, &label, entry.id.starts_with("app:")).is_ok() {
                        self.active = Some((entry.clone(), now, choice, Some(label)));
                        continue;
                    }
                    // Native fallback if Windows cannot create the WebView.
                    crate::desktop::bring_to_front(app);
                    let response = Arc::clone(&choice);
                    app.dialog().message(if entry.id.starts_with("app:") { "Сработало напоминание приложения" } else { "Время события в календаре Хаба" })
                        .title("Будильник Хаба")
                        .buttons(MessageDialogButtons::OkCancelCustom("Выключить".into(), "Отложить на 5 минут".into()))
                        .show_with_result(move |result| {
                            let snooze = matches!(result, MessageDialogResult::Custom(text) if text == "Отложить на 5 минут");
                            *response.lock().unwrap_or_else(|e| e.into_inner()) = Some(snooze);
                        });
                    self.active = Some((entry.clone(), now, choice, None));
                } else {
                    let notification = app.notification().builder();
                    let notification = if entry.id.starts_with("app:") {
                        notification.title("Напоминание Хаба").body("Сработало напоминание приложения")
                    } else { notification.title("Календарь Хаба").body("Время события") };
                    // На Windows отсутствие звука у этой обвязки создаёт тихий toast.
                    let notification = if entry.kind == Kind::Normal { notification.sound("Default") } else { notification };
                    let _ = notification.show();
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn schedule_valid_calendar_and_app_reminders_without_titles() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().into());
        store.set_key(Some(crate::crypto::DataKey::random()));
        store.set_json("calendar", "events/one", &json!({ "title": "Личный текст", "reminder": { "at": 12345, "kind": "alarm" } })).unwrap();
        store.set_json("calendar", "events/bad", &json!({ "reminder": { "at": 12345, "kind": "wrong" } })).unwrap();
        store.set_json("calendar", "device/calendar-import", &json!({ "reminder": { "at": 12345, "kind": "normal" } })).unwrap();
        store.set_json("hub", "app-reminders/one", &json!({ "title": "Личный текст", "at": 23456, "kind": "normal" })).unwrap();
        store.set_json("hub", "app-reminders/bad/nested", &json!({ "at": 23456, "kind": "normal" })).unwrap();
        let items = schedule(&store, 10_000).unwrap();
        assert_eq!(items, vec![
            Scheduled { id: "one".into(), at: 12345, kind: Kind::Alarm },
            Scheduled { id: "app:one".into(), at: 23456, kind: Kind::Normal },
        ]);
        assert!(!serde_json::to_string(&items).unwrap().contains("Личный"));
        store.remove("hub", "app-reminders/one").unwrap();
        assert_eq!(schedule(&store, 10_000).unwrap(), vec![items[0].clone()]);
    }

    #[test]
    fn occasions_use_local_dates_and_one_notification_per_offset() {
        use jiff::{tz::TimeZone, Timestamp};
        let zone = TimeZone::get("Europe/Moscow").unwrap();
        let ms = |value: &str| value.parse::<Timestamp>().unwrap().as_millisecond() as u64;
        let occasion: Occasion = serde_json::from_value(json!({
            "v": 1, "day": 29, "month": 2, "year": 2000, "repeat": "yearly", "leap": "mar1",
            "time": "09:00", "offsets": [0, 1, 1],
        })).unwrap();
        let entries = occasion_reminders("birthday", occasion, ms("2027-02-25T00:00:00Z"), &zone);
        assert_eq!(entries.len(), 2);
        assert!(entries.iter().all(|entry| entry.kind == Kind::Normal));
        assert!(entries.iter().any(|entry| entry.at == ms("2027-03-01T06:00:00Z")));
        assert!(entries.iter().any(|entry| entry.at == ms("2027-02-28T06:00:00Z")));
    }

    #[test]
    fn recurring_reminders_follow_the_series_zone_and_skip_dates() {
        let epoch = |s: &str| s.parse::<jiff::Timestamp>().unwrap().as_millisecond() as u64;
        let mut event = json!({
            "date": "2026-03-22", "time": "09:00",
            "repeat": { "kind": "weekly", "timeZone": "Europe/Berlin", "until": "2026-04-05", "skip": ["2026-04-05"] }
        });
        let list = |event: &serde_json::Value| occurrences("series", event, Reminder {
            at: 0, minutes: 15, kind: Kind::Normal,
        }, epoch("2026-03-22T06:00:00Z")).unwrap();
        let entries = list(&event);
        assert_eq!(entries.iter().map(|e| e.at).collect::<Vec<_>>(), [
            epoch("2026-03-22T07:45:00Z"),
            epoch("2026-03-29T06:45:00Z"),
        ]);
        assert_ne!(entries[0].id, entries[1].id);
        event["repeat"]["skip"] = json!([]);
        assert_eq!(list(&event).len(), 3);
    }
}
