// Encrypted Ctrl+K prefilter. The shell checks parent folders, conflicts and local dates.
use super::{search_fields, Map, Store, Value, LOCKED};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Mutex;

type Rows = BTreeMap<String, Row>;

#[derive(Clone, serde::Serialize, serde::Deserialize)]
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

// Keep timezone conversion in the WebView. For epoch milliseconds, a local
// date can differ from UTC by one day. Unknown formats must survive the scan.
enum Term<'a> {
    Word(&'a str),
    Tag(&'a str),
    Day(&'a str, Option<(i64, i64)>),
}

impl<'a> Term<'a> {
    fn parse(s: &'a str) -> Self {
        if let Some(tag) = s.strip_prefix('#') {
            Self::Tag(tag)
        } else if let Some(date) = s.strip_prefix('@') {
            let range = match date.len() {
                4 => {
                    super::dashboard::day_number(&format!("{date}-01-01")).map(|d| (d - 1, d + 366))
                }
                7 => super::dashboard::day_number(&format!("{date}-01")).map(|d| (d - 1, d + 31)),
                _ => super::dashboard::day_number(date).map(|d| (d - 1, d + 1)),
            };
            Self::Day(date, range)
        } else {
            Self::Word(s)
        }
    }

    fn accepts(&self, row: &Row, record: &Value) -> bool {
        match self {
            Self::Word(word) => row.text.contains(word),
            Self::Tag(tag) => ["tags", "topics"].iter().any(|field| {
                record[*field].as_array().is_some_and(|tags| {
                    tags.iter().filter_map(Value::as_str).any(|s| {
                        let s = s.strip_prefix('#').unwrap_or(s);
                        s == *tag || s.to_lowercase().replace('ё', "е") == *tag
                    })
                })
            }),
            Self::Day(date, day) => {
                for key in [
                    "date",
                    "finished",
                    "startedAt",
                    "updatedAt",
                    "updated",
                    "created",
                    "createdAt",
                    "started",
                ] {
                    match &record[key] {
                        Value::Null | Value::Bool(false) => continue,
                        Value::String(s) if s.is_empty() => continue,
                        Value::Number(n) if n.as_f64() == Some(0.) => continue,
                        Value::Number(n) => {
                            return n.as_i64().zip(*day).is_none_or(|(ms, d)| {
                                (d.0..=d.1).contains(&ms.div_euclid(86_400_000))
                            })
                        }
                        Value::String(s)
                            if s.len() == 10 && super::dashboard::day_number(s).is_some() =>
                        {
                            return s.starts_with(date)
                        }
                        _ => return true,
                    }
                }
                false
            }
        }
    }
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
    head: Option<Head>,
    invalidated: bool,
    reader: std::sync::Arc<Mutex<()>>,
    dirty: BTreeSet<String>,
}

// The authenticated head commits a base and at most 256 later edits. Removing
// the head before a source mutation makes an interrupted publication a miss.
// The directory stamp also covers writes from pre-index clients.
#[derive(serde::Serialize, serde::Deserialize)]
struct Head {
    stamp: u64,
    digest: [u8; 32],
    updates: BTreeMap<String, Option<Row>>,
}
struct Disk {
    base: Option<tempfile::NamedTempFile>,
    marker: tempfile::NamedTempFile,
    head: Head,
}
const MAX_BASE: usize = 48 << 20;
const MAX_DELTA: usize = 2 << 20;
impl Store {
    fn search_path(&self, ns: &str, part: &str) -> std::path::PathBuf {
        self.root.join(format!(".search-v1-{ns}.{part}"))
    }
    fn search_stamp(&self, ns: &str) -> Option<u64> {
        self.key_base(ns, prefix(ns)?)
            .ok()?
            .metadata()
            .ok()?
            .modified()
            .ok()?
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?
            .as_nanos()
            .try_into()
            .ok()
    }
    pub(super) fn invalidate_search(&self, ns: &str, key: &str) {
        if prefix(ns).is_none()
            || key.split_once('/').map(|x| x.0) != prefix(ns)
            || !super::search_key(ns, key)
        {
            return;
        }
        let mut shards = self.search.0.lock().unwrap_or_else(|e| e.into_inner());
        let shard = shards.entry(ns.into()).or_default();
        if !shard.invalidated {
            shard.invalidated = super::remove_if_exists(&self.search_path(ns, "head")).is_ok();
        }
    }
    fn load_search(&self, ns: &str) -> Option<(Rows, Head)> {
        use super::{Digest, Sha256};
        let key = self.data_key().ok()?;
        let read = |part: &str, limit: usize| {
            let path = self.search_path(ns, part);
            let meta = path.symlink_metadata().ok()?;
            if !meta.is_file() || meta.len() > limit as u64 {
                return None;
            }
            std::fs::read(path).ok()
        };
        let open = |part: &str, buf: &[u8]| {
            crate::crypto::open_record(&key, format!("hub/search/v1/{ns}/{part}").as_bytes(), buf)
                .ok()
        };
        let head: Head = serde_json::from_slice(&open("head", &read("head", MAX_DELTA)?)?).ok()?;
        if self.search_stamp(ns)? != head.stamp || head.updates.len() > 256 {
            return None;
        }
        let bytes = read("base", MAX_BASE)?;
        if <[u8; 32]>::from(Sha256::digest(&bytes)) != head.digest {
            return None;
        }
        let mut rows: Rows = serde_json::from_slice(&open("base", &bytes)?).ok()?;
        for (name, row) in &head.updates {
            if let Some(row) = row {
                rows.insert(name.clone(), row.clone());
            } else {
                rows.remove(name);
            }
        }
        Some((rows, head))
    }
    fn stage_search(
        &self,
        ns: &str,
        rows: &Rows,
        old: Option<Head>,
        dirty: &BTreeSet<String>,
    ) -> Option<Disk> {
        use super::{Digest, Sha256};
        use std::io::Write;
        let key = self.data_key().ok()?;
        let stamp = self.search_stamp(ns)?;
        let stage = |part: &str, plain: Vec<u8>, limit: usize| {
            if plain.len() > limit {
                return None;
            }
            let bytes = crate::crypto::seal_record(
                &key,
                format!("hub/search/v1/{ns}/{part}").as_bytes(),
                &plain,
            );
            if bytes.len() > limit {
                return None;
            }
            let mut tmp = tempfile::NamedTempFile::new_in(&self.root).ok()?;
            tmp.write_all(&bytes).ok()?;
            Some((tmp, Sha256::digest(&bytes).into()))
        };
        if let Some(mut head) = old {
            head.stamp = stamp;
            for k in dirty {
                head.updates.insert(k.clone(), rows.get(k).cloned());
            }
            if head.updates.len() <= 256 {
                if let Some((marker, _)) = stage("head", serde_json::to_vec(&head).ok()?, MAX_DELTA)
                {
                    return Some(Disk {
                        base: None,
                        marker,
                        head,
                    });
                }
            }
        }
        let (file, digest) = stage("base", serde_json::to_vec(rows).ok()?, MAX_BASE)?;
        let head = Head {
            stamp,
            digest,
            updates: BTreeMap::new(),
        };
        let (marker, _) = stage("head", serde_json::to_vec(&head).ok()?, MAX_DELTA)?;
        Some(Disk {
            base: Some(file),
            marker,
            head,
        })
    }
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

// A record may stay indexed while its parent folder is hidden or the
// active vault changes. Resolve permissions again on every native lookup.
#[derive(Default)]
struct NoteScope {
    vault: Option<String>,
    folders: Map<String, Value>,
    trash: Map<String, Value>,
    conflicts: BTreeSet<String>,
}
impl NoteScope {
    fn load(store: &Store) -> Result<Self, String> {
        let mut scope = Self::default();
        scope.folders = store.search_dump("knowledge", "folders")?.json;
        scope.trash = store.search_dump("knowledge", "trash")?.json;
        scope.conflicts = store
            .search_dump("hub", "conflicts")?
            .json
            .into_values()
            .filter(|v| v["ns"] == "knowledge")
            .filter_map(|v| v["key"].as_str().map(str::to_owned))
            .collect();
        let vaults = store.search_dump("knowledge", "vaults")?.json;
        let saved = store.get_json("knowledge", "localstorage/active-vault")?;
        scope.vault = saved
            .as_ref()
            .and_then(Value::as_str)
            .into_iter()
            .chain(["default"])
            .chain(vaults.keys().filter_map(|k| k.strip_prefix("vaults/")))
            .find(|id| {
                let key = format!("vaults/{id}");
                !scope.denied(&key, id)
                    && vaults
                        .get(&key)
                        .map_or(*id == "default", super::dashboard::available_row)
            })
            .map(str::to_owned);
        Ok(scope)
    }
    fn denied(&self, key: &str, id: &str) -> bool {
        let trash = format!("trash/{id}");
        self.conflicts.contains(key)
            || self.conflicts.contains(&trash)
            || self.trash.get(&trash) == Some(&Value::Bool(true))
    }
    fn allows(&self, key: &str, row: &Value) -> bool {
        let owner = |r: &Value| {
            self.vault.as_deref()
                == Some(
                    r["vaultId"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .unwrap_or("default"),
                )
        };
        if !owner(row) || self.denied(key, key.trim_start_matches("notes/")) {
            return false;
        }
        let mut parent = row["folderId"].as_str();
        let mut seen = BTreeSet::new();
        while let Some(id) = parent.filter(|s| !s.is_empty()) {
            let k = format!("folders/{id}");
            let Some(folder) = self.folders.get(&k) else {
                return false;
            };
            if !seen.insert(id)
                || !owner(folder)
                || self.denied(&k, id)
                || !super::dashboard::available_row(folder)
            {
                return false;
            }
            parent = folder["parent"].as_str();
        }
        true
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
        let terms: Vec<Vec<_>> = queries
            .iter()
            .map(|q| q.iter().map(|word| Term::parse(word)).collect())
            .collect();
        let linked: BTreeSet<_> = linked.into_iter().collect();
        // Take ownership under the publication lock, scan outside it. A write
        // during the scan invalidates this generation even for a brand new key.
        let active = self.key.read().unwrap_or_else(|e| e.into_inner());
        if active.is_none() || self.session() != session {
            return Err(LOCKED.into());
        }
        let reader = self
            .search
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(ns.into())
            .or_default()
            .reader
            .clone();
        drop(active);
        let _read = reader.lock().unwrap_or_else(|e| e.into_inner());
        let (version, known, dirty, mut head, invalidated) = {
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
                shard.head.take(),
                shard.invalidated,
            )
        };
        let rows: Rows = if let Some(mut rows) = known {
            for key in dirty.iter().cloned() {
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
            if let Some((rows, h)) = (!invalidated).then(|| self.load_search(ns)).flatten() {
                head = Some(h);
                rows
            } else {
                head = None;
                index_rows(ns, self.search_dump(ns, prefix)?.json)
            }
        };
        let mut result = Map::new();
        let scope = (ns == "knowledge")
            .then(|| NoteScope::load(self))
            .transpose()?;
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
            let record = if ns == "repetition" && !old {
                &row.value["record"]
            } else {
                &row.value
            };
            if ns != "repetition" && !super::dashboard::available_row(record) {
                continue;
            }
            if tagged
                || terms
                    .iter()
                    .any(|words| words.iter().all(|term| term.accepts(row, record)))
            {
                if scope.as_ref().is_some_and(|s| !s.allows(key, record)) {
                    continue;
                }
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
        let keep = bytes <= 16 * 1024 * 1024 && rows.len() <= 100_000;
        let disk = if keep && (head.is_none() || !dirty.is_empty()) {
            self.stage_search(ns, &rows, head.take(), &dirty)
        } else {
            None
        };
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
        if keep {
            if let Some(disk) = disk {
                if disk
                    .base
                    .is_none_or(|file| file.persist(self.search_path(ns, "base")).is_ok())
                    && disk.marker.persist(self.search_path(ns, "head")).is_ok()
                {
                    head = Some(disk.head);
                    shard.invalidated = false;
                }
            }
            shard.head = head;
            shard.rows = Some(rows);
        }
        Ok(result)
    }
}

// The caller has already checked ancestor visibility and conflict versions.
// Return only indices into that exact snapshot, never titles or hidden IDs.
pub(crate) type SearchNodes = Vec<(String, String, Vec<String>)>;
pub(crate) type Ranking = (Vec<usize>, Vec<(usize, usize)>, Vec<usize>);
#[derive(serde::Deserialize)]
pub(crate) struct SearchFilter {
    alternate: String,
    // These projections are built only after resolving permissions, local dates,
    // shared tags, parent folders and conflicts in the shell.
    fields: Vec<(String, Vec<String>, String)>,
}
fn matches(terms: &[Term], fields: &(String, Vec<String>, String)) -> bool {
    let (text, tags, date) = fields;
    terms.iter().all(|term| match term {
        Term::Word(word) => text.contains(word),
        Term::Tag(tag) => tags.iter().any(|t| {
            t.strip_prefix('#')
                .unwrap_or(t)
                .to_lowercase()
                .replace('ё', "е")
                == *tag
        }),
        Term::Day(prefix, _) => date.starts_with(prefix),
    })
}
impl Store {
    pub(crate) fn rank_search(
        &self,
        session: u64,
        query: String,
        nodes: SearchNodes,
        filter: Option<SearchFilter>,
    ) -> Result<Ranking, String> {
        let current = || self.is_open() && self.session() == session;
        if !current() {
            return Err(LOCKED.into());
        }
        let ids: BTreeMap<_, _> = nodes
            .iter()
            .enumerate()
            .map(|(i, (key, _, _))| (key, i))
            .collect();
        if filter
            .as_ref()
            .is_some_and(|f| f.fields.len() != nodes.len())
        {
            return Err("Изменился состав выдачи".into());
        }
        let alt = filter.as_ref().map_or("", |f| f.alternate.as_str());
        let terms: Vec<_> = query.split_whitespace().map(Term::parse).collect();
        let other: Vec<_> = alt.split_whitespace().map(Term::parse).collect();
        let mut order = [Vec::new(), Vec::new(), Vec::new()];
        let mut alternate = Vec::new();
        let mut reverse = Vec::new();
        for (i, (_, title, links)) in nodes.iter().enumerate() {
            if i % 256 == 0 && !current() {
                return Err(LOCKED.into());
            }
            if let Some(f) = &filter {
                if !other.is_empty() && matches(&other, &f.fields[i]) {
                    alternate.push(i);
                }
                if !matches(&terms, &f.fields[i]) {
                    continue;
                }
            }
            let name = title.to_lowercase().replace('ё', "е");
            let bucket = if name == query {
                0
            } else if name.starts_with(&query) {
                1
            } else {
                2
            };
            order[bucket].push(i);
            if filter.is_some() {
                continue;
            } // Resolve links on demand against the complete snapshot.
            for target in links {
                if let Some(&j) = ids.get(target) {
                    reverse.push((j, i));
                }
            }
        }
        if !current() {
            return Err(LOCKED.into());
        }
        Ok((order.into_iter().flatten().collect(), reverse, alternate))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::DataKey;
    use serde_json::json;

    #[test]
    fn standalone_filters_keep_shared_tags_and_timezone_boundaries() {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::new(dir.path().into());
        db.set_key(Some(DataKey::random()));
        let date = "2026-03-01";
        let day = super::super::dashboard::day_number(date).unwrap() * 86_400_000;
        for (id, value) in [
            ("a", json!({"date":date,"tags":["#Ёлка"]})),
            ("b", json!({"updatedAt":day-1})),
            ("c", json!({"startedAt":day+86_400_000})),
            ("d", json!({"date":"2026-03-02","updatedAt":day})),
            ("e", json!({"created":"2026-02-28T23:30:00Z"})),
            ("f", json!({"updatedAt":day+172_800_000})),
        ] {
            db.set_json_quiet("knowledge", &format!("notes/{id}"), &value)
                .unwrap();
        }
        let query = |term: &str, linked| {
            db.search_candidates(db.session(), "knowledge", vec![vec![term.into()]], linked)
                .unwrap()
        };
        assert_eq!(
            query("@2026-03-01", vec![])
                .keys()
                .cloned()
                .collect::<Vec<_>>(),
            ["notes/a", "notes/b", "notes/c", "notes/e"]
        );
        assert_eq!(query("#елка", vec!["notes/f".into()]).len(), 2);
        db.set_json_quiet("knowledge", "notes/a", &json!({"tags":[]}))
            .unwrap();
        assert!(query("#елка", vec![]).is_empty());
        db.set_json_quiet(
            "repetition",
            LEGACY,
            &json!([{"id":"a","topics":["Ёлка"]},{"id":"b"}]),
        )
        .unwrap();
        let hits = db
            .search_candidates(
                db.session(),
                "repetition",
                vec![vec!["#елка".into()]],
                vec![],
            )
            .unwrap();
        assert_eq!(hits[LEGACY].as_array().unwrap().len(), 1);
    }

    #[test]
    fn ranking_is_stable_and_links_stay_in_scope() {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::new(dir.path().into());
        db.set_key(Some(DataKey::random()));
        let nodes = vec![
            (
                "a".into(),
                "В лесу ёлка".into(),
                vec!["b".into(), "hidden".into()],
            ),
            ("b".into(), "Ёлка дома".into(), vec![]),
            ("c".into(), "ёлка".into(), vec![]),
            ("d".into(), "ёлка зимой".into(), vec![]),
        ];
        assert_eq!(
            db.rank_search(db.session(), "елка".into(), nodes, None)
                .unwrap(),
            (vec![2, 1, 3, 0], vec![(1, 0)], vec![])
        );
    }
    #[test]
    fn encrypted_restart_delta_and_corrupt_cache() {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::new(dir.path().into());
        let key = DataKey::random();
        db.set_key(Some(key.clone()));
        let search = |s: &str| {
            db.search_candidates(db.session(), "knowledge", vec![vec![s.into()]], vec![])
                .unwrap()
        };
        db.set_json_quiet("knowledge", "notes/a", &json!({"body":"secret_needle"}))
            .unwrap();
        assert_eq!(search("secret").len(), 1);
        let path = db.search_path("knowledge", "base");
        let base = std::fs::read(&path).unwrap();
        assert!(!String::from_utf8_lossy(&base).contains("secret_needle"));
        db.set_json_quiet("knowledge", "notes/a", &json!({"body":"edited"}))
            .unwrap();
        assert!(db.load_search("knowledge").is_none());
        assert_eq!(search("edited").len(), 1);
        assert_eq!(std::fs::read(&path).unwrap(), base);
        db.set_key(None);
        db.set_key(Some(key.clone()));
        assert_eq!(
            db.load_search("knowledge").unwrap().0["notes/a"]
                .text
                .trim(),
            "без названия edited"
        );
        assert!(search("secret").is_empty());
        assert_eq!(search("edited").len(), 1);
        std::fs::write(&path, b"broken").unwrap();
        db.set_key(Some(key.clone()));
        assert_eq!(search("edited").len(), 1);
        db.remove_quiet("knowledge", "notes/a").unwrap();
        db.set_key(Some(key));
        assert!(search("edited").is_empty());
    }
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
        write("private", json!({"title":"Winter","private":true}));
        write("hidden", json!({"title":"Winter","folderId":"f"}));
        db.set_json_quiet("knowledge", "folders/f", &json!({"id":"f","hidden":true}))
            .unwrap();
        write("other", json!({"title":"Winter","vaultId":"v"}));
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

#[test]
fn combined_search_ten_thousand() {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::new(dir.path().into());
    db.set_key(Some(crate::crypto::DataKey::random()));
    let nodes = (0..10000)
        .map(|i| (i.to_string(), format!("Ёлка {i}"), vec![]))
        .collect();
    let fields = (0..10000)
        .map(|i| {
            (
                "елка".into(),
                vec!["#Всё".into()],
                if i % 2 == 0 {
                    "2026-03-04"
                } else {
                    "2025-03-04"
                }
                .into(),
            )
        })
        .collect();
    let (hits, _, alt) = db
        .rank_search(
            db.session(),
            "елка #все @2026-03".into(),
            nodes,
            Some(SearchFilter {
                alternate: "елка @2025".into(),
                fields,
            }),
        )
        .unwrap();
    assert_eq!(hits, (0..10000).step_by(2).collect::<Vec<_>>());
    assert_eq!(alt, (1..10000).step_by(2).collect::<Vec<_>>());
}
