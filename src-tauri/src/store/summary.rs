// The shell supplies actual local midnights. Never assume a fixed 24-hour day.
use super::{Store, Value, LOCKED};
use serde_json::{json, Map};
use std::{collections::BTreeMap, sync::Arc};

struct Detail {
    name: String,
    id: String,
    book: Option<String>,
    start: u64,
    from: u64,
    end: Option<u64>,
}

pub(super) struct Summary {
    details: Vec<Detail>,
    tracked_books: std::collections::BTreeSet<String>,
    at: u64,
    expires: u64,
    current: Option<String>,
    previous: u64,
    oldest: BTreeMap<String, u64>,
    intervals: Vec<(u64, u64, String)>,
    covered_parts: Vec<(u64, u64, String)>,
    running: Option<(u64, String)>,
}

impl Summary {
    fn report<'a>(&'a self, bounds: &[u64], now: u64) -> Value {
        let mut days = vec![BTreeMap::<&str, u64>::new(); bounds.len() - 1];
        let mut add = |from: u64, end: u64, name: &'a str| {
            let mut start = from.max(bounds[0]);
            let mut i = bounds.partition_point(|&t| t <= start) - 1;
            while start < end && i < days.len() {
                let cut = end.min(bounds[i + 1]);
                *days[i].entry(name).or_default() += cut - start;
                start = cut;
                i += 1;
            }
        };
        let start = self
            .intervals
            .partition_point(|(_, end, _)| *end <= bounds[0]);
        for (from, end, name) in &self.intervals[start..] {
            if *from >= bounds[bounds.len() - 1] {
                break;
            }
            add(*from, *end, name);
        }
        if let Some((from, name)) = &self.running {
            add(*from, now, name);
        }
        // A completely overlapped activity still appears with zero minutes
        // in the original calendar-day breakdown.
        for (start, end, name) in &self.covered_parts {
            if *start >= bounds[bounds.len() - 1] {
                break;
            }
            if *end <= bounds[0] {
                continue;
            }
            let mut i = bounds.partition_point(|t| t <= start).saturating_sub(1);
            while i < days.len() && bounds[i] < *end {
                days[i].entry(name).or_default();
                i += 1;
            }
        }
        json!({"at":now,"current":self.current,"previous":self.previous,"days":days,"oldest":self.oldest})
    }
}

struct Span<'a> {
    id: &'a str,
    name: &'a str,
    series: Option<&'a str>,
    book: Option<&'a str>,
    start: u64,
    end: Option<u64>,
    opened: u64,
    timer: bool,
}

impl Store {
    pub fn history_report(&self, bounds: &[u64], home: bool, now: u64) -> Result<Value, String> {
        if !(2..=367).contains(&bounds.len())
            || bounds.windows(2).any(|w| w[0] >= w[1])
            || bounds.last().copied().unwrap_or_default() > 8_640_000_000_000_000
        {
            return Err("Проверьте границы периода".into());
        }
        let session = self.session();
        let result = if home {
            let dump = self.history_since(bounds[0])?;
            let facts = summarize(&dump.json, now).map(|s| s.report(bounds, now));
            let mut result = json!({"facts":facts});
            result["json"] = Value::Object(dump.json);
            result
        } else {
            let (generation, saved) = {
                let _guard = self.readable_files()?;
                self.data_key()?;
                self.history.snapshot()
            };
            let facts = if let Some(cached) = saved.filter(|s| now >= s.at && now < s.expires) {
                Some(cached.report(bounds, now))
            } else {
                let dump = self.history_since(0)?;
                summarize(&dump.json, now).map(|summary| {
                    let result = summary.report(bounds, now);
                    self.history.remember(generation, Arc::new(summary));
                    result
                })
            };
            json!({"facts":facts})
        };
        if self.session() != session {
            return Err(LOCKED.into());
        }
        Ok(result)
    }
}

// Same supersession order as HubChronosTime.timeline, then allocate overlapping
// time once before grouping by activity. Category labels stay in the shell.
fn summarize(rows: &Map<String, Value>, now: u64) -> Option<Summary> {
    let mut expires = u64::MAX;
    let mut spans = Vec::with_capacity(rows.len());
    for r in rows.values() {
        let start = r["startedAt"].as_u64()?;
        let end = if r["endedAt"].is_null() {
            None
        } else {
            Some(r["endedAt"].as_u64()?)
        };
        let opened = r["openedAt"]
            .as_u64()
            .filter(|n| *n > 0 && *n <= 9007199254740991)
            .unwrap_or(start);
        for t in [start, opened, end.unwrap_or(0)] {
            if t > now {
                expires = expires.min(t);
            }
        }
        if start > now || end.unwrap_or(opened) > now {
            continue;
        }
        spans.push(Span {
            id: r["id"].as_str()?,
            name: r["name"].as_str()?,
            book: r["bookId"].as_str(),
            series: r["seriesId"].as_str(),
            start,
            end,
            opened,
            timer: r["timer"] == true,
        });
    }
    let mut timers: Vec<_> = spans
        .iter()
        .enumerate()
        .filter(|(_, r)| (r.timer || r.end.is_none()) && r.opened <= now)
        .map(|(i, r)| (r.opened, std::cmp::Reverse(r.id), i))
        .collect();
    timers.sort_unstable();
    for pair in timers.windows(2) {
        let r = &mut spans[pair[0].2];
        if r.end.is_none() {
            r.end = Some(pair[1].0);
        }
    }
    spans.retain(|r| r.end.is_none_or(|t| t > r.start));
    spans.sort_unstable_by_key(|r| r.start);
    // JS uses the device's localeCompare for equal starts. Let it resolve
    // ambiguous category ownership rather than changing a user's totals.
    if spans
        .windows(2)
        .any(|w| w[0].start == w[1].start && w[0].name != w[1].name)
    {
        return None;
    }
    let current = spans.iter().find(|r| r.end.is_none());
    let mut previous = 0u64;
    if let Some(series) = current.and_then(|r| r.series).filter(|s| !s.is_empty()) {
        for r in &spans {
            if r.id == series || r.series == Some(series) {
                if let Some(end) = r.end {
                    previous = previous.checked_add(end - r.start)?;
                }
            }
        }
    }
    let mut oldest = BTreeMap::new();
    let mut intervals = Vec::new();
    let mut covered_parts = Vec::new();
    let mut running = None;
    let mut details = Vec::with_capacity(spans.len());
    let mut tracked_books = std::collections::BTreeSet::new();
    let mut covered = 0;
    for r in &spans {
        let end = r.end.unwrap_or(now);
        let start = r.start.max(covered);
        if let (Some(book), Some(_)) = (r.book, r.end) {
            tracked_books.insert(book.to_owned());
        }
        details.push(Detail {
            name: r.name.into(),
            id: r.id.into(),
            book: r.book.map(str::to_owned),
            start: r.start,
            from: start.min(end),
            end: r.end,
        });
        if start > r.start && end > r.start {
            covered_parts.push((r.start, start.min(end), r.name.to_owned()));
        }
        if start < end {
            covered = end;
            oldest.entry(r.name.to_owned()).or_insert(r.start);
            intervals.push((start, end, r.name.to_owned()));
        }
        if r.end.is_none() {
            if start >= end {
                expires = expires.min(now.saturating_add(1));
            }
            running = Some((now, r.name.to_owned()));
        }
    }
    Some(Summary {
        details,
        tracked_books,
        at: now,
        expires,
        current: current.map(|r| r.id.to_owned()),
        previous,
        oldest,
        intervals,
        covered_parts,
        running,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn overlap_midnight_supersession_and_series() {
        let db = Store::new(tempfile::tempdir().unwrap().path().join("unused"));
        assert!(db.history_report(&[1, 2], true, 5).is_err());
        let mut rows = Map::new();
        for (i, (start, end, name)) in [
            (1, Some(12), "A"),
            (7, Some(16), "B"),
            (16, None, "A"),
            (18, None, "A"),
        ]
        .into_iter()
        .enumerate()
        {
            rows.insert(i.to_string(),json!({"id":i.to_string(),"startedAt":start,"endedAt":end,"name":name,"seriesId":"0"}));
        }
        let facts = summarize(&rows, 20).unwrap().report(&[2, 10, 24], 20);
        assert_eq!(facts["days"], json!([{"A":8,"B":0},{"A":6,"B":4}]));
        assert_eq!(facts["current"], "3");
        assert_eq!(facts["previous"], 22);
    }
}

// The shell resolves assignment keys and supplies local civil boundaries.
pub(super) fn default_category(name: &str) -> &'static str {
    match name.to_lowercase().replace('ё', "е").as_str() {
        "учусь" | "учеба" | "учебный блок" | "учебные блоки" | "занимаюсь учебой" => {
            "blocks"
        }
        _ => "unassigned",
    }
}

// Send aggregated categories instead of a potentially large list of names.
fn group_days(facts: &mut Value, assignments: &BTreeMap<String, String>, allowed: &[String]) {
    let Some(days) = facts["days"].as_array() else {
        return;
    };
    let allowed: std::collections::BTreeSet<_> = allowed.iter().map(String::as_str).collect();
    let category = |raw: &str| {
        let name = super::dashboard::label(raw);
        if let Some(id) = assignments.get(&name) {
            if allowed.contains(id.as_str()) {
                return id.clone();
            }
            return "unassigned".into();
        }
        default_category(&name).into()
    };
    let mut grouped = Vec::new();
    let mut totals = Vec::new();
    for day in days {
        let mut values = BTreeMap::<String, u64>::new();
        for (name, ms) in day.as_object().into_iter().flatten() {
            *values.entry(category(name)).or_default() += ms.as_u64().unwrap_or_default();
        }
        totals.push(values.values().sum::<u64>());
        grouped.push(values);
    }
    let mut oldest = BTreeMap::<String, u64>::new();
    for (name, at) in facts["oldest"].as_object().into_iter().flatten() {
        if let Some(at) = at.as_u64() {
            let first = oldest.entry(category(name)).or_insert(at);
            *first = (*first).min(at);
        }
    }
    facts["days"] = json!(grouped);
    facts["oldest"] = json!(oldest);
    facts["totals"] = json!(totals);
    facts["grouped"] = json!(true);
}

#[derive(serde::Deserialize)]
pub(crate) struct Chart {
    assignments: BTreeMap<String, String>,
    allowed: Vec<String>,
    previous: Option<[u64; 2]>,
    #[serde(default)]
    legacy: Value,
    #[serde(default)]
    diary: Value,
    #[serde(default)]
    details: bool,
}

impl Store {
    pub(crate) fn chart_report(
        &self,
        bounds: &[u64],
        now: u64,
        chart: Chart,
    ) -> Result<Value, String> {
        let session = self.session();
        let generation = self.history.snapshot().0;
        let mut result = self.history_report(bounds, false, now)?;
        let facts = &mut result["facts"];
        if facts.is_object() {
            let mut assignments = self.legacy_categories(
                session,
                &chart.legacy,
                &chart.allowed.iter().cloned().collect(),
            )?;
            assignments.extend(chart.assignments);
            if chart.details {
                let Some(cache) = self
                    .history
                    .snapshot()
                    .1
                    .filter(|s| s.at <= now && now < s.expires)
                else {
                    return Ok(json!({"facts":null}));
                };
                let mut records = Vec::new();

                // Include UTC cards at the edges of the local reporting interval.
                let begin = bounds[0].saturating_sub(86400000);
                let finish = bounds[bounds.len() - 1] + 86400000;
                let stop = cache.details.partition_point(|r| r.start < finish);
                for r in &cache.details[..stop] {
                    if r.end.unwrap_or(now) <= begin {
                        continue;
                    }
                    let name = super::dashboard::label(&r.name);
                    let category = assignments.get(&name).map_or_else(
                        || default_category(&name),
                        |id| {
                            if chart.allowed.contains(id) {
                                id.as_str()
                            } else {
                                "unassigned"
                            }
                        },
                    );
                    records.push(
                        json!({"id":r.id,"name":r.name,"startedAt":r.start,"endedAt":r.end,
                      "from":r.from,"category":category,"bookId":r.book}),
                    );
                }
                facts["records"] = Value::Array(records);
                facts["trackedBooks"] = json!(cache.tracked_books);
            }
            group_days(facts, &assignments, &chart.allowed);
            if chart.diary.is_object() {
                facts["diary"] = diary_rows(&chart.diary, &facts["days"], bounds, now);
            }
            if let Some(previous) = chart.previous {
                if previous[0] < previous[1] && previous[1] <= bounds[0] {
                    let prior = self.history_report(&previous, false, now)?;
                    if let Some(past) = prior["facts"]["days"][0].as_object() {
                        let baseline = past.values().filter_map(Value::as_u64).sum::<u64>();
                        let total = facts["totals"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(Value::as_u64)
                            .sum::<u64>();
                        facts["comparison"] = json!({"baseline":baseline,"until":previous[1],
                            "deltaMinutes":(total/60000) as i64-(baseline/60000) as i64});
                    }
                }
            }
        }
        if self.session() != session || !self.is_open() {
            return Err(LOCKED.into());
        }
        if self.history.snapshot().0 != generation {
            return Ok(json!({"facts":null}));
        }
        Ok(result)
    }
}

#[test]
fn categories_match_diary_and_chart_totals() {
    let mut facts =
        json!({"days":[{"Учёба":10,"А":7,"Б":3,"В":20},{"Чтение":4}],"oldest":{"А":20,"Б":11}});
    group_days(
        &mut facts,
        &BTreeMap::from([("А".into(), "work".into()), ("Б".into(), "work".into())]),
        &["work".into()],
    );
    assert_eq!(
        facts["days"][0],
        json!({"blocks":10,"work":10,"unassigned":20})
    );
    assert_eq!(facts["oldest"]["work"], 11);
    assert_eq!(facts["totals"], json!([40, 4]));
}

// Keep missing entries distinct from an explicit zero and an unchecked box.
fn diary_rows(input: &Value, days: &Value, bounds: &[u64], now: u64) -> Value {
    let entries: BTreeMap<_, _> = input["diary"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|e| ((e["date"].as_str(), e["id"].as_str()), e))
        .collect();
    let mut rows = Vec::new();
    for (i, date) in input["dates"]
        .as_array()
        .into_iter()
        .flatten()
        .take(bounds.len() - 1)
        .enumerate()
    {
        if bounds[i] > now {
            break;
        }
        let mut study = 0.;
        let mut cells = Vec::new();
        for col in input["diaryColumns"].as_array().into_iter().flatten() {
            let id = col["id"].as_str().unwrap_or_default();
            let entry = entries.get(&(date.as_str(), Some(id)));
            let tracked = days[i][id].as_u64().unwrap_or(0);
            let block = col["type"] == "blocks";
            let cell = if block && tracked > 0 {
                study += tracked as f64;
                json!({"ms":tracked,"source":"Хронос"})
            } else if let Some(e) = entry {
                if block || col["type"] == "minutes" {
                    let ms = e["minutes"].as_f64().unwrap_or_default() * 60000.;
                    if block {
                        study += ms;
                    }
                    json!({"ms":ms,"source":if block {"Дневник"} else {""}})
                } else if col["type"] == "check" {
                    json!({"text":if e["value"]==true {"Да"}else{"Нет"},"active":e["value"]})
                } else {
                    let active = e["value"] != col["rest"];
                    json!({"text":if active {e["value"].as_str().unwrap_or_default()}else{"Отдых"},"active":active})
                }
            } else {
                json!({"text":"—","ms":0})
            };
            cells.push(cell);
        }
        rows.push(json!({"date":date,"start":bounds[i],"study":study,"cells":cells}));
    }
    json!(rows)
}

#[test]
fn report_diary_export_parity() {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::new(dir.path().into());
    db.set_key(Some(crate::crypto::DataKey::random()));
    for (id, name, start, end) in [
        ("a", "  Е\u{308}лка  ", 1, Some(12)),
        ("b", "Дело", 7, Some(16)),
        ("c", "Ёлка", 16, None),
    ] {
        db.set_json_quiet(
            "chronos",
            &format!("records/r-{id}"),
            &json!({"id":id,"startedAt":start,"endedAt":end,"name":name,"taskId":"private"}),
        )
        .unwrap();
    }
    let chart=serde_json::from_value(json!({"assignments":{},"allowed":["blocks"],"legacy":{"assignments/a":"blocks"},"details":true,
        "diary":{"dates":["a","b"],"diaryColumns":[{"id":"blocks","type":"blocks"},{"id":"manual","type":"minutes"}],
        "diary":[{"date":"a","id":"manual","minutes":0}]}})).unwrap();
    let result = db.chart_report(&[2, 10, 24], 20, chart).unwrap();
    let f = &result["facts"];
    assert_eq!(f["totals"], json!([8, 10]));
    assert_eq!(f["days"][1]["blocks"], 6);
    assert_eq!(f["diary"][1]["study"], 6.);
    assert_eq!(f["diary"][0]["cells"][1]["ms"], 0.);
    assert!(f["diary"][0]["cells"][1]["text"].is_null());
    assert_eq!(f["diary"][1]["cells"][1]["text"], "—");
    let ms: u64 = f["records"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["endedAt"].as_u64().unwrap_or(20) - r["from"].as_u64().unwrap().max(2))
        .sum();
    assert_eq!(ms, 18);
    assert!(!result.to_string().contains("private"));
}
