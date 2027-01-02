//! Хранилище данных хаба и приложений: каждый ключ — отдельный файл.
//!
//! `<корень>/<пространство>/<часть>/<часть>.json` — JSON-значение,
//! `<…>.bin` + `<…>.type` — двоичное значение (Blob) и его MIME-тип.
//! Пространство — `hub` (сам хаб) или id приложения. Ключ — строка с «/» как разделителем.
//!
//! Части ключа экранируются так, чтобы имя файла было допустимо на Windows и не зависело
//! от регистра: остаются только `a-z 0-9 - _ .`, всё остальное (и заглавные буквы) — `%XX` по байтам UTF-8.
//! Файл пишется во временный и переименовывается — недописанного файла не бывает.
//!
//! Содержимое файлов зашифровано ключом данных (crypto::seal). Пока хаб заперт, ключа нет —
//! хранилище ничего не читает и не пишет. Незашифрованные файлы этапа 1 читаются,
//! а `encrypt_all` переписывает их зашифрованными.
//! Каждое изменение через обычные set/remove попадает в список для синхронизации (`take_changes`).

mod batch;
mod calendar;
pub(crate) use calendar::CalendarRange;
mod dashboard;
mod challenges;
mod history;
mod search;
pub(crate) use search::{Ranking, SearchFilter, SearchNodes};
mod summary;
mod statistics;
pub(crate) use statistics::report_series;
pub(crate) use summary::Chart;

use crate::crypto::{self, DataKey};
use crate::sync::{Clock, Op, Revision};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use serde_json::{Map, Value};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

pub struct Store {
    dashboard: dashboard::Dashboard,
    history: history::History,
    search: search::Search,
    session: AtomicU64,
    root: PathBuf,
    lock: Mutex<()>,
    key: RwLock<Option<DataKey>>,
    outbox: Option<PathBuf>,
    changes: Mutex<BTreeMap<String, Change>>,
    last_change: AtomicU64,
    mutation: Mutex<()>,
    recovery_needed: AtomicBool,
    batch_pending: AtomicBool,
    batch_epoch: AtomicU64,
    file_epoch: AtomicU64,
    revisions: Mutex<Revisions>,
}

#[derive(Default)]
struct Revisions {
    device: String,
    namespaces: BTreeMap<String, BTreeMap<String, Revision>>,
}

/// Изменение ключа: для журнала синхронизации.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Change {
    pub ns: String,
    pub key: String,
    pub ts: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<Clock>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous: Option<Op>,
}

// Один зашифрованный файл повтора на хранилище. Все локальные изменения
// сериализованы mutation. После сбоя повторяем операцию с тем же номером версии.
const INTENT: &str = "write.pending";
const INTENT_CONTEXT: &[u8] = b"hub/outbox/write/v1";

#[derive(Serialize, Deserialize)]
enum Mutation {
    Json,
    Blob(String),
    Delete,
}

pub(crate) fn local_only(ns: &str, key: &str) -> bool {
    device_setting(ns, key) || (ns == "hub" && (key.starts_with("conflicts/causal/") || key.starts_with("cards/")))
}

// При замене базы оставляем настройки устройства. Карточки и конфликты
// относятся к содержимому конкретной базы, переносить их в новую нельзя.
fn device_setting(ns: &str, key: &str) -> bool {
    (ns == "hub" && (key == "settings-local" || key.starts_with("themes/") || key.starts_with("device/")))
        || (ns == "calendar" && key == "device/calendar-import")
        || (ns == "knowledge" && (key == "localstorage/active-vault"
            || key.starts_with("localstorage/workspace-tabs%2F")
            || key.starts_with("localstorage/visual-view%2F")
            || key.starts_with("localstorage/folders-open%2F")))
}

fn change_id(ns: &str, key: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(ns);
    hash.update([0]);
    hash.update(key);
    format!("{:x}", hash.finalize())
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub const LOCKED: &str = "Хаб заперт";

#[derive(Serialize, Debug, PartialEq)]
pub struct BlobMeta {
    #[serde(rename = "type")]
    pub mime: String,
    pub size: u64,
}

#[derive(Serialize, Debug)]
pub struct Stat {
    pub kind: &'static str,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub mime: Option<String>,
    pub size: u64,
}

#[derive(Serialize, Debug, Default)]
pub struct Dump {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub deferred: Vec<String>,
    pub json: Map<String, Value>,
    pub blobs: Map<String, Value>,
    pub basis: BTreeMap<String, Clock>,
}

#[derive(Clone, Copy)]
enum Projection<'a> {
    Full,
    Startup,
    Manifests,
    Fields(&'a [&'a str]),
    Search { store: &'a Store, session: u64 },
}

impl Projection<'_> {
    fn check_session(self) -> Result<(), String> {
        if let Self::Search { store, session } = self {
            if store.session() != session { return Err("Сеанс поиска завершён".into()); }
        }
        Ok(())
    }
}

// Для поиска не пересылаем в окно версии записей, вложения, содержимое
// конфликтов и журналы занятий. Метки и связи редактируются, их читаем с версией.
fn search_key(ns: &str, key: &str) -> bool {
    match ns {
        "repetition" => key == "localstorage/tb-records" || key.starts_with("localstorage/tb-record%2Fr-"),
        "hub" if key.starts_with("day/review/") => key.ends_with("/reflection"),
        _ => true,
    }
}

fn search_fields(ns: &str, key: &str, value: &mut Value) {
    if ns == "repetition" { return; } // Старый массив, строка JSON или отдельная карточка.
    if ns == "knowledge" && key.starts_with("trash/") {
        *value = Value::Bool(!value.is_null() && value != false);
        return;
    }
    let Some(object) = value.as_object_mut() else { return };
    if ns == "hub" && key.starts_with("conflicts/") {
        object.retain(|name, _| matches!(name.as_str(), "ns" | "key"));
        return;
    }
    object.retain(|name, _| matches!(name.as_str(),
        "id" | "title" | "name" | "text" | "tags" | "topics" | "note" | "description" | "author" |
        "intro" | "body" | "review" | "bookId" | "sourceBookId" | "knowledgeNoteId" | "parent" |
        "folderId" | "vaultId" | "date" | "finished" | "startedAt" | "updatedAt" | "updated" |
        "created" | "createdAt" | "started" | "hidden" | "private" | "deleted" | "deletedAt" |
        "list" | "trashedAt" | "purging" | "purged" | "archived" | "conflict"
    ));
}

#[derive(Serialize)]
pub struct RecordPreview {
    #[serde(skip_serializing_if = "Option::is_none")]
    json: Option<Value>,
    blob: bool,
    del: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    ts: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    dev: Option<String>,
    basis: Clock,
}

const MAX_KEY: usize = 512;
const RESERVED: [&str; 22] = [
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9", "lpt1", "lpt2",
    "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

pub fn valid_ns(ns: &str) -> bool {
    let b = ns.as_bytes();
    !b.is_empty()
        && b.len() <= 64
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'-' | b'_' | b'.'))
        && !ns.ends_with('.')
}

pub fn encode_segment(seg: &str) -> String {
    let bytes = seg.as_bytes();
    let mut out = String::with_capacity(seg.len());
    for (i, &c) in bytes.iter().enumerate() {
        let plain = c.is_ascii_lowercase()
            || c.is_ascii_digit()
            || c == b'-'
            || c == b'_'
            || (c == b'.' && i != 0 && i != bytes.len() - 1);
        if plain {
            out.push(c as char);
        } else {
            out.push_str(&format!("%{:02X}", c));
        }
    }
    // зарезервированные имена Windows (con, nul, com1…) — даже с расширением
    let stem = out.split('.').next().unwrap_or("");
    if RESERVED.contains(&stem) {
        let first = out.as_bytes()[0];
        out = format!("%{:02X}{}", first, &out[1..]);
    }
    out
}

pub fn decode_segment(name: &str) -> Option<String> {
    let b = name.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            if i + 2 >= b.len() {
                return None;
            }
            let hex = std::str::from_utf8(b.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn with_ext(base: &Path, ext: &str) -> PathBuf {
    let mut s = base.as_os_str().to_owned();
    s.push(ext);
    PathBuf::from(s)
}

pub(crate) fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let dir = path.parent().ok_or("нет папки")?;
    fs::create_dir_all(dir).map_err(|e| format!("папка {}: {e}", dir.display()))?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    tmp.write_all(bytes).map_err(|e| e.to_string())?;
    tmp.as_file().sync_all().map_err(|e| e.to_string())?;
    tmp.persist(path).map(|_| ()).map_err(|e| format!("{}: {e}", path.display()))
}

fn remove_if_exists(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

impl Store {
    pub fn new(root: PathBuf) -> Self {
        Store { dashboard: Default::default(), search: Default::default(), history: Default::default(), session: AtomicU64::new(0), root, lock: Mutex::new(()), key: RwLock::new(None), outbox: None, changes: Mutex::default(), last_change: AtomicU64::new(0), mutation: Mutex::default(), recovery_needed: AtomicBool::new(false), batch_pending: AtomicBool::default(), batch_epoch: AtomicU64::default(), file_epoch: AtomicU64::default(), revisions: Mutex::default() }
    }

    pub fn with_outbox(root: PathBuf, outbox: PathBuf) -> Self {
        Self { outbox: Some(outbox), ..Self::new(root) }
    }

    /// После входа восстанавливаем правки, подтверждённые перед закрытием процесса.
    pub fn load_outbox(&self) -> Result<(), String> {
        let Some(dir) = &self.outbox else { return Ok(()) };
        let _g = self.mutation_guard();
        self.recover_batch(dir)?;
        self.recover_write(dir)?;
        let entries = match fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(format!("Очередь синхронизации: {e}")),
        };
        let data_key = self.data_key()?;
        let mut changes = self.changes.lock().unwrap_or_else(|e| e.into_inner());
        for entry in entries {
            let path = entry.map_err(|e| e.to_string())?.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("sealed") {
                continue;
            }
            let bytes = fs::read(path).map_err(|e| format!("Очередь синхронизации: {e}"))?;
            let change: Change = serde_json::from_slice(&crypto::open(&data_key, &bytes)?).map_err(|e| e.to_string())?;
            let id = change_id(&change.ns, &change.key);
            self.last_change.fetch_max(change.ts, Ordering::Relaxed);
            changes.entry(id).or_insert(change);
        }
        Ok(())
    }

    pub fn set_key(&self, key: Option<DataKey>) {
        let mut active = self.key.write().unwrap_or_else(|e| e.into_inner());
        *active = key;
        self.session.fetch_add(1, Ordering::SeqCst);
        self.dashboard.clear();
        self.history.clear();
        self.search.clear();
    }

    pub fn session(&self) -> u64 { self.session.load(Ordering::SeqCst) }

    pub(crate) fn change_stamp(&self) -> u64 {
        self.last_change.load(Ordering::Relaxed)
    }

    pub(crate) fn install_cloud_data(
        &self, session: u64, stamp: u64, staged: &Store, install: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        let _mutation = self.mutation_guard();
        self.recover_if_needed()?;
        let _files = self.guard();
        if self.session() != session || self.change_stamp() != stamp {
            return Err("Местные данные изменились во время скачивания. Запустите восстановление ещё раз.".into());
        }
        for key in ["themes", "device"] {
            let from = self.key_base("hub", key)?;
            if from.try_exists().map_err(|e| e.to_string())? {
                copy_data_dir(&from, &staged.key_base("hub", key)?)?;
            }
        }
        // Имена вкладок и папок содержат экранированный идентификатор хранилища.
        for (ns, parent) in [("hub", ""), ("calendar", "device"), ("knowledge", "localstorage")] {
            let dir = if parent.is_empty() { self.ns_dir(ns)? } else { self.key_base(ns, parent)? };
            if !dir.try_exists().map_err(|e| e.to_string())? { continue; }
            let target = if parent.is_empty() { staged.ns_dir(ns)? } else { staged.key_base(ns, parent)? };
            for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
                let entry = entry.map_err(|e| e.to_string())?;
                if !entry.file_type().map_err(|e| e.to_string())?.is_file() { continue; }
                let name = entry.file_name();
                let Some((stem, "json" | "bin" | "type")) = name.to_str().and_then(|s| s.rsplit_once('.')) else { continue };
                let Some(part) = decode_segment(stem) else { continue };
                let key = if parent.is_empty() { part } else { format!("{parent}/{part}") };
                if !device_setting(ns, &key) { continue; }
                fs::create_dir_all(&target).map_err(|e| e.to_string())?;
                fs::copy(entry.path(), target.join(name)).map_err(|e| e.to_string())?;
            }
        }
        let restore_keys = self.root.join(".restore-keys");
        if restore_keys.is_file() {
            fs::copy(restore_keys, staged.root.join(".restore-keys")).map_err(|e| e.to_string())?;
        }
        install()?;
        self.changes.lock().unwrap_or_else(|e| e.into_inner()).clear();
        *self.revisions.lock().unwrap_or_else(|e| e.into_inner()) =
            std::mem::take(&mut *staged.revisions.lock().unwrap_or_else(|e| e.into_inner()));
        self.last_change.fetch_max(staged.change_stamp(), Ordering::Relaxed);
        self.session.fetch_add(1, Ordering::SeqCst);
        self.dashboard.clear();
        self.history.clear();
        self.search.clear();
        Ok(())
    }

    pub fn is_open(&self) -> bool {
        self.key.read().unwrap_or_else(|e| e.into_inner()).is_some()
    }

    pub fn data_key(&self) -> Result<DataKey, String> {
        self.key.read().unwrap_or_else(|e| e.into_inner()).clone().ok_or_else(|| LOCKED.to_string())
    }

    pub fn open_with_key(&self, key: DataKey, new_store: bool) -> Result<(), String> {
        self.migrate_records(&key, new_store)?;
        self.set_key(Some(key));
        Ok(())
    }

    pub(crate) fn mutation_guard(&self) -> std::sync::MutexGuard<'_, ()> {
        self.mutation.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn init_revisions(&self, device: &str, revisions: impl Iterator<Item = (String, String, Revision)>) {
        let _g = self.mutation_guard();
        let mut index = self.revisions.lock().unwrap_or_else(|e| e.into_inner());
        *index = Revisions { device: device.into(), ..Default::default() };
        for (ns, key, revision) in revisions {
            self.last_change.fetch_max(revision.ts, Ordering::Relaxed);
            index.namespaces.entry(ns).or_default().insert(key, revision);
        }
        for change in self.changes() {
            let keys = index.namespaces.entry(change.ns).or_default();
            if keys.get(&change.key).is_some_and(|r| r.dev == device && r.ts == change.ts) { continue; }
            let context = change.context.or_else(|| keys.get(&change.key).map(Revision::clock));
            keys.insert(change.key, Revision { ts: change.ts, dev: device.into(), context });
        }
    }

    pub(crate) fn set_revision(&self, ns: &str, key: &str, revision: Revision) {
        self.revisions.lock().unwrap_or_else(|e| e.into_inner()).namespaces
            .entry(ns.into()).or_default().insert(key.into(), revision);
    }

    fn prepare_change(&self, ns: &str, key: &str, basis: Option<Clock>) -> Result<Option<Change>, String> {
        if local_only(ns, key) {
            return Ok(None);
        }
        let index = self.revisions.lock().unwrap_or_else(|e| e.into_inner());
        let current = index.namespaces.get(ns).and_then(|keys| keys.get(key));
        // Два редактора одного устройства используют один счётчик. Если молча
        // присоединить чужую локальную правку к контексту, она исчезнет без конфликта.
        if let (Some(rev), Some(read)) = (current, basis.as_ref()) {
            if rev.dev == index.device && !rev.in_clock(read) {
                return Err("Запись уже изменена на этом устройстве. Сохраните свой текст отдельно и откройте запись заново.".into());
            }
        }
        let mut context = basis.unwrap_or_else(|| current.map(Revision::clock).unwrap_or_default());
        let mut previous = None;
        if let Some(revision) = current {
            if revision.dev == index.device {
                revision.include_in(&mut context);
            } else if !revision.in_clock(&context) {
                previous = Some(Op::read(self, ns, key, revision.clone())?.0);
            }
        }
        // Несколько правок между проходами синхронизации сжимаются в одну. Сохраняем
        // предшествующую чужую версию, если первый локальный редактор ещё её не видел.
        if previous.is_none() {
            previous = self.changes.lock().unwrap_or_else(|e| e.into_inner())
                .get(&change_id(ns, key)).and_then(|c| c.previous.clone());
        }
        let floor = context.values().copied().max().unwrap_or(0).max(current.map_or(0, |r| r.ts));
        let ts = now_ms().max(floor.saturating_add(1)).max(self.last_change.load(Ordering::Relaxed).saturating_add(1));
        self.last_change.store(ts, Ordering::Relaxed);
        Ok(Some(Change { ns: ns.into(), key: key.into(), ts, context: Some(context), previous }))
    }

    fn stage_write(&self, dir: &Path, change: &Change, op: &Mutation, bytes: &[u8]) -> Result<(), String> {
        // JSON-заголовок не содержит буквальных переводов строки. Blob кладём
        // без преобразования в base64, вся запись защищена общим тегом AEAD.
        let mut plain = serde_json::to_vec(&(change, op)).map_err(|e| e.to_string())?;
        plain.push(b'\n');
        plain.extend_from_slice(bytes);
        let sealed = crypto::seal_record(&self.data_key()?, INTENT_CONTEXT, &plain);
        write_atomic(&dir.join(INTENT), &sealed)?;
        self.recovery_needed.store(true, Ordering::Release);
        Ok(())
    }

    fn recover_write(&self, dir: &Path) -> Result<(), String> {
        let sealed = match fs::read(dir.join(INTENT)) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(format!("Очередь синхронизации: {e}")),
        };
        self.recovery_needed.store(true, Ordering::Release);
        let plain = crypto::open_record(&self.data_key()?, INTENT_CONTEXT, &sealed)?;
        let end = plain.iter().position(|b| *b == b'\n').ok_or("Повреждена незавершённая запись")?;
        let (change, op): (Change, Mutation) = serde_json::from_slice(&plain[..end]).map_err(|e| e.to_string())?;
        self.last_change.fetch_max(change.ts, Ordering::Relaxed);
        self.finish_write(&change.ns, &change.key, &op, &plain[end + 1..], Some(change.clone()))?;
        Ok(())
    }

    // Вызывается под mutation, в том числе перед чтением для отправки в облако.
    pub(crate) fn recover_if_needed(&self) -> Result<(), String> {
        if self.batch_pending.load(Ordering::Acquire) {
            if let Some(dir) = &self.outbox { self.recover_batch(dir)?; }
        }
        if self.recovery_needed.load(Ordering::Acquire) {
            if let Some(dir) = &self.outbox { self.recover_write(dir)?; }
        }
        Ok(())
    }

    fn write_local(&self, ns: &str, key: &str, basis: Option<Clock>, op: Mutation, bytes: &[u8]) -> Result<Option<Clock>, String> {
        let _g = self.mutation_guard();
        self.recover_if_needed()?;
        self.key_base(ns, key)?;
        let change = self.prepare_change(ns, key, basis)?;
        if let (Some(dir), Some(change)) = (&self.outbox, &change) {
            self.stage_write(dir, change, &op, bytes)?;
        }
        self.finish_write(ns, key, &op, bytes, change)
    }

    fn finish_write(&self, ns: &str, key: &str, op: &Mutation, bytes: &[u8], change: Option<Change>) -> Result<Option<Clock>, String> {
        match op {
            Mutation::Json => self.set_json_bytes(ns, key, bytes)?,
            Mutation::Blob(mime) => self.set_blob_quiet(ns, key, mime, bytes)?,
            Mutation::Delete => self.remove_quiet(ns, key)?,
        }
        let clock = self.record(change)?;
        if let (Some(dir), Some(_)) = (&self.outbox, &clock) {
            remove_if_exists(&dir.join(INTENT))?;
            self.recovery_needed.store(false, Ordering::Release);
        }
        Ok(clock)
    }

    fn record(&self, change: Option<Change>) -> Result<Option<Clock>, String> {
        let Some(change) = change else { return Ok(None) };
        let ns = &change.ns;
        let key = &change.key;
        let id = change_id(ns, key);
        let device = self.revisions.lock().unwrap_or_else(|e| e.into_inner()).device.clone();
        let revision = Revision { ts: change.ts, dev: device, context: change.context.clone() };
        let clock = revision.clock();
        self.set_revision(ns, key, revision);
        let mut changes = self.changes.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(dir) = &self.outbox {
            let bytes = serde_json::to_vec(&change).map_err(|e| e.to_string())?;
            write_atomic(&dir.join(format!("{id}.sealed")), &crypto::seal(&self.data_key()?, &bytes))?;
        }
        changes.insert(id, change);
        Ok(Some(clock))
    }

    pub(crate) fn pending_at(&self, ns: &str, key: &str) -> Option<u64> {
        self.changes.lock().unwrap_or_else(|e| e.into_inner()).get(&change_id(ns, key)).map(|c| c.ts)
    }

    pub(crate) fn changes(&self) -> Vec<Change> {
        self.changes.lock().unwrap_or_else(|e| e.into_inner()).values().cloned().collect()
    }

    /// Маркер можно снять только после записи состояния журнала на диск.
    pub(crate) fn acknowledge_changes(&self, included: impl Fn(&Change) -> bool) -> Result<(), String> {
        let mut changes = self.changes.lock().unwrap_or_else(|e| e.into_inner());
        if self.batch_pending.load(Ordering::Acquire) {
            return Err("Не завершено восстановление очереди".into());
        }
        let mut result = Ok(());
        changes.retain(|id, change| {
            if !included(change) {
                return true;
            }
            if let Some(dir) = &self.outbox {
                if let Err(e) = remove_if_exists(&dir.join(format!("{id}.sealed"))) {
                    result = Err(e);
                    return true;
                }
            }
            false
        });
        result
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn ns_dir(&self, ns: &str) -> Result<PathBuf, String> {
        if !valid_ns(ns) {
            return Err(format!("недопустимое имя пространства данных: {ns}"));
        }
        Ok(self.root.join(ns))
    }

    /// путь без расширения: <корень>/<ns>/<часть>/<часть>
    fn key_base(&self, ns: &str, key: &str) -> Result<PathBuf, String> {
        if key.is_empty() || key.len() > MAX_KEY {
            return Err(format!("ключ — от 1 до {MAX_KEY} байт"));
        }
        let mut p = self.ns_dir(ns)?;
        let mut parts = key.split('/').peekable();
        while let Some(seg) = parts.next() {
            if seg.is_empty() || seg == "." || seg == ".." {
                return Err(format!("в ключе пустая часть или «.»/«..»: {key}"));
            }
            let encoded = encode_segment(seg);
            // Не оставляем в журнале операцию с заведомо недопустимым именем файла.
            let suffix = if parts.peek().is_none() { ".json".len() } else { 0 };
            if encoded.len() + suffix > 255 {
                return Err("Слишком длинная часть ключа".into());
            }
            p.push(encoded);
        }
        Ok(p)
    }

    fn guard(&self) -> std::sync::MutexGuard<'_, ()> {
        self.lock.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn readable_files(&self) -> Result<std::sync::MutexGuard<'_, ()>, String> {
        let guard = self.guard();
        if self.batch_pending.load(Ordering::Acquire) {
            return Err("Не завершено восстановление записей. Проверьте диск и откройте Хаб заново.".into());
        }
        Ok(guard)
    }

    pub fn set_json(&self, ns: &str, key: &str, value: &Value) -> Result<(), String> {
        self.set_json_from(ns, key, value, None).map(|_| ())
    }

    pub fn set_json_from(&self, ns: &str, key: &str, value: &Value, basis: Option<Clock>) -> Result<Option<Clock>, String> {
        self.write_local(ns, key, basis, Mutation::Json, &Self::json_bytes(value)?)
    }

    /// Запись без отметки для синхронизации — так применяются изменения с других устройств.
    pub fn set_json_quiet(&self, ns: &str, key: &str, value: &Value) -> Result<(), String> {
        self.set_json_bytes(ns, key, &Self::json_bytes(value)?)
    }

    fn json_bytes(value: &Value) -> Result<Vec<u8>, String> {
        let compact = serde_json::to_vec(value).map_err(|e| e.to_string())?;
        if compact.len() < 64 * 1024 { serde_json::to_vec_pretty(value).map_err(|e| e.to_string()) } else { Ok(compact) }
    }

    fn set_json_bytes(&self, ns: &str, key: &str, bytes: &[u8]) -> Result<(), String> {
        let base = self.key_base(ns, key)?;
        let bytes = crypto::seal_record(&self.data_key()?, &record_context(ns, key, "json"), bytes);
        let _g = self.readable_files()?;
        self.file_epoch.fetch_add(1, Ordering::Release);
        self.invalidate_disk_history(ns, key);
        self.invalidate_search(ns, key);
        self.dashboard.mark(ns, key);
        self.history.mark(ns, key);
        self.search.mark(ns, key);
        write_atomic(&with_ext(&base, ".json"), &bytes)?;
        remove_if_exists(&with_ext(&base, ".bin"))?;
        remove_if_exists(&with_ext(&base, ".type"))?;
        Ok(())
    }

    pub fn set_blob(&self, ns: &str, key: &str, mime: &str, bytes: &[u8]) -> Result<(), String> {
        self.set_blob_from(ns, key, mime, bytes, None).map(|_| ())
    }

    pub fn set_blob_from(&self, ns: &str, key: &str, mime: &str, bytes: &[u8], basis: Option<Clock>) -> Result<Option<Clock>, String> {
        self.write_local(ns, key, basis, Mutation::Blob(mime.into()), bytes)
    }

    pub fn set_blob_quiet(&self, ns: &str, key: &str, mime: &str, bytes: &[u8]) -> Result<(), String> {
        let base = self.key_base(ns, key)?;
        let data_key = self.data_key()?;
        let sealed = crypto::seal_record(&data_key, &record_context(ns, key, "bin"), bytes);
        let mime = crypto::seal_record(&data_key, &record_context(ns, key, "type"), mime.as_bytes());
        let _g = self.readable_files()?;
        self.file_epoch.fetch_add(1, Ordering::Release);
        self.invalidate_disk_history(ns, key);
        self.invalidate_search(ns, key);
        self.dashboard.mark(ns, key);
        self.history.mark(ns, key);
        self.search.mark(ns, key);
        write_atomic(&with_ext(&base, ".bin"), &sealed)?;
        write_atomic(&with_ext(&base, ".type"), &mime)?;
        remove_if_exists(&with_ext(&base, ".json"))?;
        Ok(())
    }

    pub fn get_json(&self, ns: &str, key: &str) -> Result<Option<Value>, String> {
        let _files = self.readable_files()?;
        let path = with_ext(&self.key_base(ns, key)?, ".json");
        match fs::read(&path) {
            Ok(b) => serde_json::from_slice(&crypto::open_record(&self.data_key()?, &record_context(ns, key, "json"), &b)?).map(Some).map_err(|e| format!("{}: {e}", path.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("{}: {e}", path.display())),
        }
    }

    pub fn get_blob(&self, ns: &str, key: &str) -> Result<Option<Vec<u8>>, String> {
        let _files = self.readable_files()?;
        let path = with_ext(&self.key_base(ns, key)?, ".bin");
        match fs::read(&path) {
            Ok(b) => Ok(Some(crypto::open_record(&self.data_key()?, &record_context(ns, key, "bin"), &b)?)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("{}: {e}", path.display())),
        }
    }

    pub fn stat(&self, ns: &str, key: &str) -> Result<Option<Stat>, String> {
        let _files = self.readable_files()?;
        let base = self.key_base(ns, key)?;
        let dkey = self.data_key()?;
        if let Some(size) = record_size(&with_ext(&base, ".json"))? {
            return Ok(Some(Stat { kind: "json", mime: None, size }));
        }
        if let Some(meta) = blob_meta(&base, ns, key, &dkey)? {
            return Ok(Some(Stat { kind: "blob", mime: Some(meta.mime), size: meta.size }));
        }
        Ok(None)
    }

    pub fn record_preview(&self, ns: &str, key: &str) -> Result<RecordPreview, String> {
        let _g = self.mutation_guard();
        self.data_key()?;
        let stat = self.stat(ns, key)?;
        let revisions = self.revisions.lock().unwrap_or_else(|e| e.into_inner());
        let revision = revisions.namespaces.get(ns).and_then(|keys| keys.get(key)).filter(|_| !local_only(ns, key));
        Ok(RecordPreview {
            json: self.get_json(ns, key)?,
            blob: stat.as_ref().is_some_and(|s| s.kind == "blob"),
            del: stat.is_none(),
            ts: revision.map(|r| r.ts),
            dev: revision.map(|r| r.dev.clone()),
            basis: revision.map(Revision::clock).unwrap_or_default(),
        })
    }

    pub fn remove(&self, ns: &str, key: &str) -> Result<(), String> {
        self.remove_from(ns, key, None).map(|_| ())
    }

    pub fn remove_from(&self, ns: &str, key: &str, basis: Option<Clock>) -> Result<Option<Clock>, String> {
        self.write_local(ns, key, basis, Mutation::Delete, &[])
    }

    pub fn remove_quiet(&self, ns: &str, key: &str) -> Result<(), String> {
        self.data_key()?;
        let base = self.key_base(ns, key)?;
        let ns_dir = self.ns_dir(ns)?;
        let _g = self.readable_files()?;
        self.file_epoch.fetch_add(1, Ordering::Release);
        self.invalidate_disk_history(ns, key);
        self.invalidate_search(ns, key);
        self.dashboard.mark(ns, key);
        self.history.mark(ns, key);
        self.search.mark(ns, key);
        for ext in [".json", ".bin", ".type"] {
            remove_if_exists(&with_ext(&base, ext))?;
        }
        // пустые папки ключа убираем до папки пространства
        let mut dir = base.parent().map(Path::to_path_buf);
        while let Some(d) = dir {
            if d == ns_dir || !d.starts_with(&ns_dir) || fs::remove_dir(&d).is_err() {
                break;
            }
            dir = d.parent().map(Path::to_path_buf);
        }
        Ok(())
    }

    /// Все данные пространства: JSON-значения целиком, у Blob — только тип и размер.
    pub fn dump(&self, ns: &str) -> Result<Dump, String> {
        self.dump_dir(ns, None, Projection::Full)
    }

    /// A snapshot holds the mutation guard across all namespaces, including blob reads.
    pub(crate) fn backup_snapshot(&self, write: impl FnOnce(Vec<String>) -> Result<(), String>) -> Result<(), String> {
        let _mutation = self.mutation_guard();
        self.recover_if_needed()?;
        self.data_key()?;
        let mut namespaces = Vec::new();
        for entry in fs::read_dir(&self.root).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let name = entry.file_name();
            let Some(name) = name.to_str().filter(|name| valid_ns(name)) else { continue };
            if !entry.file_type().map_err(|e| e.to_string())?.is_dir() {
                return Err(format!("Недопустимый каталог данных: {name}"));
            }
            namespaces.push(name.to_owned());
        }
        namespaces.sort();
        write(namespaces)
    }

    /// Файлы заменяются целиком. Снимаем жёсткие ссылки без блокировки
    /// редакторов, затем под блокировкой проверяем, что снимок однороден.
    pub(crate) fn export_snapshot(&self, write: impl FnOnce(&Store, Vec<String>) -> Result<(), String>) -> Result<(), String> {
        self.snapshot_with(link_records, write)
    }

    fn snapshot_with(
        &self, mut link: impl FnMut(&Path, &Path) -> std::io::Result<()>,
        write: impl FnOnce(&Store, Vec<String>) -> Result<(), String>,
    ) -> Result<(), String> {
        let session = self.session();
        let stamp = || (self.file_epoch.load(Ordering::Acquire), self.batch_epoch.load(Ordering::Acquire));
        for locked in [false, true] {
            let Some(dir) = self.root.parent().and_then(|dir| tempfile::tempdir_in(dir).ok()) else { break };
            let frozen = Store::new(dir.path().to_owned());
            let mut names = Vec::new();
            let mut before = (0, 0);
            let mut linked = false;
            let mut copy = |names: &[String]| names.iter().all(|ns|
                link(&self.root.join(ns), &frozen.root.join(ns)).is_ok());
            self.backup_snapshot(|list| {
                let _files = self.readable_files()?;
                if self.session() != session { return Err(LOCKED.into()); }
                before = stamp();
                names = list;
                if locked { linked = copy(&names); }
                Ok(())
            })?;
            if !locked { linked = copy(&names); }
            {
                let _mutation = self.mutation_guard();
                let _files = self.readable_files()?;
                if self.session() != session { return Err(LOCKED.into()); }
                if !locked && stamp() != before { continue; }
                if !linked { break; }
                frozen.set_key(Some(self.data_key()?));
            }
            return write(&frozen, names);
        }
        // Файловые системы без жёстких ссылок сохраняют прежнюю гарантию снимка.
        self.backup_snapshot(|names| {
            if self.session() != session { return Err(LOCKED.into()); }
            write(self, names)
        })
    }

    pub(crate) fn backup_inventory(&self, ns: &str) -> Result<Dump, String> {
        let mut out = Dump::default();
        let _files = self.guard();
        walk(&self.ns_dir(ns)?, ns, &mut Vec::new(), &mut out, &self.data_key()?, Projection::Full)?;
        Ok(out)
    }

    pub fn app_manifests(&self) -> Result<Dump, String> {
        self.dump_dir("hub", Some("apps"), Projection::Manifests)
    }

    /// Ключи под конкретным префиксом. Планировщик не читает всю корзину и настройки.
    pub fn dump_prefix(&self, ns: &str, prefix: &str) -> Result<Dump, String> {
        self.dump_dir(ns, Some(prefix), Projection::Full)
    }

    pub fn startup(&self, ns: &str) -> Result<Dump, String> {
        self.dump_dir(ns, None, Projection::Startup)
    }

    pub fn json_fields(&self, ns: &str, prefix: &str, fields: &[&str]) -> Result<Map<String, Value>, String> {
        Ok(self.dump_dir(ns, Some(prefix), Projection::Fields(fields))?.json)
    }

    // Поиск читает только отдельные JSON-файлы. write_atomic заменяет их целиком.
    // Долгий обход не удерживает очередь записей. Изменения запускают обновление
    // выдачи в оболочке. Версии для редактирования по-прежнему читаются в dump_dir.
    pub fn search_dump(&self, ns: &str, prefix: &str) -> Result<Dump, String> {
        let epoch = {
            let _files = self.readable_files()?;
            self.batch_epoch.load(Ordering::Acquire)
        };
        let projection = Projection::Search { store: self, session: self.session() };
        let key = self.data_key()?;
        let dir = self.key_base(ns, prefix)?;
        let mut parts = prefix.split('/').map(str::to_owned).collect();
        let mut out = Dump::default();
        let scan = walk(&dir, ns, &mut parts, &mut out, &key, projection);
        let files = self.readable_files()?;
        projection.check_session()?;
        if epoch != self.batch_epoch.load(Ordering::Acquire) {
            // При пересечении с публикацией перечитываем набор целиком.
            drop(files);
            return self.dump_dir(ns, Some(prefix), projection);
        }
        scan?;
        Ok(out)
    }

    fn dump_dir(&self, ns: &str, prefix: Option<&str>, projection: Projection<'_>) -> Result<Dump, String> {
        let session = self.session();
        let (dir, parts) = match prefix {
            Some(prefix) => (self.key_base(ns, prefix)?, prefix.split('/').map(str::to_owned).collect()),
            None => (self.ns_dir(ns)?, Vec::new()),
        };
        // Files are published by rename. Scan without holding the writer queue,
        // then validate both publication counters before attaching revision clocks.
        // On contention discard the entire scan, including any transient error.
        let stamp = || (self.file_epoch.load(Ordering::Acquire), self.batch_epoch.load(Ordering::Acquire));
        let (key, before) = {
            let _files = self.readable_files()?;
            (self.data_key()?, stamp())
        };
        let scan = || {
            let mut out = Dump::default();
            if dir.try_exists().map_err(|e| e.to_string())? {
                walk(&dir, ns, &mut parts.clone(), &mut out, &key, projection)?;
            }
            Ok::<Dump, String>(out)
        };
        let optimistic = scan();
        let _mutation = self.mutation_guard();
        let _files = self.readable_files()?;
        if self.session() != session { return Err(LOCKED.into()); }
        let mut out = if before == stamp() { optimistic? } else { scan()? };
        if matches!(projection, Projection::Full | Projection::Startup) {
            if let Some(revisions) = self.revisions.lock().unwrap_or_else(|e| e.into_inner()).namespaces.get(ns) {
                let with_clock = |(key, rev): (&String, &Revision)| (key.clone(), rev.clock());
                out.basis = if let Some(prefix) = prefix {
                    let prefix = format!("{prefix}/");
                    revisions.range(prefix.clone()..).take_while(|(key, _)| key.starts_with(&prefix))
                        .map(with_clock).collect()
                } else {
                    revisions.iter().map(with_clock).collect()
                };
            }
        }
        projection.check_session()?;
        if self.session() != session { return Err(LOCKED.into()); }
        Ok(out)
    }

    pub fn dump_keys(&self, ns: &str, keys: &[String]) -> Result<Dump, String> {
        // Sync patches can include hundreds of notes. Decrypt outside the
        // write queue, then pair them with clocks only at a stable generation.
        let session = self.session();
        let stamp = || (self.file_epoch.load(Ordering::Acquire), self.batch_epoch.load(Ordering::Acquire));
        let (data_key, before) = {
            let _files = self.readable_files()?;
            (self.data_key()?, stamp())
        };
        let scan = || {
            let mut out = Dump::default();
            for key in keys {
                if self.session() != session { return Err(LOCKED.to_owned()); }
                let base = self.key_base(ns, key)?;
                let path = with_ext(&base, ".json");
                match fs::read(&path) {
                    Ok(bytes) => {
                        let plain = crypto::open_record(&data_key, &record_context(ns, key, "json"), &bytes)?;
                        let value = serde_json::from_slice(&plain).map_err(|e| format!("{}: {e}", path.display()))?;
                        out.json.insert(key.clone(), value);
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        if let Some(meta) = blob_meta(&base, ns, key, &data_key)? {
                            out.blobs.insert(key.clone(), serde_json::json!({"type":meta.mime,"size":meta.size}));
                        }
                    }
                    Err(e) => return Err(format!("{}: {e}", path.display())),
                }
            }
            Ok(out)
        };
        let optimistic = scan();
        let _mutation = self.mutation_guard();
        let _files = self.readable_files()?;
        if self.session() != session { return Err(LOCKED.into()); }
        let mut out = if stamp() == before { optimistic? } else { scan()? };
        let revisions = self.revisions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(map) = revisions.namespaces.get(ns) {
            for key in keys {
                if let Some(revision) = map.get(key) {
                    out.basis.insert(key.clone(), revision.clock());
                }
            }
        }
        if self.session() != session { return Err(LOCKED.into()); }
        Ok(out)
    }

    /// Все пространства данных (папки верхнего уровня).
    pub fn namespaces(&self) -> Vec<String> {
        let mut out: Vec<String> = fs::read_dir(&self.root)
            .map(|rd| rd.flatten().filter(|e| e.path().is_dir()).map(|e| e.file_name().to_string_lossy().to_string()).filter(|n| valid_ns(n)).collect())
            .unwrap_or_default();
        out.sort();
        out
    }

    /// Все ключи пространства с видом значения: для первой выгрузки на Drive.
    pub fn keys(&self, ns: &str) -> Result<Vec<(String, bool)>, String> {
        let d = self.dump(ns)?;
        let mut out: Vec<(String, bool)> = d.json.keys().map(|k| (k.clone(), false)).collect();
        out.extend(d.blobs.keys().map(|k| (k.clone(), true)));
        out.sort();
        Ok(out)
    }

    // Отметка защищена ключом. При прерывании записи HUB2 проверяются, а оставшиеся HUB1
    // обрабатываются снова. Открытый формат допустим только при первой настройке.
    fn migrate_records(&self, key: &DataKey, new_store: bool) -> Result<(), String> {
        let _mutation = self.mutation_guard();
        let _files = self.guard();
        let marker = self.root.join(".records-v2");
        let context = b"HUB2:store-migration";
        let allow_legacy = match fs::read(&marker) {
            Ok(bytes) => match crypto::open_record(key, context, &bytes)?.as_slice() {
                b"complete" => return Ok(()),
                b"initial" => true,
                _ => return Err("Не читается отметка миграции данных".into()),
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => new_store,
            Err(error) => return Err(error.to_string()),
        };
        fs::create_dir_all(&self.root).map_err(|e| e.to_string())?;
        if allow_legacy {
            write_atomic(&marker, &crypto::seal_record(key, context, b"initial"))?;
        }
        for ns in self.namespaces() {
            migrate_dir(&self.ns_dir(&ns)?, &ns, &mut Vec::new(), key, allow_legacy)?;
        }
        write_atomic(&marker, &crypto::seal_record(key, context, b"complete"))
    }
}

const REBUILD_PATHS: &[&str] = &["data", "sync/state.json", "sync/outbox"];

pub(crate) fn recover_cloud_rebuild(base: &Path) -> std::io::Result<()> {
    let txn = base.join(".cloud-rebuild");
    let cleanup = base.join(".cloud-rebuild-cleanup");
    if cleanup.exists() { fs::remove_dir_all(&cleanup)?; }
    if !txn.exists() { return Ok(()); }
    if txn.join("ready").exists() && !txn.join("committed").exists() {
        for path in REBUILD_PATHS.iter().rev() {
            let live = base.join(path);
            let incoming = txn.join("incoming").join(path);
            let previous = txn.join("previous").join(path);
            if !incoming.exists() && live.exists() { fs::rename(&live, &incoming)?; }
            if previous.exists() { fs::rename(previous, live)?; }
        }
    }
    // Удаление прежней базы может быть прервано. После переименования откат уже не запустится.
    fs::rename(txn, &cleanup)?;
    fs::remove_dir_all(cleanup)
}

pub(crate) fn install_cloud_rebuild(base: &Path, txn: &Path) -> Result<(), String> {
    fs::create_dir_all(txn.join("previous/sync")).map_err(|e| e.to_string())?;
    write_atomic(&txn.join("ready"), b"")?;
    for path in REBUILD_PATHS {
        let live = base.join(path);
        if live.exists() {
            fs::rename(&live, txn.join("previous").join(path)).map_err(|e| e.to_string())?;
        }
        fs::rename(txn.join("incoming").join(path), live).map_err(|e| e.to_string())?;
    }
    write_atomic(&txn.join("committed"), b"")
}

fn link_records(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let path = dst.join(entry.file_name());
        if kind.is_dir() {
            link_records(&entry.path(), &path)?;
        } else if !kind.is_file() {
            // Не следуем по ссылкам и не скрываем ошибку проверки исходной базы.
            return Err(std::io::ErrorKind::InvalidData.into());
        } else if matches!(path.extension().and_then(|v| v.to_str()), Some("json" | "bin" | "type")) {
            fs::hard_link(entry.path(), path)?;
        }
    }
    Ok(())
}

fn copy_data_dir(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for entry in fs::read_dir(src).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let kind = entry.file_type().map_err(|e| e.to_string())?;
        let path = dst.join(entry.file_name());
        if kind.is_dir() {
            copy_data_dir(&entry.path(), &path)?;
        } else if kind.is_file() {
            fs::copy(entry.path(), path).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn record_context(ns: &str, key: &str, kind: &str) -> Vec<u8> {
    // JSON-массив даёт однозначное кодирование и для имён со специальными символами.
    serde_json::to_vec(&["HUB2", "store-record", ns, key, kind]).expect("строки сериализуются в JSON")
}

fn migrate_dir(dir: &Path, ns: &str, prefix: &mut Vec<String>, dkey: &DataKey, new_store: bool) -> Result<(), String> {
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        let file_type = entry.file_type().map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().to_string();
        if file_type.is_dir() {
            let Some(part) = decode_segment(&name) else { continue };
            prefix.push(part);
            migrate_dir(&path, ns, prefix, dkey, new_store)?;
            prefix.pop();
        } else if file_type.is_file() {
            let Some((stem, kind)) = name.rsplit_once('.') else { continue };
            if !matches!(kind, "json" | "bin" | "type") { continue; }
            let Some(part) = decode_segment(stem) else { continue };
            prefix.push(part);
            let record = prefix.join("/");
            prefix.pop();
            let context = record_context(ns, &record, kind);
            let bytes = fs::read(&path).map_err(|e| e.to_string())?;
            if bytes.starts_with(crypto::RECORD_MAGIC) {
                crypto::open_record(dkey, &context, &bytes)?;
                continue;
            }
            let plain = if bytes.starts_with(crypto::MAGIC) { crypto::open(dkey, &bytes)? }
                else if new_store || kind == "type" { bytes }
                else { return Err(format!("Обнаружена незашифрованная запись в {ns}. Проверьте резервную копию данных")); };
            write_atomic(&path, &crypto::seal_record(dkey, &context, &plain))?;
        }
    }
    Ok(())
}

fn record_size(path: &Path) -> Result<Option<u64>, String> {
    use std::io::Read;
    let mut file = match fs::File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    let mut magic = [0; 4];
    file.read_exact(&mut magic).map_err(|_| "Запись повреждена")?;
    let size = file.metadata().map_err(|e| e.to_string())?.len();
    if &magic != crypto::RECORD_MAGIC || size < 44 { return Err("Формат записи не прошёл проверку".into()); }
    Ok(Some(size - 44))
}

fn blob_meta(base: &Path, ns: &str, key: &str, dkey: &DataKey) -> Result<Option<BlobMeta>, String> {
    let Some(size) = record_size(&with_ext(base, ".bin"))? else { return Ok(None) };
    let path = with_ext(base, ".type");
    let mime = match fs::read(path) {
        Ok(bytes) => String::from_utf8(crypto::open_record(dkey, &record_context(ns, key, "type"), &bytes)?)
            .map_err(|_| "Некорректный тип файла")?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.to_string()),
    };
    Ok(Some(BlobMeta { size, mime }))
}

fn walk(dir: &Path, ns: &str, prefix: &mut Vec<String>, out: &mut Dump, dkey: &DataKey, projection: Projection<'_>) -> Result<(), String> {
    let searching = matches!(projection, Projection::Search { .. });
    projection.check_session()?;
    let mut entries = match fs::read_dir(dir).and_then(|entries| entries.collect::<Result<Vec<_>, _>>()) {
        Ok(entries) => entries,
        Err(e) if searching && e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("{}: {e}", dir.display())),
    };
    entries.sort_by_cached_key(|e| e.file_name());
    for entry in entries {
        projection.check_session()?;
        let name = entry.file_name().to_string_lossy().to_string();
        let path = entry.path();
        let ft = match entry.file_type() {
            Ok(kind) => kind,
            Err(e) if searching && e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.to_string()),
        };
        if ft.is_dir() {
            // apps/<id>/manifest is the only file needed by the launcher.
            if matches!(projection, Projection::Manifests) && prefix.len() >= 2 { continue; }
            if let Some(seg) = decode_segment(&name) {
                if ns == "hub" && prefix.is_empty() && matches!(projection, Projection::Startup)
                    && !matches!(seg.as_str(), "cards" | "inbox" | "inbox-metrics" | "deliveries" | "conflicts" | "sync-folders" | "themes") {
                    continue;
                }
                prefix.push(seg);
                walk(&path, ns, prefix, out, dkey, projection)?;
                prefix.pop();
            }
            continue;
        }
        let (stem, kind) = if let Some(s) = name.strip_suffix(".json") {
            (s, "json")
        } else if let Some(s) = name.strip_suffix(".bin").filter(|_| matches!(projection, Projection::Full | Projection::Startup)) {
            (s, "bin")
        } else {
            continue; // .type, .tmp и чужие файлы
        };
        let Some(seg) = decode_segment(stem) else { continue };
        if matches!(projection, Projection::Manifests) && (prefix.len() != 2 || seg != "manifest") { continue; }
        let key = if prefix.is_empty() { seg } else { format!("{}/{}", prefix.join("/"), seg) };
        if searching && !search_key(ns, &key) { continue; }
        if !ft.is_file() { return Err(format!("Недопустимый файл данных: {ns}/{key}")); }
        if matches!(projection, Projection::Startup) {
            // До первого get достаточно имени файла. Оболочка знает версию каждого ключа.
            if ns == "hub" && kind == "bin" { continue; }
            if kind == "bin" {
                out.blobs.insert(key, serde_json::json!({}));
                continue;
            }
            if (ns == "chronos" && key.starts_with("records/r-")) ||
                (ns == "knowledge" && key.starts_with("versions/")) ||
                (ns == "books" && ["reviews/", "reading/", "materials/"].iter().any(|p| key.starts_with(p))) {
                out.deferred.push(key);
                continue;
            }
        }
        if kind == "json" {
            let bytes = match fs::read(&path) {
                Ok(bytes) => bytes,
                Err(e) if searching && e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e.to_string()),
            };
            let decoded = crypto::open_record(dkey, &record_context(ns, &key, "json"), &bytes)
                .and_then(|plain| serde_json::from_slice::<Value>(&plain).map_err(|e| e.to_string()));
            // Only the local, rebuildable card cache can be skipped on startup.
            // Backups, full reads and all source records still fail closed.
            let mut value = match decoded {
                Err(_) if ns=="hub" && key.starts_with("cards/") && matches!(projection,Projection::Startup) => continue,
                other => other?,
            };
            match projection {
                Projection::Full | Projection::Startup | Projection::Manifests => {}
                Projection::Fields(fields) => {
                    let Some(object) = value.as_object_mut() else { continue };
                    object.retain(|name, _| fields.contains(&name.as_str()));
                }
                Projection::Search { .. } => search_fields(ns, &key, &mut value),
            }
            out.json.insert(key, value);
        } else if let Some(meta) = blob_meta(&path.with_extension(""), ns, &key, dkey)? {
            out.blobs.insert(key, serde_json::json!({ "type": meta.mime, "size": meta.size }));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn store() -> (tempfile::TempDir, Store) {
        let dir = tempfile::tempdir().unwrap();
        let s = Store::new(dir.path().to_path_buf());
        s.set_key(Some(DataKey::random()));
        (dir, s)
    }

    #[test]
    fn snapshot_retries_after_a_quiet_write_during_linking() {
        let dir = tempfile::tempdir().unwrap();
        let s = Store::new(dir.path().join("data"));
        s.set_key(Some(DataKey::random()));
        s.set_json("books", "a", &json!(1)).unwrap();
        let mut calls = 0;
        s.snapshot_with(|src, dst| {
            calls += 1;
            link_records(src, dst)?;
            if calls == 1 {
                assert!(s.mutation.try_lock().is_ok());
                assert!(s.lock.try_lock().is_ok());
                s.set_json_quiet("books", "a", &json!(2)).unwrap();
                s.set_json("other", "b", &json!(3)).unwrap();
            }
            Ok(())
        }, |snapshot, names| {
            assert_eq!(names, ["books", "other"]);
            assert_eq!(snapshot.get_json("books","a")?, Some(json!(2)));
            assert_eq!(snapshot.get_json("other","b")?, Some(json!(3)));
            Ok(())
        }).unwrap();
        assert_eq!(calls, 3);
    }

    #[test]
    fn startup_only_ignores_corruption_in_rebuildable_cards() {
        let (_dir, s) = store();
        for key in ["cards/chronos", "inbox/a"] {
            s.set_json_quiet("hub",key,&json!({"main":"A"})).unwrap();
            fs::write(with_ext(&s.key_base("hub",key).unwrap(),".json"),b"broken").unwrap();
            assert!(s.dump("hub").is_err());
            assert_eq!(s.startup("hub").is_ok(), key.starts_with("cards/"));
        }
    }

    #[test]
    fn startup_defers_history_books_and_blob_metadata() {
        let (_dir, s) = store();
        for (ns, key) in [("chronos","records/r-1"), ("knowledge", "versions/n/1"), ("books", "reviews/b")] {
            s.set_json(ns, key, &json!("private history")).unwrap();
            s.set_json(ns, "current", &json!(true)).unwrap();
            s.set_blob(ns, "file", "image/png", b"picture").unwrap();
            let start = s.startup(ns).unwrap();
            assert_eq!(start.json.len(), 1);
            assert_eq!(start.deferred, [key]);
            assert_eq!(start.blobs["file"], json!({}));
            assert_eq!(start.basis, s.dump(ns).unwrap().basis);
            assert_eq!(s.get_json(ns,key).unwrap(), Some(json!("private history")));
        }
    }

    #[test]
    fn stale_local_editor_cannot_replace_or_delete_a_newer_write() {
        let (_dir, s) = store();
        s.init_revisions("pc", std::iter::empty());
        let original = s.set_json_from("chronos", "timer", &json!("shared"), None).unwrap();
        let latest = s.set_json_from("chronos", "timer", &json!("first"), original.clone()).unwrap();
        let queued = s.changes();
        assert!(s.set_json_from("chronos", "timer", &json!("second"), original.clone()).is_err());
        assert!(s.set_blob_from("chronos", "timer", "text/plain", b"x", original.clone()).is_err());
        assert!(s.remove_from("chronos", "timer", original).is_err());
        assert_eq!(s.get_json("chronos", "timer").unwrap(), Some(json!("first")));
        assert_eq!(s.changes(), queued);
        s.set_json_from("chronos", "timer", &json!("agreed"), latest).unwrap();
    }

    #[test]
    fn failed_outbox_does_not_change_the_record() {
        let dir = tempfile::tempdir().unwrap();
        let outbox = dir.path().join("outbox");
        let s = Store::with_outbox(dir.path().join("data"), outbox.clone());
        s.set_key(Some(DataKey::random()));
        s.set_json_quiet("hub", "test", &json!("было")).unwrap();
        assert!(s.set_json("hub", &"ю".repeat(80), &json!("не запишется")).is_err());
        assert!(!outbox.join(INTENT).exists());
        fs::write(&outbox, b"blocked").unwrap();
        assert!(s.set_json("hub", "test", &json!("стало")).is_err());
        assert!(s.set_blob("hub", "test", "text/plain", b"x").is_err());
        assert!(s.remove("hub", "test").is_err());
        assert_eq!(s.get_json("hub", "test").unwrap(), Some(json!("было")));
        assert!(s.changes().is_empty());
    }

    #[test]
    fn interrupted_writes_recover_data_and_one_matching_marker() {
        let dir = tempfile::tempdir().unwrap();
        let outbox = dir.path().join("outbox");
        let key = DataKey::random();
        let open = || {
            let s = Store::with_outbox(dir.path().join("data"), outbox.clone());
            s.set_key(Some(key.clone()));
            s.load_outbox().unwrap();
            s
        };
        let payload = b"private content";
        let json_value = json!("text\nnext");
        let text = Store::json_bytes(&json_value).unwrap();
        for op in [Mutation::Json, Mutation::Blob("image/png".into()), Mutation::Delete] {
            let s = open();
            let c = s.prepare_change("hub", "item", None).unwrap().unwrap();
            let bytes: &[u8] = match op { Mutation::Json => &text, Mutation::Blob(_) => payload, Mutation::Delete => &[] };
            s.stage_write(&outbox, &c, &op, bytes).unwrap();
            assert!(!fs::read(outbox.join(INTENT)).unwrap().windows(payload.len()).any(|w| w == payload));
            // Остановка после записи данных, но до отметки в очереди.
            if let Mutation::Json = &op { s.set_json_quiet("hub", "item", &json_value).unwrap(); }
            drop(s);
            let restored = open();
            match op {
                Mutation::Json => assert_eq!(restored.get_json("hub", "item").unwrap(), Some(json_value.clone())),
                Mutation::Blob(mime) => {
                    assert_eq!(restored.get_blob("hub", "item").unwrap().unwrap(), payload);
                    assert_eq!(restored.stat("hub", "item").unwrap().unwrap().mime, Some(mime));
                }
                Mutation::Delete => assert!(restored.stat("hub", "item").unwrap().is_none()),
            }
            assert!(!outbox.join(INTENT).exists());
            assert_eq!(open().changes(), vec![c]);
        }
    }

    #[test]
    fn segments_roundtrip_and_are_safe() {
        for s in ["tb-records", "Tb-Records", "теория", "a b", "a.b", ".hidden", "end.", "con", "NUL", "com1.txt", "%", "x%2F"] {
            let e = encode_segment(s);
            assert!(e.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"-_.%ABCDEF".contains(&c)), "{s} → {e}");
            assert!(!e.starts_with('.') && !e.ends_with('.'), "{s} → {e}");
            assert_eq!(decode_segment(&e).as_deref(), Some(s), "{s} → {e}");
        }
        assert_eq!(encode_segment("tb-records"), "tb-records");
        assert_ne!(encode_segment("A"), encode_segment("a"));
        assert!(!RESERVED.contains(&encode_segment("con").as_str()));
    }

    #[test]
    fn json_set_get_dump_remove() {
        let (_d, s) = store();
        s.set_json("hub", "inbox", &json!([{"id": 1, "text": "мысль"}])).unwrap();
        s.set_json("repetition", "localStorage/tb-records", &json!({"a": 1})).unwrap();
        s.set_json("repetition", "localStorage/Tb-Meta", &json!("raw string")).unwrap();
        assert_eq!(s.get_json("hub", "inbox").unwrap(), Some(json!([{"id": 1, "text": "мысль"}])));
        let d = s.dump("repetition").unwrap();
        assert_eq!(d.json.get("localStorage/tb-records"), Some(&json!({"a": 1})));
        assert_eq!(d.json.get("localStorage/Tb-Meta"), Some(&json!("raw string")));
        assert!(s.dump("hub").unwrap().json.contains_key("inbox"));
        s.remove("repetition", "localStorage/tb-records").unwrap();
        s.remove("repetition", "localStorage/Tb-Meta").unwrap();
        assert!(s.dump("repetition").unwrap().json.is_empty());
        assert!(!s.root().join("repetition").join("localstorage").exists());
    }

    #[test]
    fn partial_dump_contains_values_metadata_and_deleted_basis() {
        let (_d, s) = store();
        s.set_json("app", "records/null", &Value::Null).unwrap();
        s.set_json("app", "records/removed", &json!(1)).unwrap();
        s.remove("app", "records/removed").unwrap();
        s.set_blob("app", "records/blob", "text/plain", b"hi").unwrap();
        s.set_json("app", "other", &json!(2)).unwrap();
        let keys = ["records/null", "records/blob", "records/removed", "missing"].map(str::to_owned);
        let dump = s.dump_keys("app", &keys).unwrap();
        assert_eq!(dump.json.len(), 1);
        assert_eq!(dump.json.get("records/null"), Some(&Value::Null));
        assert_eq!(dump.blobs["records/blob"], json!({"type":"text/plain", "size":2}));
        assert!(dump.basis.contains_key("records/removed"));
        assert!(!dump.basis.contains_key("missing"));
        assert_eq!(s.dump_prefix("app", "records").unwrap().basis, dump.basis);
    }

    #[test]
    fn launcher_only_reads_top_level_app_manifests() {
        let (_dir, s) = store();
        let k = "apps/example/manifest";
        let nested = "apps/example/releases/v1/manifest";
        s.set_json("hub", k, &json!({"id":"example"})).unwrap();
        s.set_json("hub", "apps/example/state", &json!(true)).unwrap();
        s.set_json("hub", nested, &json!({})).unwrap();
        fs::write(s.key_base("hub", nested).unwrap().with_extension("json"), b"broken").unwrap();
        let apps = s.app_manifests().unwrap();
        assert_eq!(apps.json.len(), 1);
        assert_eq!(apps.json[k]["id"], "example");
        assert!(apps.basis.is_empty() && apps.blobs.is_empty());
        assert!(s.dump_prefix("hub", "apps").is_err());
        fs::write(s.key_base("hub", k).unwrap().with_extension("json"), b"broken").unwrap();
        assert!(s.app_manifests().is_err());
    }

    #[test]
    fn search_is_independent_of_write_queue_and_discards_an_old_session() {
        let (_dir, s) = store();
        let s = std::sync::Arc::new(s);
        s.set_json("chronos", "records/r-1", &json!({"name":"run"})).unwrap();
        let session = Projection::Search { store: &s, session: s.session() };
        let guard = s.mutation_guard();
        let reader = s.clone();
        let (send, receive) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = send.send(reader.search_dump("chronos", "records"));
        });
        let result = receive.recv_timeout(std::time::Duration::from_secs(5));
        drop(guard);
        assert_eq!(result.unwrap().unwrap().json["records/r-1"]["name"], "run");
        s.set_key(None);
        assert!(session.check_session().is_err());
    }

    #[test]
    fn search_keeps_visibility_and_excludes_blobs_revisions_and_unrelated_values() {
        let (_dir, s) = store();
        s.init_revisions("pc", std::iter::empty());
        s.set_json("knowledge", "notes/n", &json!({"body":"text", "hidden":true, "folderId":"f", "history":["old"]})).unwrap();
        s.set_blob("knowledge", "notes/file", "text/plain", b"x").unwrap();
        let data = s.search_dump("knowledge", "notes").unwrap();
        assert_eq!(data.json["notes/n"], json!({"body":"text", "hidden":true, "folderId":"f"}));
        assert!(data.basis.is_empty() && data.blobs.is_empty());
        assert_eq!(s.dump_prefix("knowledge", "notes").unwrap().json["notes/n"]["history"], json!(["old"]));

        s.set_json("hub", "conflicts/causal/c", &json!({"ns":"knowledge","key":"notes/n","variants":["private"]})).unwrap();
        let conflicts = s.search_dump("hub", "conflicts").unwrap();
        assert_eq!(conflicts.json["conflicts/causal/c"], json!({"ns":"knowledge","key":"notes/n"}));
        s.set_json("repetition", "localstorage/tb-log", &json!([1])).unwrap();
        s.set_json("repetition", "localstorage/tb-records", &json!([{"id":"a"}])).unwrap();
        s.set_json("repetition", "localstorage/tb-record%2Fr-a", &json!({"deleted":true})).unwrap();
        let records = s.search_dump("repetition", "localstorage").unwrap();
        assert_eq!(records.json.len(), 2);
        assert!(records.json["localstorage/tb-records"].is_array());
        assert_eq!(records.json["localstorage/tb-record%2Fr-a"]["deleted"], true);
        s.set_key(None);
        assert!(s.search_dump("knowledge", "notes").is_err());
    }

    #[test]
    fn note_metadata_reads_only_selected_json_fields() {
        let (_d, s) = store();
        s.set_json("knowledge", "notes/first", &json!({"id":"first", "folderId":"work", "body":"full note"})).unwrap();
        s.set_json("knowledge", "notes/malformed", &json!("not a note")).unwrap();
        s.set_blob("knowledge", "notes/file", "text/plain", b"file").unwrap();
        s.set_json("knowledge", "versions/first", &json!({"id":"first"})).unwrap();
        let metadata = s.json_fields("knowledge", "notes", &["id", "folderId"]).unwrap();
        assert_eq!(metadata.len(), 1);
        assert_eq!(metadata["notes/first"], json!({"id":"first", "folderId":"work"}));
    }

    #[test]
    fn blob_replaces_json_and_back() {
        let (_d, s) = store();
        s.set_json("app", "k", &json!(1)).unwrap();
        s.set_blob("app", "k", "video/mp4", b"\x00\x01\x02").unwrap();
        assert!(s.get_json("app", "k").unwrap().is_none());
        assert_eq!(s.get_blob("app", "k").unwrap().unwrap(), b"\x00\x01\x02");
        let st = s.stat("app", "k").unwrap().unwrap();
        assert_eq!((st.kind, st.mime.as_deref(), st.size), ("blob", Some("video/mp4"), 3));
        let d = s.dump("app").unwrap();
        assert_eq!(d.blobs.get("k"), Some(&json!({"type": "video/mp4", "size": 3})));
        s.set_json("app", "k", &json!(2)).unwrap();
        assert!(s.get_blob("app", "k").unwrap().is_none());
        assert_eq!(s.stat("app", "k").unwrap().unwrap().kind, "json");
    }

    #[test]
    fn rejects_bad_names() {
        let (_d, s) = store();
        for ns in ["", "Hub", "../x", "a/b", "x.", "a b"] {
            assert!(s.set_json(ns, "k", &json!(1)).is_err(), "ns {ns:?}");
        }
        for key in ["", "a//b", "../x", "a/./b", "/a", "a/"] {
            assert!(s.set_json("ok", key, &json!(1)).is_err(), "key {key:?}");
        }
        assert!(s.set_json("ok", &"x".repeat(600), &json!(1)).is_err());
    }

    #[test]
    fn encrypted_on_disk_and_locked_without_key() {
        let (d, s) = store();
        s.set_json("hub", "inbox/a", &json!({"text": "секретная мысль"})).unwrap();
        let raw = fs::read(d.path().join("hub/inbox/a.json")).unwrap();
        assert!(crypto::is_sealed(&raw));
        assert!(!String::from_utf8_lossy(&raw).contains("секрет"));
        s.set_key(None);
        assert_eq!(s.get_json("hub", "inbox/a").unwrap_err(), LOCKED);
        assert_eq!(s.dump("hub").unwrap_err(), LOCKED);
        assert!(s.set_json("hub", "x", &json!(1)).is_err());
    }

    #[test]
    fn legacy_migration_and_authenticated_context() {
        let (dir, store) = store();
        let key = store.data_key().unwrap();
        let legacy = dir.path().join("hub").join("old.json");
        fs::create_dir_all(legacy.parent().unwrap()).unwrap();
        fs::write(&legacy, crypto::seal(&key, b"{\"old\":true}")).unwrap();
        assert!(store.get_json("hub", "old").is_err());
        store.open_with_key(key.clone(), false).unwrap();
        assert_eq!(store.get_json("hub", "old").unwrap(), Some(serde_json::json!({"old": true})));
        let copy = dir.path().join("hub").join("copy.json");
        fs::copy(&legacy, &copy).unwrap();
        assert!(store.get_json("hub", "copy").is_err());
        assert!(store.dump("hub").is_err());
        fs::write(&copy, b"true").unwrap();
        store.open_with_key(key, false).unwrap();
        assert!(store.get_json("hub", "copy").is_err());
        assert!(store.dump("hub").is_err());
    }

    #[test]
    fn changes_are_recorded_except_quiet() {
        let (_d, s) = store();
        s.set_json("hub", "a", &json!(1)).unwrap();
        s.set_json_quiet("hub", "b", &json!(2)).unwrap();
        s.remove("hub", "a").unwrap();
        let ch: Vec<_> = s.changes().into_iter().map(|c| (c.ns, c.key)).collect();
        assert_eq!(ch, vec![("hub".into(), "a".into())]);
        s.acknowledge_changes(|_| true).unwrap();
        assert!(s.changes().is_empty());
        assert_eq!(s.namespaces(), vec!["hub".to_string()]);
    }

    #[test]
    fn restart_after_each_rebuild_rename() {
        for stop in 0..=7 {
            let dir = tempfile::tempdir().unwrap();
            let base = dir.path();
            let txn = base.join(".cloud-rebuild");
            fs::create_dir_all(txn.join("previous/sync")).unwrap();
            for name in REBUILD_PATHS {
                write_atomic(&base.join(name), b"old").unwrap();
                write_atomic(&txn.join("incoming").join(name), b"new").unwrap();
            }
            write_atomic(&txn.join("ready"), b"").unwrap();
            for (i,name) in REBUILD_PATHS.iter().enumerate() {
                if stop > 2*i { fs::rename(base.join(name),txn.join("previous").join(name)).unwrap(); }
                if stop > 2*i+1 { fs::rename(txn.join("incoming").join(name),base.join(name)).unwrap(); }
            }
            if stop == 7 { write_atomic(&txn.join("committed"),b"").unwrap(); }
            for _ in 0..2 {
                recover_cloud_rebuild(base).unwrap();
                for name in REBUILD_PATHS {
                    assert_eq!(fs::read(base.join(name)).unwrap(), if stop==7 { b"new" } else { b"old" });
                }
            }
        }
    }

    #[test]
    fn cloud_database_swap_recovers_after_interruption_and_keeps_local_theme() {
        let profile = tempfile::tempdir().unwrap();
        let base = profile.path();
        let txn = base.join(".cloud-rebuild");
        let old = Store::with_outbox(base.join("data"), base.join("sync/outbox"));
        let key = DataKey::random();
        old.open_with_key(key.clone(), false).unwrap();
        old.set_json("hub", "settings-local", &serde_json::json!({"theme":"fog"})).unwrap();
        let local = [
            ("calendar", "device/calendar-import"), ("knowledge", "localstorage/active-vault"),
            ("knowledge", "localstorage/visual-view%2Fboard"),
            ("knowledge", "localstorage/workspace-tabs%2Fdefault"), ("knowledge", "localstorage/folders-open%2Fbase"),
            ("hub", "device/inbox-secret"),
        ];
        for (ns, key) in local { old.set_json(ns, key, &json!("device")).unwrap(); }
        old.set_json("knowledge", "localstorage/other", &json!("old")).unwrap();
        old.set_json("hub", "cards/calendar", &json!("old")).unwrap();
        old.set_json("hub", "inbox/local", &serde_json::json!("ожидает отправки")).unwrap();
        write_atomic(&base.join("sync/state.json"), b"previous").unwrap();

        let staged = Store::new(txn.join("incoming/data"));
        staged.open_with_key(key, false).unwrap();
        staged.set_json_quiet("hub", "inbox/remote", &serde_json::json!("с Drive")).unwrap();
        fs::create_dir_all(txn.join("incoming/sync/outbox")).unwrap();
        write_atomic(&txn.join("incoming/sync/state.json"), b"new").unwrap();
        let (session, stamp) = (old.session(), old.change_stamp());
        old.install_cloud_data(session, stamp, &staged, || install_cloud_rebuild(base, &txn)).unwrap();
        recover_cloud_rebuild(base).unwrap();
        assert_eq!(old.get_json("hub", "settings-local").unwrap().unwrap()["theme"], "fog");
        for (ns, key) in local {
            assert_eq!(old.get_json(ns, key).unwrap(), Some(json!("device")), "{ns}/{key}");
        }
        assert!(old.get_json("knowledge", "localstorage/other").unwrap().is_none());
        assert!(old.get_json("hub", "cards/calendar").unwrap().is_none());
        assert_eq!(old.get_json("hub", "inbox/local").unwrap(), None);
        assert_eq!(old.get_json("hub", "inbox/remote").unwrap(), Some(serde_json::json!("с Drive")));
        assert_eq!(fs::read(base.join("sync/state.json")).unwrap(), b"new");
        assert!(old.changes().is_empty());

        fs::create_dir_all(txn.join("previous")).unwrap();
        fs::create_dir_all(txn.join("incoming/data")).unwrap();
        fs::create_dir_all(txn.join("incoming/sync/outbox")).unwrap();
        write_atomic(&txn.join("incoming/sync/state.json"), b"another").unwrap();
        write_atomic(&txn.join("ready"), b"").unwrap();
        fs::rename(base.join("data"), txn.join("previous/data")).unwrap();
        fs::rename(txn.join("incoming/data"), base.join("data")).unwrap();
        recover_cloud_rebuild(base).unwrap();
        assert_eq!(old.get_json("hub", "inbox/remote").unwrap(), Some(serde_json::json!("с Drive")));
        assert_eq!(fs::read(base.join("sync/state.json")).unwrap(), b"new");
    }
}
