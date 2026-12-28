// Rebuildable session index. Writers only mark keys, never wait for a disk scan.
use super::{Dump, Store, Value, LOCKED};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Mutex;

const NS: &str = "chronos";
type Order = BTreeSet<(u64, String)>;

#[derive(Default)]
pub(super) struct History {
    reader: Mutex<()>,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    index: Option<Index>,
    dirty: BTreeSet<String>,
    generation: u64,
}

#[derive(Default)]
struct Index {
    rows: BTreeMap<String, Value>,
    ends: Order,
    starts: Order,
    timers: Order,
    open: BTreeSet<String>,
    series: BTreeMap<String, BTreeSet<String>>,
}

impl History {
    pub(super) fn clear(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        *state = State { generation: state.generation.wrapping_add(1), ..Default::default() };
    }

    pub(super) fn mark(&self, ns: &str, key: &str) {
        if ns != NS || !key.starts_with("records/r-") { return; }
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.generation = state.generation.wrapping_add(1);
        if state.index.is_some() { state.dirty.insert(key.to_owned()); }
    }
}

fn opened(row: &Value) -> u64 {
    row["openedAt"].as_u64().filter(|v| *v > 0 && *v <= 9007199254740991)
        .unwrap_or_else(|| row["startedAt"].as_u64().unwrap_or_default())
}

impl Index {
    fn remove(&mut self, key: &str) {
        let Some(row) = self.rows.remove(key) else { return };
        let start = row["startedAt"].as_u64().unwrap_or_default();
        self.starts.remove(&(start, key.to_owned()));
        self.timers.remove(&(opened(&row), key.to_owned()));
        self.open.remove(key);
        if let Some(end) = row["endedAt"].as_u64() {
            self.ends.remove(&(end, key.to_owned()));
        }
        if let Some(id) = row["seriesId"].as_str() {
            if let Some(group) = self.series.get_mut(id) {
                group.remove(key);
                if group.is_empty() { self.series.remove(id); }
            }
        }
    }

    fn insert(&mut self, key: String, mut row: Value) {
        let Some(id) = key.strip_prefix("records/r-") else { return };
        let Some(start) = row["startedAt"].as_u64() else { return };
        let Some(name) = row["name"].as_str() else { return };
        if row["id"] != id || id.is_empty() || id.len() > 90 || name.trim().is_empty()
            || !id.bytes().all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
            || name.encode_utf16().count() > 180 || start == 0 || start > 9007199254740991 { return; }
        match row.get("endedAt") {
            Some(Value::Null) => { self.open.insert(key.clone()); }
            Some(end) if end.as_u64().is_some_and(|t| t > start && t <= 9007199254740991) => {
                self.ends.insert((end.as_u64().unwrap(), key.clone()));
                self.starts.insert((start, key.clone()));
                if row["timer"] == true { self.timers.insert((opened(&row), key.clone())); }
            }
            _ => return,
        }
        if let Some(group) = row["seriesId"].as_str() {
            self.series.entry(group.to_owned()).or_default().insert(key.clone());
        }
        if let Some(fields) = row.as_object_mut() {
            fields.retain(|field, _| matches!(field.as_str(), "id" | "name" | "startedAt" | "endedAt"
                | "taskId" | "seriesId" | "timer" | "openedAt" | "bookId" | "color"));
        }
        self.rows.insert(key, row);
    }

    fn window(&self, since: u64, now: u64) -> Dump {
        let mut keys = self.open.clone();
        keys.extend(self.ends.range((since, String::new())..).map(|(_, k)| k.clone()));
        keys.extend(self.starts.iter().rev().filter(|(_, k)| self.rows[k]["endedAt"].as_u64() <= Some(now))
            .take(5).map(|(_, k)| k.clone()));
        // Preserve the JS timeline's supersession rule, including old timers
        // stopped by another device. All parts of a running series count.
        for key in &self.open {
            let row = &self.rows[key];
            if let Some(id) = row["seriesId"].as_str() {
                keys.insert(format!("records/r-{id}"));
                if let Some(group) = self.series.get(id) { keys.extend(group.iter().cloned()); }
            }
            let at = opened(row);
            if let Some((_, next)) = self.timers.range((at, String::new())..)
                .find(|(t,k)| (*t > at || k < key) && self.rows[k]["endedAt"].as_u64() <= Some(now)) {
                keys.insert(next.clone());
            }
        }
        let mut out = Dump::default();
        for key in keys {
            if let Some(row) = self.rows.get(&key) { out.json.insert(key, row.clone()); }
        }
        out
    }
}

impl Store {
    pub fn history_since(&self, since: u64) -> Result<Dump, String> {
        let session = self.session();
        let _reader = self.history.reader.lock().unwrap_or_else(|e| e.into_inner());
        self.data_key()?;
        for _ in 0..3 {
            let (generation, patch) = {
                let _files = self.readable_files()?;
                let state = self.history.state.lock().unwrap_or_else(|e| e.into_inner());
                if self.session() != session { return Err(LOCKED.into()); }
                (state.generation, state.index.as_ref().map(|_| state.dirty.iter().cloned().collect::<Vec<_>>()))
            };
            let mut rows = serde_json::Map::new();
            let fresh = if let Some(keys) = &patch {
                for batch in keys.chunks(256) { rows.extend(self.dump_keys(NS, batch)?.json); }
                None
            } else {
                let mut index = Index::default();
                for (key, row) in self.json_fields(NS, "records", &[
                    "id","name","startedAt","endedAt","openedAt","seriesId","taskId","timer","bookId","color"
                ])? { index.insert(key, row); }
                Some(index)
            };
            let _files = self.readable_files()?;
            let mut state = self.history.state.lock().unwrap_or_else(|e| e.into_inner());
            if self.session() != session { return Err(LOCKED.into()); }
            if state.generation != generation { continue; }
            if let Some(index) = fresh { state.index = Some(index); }
            state.dirty.clear();
            let index = state.index.as_mut().expect("initialized history");
            for key in patch.unwrap_or_default() { index.remove(&key); }
            for (key, row) in rows { index.insert(key, row); }
            drop(_files);
            return Ok(index.window(since, super::now_ms()));
        }
        // Sustained concurrent edits: prefer a consistent snapshot to starvation.
        let dump = self.dump_prefix(NS, "records")?;
        if self.session() != session { return Err(LOCKED.into()); }
        Ok(dump)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn history_updates_linked_intervals_and_discards_locked_session() {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::new(dir.path().into());
        db.set_key(Some(crate::crypto::DataKey::random()));
        for i in 1..=20 {
            db.set_json_quiet(NS, &format!("records/r-{i}"), &json!({
                "id":i.to_string(), "name":"A", "startedAt":i, "endedAt":i+1
            })).unwrap();
        }
        assert_eq!(db.history_since(100).unwrap().json.len(), 5);
        db.set_json_quiet(NS,"records/r-now",&json!({"id":"now","startedAt":50,"endedAt":null,"seriesId":"1","name":"A"})).unwrap();
        let rows = db.history_since(100).unwrap().json;
        assert_eq!(rows.len(), 7);
        assert!(rows.contains_key("records/r-1"));
        db.remove_quiet(NS, "records/r-1").unwrap();
        assert_eq!(db.history_since(100).unwrap().json.len(), 6);
        db.set_json_quiet(NS,"records/r-now",&json!({"id":"now","startedAt":50,"endedAt":60,"name":"B"})).unwrap();
        assert_eq!(db.history_since(100).unwrap().json.len(), 5);
        db.set_key(None);
        assert!(db.history_since(1).is_err());
        assert!(db.history.state.lock().unwrap().index.is_none());
    }
}
