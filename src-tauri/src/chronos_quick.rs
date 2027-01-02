//! Проекция таймера и очередь отдельного окна для работы при запертом Хабе.
use std::collections::BTreeMap;
#[cfg(desktop)]
use std::fs;
#[cfg(desktop)]
use std::path::{Path, PathBuf};
#[cfg(desktop)]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(desktop)]
use std::sync::Mutex;

#[cfg(desktop)]
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
#[cfg(desktop)]
use tauri::{Emitter, Manager, State, WebviewWindow};

use crate::store::{now_ms, Store};
#[cfg(desktop)]
use crate::store::write_atomic;
use crate::sync::Clock;

const APP: &str = "chronos";
const PINS: &str = "settings/pinned";
const PREFIX: &str = "records/r-";
const RESUME_MS: u64 = 6 * 60 * 60 * 1000;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    id: String,
    name: String,
    started_at: u64,
    ended_at: Option<u64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    timer: bool,
    // Время запуска для выбора активного таймера. Начало учёта можно изменить.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    opened_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    book_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    series_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    color: Option<String>,
}

impl Record {
    fn opened_at(&self) -> u64 {
        self.opened_at
            .filter(|at| *at > 0)
            .unwrap_or(self.started_at)
    }
}

fn can_resume(timer: &Timer, now: u64) -> bool {
    timer
        .record
        .ended_at
        .and_then(|end| now.checked_sub(end))
        .is_some_and(|age| age < RESUME_MS)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Timer {
    #[serde(flatten)]
    record: Record,
    preceding_ms: u64,
    earliest_start: u64,
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct QuickView {
    active: Option<Timer>,
    latest: Option<Timer>,
    pins: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Edit {
    value: Value,
    basis: Clock,
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct Local {
    view: QuickView,
    basis: BTreeMap<String, Clock>,
    pending: BTreeMap<String, Edit>,
}

#[cfg(desktop)]
pub struct ChronosQuick {
    file: PathBuf,
    state: Mutex<Option<Local>>,
    dirty: AtomicBool,
}

fn record_key(id: &str) -> String {
    format!("{PREFIX}{id}")
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 90
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
}

fn name(value: String) -> Result<String, String> {
    let value = value.trim();
    if value.is_empty() || value.encode_utf16().count() > 180 {
        return Err("Проверьте название занятия".into());
    }
    Ok(value.into())
}

#[cfg(desktop)]
fn new_id() -> String {
    let mut random = [0; 16];
    rand::rngs::OsRng.fill_bytes(&mut random);
    random.iter().map(|b| format!("{b:02x}")).collect()
}

fn projection(store: &Store) -> Result<Local, String> {
    let now = now_ms();
    let data = store.timer_records(now)?;
    let entries: Vec<Record> = data
        .json
        .iter()
        .filter_map(|(key, value)| {
            let id = key.strip_prefix(PREFIX)?;
            let record: Record = serde_json::from_value(value.clone()).ok()?;
            if id != record.id
                || !valid_id(id)
                || record.started_at == 0
                || record.name.is_empty()
                || record.ended_at.is_some_and(|end| end <= record.started_at)
            {
                return None;
            }
            Some(record)
        })
        .collect();
    let timer = |entry: &Record| {
        let (mut preceding_ms, mut earliest_start) = (0u64, 0u64);
        if let Some(series) = &entry.series_id {
            for part in entries.iter().filter(|part| {
                part.id != entry.id
                    && (&part.id == series || part.series_id.as_ref() == Some(series))
            }) {
                if let Some(end) = part.ended_at {
                    preceding_ms = preceding_ms.saturating_add(end.saturating_sub(part.started_at));
                    earliest_start = earliest_start.max(end);
                }
            }
        }
        Timer {
            record: entry.clone(),
            preceding_ms,
            earliest_start,
        }
    };
    let active = entries
        .iter()
        .filter(|r| {
            r.started_at <= now
                && r.opened_at() <= now
                && (r.ended_at.is_none() || r.timer && r.ended_at.is_some_and(|end| end <= now))
        })
        .max_by(|a, b| {
            a.opened_at()
                .cmp(&b.opened_at())
                .then_with(|| b.id.cmp(&a.id))
        })
        .filter(|r| r.ended_at.is_none())
        .map(timer);
    let latest = entries
        .iter()
        .filter(|r| r.ended_at.is_some_and(|end| end <= now))
        .max_by(|a, b| a.ended_at.cmp(&b.ended_at).then_with(|| b.id.cmp(&a.id)))
        .map(timer);
    let pins = data
        .json
        .get(PINS)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter_map(|value| name(value.into()).ok())
        .collect();
    let mut basis = BTreeMap::new();
    for key in [active.as_ref(), latest.as_ref()]
        .into_iter()
        .flatten()
        .map(|t| record_key(&t.record.id))
        .chain([PINS.into()])
    {
        if let Some(clock) = data.basis.get(&key) {
            basis.insert(key, clock.clone());
        }
    }
    Ok(Local {
        view: QuickView {
            active,
            latest,
            pins,
        },
        basis,
        pending: BTreeMap::new(),
    })
}

#[cfg(desktop)]
impl ChronosQuick {
    pub fn new(base: &Path) -> Self {
        Self {
            file: base.join("chronos-quick").join("state.bin"),
            state: Mutex::new(None),
            dirty: AtomicBool::new(true),
        }
    }

    pub fn changed(&self) {
        self.dirty.store(true, Ordering::Release);
    }

    fn load(&self) -> Result<Local, String> {
        match fs::read(&self.file) {
            Ok(bytes) => {
                serde_json::from_slice(&protect(&bytes, false)?).map_err(|error| error.to_string())
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Local::default()),
            Err(error) => Err(error.to_string()),
        }
    }

    fn persist(&self, local: &Local) -> Result<(), String> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            let dir = self.file.parent().ok_or("Нет папки Хроноса")?;
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(dir)
                .map_err(|error| error.to_string())?;
        }
        let data = serde_json::to_vec(local).map_err(|error| error.to_string())?;
        write_atomic(&self.file, &protect(&data, true)?)
    }

    fn current<'a>(&self, state: &'a mut Option<Local>) -> Result<&'a mut Local, String> {
        if state.is_none() {
            *state = Some(self.load()?);
        }
        Ok(state.as_mut().expect("состояние загружено"))
    }

    fn refresh(&self, local: &mut Local, store: &Store) -> Result<(), String> {
        if !store.is_open() {
            return Ok(());
        }
        let dirty = self.dirty.swap(false, Ordering::AcqRel);
        if !dirty && local.pending.is_empty() {
            return Ok(());
        }
        let result = (|| {
            for (key, edit) in &local.pending {
                if store.get_json(APP, key)?.as_ref() != Some(&edit.value) {
                    store.set_json_from(APP, key, &edit.value, Some(edit.basis.clone()))?;
                }
            }
            let next = projection(store)?;
            self.persist(&next)?;
            *local = next;
            Ok(())
        })();
        if result.is_err() {
            self.changed();
        }
        result
    }

    // Pending edits must be applied before the first read. A clean snapshot
    // can wait for the first popup request or the pre-lock snapshot.
    pub fn replay_pending(&self, store: &Store) -> Result<(), String> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let local = self.current(&mut state)?;
        if !local.pending.is_empty() { self.refresh(local, store)?; }
        Ok(())
    }

    pub fn view(&self, store: &Store) -> Result<QuickView, String> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let local = self.current(&mut state)?;
        self.refresh(local, store)?;
        Ok(local.view.clone())
    }

    fn apply(
        &self,
        store: &Store,
        action: Action,
        now: u64,
    ) -> Result<(QuickView, Vec<String>), String> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let local = self.current(&mut state)?;
        self.refresh(local, store)?;
        let mut next = local.clone();
        if !next.apply(action, now)? {
            return Ok((local.view.clone(), Vec::new()));
        }
        let changed = next.pending.keys().cloned().collect();
        self.persist(&next)?;
        *local = next;
        self.refresh(local, store)?;
        Ok((local.view.clone(), changed))
    }
}

#[cfg(desktop)]
#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Action {
    Start { name: String },
    Resume,
    Stop,
    SetStart { id: String, started_at: u64 },
    Pin { name: String },
    Unpin { name: String },
}

impl Local {
    fn set(&mut self, key: String, value: Value) {
        let basis = self.basis.get(&key).cloned().unwrap_or_default();
        self.pending
            .entry(key)
            .and_modify(|edit| edit.value = value.clone())
            .or_insert(Edit { value, basis });
    }

    fn record(&mut self, record: &Record) {
        self.set(record_key(&record.id), json!(record));
    }

    fn finish(&mut self, now: u64) -> bool {
        let Some(mut active) = self.view.active.take() else {
            return false;
        };
        active.record.ended_at = Some(now.max(active.record.started_at + 1));
        active.record.timer = true;
        self.record(&active.record);
        self.view.latest = Some(active);
        true
    }

    #[cfg(desktop)]
    fn begin(&mut self, value: String, resume: Option<Timer>, now: u64) -> bool {
        self.begin_with_id(new_id(), value, resume, now)
    }

    fn begin_with_id(&mut self, id: String, value: String, resume: Option<Timer>, now: u64) -> bool {
        if self
            .view
            .active
            .as_ref()
            .is_some_and(|active| active.record.name == value)
        {
            return false;
        }
        self.finish(now);
        let (series_id, preceding_ms, earliest_start, color, book_id) = match resume {
            Some(timer) => {
                let end = timer.record.ended_at.unwrap_or(now);
                (
                    Some(timer.record.series_id.unwrap_or(timer.record.id)),
                    timer
                        .preceding_ms
                        .saturating_add(end.saturating_sub(timer.record.started_at)),
                    end.max(timer.earliest_start),
                    timer.record.color,
                    timer.record.book_id,
                )
            }
            None => (None, 0, 0, None, None),
        };
        let record = Record {
            id,
            name: value,
            started_at: now.max(earliest_start),
            ended_at: None,
            timer: true,
            opened_at: Some(now),
            book_id,
            series_id,
            color,
        };
        self.record(&record);
        self.view.active = Some(Timer {
            record,
            preceding_ms,
            earliest_start,
        });
        true
    }

    #[cfg(desktop)]
    fn apply(&mut self, action: Action, now: u64) -> Result<bool, String> {
        match action {
            Action::Start { name: value } => {
                let value = name(value)?;
                let resume = self.view.latest.clone().filter(|t| {
                    self.view.active.is_none()
                        && can_resume(t, now)
                        && t.record.name.to_lowercase() == value.to_lowercase()
                });
                Ok(self.begin(value, resume, now))
            }
            Action::Resume => match self.view.latest.clone() {
                Some(timer) if self.view.active.is_none() && can_resume(&timer, now) => {
                    Ok(self.begin(timer.record.name.clone(), Some(timer), now))
                }
                _ => Ok(false),
            },
            Action::Stop => Ok(self.finish(now)),
            Action::SetStart { id, started_at } => {
                let timer = self
                    .view
                    .active
                    .as_mut()
                    .filter(|t| t.record.id == id)
                    .ok_or("Текущее занятие изменилось")?;
                if started_at == 0 || started_at > now {
                    return Err("Укажите время начала в прошлом".into());
                }
                if started_at < timer.earliest_start {
                    return Err("Начало пересекается с предыдущим отрезком занятия".into());
                }
                if timer.record.started_at == started_at {
                    return Ok(false);
                }
                timer.record.opened_at = Some(timer.record.opened_at());
                timer.record.timer = true;
                timer.record.started_at = started_at;
                let record = timer.record.clone();
                self.record(&record);
                Ok(true)
            }
            Action::Pin { name: value } => {
                let value = name(value)?;
                if self
                    .view
                    .pins
                    .iter()
                    .any(|pin| pin.to_lowercase() == value.to_lowercase())
                {
                    return Err("Это занятие уже закреплено".into());
                }
                self.view.pins.push(value);
                self.set(PINS.into(), json!(self.view.pins));
                Ok(true)
            }
            Action::Unpin { name } => {
                let len = self.view.pins.len();
                self.view.pins.retain(|pin| pin != &name);
                if self.view.pins.len() == len {
                    return Ok(false);
                }
                self.set(PINS.into(), json!(self.view.pins));
                Ok(true)
            }
        }
    }
}

#[cfg(windows)]
pub(crate) fn protect(bytes: &[u8], encrypt: bool) -> Result<Vec<u8>, String> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes
            .len()
            .try_into()
            .map_err(|_| "Хранилище слишком велико")?,
        pbData: bytes.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    unsafe {
        let result = if encrypt {
            CryptProtectData(
                &input,
                PCWSTR::null(),
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                None,
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        result.map_err(|error| format!("Не удалось обработать защищённые данные Windows. {error}"))?;
        let bytes = if output.cbData == 0 {
            Vec::new()
        } else {
            std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec()
        };
        let _ = LocalFree(Some(HLOCAL(output.pbData.cast())));
        Ok(bytes)
    }
}

#[cfg(all(desktop, not(windows)))]
pub(crate) fn protect(bytes: &[u8], _: bool) -> Result<Vec<u8>, String> {
    Ok(bytes.to_vec())
}

#[cfg(desktop)]
fn popup(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == crate::desktop::CHRONOS_POPUP {
        Ok(())
    } else {
        Err("Доступно из отдельного окна Хроноса".into())
    }
}

#[cfg(desktop)]
fn quick_access(window: &WebviewWindow, store: &Store) -> Result<(), String> {
    popup(window)?;
    if !store.is_open() && !window.state::<crate::desktop::Desktop>().chronos_when_locked() {
        return Err("Разблокируйте Хаб, чтобы открыть быстрые занятия Хроноса".into());
    }
    Ok(())
}

#[cfg(desktop)]
#[tauri::command]
pub async fn chronos_quick_view(
    window: WebviewWindow,
    quick: State<'_, ChronosQuick>,
    store: State<'_, Store>,
) -> Result<QuickView, String> {
    quick_access(&window, &store)?;
    quick.view(&store)
}

#[cfg(desktop)]
#[tauri::command]
pub async fn chronos_quick_action(
    window: WebviewWindow,
    quick: State<'_, ChronosQuick>,
    store: State<'_, Store>,
    action: Action,
) -> Result<QuickView, String> {
    quick_access(&window, &store)?;
    let (view, changed) = quick.apply(&store, action, now_ms())?;
    if !changed.is_empty() && store.is_open() {
        let _ = window.emit_to(
            "main",
            "hub://data-changed",
            json!({"namespaces": [APP], "keys": {"chronos": changed}}),
        );
    }
    Ok(view)
}

#[cfg(any(target_os = "android", test))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WidgetAction {
    pub id: String,
    kind: String,
    at: u64,
    expected: Option<String>,
    resume_id: Option<String>,
    name: Option<String>,
}

#[cfg(any(target_os = "android", test))]
pub(crate) fn apply_widget_actions(store: &Store, actions: &[WidgetAction], session: u64) -> Result<(QuickView, Vec<String>), String> {
    let mut local = projection(store)?;
    let mut changed = Vec::new();
    for action in actions {
        if store.session() != session { return Err("Сеанс Хаба завершён".into()); }
        if !valid_id(&action.id) || action.at == 0 || action.at > 32_503_680_000_000 {
            return Err("Не удалось прочитать действие виджета".into());
        }
        let matches = local.view.active.as_ref().map(|timer| &timer.record.id) == action.expected.as_ref();
        match action.kind.as_str() {
            "stop" => {
                // A stale widget must never stop a different timer.
                if matches { local.finish(action.at); }
            }
            "start" => {
                let key = record_key(&action.id);
                if store.get_json(APP, &key)?.is_some() { continue; }
                let title = name(action.name.clone().unwrap_or_default())?;
                if !matches { local.view.active = None; }
                let resume = local.view.latest.clone().filter(|timer| {
                    action.resume_id.as_ref() == Some(&timer.record.id) && can_resume(timer, action.at)
                });
                local.begin_with_id(action.id.clone(), title, resume, action.at);
            }
            _ => return Err("Неизвестное действие виджета".into()),
        }
        for (key, edit) in std::mem::take(&mut local.pending) {
            let value = match store.get_json(APP, &key)? {
                Some(mut existing) if existing["endedAt"].is_null() && !edit.value["endedAt"].is_null() => {
                    // Preserve fields owned by the full app when a quick action stops a timer.
                    existing["endedAt"] = edit.value["endedAt"].clone();
                    existing["timer"] = json!(true);
                    existing
                }
                Some(_) => continue,
                None => edit.value,
            };
            if store.session() != session { return Err("Сеанс Хаба завершён".into()); }
            if let Some(clock) = store.set_json_from(APP, &key, &value, Some(edit.basis))? {
                local.basis.insert(key.clone(), clock);
            }
            changed.push(key);
        }
    }
    let view = if changed.is_empty() && actions.is_empty() { local.view } else { projection(store)?.view };
    Ok((view, changed))
}

#[cfg(all(desktop, test))]
mod tests {
    use super::*;
    use crate::crypto::DataKey;

    #[test]
    fn locked_edits_survive_restart_and_resume_without_counting_pause() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().join("data"));
        let key = DataKey::random();
        store.set_key(Some(key.clone()));
        store
            .set_json(
                APP,
                &record_key("first"),
                &json!({
                    "id": "first", "name": "Учёба", "startedAt": 2000, "endedAt": null
                }),
            )
            .unwrap();
        store.set_json(APP, PINS, &json!(["Учёба"])).unwrap();
        ChronosQuick::new(dir.path()).view(&store).unwrap();
        store.set_key(None);

        let quick = ChronosQuick::new(dir.path());
        assert_eq!(quick.view(&store).unwrap().pins, ["Учёба"]);
        let (view, _) = quick
            .apply(
                &store,
                Action::SetStart {
                    id: "first".into(),
                    started_at: 1000,
                },
                4000,
            )
            .unwrap();
        let active = view.active.unwrap().record;
        assert_eq!(active.id, "first");
        assert_eq!(active.started_at, 1000);
        assert_eq!(active.ended_at, None);
        quick.apply(&store, Action::Stop, 5000).unwrap();
        let (view, _) = quick.apply(&store, Action::Resume, 9000).unwrap();
        let resumed = view.active.unwrap();
        assert_eq!(resumed.preceding_ms, 4000);
        assert_eq!(resumed.record.started_at, 9000);
        assert!(quick
            .apply(
                &store,
                Action::SetStart {
                    id: resumed.record.id.clone(),
                    started_at: 4999
                },
                9000
            )
            .is_err());
        assert_eq!(
            store.get_json(APP, &record_key("first")).unwrap_err(),
            crate::store::LOCKED
        );
        drop(quick);

        let quick = ChronosQuick::new(dir.path());
        let active = quick.view(&store).unwrap().active.unwrap();
        assert_eq!(active.record.id, resumed.record.id);
        store.set_key(Some(key));
        assert_eq!(
            quick.view(&store).unwrap().active.unwrap().preceding_ms,
            4000
        );
        let records = store.dump(APP).unwrap().json;
        assert_eq!(records.len(), 3);
        assert_eq!(records[&record_key("first")]["endedAt"], 5000);
        assert_eq!(
            records[&record_key(&active.record.id)]["endedAt"],
            Value::Null
        );
        assert!(quick.view(&store).unwrap().active.is_some());
        assert_eq!(store.dump(APP).unwrap().json.len(), 3);
    }

    #[test]
    fn resume_uses_end_time_and_rejects_future_or_expired_session() {
        let timer = Timer {
            record: serde_json::from_value(json!({
                "id": "reading", "name": "Чтение", "startedAt": 1, "endedAt": 5_000,
            }))
            .unwrap(),
            preceding_ms: 0,
            earliest_start: 0,
        };
        assert!(can_resume(&timer, 5_000 + RESUME_MS - 1_000));
        assert!(!can_resume(&timer, 5_000 + RESUME_MS));
        assert!(!can_resume(&timer, 4_999));
    }

    #[test]
    fn backdated_timer_started_while_locked_remains_active_after_unlock() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().join("data"));
        let key = DataKey::random();
        store.set_key(Some(key.clone()));
        let quick = ChronosQuick::new(dir.path());
        let (view, _) = quick
            .apply(&store, Action::Start { name: "Первая".into() }, 2_000)
            .unwrap();
        let first = view.active.unwrap().record;
        store.set_key(None);
        let (view, _) = quick
            .apply(&store, Action::Start { name: "Вторая".into() }, 3_000)
            .unwrap();
        let second = view.active.unwrap().record;
        quick
            .apply(
                &store,
                Action::SetStart { id: second.id.clone(), started_at: 1_000 },
                4_000,
            )
            .unwrap();

        store.set_key(Some(key));
        let view = quick.view(&store).unwrap();
        let active = view.active.unwrap().record;
        assert_eq!(view.latest.unwrap().record.id, first.id);
        assert_eq!(active.id, second.id);
        assert_eq!(active.started_at, 1_000);
        assert_eq!(active.opened_at, Some(3_000));
    }
}

#[cfg(test)]
mod widget_tests {
    use super::*;
    use crate::crypto::DataKey;

    #[test]
    fn offline_widget_actions_preserve_timer_history_and_ignore_stale_stops() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().into());
        store.set_key(Some(DataKey::random()));
        let t = now_ms() - 12_000;
        store.set_json(APP, &record_key("reading"), &json!({
            "id": "reading", "name": "Чтение", "startedAt": t, "openedAt": t,
            "endedAt": null, "timer": true, "custom": "keep"
        })).unwrap();
        let actions: Vec<WidgetAction> = serde_json::from_value(json!([
            { "id": "stop-offline", "kind": "stop", "at": t + 2000, "expected": "reading" },
            { "id": "resume-offline", "kind": "start", "at": t + 6000, "name": "Чтение", "resumeId": "reading" },
            { "id": "stale-stop", "kind": "stop", "at": t + 7000, "expected": "reading" }
        ])).unwrap();
        let (view, changed) = apply_widget_actions(&store, &actions, store.session()).unwrap();
        assert_eq!(changed.len(), 2);
        let active = view.active.unwrap();
        assert_eq!(active.record.id, "resume-offline");
        assert_eq!(active.record.series_id.as_deref(), Some("reading"));
        assert_eq!(active.preceding_ms, 2000);
        let original = store.get_json(APP, &record_key("reading")).unwrap().unwrap();
        assert_eq!(original["endedAt"], t + 2000);
        assert_eq!(original["custom"], "keep");
        let (replayed, changed) = apply_widget_actions(&store, &actions, store.session()).unwrap();
        assert!(changed.is_empty());
        assert_eq!(replayed.active.unwrap().record.id, "resume-offline");
    }
}
