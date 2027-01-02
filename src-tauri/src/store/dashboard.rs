//! Session-scoped data for the main window. Locks protect only cache publication.
//! On a concurrent edit discard the result rather than pair stale rows with new clocks.
use super::{Dump, Store, Value, LOCKED};
use serde_json::{json, Map};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

#[derive(Default)]
pub(super) struct Dashboard(Mutex<BTreeMap<String, Source>>);

#[derive(Default)]
struct Source {
    version: u64,
    dirty: BTreeSet<String>,
    cached: Option<Dump>,
    calendar: CalendarIndex,
    names: Option<Arc<Vec<Name>>>,
}
#[derive(Default)]
struct CalendarIndex {
    dates: BTreeMap<String, BTreeSet<String>>,
    recurring: BTreeSet<String>,
    other: BTreeSet<String>,
}
impl CalendarIndex {
    fn update(&mut self, key: &str, row: &Value, insert: bool) {
        let date = row["date"].as_str().unwrap_or_default();
        let group = if !key.starts_with("events/") {
            &mut self.other
        } else if row["repeat"].is_object() {
            &mut self.recurring
        } else {
            self.dates.entry(date.into()).or_default()
        };
        if insert {
            group.insert(key.into());
        } else {
            group.remove(key);
            if group.is_empty() && key.starts_with("events/") && !row["repeat"].is_object() {
                self.dates.remove(date);
            }
        }
    }

    fn candidates(&self, dates: &[String]) -> BTreeSet<&String> {
        let mut keys: BTreeSet<_> = self.other.iter().chain(&self.recurring).collect();
        for date in dates {
            if let Some(group) = self.dates.get(date) {
                keys.extend(group);
            }
        }
        keys
    }
}

impl Dashboard {
    pub(super) fn clear(&self) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
    pub(super) fn mark(&self, ns: &str, key: &str) {
        let mut sources = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(source) = sources.get_mut(ns) {
            source.version = source.version.wrapping_add(1);
            source.names = None;
            if source.cached.is_some() {
                source.dirty.insert(key.to_string());
                if source.dirty.len() > 100_000 {
                    source.cached = None;
                    source.dirty.clear();
                }
            }
        }
    }
}

pub(super) fn label(s: &str) -> String {
    let name = s.split_whitespace().collect::<Vec<_>>().join(" ");
    icu_normalizer::ComposingNormalizerBorrowed::new_nfc()
        .normalize(&name)
        .into_owned()
}

pub(super) fn clean(s: &str) -> String {
    label(s).to_lowercase().replace('ё', "е")
}

pub(super) fn activity_key(prefix: &str, name: &str) -> String {
    let hash = name.bytes().fold(0xcbf29ce484222325u64, |h, b| {
        (h ^ u64::from(b)).wrapping_mul(0x100000001b3)
    });
    format!("{prefix}/{hash:x}")
}

#[derive(Default)]
struct Name {
    label: String,
    key: String,
    pin: bool,
    count: usize,
    last: u64,
}

fn names(rows: Vec<(String, usize, u64)>, pins: Value) -> Vec<Name> {
    let mut names = BTreeMap::<String, Name>::new();
    for pin in pins
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        let key = clean(pin);
        if key.is_empty() || pin.encode_utf16().count() > 180 {
            continue;
        }
        names.entry(key.clone()).or_insert_with(|| Name {
            key,
            label: pin.to_owned(),
            pin: true,
            ..Default::default()
        });
    }
    for (label, count, at) in rows {
        let key = clean(&label);
        let name = names.entry(key.clone()).or_insert_with(|| Name {
            key,
            ..Default::default()
        });
        if !name.pin && name.last < at {
            name.label = label.into();
        }
        name.last = name.last.max(at);
        name.count += count;
    }
    names.into_values().collect()
}

fn best(names: &[Name], query: &str) -> Vec<String> {
    use std::cmp::Reverse;
    let word = format!(" {query}");
    let mut hits = Vec::with_capacity(6);
    for name in names {
        if !name.key.contains(query) {
            continue;
        }
        let group = if name.key.starts_with(query) {
            0
        } else if name.key.contains(&word) {
            1
        } else {
            2
        };
        let item = (
            group,
            !name.pin,
            Reverse(name.count),
            Reverse(name.last),
            &name.key,
            &name.label,
        );
        let pos = hits.partition_point(|h| h < &item);
        if pos < 5 {
            hits.insert(pos, item);
            hits.truncate(5);
        }
    }
    hits.into_iter().map(|h| h.5.clone()).collect()
}

impl Store {
    fn check_dashboard(&self, session: u64) -> Result<(), String> {
        if session != self.session() || !self.is_open() {
            return Err(LOCKED.into());
        }
        Ok(())
    }

    pub fn activity_suggestions(&self, session: u64, query: &str) -> Result<Vec<String>, String> {
        if query.encode_utf16().count() > 180 || query.trim().is_empty() {
            return Ok(vec![]);
        }
        let (version, cached) = {
            let _guard = self.readable_files()?;
            self.check_dashboard(session)?;
            let mut sources = self.dashboard.0.lock().unwrap_or_else(|e| e.into_inner());
            let source = sources.entry("chronos".into()).or_default();
            (source.version, source.names.clone())
        };
        let index = match cached {
            Some(saved) => saved,
            None => Arc::new(names(
                self.activity_names(session)?,
                self.get_json("chronos", "settings/pinned")?
                    .unwrap_or_default(),
            )),
        };
        let result = best(&index, &clean(query));
        let _guard = self.readable_files()?;
        self.check_dashboard(session)?;
        let mut sources = self.dashboard.0.lock().unwrap_or_else(|e| e.into_inner());
        let source = sources.get_mut("chronos").ok_or(LOCKED)?;
        if self.session() != session || source.version != version {
            return Ok(vec![]);
        }
        source.names = Some(index);
        Ok(result)
    }

    pub fn dashboard(&self, session: u64, ns: &str, dates: &[String]) -> Result<Value, String> {
        if dates.len() > 366 || dates.iter().any(|d| weekday(d).is_none()) {
            return Err("Проверьте даты".into());
        }
        let prefixes: &[&str] = match ns {
            "calendar" => &["events", "occasions"],
            "books" => &["books"],
            "challenges" => &["attempts", "challenges", "entries", "checkins"],
            "nine-lists" => &["records", "project-steps"],
            "knowledge" => &["notes", "vaults", "folders", "trash"],
            "repetition" => &["localstorage"],
            _ => return Err("Неизвестный виджет".into()),
        };
        let (version, cached, dirty, mut calendar) = {
            let _guard = self.readable_files()?;
            self.check_dashboard(session)?;
            let mut sources = self.dashboard.0.lock().unwrap_or_else(|e| e.into_inner());
            let source = sources.entry(ns.into()).or_default();
            (
                source.version,
                source.cached.take(),
                std::mem::take(&mut source.dirty),
                std::mem::take(&mut source.calendar),
            )
        };
        let extra = match ns {
            "nine-lists" => vec!["organization".to_string()],
            "knowledge" => vec!["localstorage/active-vault".to_string()],
            "repetition" => vec!["localstorage/tb-log".into(), "localstorage/tb-meta".into()],
            _ => vec![],
        };
        let mut data = if let Some(mut data) = cached {
            let keys: Vec<_> = dirty
                .into_iter()
                .filter(|k| {
                    extra.contains(k)
                        || prefixes
                            .iter()
                            .any(|p| k.strip_prefix(p).is_some_and(|s| s.starts_with('/')))
                })
                .collect();
            for batch in keys.chunks(256) {
                let mut patch = self.dump_keys(ns, batch)?;
                for key in batch.iter().cloned() {
                    if let Some(old) = data.json.remove(&key) {
                        if ns == "calendar" {
                            calendar.update(&key, &old, false);
                        }
                    }
                    data.basis.remove(&key);
                    if let Some(mut v) = patch.json.remove(&key) {
                        if project(ns, &key, &mut v) {
                            if ns == "calendar" {
                                calendar.update(&key, &v, true);
                            }
                            data.json.insert(key, v);
                        }
                    }
                }
                data.basis.extend(patch.basis);
            }
            data
        } else {
            calendar = CalendarIndex::default();
            let mut data = Dump::default();
            for prefix in prefixes {
                let mut batch = if ns == "repetition" {
                    self.search_dump(ns, prefix)?
                } else if ns == "knowledge" && *prefix == "notes" {
                    Dump {
                        json: self.json_fields(
                            ns,
                            prefix,
                            &[
                                "id",
                                "title",
                                "updatedAt",
                                "folderId",
                                "vaultId",
                                "deleted",
                                "trashedAt",
                                "hidden",
                                "private",
                                "archived",
                                "deletedAt",
                                "purging",
                                "purged",
                                "conflict",
                            ],
                        )?,
                        ..Default::default()
                    }
                } else {
                    self.dump_prefix(ns, prefix)?
                };
                batch.json.retain(|k, v| project(ns, k, v));
                if ns == "calendar" {
                    for (key, row) in &batch.json {
                        calendar.update(key, row, true);
                    }
                }
                data.json.extend(batch.json);
                data.basis.extend(batch.basis);
            }
            if !extra.is_empty() {
                let mut other = self.dump_keys(ns, &extra)?;
                other.json.retain(|k, v| project(ns, k, v));
                data.json.extend(other.json);
                data.basis.extend(other.basis);
            }
            data
        };
        let result = if ns == "knowledge" {
            knowledge(&data)
        } else if ns == "challenges" {
            super::challenges::cards(&data, jiff::Timestamp::now().as_millisecond())
                .unwrap_or_else(|| select(ns, &data, dates, &calendar))
        } else if ns == "books" {
            books(&data)
        } else if ns == "nine-lists" {
            task_cards(&data)
        } else if ns == "repetition" {
            repetition(&data, dates).unwrap_or_else(|| select(ns, &data, dates, &calendar))
        } else {
            select(ns, &data, dates, &calendar)
        };
        let _guard = self.readable_files()?;
        self.check_dashboard(session)?;
        let mut sources = self.dashboard.0.lock().unwrap_or_else(|e| e.into_inner());
        let source = sources.get_mut(ns).ok_or(LOCKED)?;
        if self.session() != session || source.version != version {
            return Err("Данные виджета изменились".into());
        }
        if data.json.len() <= 100_000 {
            if matches!(ns, "books" | "repetition" | "knowledge") {
                data.basis.clear();
            }
            source.calendar = calendar;
            source.cached = Some(data);
        }
        Ok(result)
    }
}

// Calendar dates are civil dates from the shell, independent of the host timezone.
fn weekday(date: &str) -> Option<usize> {
    let b = date.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' || !date.is_ascii() {
        return None;
    }
    let mut y = date[..4].parse::<usize>().ok()?;
    let m = date[5..7].parse::<usize>().ok()?;
    let d = date[8..].parse::<usize>().ok()?;
    let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    if !(2000..=2999).contains(&y)
        || !(1..=12).contains(&m)
        || d == 0
        || d > [
            31,
            28 + usize::from(leap),
            31,
            30,
            31,
            30,
            31,
            31,
            30,
            31,
            30,
            31,
        ][m - 1]
    {
        return None;
    }
    if m < 3 {
        y -= 1;
    }
    Some((y + y / 4 - y / 100 + y / 400 + [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4][m - 1] + d) % 7)
}

fn occurs(event: &Value, day: &str, dow: usize) -> bool {
    let Some(start) = event["date"].as_str() else {
        return false;
    };
    if start > day || weekday(start).is_none() {
        return false;
    }
    let repeat = &event["repeat"];
    if repeat["until"]
        .as_str()
        .is_some_and(|t| !t.is_empty() && t < day)
        || repeat["skip"]
            .as_array()
            .is_some_and(|a| a.iter().any(|d| d == day))
    {
        return false;
    }
    match repeat["kind"].as_str() {
        Some("daily") => true,
        Some("weekdays") => (1..=5).contains(&dow),
        Some("weekly") => weekday(start) == Some(dow),
        Some("monthly") => start[8..] == day[8..],
        Some("yearly") => start[5..] == day[5..],
        _ => start == day,
    }
}

fn retain(value: &mut Value, fields: &[&str]) {
    if let Some(obj) = value.as_object_mut() {
        obj.retain(|key, _| fields.contains(&key.as_str()));
    }
}
fn card(value: &mut Value) {
    retain(value, &["id", "questions", "snooze", "retention"]);
    if let Some(questions) = value.get_mut("questions").and_then(Value::as_array_mut) {
        for question in questions {
            retain(question, &["bad", "due", "s", "last"]);
        }
    }
}
fn project(ns: &str, key: &str, v: &mut Value) -> bool {
    match ns {
        "books" => retain(
            v,
            &[
                "id",
                "title",
                "updatedAt",
                "deleted",
                "trashedAt",
                "hidden",
                "private",
                "archived",
                "deletedAt",
                "purging",
                "purged",
                "conflict",
                "status",
                "progress",
            ],
        ),
        "knowledge" if key.starts_with("notes/") => retain(
            v,
            &[
                "id",
                "title",
                "updatedAt",
                "folderId",
                "vaultId",
                "deleted",
                "trashedAt",
                "hidden",
                "private",
                "archived",
                "deletedAt",
                "purging",
                "purged",
                "conflict",
            ],
        ),
        "knowledge" if key.starts_with("folders/") => retain(
            v,
            &[
                "id",
                "name",
                "parent",
                "hidden",
                "private",
                "deleted",
                "trashedAt",
                "archived",
                "deletedAt",
                "purging",
                "purged",
                "conflict",
            ],
        ),
        "knowledge" if key.starts_with("trash/") => retain(v, &["id", "kind", "trashedAt"]),
        "knowledge" if key.starts_with("vaults/") => retain(
            v,
            &[
                "id",
                "name",
                "purged",
                "hidden",
                "private",
                "deleted",
                "trashedAt",
                "archived",
                "deletedAt",
                "purging",
                "conflict",
            ],
        ),
        "repetition" => {
            if let Some(text) = v.as_str() {
                *v = serde_json::from_str(text).unwrap_or_default();
            }
            match key {
                "localstorage/tb-records" => {
                    if let Some(cards) = v.as_array_mut() {
                        for c in cards {
                            card(c);
                        }
                    }
                }
                "localstorage/tb-log" => {
                    if let Some(entries) = v.as_array_mut() {
                        for row in entries {
                            if let Some(cells) = row.as_array_mut() {
                                cells.truncate(3);
                                if cells.len() > 1 {
                                    cells[1] = Value::Null;
                                }
                            }
                        }
                    }
                }
                "localstorage/tb-meta" => retain(v, &["settings", "legacyByDay"]),
                _ if key.starts_with("localstorage/tb-record%2Fr-") => {
                    retain(v, &["record", "deleted"]);
                    if let Some(record) = v.get_mut("record") {
                        card(record);
                    }
                }
                _ => return false,
            }
        }
        _ => (),
    }
    true
}

// UTC day number for the app's date-only review log (no local timezone).
pub(super) fn day_number(date: &str) -> Option<i64> {
    weekday(date)?;
    let year = date[..4].parse::<i64>().ok()?;
    let month = date[5..7].parse::<i64>().ok()?;
    let day = date[8..].parse::<i64>().ok()?;
    let y = year - i64::from(month <= 2);
    let march_month = if month > 2 { month - 3 } else { month + 9 };
    Some(y * 365 + y / 4 - y / 100 + y / 400 + (153 * march_month + 2) / 5 + day - 719469)
}

fn repetition(data: &Dump, dates: &[String]) -> Option<Value> {
    let [today, tomorrow, calendar_day] = dates else {
        return None;
    };
    let read = |k: &str| data.json.get(k).unwrap_or(&Value::Null);
    let meta = read("localstorage/tb-meta");
    let settings = &meta["settings"];
    let mut records = BTreeMap::new();
    let path = |id: &Value, i: usize| {
        super::search::card_key(&match id {
            Value::String(s) if !s.is_empty() => s.clone(),
            Value::Number(n) if n.as_f64() != Some(0.) => n.to_string(),
            _ => format!("legacy-{i}"),
        })
    };
    for (i, r) in read("localstorage/tb-records")
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
    {
        if r.is_object() {
            records.insert(path(&r["id"], i), r);
        }
    }
    for (key, value) in &data.json {
        if !key.starts_with("localstorage/tb-record%2Fr-") {
            continue;
        }
        let record = &value["record"];
        if value["deleted"] == true {
            records.remove(key);
        } else if record.is_object() && path(&record["id"], 0) == *key {
            records.insert(key.clone(), record);
        }
    }
    let topics = settings["mode"] != "questions";
    let decay = -settings["fsrsW"]
        .as_array()
        .filter(|w| w.len() == 21 && w.iter().all(Value::is_number))
        .and_then(|w| w[20].as_f64())
        .unwrap_or(0.1542);
    let factor = 0.9f64.powf(1. / decay) - 1.;
    let mut active = false;
    let mut due = [0usize; 2];
    let days = [day_number(today)?, day_number(tomorrow)?];
    for record in records.values() {
        let Some(questions) = record["questions"].as_array() else {
            continue;
        };
        let retention = record["retention"]
            .as_f64()
            .filter(|v| *v != 0.)
            .or_else(|| settings["retention"].as_f64().filter(|v| *v != 0.))
            .unwrap_or(0.9);
        for (i, date) in [today, tomorrow].iter().enumerate() {
            let mut count = 0;
            let mut sum = 0.;
            for q in questions.iter().filter(|q| q["bad"] != true) {
                active = true;
                if record["snooze"].as_str().is_some_and(|s| s > date.as_str()) {
                    break;
                }
                if !topics {
                    if q["s"].is_null() || q["due"].as_str().is_none_or(|d| d <= date.as_str()) {
                        due[i] += 1;
                    }
                } else if q["s"].is_null() {
                    due[i] += 1;
                    count = 0;
                    break;
                } else {
                    let elapsed = (days[i] - day_number(q["last"].as_str()?)?).max(0) as f64;
                    sum += (1. + factor * elapsed / q["s"].as_f64()?).powf(decay);
                    count += 1;
                }
            }
            if count > 0 && sum / count as f64 <= retention + 1e-9 {
                due[i] += 1;
            }
        }
    }
    let mut logged = BTreeSet::new();
    let mut total = 0;
    let mut remembered = 0;
    let calendar = day_number(calendar_day)?;
    let (mut answers, mut correct) = (0, 0);
    for entry in read("localstorage/tb-log").as_array().into_iter().flatten() {
        total += 1;
        if entry[2] == 1 {
            remembered += 1;
        }
        if let Some(day) = entry[0].as_i64() {
            logged.insert(day);
            if day == calendar && (entry[2] == 0 || entry[2] == 1) {
                answers += 1;
                if entry[2] == 1 {
                    correct += 1;
                }
            }
        }
    }
    for (date, n) in meta["legacyByDay"].as_object().into_iter().flatten() {
        if n.as_f64().is_some_and(|v| v > 0.) {
            if let Some(day) = day_number(date) {
                logged.insert(day);
            }
        }
    }
    let mut cursor = days[0];
    if !logged.contains(&cursor) {
        cursor -= 1;
    }
    let mut streak = 0;
    while logged.contains(&cursor) {
        cursor -= 1;
        streak += 1;
    }
    Some(
        json!({"json":{},"review":{"topics":topics,"active":active,"count":records.len(),"due":due,
        "streak":streak,"total":total,"remembered":remembered,"answers":answers,"correct":correct}}),
    )
}

#[test]
fn review_only_returns_counts() {
    let mut data = Dump::default();
    let dates = [
        "2026-12-28".to_string(),
        "2026-12-29".to_string(),
        "2026-12-28".to_string(),
    ];
    assert_eq!(day_number("2000-01-01"), Some(10957));
    data.json.insert(
        "localstorage/tb-records".into(),
        json!([{"id":"a","questions":[{}]},{"id":"b","snooze":"2026-12-29","questions":[{}]}]),
    );
    data.json
        .insert(super::search::card_key("a"), json!({"deleted":true}));
    data.json.insert(
        "localstorage/tb-log".into(),
        json!([[day_number(&dates[0]), "private", 1]]),
    );
    let out = repetition(&data, &dates).unwrap();
    assert_eq!(out["review"]["due"], json!([0, 1]));
    assert_eq!(out["review"]["answers"], 1);
    assert!(!out.to_string().contains("private"));
}

// Widget title and latest 30 entries are computed from one session snapshot.
// Keep the full metadata here for subsequent patches, never send note bodies.
fn knowledge(data: &Dump) -> Value {
    let get = |kind: &str, id: &str| data.json.get(&format!("{kind}/{id}"));
    let trashed =
        |id: &str| get("trash", id).is_some_and(|v| v["id"] == id && v["trashedAt"].is_string());
    let available = |id: &str| {
        if trashed(id) && get("trash", id).is_some_and(|v| v["kind"] == "vault") {
            return false;
        }
        match get("vaults", id) {
            Some(v)
                if v["id"] == id && v["name"].as_str().is_some_and(|s| !s.trim().is_empty()) =>
            {
                available_row(v)
            }
            _ => id == "default",
        }
    };
    let saved = data
        .json
        .get("localstorage/active-vault")
        .and_then(Value::as_str);
    let vault = saved
        .filter(|id| available(id))
        .or_else(|| available("default").then_some("default"))
        .or_else(|| {
            data.json
                .keys()
                .filter_map(|k| k.strip_prefix("vaults/"))
                .find(|id| available(id))
        });
    let mut hidden = BTreeMap::new();
    let mut rows = Vec::new();
    for (key, n) in &data.json {
        let Some(id) = key.strip_prefix("notes/") else {
            continue;
        };
        let owner = n["vaultId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("default");
        if n["id"] != id
            || id.is_empty()
            || vault != Some(owner)
            || trashed(id)
            || !available_row(n)
            || n["trashedAt"].is_string()
        {
            continue;
        }
        let mut folder = n["folderId"].as_str();
        let mut seen = BTreeSet::new();
        let mut skip = false;
        while let Some(parent) = folder.filter(|p| !p.is_empty()) {
            if let Some(&known) = hidden.get(parent) {
                skip = known;
                break;
            }
            if !seen.insert(parent) {
                skip = true;
                break;
            }
            let Some(f) = get("folders", parent) else {
                skip = true;
                break;
            };
            if f["id"] != parent
                || !available_row(f)
                || f["name"].as_str().is_none_or(str::is_empty)
            {
                skip = true;
                break;
            }
            if trashed(parent) {
                skip = true;
                break;
            }
            folder = f["parent"].as_str();
        }
        for id in seen {
            hidden.insert(id, skip);
        }
        if !skip {
            rows.push((key, n, n["updatedAt"].as_i64().unwrap_or(0)));
        }
    }
    let count = rows.len();
    let order =
        |a: &(&String, &Value, i64), b: &(&String, &Value, i64)| b.2.cmp(&a.2).then(a.0.cmp(b.0));
    if count > 30 {
        rows.select_nth_unstable_by(30, order);
        rows.truncate(30);
    }
    rows.sort_unstable_by(order);
    let json: Map<String, Value> = rows
        .into_iter()
        .map(|(k, n, _)| (k.clone(), n.clone()))
        .collect();
    json!({"noteCount":count,"json":json})
}

#[test]
fn notes_widget_limits_payload_and_rechecks_parent_trash() {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::new(dir.path().into());
    db.set_key(Some(crate::crypto::DataKey::random()));
    let put = |k: &str, v: Value| db.set_json_quiet("knowledge", k, &v).unwrap();
    put("folders/a", json!({"id":"a","name":"Работа"}));
    put("folders/b", json!({"id":"b","name":"Дела","parent":"a"}));
    for i in 0..100 {
        let id = format!("n{i}");
        put(
            &format!("notes/{id}"),
            json!({"id":id,"title":"Материал","body":"не передаётся","folderId":"b","updatedAt":i}),
        );
    }
    put("vaults/v", json!({"id":"v","name":"Личное"}));
    put("notes/other", json!({"id":"other","vaultId":"v"}));
    let read = || db.dashboard(db.session(), "knowledge", &[]).unwrap();
    let first = read();
    assert_eq!(first["noteCount"], 100);
    assert_eq!(first["json"].as_object().unwrap().len(), 30);
    assert_eq!(first["json"]["notes/n99"]["updatedAt"], 99);
    assert!(first["json"]["notes/n69"].is_null());
    assert!(!first.to_string().contains("не передаётся"));
    put("trash/a", json!({"id":"a","trashedAt":"2026-01-01"}));
    assert_eq!(read()["noteCount"], 0);
    db.remove_quiet("knowledge", "trash/a").unwrap();
    assert_eq!(read()["noteCount"], 100);
    put("localstorage/active-vault", json!("v"));
    assert_eq!(read()["noteCount"], 1);
}

fn select(ns: &str, data: &Dump, dates: &[String], calendar: &CalendarIndex) -> Value {
    let mut out = Dump::default();
    let mut occurrences = BTreeMap::<&str, Vec<&str>>::new();
    let days: BTreeMap<_, _> = dates
        .iter()
        .map(|d| (d.as_str(), weekday(d).unwrap()))
        .collect();
    let active: BTreeSet<_> = if ns == "challenges" {
        data.json
            .iter()
            .filter(|(k, a)| k.starts_with("attempts/") && a["finishedAt"].is_null())
            .filter_map(|(_, a)| a["id"].as_str())
            .collect()
    } else {
        BTreeSet::new()
    };
    let candidates: Box<dyn Iterator<Item = (&String, &Value)> + '_> = if ns == "calendar" {
        Box::new(
            calendar
                .candidates(dates)
                .into_iter()
                .map(|k| (k, &data.json[k])),
        )
    } else {
        Box::new(data.json.iter())
    };
    for (key, row) in candidates {
        match ns {
            "calendar" if key.starts_with("events/") => {
                let matches: Vec<_> = if row["repeat"].is_object() {
                    days.iter()
                        .filter(|(d, w)| occurs(row, d, **w))
                        .map(|(d, _)| *d)
                        .collect()
                } else if let Some((date, _)) =
                    row["date"].as_str().and_then(|d| days.get_key_value(d))
                {
                    vec![*date]
                } else {
                    vec![]
                };
                if matches.is_empty() {
                    continue;
                }
                occurrences.insert(key, matches);
            }
            "challenges" => {
                if key.starts_with("attempts/") && !row["finishedAt"].is_null() {
                    continue;
                }
                if (key.starts_with("entries/") || key.starts_with("checkins/"))
                    && !row["attemptId"]
                        .as_str()
                        .is_some_and(|id| active.contains(id))
                {
                    continue;
                }
            }
            _ => (),
        }
        out.json.insert(key.clone(), row.clone());
        if matches!(ns, "calendar" | "challenges") {
            if let Some(clock) = data.basis.get(key) {
                out.basis.insert(key.clone(), clock.clone());
            }
        }
    }
    let mut result = json!({"basis":out.basis,"occurrences":occurrences});
    result["json"] = Value::Object(out.json);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn calendar_rules_and_boundaries() {
        assert_eq!(weekday("2026-12-28"), Some(1));
        assert_eq!(weekday("2026-02-29"), None);
        assert_eq!(weekday("2028-02-29"), Some(2));
        for (kind, hits) in [
            ("daily", 3),
            ("weekdays", 2),
            ("weekly", 1),
            ("monthly", 1),
            ("yearly", 1),
        ] {
            let row = json!({"date":"2026-12-28","repeat":{"kind":kind,"skip":["2026-12-29"],"until":"2027-01-03"}});
            let count = [
                "2026-12-28",
                "2026-12-29",
                "2027-01-01",
                "2027-01-03",
                "2027-01-04",
            ]
            .iter()
            .filter(|d| occurs(&row, d, weekday(d).unwrap()))
            .count();
            assert_eq!(count, hits, "{kind}");
        }
    }

    #[test]
    fn incremental_calendar_and_private_suggestions() {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::new(dir.path().into());
        db.set_key(Some(crate::crypto::DataKey::random()));
        let session = db.session();
        let day = ["2026-12-28".to_string()];
        db.set_json(
            "calendar",
            "events/e",
            &json!({"date":"2026-12-27","repeat":{"kind":"daily"}}),
        )
        .unwrap();
        assert_eq!(
            db.dashboard(session, "calendar", &day).unwrap()["occurrences"]["events/e"],
            json!(day)
        );
        db.set_json("calendar", "events/e", &json!({"date":"2026-12-30"}))
            .unwrap();
        assert_eq!(
            db.dashboard(session, "calendar", &day).unwrap()["json"],
            json!({})
        );
        for (id, name) in [
            ("a", "Чтение Хайека"),
            ("b", "чтение   хайека"),
            ("c", "Хайек"),
        ] {
            db.set_json(
                "chronos",
                &format!("records/r-{id}"),
                &json!({"id":id,"startedAt":1,"endedAt":2,"name":name}),
            )
            .unwrap();
        }
        db.set_json("chronos", "settings/pinned", &json!(["Чтение Хайека"]))
            .unwrap();
        assert_eq!(
            db.activity_suggestions(session, "ХАЙ").unwrap(),
            ["Хайек", "Чтение Хайека"]
        );
        db.remove("chronos", "records/r-c").unwrap();
        assert_eq!(
            db.activity_suggestions(session, "хай").unwrap(),
            ["Чтение Хайека"]
        );
        db.set_key(None);
        assert!(db.activity_suggestions(session, "хай").is_err());
        assert!(db.dashboard(session, "calendar", &day).is_err());
    }
}

pub(super) fn available_row(v: &Value) -> bool {
    v.is_object()
        && [
            "deleted",
            "hidden",
            "private",
            "trashedAt",
            "archived",
            "deletedAt",
            "purging",
            "purged",
            "conflict",
        ]
        .iter()
        .all(|field| {
            let x = &v[*field];
            x.is_null() || x == false || x == "" || x == 0
        })
}

fn books(data: &Dump) -> Value {
    let mut reading = Vec::new();
    let (mut count, mut read) = (0, 0);
    for (k, v) in &data.json {
        if !available_row(v) {
            continue;
        }
        count += 1;
        if v["status"] == "read" {
            read += 1;
        }
        if v["status"] == "reading" {
            reading.push((k, v));
        }
    }
    reading.sort_by_key(|(_, v)| std::cmp::Reverse(v["updatedAt"].as_i64().unwrap_or_default()));
    let json: Map<_, _> = reading
        .into_iter()
        .take(16)
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    json!({"json":json,"books":{"count":count,"read":read}})
}

fn task_cards(data: &Dump) -> Value {
    let db = &data.json;
    let mut tasks = Vec::new();
    let mut projects = Map::new();
    let mut steps: BTreeMap<&str, Vec<&Value>> = BTreeMap::new();
    let mut raw = Map::new();
    for (key, row) in db {
        if key == "organization" {
            raw.insert(key.clone(), row.clone());
            continue;
        }
        if !available_row(row) {
            continue;
        }
        if key.starts_with("project-steps/") {
            if let Some(id) = row["projectId"].as_str() {
                steps.entry(id).or_default().push(row);
            }
            raw.insert(key.clone(), row.clone());
            continue;
        }
        let Some(id) = key.strip_prefix("records/") else {
            continue;
        };
        if row["id"] != id
            || !matches!(
                row["list"].as_str(),
                Some("projects" | "backlog" | "waiting" | "someday" | "done")
            )
        {
            continue;
        }
        let mut r = row.clone();
        let placement = &db.get("organization").unwrap_or(&Value::Null)["placements"][id];
        if placement.is_object() && placement["recordRevision"] == row["placementRevision"] {
            for field in ["list", "sectionId", "completedAt", "completedFrom"] {
                r[field] = placement[field].clone();
            }
        }
        if let (Some(project), Some(step)) = (
            r["projectStep"]["projectId"].as_str(),
            r["projectStep"]["stepId"].as_str(),
        ) {
            if let Some(v) = db
                .get(&format!("project-steps/{project}/{step}"))
                .filter(|v| available_row(v))
            {
                if v["completed"] == true {
                    r["list"] = json!("done");
                    r["completedAt"] = v["completedAt"].clone();
                } else if r["list"] == "done" {
                    r["completedAt"] = Value::Null;
                    r["list"] = json!(r["completedFrom"]["list"].as_str().unwrap_or("backlog"));
                }
            }
        }
        if !matches!(
            r["list"].as_str(),
            Some("projects" | "backlog" | "waiting" | "someday" | "done")
        ) {
            continue;
        }
        if r["list"] == "done" && r["planDate"].is_null() && r["projectStep"].is_null() {
            continue;
        }
        // The form fetches the complete record and checks its revision before writing.
        retain(
            &mut r,
            &[
                "id",
                "text",
                "planOrder",
                "planDate",
                "priority",
                "list",
                "sectionId",
                "completedAt",
                "completedFrom",
                "projectStep",
                "nextStep",
            ],
        );
        raw.insert(
            key.clone(),
            if data.basis.contains_key(key) {
                json!({"id":id})
            } else {
                row.clone()
            },
        );
        tasks.push(r);
    }
    tasks.sort_by(|a, b| {
        a["planOrder"]
            .as_f64()
            .unwrap_or(0.)
            .total_cmp(&b["planOrder"].as_f64().unwrap_or(0.))
    });
    for p in tasks.iter().filter(|v| v["list"] == "projects") {
        let id = p["id"].as_str().unwrap();
        let mut items = steps.remove(id).unwrap_or_default();
        items.sort_by_key(|s| s["order"].as_i64().unwrap_or_default());
        let first = json!({"id":"first","text":p["nextStep"]});
        if p["nextStep"].as_str().is_some_and(|s| !s.is_empty())
            && !db.contains_key(&format!("project-steps/{id}/first"))
        {
            items.insert(0, &first);
        }
        let done = items.iter().filter(|s| s["completed"] == true).count();
        let next = items
            .iter()
            .find(|s| s["completed"] != true && s["text"].as_str().is_some_and(|s| !s.is_empty()));
        projects.insert(
            id.into(),
            json!({"done":done,"total":items.len(),"next":next}),
        );
    }
    let basis: BTreeMap<_, _> = data
        .basis
        .iter()
        .filter(|(k, _)| raw.contains_key(*k))
        .collect();
    json!({"json":raw,"basis":basis,"tasks":tasks,"projects":projects})
}

#[test]
fn task_cards_keep_other_sources_warm() {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::new(dir.path().into());
    db.set_key(Some(crate::crypto::DataKey::random()));
    let put = |k: &str, v: Value| db.set_json_quiet("nine-lists", k, &v).unwrap();
    for ns in ["books", "knowledge"] {
        db.dashboard(db.session(), ns, &[]).unwrap();
    }
    put("records/a", json!({"id":"a","list":"waiting","text":"А"}));
    put(
        "organization",
        json!({"placements":{"a":{"list":"backlog"}}}),
    );
    put(
        "records/b",
        json!({"id":"b","list":"backlog","private":true}),
    );
    put("records/p", json!({"id":"p","list":"projects"}));
    put(
        "project-steps/p/s",
        json!({"id":"s","projectId":"p","text":"Шаг"}),
    );
    let read = || db.dashboard(db.session(), "nine-lists", &[]).unwrap();
    let first = read();
    assert_eq!(first["tasks"].as_array().unwrap().len(), 2);
    assert_eq!(first["tasks"][0]["list"], "backlog");
    assert_eq!(first["projects"]["p"]["next"]["id"], "s");
    put(
        "records/a",
        json!({"id":"a","list":"backlog","planDate":"2026-02-02","text":"После правки"}),
    );
    let second = read();
    assert_eq!(second["tasks"][0]["planDate"], "2026-02-02");
    let sources = db.dashboard.0.lock().unwrap();
    for ns in ["books", "knowledge"] {
        assert_eq!(sources[ns].version, 0);
        assert!(sources[ns].cached.is_some());
    }
}
