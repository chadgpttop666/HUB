//! Синхронизация (этап 2).
//!
//! **Данные хаба и приложений** — журналами, как в диздоке: каждое устройство пишет только свой
//! журнал `hub/changes-<устройство>/<номер>.json` и читает чужие, поэтому файлы на Drive не конфликтуют.
//! Запись журнала содержит правку и версии, которые видел её автор. Независимые правки
//! одного ключа видны в «Настройках», пока пользователь не выберет версию.
//!
//! **Помеченные папки** (Obsidian и др.) — `rclone bisync` между папкой и `folders/<id>` на Drive,
//! со стоп-краном против массового удаления, пробным прогоном перед первой синхронизацией и
//! копиями обеих версий при конфликте (`…sync-conflict1`, `…sync-conflict2`).
//!
//! Журналы и вложения хаба копируются в единый архив `snapshots/hub/archive`.
//! Для помеченных папок создаются отдельные ежедневные снимки, хранятся 30 последних.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use crate::crypto::{self, DataKey};
use crate::rclone::{Rclone, CRYPT};
use crate::store::{local_only, now_ms, write_atomic, Store};

pub const SNAPSHOTS_KEEP: usize = 30;
const SEP: char = '\u{1}';

/* ───────── состояние этого устройства (зашифровано ключом данных) ───────── */

#[derive(Serialize, Deserialize, Default, Clone, Debug)]
pub struct State {
    #[serde(default)]
    pub paused: bool,
    pub device: String,
    /// номер последнего отправленного куска своего журнала
    pub seq: u64,
    // Сохраняем резерв даже при нескольких переключениях между старыми точками.
    #[serde(default)]
    reserved: BTreeMap<String, u64>,
    /// чужие журналы: устройство → последний применённый номер
    pub seen: BTreeMap<String, u64>,
    #[serde(default)]
    applied_ahead: BTreeMap<String, BTreeSet<u64>>,
    /// Подтверждённые отрезки [начало, конец]. В 1.1.0 курсор мог перескочить
    /// ещё невидимый пакет, поэтому старую историю проверяем заново один раз.
    #[serde(default)]
    confirmed: BTreeMap<String, BTreeMap<u64, u64>>,
    /// ключ → (время, устройство) последней известной версии
    pub versions: BTreeMap<String, (u64, String)>,
    #[serde(default)]
    contexts: BTreeMap<String, Clock>,
    /// Значения дублируются в состоянии только для записей с несколькими версиями.
    #[serde(default)]
    branches: BTreeMap<String, Vec<Op>>,
    /// ключи, изменённые здесь и ещё не отправленные: ключ → время
    pub dirty: BTreeMap<String, u64>,
    /// загруженные двоичные значения (sha256)
    pub blobs: BTreeSet<String>,
    pub bootstrapped: bool,
    pub last_sync: Option<u64>,
    #[serde(default)]
    pub last_sent: Option<Transfer>,
    #[serde(default)]
    pub key_upload_pending: bool,
    #[serde(default)]
    pub last_received: Option<Transfer>,
    #[serde(default)]
    pub last_downloaded: Option<Transfer>,
    #[serde(default)]
    pub peers: BTreeMap<String, PeerProgress>,
    /// архив или помеченная папка → день последнего успешного копирования
    pub snapshot_days: BTreeMap<String, String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub struct Transfer {
    pub at: u64,
    pub count: usize,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerProgress {
    received_seq: u64,
    applied_seq: u64,
    sent_at: Option<u64>,
}

pub fn load_sealed<T: for<'de> Deserialize<'de> + Default>(path: &Path, key: &DataKey) -> Result<T, String> {
    match fs::read(path) {
        Ok(b) => serde_json::from_slice(&crypto::open(key, &b)?).map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

pub fn save_sealed<T: Serialize>(path: &Path, key: &DataKey, value: &T) -> Result<(), String> {
    let bytes = crypto::seal(key, &serde_json::to_vec(value).map_err(|e| e.to_string())?);
    write_atomic(path, &bytes)
}

pub fn new_device_id(prefix: &str) -> String {
    let mut b = [0u8; 3];
    rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut b);
    format!("{prefix}-{:02x}{:02x}{:02x}", b[0], b[1], b[2])
}

fn id_of(ns: &str, key: &str) -> String {
    format!("{ns}{SEP}{key}")
}

fn split_id(id: &str) -> (&str, &str) {
    id.split_once(SEP).unwrap_or((id, ""))
}

pub type Clock = BTreeMap<String, u64>;

#[derive(Clone, Debug)]
pub(crate) struct Revision {
    pub ts: u64,
    pub dev: String,
    pub context: Option<Clock>,
}

impl Revision {
    pub fn clock(&self) -> Clock {
        let mut clock = Clock::new();
        self.include_in(&mut clock);
        clock
    }

    pub fn include_in(&self, clock: &mut Clock) {
        if let Some(context) = &self.context {
            for (dev, ts) in context {
                let seen = clock.entry(dev.clone()).or_default();
                *seen = (*seen).max(*ts);
            }
        }
        let seen = clock.entry(self.dev.clone()).or_default();
        *seen = (*seen).max(self.ts);
    }

    pub fn in_clock(&self, clock: &Clock) -> bool {
        clock.get(&self.dev).is_some_and(|ts| *ts >= self.ts)
    }

    fn covers(&self, other: &Self) -> bool {
        (self.dev == other.dev && self.ts >= other.ts)
            || self.context.as_ref().is_some_and(|clock| other.in_clock(clock))
    }

    fn stamp(&self) -> (u64, &str) { (self.ts, &self.dev) }

    fn supersedes(&self, other: &Self) -> bool {
        self.covers(other) || (!other.covers(self) && self.context.is_none() && other.context.is_none() && self.stamp() > other.stamp())
    }
}

impl State {
    fn confirmed_range(&self, dev: &str, first: u64, last: u64) -> bool {
        self.confirmed.get(dev).and_then(|ranges| ranges.range(..=first).next_back())
            .is_some_and(|(_, end)| *end >= last)
    }

    fn confirm(&mut self, dev: &str, seq: u64) {
        let ranges = self.confirmed.entry(dev.into()).or_default();
        let mut start = seq;
        if let Some((&left, &end)) = ranges.range(..=seq).next_back() {
            if end >= seq { return; }
            if end + 1 == seq { start = left; }
        }
        let end = seq.checked_add(1).and_then(|next| ranges.remove(&next)).unwrap_or(seq);
        ranges.insert(start, end);
        let cursor = self.seen.entry(dev.into()).or_default();
        *cursor = (*cursor).max(seq);
        self.peers.entry(dev.into()).or_default().applied_seq = *cursor;
    }

    pub(crate) fn retain_sequences(&mut self, previous: &Self) {
        for (dev, n) in previous.reserved.iter().chain(previous.seen.iter())
            .chain(std::iter::once((&previous.device, &previous.seq))) {
            let last = self.reserved.entry(dev.clone()).or_default();
            *last = (*last).max(*n);
        }
        self.seq = self.seq.max(self.reserved.get(&self.device).copied().unwrap_or(0));
    }

    pub(crate) fn check_against(&self, local: &Self) -> Result<(), String> {
        // Номер резервируется до загрузки. Проверяем известные пакеты и версии, без требования сплошной нумерации.
        let missing = |dev: &String, n: &u64| self.seen.get(dev).copied().unwrap_or(0) < *n
            && !self.applied_ahead.get(dev).is_some_and(|set| set.contains(n));
        if local.confirmed.iter().any(|(dev, ranges)| ranges.iter().any(|(&start, &end)| !self.confirmed_range(dev, start, end)))
            || local.seen.iter().any(|(dev, n)| missing(dev, n))
            || local.applied_ahead.iter().any(|(dev, list)| list.iter().any(|n| missing(dev, n))) {
            return Err("В облаке отсутствуют уже известные пакеты. Повторите после полного обмена.".into());
        }
        for id in local.versions.keys() {
            let (ns, key) = split_id(id);
            if local.dirty.contains_key(id) || local_only(ns, key) { continue; }
            let mut observed = self.revision(id).map(|r| r.clock()).unwrap_or_default();
            for op in self.branches.get(id).into_iter().flatten() {
                op.revision().include_in(&mut observed);
            }
            if local.revision(id).is_some_and(|rev| !rev.in_clock(&observed))
                || local.branches.get(id).into_iter().flatten().any(|op| !op.revision().in_clock(&observed)) {
                return Err("В облаке отсутствуют подтверждённые версии. Повторите после полного обмена.".into());
            }
        }
        Ok(())
    }

    pub(crate) fn for_restore(platform: &str) -> Self {
        Self { device: new_device_id(platform), bootstrapped: true, ..Default::default() }
    }

    fn revision(&self, id: &str) -> Option<Revision> {
        let (ts, dev) = self.versions.get(id)?;
        let mut revision = Revision { ts: *ts, dev: dev.clone(), context: self.contexts.get(id).cloned() };
        if let Some(heads) = self.branches.get(id) {
            let winner = heads.last().expect("головная версия");
            let mut clock = revision.clock();
            for head in heads.iter().filter(|op| op.same_value(winner)) {
                head.revision().include_in(&mut clock);
            }
            revision.context = Some(clock);
        }
        Some(revision)
    }

    pub(crate) fn attach(&self, store: &Store) {
        store.init_revisions(&self.device, self.versions.keys().filter_map(|id| {
            let (ns, key) = split_id(id);
            Some((ns.into(), key.into(), self.revision(id)?))
        }));
    }
}

/* ───────── журнал ───────── */

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Op {
    pub ns: String,
    pub key: String,
    pub ts: u64,
    pub dev: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub del: bool,
    #[serde(default, deserialize_with = "present_json", skip_serializing_if = "Option::is_none")]
    pub json: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blob: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<Clock>,
}

fn present_json<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(d).map(Some)
}

impl Op {
    fn revision(&self) -> Revision {
        Revision { ts: self.ts, dev: self.dev.clone(), context: self.context.clone() }
    }

    fn stamp(&self) -> (u64, &str) { (self.ts, &self.dev) }

    fn same_value(&self, other: &Self) -> bool {
        self.del == other.del && self.json == other.json && self.blob == other.blob && self.mime == other.mime
    }

    pub(crate) fn read(store: &Store, ns: &str, key: &str, rev: Revision) -> Result<(Self, Option<Vec<u8>>), String> {
        let mut op = Self { ns: ns.into(), key: key.into(), ts: rev.ts, dev: rev.dev, context: rev.context,
            del: false, json: None, blob: None, mime: None };
        let mut bytes = None;
        match store.stat(ns, key)? {
            None => op.del = true,
            Some(stat) if stat.kind == "json" => op.json = store.get_json(ns, key)?,
            Some(stat) => {
                let content = store.get_blob(ns, key)?.ok_or("Не удалось прочитать двоичные данные")?;
                op.blob = Some(format!("{:x}", Sha256::digest(&content)));
                op.mime = stat.mime;
                bytes = Some(content);
            }
        }
        Ok((op, bytes))
    }
}

#[derive(Serialize, Deserialize, Debug)]
pub struct Segment {
    pub v: u32,
    pub dev: String,
    pub seq: u64,
    pub ops: Vec<Op>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sent_at: Option<u64>,
}

#[derive(Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub files_received: usize,
    pub files_sent: usize,
    pub pushed: usize,
    pub received: usize,
    pub applied: usize,
    pub journals_found: Option<usize>,
    pub journals_downloaded: usize,
    pub journals_applied: usize,
    #[serde(skip)]
    deferred: BTreeMap<String, BTreeSet<u64>>,
    pub attachment: Option<String>,
    pub conflicts: usize,
    /// пространства, которые поменялись из-за чужих правок — их надо перечитать
    pub changed: BTreeSet<String>,
    pub changed_keys: BTreeMap<String, BTreeSet<String>>,
}

fn crypt(path: &str) -> String {
    format!("{CRYPT}:{path}")
}

/// Отметить изменения, накопленные хранилищем: они уйдут в журнал.
pub fn absorb(store: &Store, st: &mut State) -> Result<BTreeSet<String>, String> {
    let _g = store.mutation_guard();
    store.recover_if_needed()?;
    let mut conflicts_changed = BTreeSet::new();
    // Старые версии отправляли вычисляемые карточки «Сегодня». Оставляем локальный
    // кэш доступным, а уже подготовленные операции исключаем из обмена.
    st.dirty.retain(|id, _| { let (ns, key) = split_id(id); !local_only(ns, key) });
    for change in store.changes() {
        if local_only(&change.ns, &change.key) { continue; }
        let id = id_of(&change.ns, &change.key);
        if st.versions.get(&id).is_some_and(|(ts, dev)| *ts == change.ts && *dev == st.device) {
            continue;
        }
        let context = change.context.or_else(|| st.revision(&id).map(|r| r.clock())).unwrap_or_default();
        let revision = Revision { ts: change.ts, dev: st.device.clone(), context: Some(context) };
        let old = st.branches.get(&id).cloned().unwrap_or_else(|| {
            change.previous.into_iter().collect()
        });
        if old.is_empty() {
            st.versions.insert(id.clone(), (revision.ts, revision.dev.clone()));
            st.contexts.insert(id.clone(), revision.context.clone().unwrap_or_default());
            store.set_revision(&change.ns, &change.key, revision);
        } else {
            let (op, _) = Op::read(store, &change.ns, &change.key, revision)?;
            let heads = add_head(old, op);
            if update_conflict(store, &id, &heads, st.branches.contains_key(&id))? {
                conflicts_changed.insert(conflict_key(&id));
            }
            save_heads(store, st, &id, heads);
        }
        st.dirty.insert(id, change.ts);
    }
    Ok(conflicts_changed)
}

pub fn pending_info(store: &Store, st: &State) -> (usize, u64) {
    let mut count = st.dirty.len();
    let mut last = st.dirty.values().copied().max().unwrap_or(0);
    for change in store.changes() {
        if local_only(&change.ns, &change.key) { continue; }
        if !st.dirty.contains_key(&id_of(&change.ns, &change.key)) {
            count += 1;
        }
        last = last.max(change.ts);
    }
    (count, last)
}

pub fn checkpoint(store: &Store, st: &State, path: &Path, key: &DataKey) -> Result<(), String> {
    save_sealed(path, key, st)?;
    store.acknowledge_changes(|c| local_only(&c.ns, &c.key)
        || st.versions.get(&id_of(&c.ns, &c.key)).is_some_and(|(ts, dev)| *ts == c.ts && *dev == st.device))
}

/// Новое пустое хранилище не имеет ни старых пакетов, ни файлов. Сохраняем
/// идентификатор, резерв номеров и причинную историю, в том числе для удалений.
pub(crate) fn prepare_empty_target(store: &Store, st: &mut State) -> Result<(), String> {
    absorb(store, st)?;
    if st.branches.values().any(|heads| heads.iter().any(|op| !op.same_value(&heads[0]))) {
        return Err("Сначала разрешите конфликты записей, чтобы перенести все изменения.".into());
    }
    let now = now_ms();
    for id in st.versions.keys().cloned().collect::<Vec<_>>() {
        let (ns, key) = split_id(&id);
        if local_only(ns, key) { continue; }
        let rev = st.revision(&id).expect("известная версия");
        // Все операции сегмента принадлежат отправителю. Перенос чужой версии
        // создаёт локальную ревизию, включающую исходную в свой контекст.
        let ts = if rev.dev == st.device && !st.branches.contains_key(&id) { rev.ts } else {
            let clock = rev.clock();
            let ts = now.max(clock.values().copied().max().unwrap_or(0).saturating_add(1));
            st.contexts.insert(id.clone(), clock);
            st.versions.insert(id.clone(), (ts, st.device.clone()));
            st.branches.remove(&id);
            ts
        };
        st.dirty.insert(id, ts);
    }
    st.bootstrapped = false;
    st.blobs.clear();
    st.seen.clear();
    st.applied_ahead.clear();
    st.confirmed.clear();
    st.peers.clear();
    st.snapshot_days.clear();
    st.last_sync = None;
    st.last_sent = None;
    st.last_received = None;
    st.last_downloaded = None;
    st.attach(store);
    Ok(())
}

/// Первое устройство: всё, что уже есть в хабе, — в журнал.
pub fn bootstrap(store: &Store, st: &mut State) -> Result<(), String> {
    absorb(store, st)?;
    let ts = now_ms();
    for ns in store.namespaces() {
        for (key, _) in store.keys(&ns)? {
            if local_only(&ns, &key) {
                continue;
            }
            let id = id_of(&ns, &key);
            if st.versions.contains_key(&id) { continue; }
            st.dirty.insert(id.clone(), ts);
            st.contexts.insert(id.clone(), Clock::new());
            st.versions.insert(id, (ts, st.device.clone()));
        }
    }
    st.bootstrapped = true;
    st.attach(store);
    Ok(())
}

#[derive(Clone, Copy)]
pub enum ExchangeStep {
    Receiving,
    Downloading,
    Sending,
    ReserveSequence,
}

#[cfg(test)]
fn sync_hub(store: &Store, r: &Rclone, st: &mut State) -> Result<Report, SyncError> {
    let mut report = Report::default();
    exchange(store, r, st, &mut report, |step, st, _| {
        if matches!(step, ExchangeStep::ReserveSequence) {
            store.acknowledge_changes(|c| st.versions.get(&id_of(&c.ns, &c.key)).is_some_and(|(ts, dev)| *ts == c.ts && *dev == st.device)).map_err(SyncError::msg)?;
        }
        Ok(())
    })?;
    Ok(report)
}

pub fn exchange(
    store: &Store,
    r: &Rclone,
    st: &mut State,
    report: &mut Report,
    mut progress: impl FnMut(ExchangeStep, &State, &mut Report) -> Result<(), SyncError>,
) -> Result<(), SyncError> {
    let conflicts = absorb(store, st).map_err(SyncError::msg)?;
    if !conflicts.is_empty() {
        report.changed.insert("hub".into());
        report.changed_keys.entry("hub".into()).or_default().extend(conflicts);
    }
    // Отправляем записи и удаления до двоичных файлов.
    let mut send_error = None;
    if !st.dirty.is_empty() {
        progress(ExchangeStep::Sending, st, report)?;
        send_error = push(store, r, st, report, false, &mut progress).err();
    }
    progress(ExchangeStep::Receiving, st, report)?;
    let mut received = pull(store, r, st, report, &mut progress);
    if send_error.is_none() && !st.dirty.is_empty() {
        progress(ExchangeStep::Sending, st, report)?;
        send_error = push(store, r, st, report, true, &mut progress).err();
    }
    // Входящий пакет мог ждать отправки местного вложения для того же ключа.
    // Делаем не более одного повтора. Не отмечаем неполный обмен успешным.
    if received.is_ok() && send_error.is_none() && !report.deferred.is_empty() {
        progress(ExchangeStep::Receiving, st, report)?;
        received = pull(store, r, st, report, &mut progress);
        if received.is_ok() && report.journals_found != Some(report.journals_applied) {
            received = Err(SyncError::msg("Часть записей ещё изменяется. Хаб повторит обмен."));
        }
    }
    if report.received > 0 { st.last_downloaded = Some(Transfer { at: now_ms(), count: report.received }); }
    if report.applied > 0 { st.last_received = Some(Transfer { at: now_ms(), count: report.applied }); }
    if report.pushed > 0 { st.last_sent = Some(Transfer { at: now_ms(), count: report.pushed }); }
    received?;
    if let Some(error) = send_error {
        progress(ExchangeStep::Sending, st, report)?;
        return Err(error);
    }
    st.last_sync = Some(now_ms());
    Ok(())
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SyncError {
    /// offline | error | needs-resync | safety-abort | locked
    pub kind: String,
    pub message: String,
    #[serde(default)]
    pub code: String,
}

impl SyncError {
    pub fn from_output(o: &crate::rclone::Output) -> Self {
        let s = o.stderr.to_ascii_lowercase();
        if s.contains("safety abort") || s.contains("too many deletes") || s.contains("--max-delete threshold reached") {
            return Self { kind: "safety-abort".into(), message: "Стоп-кран остановил массовое удаление. Проверьте файлы перед продолжением.".into(), code: "safety-abort".into() };
        }
        if s.contains("--resync") {
            return Self { kind: "needs-resync".into(), message: o.err(), code: "needs-resync".into() };
        }
        let code = o.problem();
        Self { kind: if code == "network" { "offline" } else { "error" }.into(), message: o.err(), code: code.into() }
    }
    pub fn msg(m: impl Into<String>) -> Self {
        let message = m.into();
        let code = crate::rclone::classify_error(&message);
        SyncError { kind: if code == "network" { "offline" } else { "error" }.into(), message, code: code.into() }
    }
}

const SEGMENTS_PER_FETCH: usize = 16;
const SEGMENT_FETCH_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Clone, Copy)]
struct PendingSegment<'a> {
    dev: &'a str,
    seq: u64,
    size: u64,
}

impl PendingSegment<'_> {
    fn path(&self) -> String { format!("changes-{}/{:08}.json", self.dev, self.seq) }

    fn matches(&self, segment: &Segment) -> bool {
        segment.v == 1 && segment.dev == self.dev && segment.seq == self.seq
            && segment.ops.iter().all(|op| {
                op.dev == segment.dev && op.ts != 0
                    && usize::from(op.del) + usize::from(op.json.is_some()) + usize::from(op.blob.is_some()) == 1
            })
    }

    fn read(&self, r: &Rclone) -> Result<Segment, SyncError> {
        let output = r.run(&["cat", &crypt(&format!("hub/{}", self.path()))], None);
        if !output.ok { return Err(SyncError::from_output(&output)); }
        serde_json::from_slice(&output.stdout).ok().filter(|segment| self.matches(segment))
            .ok_or_else(|| SyncError::msg(format!("Журнал {}/{} не читается", self.dev, self.seq)))
    }
}

fn fetch_segments<'a>(r: &Rclone, batch: &[PendingSegment<'a>]) -> BTreeMap<(&'a str, u64), Segment> {
    if batch.len() <= 1 { return BTreeMap::new(); }
    let paths = batch.iter().map(|entry| entry.path() + "\n").collect::<String>();
    let output = r.run(&["cat", "--files-from-raw", "-", "--no-traverse", &crypt("hub/")], Some(paths.as_bytes()));
    // Вывод может содержать целые журналы даже после ошибки чтения одного файла.
    let mut result = BTreeMap::new();
    for segment in serde_json::Deserializer::from_slice(&output.stdout).into_iter::<Segment>() {
        let Ok(segment) = segment else { break };
        if let Some(entry) = batch.iter().find(|entry| entry.matches(&segment)) {
            result.insert((entry.dev, entry.seq), segment);
        }
    }
    result
}

pub(crate) fn pull(
    store: &Store, r: &Rclone, st: &mut State, rep: &mut Report,
    progress: &mut impl FnMut(ExchangeStep, &State, &mut Report) -> Result<(), SyncError>,
) -> Result<(), SyncError> {
    let root = crypt("hub/");
    let mut args = vec!["lsf", "--recursive", "--files-only", "--format", "sp"];
    let exclude_own = format!("- /changes-{}/**", st.device);
    if crate::store::valid_ns(&st.device) { args.extend(["--filter", &exclude_own]); }
    args.extend(["--filter", "+ /changes-*/*.json", "--filter", "- /**", &root]);
    let o = r.run(&args, None);
    if !o.ok && !o.not_found() { return Err(SyncError::from_output(&o)); }
    let listing = String::from_utf8_lossy(&o.stdout);
    let retry = std::mem::take(&mut rep.deferred);
    let mut listed = BTreeMap::<&str, BTreeSet<u64>>::new();
    let mut segments: Vec<_> = listing.lines().filter_map(|line| {
        let (size, path) = line.split_once(';')?;
        let (dir, file) = path.split_once('/')?;
        let dev = dir.strip_prefix("changes-")?;
        let seq = file.strip_suffix(".json")?.parse().ok()?;
        if dev == st.device || seq == 0 || !crate::store::valid_ns(dev) || st.confirmed_range(dev, seq, seq) {
            return None;
        }
        if !retry.is_empty() && !retry.get(dev).is_some_and(|seqs| seqs.contains(&seq)) { return None; }
        if !listed.entry(dev).or_default().insert(seq)
            || st.applied_ahead.get(dev).is_some_and(|applied| applied.contains(&seq)) {
            return None;
        }
        Some(PendingSegment { dev, seq, size: size.parse().unwrap_or(SEGMENT_FETCH_BYTES) })
    }).collect();
    // Берём свежие пакеты каждого устройства. Номера журналов разных устройств независимы.
    let mut newest = BTreeMap::new();
    segments.sort_unstable_by_key(|entry| (entry.dev, std::cmp::Reverse(entry.seq)));
    let mut ordered: Vec<_> = segments.into_iter().map(|entry| {
        let rank = newest.entry(entry.dev).or_insert(0usize);
        let item = (*rank, entry);
        *rank += 1;
        item
    }).collect();
    ordered.sort_unstable_by_key(|(rank, entry)| (*rank, entry.dev));
    let segments: Vec<_> = ordered.into_iter().map(|(_, entry)| entry).collect();
    if retry.is_empty() { rep.journals_found = Some(segments.len()); }
    progress(ExchangeStep::Downloading, st, rep)?;
    let mut first_error = None;
    let mut remaining = segments.as_slice();
    while !remaining.is_empty() {
        let mut bytes = 0u64;
        let count = remaining.iter().take(SEGMENTS_PER_FETCH).take_while(|entry| {
            bytes = bytes.saturating_add(entry.size);
            bytes <= SEGMENT_FETCH_BYTES
        }).count().max(1);
        let (batch, rest) = remaining.split_at(count);
        remaining = rest;
        let mut prefetched = fetch_segments(r, batch);
        let mut operations = Vec::new();
        let mut complete = BTreeMap::new();
        for entry in batch {
            let PendingSegment { dev, seq, .. } = *entry;
            match prefetched.remove(&(dev, seq)).map_or_else(|| entry.read(r), Ok) {
                Ok(seg) => {
                    if retry.is_empty() {
                        rep.journals_downloaded += 1;
                        rep.files_received += seg.ops.iter().filter(|op| op.blob.is_some()).count();
                        rep.received += seg.ops.len();
                    }
                    complete.insert((dev, seq), true);
                    let peer = st.peers.entry(dev.into()).or_default();
                    if seq > peer.received_seq {
                        peer.received_seq = seq;
                        peer.sent_at = seg.sent_at;
                    }
                    operations.extend(seg.ops.into_iter().map(|op| ((dev, seq), op)));
                }
                Err(error) => { first_error.get_or_insert(error); }
            }
        }
        // Более новая ревизия может сразу погасить ссылку на давно заменённое вложение.
        operations.sort_by(|(_, a), (_, b)| a.blob.is_some().cmp(&b.blob.is_some()).then_with(|| b.stamp().cmp(&a.stamp())));
        progress(ExchangeStep::Downloading, st, rep)?;
        for (journal, op) in operations {
            if op.blob.is_some() && !st.revision(&id_of(&op.ns, &op.key)).is_some_and(|rev| rev.supersedes(&op.revision())) {
                rep.attachment = Some(format!("{} / {}", op.ns, op.key));
                progress(ExchangeStep::Downloading, st, rep)?;
            }
            match apply(store, r, st, op, rep) {
                Ok(true) => {}
                Ok(false) => {
                    complete.insert(journal, false);
                    rep.deferred.entry(journal.0.into()).or_default().insert(journal.1);
                }
                Err(error) => {
                    complete.insert(journal, false);
                    first_error.get_or_insert(error);
                }
            }
            rep.attachment = None;
        }
        for ((dev, seq), ok) in complete {
            if ok {
                rep.journals_applied += 1;
                st.applied_ahead.entry(dev.into()).or_default().insert(seq);
            }
        }
        // Продвигаем курсор только через проверенные журналы. Успехи после пропуска сохраняются отдельно.
        for (dev, numbers) in &mut listed {
            while let Some(seq) = numbers.first().copied() {
                if !st.applied_ahead.get_mut(*dev).is_some_and(|applied| applied.remove(&seq)) { break; }
                numbers.pop_first();
                st.confirm(dev, seq);
            }
        }
        st.applied_ahead.retain(|_, seqs| !seqs.is_empty());
        progress(ExchangeStep::Downloading, st, rep)?;
    }
    first_error.map_or(Ok(()), Err)
}

fn add_head(mut heads: Vec<Op>, op: Op) -> Vec<Op> {
    let revision = op.revision();
    if heads.iter().any(|head| head.revision().supersedes(&revision)) {
        return heads;
    }
    heads.retain(|head| !revision.supersedes(&head.revision()));
    heads.push(op);
    heads.sort_by(|a, b| a.stamp().cmp(&b.stamp()));
    heads
}

fn conflict_key(id: &str) -> String {
    format!("conflicts/causal/{:x}", Sha256::digest(id))
}

fn update_conflict(store: &Store, id: &str, heads: &[Op], was_branched: bool) -> Result<bool, String> {
    let winner = heads.last().expect("должна остаться хотя бы одна версия");
    if heads.iter().all(|head| head.same_value(winner)) {
        if !was_branched { return Ok(false); }
        let key = conflict_key(id);
        let existed = store.stat("hub", &key)?.is_some();
        store.remove_quiet("hub", &key)?;
        return Ok(existed);
    }
    let mut basis = Clock::new();
    for head in heads { head.revision().include_in(&mut basis); }
    let value = json!({ "ns": winner.ns, "key": winner.key, "at": winner.ts, "basis": basis, "variants": heads });
    store.set_json_quiet("hub", &conflict_key(id), &value)?;
    Ok(true)
}

fn save_heads(store: &Store, st: &mut State, id: &str, heads: Vec<Op>) {
    let winner = heads.last().expect("должна остаться хотя бы одна версия");
    let (ns, key) = (winner.ns.clone(), winner.key.clone());
    st.versions.insert(id.into(), (winner.ts, winner.dev.clone()));
    if let Some(context) = &winner.context { st.contexts.insert(id.into(), context.clone()); }
    else { st.contexts.remove(id); }
    if heads.len() > 1 { st.branches.insert(id.into(), heads); }
    else { st.branches.remove(id); }
    store.set_revision(&ns, &key, st.revision(id).expect("сохранённая версия"));
}

pub(crate) fn read_remote_blob(r: &Rclone, sha: &str) -> Result<Vec<u8>, SyncError> {
    if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(SyncError::msg("Некорректная ссылка на двоичные данные"));
    }
    let o = r.run(&["cat", &crypt(&format!("hub/blobs/{sha}"))], None);
    if !o.ok { return Err(SyncError::from_output(&o)); }
    if format!("{:x}", Sha256::digest(&o.stdout)) != sha {
        return Err(SyncError::msg("Содержимое файла не совпадает с журналом синхронизации"));
    }
    Ok(o.stdout)
}

fn apply(store: &Store, r: &Rclone, st: &mut State, op: Op, rep: &mut Report) -> Result<bool, SyncError> {
    if local_only(&op.ns, &op.key) { return Ok(true); }
    let id = id_of(&op.ns, &op.key);
    let ns = op.ns.clone();
    let key = op.key.clone();
    let can_apply = || !st.dirty.contains_key(&id) && store.pending_at(&ns, &key).is_none();
    let lock = store.mutation_guard();
    store.recover_if_needed().map_err(SyncError::msg)?;
    if !can_apply() { return Ok(false); }
    let current = st.revision(&id);
    let incoming = op.revision();
    let heads = if let Some(heads) = st.branches.get(&id) {
        if heads.iter().any(|head| head.revision().supersedes(&incoming)) { return Ok(true); }
        add_head(heads.clone(), op)
    } else if let Some(revision) = &current {
        if revision.supersedes(&incoming) { return Ok(true); }
        if incoming.supersedes(revision) { vec![op] }
        else {
            // Если процесс оборвался после записи конфликта, файл уже содержит
            // исходную версию, даже если видимое значение успело смениться.
            let saved = store.get_json("hub", &conflict_key(&id)).map_err(SyncError::msg)?
                .and_then(|v| serde_json::from_value::<Vec<Op>>(v["variants"].clone()).ok())
                .and_then(|ops| ops.into_iter().find(|v| v.stamp() == revision.stamp()));
            let previous = match saved {
                Some(saved) => saved,
                None => Op::read(store, &ns, &key, revision.clone()).map_err(SyncError::msg)?.0,
            };
            add_head(vec![previous], op)
        }
    } else { vec![op] };
    let winner = heads.last().expect("должна остаться хотя бы одна версия");
    let replace = current.as_ref().map(Revision::stamp) != Some(winner.stamp());
    let mut lock = Some(lock);
    let bytes = if replace {
        if let Some(sha) = &winner.blob {
            // Загрузка файла не блокирует запись из интерфейса.
            drop(lock.take());
            let bytes = read_remote_blob(r, sha)?;
            lock = Some(store.mutation_guard());
            store.recover_if_needed().map_err(SyncError::msg)?;
            if !can_apply() { return Ok(false); }
            Some(bytes)
        } else { None }
    } else { None };
    let _lock = lock;
    let was_branched = st.branches.contains_key(&id);
    if update_conflict(store, &id, &heads, was_branched).map_err(SyncError::msg)? {
        rep.changed_keys.entry("hub".into()).or_default().insert(conflict_key(&id));
        rep.changed.insert("hub".into());
        if heads.iter().any(|head| !head.same_value(winner)) { rep.conflicts += 1; }
    }
    if replace {
        if winner.del {
            store.remove_quiet(&ns, &key).map_err(SyncError::msg)?;
        } else if let Some(value) = &winner.json {
            store.set_json_quiet(&ns, &key, value).map_err(SyncError::msg)?;
        } else if let (Some(sha), Some(bytes)) = (&winner.blob, bytes) {
            store.set_blob_quiet(&ns, &key, winner.mime.as_deref().unwrap_or(""), &bytes).map_err(SyncError::msg)?;
            st.blobs.insert(sha.clone());
        }
        rep.applied += 1;
        rep.changed_keys.entry(ns.clone()).or_default().insert(key);
        rep.changed.insert(ns);
    }
    save_heads(store, st, &id, heads);
    Ok(true)
}

fn upload_blob(r: &Rclone, sha: &str, bytes: &[u8]) -> Result<(), SyncError> {
    let path = crypt(&format!("hub/blobs/{sha}"));
    let stat = r.run(&["lsjson", "--stat", "--no-mimetype", "--no-modtime", &path], None);
    if stat.ok {
        let item: serde_json::Value = serde_json::from_slice(&stat.stdout).map_err(|e| SyncError::msg(e.to_string()))?;
        if item["IsDir"] == false && item["Size"].as_u64() == Some(bytes.len() as u64) {
            return Ok(());
        }
    } else if !stat.not_found() {
        return Err(SyncError::from_output(&stat));
    }
    let size = bytes.len().to_string();
    let put = r.run(&["rcat", "--size", &size, &path], Some(bytes));
    if put.ok { Ok(()) } else { Err(SyncError::from_output(&put)) }
}

fn push(
    store: &Store, r: &Rclone, st: &mut State, rep: &mut Report, blobs: bool,
    progress: &mut impl FnMut(ExchangeStep, &State, &mut Report) -> Result<(), SyncError>,
) -> Result<(), SyncError> {
    let mut first_error = None;
    let mut ops = Vec::new();
    for (id, ts) in st.dirty.clone() {
        let (ns, key) = split_id(&id);
        let entry = (|| {
            let _g = store.mutation_guard();
            store.recover_if_needed()?;
            if store.pending_at(ns, key).is_some_and(|pending| pending != ts) { return Ok(None); }
            let stat = store.stat(ns, key)?;
            if stat.is_some_and(|stat| stat.kind != "json") != blobs { return Ok(None); }
            let rev = Revision { ts, dev: st.device.clone(), context: st.contexts.get(&id).cloned() };
            Op::read(store, ns, key, rev).map(Some)
        })();
        let (op, bytes) = match entry {
            Ok(Some(entry)) => entry,
            Ok(None) => continue,
            Err(error) => { first_error.get_or_insert_with(|| SyncError::msg(error)); continue; }
        };
        if let (Some(sha), Some(bytes)) = (&op.blob, bytes) {
            if !st.blobs.contains(sha) {
                rep.attachment = Some(format!("{ns} / {key}"));
                progress(ExchangeStep::Sending, st, rep)?;
                let result = upload_blob(r, sha, &bytes);
                rep.attachment = None;
                if let Err(error) = result { first_error.get_or_insert(error); continue; }
                st.blobs.insert(sha.clone());
            }
        }
        ops.push(op);
        // Публикуем открываемые вложения по мере отправки.
        if blobs && ops.len() >= 4 {
            send_segment(r, st, rep, std::mem::take(&mut ops), progress)?;
        }
    }
    send_segment(r, st, rep, ops, progress)?;
    first_error.map_or(Ok(()), Err)
}

fn send_segment(
    r: &Rclone, st: &mut State, rep: &mut Report, ops: Vec<Op>,
    progress: &mut impl FnMut(ExchangeStep, &State, &mut Report) -> Result<(), SyncError>,
) -> Result<(), SyncError> {
    if ops.is_empty() { return Ok(()); }
    // Резервируем номер до отправки, чтобы после обрыва не перезаписать журнал.
    st.seq += 1;
    progress(ExchangeStep::ReserveSequence, st, rep)?;
    let seq = st.seq;
    let seg = Segment { v: 1, dev: st.device.clone(), seq, ops, sent_at: Some(now_ms()) };
    let bytes = serde_json::to_vec(&seg).map_err(|e| SyncError::msg(e.to_string()))?;
    let o = r.run(&["rcat", &crypt(&format!("hub/changes-{}/{seq:08}.json", st.device))], Some(&bytes));
    if !o.ok { return Err(SyncError::from_output(&o)); }
    for op in &seg.ops { st.dirty.remove(&id_of(&op.ns, &op.key)); }
    rep.files_sent += seg.ops.iter().filter(|op| op.blob.is_some()).count();
    rep.pushed += seg.ops.len();
    progress(ExchangeStep::Sending, st, rep)
}

/* ───────── снимки ───────── */

pub fn today() -> String {
    // дата по UTC: снимок раз в сутки, точный час не важен
    let days = now_ms() / 86_400_000;
    let (y, m, d) = civil_from_days(days as i64);
    format!("{y:04}-{m:02}-{d:02}")
}

pub(crate) fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// Журналы и вложения хаба неизменяемы: один архив хранит версии всех дней.
pub fn archive_hub(r: &Rclone, st: &mut State) -> Result<bool, SyncError> {
    const NAME: &str = "hub-archive";
    let day = today();
    if st.snapshot_days.get(NAME) == Some(&day) {
        return Ok(false);
    }
    let result = r.run(&["copy", "--ignore-existing", &crypt("hub"), &crypt("snapshots/hub/archive")], None);
    if !result.ok {
        return if result.not_found() { Ok(false) } else { Err(SyncError::from_output(&result)) };
    }
    st.snapshot_days.insert(NAME.into(), day);
    Ok(true)
}

/// Снимок `src` (путь внутри crypt) в `snapshots/<name>/<сегодня>`, не чаще раза в день; хранится 30.
pub fn snapshot(r: &Rclone, st: &mut State, name: &str, src: &str) -> Result<bool, SyncError> {
    let day = today();
    if st.snapshot_days.get(name) == Some(&day) {
        return Ok(false);
    }
    let o = r.run(&["copy", &crypt(src), &crypt(&format!("snapshots/{name}/{day}"))], None);
    if !o.ok {
        if o.not_found() {
            return Ok(false);
        }
        return Err(SyncError::from_output(&o));
    }
    st.snapshot_days.insert(name.into(), day);
    let o = r.run(&["lsf", "--dirs-only", &crypt(&format!("snapshots/{name}/"))], None);
    if o.ok {
        let mut days: Vec<String> = o.text().lines().map(|l| l.trim_end_matches('/').to_string()).collect();
        days.sort();
        while days.len() > SNAPSHOTS_KEEP {
            let old = days.remove(0);
            let _ = r.run(&["purge", &crypt(&format!("snapshots/{name}/{old}"))], None);
        }
    }
    Ok(true)
}

/* ───────── помеченные папки ───────── */

/// Описание папки — общее для всех устройств (лежит в данных хаба: hub/sync-folders/<id>).
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct FolderDef {
    pub id: String,
    pub name: String,
    /// "two-way" — в обе стороны; "backup" — только копия в облако
    pub mode: String,
    #[serde(default)]
    pub exclude: Vec<String>,
}

pub const MARKER: &str = ".hubsync";

pub fn folder_id(name: &str) -> String {
    let base: String = name
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect::<String>()
        .split('-')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let mut b = [0u8; 2];
    rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut b);
    format!("{}-{:02x}{:02x}", if base.is_empty() { "folder" } else { &base[..base.len().min(24)] }, b[0], b[1])
}

pub fn write_marker(path: &Path, def: &FolderDef) -> Result<(), String> {
    let v = json!({ "id": def.id, "mode": def.mode, "encrypt": true, "exclude": def.exclude });
    fs::write(path.join(MARKER), serde_json::to_vec_pretty(&v).map_err(|e| e.to_string())?).map_err(|e| format!("{}: {e}", path.display()))
}

pub fn read_marker(path: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(path.join(MARKER)).ok()?).ok()
}

fn remote_of(def: &FolderDef) -> String {
    crypt(&format!("folders/{}", def.id))
}

fn filter_args(def: &FolderDef) -> Vec<String> {
    let mut a = Vec::new();
    for e in &def.exclude {
        a.push("--exclude".to_string());
        a.push(e.clone());
    }
    a
}

#[derive(Serialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    /// есть только здесь — уйдут на Drive
    pub upload: Vec<String>,
    /// есть только на Drive — придут сюда
    pub download: Vec<String>,
    /// Есть в обоих местах с разным содержимым. Автозамена запрещена.
    pub differ: Vec<String>,
    pub same: usize,
    pub backup: bool,
}

/// Пробный прогон: что сделает первая синхронизация. Ничего не меняет.
pub fn folder_preview(r: &Rclone, def: &FolderDef, path: &Path) -> Result<Preview, SyncError> {
    let remote = remote_of(def);
    let mk = r.run(&["mkdir", &remote], None);
    if !mk.ok {
        return Err(SyncError::from_output(&mk));
    }
    let local = path.to_string_lossy().to_string();
    let mut args: Vec<String> = vec!["check".into(), local, remote, "--download".into(), "--combined".into(), "-".into()];
    args.extend(filter_args(def));
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    let o = r.run(&argv, None);
    // check возвращает код 1, когда есть различия — это не ошибка
    if !o.ok && (o.code != 1 || o.stdout.is_empty()) {
        return Err(SyncError::from_output(&o));
    }
    // rclone check --combined (проверено на 1.76): «+» — только здесь, «-» — только на Drive, «*» — различаются, «=» — одинаковые
    let mut p = Preview { backup: def.mode == "backup", ..Default::default() };
    for line in o.text().lines() {
        let (mark, name) = line.split_once(' ').ok_or_else(|| SyncError::msg("Не удалось разобрать результат сверки файлов"))?;
        match mark {
            "+" => p.upload.push(name.into()),
            "-" => p.download.push(name.into()),
            "*" => p.differ.push(name.into()),
            "=" => p.same += 1,
            _ => return Err(SyncError::msg(format!("Не удалось проверить файл «{name}». Повторите сверку."))),
        }
    }
    if !o.ok && p.differ.is_empty() && p.upload.is_empty() && p.download.is_empty() {
        return Err(SyncError::from_output(&o));
    }
    Ok(p)
}

#[derive(Serialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FolderReport {
    pub conflicts: Vec<String>,
}

/// Синхронизировать папку. resync — первая синхронизация или восстановление после сбоя
/// (объединяет обе стороны, ничего не удаляя); force — пропустить стоп-кран (пользователь подтвердил удаление).
pub fn folder_sync(r: &Rclone, def: &FolderDef, path: &Path, workdir: &Path, resync: bool, force: bool) -> Result<FolderReport, SyncError> {
    if !path.is_dir() {
        return Err(SyncError::msg(format!("папки нет: {}", path.display())));
    }
    if resync {
        // Между пробным прогоном и подтверждением файлы могли измениться.
        // Та же защита действует при восстановлении и прямом вызове команды.
        let preview = folder_preview(r, def, path)?;
        if !preview.differ.is_empty() || (preview.backup && !preview.download.is_empty()) {
            return Err(SyncError {
                kind: "needs-resync".into(), code: "folder-differences".into(),
                message: "Обнаружены разные версии или файлы только в резервной копии. Проверьте пробный прогон. Файлы оставлены на месте.".into(),
            });
        }
    }
    fs::create_dir_all(workdir).map_err(|e| SyncError::msg(e.to_string()))?;
    let remote = remote_of(def);
    let local = path.to_string_lossy().to_string();
    let wd = workdir.to_string_lossy().to_string();
    let mut args: Vec<String> = if def.mode == "backup" {
        let mut a = vec!["sync".to_string(), local, remote.clone()];
        if !force {
            // В отличие от bisync, sync принимает количество, а не процент.
            let mut size = vec!["size".to_string(), remote, "--json".into()];
            size.extend(filter_args(def));
            let out = r.run(&size.iter().map(String::as_str).collect::<Vec<_>>(), None);
            if !out.ok { return Err(SyncError::from_output(&out)); }
            let count = serde_json::from_slice::<Value>(&out.stdout).ok()
                .and_then(|v| v["count"].as_u64()).ok_or_else(|| SyncError::msg("Не удалось проверить число файлов на Drive"))?;
            a.extend(["--max-delete".into(), (count / 2).to_string()]);
        }
        a
    } else {
        let mk = r.run(&["mkdir", &remote], None);
        if !mk.ok {
            return Err(SyncError::from_output(&mk));
        }
        let mut a: Vec<String> = vec![
            "bisync".into(), local, remote, "--workdir".into(), wd,
            "--compare".into(), "size,modtime".into(), "--create-empty-src-dirs".into(),
            "--resilient".into(), "--recover".into(),
            "--conflict-resolve".into(), "none".into(), "--conflict-loser".into(), "num".into(), "--conflict-suffix".into(), "sync-conflict".into(),
            "--max-delete".into(), "50".into(),
        ];
        if resync {
            a.push("--resync".into());
            a.push("--resync-mode".into());
            a.push("newer".into());
        }
        if force {
            a.push("--force".into());
        }
        a
    };
    args.extend(filter_args(def));
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    let o = r.run(&argv, None);
    if !o.ok {
        return Err(SyncError::from_output(&o));
    }
    Ok(FolderReport { conflicts: find_conflicts(path) })
}

/// Файлы-конфликты в папке: «заметка.md.sync-conflict1» и т. п. (пути относительно папки, через «/»)
pub fn find_conflicts(root: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(rd) = fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() {
                stack.push(p);
            } else if e.file_name().to_string_lossy().contains(".sync-conflict") {
                if let Ok(rel) = p.strip_prefix(root) {
                    out.push(rel.to_string_lossy().replace('\\', "/"));
                }
            }
        }
    }
    out.sort();
    out
}

/// Исходное имя для файла-конфликта: «a.md.sync-conflict2» → «a.md»
pub fn conflict_original(rel: &str) -> Option<String> {
    let i = rel.rfind(".sync-conflict")?;
    let tail = &rel[i + ".sync-conflict".len()..];
    if tail.chars().all(|c| c.is_ascii_digit()) {
        Some(rel[..i].to_string())
    } else {
        None
    }
}

/// Оставить выбранную версию: она получает исходное имя, остальные копии этого файла удаляются.
pub fn resolve_conflict(root: &Path, keep_rel: &str) -> Result<String, String> {
    let original = conflict_original(keep_rel).ok_or("это не файл-конфликт")?;
    let safe = |rel: &str| -> Result<PathBuf, String> {
        let p = Path::new(rel);
        if p.components().all(|c| matches!(c, std::path::Component::Normal(_))) { Ok(root.join(p)) } else { Err("недопустимый путь".into()) }
    };
    let keep = safe(keep_rel)?;
    for other in find_conflicts(root) {
        if other != keep_rel && conflict_original(&other).as_deref() == Some(original.as_str()) {
            fs::remove_file(safe(&other)?).map_err(|e| e.to_string())?;
        }
    }
    fs::rename(&keep, safe(&original)?).map_err(|e| e.to_string())?;
    Ok(original)
}

#[cfg(test)]
mod tests {
    #[test]
    fn rebuild_checks_confirmed_revisions_not_reserved_numbers() {
        let mut local = State::for_restore("pc");
        local.seq = 10;
        let mut first_return = State::for_restore("phone");
        first_return.retain_sequences(&local);
        let mut second_return = local.clone();
        second_return.seq = 2;
        second_return.retain_sequences(&first_return);
        assert_eq!(second_return.seq, 10);
        let mut cloud = State::for_restore("phone");
        let k = id_of("knowledge", "notes/1");
        local.versions.insert(k.clone(), (2, "pc".into()));
        cloud.versions.insert(k.clone(), (1, "pc".into()));
        assert!(cloud.check_against(&local).is_err());
        cloud.versions.insert(k.clone(), (2, "pc".into()));
        assert!(cloud.check_against(&local).is_ok());
        local.seen.insert("other".into(), 5);
        assert!(cloud.check_against(&local).is_err());
        cloud.seen.insert("other".into(), 7);
        assert!(cloud.check_against(&local).is_ok());
    }

    use super::*;
    use crate::rclone::Target;

    #[test]
    fn dates() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(20_412), (2025, 11, 20));
        assert_eq!(today().len(), 10);
    }

    #[test]
    fn conflict_names() {
        assert_eq!(conflict_original("a/b.md.sync-conflict2").as_deref(), Some("a/b.md"));
        assert_eq!(conflict_original("b.md"), None);
        assert_eq!(conflict_original("x.sync-conflictZ"), None);
    }

    #[test]
    fn resolve_keeps_chosen() {
        let d = tempfile::tempdir().unwrap();
        fs::write(d.path().join("n.md.sync-conflict1"), "ПК").unwrap();
        fs::write(d.path().join("n.md.sync-conflict2"), "телефон").unwrap();
        assert_eq!(find_conflicts(d.path()).len(), 2);
        resolve_conflict(d.path(), "n.md.sync-conflict2").unwrap();
        assert_eq!(fs::read_to_string(d.path().join("n.md")).unwrap(), "телефон");
        assert!(find_conflicts(d.path()).is_empty());
        assert!(resolve_conflict(d.path(), "../x.sync-conflict1").is_err());
    }

    /* Сквозные проверки с настоящим rclone и папкой вместо Drive. Запускаются, если задан HUB_RCLONE. */

    struct Dev {
        store: Store,
        st: State,
        _dir: tempfile::TempDir,
    }

    fn dev(name: &str, key: &DataKey) -> Dev {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().join("data"));
        store.set_key(Some(key.clone()));
        let st = State { device: name.into(), ..Default::default() };
        st.attach(&store);
        Dev { store, st, _dir: dir }
    }

    fn rc(drive: &Path, key: &DataKey) -> Option<Rclone> {
        std::env::var("HUB_RCLONE").ok()?;
        let t = Target { kind: "local".into(), path: drive.to_string_lossy().to_string(), ..Default::default() };
        Some(Rclone::with_crypt(&t, key).unwrap())
    }

    #[test]
    fn late_segment_survives_restart_and_old_cursors_are_rechecked() {
        let drive = tempfile::tempdir().unwrap();
        let key = DataKey::random();
        let Some(r) = rc(drive.path(), &key) else { return };
        let mut pc = dev("pc", &key);
        let mut phone = dev("phone", &key);
        for id in ["first", "second"] {
            pc.store.set_json("calendar", id, &json!(id)).unwrap();
            sync_hub(&pc.store, &r, &mut pc.st).unwrap();
        }
        let src = crypt("hub/changes-pc/00000001.json");
        let hold = crypt("hold");
        assert!(r.run(&["moveto", &src, &hold], None).ok);
        assert_eq!(sync_hub(&phone.store, &r, &mut phone.st).unwrap().applied, 1);
        assert_eq!(phone.st.seen["pc"], 2);
        assert_eq!(sync_hub(&phone.store, &r, &mut phone.st).unwrap().journals_found, Some(0));
        let path = phone._dir.path().join("state.json");
        checkpoint(&phone.store, &phone.st, &path, &key).unwrap();
        phone.st = load_sealed(&path, &key).unwrap();
        phone.st.attach(&phone.store);
        let mut previous = serde_json::to_value(&phone.st).unwrap();
        previous.as_object_mut().unwrap().remove("confirmed");
        assert!(r.run(&["moveto", &hold, &src], None).ok);
        let received = sync_hub(&phone.store, &r, &mut phone.st).unwrap();
        assert_eq!(received.journals_found, Some(1));
        assert_eq!(received.applied, 1);
        assert_eq!(phone.st.seen["pc"], 2);
        assert_eq!(phone.st.confirmed["pc"], BTreeMap::from([(1, 2)]));
        assert_eq!(phone.store.get_json("calendar", "first").unwrap(), Some(json!("first")));
        let mut old = dev("old", &key);
        old.st = serde_json::from_value(previous).unwrap();
        old.store.set_json_quiet("calendar", "second", &json!("second")).unwrap();
        old.st.attach(&old.store);
        assert_eq!(sync_hub(&old.store, &r, &mut old.st).unwrap().applied, 1);
        assert_eq!(sync_hub(&old.store, &r, &mut old.st).unwrap().journals_found, Some(0));
    }

    #[test]
    fn concurrent_blobs_are_resolved_before_success_is_reported() {
        let drive = tempfile::tempdir().unwrap();
        let key = DataKey::random();
        let Some(r) = rc(drive.path(), &key) else { return };
        let mut pc = dev("pc", &key);
        let mut phone = dev("phone", &key);
        pc.store.set_blob("books", "cover", "text/plain", b"first").unwrap();
        phone.store.set_blob("books", "cover", "text/plain", b"second").unwrap();
        sync_hub(&pc.store, &r, &mut pc.st).unwrap();
        let report = sync_hub(&phone.store, &r, &mut phone.st).unwrap();
        assert_eq!(report.conflicts, 1);
        assert_eq!(report.journals_found, Some(1));
        assert_eq!(report.journals_downloaded, 1);
        assert_eq!(report.journals_applied, 1);
        assert_eq!(sync_hub(&phone.store, &r, &mut phone.st).unwrap().journals_found, Some(0));
    }

    #[test]
    fn switching_to_empty_target_resends_files_and_received_records() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let key = DataKey::random();
        let Some(first) = rc(a.path(), &key) else { return };
        let second = rc(b.path(), &key).unwrap();
        let mut pc = dev("pc", &key);
        let mut phone = dev("phone", &key);
        pc.store.set_json("calendar", "old", &json!("original")).unwrap();
        pc.store.set_blob("books", "file", "text/plain", b"file").unwrap();
        pc.store.set_json("hub", "settings-local", &json!("private")).unwrap();
        bootstrap(&pc.store, &mut pc.st).unwrap();
        sync_hub(&pc.store, &first, &mut pc.st).unwrap();
        phone.store.set_json("knowledge", "notes/1", &json!("remote")).unwrap();
        sync_hub(&phone.store, &first, &mut phone.st).unwrap();
        sync_hub(&pc.store, &first, &mut pc.st).unwrap();
        assert!(!pc.st.blobs.is_empty());
        assert!(pc.st.dirty.is_empty());
        prepare_empty_target(&pc.store, &mut pc.st).unwrap();
        assert!(!pc.st.bootstrapped);
        assert!(pc.st.blobs.is_empty());
        assert!(pc.st.peers.is_empty());
        bootstrap(&pc.store, &mut pc.st).unwrap();
        assert_eq!(sync_hub(&pc.store, &second, &mut pc.st).unwrap().pushed, 3);
        assert_eq!(sync_hub(&pc.store, &second, &mut pc.st).unwrap().pushed, 0);
        let mut other = dev("tablet", &key);
        sync_hub(&other.store, &second, &mut other.st).unwrap();
        assert_eq!(other.store.get_json("calendar", "old").unwrap(), Some(json!("original")));
        assert_eq!(other.store.get_blob("books", "file").unwrap().unwrap(), b"file");
        assert_eq!(other.store.get_json("knowledge", "notes/1").unwrap(), Some(json!("remote")));
        assert!(other.store.get_json("hub", "settings-local").unwrap().is_none());
    }

    #[test]
    fn downloads_unrelated_changes_when_phone_cannot_send() {
        let drive = tempfile::tempdir().unwrap();
        let key = DataKey::random();
        let Some(r) = rc(drive.path(), &key) else { return };
        let mut pc = dev("pc", &key);
        let mut phone = dev("phone", &key);
        pc.store.set_json("nine-lists", "records/edit", &json!("ПК")).unwrap();
        pc.store.set_json("nine-lists", "records/new", &json!("новая запись")).unwrap();
        sync_hub(&pc.store, &r, &mut pc.st).unwrap();
        phone.store.set_json("nine-lists", "records/edit", &json!("телефон")).unwrap();

        let mut report = Report::default();
        let error = exchange(&phone.store, &r, &mut phone.st, &mut report, |step, _, _| {
            if matches!(step, ExchangeStep::ReserveSequence) { return Err(SyncError::msg("отправка недоступна")); }
            Ok(())
        }).unwrap_err();
        assert_eq!(error.message, "отправка недоступна");
        assert_eq!(report.applied, 1);
        assert_eq!(report.received, 2);
        assert_eq!(phone.st.last_downloaded.unwrap().count, 2);
        assert_eq!(phone.st.peers["pc"].received_seq, 1);
        assert_eq!(phone.st.peers["pc"].applied_seq, 0);
        assert_eq!(phone.st.last_received.as_ref().unwrap().count, 1);
        assert!(phone.st.dirty.contains_key(&id_of("nine-lists", "records/edit")));
        assert!(!phone.st.seen.contains_key("pc"));
        assert_eq!(phone.store.get_json("nine-lists", "records/edit").unwrap(), Some(json!("телефон")));
        assert_eq!(phone.store.get_json("nine-lists", "records/new").unwrap(), Some(json!("новая запись")));

        let retry = sync_hub(&phone.store, &r, &mut phone.st).unwrap();
        assert_eq!(retry.pushed, 1);
        assert_eq!(retry.conflicts, 1);
        assert_eq!(phone.st.seen["pc"], pc.st.seq);
        assert_eq!(phone.st.peers["pc"].applied_seq, pc.st.seq);
        assert!(phone.st.dirty.is_empty());
    }

    #[test]
    fn unreadable_journal_does_not_block_another_device() {
        let drive = tempfile::tempdir().unwrap();
        let key = DataKey::random();
        let Some(r) = rc(drive.path(), &key) else { return };
        let bad = r.run(&["rcat", &crypt("hub/changes-bad/00000001.json")], Some(b"broken"));
        assert!(bad.ok, "{}", bad.err());
        let mut pc = dev("pc", &key);
        pc.store.set_json("hub", "inbox/new", &json!("мысль с ПК")).unwrap();
        assert!(sync_hub(&pc.store, &r, &mut pc.st).is_err());
        let mut phone = dev("phone", &key);
        let error = sync_hub(&phone.store, &r, &mut phone.st).unwrap_err();
        assert!(error.message.contains("Журнал bad/1 не читается"));
        assert!(!phone.st.seen.contains_key("bad"));
        assert_eq!(phone.st.seen["pc"], 1);
        assert_eq!(phone.store.get_json("hub", "inbox/new").unwrap(), Some(json!("мысль с ПК")));
    }

    #[test]
    fn incomplete_operation_is_not_acknowledged_as_applied() {
        let drive = tempfile::tempdir().unwrap();
        let key = DataKey::random();
        let Some(r) = rc(drive.path(), &key) else { return };
        let path = crypt("hub/changes-pc/00000001.json");
        let bad = br#"{"v":1,"dev":"pc","seq":1,"ops":[{"ns":"hub","key":"inbox/new","ts":1,"dev":"pc"}]}"#;
        assert!(r.run(&["rcat", &path], Some(bad)).ok);
        let mut phone = dev("phone", &key);
        assert!(sync_hub(&phone.store, &r, &mut phone.st).is_err());
        assert!(!phone.st.seen.contains_key("pc"));
        assert!(phone.st.last_received.is_none());
        let corrected = br#"{"v":1,"dev":"pc","seq":1,"ops":[{"ns":"hub","key":"inbox/new","ts":1,"dev":"pc","json":null}]}"#;
        assert!(r.run(&["rcat", &path], Some(corrected)).ok);
        assert_eq!(sync_hub(&phone.store, &r, &mut phone.st).unwrap().applied, 1);
        assert_eq!(phone.st.seen["pc"], 1);
        assert_eq!(phone.store.get_json("hub", "inbox/new").unwrap(), Some(Value::Null));
    }

    #[test]
    fn publishes_latest_records_while_an_older_attachment_is_missing() {
        let drive = tempfile::tempdir().unwrap();
        let key = DataKey::random();
        let Some(r) = rc(drive.path(), &key) else { return };
        let changes = |seq, ops| serde_json::to_vec(&json!({"v":1, "dev":"pc", "seq":seq, "ops":ops})).unwrap();
        let old = changes(1, json!([
            {"ns":"hub", "key":"inbox/processed", "ts":1, "dev":"pc", "json":{"text":"старая мысль"}},
            {"ns":"books", "key":"covers/missing", "ts":2, "dev":"pc", "blob":"0".repeat(64)}
        ]));
        let latest = changes(2, json!([
            {"ns":"hub", "key":"inbox/processed", "ts":3, "dev":"pc", "del":true},
            {"ns":"knowledge", "key":"notes/new", "ts":4, "dev":"pc", "json":"заметка"},
            {"ns":"books", "key":"books/new", "ts":5, "dev":"pc", "json":"книга"},
            {"ns":"chronos", "key":"records/r-current", "ts":6, "dev":"pc", "json":"таймер"}
        ]));
        for (seq, content) in [(1, old), (2, latest)] {
            assert!(r.run(&["rcat", &crypt(&format!("hub/changes-pc/{seq:08}.json"))], Some(&content)).ok);
        }
        let mut phone = dev("phone", &key);
        let mut report = Report::default();
        let mut notified_before_attachment = false;
        let result = exchange(&phone.store, &r, &mut phone.st, &mut report, |step, _, report| {
            if matches!(step, ExchangeStep::Downloading) {
                assert_eq!(phone.store.get_json("hub", "inbox/processed").unwrap(), None);
                if report.attachment.is_some() {
                    notified_before_attachment = report.changed.contains("books")
                        && report.changed.contains("chronos") && report.changed.contains("knowledge");
                }
            }
            Ok(())
        });
        assert!(result.is_err());
        assert!(notified_before_attachment);
        assert_eq!(report.journals_found, Some(2));
        assert_eq!(report.journals_downloaded, 2);
        assert_eq!(report.journals_applied, 1);
        assert_eq!(report.applied, 4);
        assert!(!phone.st.seen.contains_key("pc"));
        assert_eq!(phone.st.applied_ahead["pc"], BTreeSet::from([2]));

        assert!(r.run(&["rcat", &crypt("hub/changes-pc/00000001.json")], Some(&changes(1, json!([])))).ok);
        let next = sync_hub(&phone.store, &r, &mut phone.st).unwrap();
        assert_eq!(next.journals_found, Some(1));
        assert_eq!(phone.st.seen["pc"], 2);
    }

    #[test]
    fn custom_themes_and_local_selection_are_not_uploaded() {
        let drive = tempfile::tempdir().unwrap();
        let key = DataKey::random();
        let Some(r) = rc(drive.path(), &key) else { return };
        let mut pc = dev("pc", &key);
        let mut phone = dev("phone", &key);
        pc.store.set_json("hub", "settings-local", &json!({"theme":"custom"})).unwrap();
        pc.store.set_json("hub", "themes/custom", &json!({"name":"Локальная тема"})).unwrap();
        pc.store.set_blob("hub", "themes/custom/photo", "image/png", b"test").unwrap();
        pc.store.set_json("hub", "settings", &json!({"name":"Алекс"})).unwrap();
        bootstrap(&pc.store, &mut pc.st).unwrap();
        assert_eq!(sync_hub(&pc.store, &r, &mut pc.st).unwrap().pushed, 1);
        sync_hub(&phone.store, &r, &mut phone.st).unwrap();
        let records = phone.store.dump("hub").unwrap();
        assert_eq!(records.json.keys().collect::<Vec<_>>(), ["settings"]);
        assert!(records.blobs.is_empty());
    }

    #[test]
    fn fetches_multiple_journals_at_once_and_skips_superseded_versions() {
        let drive = tempfile::tempdir().unwrap();
        let key = DataKey::random();
        let Some(r) = rc(drive.path(), &key) else { return };
        let mut pc = dev("pc", &key);
        for value in [1, 2] {
            pc.store.set_json("hub", "inbox/update", &json!(value)).unwrap();
            sync_hub(&pc.store, &r, &mut pc.st).unwrap();
        }
        let mut tablet = dev("tablet", &key);
        tablet.store.set_json("hub", "inbox/other", &json!(3)).unwrap();
        sync_hub(&tablet.store, &r, &mut tablet.st).unwrap();
        let requested = [
            PendingSegment { dev: "tablet", seq: 1, size: 0 },
            PendingSegment { dev: "pc", seq: 2, size: 0 },
            PendingSegment { dev: "pc", seq: 1, size: 0 },
        ];
        let batch = fetch_segments(&r, &requested);
        assert_eq!(batch.keys().copied().collect::<Vec<_>>(), [("pc", 1), ("pc", 2), ("tablet", 1)]);
        let mut phone = dev("phone", &key);
        assert_eq!(sync_hub(&phone.store, &r, &mut phone.st).unwrap().applied, 2);
        assert_eq!(phone.store.get_json("hub", "inbox/update").unwrap(), Some(json!(2)));
        assert_eq!(phone.store.get_json("hub", "inbox/other").unwrap(), Some(json!(3)));
        assert_eq!(phone.st.seen["pc"], 2);
        assert_eq!(phone.st.seen["tablet"], 1);
        assert_eq!(sync_hub(&phone.store, &r, &mut phone.st).unwrap().applied, 0);
    }

    #[test]
    fn chronos_syncs_timer_and_updates_the_same_record() {
        let drive = tempfile::tempdir().unwrap();
        let key = DataKey::random();
        let Some(r) = rc(drive.path(), &key) else { eprintln!("HUB_RCLONE не задан — пропуск"); return };
        let mut pc = dev("pc", &key);
        let mut phone = dev("phone", &key);
        let record_key = "records/r-reading";
        let live = json!({"id": "reading", "name": "Чтение", "startedAt": 1_798_000_000_000u64, "endedAt": null});
        pc.store.set_json("chronos", record_key, &live).unwrap();
        bootstrap(&pc.store, &mut pc.st).unwrap();
        sync_hub(&pc.store, &r, &mut pc.st).unwrap();
        phone.st.bootstrapped = true;
        let received = sync_hub(&phone.store, &r, &mut phone.st).unwrap();
        assert_eq!(received.changed_keys["chronos"], BTreeSet::from([record_key.to_owned()]));
        assert_eq!(phone.store.get_json("chronos", record_key).unwrap(), Some(live.clone()));

        let mut closed = live;
        closed["endedAt"] = json!(1_798_000_060_000u64);
        phone.store.set_json("chronos", record_key, &closed).unwrap();
        sync_hub(&phone.store, &r, &mut phone.st).unwrap();
        let received = sync_hub(&pc.store, &r, &mut pc.st).unwrap();
        assert_eq!(received.changed_keys["chronos"], BTreeSet::from([record_key.to_owned()]));
        let journal = pc.store.dump("chronos").unwrap();
        assert_eq!(journal.json.len(), 1);
        assert_eq!(journal.json[record_key], closed);

        pc.store.remove("chronos", record_key).unwrap();
        sync_hub(&pc.store, &r, &mut pc.st).unwrap();
        let received = sync_hub(&phone.store, &r, &mut phone.st).unwrap();
        assert_eq!(received.changed_keys["chronos"], BTreeSet::from([record_key.to_owned()]));
        assert!(phone.store.dump("chronos").unwrap().json.is_empty());
    }

    #[test]
    fn two_devices_merge_and_conflicts() {
        let drive = tempfile::tempdir().unwrap();
        let key = DataKey::random();
        let Some(r) = rc(drive.path(), &key) else { eprintln!("HUB_RCLONE не задан — пропуск"); return };
        let mut pc = dev("pc-1", &key);
        let mut ph = dev("phone-1", &key);

        // ПК: данные этапа 1 уходят целиком
        pc.store.set_json("hub", "inbox/a", &json!({"text": "мысль с ПК"})).unwrap();
        pc.store.set_json("repetition", "localstorage/tb-records", &json!([{"title": "Кант"}])).unwrap();
        pc.store.set_blob("repetition", "indexeddb/media/files_blobs/s1/blob", "video/mp4", &[0u8, 1, 2, 250, 251]).unwrap();
        bootstrap(&pc.store, &mut pc.st).unwrap();
        let rep = sync_hub(&pc.store, &r, &mut pc.st).unwrap();
        assert_eq!(rep.pushed, 3);
        assert!(!fs::read_dir(drive.path().join("crypt")).unwrap().flatten().any(|e| e.file_name().to_string_lossy().contains("hub")), "имена на Drive зашифрованы");

        // телефон получает всё, включая двоичное
        ph.st.bootstrapped = true;
        let rep = sync_hub(&ph.store, &r, &mut ph.st).unwrap();
        assert_eq!(rep.applied, 3);
        assert!(rep.changed.contains("repetition"));
        assert_eq!(ph.store.get_json("hub", "inbox/a").unwrap(), Some(json!({"text": "мысль с ПК"})));
        assert_eq!(ph.store.get_blob("repetition", "indexeddb/media/files_blobs/s1/blob").unwrap().unwrap(), vec![0u8, 1, 2, 250, 251]);

        // разные ключи на разных устройствах — сливаются; удаление доходит
        ph.store.set_json("hub", "inbox/b", &json!({"text": "мысль с телефона"})).unwrap();
        pc.store.remove("hub", "inbox/a").unwrap();
        sync_hub(&ph.store, &r, &mut ph.st).unwrap();
        sync_hub(&pc.store, &r, &mut pc.st).unwrap();
        sync_hub(&ph.store, &r, &mut ph.st).unwrap();
        assert!(pc.store.get_json("hub", "inbox/b").unwrap().is_some());
        assert!(ph.store.get_json("hub", "inbox/a").unwrap().is_none());

        // один ключ на обоих: побеждает более поздняя правка, другая — в конфликтах
        pc.store.set_json("repetition", "localstorage/tb-records", &json!([{"title": "Кант"}, {"title": "с ПК"}])).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));
        ph.store.set_json("repetition", "localstorage/tb-records", &json!([{"title": "Кант"}, {"title": "с телефона"}])).unwrap();
        sync_hub(&pc.store, &r, &mut pc.st).unwrap();
        let rep = sync_hub(&ph.store, &r, &mut ph.st).unwrap();
        assert_eq!(rep.conflicts, 1, "на телефоне пришла старая версия ПК — она сохранена");
        sync_hub(&pc.store, &r, &mut pc.st).unwrap();
        let want = json!([{"title": "Кант"}, {"title": "с телефона"}]);
        assert_eq!(pc.store.get_json("repetition", "localstorage/tb-records").unwrap(), Some(want.clone()));
        assert_eq!(ph.store.get_json("repetition", "localstorage/tb-records").unwrap(), Some(want.clone()));
        let conflicts: Vec<_> = pc.store.dump("hub").unwrap().json.into_iter().filter(|(k, _)| k.starts_with("conflicts/")).collect();
        assert_eq!(conflicts.len(), 1, "конфликт виден и на ПК");
        assert_eq!(conflicts[0].1["variants"][0]["json"], json!([{"title": "Кант"}, {"title": "с ПК"}]));
        assert_eq!(conflicts[0].1["variants"][1]["json"], want);

        // Сводки «Сегодня» вычисляются на каждом устройстве из его данных.
        let card = "cards/repetition";
        pc.store.set_json("hub", card, &json!({"main": "сводка ПК"})).unwrap();
        ph.store.set_json("hub", card, &json!({"main": "сводка телефона"})).unwrap();
        pc.st.dirty.insert(id_of("hub", card), 1); // незавершённая отправка из прежней версии
        assert_eq!(sync_hub(&pc.store, &r, &mut pc.st).unwrap().pushed, 0);
        assert_eq!(sync_hub(&ph.store, &r, &mut ph.st).unwrap().conflicts, 0);
        assert_eq!(ph.store.get_json("hub", card).unwrap(), Some(json!({"main": "сводка телефона"})));

        // ничего нового — ничего не отправляется
        let rep = sync_hub(&pc.store, &r, &mut pc.st).unwrap();
        assert_eq!((rep.pushed, rep.applied), (0, 0));

        assert!(snapshot(&r, &mut pc.st, "folder-test", "hub").unwrap());
        assert!(!snapshot(&r, &mut pc.st, "folder-test", "hub").unwrap());
        let o = r.run(&["lsf", "--dirs-only", &crypt("snapshots/folder-test/")], None);
        assert_eq!(o.text().trim(), format!("{}/", today()));
    }

    #[test]
    fn hub_archive_reuses_files_and_keeps_old_daily_snapshots() {
        let drive = tempfile::tempdir().unwrap();
        let key = DataKey::random();
        let Some(r) = rc(drive.path(), &key) else { return };
        let mut pc = dev("pc", &key);
        let mut phone = dev("phone", &key);
        let payload = vec![b'a'; 2 * 1024 * 1024];
        pc.store.set_blob("repetition", "attachments/first", "text/plain", &payload).unwrap();
        sync_hub(&pc.store, &r, &mut pc.st).unwrap();
        assert!(snapshot(&r, &mut pc.st, "hub", "hub").unwrap());
        assert!(archive_hub(&r, &mut pc.st).unwrap(), "переход в тот же день после старого снимка");
        assert!(!archive_hub(&r, &mut pc.st).unwrap());

        let list = || {
            let listing = r.run(&["lsf", "--recursive", "--files-only", &crypt("snapshots/hub/archive")], None);
            assert!(listing.ok, "{}", listing.err());
            listing.text().lines().map(str::to_owned).collect::<BTreeSet<_>>()
        };
        let first = list();
        assert_eq!(first.len(), 2, "в архиве журнал и бинарное вложение");

        // Другой компьютер передаёт те же байты под новым ключом. В хранилище общий хеш.
        phone.store.set_blob("repetition", "attachments/second", "text/plain", &payload).unwrap();
        sync_hub(&phone.store, &r, &mut phone.st).unwrap();
        assert!(archive_hub(&r, &mut phone.st).unwrap());
        let second = list();
        assert!(first.is_subset(&second));
        assert_eq!(second.len(), first.len() + 1, "добавился только новый сегмент журнала");
        assert_eq!(second.iter().filter(|name| name.starts_with("blobs/")).count(), 1);
        let dirs = r.run(&["lsf", "--dirs-only", &crypt("snapshots/hub")], None);
        assert!(dirs.ok, "{}", dirs.err());
        assert!(dirs.text().lines().any(|name| name == format!("{}/", today())), "старый снимок остался");
    }

    #[test]
    fn both_devices_upload_before_reading_then_resolve() {
        let drive = tempfile::tempdir().unwrap();
        let key = DataKey::random();
        let Some(r) = rc(drive.path(), &key) else { return };
        let mut pc = dev("pc", &key);
        let mut phone = dev("phone", &key);
        let ns = "repetition";
        let card_a = "localstorage/tb-record/r-a";
        let card_b = "localstorage/tb-record/r-b";
        let same = "localstorage/tb-record/r-same";
        let conflict = conflict_key(&id_of(ns, same));

        pc.store.set_json(ns, same, &json!({"record": {"title": "До правок"}})).unwrap();
        sync_hub(&pc.store, &r, &mut pc.st).unwrap();
        sync_hub(&phone.store, &r, &mut phone.st).unwrap();
        pc.store.set_json(ns, card_a, &json!({"record": {"title": "ПК"}})).unwrap();
        phone.store.set_json(ns, card_b, &json!({"record": {"title": "Телефон"}})).unwrap();
        pc.store.set_json(ns, same, &Value::Null).unwrap();
        phone.store.remove(ns, same).unwrap();

        for device in [&mut pc, &mut phone] {
            let mut report = Report::default();
            let err = exchange(&device.store, &r, &mut device.st, &mut report, |step, st, _| match step {
                ExchangeStep::ReserveSequence => checkpoint(&device.store, st, &device._dir.path().join("state.json"), &key).map_err(SyncError::msg),
                ExchangeStep::Receiving => Err(SyncError::msg("получение ещё не началось")),
                ExchangeStep::Sending | ExchangeStep::Downloading => Ok(()),
            }).unwrap_err();
            assert_eq!(err.message, "получение ещё не началось");
            assert_eq!(report.pushed, 2);
            assert!(device.st.dirty.is_empty());
        }

        for device in [&mut pc, &mut phone] {
            assert_eq!(sync_hub(&device.store, &r, &mut device.st).unwrap().conflicts, 1);
            assert!(device.store.get_json(ns, card_a).unwrap().is_some());
            assert!(device.store.get_json(ns, card_b).unwrap().is_some());
        }
        let available = pc.store.get_json("hub", &conflict).unwrap().unwrap();
        assert_eq!(phone.store.get_json("hub", &conflict).unwrap(), Some(available.clone()));
        let versions = available["variants"].as_array().unwrap();
        assert!(versions.iter().any(|v| v.get("json") == Some(&Value::Null)));
        assert!(versions.iter().any(|v| v["del"] == true));

        let state_path = pc._dir.path().join("state.json");
        checkpoint(&pc.store, &pc.st, &state_path, &key).unwrap();
        pc.st = load_sealed(&state_path, &key).unwrap();
        pc.st.attach(&pc.store);
        let basis = serde_json::from_value(available["basis"].clone()).unwrap();
        pc.store.set_json_from(ns, same, &Value::Null, Some(basis)).unwrap();
        sync_hub(&pc.store, &r, &mut pc.st).unwrap();
        sync_hub(&phone.store, &r, &mut phone.st).unwrap();
        phone.st.seen.clear(); // Повторное чтение прежних операций после выбора.
        phone.st.confirmed.clear();
        sync_hub(&phone.store, &r, &mut phone.st).unwrap();
        for device in [&pc, &phone] {
            assert_eq!(device.store.get_json(ns, same).unwrap(), Some(Value::Null));
            assert_eq!(device.store.get_json("hub", &conflict).unwrap(), None);
        }
    }

    #[test]
    fn stale_editor_preserves_received_value() {
        let drive = tempfile::tempdir().unwrap();
        let key = DataKey::random();
        let Some(r) = rc(drive.path(), &key) else { return };
        let mut pc = dev("pc", &key);
        let mut phone = dev("phone", &key);
        let (ns, name) = ("calendar", "events/lesson");
        pc.store.set_json(ns, name, &json!("первая версия")).unwrap();
        sync_hub(&pc.store, &r, &mut pc.st).unwrap();
        sync_hub(&phone.store, &r, &mut phone.st).unwrap();
        let basis = phone.store.dump(ns).unwrap().basis.remove(name).unwrap();
        pc.store.set_json(ns, name, &json!("правка ПК")).unwrap();
        sync_hub(&pc.store, &r, &mut pc.st).unwrap();
        assert_eq!(sync_hub(&phone.store, &r, &mut phone.st).unwrap().conflicts, 0);

        phone.store.set_json_from(ns, name, &json!("правка открытой формы"), Some(basis)).unwrap();
        sync_hub(&phone.store, &r, &mut phone.st).unwrap();
        sync_hub(&pc.store, &r, &mut pc.st).unwrap();
        let conflict = conflict_key(&id_of(ns, name));
        let own = phone.store.get_json("hub", &conflict).unwrap().unwrap();
        assert_eq!(pc.store.get_json("hub", &conflict).unwrap(), Some(own.clone()));
        assert_eq!(own["variants"][0]["json"], "правка ПК");
        assert_eq!(own["variants"][1]["json"], "правка открытой формы");
    }

    #[test]
    fn pending_edits_and_sequence_survive_restart() {
        let root = tempfile::tempdir().unwrap();
        let drive = tempfile::tempdir().unwrap();
        let key = DataKey::random();
        let Some(rclone) = rc(drive.path(), &key) else { return };
        let data = root.path().join("data");
        let outbox = root.path().join("outbox");
        let state_path = root.path().join("state.json");
        let first = Store::with_outbox(data.clone(), outbox.clone());
        first.set_key(Some(key.clone()));
        let initial = State { device: "phone".into(), bootstrapped: true, ..Default::default() };
        checkpoint(&first, &initial, &state_path, &key).unwrap();
        first.set_json("hub", "inbox/retained", &json!({"text": "до перезапуска"})).unwrap();
        let marker = fs::read_dir(&outbox).unwrap().next().unwrap().unwrap().path();
        assert!(crypto::is_sealed(&fs::read(marker).unwrap()));
        drop(first);

        let resumed = Store::with_outbox(data, outbox);
        resumed.set_key(Some(key.clone()));
        resumed.load_outbox().unwrap();
        assert_eq!(resumed.changes().len(), 1);
        let mut state = load_sealed(&state_path, &key).unwrap();
        let mut report = Report::default();
        let interrupted = exchange(&resumed, &rclone, &mut state, &mut report, |step, st, _| {
            if matches!(step, ExchangeStep::Receiving | ExchangeStep::ReserveSequence) {
                checkpoint(&resumed, st, &state_path, &key).map_err(SyncError::msg)?;
            }
            if matches!(step, ExchangeStep::ReserveSequence) {
                return Err(SyncError::msg("прерывание перед отправкой"));
            }
            Ok(())
        });
        assert!(interrupted.is_err());
        assert_eq!(resumed.changes().len(), 0);
        let mut restored: State = load_sealed(&state_path, &key).unwrap();
        assert_eq!(restored.dirty.len(), 1);
        assert_eq!(restored.seq, 1);
        assert_eq!(sync_hub(&resumed, &rclone, &mut restored).unwrap().pushed, 1);
        assert_eq!(restored.seq, 2);
        assert_eq!(restored.last_sent.unwrap().count, 1);
        let mut receiver = dev("pc", &key);
        assert_eq!(sync_hub(&receiver.store, &rclone, &mut receiver.st).unwrap().applied, 1);
        assert_eq!(receiver.st.last_received.unwrap().count, 1);
        assert_eq!(receiver.store.get_json("hub", "inbox/retained").unwrap(), Some(json!({"text": "до перезапуска"})));
    }

    #[test]
    fn preview_checks_content_and_resync_never_overwrites_different_files() {
        let drive = tempfile::tempdir().unwrap();
        let key = DataKey::random();
        let Some(r) = rc(drive.path(), &key) else { return };
        let local = tempfile::tempdir().unwrap();
        let wd = tempfile::tempdir().unwrap();
        let file = local.path().join("notes.md");
        let def = FolderDef { id: "docs".into(), name: "docs".into(), mode: "two-way".into(), exclude: vec![] };
        fs::write(&file, b"old").unwrap();
        let modified = fs::metadata(&file).unwrap().modified().unwrap();
        folder_sync(&r, &def, local.path(), wd.path(), true, false).unwrap();
        assert_eq!(folder_preview(&r, &def, local.path()).unwrap().same, 1);
        fs::write(&file, b"new").unwrap();
        fs::File::options().write(true).open(&file).unwrap().set_modified(modified).unwrap();
        let preview = folder_preview(&r, &def, local.path()).unwrap();
        assert_eq!(preview.same, 0);
        assert_eq!(preview.differ, ["notes.md"]);
        assert_eq!(folder_sync(&r, &def, local.path(), wd.path(), true, false).unwrap_err().kind, "needs-resync");
        assert_eq!(fs::read(&file).unwrap(), b"new");
        assert_eq!(r.run(&["cat", &crypt("folders/docs/notes.md")], None).stdout, b"old");
    }

    #[test]
    fn backup_uses_file_count_for_delete_limit() {
        let drive = tempfile::tempdir().unwrap();
        let key = DataKey::random();
        let Some(r) = rc(drive.path(), &key) else { return };
        let local = tempfile::tempdir().unwrap();
        let wd = tempfile::tempdir().unwrap();
        let def = FolderDef { id: "backup".into(), name: "copy".into(), mode: "backup".into(), exclude: vec![] };
        fs::write(local.path().join("doc.md"), b"keep").unwrap();
        folder_sync(&r, &def, local.path(), wd.path(), true, false).unwrap();
        fs::remove_file(local.path().join("doc.md")).unwrap();
        assert!(folder_sync(&r, &def, local.path(), wd.path(), true, false).is_err());
        assert_eq!(folder_sync(&r, &def, local.path(), wd.path(), false, false).unwrap_err().kind, "safety-abort");
        assert_eq!(r.run(&["cat", &crypt("folders/backup/doc.md")], None).stdout, b"keep");
    }

    #[test]
    fn folder_two_way_conflict_and_safety() {
        let drive = tempfile::tempdir().unwrap();
        let key = DataKey::random();
        let Some(r) = rc(drive.path(), &key) else { eprintln!("HUB_RCLONE не задан — пропуск"); return };
        let (a, b, wa, wb) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let def = FolderDef { id: folder_id("Obsidian"), name: "Obsidian".into(), mode: "two-way".into(), exclude: vec![".obsidian/workspace*.json".into()] };
        for i in 0..6 {
            fs::write(a.path().join(format!("n{i}.md")), format!("заметка {i}")).unwrap();
        }
        fs::create_dir_all(a.path().join(".obsidian")).unwrap();
        fs::write(a.path().join(".obsidian/workspace.json"), "{}").unwrap();
        write_marker(a.path(), &def).unwrap();

        let p = folder_preview(&r, &def, a.path()).unwrap();
        assert_eq!(p.upload.len(), 7, "6 заметок и .hubsync, workspace исключён: {:?}", p.upload);
        folder_sync(&r, &def, a.path(), wa.path(), true, false).unwrap();
        let p = folder_preview(&r, &def, b.path()).unwrap();
        assert_eq!(p.download.len(), 7);
        folder_sync(&r, &def, b.path(), wb.path(), true, false).unwrap();
        assert_eq!(fs::read_to_string(b.path().join("n3.md")).unwrap(), "заметка 3");
        assert!(read_marker(b.path()).is_some(), "метка переехала вместе с папкой");
        assert!(!b.path().join(".obsidian/workspace.json").exists());

        std::thread::sleep(std::time::Duration::from_millis(1100));
        fs::write(a.path().join("n1.md"), "версия ПК").unwrap();
        fs::write(b.path().join("n1.md"), "версия телефона").unwrap();
        folder_sync(&r, &def, a.path(), wa.path(), false, false).unwrap();
        let rep = folder_sync(&r, &def, b.path(), wb.path(), false, false).unwrap();
        assert_eq!(rep.conflicts.len(), 2, "{:?}", rep.conflicts);
        resolve_conflict(b.path(), "n1.md.sync-conflict2").unwrap();
        assert!(find_conflicts(b.path()).is_empty());

        for i in 0..6 {
            let _ = fs::remove_file(a.path().join(format!("n{i}.md")));
        }
        let e = folder_sync(&r, &def, a.path(), wa.path(), false, false).unwrap_err();
        assert_eq!(e.kind, "safety-abort", "{e:?}");
        folder_sync(&r, &def, a.path(), wa.path(), true, false).unwrap();
        assert!(a.path().join("n3.md").exists(), "resync вернул файлы");
    }
}
