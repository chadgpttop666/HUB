// Session-only prefilter for Ctrl+K. The shell still owns visibility (including
// parent folders and conflicts), local calendar dates, links and final ranking.
use super::{search_fields, Map, Store, Value, LOCKED};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Mutex;

type Rows = BTreeMap<String, Row>;

struct Row {
    text: String,
    value: Value,
}

impl Row {
    fn new(value: Value) -> Self {
        // A superset of searchable fields. Include the shell's untitled note
        // fallback. Final matching removes false positives from unused fields.
        let mut text = String::new();
        if value["title"].as_str().unwrap_or_default().is_empty() {
            text.push_str("Без названия ");
        }
        for field in [
            "title",
            "name",
            "text",
            "body",
            "note",
            "description",
            "review",
            "author",
            "tags",
            "topics",
        ] {
            let item = &value[field];
            for s in item.as_str().into_iter().chain(
                item.as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str),
            ) {
                text.push_str(s);
                text.push(' ');
            }
        }
        let mut text = text.to_lowercase();
        if text.contains('ё') {
            text = text.replace('ё', "е");
        }
        Self { text, value }
    }
}

const LEGACY: &str = "localstorage/tb-records";
const CARD: &str = "localstorage/tb-record%2Fr-";

// The repetition app stores JSON either directly or in a localStorage string.
fn unpack(value: Value) -> Value {
    match value {
        Value::String(raw) => serde_json::from_str(&raw).unwrap_or(Value::Null),
        other => other,
    }
}

// Matches encodeURIComponent(encodeURIComponent(id)) in discovery.js.
pub(super) fn card_key(id: &str) -> String {
    use std::fmt::Write;
    let mut path = String::from(CARD);
    for b in id.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            path.push(char::from(b));
        } else {
            write!(path, "%25{b:02X}").unwrap();
        }
    }
    path
}

fn card_row(value: Value, legacy: bool) -> Row {
    let record = if legacy { &value } else { &value["record"] };
    // Include nested questions, answers and topics. The shell still checks
    // individual fields and visibility, so extra candidates are harmless.
    let text = record.to_string().to_lowercase().replace('ё', "е");
    Row { text, value }
}

fn index_rows(ns: &str, data: Map<String, Value>) -> Rows {
    if ns != "repetition" {
        return data
            .into_iter()
            .map(|(key, value)| (key, Row::new(value)))
            .collect();
    }
    let mut rows = Rows::new();
    for (key, value) in data {
        if key != LEGACY {
            rows.insert(key, card_row(unpack(value), false));
            continue;
        }
        let Value::Array(cards) = unpack(value) else {
            continue;
        };
        // Array positions are part of the fallback ID. For duplicate IDs the
        // latest value wins at the first position, like a JavaScript Map.
        let mut positions = BTreeMap::new();
        for (i, mut card) in cards.into_iter().enumerate() {
            if !card.is_object() {
                continue;
            }
            let id = match &card["id"] {
                Value::String(id) if !id.is_empty() => id.clone(),
                Value::Number(n) if n.as_f64() != Some(0.0) => n.to_string(),
                Value::Bool(true) => "true".to_owned(),
                _ => format!("legacy-{i}"),
            };
            card["id"] = Value::String(id.clone());
            let first = positions.entry(id).or_insert(i);
            rows.insert(format!("legacy/{first:020}"), card_row(card, true));
        }
    }
    rows
}

fn prefix(ns: &str) -> Option<&'static str> {
    match ns {
        "chronos" | "nine-lists" => Some("records"),
        "calendar" => Some("events"),
        "knowledge" => Some("notes"),
        "repetition" => Some("localstorage"),
        _ => None,
    }
}

#[derive(Default)]
pub(super) struct Search(Mutex<BTreeMap<String, Shard>>);

#[derive(Default)]
struct Shard {
    version: u64,
    rows: Option<Rows>,
    dirty: BTreeSet<String>,
}

impl Search {
    pub(super) fn clear(&self) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }

    pub(super) fn mark(&self, ns: &str, key: &str) {
        if ns == "repetition" && !super::search_key(ns, key) {
            return;
        }
        if key.split_once('/').map(|(p, _)| p) != prefix(ns) {
            return;
        }
        let mut shards = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(shard) = shards.get_mut(ns) {
            shard.version = shard.version.wrapping_add(1);
            if ns == "repetition" && key == LEGACY {
                shard.rows = None;
                shard.dirty.clear();
            }
            if shard.rows.is_some() {
                shard.dirty.insert(key.into());
                if shard.dirty.len() > 256 {
                    shard.rows = None;
                    shard.dirty.clear();
                }
            }
        }
    }
}

impl Store {
    pub fn search_candidates(
        &self,
        session: u64,
        ns: &str,
        queries: Vec<Vec<String>>,
        linked: Vec<String>,
    ) -> Result<Map<String, Value>, String> {
        let prefix = prefix(ns).ok_or("Недоступный источник поиска")?;
        if queries.is_empty()
            || queries.len() > 2
            || queries.iter().any(|q| {
                q.is_empty() || q.len() > 8 || q.iter().any(|s| s.is_empty() || s.len() > 256)
            })
        {
            return Err("Недопустимый запрос".into());
        }
        let linked: BTreeSet<_> = linked.into_iter().collect();
        // Take ownership under the publication lock, scan outside it. A write
        // during the scan invalidates this generation even for a brand new key.
        let (version, known, dirty) = {
            let _guard = self.readable_files()?;
            if self.session() != session || !self.is_open() {
                return Err(LOCKED.into());
            }
            let mut shards = self.search.0.lock().unwrap_or_else(|e| e.into_inner());
            let shard = shards.entry(ns.into()).or_default();
            (
                shard.version,
                shard.rows.take(),
                std::mem::take(&mut shard.dirty),
            )
        };
        let rows: Rows = if let Some(mut rows) = known {
            for key in dirty {
                if let Some(mut value) = self.get_json(ns, &key)? {
                    search_fields(ns, &key, &mut value);
                    let row = if ns == "repetition" {
                        card_row(unpack(value), false)
                    } else {
                        Row::new(value)
                    };
                    rows.insert(key, row);
                } else {
                    rows.remove(&key);
                }
            }
            rows
        } else {
            index_rows(ns, self.search_dump(ns, prefix)?.json)
        };
        let mut result = Map::new();
        let mut legacy = Vec::new();
        let mut bytes = 0usize;
        for (key, row) in &rows {
            bytes = bytes.saturating_add(row.text.len() + key.len());
            // Shared tags are stored in hub/connections. Never exclude these
            // rows until the shell has merged the tags and checked conflicts.
            let old = ns == "repetition" && key.starts_with("legacy/");
            let tagged = if ns == "repetition" {
                let id = if old {
                    &row.value["id"]
                } else {
                    &row.value["record"]["id"]
                };
                !linked.is_empty()
                    && match id {
                        Value::String(s) => linked.contains(s),
                        other => linked.contains(&other.to_string()),
                    }
            } else {
                linked.contains(key)
            };
            if tagged
                || queries
                    .iter()
                    .any(|words| words.iter().all(|word| row.text.contains(word)))
            {
                if old {
                    // A newer per-card file overrides the legacy entry even
                    // when it is a tombstone or no longer matches the query.
                    if !rows.contains_key(&card_key(row.value["id"].as_str().unwrap())) {
                        legacy.push(row.value.clone());
                    }
                } else {
                    result.insert(key.clone(), row.value.clone());
                }
            }
        }
        if !legacy.is_empty() {
            result.insert(LEGACY.to_owned(), Value::Array(legacy));
        }
        let _guard = self.readable_files()?;
        if self.session() != session || !self.is_open() {
            return Err(LOCKED.into());
        }
        let mut shards = self.search.0.lock().unwrap_or_else(|e| e.into_inner());
        let shard = shards.get_mut(ns).ok_or(LOCKED)?;
        if shard.version != version {
            return Err("Данные поиска изменились".into());
        }
        // Do not retain oversized collections after the query.
        if bytes <= 16 * 1024 * 1024 && rows.len() <= 100_000 {
            shard.rows = Some(rows);
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::DataKey;
    use serde_json::json;

    #[test]
    fn search_sessions_and_edits() {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::new(dir.path().into());
        db.set_key(Some(DataKey::random()));
        let session = db.session();
        let query = || {
            db.search_candidates(
                session,
                "knowledge",
                vec![vec!["елка".into(), "дом".into()], vec!["winter".into()]],
                vec!["notes/linked".into()],
            )
        };
        let write = |id: &str, v: Value| {
            db.set_json_quiet("knowledge", &format!("notes/{id}"), &v)
                .unwrap()
        };
        write(
            "a",
            json!({"body":"Ёлка","tags":["Дома"],"history":"private"}),
        );
        write("b", json!({"title":"Winter"}));
        write("linked", json!({"title":"Другое"}));
        write("c", json!({"body":"Только ёлка"}));
        let result = query().unwrap();
        assert_eq!(result.len(), 3);
        assert!(result["notes/a"].get("history").is_none());
        assert!(result.contains_key("notes/b") && result.contains_key("notes/linked"));
        db.remove_quiet("knowledge", "notes/b").unwrap();
        write("a", json!({"body":"лето"}));
        write("d", json!({"body":"Дома ёлка"}));
        assert_eq!(
            query().unwrap().keys().cloned().collect::<Vec<_>>(),
            ["notes/d", "notes/linked"]
        );
        db.set_key(None);
        assert!(query().is_err());
        assert!(db.search.0.lock().unwrap().is_empty());
        db.set_key(Some(DataKey::random()));
        assert!(query().is_err());
        assert!(db
            .search_candidates(db.session(), "hub", vec![vec!["a".into()]], vec![])
            .is_err());
    }
    #[test]
    fn repetition_search_respects_legacy_positions_and_individual_edits() {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::new(dir.path().into());
        db.set_key(Some(DataKey::random()));
        let write =
            |path: &str, value: Value| db.set_json_quiet("repetition", path, &value).unwrap();
        let search = || {
            db.search_candidates(
                db.session(),
                "repetition",
                vec![vec!["елка".into()]],
                vec!["tagged".into()],
            )
            .unwrap()
        };
        write(
            LEGACY,
            json!(json!([
                {"id":"a","title":"Ёлка"},
                {"title":"Зима","questions":[{"q":"Где ёлка?"}]},
                {"id":"ё/b","title":"Ёлка"},
                {"id":"tagged","title":"Другое"},
                {"id":"a","title":"Новая тема"}
            ])
            .to_string()),
        );
        let key = "localstorage/tb-record%2Fr-%25D1%2591%252Fb";
        assert_eq!(card_key("ё/b"), key);
        write(key, json!({"deleted":true}));
        write("localstorage/tb-log", json!("ёлка"));
        let hits = search();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[LEGACY].as_array().unwrap().len(), 2);
        assert_eq!(hits[LEGACY][0]["id"], "legacy-1");
        assert_eq!(hits[LEGACY][1]["id"], "tagged");
        write(
            key,
            json!(
                json!({"record":{"id":"ё/b","title":"Карточка","questions":[{"a":"Ёлка"}]}})
                    .to_string()
            ),
        );
        assert_eq!(search()[key]["record"]["title"], "Карточка");
        write(key, json!({"record":{"id":"ё/b","title":"Весна"}}));
        assert_eq!(search()[LEGACY].as_array().unwrap().len(), 2);
        db.remove_quiet("repetition", key).unwrap();
        assert_eq!(search()[LEGACY].as_array().unwrap().len(), 3);
        write(LEGACY, json!([]));
        assert!(search().is_empty());
    }

    #[test]
    #[ignore = "10 000 карточек Повторения"]
    fn repetition_profile() {
        use std::time::Instant;
        let dir = tempfile::tempdir().unwrap();
        let db = Store::new(dir.path().into());
        db.set_key(Some(DataKey::random()));
        let cards: Vec<_> = (0..10000)
            .map(|i| {
                json!({
                    "id":format!("i{i}"),"title":format!("Занятие {i:05}"),"topics":["История"],
                    "questions":[{"id":"q","q":format!("Вопрос {i}"),"a":format!("Ответ {i}")}]
                })
            })
            .collect();
        db.set_json_quiet(
            "repetition",
            LEGACY,
            &json!(serde_json::to_string(&cards).unwrap()),
        )
        .unwrap();
        let start = Instant::now();
        let full = db.search_dump("repetition", "localstorage").unwrap().json;
        let bytes = serde_json::to_vec(&full).unwrap().len();
        eprintln!(
            "Вся коллекция с сериализацией {:?}, {bytes} байт",
            start.elapsed()
        );
        let search = |i: usize| {
            let start = Instant::now();
            let hits = db
                .search_candidates(
                    db.session(),
                    "repetition",
                    vec![vec!["ответ".into(), i.to_string()]],
                    vec![],
                )
                .unwrap();
            let bytes = serde_json::to_vec(&hits).unwrap().len();
            let elapsed = start.elapsed();
            assert_eq!(hits[LEGACY], json!([cards[i]]));
            (elapsed, bytes)
        };
        eprintln!("Первая карточка с сериализацией {:?}", search(9999));
        let mut times: Vec<_> = (9100..9130).map(|i| search(i).0).collect();
        times.sort();
        eprintln!(
            "Повторный поиск, медиана {:?}, p95 {:?}",
            (times[14] + times[15]) / 2,
            times[28]
        );
    }

    #[test]
    #[ignore = "10 000 зашифрованных заметок"]
    fn search_profile() {
        use std::time::Instant;
        let dir = tempfile::tempdir().unwrap();
        let db = Store::new(dir.path().into());
        db.set_key(Some(DataKey::random()));
        for i in 0..10_000 {
            db.set_json_quiet("knowledge",&format!("notes/n{i}"),&json!({"title":format!("Запись {i}"),"body":format!("Материал {i}"),"vaultId":"default"})).unwrap();
        }
        let start = Instant::now();
        let full = db.search_dump("knowledge", "notes").unwrap().json;
        let bytes = serde_json::to_vec(&full).unwrap().len();
        eprintln!(
            "Все заметки с сериализацией {:?}, {bytes} байт",
            start.elapsed()
        );
        let search = |i| {
            let start = Instant::now();
            let hits = db
                .search_candidates(
                    db.session(),
                    "knowledge",
                    vec![vec!["материал".into(), format!("{i}")]],
                    vec![],
                )
                .unwrap();
            let bytes = serde_json::to_vec(&hits).unwrap().len();
            let elapsed = start.elapsed();
            assert_eq!(hits.len(), 1);
            let name = format!("notes/n{i}");
            assert_eq!(hits[&name], full[&name]);
            (elapsed, bytes)
        };
        eprintln!("Первая выборка с сериализацией {:?}", search(9999));
        let mut times: Vec<_> = (9100..9130).map(|i| search(i).0).collect();
        times.sort();
        eprintln!(
            "Повторный поиск, медиана {:?}, p95 {:?}",
            (times[14] + times[15]) / 2,
            times[28]
        );
        db.set_json_quiet(
            "knowledge",
            "notes/n9999",
            &json!({"title":"Правка","body":"Материал 10001"}),
        )
        .unwrap();
        let start = Instant::now();
        let updated = db
            .search_candidates(
                db.session(),
                "knowledge",
                vec![vec!["10001".into()]],
                vec![],
            )
            .unwrap();
        assert_eq!(updated["notes/n9999"]["title"], "Правка");
        eprintln!("Поиск после одной правки {:?}", start.elapsed());
    }
}
