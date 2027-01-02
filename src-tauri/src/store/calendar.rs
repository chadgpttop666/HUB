// Display intervals use wall-clock minutes. The caller supplies real local
// instants for each boundary so the length of a civil day is never assumed.
use super::{Store, Value, LOCKED};
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
pub(crate) struct CalendarRange {
    dates: Vec<String>,
    previous: Option<String>,
    bounds: Vec<u64>,
    hour: u8,
    now: u64,
    today: String,
    minute: f64,
    layer: String,
    facts: bool,
}

fn minute(value: &Value) -> Option<f64> {
    let (h, m) = value.as_str()?.split_once(':')?;
    let (h, m) = (h.parse::<u16>().ok()?, m.parse::<u16>().ok()?);
    (h < 24 && m < 60).then(|| f64::from(h * 60 + m))
}

impl CalendarRange {
    fn plan(&self, source: &Value, day: usize) -> Vec<Value> {
        let mut rows = Vec::new();
        for next in -1i32..=i32::from(self.hour != 0) {
            let idx = day as i32 + next;
            let actual = if idx < 0 {
                let Some(previous) = &self.previous else {
                    continue;
                };
                previous
            } else {
                &self.dates[idx as usize]
            };
            for (key, dates) in source["occurrences"].as_object().into_iter().flatten() {
                if !dates
                    .as_array()
                    .is_some_and(|ds| ds.iter().any(|d| d == actual))
                {
                    continue;
                }
                let mut event = source["json"][key].clone();
                if event["repeat"].is_object() {
                    event["date"] = json!(actual);
                    event["occurrence"] = json!(actual);
                }
                if let Some(mut start) = minute(&event["time"]) {
                    let mut end = minute(&event["endTime"]).unwrap_or((start + 30.).min(1440.));
                    if end < start {
                        end += 1440.;
                    }
                    if self.layer == "both" {
                        if actual == &self.today {
                            start = start.max(self.minute);
                        } else if actual < &self.today {
                            if self.dates.get((idx + 1) as usize) != Some(&self.today) {
                                continue;
                            }
                            start = start.max(1440. + self.minute);
                        }
                    }
                    let shift = next as f64 * 1440. - f64::from(self.hour) * 60.;
                    let (lo, hi) = ((start + shift).max(0.), (end + shift).min(1440.));
                    if hi <= lo {
                        continue;
                    }
                    event["displayInterval"] = json!([lo, hi]);
                } else if next != 0 || self.layer == "both" && actual < &self.today {
                    continue;
                }
                rows.push(event);
            }
        }
        rows.sort_by(|a, b| {
            a["displayInterval"][0]
                .as_f64()
                .unwrap_or(1440.)
                .total_cmp(&b["displayInterval"][0].as_f64().unwrap_or(1440.))
        });
        rows
    }
}

impl Store {
    pub(crate) fn calendar_range(&self, session: u64, q: CalendarRange) -> Result<Value, String> {
        let n = q.bounds.len().saturating_sub(1);
        if !matches!(n, 1 | 7)
            || q.dates.len() != n + 1
            || q.hour >= 24
            || !matches!(q.layer.as_str(), "both" | "plan" | "fact")
            || !(0.0..1440.0).contains(&q.minute)
            || q.dates.windows(2).any(|p| p[0] >= p[1])
        {
            return Err("Проверьте диапазон календаря".into());
        }
        let epoch = self.history.snapshot().0;
        let plans = if q.layer != "fact" {
            let mut dates = q.dates.clone();
            if let Some(previous) = &q.previous {
                dates.push(previous.clone());
            }
            self.dashboard(session, "calendar", &dates)?
        } else {
            Value::Null
        };
        let facts = if q.facts && q.layer != "plan" {
            self.journal(session, &q.bounds, q.now)?
        } else {
            Value::Null
        };
        let mut colors = std::collections::BTreeMap::new();
        for r in facts["days"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_array)
            .flatten()
        {
            let name = super::dashboard::label(r["name"].as_str().unwrap()).to_lowercase();
            colors.insert(
                super::dashboard::activity_key("activity-colors", &name),
                name,
            );
        }
        let mut palette = std::collections::BTreeMap::new();
        for batch in colors.keys().cloned().collect::<Vec<_>>().chunks(256) {
            for (key, value) in self.dump_keys("chronos", batch)?.json {
                let Some(name) = colors.get(&key) else {
                    continue;
                };
                if value["name"] == *name
                    && value["color"].as_str().is_some_and(|s| {
                        s.len() == 7
                            && s.starts_with('#')
                            && s[1..].bytes().all(|b| b.is_ascii_hexdigit())
                    })
                {
                    palette.insert(name.clone(), value["color"].clone());
                }
            }
        }
        let mut days = Vec::new();
        for i in 0..n {
            let mut entries = Vec::new();
            for r in facts["days"][i].as_array().into_iter().flatten() {
                let start = q.bounds[i].max(r["startedAt"].as_u64().unwrap());
                let end = q.bounds[i + 1].min(r["endedAt"].as_u64().unwrap_or(q.now));
                if start >= end {
                    continue;
                }
                let live = r["endedAt"].is_null() && end < q.bounds[i + 1];
                let name = super::dashboard::label(r["name"].as_str().unwrap()).to_lowercase();
                let color = palette.get(&name).unwrap_or(&r["color"]);
                entries.push(json!({"id":r["id"],"name":r["name"],"startedAt":start,
                    "endedAt":end,"live":live,"color":color}));
            }
            days.push(json!({"plan":q.plan(&plans,i),"entries":entries}));
        }
        if self.session() != session {
            return Err(LOCKED.into());
        }
        if q.facts && epoch != self.history.snapshot().0 {
            return Err("Данные календаря изменились".into());
        }
        Ok(Value::Array(days))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::DataKey;

    #[test]
    fn shifted_week_preserves_real_date_alarm_and_exceptions() {
        let root = tempfile::tempdir().unwrap();
        let db = Store::new(root.path().into());
        db.set_key(Some(DataKey::random()));
        let event = json!({"id":"e","title":"Чтение","date":"2026-12-29","time":"01:30","endTime":"02:00",
            "repeat":{"kind":"daily","skip":["2026-12-30"],"until":"2027-01-01"},
            "reminder":{"kind":"alarm","minutes":20,"at":1798506600000u64}});
        db.set_json("calendar", "events/e", &event).unwrap();
        let dates = [
            "2026-12-28",
            "2026-12-29",
            "2026-12-30",
            "2026-12-31",
            "2027-01-01",
            "2027-01-02",
            "2027-01-03",
            "2027-01-04",
        ];
        let q = json!({"bounds":(0..8).map(|i|1798448400000u64+i*86400000u64).collect::<Vec<_>>(),
            "dates":dates,"hour":9,"layer":"plan","facts":false,"now":1798448400000u64,"today":dates[0],"minute":540});
        let rows = db
            .calendar_range(db.session(), serde_json::from_value(q.clone()).unwrap())
            .unwrap();
        let first = &rows[0]["plan"][0];
        assert_eq!(first["date"], dates[1]);
        assert_eq!(first["occurrence"], dates[1]);
        assert_eq!(first["displayInterval"], json!([990.0, 1020.0]));
        assert_eq!(first["reminder"], event["reminder"]);
        assert_eq!(rows[1]["plan"], json!([]));
        assert_eq!(rows[3]["plan"][0]["date"], dates[4]);
        assert_eq!(rows[4]["plan"], json!([]));
        assert_eq!(db.get_json("calendar", "events/e").unwrap().unwrap(), event);
        let mut moved = event;
        moved["date"] = json!(dates[5]);
        moved["repeat"] = Value::Null;
        db.set_json("calendar", "events/e", &moved).unwrap();
        let rows = db
            .calendar_range(db.session(), serde_json::from_value(q).unwrap())
            .unwrap();
        assert_eq!(rows[0]["plan"], json!([]));
        assert_eq!(rows[4]["plan"][0]["date"], dates[5]);
    }

    #[test]
    fn overnight_occurrence_keeps_origin_and_clips_at_now() {
        let root = tempfile::tempdir().unwrap();
        let db = Store::new(root.path().into());
        db.set_key(Some(DataKey::random()));
        db.set_json("calendar","events/e",&json!({"id":"e","date":"2026-12-31","time":"23:30","endTime":"02:00","repeat":{"kind":"daily"}})).unwrap();
        let q = json!({"dates":["2027-01-01","2027-01-02"],"previous":"2026-12-31","bounds":[1,86400001],"hour":0,"minute":60,"today":"2027-01-01","layer":"both","facts":false,"now":3600001});
        let rows = db
            .calendar_range(db.session(), serde_json::from_value(q).unwrap())
            .unwrap();
        assert_eq!(rows[0]["plan"][0]["occurrence"], "2026-12-31");
        assert_eq!(rows[0]["plan"][0]["displayInterval"], json!([60.0, 120.0]));
        assert_eq!(
            rows[0]["plan"][1]["displayInterval"],
            json!([1410.0, 1440.0])
        );
    }

    #[test]
    fn actual_time_crossing_dst_boundaries_never_exposes_task_ids() {
        let root = tempfile::tempdir().unwrap();
        let db = Store::new(root.path().into());
        db.set_key(Some(DataKey::random()));
        for (start, hours, dates) in [
            (1774738800000u64, 23u64, ["2026-03-29", "2026-03-30"]),
            (1792879200000, 25, ["2026-10-25", "2026-10-26"]),
        ] {
            let end = start + hours * 3600000;
            db.set_json("chronos","records/r-a",&json!({"id":"a","name":"Работа","startedAt":start-1,"endedAt":end+1,"taskId":"private"})).unwrap();
            let q = json!({"dates":dates,"bounds":[start,end],"hour":0,"now":end+2,"today":dates[1],"minute":0,"layer":"both","facts":true});
            let rows = db
                .calendar_range(db.session(), serde_json::from_value(q).unwrap())
                .unwrap();
            let r = &rows[0]["entries"][0];
            assert_eq!(r["startedAt"], start);
            assert_eq!(r["endedAt"], end);
            assert!(r.get("taskId").is_none());
            assert_eq!(
                db.history_report(&[start, end], false, end + 2).unwrap()["facts"]["days"][0]
                    ["Работа"],
                hours * 3600000
            );
        }
    }
}
