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

fn prefix(ns: &str) -> Option<&'static str> {
    match ns {
        "chronos" | "nine-lists" => Some("records"),
        "calendar" => Some("events"),
        "knowledge" => Some("notes"),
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
        if key.split_once('/').map(|(p, _)| p) != prefix(ns) {
            return;
        }
        let mut shards = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(shard) = shards.get_mut(ns) {
            shard.version = shard.version.wrapping_add(1);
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
                    rows.insert(key, Row::new(value));
                } else {
                    rows.remove(&key);
                }
            }
            rows
        } else {
            self.search_dump(ns, prefix)?
                .json
                .into_iter()
                .map(|(k, v)| (k, Row::new(v)))
                .collect()
        };
        let mut result = Map::new();
        let mut bytes = 0usize;
        for (key, row) in &rows {
            bytes = bytes.saturating_add(row.text.len() + key.len());
            // Shared tags are stored in hub/connections. Never exclude these
            // rows until the shell has merged the tags and checked conflicts.
            if linked.contains(key)
                || queries
                    .iter()
                    .any(|words| words.iter().all(|word| row.text.contains(word)))
            {
                result.insert(key.clone(), row.value.clone());
            }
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
