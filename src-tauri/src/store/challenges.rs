use super::{
    dashboard::{available_row, day_number},
    Dump, Value,
};
use serde_json::{json, Map};
use std::collections::{BTreeMap, BTreeSet};

fn progress(a: &Value, events: &[&Value], now: i64) -> Option<Value> {
    let template = &a["snapshot"];
    let kind = template["trackingType"].as_str()?;
    let start = a["startedAt"].as_i64()?;
    let end = a["endsAt"].as_i64().filter(|x| *x > start)?;
    let zone = jiff::tz::TimeZone::get(a["timeZone"].as_str()?).ok()?;
    let day = |t| {
        Some(
            jiff::Timestamp::from_millisecond(t)
                .ok()?
                .to_zoned(zone.clone())
                .date()
                .to_string(),
        )
    };
    let first = day(start)?;
    let last = day(now.min(end - 1))?;
    let target = template["target"].as_f64().unwrap_or_default();
    let mut total = (day_number(&day(end - 1)?)? - day_number(&first)? + 1) as f64;
    let mut value = 0.;
    let mut bad = false;
    let mut today = None;
    for &e in events {
        let Some(date) = e["date"]
            .as_str()
            .filter(|d| *d >= first.as_str() && *d <= last.as_str())
        else {
            continue;
        };
        if kind == "sum" {
            value += (e["value"].as_f64()? * 1e6).round();
            continue;
        }
        if date == last && today.is_none() {
            today = Some(e);
        }
        let ok = e["status"] != "miss"
            && (target == 0.
                || e["value"].as_f64().is_some_and(|x| {
                    if kind == "limit" {
                        x <= target
                    } else {
                        x >= target
                    }
                }));
        if ok {
            value += 1.;
        } else {
            bad = true;
        }
    }
    let continuous = kind == "continuous";
    if continuous {
        total = (end - start) as f64;
        value = (end.min(now) - start).max(0) as f64;
    }
    if kind == "sum" {
        value /= 1e6;
        total = target;
    }
    if total <= 0. {
        return None;
    }
    let pass = !bad
        && if continuous {
            now >= end
        } else {
            value >= total
        };
    let daily = matches!(kind, "daily" | "limit");
    let group = if now >= end || pass {
        "finish"
    } else if daily && today.is_none() {
        "today"
    } else {
        "running"
    };
    Some(
        json!({"value":value,"total":total,"percent":(value*100./total).floor().clamp(0.,100.),"bad":bad,
      "canPass":pass,"today":today,"group":group,"status":if now>=end{"pending"}else{"active"}}),
    )
}

pub(super) fn cards(data: &Dump, now: i64) -> Option<Value> {
    let mut events: BTreeMap<&str, Vec<&Value>> = BTreeMap::new();
    let mut attempts = Vec::new();
    let mut active = BTreeSet::new();
    for (key, row) in &data.json {
        if !available_row(row) {
            continue;
        }
        if key.starts_with("attempts/") && row["finishedAt"].is_null() {
            attempts.push(row);
            active.insert(row["challengeId"].as_str()?);
        } else if key.starts_with("entries/") || key.starts_with("checkins/") {
            events
                .entry(row["attemptId"].as_str()?)
                .or_default()
                .push(row);
        }
    }
    let plans = data
        .json
        .iter()
        .filter(|(k, r)| {
            k.starts_with("challenges/")
                && available_row(r)
                && r["id"].as_str().is_some_and(|id| !active.contains(id))
                && (r["launched"] != true || !r["scheduledStart"].is_null())
        })
        .count();
    attempts.sort_by_key(|a| (a["endsAt"].as_i64(), a["startedAt"].as_i64()));
    let mut json = Map::new();
    let mut counts = json!({"finish":0,"today":0,"running":0});
    let mut summaries = Vec::new();
    for a in attempts {
        let id = a["id"].as_str()?;
        let stats = progress(a, &events.remove(id).unwrap_or_default(), now)?;
        let group = stats["group"].as_str()?;
        let count = counts[group].as_u64()? + 1;
        counts[group] = json!(count);
        if count > 4 {
            continue;
        }
        json.insert(format!("attempts/{id}"), a.clone());
        if let Some(date) = stats["today"]["date"].as_str() {
            let key = format!("checkins/{id}/{date}");
            if let Some(row) = data.json.get(&key) {
                json.insert(key, row.clone());
            }
        }
        summaries.push(json!([id, stats]));
    }
    let basis: BTreeMap<_, _> = data
        .basis
        .iter()
        .filter(|(k, _)| json.contains_key(*k))
        .collect();
    Some(json!({"json":json,"basis":basis,"progress":summaries,"counts":counts,"plans":plans}))
}

#[test]
fn midnight_and_limit() {
    let mut a = json!({"startedAt":1767225600000_i64,"endsAt":1767398400000_i64,"timeZone":"UTC","snapshot":{"trackingType":"limit","target":3}});
    let mark = json!({"date":"2026-01-01","value":4,"status":"done"});
    let now = 1767312000000;
    let daily = progress(&a, &[&mark], now).unwrap();
    assert_eq!(daily["group"], "today");
    assert_eq!(daily["bad"], true);
    a["snapshot"]["trackingType"] = json!("sum");
    assert_eq!(progress(&a, &[&mark], now).unwrap()["group"], "finish");
    a["snapshot"]["trackingType"] = json!("continuous");
    assert_eq!(progress(&a, &[], now).unwrap()["percent"], 50.);
}
