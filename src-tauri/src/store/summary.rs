// The shell supplies actual local midnights. Never assume a fixed 24-hour day.
use super::{Store, Value, LOCKED};
use serde_json::{json, Map};
use std::{collections::BTreeMap, sync::Arc};

pub(super) struct Summary {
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
    let mut covered = 0;
    for r in &spans {
        let end = r.end.unwrap_or(now);
        let start = r.start.max(covered);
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
