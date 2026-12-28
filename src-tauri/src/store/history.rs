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
    head: Option<Head>,
    summary: Option<std::sync::Arc<super::summary::Summary>>,
    invalidated: bool,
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
    pub(super) fn snapshot(&self) -> (u64, Option<std::sync::Arc<super::summary::Summary>>) {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        (state.generation, state.summary.clone())
    }
    pub(super) fn remember(
        &self,
        generation: u64,
        summary: std::sync::Arc<super::summary::Summary>,
    ) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.generation == generation {
            state.summary = Some(summary);
        }
    }
    pub(super) fn clear(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        *state = State {
            generation: state.generation.wrapping_add(1),
            ..Default::default()
        };
    }

    pub(super) fn mark(&self, ns: &str, key: &str) {
        if ns != NS || !key.starts_with("records/r-") {
            return;
        }
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.generation = state.generation.wrapping_add(1);
        state.summary = None;
        if state.index.is_some() || state.head.is_some() {
            state.dirty.insert(key.to_owned());
        }
    }
}

fn opened(row: &Value) -> u64 {
    row["openedAt"]
        .as_u64()
        .filter(|v| *v > 0 && *v <= 9007199254740991)
        .unwrap_or_else(|| row["startedAt"].as_u64().unwrap_or_default())
}

impl Index {
    fn remove(&mut self, key: &str) {
        let Some(row) = self.rows.remove(key) else {
            return;
        };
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
                if group.is_empty() {
                    self.series.remove(id);
                }
            }
        }
    }

    fn insert(&mut self, key: String, mut row: Value) {
        let Some(id) = key.strip_prefix("records/r-") else {
            return;
        };
        let Some(start) = row["startedAt"].as_u64() else {
            return;
        };
        let Some(name) = row["name"].as_str() else {
            return;
        };
        if row["id"] != id
            || id.is_empty()
            || id.len() > 90
            || name.trim().is_empty()
            || !id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
            || name.encode_utf16().count() > 180
            || start == 0
            || start > 9007199254740991
        {
            return;
        }
        match row.get("endedAt") {
            Some(Value::Null) => {
                self.open.insert(key.clone());
            }
            Some(end)
                if end
                    .as_u64()
                    .is_some_and(|t| t > start && t <= 9007199254740991) =>
            {
                self.ends.insert((end.as_u64().unwrap(), key.clone()));
                self.starts.insert((start, key.clone()));
                if row["timer"] == true {
                    self.timers.insert((opened(&row), key.clone()));
                }
            }
            _ => return,
        }
        if let Some(group) = row["seriesId"].as_str() {
            self.series
                .entry(group.to_owned())
                .or_default()
                .insert(key.clone());
        }
        if let Some(fields) = row.as_object_mut() {
            fields.retain(|field, _| {
                matches!(
                    field.as_str(),
                    "id" | "name"
                        | "startedAt"
                        | "endedAt"
                        | "taskId"
                        | "seriesId"
                        | "timer"
                        | "openedAt"
                        | "bookId"
                        | "color"
                )
            });
        }
        self.rows.insert(key, row);
    }

    fn window(&self, since: u64, now: u64) -> Dump {
        if since == 0 {
            return Dump {
                json: self
                    .rows
                    .iter()
                    .map(|(k, r)| (k.clone(), r.clone()))
                    .collect(),
                ..Dump::default()
            };
        }
        let mut keys = self.open.clone();
        keys.extend(
            self.ends
                .range((since, String::new())..)
                .map(|(_, k)| k.clone()),
        );
        keys.extend(
            self.starts
                .iter()
                .rev()
                .filter(|(_, k)| self.rows[k]["endedAt"].as_u64() <= Some(now))
                .take(5)
                .map(|(_, k)| k.clone()),
        );
        // Preserve the JS timeline's supersession rule, including old timers
        // stopped by another device. All parts of a running series count.
        for key in &self.open {
            let row = &self.rows[key];
            if let Some(id) = row["seriesId"].as_str() {
                keys.insert(format!("records/r-{id}"));
                if let Some(group) = self.series.get(id) {
                    keys.extend(group.iter().cloned());
                }
            }
            let at = opened(row);
            if let Some((_, next)) = self.timers.range((at, String::new())..).find(|(t, k)| {
                (*t > at || k < key) && self.rows[k]["endedAt"].as_u64() <= Some(now)
            }) {
                keys.insert(next.clone());
            }
        }
        let mut out = Dump::default();
        for key in keys {
            if let Some(row) = self.rows.get(&key) {
                out.json.insert(key, row.clone());
            }
        }
        out
    }
}

// The base contains only projected fields. A small authenticated head identifies
// it and names the keys to re-read from the source after individual edits.
const HEAD: &str = ".chronos-head-v1";
const BASE: &str = ".chronos-index-v1";
const CONTEXT: &[u8] = b"HUB2:local:chronos-index:v1";
const MAX_PATCH: usize = 512;

#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct Head {
    stamp: u64,
    base: [u8; 32],
    changes: BTreeSet<String>,
    since: u64,
    at: u64,
    home: serde_json::Map<String, Value>,
}

fn read_cache(path: &std::path::Path, limit: u64) -> Option<Vec<u8>> {
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() > limit {
        return None;
    }
    std::fs::read(path).ok()
}

impl Store {
    fn stamp_history(&self) -> Option<u64> {
        let modified = self
            .key_base(NS, "records")
            .ok()?
            .metadata()
            .ok()?
            .modified()
            .ok()?;
        modified
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?
            .as_nanos()
            .try_into()
            .ok()
    }

    fn read_head(&self, key: &crate::crypto::DataKey) -> Option<Head> {
        let bytes = read_cache(&self.root.join(HEAD), 2 << 20)?;
        let plain = crate::crypto::open_record(key, CONTEXT, &bytes).ok()?;
        let head: Head = serde_json::from_slice(&plain).ok()?;
        (head.stamp == self.stamp_history()? && head.changes.len() <= MAX_PATCH).then_some(head)
    }

    fn restore_index(&self, key: &crate::crypto::DataKey, head: &Head) -> Option<Index> {
        let bytes = read_cache(&self.root.join(BASE), 64 << 20)?;
        let plain =
            crate::crypto::open_record(key, &[CONTEXT, &head.base].concat(), &bytes).ok()?;
        let rows: BTreeMap<String, Value> = serde_json::from_slice(&plain).ok()?;
        let mut index = Index::default();
        for (k, v) in rows {
            index.insert(k, v);
        }
        Some(index)
    }

    // Called with the file lock before publication (including batch recovery).
    // If the cache is unavailable we can still rebuild from the source.
    pub(super) fn invalidate_disk_history(&self, ns: &str, name: &str) {
        if ns != NS || !name.starts_with("records/r-") {
            return;
        }
        let mut state = self.history.state.lock().unwrap_or_else(|e| e.into_inner());
        if !state.invalidated {
            state.invalidated = super::remove_if_exists(&self.root.join(HEAD)).is_ok();
        }
    }

    fn prepare_cache(&self, name: &str, bytes: &[u8]) -> Option<tempfile::NamedTempFile> {
        use std::io::Write;
        if bytes.len() > if name == HEAD { 2 << 20 } else { 64 << 20 } {
            return None;
        }
        let mut tmp = tempfile::NamedTempFile::new_in(&self.root).ok()?;
        tmp.write_all(bytes).ok()?;
        tmp.as_file().sync_all().ok()?;
        Some(tmp)
    }

    pub fn history_since(&self, since: u64) -> Result<Dump, String> {
        let session = self.session();
        let _reader = self
            .history
            .reader
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let key = self.data_key()?;
        for _ in 0..3 {
            let (generation, mut head, mut patch, cold) = {
                let _files = self.readable_files()?;
                let state = self.history.state.lock().unwrap_or_else(|e| e.into_inner());
                if self.session() != session {
                    return Err(LOCKED.into());
                }
                if let Some(index) = &state.index {
                    if state.dirty.is_empty()
                        && (since == 0 || state.head.as_ref().is_none_or(|h| h.since == since))
                    {
                        drop(_files);
                        let out = index.window(since, super::now_ms());
                        if self.session() != session {
                            return Err(LOCKED.into());
                        }
                        return Ok(out);
                    }
                }
                (
                    state.generation,
                    state.head.clone(),
                    state.dirty.clone(),
                    state.index.is_none(),
                )
            };
            let now = super::now_ms();
            if cold && head.is_none() {
                head = self.read_head(&key);
            }
            // On reopening, serve the bounded home projection before touching
            // the large base. Future records are included in the projection.
            if let Some(h) = head.as_ref().filter(|h| {
                cold && patch.is_empty()
                    && since > 0
                    && h.since == since
                    && now >= h.at
                    && h.stamp == self.stamp_history().unwrap_or_default()
            }) {
                let _files = self.readable_files()?;
                let mut state = self.history.state.lock().unwrap_or_else(|e| e.into_inner());
                if self.session() != session {
                    return Err(LOCKED.into());
                }
                if generation != state.generation {
                    continue;
                }
                let out = Dump {
                    json: h.home.clone(),
                    ..Dump::default()
                };
                state.head = head;
                return Ok(out);
            }

            let mut fresh = None;
            let mut base = None;
            let mut base_id = head.as_ref().map(|h| h.base);
            let mut changes = head.as_ref().map(|h| h.changes.clone()).unwrap_or_default();
            changes.extend(patch.iter().cloned());
            if cold && changes.len() <= MAX_PATCH {
                if let Some(h) = &head {
                    fresh = self.restore_index(&key, h);
                    patch.extend(h.changes.iter().cloned());
                }
            }
            let rebuild = (cold && fresh.is_none())
                || changes.len() > MAX_PATCH
                || head.is_none() && !patch.is_empty();
            if rebuild {
                let mut index = Index::default();
                for (k, row) in self.json_fields(
                    NS,
                    "records",
                    &[
                        "id",
                        "name",
                        "startedAt",
                        "endedAt",
                        "openedAt",
                        "seriesId",
                        "taskId",
                        "timer",
                        "bookId",
                        "color",
                    ],
                )? {
                    index.insert(k, row);
                }
                patch.clear();
                changes.clear();
                let id: [u8; 32] = rand::random();
                base_id = Some(id);
                if !index.rows.is_empty() {
                    if let Ok(plain) = serde_json::to_vec(&index.rows) {
                        base = self.prepare_cache(
                            BASE,
                            &crate::crypto::seal_record(&key, &[CONTEXT, &id].concat(), &plain),
                        );
                    }
                }
                fresh = Some(index);
            }
            let mut rows = serde_json::Map::new();
            for batch in patch.iter().cloned().collect::<Vec<_>>().chunks(256) {
                rows.extend(self.dump_keys(NS, batch)?.json);
            }
            let (out, next) = {
                let _files = self.readable_files()?;
                let mut state = self.history.state.lock().unwrap_or_else(|e| e.into_inner());
                if self.session() != session {
                    return Err(LOCKED.into());
                }
                if generation != state.generation {
                    continue;
                }
                if let Some(index) = fresh {
                    state.index = Some(index);
                }
                state.dirty.clear();
                let index = state.index.as_mut().expect("initialized history");
                for k in patch {
                    index.remove(&k);
                }
                for (k, v) in rows {
                    index.insert(k, v);
                }
                let stamp = self.stamp_history();
                drop(_files);
                let out = index.window(since, now);
                let needs_save = rebuild
                    || !changes.is_empty()
                    || since > 0 && head.as_ref().map(|h| h.since) != Some(since);
                let next = if needs_save && (!rebuild || base.is_some()) && !index.rows.is_empty() {
                    stamp.zip(base_id).map(|(stamp, base)| {
                        let home_since = if since > 0 {
                            since
                        } else {
                            head.as_ref().map(|h| h.since).unwrap_or_default()
                        };
                        let home = if home_since == 0 {
                            Default::default()
                        } else if home_since == since {
                            out.json.clone()
                        } else {
                            index.window(home_since, now).json
                        };
                        Head {
                            stamp,
                            base,
                            changes,
                            since: home_since,
                            at: now,
                            home,
                        }
                    })
                } else {
                    None
                };
                // Keep all deltas even if another mutation cancels the disk
                // publication below. The next reader must include both edits.
                state.head = if next.is_some() {
                    next.clone()
                } else if rebuild || index.rows.is_empty() {
                    None
                } else {
                    head
                };
                (out, next)
            };
            // Serialisation, encryption and fsync never hold the writer lock.
            if let Some(next) = next {
                let staged = serde_json::to_vec(&next).ok().and_then(|plain| {
                    self.prepare_cache(HEAD, &crate::crypto::seal_record(&key, CONTEXT, &plain))
                });
                let _files = self.readable_files()?;
                let mut state = self.history.state.lock().unwrap_or_else(|e| e.into_inner());
                if self.session() != session {
                    return Err(LOCKED.into());
                }
                if generation != state.generation {
                    continue;
                }
                if let Some(staged) = staged {
                    if base.is_none_or(|file| file.persist(self.root.join(BASE)).is_ok())
                        && staged.persist(self.root.join(HEAD)).is_ok()
                    {
                        state.invalidated = false;
                    }
                }
            }
            if self.session() != session {
                return Err(LOCKED.into());
            }
            return Ok(out);
        }
        let dump = self.dump_prefix(NS, "records")?;
        if self.session() != session {
            return Err(LOCKED.into());
        }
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
            db.set_json_quiet(
                NS,
                &format!("records/r-{i}"),
                &json!({
                    "id":i.to_string(), "name":"A", "startedAt":i, "endedAt":i+1
                }),
            )
            .unwrap();
        }
        assert_eq!(db.history_since(100).unwrap().json.len(), 5);
        db.set_json_quiet(
            NS,
            "records/r-now",
            &json!({"id":"now","startedAt":50,"endedAt":null,"seriesId":"1","name":"A"}),
        )
        .unwrap();
        let rows = db.history_since(100).unwrap().json;
        assert_eq!(rows.len(), 7);
        assert!(rows.contains_key("records/r-1"));
        db.remove_quiet(NS, "records/r-1").unwrap();
        assert_eq!(db.history_since(100).unwrap().json.len(), 6);
        db.set_json_quiet(
            NS,
            "records/r-now",
            &json!({"id":"now","startedAt":50,"endedAt":60,"name":"B"}),
        )
        .unwrap();
        assert_eq!(db.history_since(100).unwrap().json.len(), 5);
        db.set_key(None);
        assert!(db.history_since(1).is_err());
        assert!(db.history.state.lock().unwrap().index.is_none());
    }
    #[test]
    fn encrypted_history_reopen_patch_and_corruption() {
        let dir = tempfile::tempdir().unwrap();
        let key = crate::crypto::DataKey::random();
        let open = || {
            let db = Store::new(dir.path().into());
            db.set_key(Some(key.clone()));
            db
        };
        let row = |name: &str| json!({"id":"a", "name":name, "startedAt":1,"endedAt":2});
        let db = open();
        db.set_json_quiet(NS, "records/r-a", &row("secret-title"))
            .unwrap();
        let first = db.history_since(1).unwrap().json;
        for file in [HEAD, BASE] {
            let bytes = std::fs::read(dir.path().join(file)).unwrap();
            assert!(!bytes.windows(12).any(|s| s == b"secret-title"));
        }
        let base = std::fs::read(dir.path().join(BASE)).unwrap();
        assert_eq!(db.namespaces(), [NS]);
        db.set_key(None);
        assert!(db.history_since(1).is_err());
        let next = open();
        assert_eq!(next.history_since(1).unwrap().json, first);
        assert!(next.history.state.lock().unwrap().index.is_none());
        next.set_json_quiet(NS, "records/r-a", &row("update"))
            .unwrap();
        assert!(!dir.path().join(HEAD).exists());
        assert_eq!(
            next.history_since(1).unwrap().json["records/r-a"],
            row("update")
        );
        assert_eq!(std::fs::read(dir.path().join(BASE)).unwrap(), base);
        assert_eq!(
            open().history_since(0).unwrap().json["records/r-a"],
            row("update")
        );
        for file in [BASE, HEAD] {
            std::fs::write(dir.path().join(file), b"broken").unwrap();
            assert_eq!(
                open().history_since(3).unwrap().json["records/r-a"],
                row("update")
            );
            assert!(std::fs::metadata(dir.path().join(file)).unwrap().len() > 6);
        }
        let restart = open();
        restart.remove_quiet(NS, "records/r-a").unwrap();
        assert!(open().history_since(3).unwrap().json.is_empty());
    }
}
