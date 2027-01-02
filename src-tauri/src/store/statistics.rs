// Local dates and time-zone transitions are supplied by the device.
use super::{dashboard::day_number, Value};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};

fn rows(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn positive(v: &Value) -> f64 {
    v.as_f64().unwrap_or_default().max(0.)
}
fn increment(value: &mut Value) {
    *value = json!(value.as_u64().unwrap_or(0) + 1);
}
fn add(value: &mut Value, n: f64) {
    *value = json!(value.as_f64().unwrap_or_default() + n);
}

fn tasks(input: &Value, index: &BTreeMap<&str, usize>) -> (Value, Value) {
    let today = &input["today"];
    let mut open = json!({"date":today,"count":0,"age":[0,0,0,0,0],"lists":{"backlog":0,"projects":0,"waiting":0,"someday":0}});
    let mut days: Vec<_> = rows(&input["dates"])
        .iter()
        .map(|date| json!({"date":date,"created":0,"completed":0,"steps":0,"leadTimes":[]}))
        .collect();
    for row in rows(&input["tasks"]) {
        let Some(list) = row["list"].as_str() else {
            continue;
        };
        if let Some(i) = row["created"].as_str().and_then(|d| index.get(d)) {
            increment(&mut days[*i]["created"]);
        }
        if row["done"] == true {
            if let Some(i) = row["completed"].as_str().and_then(|d| index.get(d)) {
                increment(&mut days[*i]["completed"]);
                if let Some(ms) = row["elapsed"].as_f64().filter(|n| *n >= 0.) {
                    days[*i]["leadTimes"]
                        .as_array_mut()
                        .unwrap()
                        .push(json!(ms / 86400000.));
                }
            }
        } else if open["lists"].get(list).is_some() {
            increment(&mut open["count"]);
            increment(&mut open["lists"][list]);
            let age = today
                .as_str()
                .and_then(day_number)
                .zip(row["created"].as_str().and_then(day_number))
                .map(|(a, b)| a - b);
            let slot = match age {
                Some(0..=7) => 0,
                Some(8..=14) => 1,
                Some(15..=30) => 2,
                Some(31..) => 3,
                _ => 4,
            };
            increment(&mut open["age"][slot]);
        }
    }
    for day in rows(&input["steps"]) {
        if let Some(i) = day.as_str().and_then(|d| index.get(d)) {
            increment(&mut days[*i]["steps"]);
        }
    }
    (json!(days), open)
}

fn books(input: &Value, index: &BTreeMap<&str, usize>) -> Value {
    let mut days:Vec<_>=rows(&input["dates"]).iter().map(|date|json!({"date":date,"read":null,"minutes":null,"difficulty":null,"value":null,"pairedDifficulty":null,"pairedValue":null,"genres":{}})).collect();
    let mut ids = BTreeSet::new();
    for book in rows(&input["books"]) {
        let Some(id) = book["id"].as_str() else {
            continue;
        };
        ids.insert(id);
        if book["status"] != "read" {
            continue;
        }
        let Some(i) = book["finished"].as_str().and_then(|d| index.get(d)) else {
            continue;
        };
        let day = &mut days[*i];
        increment(&mut day["read"]);
        let mut genres: BTreeSet<_> = rows(&book["genres"])
            .iter()
            .filter_map(Value::as_str)
            .filter(|s| !s.trim().is_empty() && s.encode_utf16().count() <= 60)
            .collect();
        if genres.is_empty() {
            genres.insert("Без жанра");
        }
        for genre in genres {
            increment(&mut day["genres"][genre]);
        }
        let volume = match (positive(&book["pages"]), positive(&book["wordsPerPage"])) {
            (p, w) if p > 0. && w > 0. => p * w / 100.,
            _ => 1.,
        };
        let score = |keys: &[&str]| {
            keys.iter().try_fold(1., |n, key| {
                book["evaluation"][*key]
                    .as_u64()
                    .filter(|x| (1..=5).contains(x))
                    .map(|x| n * x as f64)
            })
        };
        let scaled = |n: f64| (n * volume * 10.).round() / 10.;
        let difficulty = score(&[
            "linguisticDifficulty",
            "conceptualDifficulty",
            "structuralComplexity",
            "contextualDistance",
        ])
        .zip(score(&["clarityOfExposition"]))
        .map(|(n, d)| scaled(n / d));
        let value = score(&[
            "ideaDensity",
            "ideaDepth",
            "originality",
            "explanatoryPower",
        ])
        .map(scaled);
        if let Some(n) = difficulty {
            add(&mut day["difficulty"], n);
        }
        if let Some(n) = value {
            add(&mut day["value"], n);
        }
        if let (Some(a), Some(b)) = (difficulty, value) {
            add(&mut day["pairedDifficulty"], a);
            add(&mut day["pairedValue"], b);
        }
    }
    let mut tracked: BTreeSet<_> = rows(&input["trackedBooks"])
        .iter()
        .filter_map(Value::as_str)
        .collect();
    let mut intervals = Vec::new();
    for r in rows(&input["intervals"]) {
        if let (Some(id), Some(start), Some(end)) = (r[0].as_str(), r[1].as_u64(), r[2].as_u64()) {
            if ids.contains(id) {
                tracked.insert(id);
                intervals.push((start, end));
            }
        }
    }
    for r in rows(&input["reading"]) {
        if let (Some(id), Some(i), Some(minutes)) = (
            r[0].as_str(),
            r[1].as_str().and_then(|d| index.get(d)),
            r[2].as_f64(),
        ) {
            if ids.contains(id) && !tracked.contains(id) {
                add(&mut days[*i]["minutes"], minutes);
            }
        }
    }
    let mut elapsed = vec![0u64; days.len()];
    intervals.sort_unstable();
    let mut tail = 0;
    let bounds = rows(&input["bounds"]);
    for (begin, end) in intervals {
        let mut start = begin.max(tail);
        tail = tail.max(end);
        let mut i = bounds
            .partition_point(|b| b.as_u64().unwrap_or_default() <= start)
            .saturating_sub(1);
        while start < end && i < days.len() {
            start = start.max(bounds[i].as_u64().unwrap_or_default());
            let cut = end.min(bounds[i + 1].as_u64().unwrap_or_default());
            if cut > start {
                elapsed[i] += cut - start;
            }
            start = cut;
            i += 1;
        }
    }
    for (day, ms) in days.iter_mut().zip(elapsed) {
        if ms > 0 {
            add(&mut day["minutes"], ms as f64 / 60000.);
        }
    }
    json!(days)
}

pub(crate) fn report_series(input: Value) -> Result<Value, String> {
    if input["kind"] == "inbox" {
        return Ok(inbox(&input));
    }
    if input["kind"] == "goals" {
        return Ok(goals(&input));
    }
    let dates = rows(&input["dates"]);
    if !(1..=366).contains(&dates.len()) || rows(&input["bounds"]).len() != dates.len() + 1 {
        return Err("Проверьте даты отчёта".into());
    }
    let mut index = BTreeMap::new();
    let mut reviews = Vec::new();
    for (i, d) in dates.iter().enumerate() {
        let date = d
            .as_str()
            .filter(|s| day_number(s).is_some())
            .ok_or("Проверьте дату")?;
        index.insert(date, i);
        reviews.push(json!({"date":date,"answers":positive(&input["legacy"][date]),"graded":0,"remembered":0,"sessions":positive(&input["sessions"][date]),"seconds":positive(&input["timed"][date])}));
    }
    let first = day_number(dates[0].as_str().unwrap()).unwrap();
    let mut questions = BTreeMap::new();
    for row in rows(&input["log"]) {
        let Some(day) = row[0]
            .as_i64()
            .and_then(|n| n.checked_sub(first))
            .and_then(|i| reviews.get_mut(i as usize))
        else {
            continue;
        };
        add(&mut day["answers"], 1.);
        if let Some(grade @ 0..=1) = row[2].as_u64() {
            increment(&mut day["graded"]);
            add(&mut day["remembered"], grade as f64);
            if input["topics"] == true {
                let q = questions
                    .entry(row[1].to_string())
                    .or_insert_with(|| json!([row[1],{"remembered":0,"graded":0}]));
                increment(&mut q[1]["graded"]);
                add(&mut q[1]["remembered"], grade as f64);
            }
        }
    }
    let (tasks, open) = tasks(&input, &index);
    Ok(
        json!({"reviews":reviews,"questions":questions.into_values().collect::<Vec<_>>(),"tasks":tasks,"openTasks":open,"books":books(&input,&index)}),
    )
}

#[test]
fn series_preserves_zero_and_counts_once() {
    let data = json!({"dates":["2026-03-01","2026-03-02"],"today":"2026-03-02","bounds":[1,101,201],
        "books":[{"id":"b","status":"read","finished":"2026-03-02","genres":["А","А"]},{"id":"a"}],
        "intervals":[["b",1,70],["b",50,101]],"reading":[["b","2026-03-02",555],["a","2026-03-02",0]],
        "tasks":[{"list":"backlog","created":"2026-03-01","done":false},{"list":"projects","completed":"2026-03-02","done":true,"elapsed":0}],
        "steps":["2026-03-02"],"log":[[day_number("2026-03-01"),"q",0]],"topics":true});
    let result = report_series(data).unwrap();
    assert!(result["books"][0]["read"].is_null());
    assert_eq!(result["books"][1]["genres"]["А"], 1);
    assert_eq!(result["books"][0]["minutes"], 100. / 60000.);
    assert_eq!(result["books"][1]["minutes"], 0.);
    assert_eq!(result["reviews"][0]["graded"], 1);
    assert_eq!(result["questions"][0][1]["remembered"], 0.);
    assert_eq!(result["openTasks"]["age"][0], 1);
    assert_eq!(result["tasks"][1]["leadTimes"][0], 0.);
    assert_eq!(result["tasks"][1]["steps"], 1);
}

// Goals measured in minutes use the union of intervals. A block goal
// measures its own category independently of concurrent activities.
fn goals(input: &Value) -> Value {
    let mut activity: Vec<_> = rows(&input["activity"])
        .iter()
        .filter_map(|r| Some((r[0].as_i64()?, r[1].as_i64()?, r[2].as_str()?)))
        .collect();
    activity.sort_unstable();
    let mut result = Vec::new();
    for day in rows(&input["days"]) {
        let start = day["start"].as_i64().unwrap_or_default();
        let end = day["end"].as_i64().unwrap_or_default();
        let mut totals = BTreeMap::new();
        let mut tails = BTreeMap::new();
        let mut count = 0;
        for &(from, to, category) in &activity {
            if from >= end {
                break;
            }
            if from >= start {
                count += 1;
            }
            if to <= start {
                continue;
            }
            for group in [None, Some(category)] {
                let tail = tails.entry(group).or_insert(start);
                let until = to.min(end);
                if until > from.max(*tail) {
                    *totals.entry(group).or_insert(0i64) += until - from.max(*tail);
                }
                *tail = (*tail).max(until);
            }
        }
        let mut summary = json!({"date":day["date"],"done":0,"missed":0,"skipped":0,"pending":0,"total":0,"closed":day["closed"]});
        let mut list = Vec::new();
        for row in rows(&day["goals"]) {
            let mut goal = row["goal"].clone();
            let raw = &row["raw"];
            let mut value = raw.as_f64();
            let mut source = if value.is_some() {
                "Дневник"
            } else {
                ""
            };
            let target = goal["target"].as_f64().filter(|n| *n != 0.);
            let timed = (positive(&day["timed"]) / 60.).round();
            if goal["type"] == "blocks" {
                let group = Some(goal["originalId"].as_str().unwrap_or("blocks"));
                if let Some(ms) = totals.get(&group) {
                    value = Some(*ms as f64 / 60000.);
                    source = "Хронос";
                }
            } else if goal["auto"] == "cards" {
                if timed > 0. {
                    value = Some(value.unwrap_or_default() + timed);
                    source = "Повторение";
                }
            } else if target.is_some() {
                let n = match goal["type"].as_str() {
                    Some("minutes") => *totals.get(&None).unwrap_or(&0) as f64 / 60000.,
                    Some("count") => count as f64,
                    _ => 0.,
                };
                if n > 0. {
                    value = Some(n);
                    source = "Хронос";
                }
            }
            if goal["type"] == "blocks" || target.is_some() || goal["originalId"].is_string() {
                goal["value"] = json!(value);
                goal["source"] = json!(source);
                if row["manual"] != true || goal["choice"].is_null() {
                    goal["choice"] = json!(raw.as_str().unwrap_or_default());
                }
            }
            if row["manual"] != true {
                if row["legacy"].is_string() {
                    goal["status"] = row["legacy"].clone();
                }
                if let (Some(t), Some(v)) = (target, value) {
                    goal["status"] = json!(if v >= t { "yes" } else { "unset" });
                } else if goal["type"] == "blocks" && value.is_some_and(|v| v > 0.) {
                    goal["status"] = json!("yes");
                }
            }
            let field = match goal["status"].as_str() {
                Some("yes") => "done",
                Some("no") => "missed",
                Some("skip") => "skipped",
                _ => "pending",
            };
            increment(&mut summary[field]);
            if field != "skipped" {
                increment(&mut summary["total"]);
            }
            if input["details"] == true {
                list.push(goal);
            }
        }
        result.push(json!({"summary":summary,"goals":list}));
    }
    json!(result)
}

fn inbox(input: &Value) -> Value {
    let now = input["now"].as_i64().unwrap_or_default();
    let mut days: BTreeMap<_, _> = rows(&input["dates"])
        .iter()
        .filter_map(Value::as_str)
        .map(|d| {
            (
                d,
                json!({"date":d,"added":0,"moved":0,"trashed":0,"eligible":0,"quick":0}),
            )
        })
        .collect();
    let mut destinations = BTreeMap::new();
    let mut daily = BTreeMap::new();
    for row in rows(&input["moved"]) {
        let (Some(date), Some(app), Some(kind)) =
            (row[0].as_str(), row[1].as_str(), row[2].as_str())
        else {
            continue;
        };
        let Some(day) = days.get_mut(date) else {
            continue;
        };
        increment(&mut day["moved"]);
        let title = row[3].as_str().filter(|s| !s.is_empty()).unwrap_or(app);
        let target = destinations
            .entry((app, kind))
            .or_insert_with(|| json!({"appId":app,"type":kind,"title":title,"count":0}));
        increment(&mut target["count"]);
        let target = daily
            .entry((date, app, kind))
            .or_insert_with(|| json!({"date":date,"title":title,"count":0}));
        increment(&mut target["count"]);
    }
    for row in rows(&input["captures"]) {
        let Some(day) = row[0].as_str().and_then(|date| days.get_mut(date)) else {
            continue;
        };
        let Some(created) = row[1].as_i64() else {
            continue;
        };
        increment(&mut day["added"]);
        let deadline = created.saturating_add(86400000);
        if deadline <= now {
            increment(&mut day["eligible"]);
            if row[2]
                .as_i64()
                .is_some_and(|t| (created..=deadline).contains(&t))
            {
                increment(&mut day["quick"]);
            }
        }
    }
    for d in rows(&input["trash"]) {
        if let Some(day) = d.as_str().and_then(|date| days.get_mut(date)) {
            increment(&mut day["trashed"]);
        }
    }
    let open = rows(&input["open"]);
    let oldest = open
        .iter()
        .filter_map(Value::as_i64)
        .min()
        .unwrap_or(now)
        .min(now);
    let hours = (!open.is_empty()).then_some(now.saturating_sub(oldest) / 3600000);
    json!({"days":days.into_values().collect::<Vec<_>>(),"destinations":destinations.into_values().collect::<Vec<_>>(),
        "destinationDays":daily.into_values().collect::<Vec<_>>(),"open":open.len(),"oldestHours":hours})
}

#[test]
fn goal_overlaps_and_inbox_deadline() {
    let result = goals(
        &json!({"activity":[[1,60001,"a"],[2,60002,"b"]],"days":[{"start":1,"end":60002,"goals":[
        {"goal":{"target":2,"type":"minutes","status":"unset"}},{"goal":{"type":"blocks","originalId":"b","status":"unset"}},
        {"goal":{"type":"blocks","originalId":"b","status":"no"},"manual":true}]}]}),
    );
    assert_eq!(result[0]["summary"]["done"], 1);
    assert_eq!(result[0]["summary"]["missed"], 1);
    let report = inbox(
        &json!({"now":86400001,"dates":["d"],"captures":[["d",1,86400001],["d",2,3]],"open":[]}),
    );
    assert_eq!(report["days"][0]["quick"], 1);
    assert_eq!(report["days"][0]["eligible"], 1);
    assert!(report["oldestHours"].is_null());
}
