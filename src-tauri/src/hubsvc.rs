//! Пароль, замок и синхронизация: команды для оболочки и фоновая работа.
//!
//! Файлы устройства (в папке данных приложения, рядом с data/):
//!   keys.json         запертый ключ данных (пароль и ключ восстановления); сам по себе бесполезен
//!   device-entry      локальный случайный ключ входа до включения пароля
//!   sync/outbox/     подтверждённые правки до записи в журнал — зашифрованы
//!   sync/state.json   журналы, версии, номер устройства — зашифровано ключом данных
//!   sync/target.json  куда синхронизировать и токен Drive — зашифровано
//!   sync/folders.json где на этом устройстве лежат помеченные папки — зашифровано
//!   sync/bisync/<id>/ служебные списки rclone bisync

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::crypto::{self, DataKey, KeyFile};
use crate::rclone::{self, Rclone, Target};
use crate::store::{install_cloud_rebuild, now_ms, recover_cloud_rebuild, Store};
use crate::sync::{self, FolderDef, SyncError};

pub const PLATFORM: &str = if cfg!(any(target_os = "android", target_os = "ios")) { "phone" } else { "pc" };
const FOREGROUND_SYNC_MS: u64 = 15 * 1000;
const BACKGROUND_SYNC_MS: u64 = 5 * 60 * 1000;
const QUIET_AFTER_EDIT_MS: u64 = 2000;
const MIN_RESUME_CHECK_MS: u64 = 5000;
const RETRY_MS: u64 = 60 * 1000;
const RECOVERY_UPDATE: &str = "security/recovery";
const RECOVERY_UPLOADED: &str = "device/recovery-uploaded";

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
struct RecoveryUpdate {
    hub_id: String,
    wrap: crypto::Wrapped,
}

#[derive(Serialize, Deserialize, Default, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LocalFolder {
    pub path: String,
    /// первая синхронизация (с пробным прогоном) уже прошла
    pub started: bool,
    #[serde(default)]
    pub problem: Option<SyncError>,
    #[serde(default)]
    pub last_sync: Option<u64>,
}

#[derive(Default)]
struct Runtime {
    state: Option<sync::State>,
    target: Option<Target>,
    folders: BTreeMap<String, LocalFolder>,
    rclone: Option<Rclone>,
    progress: SyncProgress,
    keys_pending: bool,
    last_maintenance: u64,
    generation: u64,
    device: String,
}

pub struct Hub {
    #[cfg(target_os = "android")]
    pub(crate) phone: std::sync::OnceLock<AppHandle>,
    base: PathBuf,
    setup: Mutex<()>,
    login: LoginApproval,
    rt: Mutex<Runtime>,
    wake: (Mutex<Wake>, Condvar),
    foreground: AtomicBool,
    busy: AtomicBool,
}

#[derive(Default)]
struct Wake {
    manual: bool,
    activity: bool,
    online: bool,
    resumed: bool,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncProgress {
    /// off | idle | running | offline | error
    state: String,
    phase: &'static str,
    detail: String,
    problem: Option<SyncError>,
    maintenance_problem: Option<SyncError>,
    last_sync: Option<u64>,
    last_sent: Option<sync::Transfer>,
    last_received: Option<sync::Transfer>,
    last_downloaded: Option<sync::Transfer>,
    last_attempt: Option<u64>,
    retry_at: Option<u64>,
    pending: usize,
    transfer: TransferProgress,
    peers: BTreeMap<String, sync::PeerProgress>,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct TransferProgress {
    journals_found: Option<usize>,
    journals_downloaded: usize,
    journals_applied: usize,
    records_downloaded: usize,
    records_applied: usize,
    records_sent: usize,
    files_received: usize,
    files_sent: usize,
    attachment: Option<String>,
}

impl From<&sync::Report> for TransferProgress {
    fn from(report: &sync::Report) -> Self {
        Self {
            journals_found: report.journals_found, journals_downloaded: report.journals_downloaded,
            journals_applied: report.journals_applied, records_downloaded: report.received,
            records_applied: report.applied, records_sent: report.pushed, attachment: report.attachment.clone(),
            files_received: report.files_received, files_sent: report.files_sent,
        }
    }
}

impl SyncProgress {
    fn observe(&mut self, store: &Store, st: &sync::State) {
        self.last_sync = st.last_sync;
        self.last_sent = st.last_sent;
        self.last_received = st.last_received;
        self.last_downloaded = st.last_downloaded;
        self.pending = sync::pending_info(store, st).0;
        self.peers.clone_from(&st.peers);
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FolderStatus {
    pub id: String,
    pub name: String,
    pub mode: String,
    pub path: Option<String>,
    pub started: bool,
    pub problem: Option<SyncError>,
    pub conflicts: Vec<String>,
    pub last_sync: Option<u64>,
}

#[derive(Deserialize, Serialize)]
struct DeviceEntry {
    id: String,
    wrapper: crypto::Wrapped,
    secret: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    pub configured: bool,
    pub kind: String,
    #[serde(flatten)]
    progress: SyncProgress,
    pub device: String,
    pub folders: Vec<FolderStatus>,
    data_path: String,
    return_points: Vec<u64>,
    paused: bool,
}

impl Hub {
    pub fn new(base: PathBuf) -> Self {
        Hub { base, #[cfg(target_os = "android")] phone: Default::default(), setup: Mutex::default(), login: LoginApproval::default(), rt: Mutex::new(Runtime::default()), wake: (Mutex::default(), Condvar::new()), foreground: AtomicBool::new(true), busy: AtomicBool::new(false) }
    }
    fn keys_path(&self) -> PathBuf {
        let standard = self.base.join("keys.json");
        let restored = self.base.join("data/.restore-keys");
        if !standard.exists() && restored.is_file() { restored } else { standard }
    }
    fn device_entry_path(&self) -> PathBuf {
        self.base.join("device-entry")
    }
    #[cfg(target_os = "android")]
    fn seal_entry(&self, bytes: &[u8]) -> Result<Vec<u8>,String> {
        let app=self.phone.get().ok_or("Android недоступен")?;
        let text=std::str::from_utf8(bytes).map_err(|e|e.to_string())?;
        let sealed=crate::system_bars::device(app,"deviceSeal",text)?;
        if crate::system_bars::device(app,"deviceOpen",&sealed)?!=text {return Err("Проверка ключа Android не прошла".into());}
        Ok(format!("AK1:{sealed}").into_bytes())
    }
    fn device_password(&self, keys: &KeyFile) -> Option<zeroize::Zeroizing<String>> {
        let bytes = fs::read(self.device_entry_path()).ok()?;
        #[cfg(windows)]
        let bytes = crate::chronos_quick::protect(&bytes, false).ok()?;
        #[cfg(target_os="android")]
        let legacy = !bytes.starts_with(b"AK1:");
        #[cfg(target_os="android")]
        let bytes = if legacy {bytes} else {
            crate::system_bars::device(self.phone.get()?,"deviceOpen",std::str::from_utf8(&bytes[4..]).ok()?).ok()?.into_bytes()
        };
        let bytes = zeroize::Zeroizing::new(bytes);
        let entry: DeviceEntry = serde_json::from_slice(&bytes).ok()?;
        let secret = zeroize::Zeroizing::new(entry.secret);
        if entry.id != keys.id || entry.wrapper != keys.by_password {return None;}
        #[cfg(target_os="android")]
        if legacy {
            // До замены проверяем открытие ключа профиля и обратное преобразование в Keystore.
            if crypto::unlock_password(keys,&secret).is_ok() {
                if let Ok(sealed)=self.seal_entry(&bytes) {
                    let _=crate::store::write_atomic(&self.device_entry_path(),&sealed);
                }
            }
        }
        Some(secret)
    }
    fn write_device_password(&self, keys: &KeyFile, password: &str) -> Result<(), String> {
        let mut entry = DeviceEntry { id: keys.id.clone(), wrapper: keys.by_password.clone(), secret: password.to_owned() };
        let serialized = serde_json::to_vec(&entry);
        zeroize::Zeroize::zeroize(&mut entry.secret);
        let bytes = zeroize::Zeroizing::new(serialized.map_err(|e| e.to_string())?);
        #[cfg(windows)]
        let bytes = crate::chronos_quick::protect(&bytes, true)?;
        #[cfg(target_os="android")]
        let bytes=self.seal_entry(&bytes)?;
        crate::store::write_atomic(&self.device_entry_path(), &bytes)
    }
    fn sync_dir(&self) -> PathBuf {
        self.base.join("sync")
    }
    pub(crate) fn require_idle_transfer(&self) -> Result<(), String> {
        if self.busy.load(Ordering::SeqCst) {
            return Err("Идёт обмен данными. Дождитесь его завершения и повторите проверку или копирование.".into());
        }
        Ok(())
    }
    fn rt(&self) -> std::sync::MutexGuard<'_, Runtime> {
        self.rt.lock().unwrap_or_else(|e| e.into_inner())
    }
    fn read_keys(&self) -> Option<KeyFile> {
        crate::profile::keys(&self.base).ok().flatten()
    }

    fn can_initialize(&self, allow_legacy: bool) -> Result<(), String> {
        if crate::profile::keys(&self.base)?.is_some() {return Err("Хаб уже настроен".into());}
        if crate::profile::empty_or_legacy(&self.base)? && !allow_legacy {
            return Err("Для подключения нужен чистый профиль".into());
        }
        Ok(())
    }
    fn write_keys(&self, kf: &KeyFile) -> Result<(), String> {
        crate::store::write_atomic(&self.keys_path(), &serde_json::to_vec_pretty(kf).map_err(|e| e.to_string())?)
    }

    fn apply_recovery_update(&self, store: &Store) -> Result<Option<RecoveryUpdate>, String> {
        let Some(value) = store.get_json("hub", RECOVERY_UPDATE)? else { return Ok(None); };
        let change: RecoveryUpdate = serde_json::from_value(value).map_err(|e| e.to_string())?;
        let mut keys = self.read_keys().ok_or("Локальный файл ключей не читается")?;
        if change.hub_id != keys.id { return Ok(None); }
        if keys.by_recovery != change.wrap {
            keys.by_recovery = change.wrap.clone();
            self.write_keys(&keys)?;
        }
        Ok(Some(change))
    }
    /// Номер этого устройства (известен, когда хаб открыт); иначе — «pc»/«phone».
    pub fn device(&self) -> String {
        let rt = self.rt();
        if rt.device.is_empty() { PLATFORM.into() } else { rt.device.clone() }
    }
    pub fn quick(&self) -> crate::quick::Quick {
        crate::quick::Quick::new(&self.base)
    }
    /// Сохранить состояние синхронизации перед выходом из программы.
    pub fn flush(&self, store: &Store) -> Result<(), String> {
        if store.is_open() {
            let mut rt = self.rt();
            self.save_runtime(store, &mut rt)?;
        }
        Ok(())
    }
    /// После входа: ключ корзины на месте, мысли из мини-окна, оставленные при запертом хабе, — в корзине.
    fn opened(&self, _app: &AppHandle, store: &Store) {
        match self.quick().after_unlock(store) {
            Ok(n) if n > 0 => eprintln!("[хаб] из мини-окна в корзину: {n}"),
            Ok(_) => {}
            Err(e) => eprintln!("[хаб] мысли из мини-окна не забраны: {e}"),
        }
        #[cfg(desktop)]
        {
            let quick = _app.state::<crate::chronos_quick::ChronosQuick>();
            quick.changed();
            if let Err(error) = quick.replay_pending(store) { eprintln!("[хаб] очередь Хроноса не перенесена: {error}"); }
            let _ = _app.emit_to(crate::desktop::CHRONOS_POPUP, "hub://chronos-store", ());
        }
    }
    pub fn poke(&self) {
        let (m, c) = &self.wake;
        m.lock().unwrap_or_else(|e| e.into_inner()).manual = true;
        c.notify_all();
    }

    /// После входа: состояние синхронизации этого устройства.
    fn open_runtime(&self, store: &Store, key: &DataKey) -> Result<(), String> {
        let dir = self.sync_dir();
        let path = dir.join("state.json");
        // Reading the sealed checkpoint is independent of local outbox replay.
        // Attach revisions and absorb changes only after both operations succeed.
        let mut state: sync::State = std::thread::scope(|scope| {
            let worker = if path.metadata().is_ok_and(|m| m.len() >= 128 * 1024) {
                std::thread::Builder::new().spawn_scoped(scope, || sync::load_sealed::<sync::State>(&path, key)).ok()
            } else { None };
            store.load_outbox()?;
            crate::checkpoint::expire(&self.base, key);
            match worker {
                Some(task) => task.join().map_err(|_| "Не удалось прочитать состояние обмена".to_string())?,
                None => sync::load_sealed(&path, key),
            }
        })?;
        if state.device.is_empty() {
            state.device = sync::new_device_id(PLATFORM);
        }
        state.attach(store);
        sync::absorb(store, &mut state)?;
        let target: Option<Target> = match sync::load_sealed::<Target>(&dir.join("target.json"), key)? {
            t if t.kind.is_empty() => None,
            t => Some(t),
        };
        let folders: BTreeMap<String, LocalFolder> = sync::load_sealed(&dir.join("folders.json"), key)?;
        let mut rt = self.rt();
        self.apply_recovery_update(store)?;
        rt.generation += 1;
        rt.device = state.device.clone();
        rt.keys_pending = state.key_upload_pending;
        rt.progress = SyncProgress { state: "idle".into(), ..Default::default() };
        rt.progress.observe(store, &state);
        rt.state = Some(state);
        rt.target = target;
        rt.folders = folders;
        rt.rclone = None;
        Ok(())
    }

    fn save_runtime(&self, store: &Store, rt: &mut Runtime) -> Result<(), String> {
        let key = store.data_key()?;
        let dir = self.sync_dir();
        if let Some(st) = rt.state.as_mut() {
            st.key_upload_pending = rt.keys_pending;
            sync::absorb(store, st)?;
            sync::checkpoint(store, st, &dir.join("state.json"), &key)?;
        }
        sync::save_sealed(&dir.join("target.json"), &key, &rt.target.clone().unwrap_or_default())?;
        sync::save_sealed(&dir.join("folders.json"), &key, &rt.folders)?;
        Ok(())
    }

    fn rclone(&self, store: &Store, rt: &mut Runtime) -> Result<(), String> {
        if rt.rclone.is_none() {
            let target = rt.target.clone().ok_or("синхронизация не настроена")?;
            rt.rclone = Some(Rclone::with_crypt(&target, &store.data_key()?)?);
        }
        Ok(())
    }

    pub(crate) fn conflict_blob(&self, store: &Store, sha: &str) -> Result<Vec<u8>, String> {
        let r = {
            let mut rt = self.rt();
            self.rclone(store, &mut rt)?;
            rt.rclone.as_ref().ok_or("Синхронизация не настроена")?.clone()
        };
        sync::read_remote_blob(&r, sha).map_err(|e| e.message)
    }

    fn folder_defs(store: &Store) -> Vec<FolderDef> {
        let Ok(d) = store.dump_prefix("hub", "sync-folders") else { return vec![] };
        d.json.into_values().filter_map(|v| serde_json::from_value(v).ok()).collect()
    }

    pub fn status(&self, store: &Store) -> SyncStatus {
        let defs = if store.is_open() { Self::folder_defs(store) } else { vec![] };
        let (mut status, local_folders) = {
            let rt = self.rt();
            (SyncStatus {
                configured: rt.target.is_some(),
                kind: rt.target.as_ref().map(|t| t.kind.clone()).unwrap_or_default(),
                progress: if rt.target.is_none() {
                    SyncProgress { state: "off".into(), ..Default::default() }
                } else {
                    let mut progress = rt.progress.clone();
                    if let Some(st) = &rt.state { progress.observe(store, st); }
                    progress
                },
                device: rt.device.clone(),
                folders: vec![],
                return_points: if store.is_open(){crate::checkpoint::list(&self.base)}else{vec![]},
                paused: rt.state.as_ref().is_some_and(|s|s.paused),
                data_path: store.root().to_string_lossy().into(),
            }, rt.folders.clone())
        };
        status.folders = defs
            .into_iter()
            .map(|d| {
                let lf = local_folders.get(&d.id);
                let conflicts = lf.filter(|f| !f.path.is_empty()).map(|f| sync::find_conflicts(Path::new(&f.path))).unwrap_or_default();
                FolderStatus {
                    path: lf.map(|f| f.path.clone()).filter(|p| !p.is_empty()),
                    started: lf.map(|f| f.started).unwrap_or(false),
                    problem: lf.and_then(|f| f.problem.clone()),
                    last_sync: lf.and_then(|f| f.last_sync),
                    conflicts,
                    id: d.id,
                    name: d.name,
                    mode: d.mode,
                }
            })
            .collect();
        status
    }
}

mod worker;

/* ───────── команды: пароль и замок ───────── */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubStatus {
    profile_error: Option<String>,
    setup_done: bool,
    unlocked: bool,
    has_old_data: bool,
    password_optional: bool,
    platform: &'static str,
}

#[tauri::command]
pub async fn hub_status(hub: State<'_, Hub>, store: State<'_, Store>) -> Result<HubStatus,String> {
    let (keys,legacy,profile_error) = match crate::profile::keys(&hub.base).and_then(|k| {
        let old = k.is_none() && crate::profile::empty_or_legacy(&hub.base)?;
        Ok((k,old))
    }) {
        Ok((keys,old)) => (keys,old,None),
        Err(error) => (None,false,Some(error))
    };
    let password_optional = keys.as_ref().and_then(|keys| hub.device_password(keys)).is_some();
    Ok(HubStatus { profile_error, setup_done: keys.is_some(), unlocked: store.is_open(), has_old_data: legacy,
        password_optional, platform: PLATFORM })
}

#[tauri::command]
pub async fn repair_keys(window: tauri::WebviewWindow, contents: String, password: String) -> Result<(),String> {
    if window.label()!="main" || contents.len()>4096 { return Err("Выберите файл ключей Хаба".into()); }
    tauri::async_runtime::spawn_blocking(move || {
        let hub=window.state::<Hub>();
        let _setup=hub.setup.lock().unwrap_or_else(|e|e.into_inner());
        if window.state::<Store>().is_open() || crate::profile::keys(&hub.base).ok().flatten().is_some() {
            return Err("Профиль уже настроен".into());
        }
        let file=crate::profile::parse(contents.as_bytes())?;
        crate::profile::verify(&hub.base,&file,&zeroize::Zeroizing::new(password))?;
        let path=hub.keys_path();
        if path.try_exists().map_err(|e|e.to_string())? {
            let original=fs::read(&path).map_err(|e|e.to_string())?;
            crate::store::write_atomic(&hub.base.join(format!("keys-damaged-{}",now_ms())),&original)?;
        }
        hub.write_keys(&file)
    }).await.map_err(|e|e.to_string())?
}

pub(crate) fn check_password(p: &str) -> Result<(), String> {
    if p.chars().count() < 8 {
        return Err("Пароль — не короче 8 знаков".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn setup_create(app: AppHandle, hub: State<'_, Hub>, store: State<'_, Store>, password: Option<String>) -> Result<String, String> {
    let _setup = hub.setup.lock().unwrap_or_else(|e| e.into_inner());
    hub.can_initialize(true)?;
    let device_only = password.is_none();
    let password = zeroize::Zeroizing::new(match password {
        Some(password) => { check_password(&password)?; password }
        None => {
            let mut secret = zeroize::Zeroizing::new([0u8; 32]);
            rand::rngs::OsRng.fill_bytes(&mut *secret);
            URL_SAFE_NO_PAD.encode(&*secret)
        }
    });
    let c = crypto::create(&password)?;
    if device_only { hub.write_device_password(&c.file, &password)?; }
    hub.write_keys(&c.file)?;
    store.open_with_key(c.key.clone(), true)?;
    hub.open_runtime(&store, &c.key)?;
    hub.opened(&app, &store);
    Ok(if device_only { String::new() } else { c.recovery })
}

fn require_empty_directory(path: &std::path::Path) -> Result<(), String> {
    match fs::read_dir(path) {
        Ok(mut entries) => match entries.next() {
            None => Ok(()),
            Some(Ok(_)) => Err("Восстановление доступно только в чистом профиле Хаба".into()),
            Some(Err(e)) => Err(format!("Не удалось проверить профиль: {e}")),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Не удалось проверить профиль: {e}")),
    }
}

#[tauri::command]
pub async fn backup_restore(window: tauri::WebviewWindow, password: String) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    if window.label() != "main" { return Err("Откройте главное окно Хаба".into()); }
    check_password(&password)?;
    let password = zeroize::Zeroizing::new(password);
    let picker = window.app_handle().clone();
    let path = tauri::async_runtime::spawn_blocking(move || {
        picker.dialog().file().set_title("Выбрать резервную копию").add_filter("Резервная копия Хаба", &["zip"]).blocking_pick_file()
    }).await.map_err(|e| e.to_string())?;
    let Some(path) = path else { return Ok(None); };

    tauri::async_runtime::spawn_blocking(move || {
        use std::io::{Read, Seek};
        let app = window.app_handle();
        let hub = app.state::<Hub>();
        let store = app.state::<Store>();
        let _setup = hub.setup.lock().unwrap_or_else(|e| e.into_inner());
        hub.can_initialize(false)?;
        if store.is_open() { return Err("Хаб уже настроен".into()); }
        require_empty_directory(store.root())?;
        require_empty_directory(&hub.sync_dir())?;
        require_empty_directory(&hub.base.join("pending"))?;

        crate::backup_progress(&window, "read", None);
        #[cfg(not(target_os = "android"))]
        let input = fs::File::open(path.into_path().map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        #[cfg(target_os = "android")]
        let input = {
            use tauri_plugin_fs::{FsExt, OpenOptions};
            let mut options = OpenOptions::new();
            options.read(true);
            app.fs().open(path, options).map_err(|e| format!("Не удалось открыть выбранный файл: {e}"))?
        };
        let temp = tempfile::tempdir_in(&hub.base).map_err(|e| e.to_string())?;
        let mut archive = tempfile::tempfile_in(temp.path()).map_err(|e| e.to_string())?;
        let copied = std::io::copy(&mut input.take(crate::backup::MAX_ARCHIVE + 1), &mut archive).map_err(|e| e.to_string())?;
        if copied > crate::backup::MAX_ARCHIVE { return Err("Архив больше 32 ГиБ".into()); }
        archive.rewind().map_err(|e| e.to_string())?;
        crate::backup_progress(&window, "restore", None);
        let staging = Store::new(temp.path().join("data"));
        let (keys, recovery) = crate::backup::restore(archive, &staging, &password, |n| {
            crate::backup_progress(&window, "restore", Some(n));
        })?;
        let key = staging.data_key()?;
        // Публикуем записи и ключ одним переименованием. При прерывании до этого
        // момента профиль остаётся пустым, после него открывается обычным паролем.
        crate::store::write_atomic(&staging.root().join(".restore-keys"), &serde_json::to_vec(&keys).map_err(|e| e.to_string())?)?;
        match fs::remove_dir(store.root()) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("Не удалось подготовить чистый профиль: {e}")),
        }
        if let Err(e) = fs::rename(staging.root(), store.root()) {
            let _ = fs::create_dir(store.root());
            return Err(format!("Не удалось восстановить профиль: {e}"));
        }
        store.set_key(Some(key.clone()));
        if let Err(error) = hub.open_runtime(&store, &key) {
            store.set_key(None);
            fs::rename(store.root(), staging.root()).map_err(|e| format!("Ошибка запуска: {error}. Не удалось откатить восстановление: {e}"))?;
            fs::create_dir(store.root()).map_err(|e| format!("Не удалось создать пустой профиль: {e}"))?;
            return Err(error);
        }
        hub.opened(app, &store);
        Ok(Some(recovery))
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn password_matches(hub: State<'_, Hub>, password: String) -> Result<bool, String> {
    let kf = hub.read_keys().ok_or("Хаб ещё не настроен")?;
    match derive_password_key(kf, password).await {
        Ok(_) => Ok(true),
        Err(e) if e == "Неверный пароль" => Ok(false),
        Err(e) => Err(e),
    }
}

async fn derive_password_key(file: KeyFile, password: String) -> Result<DataKey, String> {
    let password = zeroize::Zeroizing::new(password);
    tauri::async_runtime::spawn_blocking(move || crypto::unlock_password(&file, &password))
        .await.map_err(|err| err.to_string())?
}

// A password match alone must not open the profile: the user may have
// changed the input or dismissed the form while Argon2 was running.
// Only a one-shot reply channel lives in Hub. No password or key is cached.
#[derive(Default)]
struct LoginApproval(Mutex<Option<(String, std::sync::mpsc::Sender<bool>)>>);

impl LoginApproval {
    fn request(&self, notify: impl FnOnce(String) -> Result<(), String>) -> Result<bool, String> {
        let mut bytes = [0u8; 16];
        rand::rngs::OsRng.fill_bytes(&mut bytes);
        let id = URL_SAFE_NO_PAD.encode(bytes);
        let (send, receive) = std::sync::mpsc::channel();
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some((id.clone(), send));
        let result = notify(id.clone()).and_then(|_| {
            receive.recv_timeout(Duration::from_secs(5))
                .map_err(|_| "Проверка входа завершилась. Войдите ещё раз.".to_string())
        });
        self.reply(&id, false);
        result
    }

    fn reply(&self, id: &str, accept: bool) -> bool {
        let mut pending = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if pending.as_ref().is_some_and(|(active, _)| active == id) {
            if let Some((_, send)) = pending.take() {
                return send.send(accept).is_ok();
            }
        }
        false
    }
}

#[tauri::command]
pub fn confirm_login(window: tauri::WebviewWindow, hub: State<'_, Hub>, id: String, accept: bool) -> bool {
    window.label() == "main" && hub.login.reply(&id, accept)
}

#[tauri::command]
pub async fn auto_unlock(window: tauri::WebviewWindow, password: String, ready: tauri::ipc::Channel<String>) -> Result<bool, String> {
    if window.label() != "main" { return Err("Вход доступен только в главном окне".into()); }
    let app = window.app_handle().clone();
    let session = app.state::<Store>().session();
    let kf = app.state::<Hub>().read_keys().ok_or("Хаб ещё не настроен")?;
    let started = std::time::Instant::now();
    let key = match derive_password_key(kf.clone(), password).await {
        Ok(key) => key,
        Err(e) if e == "Неверный пароль" => return Ok(false),
        Err(e) => return Err(e),
    };
    let password_ms = started.elapsed().as_millis();
    let worker = app.clone();
    let opened = tauri::async_runtime::spawn_blocking(move || {
        let hub = worker.state::<Hub>();
        let store = worker.state::<Store>();
        if store.is_open() || store.session() != session { return Ok::<bool,String>(false); }
        if !hub.login.request(|id| ready.send(id).map_err(|err| err.to_string()))? {
            return Ok(false);
        }
        let _setup = hub.setup.lock().unwrap_or_else(|e| e.into_inner());
        if store.is_open() || store.session() != session || hub.read_keys().as_ref() != Some(&kf) {
            return Err("Профиль изменился. Войдите ещё раз.".into());
        }
        open_verified(&worker, &key, password_ms)?;
        Ok(true)
    }).await.map_err(|error| error.to_string())??;
    #[cfg(windows)]
    if opened { crate::desktop::maximize_after_unlock(&app); }
    Ok(opened)
}

#[cfg(test)]
#[test]
fn login_confirmation_is_bound_to_one_attempt() {
    let gate = LoginApproval::default();
    assert!(!gate.request(|id| {
        assert!(!gate.reply("wrong", true));
        assert!(gate.reply(&id, false));
        assert!(!gate.reply(&id, true));
        Ok(())
    }).unwrap());
    assert!(gate.request(|id| {
        assert!(gate.reply(&id, true));
        assert!(!gate.reply(&id, true));
        Ok(())
    }).unwrap());
    assert!(gate.request(|_| Err("closed".into())).is_err());
    assert!(gate.0.lock().unwrap().is_none());
}

#[cfg(test)]
#[test]
#[ignore = "Стоимость проверки пароля без WebView и чтения профиля"]
fn login_profile() {
    use std::time::Instant;
    let password = "тестовая фраза";
    let file = crypto::create(password).unwrap().file;
    let mut samples = [Vec::new(), Vec::new()];
    // Alternate order so that neither path always runs first.
    for i in 0..12 {
        for mode in [i % 2, 1 - i % 2] {
            let start = Instant::now();
            if mode == 0 {
                drop(crypto::unlock_password(&file, password).unwrap());
            }
            drop(crypto::unlock_password(&file, password).unwrap());
            samples[mode].push(start.elapsed());
        }
    }
    for (count, mut times) in [2, 1].into_iter().zip(samples) {
        times.sort();
        eprintln!("Проверок {count}, медиана {:?}, максимум {:?}", (times[5] + times[6]) / 2, times[11]);
    }
}

#[tauri::command]
pub async fn unlock(app: AppHandle, hub: State<'_, Hub>, password: Option<String>) -> Result<(), String> {
    let kf = hub.read_keys().ok_or("Хаб ещё не настроен")?;
    let password = match password {
        Some(password) => password,
        None => hub.device_password(&kf).ok_or("Для входа нужен пароль")?.to_string(),
    };
    let started = std::time::Instant::now();
    let key = derive_password_key(kf, password).await?;
    let password_ms = started.elapsed().as_millis();
    let worker = app.clone();
    tauri::async_runtime::spawn_blocking(move || open_verified(&worker, &key, password_ms))
        .await.map_err(|error| error.to_string())??;
    #[cfg(windows)]
    crate::desktop::maximize_after_unlock(&app);
    Ok(())
}

fn open_verified(worker: &AppHandle, key: &DataKey, password_ms: u128) -> Result<(), String> {
    let hub = worker.state::<Hub>();
    let store = worker.state::<Store>();
    let opened = std::time::Instant::now();
    store.open_with_key(key.clone(), false)?;
    let runtime = std::time::Instant::now();
    if let Err(error) = hub.open_runtime(&store, key) {
        store.set_key(None);
        return Err(error);
    }
    let pending = std::time::Instant::now();
    hub.opened(worker, &store);
    if std::env::var_os("HUB_PERF").is_some() {
        eprintln!("unlock ms: password={password_ms}, store={}, sync={}, pending={}",
            (runtime-opened).as_millis(), (pending-runtime).as_millis(), pending.elapsed().as_millis());
    }
    Ok(())
}

#[tauri::command]
pub async fn unlock_with_recovery(app: AppHandle, hub: State<'_, Hub>, store: State<'_, Store>, code: String, new_password: String) -> Result<(), String> {
    let kf = hub.read_keys().ok_or("Хаб ещё не настроен")?;
    check_password(&new_password)?;
    let key = crypto::unlock_recovery(&kf, &code)?;
    let kf2 = crypto::change_password(&kf, &key, &new_password)?;
    hub.write_keys(&kf2)?;
    #[cfg(target_os = "android")]
    for path in [hub.base.join("bio.sealed"),hub.device_entry_path()] {let _=fs::remove_file(path);}
    store.open_with_key(key.clone(), false)?;
    hub.open_runtime(&store, &key)?;
    hub.opened(&app, &store);
    hub.rt().keys_pending = true;
    hub.poke();
    #[cfg(windows)]
    crate::desktop::maximize_after_unlock(&app);
    #[cfg(not(windows))]
    let _ = app;
    Ok(())
}

#[tauri::command]
pub async fn change_password(hub: State<'_, Hub>, store: State<'_, Store>, old_password: Option<String>, new_password: String) -> Result<Option<String>, String> {
    let kf = hub.read_keys().ok_or("Хаб ещё не настроен")?;
    check_password(&new_password)?;
    let enabling = old_password.is_none();
    let password = match old_password {
        Some(password) => password,
        None => {
            store.data_key()?;
            hub.device_password(&kf).ok_or("Введите действующий пароль")?.to_string()
        }
    };
    let key = derive_password_key(kf.clone(), password).await.map_err(|_| "Старый пароль неверный".to_string())?;
    let mut next = crypto::change_password(&kf, &key, &new_password)?;
    let mut rt = hub.rt();
    let current = hub.read_keys().ok_or("Локальный файл ключей не читается")?;
    if current.id != kf.id || current.by_password != kf.by_password { return Err("Пароль уже изменился".into()); }
    next.by_recovery = current.by_recovery;
    let (next, recovery) = if enabling {
        let (file, code) = crypto::rotate_recovery(&next, &key);
        (file, Some(code))
    } else { (next, None) };
    hub.write_keys(&next)?;
    #[cfg(target_os="android")]
    let _=fs::remove_file(hub.base.join("bio.sealed"));
    if enabling { let _ = fs::remove_file(hub.device_entry_path()); }
    rt.keys_pending = true;
    hub.poke();
    Ok(recovery)
}

#[tauri::command]
pub async fn rotate_recovery(hub: State<'_, Hub>, store: State<'_, Store>, password: String) -> Result<String, String> {
    store.data_key()?;
    let original = hub.read_keys().ok_or("Хаб ещё не настроен")?;
    let key = derive_password_key(original.clone(), password).await?;
    let _local = hub.rt();
    store.data_key()?;
    let current = hub.read_keys().ok_or("Локальный файл ключей не читается")?;
    if current.id != original.id || current.by_password != original.by_password || current.by_recovery != original.by_recovery {
        return Err("Ключи изменились. Откройте настройки снова".into());
    }
    let (keys, code) = crypto::rotate_recovery(&current, &key);
    let change = RecoveryUpdate { hub_id: keys.id.clone(), wrap: keys.by_recovery.clone() };
    hub.write_keys(&keys)?;
    if let Err(error) = store.set_json("hub", RECOVERY_UPDATE, &json!(change)) {
        hub.write_keys(&current)?;
        return Err(error);
    }
    hub.poke();
    Ok(code)
}

#[tauri::command]
pub fn lock(_app: AppHandle, hub: State<'_, Hub>, store: State<'_, Store>) -> Result<(), String> {
    let _setup = hub.setup.lock().unwrap_or_else(|e| e.into_inner());
    hub.login.0.lock().unwrap_or_else(|e| e.into_inner()).take();
    #[cfg(desktop)]
    if let Err(error) = _app.state::<crate::chronos_quick::ChronosQuick>().view(&store) {
        eprintln!("[хаб] снимок Хроноса не сохранён: {error}");
    }
    {
        let mut rt = hub.rt();
        if store.is_open() {
            let _ = hub.save_runtime(&store, &mut rt);
        }
        *rt = Runtime { generation: rt.generation + 1, ..Runtime::default() };
    }
    store.set_key(None);
    crate::clear_package_sessions(&_app);
    #[cfg(desktop)]
    let _ = _app.emit_to(crate::desktop::CHRONOS_POPUP, "hub://chronos-store", ());
    Ok(())
}

/* ───────── команды: синхронизация ───────── */

#[tauri::command]
pub async fn sync_status(app: AppHandle) -> Result<SyncStatus, String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<Hub>().status(&app.state::<Store>()))
        .await.map_err(|e| e.to_string())
}

#[tauri::command]
pub fn sync_now(hub: State<'_, Hub>) {
    hub.poke();
}

#[tauri::command]
pub async fn sync_resume(window: tauri::WebviewWindow) -> Result<(), String> {
    crate::trusted_shell(&window)?;
    let hub = window.state::<Hub>();
    let store = window.state::<Store>();
    let mut rt = hub.rt();
    let state = rt.state.as_mut().ok_or("Состояние недоступно")?;
    if state.paused {
        state.paused = false;
        if let Err(e) = sync::save_sealed(
            &hub.sync_dir().join("state.json"),
            &store.data_key()?,
            state,
        ) {
            state.paused = true;
            return Err(e);
        }
    }
    drop(rt);
    hub.poke();
    Ok(())
}

#[tauri::command]
pub async fn sync_rebuild(
    window: tauri::WebviewWindow,
    token: Option<String>,
    point: Option<u64>,
) -> Result<crate::checkpoint::Diff, String> {
    crate::trusted_shell(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let app = window.app_handle();
        let hub = app.state::<Hub>();
        let store = app.state::<Store>();
        let (target, generation) = {
            let mut rt = hub.rt();
            let target = rt
                .target
                .clone()
                .ok_or("Сначала подключите облачное хранилище")?;
            if hub.busy.swap(true, Ordering::SeqCst) {
                return Err("Дождитесь окончания текущего обмена".into());
            }
            rt.progress.state = "running".into();
            rt.progress.phase = "rebuild";
            rt.progress.detail.clear();
            rt.progress.problem = None;
            rt.progress.retry_at = None;
            rt.progress.last_attempt = Some(now_ms());
            rt.progress.transfer = TransferProgress::default();
            (target, rt.generation)
        };
        let _ = app.emit("hub://sync", hub.status(&store));
        let session = store.session();
        let stamp = store.change_stamp();
        let txn = hub.base.join(".cloud-rebuild");
        let result = (|| {
            recover_cloud_rebuild(&hub.base).map_err(|e| e.to_string())?;
            let key = store.data_key()?;
            let local = hub.read_keys().ok_or("Локальный файл ключей не читается")?;
            let incoming = txn.join("incoming");
            let staged = Store::with_outbox(incoming.join("data"), incoming.join("sync/outbox"));
            let previous = hub
                .rt()
                .state
                .clone()
                .ok_or("Состояние синхронизации недоступно")?;
            let mut state = if let Some(id) = point {
                let mut saved = crate::checkpoint::stage(&hub.base, id, &key, &incoming)?;
                staged.open_with_key(key.clone(), false)?;
                staged.load_outbox()?;
                sync::absorb(&staged, &mut saved)?;
                saved.key_upload_pending = false;
                saved
            } else {
                let remote = remote_keys(&target)?.ok_or("Ключи Хаба не найдены в облаке")?;
                if local.id != remote.id {
                    return Err("В облаке находится другой Хаб".into());
                }
                let r = Rclone::with_crypt(&target, &key)?;
                staged.open_with_key(key.clone(), false)?;
                let mut state = sync::State::for_restore(PLATFORM);
                let mut report = sync::Report::default();
                sync::pull(&staged, &r, &mut state, &mut report, &mut |_, _, report| {
                    let progress = {
                        let mut rt = hub.rt();
                        if rt.generation != generation {
                            return Err(SyncError::msg("Сеанс восстановления завершён"));
                        }
                        rt.progress.transfer = TransferProgress::from(&*report);
                        rt.progress.clone()
                    };
                    let _ = app.emit("hub://sync-progress", progress);
                    Ok(())
                })
                .map_err(|err| err.message)?;
                if report.journals_found == Some(0)
                    || Some(report.journals_applied) != report.journals_found
                {
                    return Err("В облаке нет полной базы для восстановления".into());
                }
                let at = now_ms();
                state.last_sync = Some(at);
                state.last_downloaded = Some(sync::Transfer {
                    at,
                    count: report.received,
                });
                state.last_received = Some(sync::Transfer {
                    at,
                    count: report.applied,
                });
                state.check_against(&previous)?;
                state
            };
            let current = crate::backup::inspect(&store)?;
            let candidate = crate::backup::inspect(&staged)?;
            let mut diff = crate::checkpoint::compare(
                &current,
                &candidate,
                session,
                stamp,
                sync::pending_info(&store, &previous).0,
                point,
            );
            let Some(token) = token else {
                let mut rt = hub.rt();
                if rt.generation != generation
                    || store.session() != session
                    || store.change_stamp() != stamp
                {
                    return Err("Данные изменились. Повторите сравнение.".into());
                }
                rt.progress.state = "idle".into();
                rt.progress.phase = "";
                return Ok(diff);
            };
            diff.confirmed(&token)?;
            // Сохраняем текущее состояние отзыва ключа даже при возврате старой базы.
            if point.is_some() {
                match store.get_json("hub", RECOVERY_UPDATE)? {
                    Some(v) => staged.set_json_quiet("hub", RECOVERY_UPDATE, &v)?,
                    None => staged.remove_quiet("hub", RECOVERY_UPDATE)?,
                }
            }
            state.retain_sequences(&previous);
            state.attach(&staged);
            let incoming_sync = txn.join("incoming/sync");
            fs::create_dir_all(incoming_sync.join("outbox")).map_err(|e| e.to_string())?;
            sync::save_sealed(&incoming_sync.join("state.json"), &key, &state)?;
            let mut rt = hub.rt();
            if rt.generation != generation {
                return Err("Сеанс восстановления завершён".into());
            }
            if rt.keys_pending {
                return Err("Сначала завершите обмен ключами".into());
            }
            store.install_cloud_data(session, stamp, &staged, || {
                crate::checkpoint::save(&hub.base, &key, &previous)?;
                if let Err(error) = install_cloud_rebuild(&hub.base, &txn) {
                    recover_cloud_rebuild(&hub.base).map_err(|rollback| {
                        format!("{error}. Возврат базы при запуске: {rollback}")
                    })?;
                    return Err(error);
                }
                Ok(())
            })?;
            rt.device = state.device.clone();
            rt.state = Some(state);
            rt.keys_pending = false;
            rt.progress.state = "idle".into();
            rt.progress.phase = "";
            diff.installed = true;
            drop(rt);
            crate::checkpoint::expire(&hub.base, &key);
            Ok(diff)
        })();
        if let Err(error) = &result {
            let mut rt = hub.rt();
            if rt.generation == generation {
                rt.progress.state = "error".into();
                rt.progress.problem = Some(SyncError::msg(error));
                rt.progress.retry_at = Some(now_ms().saturating_add(RETRY_MS));
            }
        } else if result.as_ref().is_ok_and(|d| d.installed) {
            crate::clear_package_sessions(app);
            app.state::<crate::reminders::Reminders>().changed();
            #[cfg(desktop)]
            app.state::<crate::chronos_quick::ChronosQuick>().changed();
        }
        if !txn.join("ready").exists() || txn.join("committed").exists() {
            let _ = recover_cloud_rebuild(&hub.base);
        }
        hub.busy.store(false, Ordering::SeqCst);
        let _ = app.emit("hub://sync", hub.status(&store));
        result
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn sync_activity(hub: State<'_, Hub>, foreground: bool, online: Option<bool>) {
    let was_foreground = hub.foreground.swap(foreground, Ordering::SeqCst);
    let (flags, wake) = &hub.wake;
    let mut flags = flags.lock().unwrap_or_else(|e| e.into_inner());
    flags.activity = true;
    flags.online |= online.unwrap_or(false);
    flags.resumed |= foreground && !was_foreground;
    wake.notify_all();
}

/// Проверка без Google: HUB_SYNC_LOCAL=<папка> — «Drive» изображает обычная папка (только для тестов).
fn test_target(t: Target) -> Target {
    match (t.token.strip_prefix("local:"), std::env::var("HUB_SYNC_LOCAL")) {
        (Some(p), Ok(_)) => Target { kind: "local".into(), path: p.to_string(), ..Default::default() },
        _ => t,
    }
}

// rclone принимает ответ Google на одном порту, поэтому вход может быть только один.
#[derive(Default, Clone)]
pub struct DriveAuth(std::sync::Arc<std::sync::atomic::AtomicU8>);

const AUTH_IDLE: u8 = 0;
const AUTH_RUNNING: u8 = 1;
const AUTH_CANCELLED: u8 = 2;

#[tauri::command]
pub fn drive_cancel(auth: State<'_, DriveAuth>) {
    let _ = auth.0.compare_exchange(AUTH_RUNNING, AUTH_CANCELLED, Ordering::SeqCst, Ordering::SeqCst);
}

/// Вход в Google через rclone: браузер с запросом прав drive.file, ответ ловит rclone на 127.0.0.1:53682.
#[tauri::command]
pub async fn drive_authorize(app: AppHandle, auth: State<'_, DriveAuth>, client_id: String, client_secret: String) -> Result<String, String> {
    if let Ok(p) = std::env::var("HUB_SYNC_LOCAL") {
        return Ok(format!("local:{p}"));
    }
    use tauri_plugin_opener::OpenerExt;
    let auth = auth.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        auth.0.compare_exchange(AUTH_IDLE, AUTH_RUNNING, Ordering::SeqCst, Ordering::SeqCst)
            .map_err(|_| "Вход в Google уже начат")?;
        let result = rclone::authorize(&client_id, &client_secret, move |url| {
            let _ = app.opener().open_url(url, None::<&str>);
        }, || auth.0.load(Ordering::SeqCst) == AUTH_CANCELLED);
        auth.0.store(AUTH_IDLE, Ordering::SeqCst);
        result
    }).await.map_err(|e| e.to_string())?
}

fn remote_keys(t: &Target) -> Result<Option<KeyFile>, String> {
    let base = Rclone::base(t)?;
    let o = base.run(&["cat", &rclone::base_path(t, "keys.json")], None);
    if !o.ok {
        if o.offline() {
            return Err("Нет связи с Drive".into());
        }
        if o.not_found() {
            return Ok(None);
        }
        return Err(o.err());
    }
    crate::profile::parse(&o.stdout).map(Some).map_err(|e| format!("Файл ключей на Drive не читается. {e}"))
}

/// Подключить синхронизацию на настроенном хабе. Если на Drive хаба ещё нет — это первое устройство.
#[tauri::command]
pub async fn sync_connect(hub: State<'_, Hub>, store: State<'_, Store>, target: Target) -> Result<String, String> {
    let session = store.session();
    let target = test_target(target);
    let key = store.data_key()?;
    let local = hub.read_keys().ok_or("Хаб ещё не настроен")?;
    if hub.device_password(&local).is_some() { return Err("Чтобы подключить Google Drive, включите пароль в настройках безопасности".into()); }
    let first = match remote_keys(&target)? {
        None => true,
        Some(kf) if kf.id == local.id => false,
        Some(_) => return Err("На этом Drive уже есть другой хаб. Сохраните местную базу и используйте отдельный чистый профиль. Выберите «Подключить к существующему».".into()),
    };
    if first {
        // Отсутствие keys.json ещё не означает, что каталог пуст. Проверяем
        // исходный каталог, чтобы увидеть и данные с другим ключом шифрования.
        let base = Rclone::base(&target)?;
        let listing = base.run(&["lsf", "--recursive", "--files-only", &rclone::base_path(&target, "crypt")], None);
        if !listing.ok && !listing.not_found() { return Err(listing.err()); }
        if !listing.stdout.is_empty() {
            return Err("На Drive есть данные Хаба без файла ключей. Проверьте прежнее подключение или выберите пустое хранилище.".into());
        }
    }
    // проверка, что crypt работает (и rclone на месте), до сохранения
    let r = Rclone::with_crypt(&target, &key)?;
    let o = r.run(&["mkdir", &format!("{}:hub", rclone::CRYPT)], None);
    if !o.ok {
        return Err(o.err());
    }
    {
        let mut rt = hub.rt();
        if hub.busy.load(Ordering::SeqCst) || store.session() != session {
            return Err("Сеанс изменился или идёт обмен. Повторите подключение.".into());
        }
        let st = rt.state.as_mut().ok_or("Состояние синхронизации недоступно")?;
        if first {
            sync::prepare_empty_target(&store, st)?;
            // База bisync от прежнего Drive не описывает новую папку.
            for folder in rt.folders.values_mut() {
                folder.started = false;
                folder.last_sync = None;
                folder.problem = None;
            }
        } else {
            st.bootstrapped = true;
        }
        rt.target = Some(target);
        rt.rclone = Some(r);
        rt.keys_pending = first;
        hub.save_runtime(&store, &mut rt)?;
    }
    hub.poke();
    Ok(if first { "first".into() } else { "rejoined".into() })
}

/// Новое устройство: ключи берутся с Drive, пароль — тот же, что на первом устройстве.
#[tauri::command]
pub async fn setup_join(app: AppHandle, hub: State<'_, Hub>, store: State<'_, Store>, target: Target, password: String) -> Result<(), String> {
    let _setup = hub.setup.lock().unwrap_or_else(|e| e.into_inner());
    hub.can_initialize(false)?;
    let target = test_target(target);
    let kf = remote_keys(&target)?.ok_or("Хаб не видит существующую папку «Hub». Войдите в тот же аккаунт Google с Client ID и Client Secret с первого устройства. На первом устройстве дождитесь синхронизации.")?;
    let key = crypto::unlock_password(&kf, &password)?;
    hub.write_keys(&kf)?;
    store.open_with_key(key.clone(), false)?;
    hub.open_runtime(&store, &key)?;
    hub.opened(&app, &store);
    {
        let mut rt = hub.rt();
        rt.target = Some(target);
        if let Some(st) = rt.state.as_mut() {
            st.bootstrapped = true;
        }
        hub.save_runtime(&store, &mut rt)?;
    }
    let _ = app.emit("hub://sync", hub.status(&store));
    hub.poke();
    Ok(())
}

#[tauri::command]
pub fn sync_disconnect(hub: State<'_, Hub>, store: State<'_, Store>) -> Result<(), String> {
    let mut rt = hub.rt();
    if hub.busy.load(Ordering::SeqCst) {
        return Err("Дождитесь окончания синхронизации перед отключением".into());
    }
    rt.target = None;
    rt.rclone = None;
    hub.save_runtime(&store, &mut rt)
}

/// OAuth-пара текущего подключения, без токена и только после повторного ввода пароля.
#[tauri::command]
pub async fn sync_saved_drive_client(app: AppHandle, password: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let hub = app.state::<Hub>();
        let store = app.state::<Store>();
        if !store.is_open() {
            return Err("Сначала разблокируйте Хаб".into());
        }
        let kf = hub.read_keys().ok_or("Хаб ещё не настроен")?;
        crypto::unlock_password(&kf, &password)?;
        let rt = hub.rt();
        let target = rt.target.as_ref().filter(|t| t.kind == "drive")
            .ok_or("На этом устройстве нет сохранённого подключения Google Drive")?;
        if target.client_id.trim().is_empty() || target.client_secret.trim().is_empty() {
            return Err("В этом подключении нет сохранённой пары Client ID и Client Secret".into());
        }
        Ok(json!({ "clientId": &target.client_id, "clientSecret": &target.client_secret }))
    }).await.map_err(|e| e.to_string())?
}

/// Пароли crypt для обычного rclone — только после повторного ввода пароля хаба.
#[tauri::command]
pub async fn sync_rclone_passwords(hub: State<'_, Hub>, password: String) -> Result<Value, String> {
    let kf = hub.read_keys().ok_or("Хаб ещё не настроен")?;
    let key = crypto::unlock_password(&kf, &password)?;
    let (p1, p2) = rclone::crypt_passwords(&key);
    Ok(json!({ "password": p1, "password2": p2, "remote": "Hub/crypt" }))
}

/* ───────── команды: папки ───────── */

fn folder_def(store: &Store, id: &str) -> Result<FolderDef, String> {
    let v = store.get_json("hub", &format!("sync-folders/{id}"))?.ok_or("нет такой папки")?;
    serde_json::from_value(v).map_err(|e| e.to_string())
}

fn check_dir(path: &str) -> Result<PathBuf, String> {
    let p = PathBuf::from(path.trim());
    if !p.is_absolute() {
        return Err("Нужен полный путь к папке".into());
    }
    fs::create_dir_all(&p).map_err(|e| {
        if e.kind() == std::io::ErrorKind::PermissionDenied {
            "Нет доступа к папке. На телефоне: Настройки → Приложения → Хаб → «Доступ ко всем файлам»".to_string()
        } else {
            format!("{}: {e}", p.display())
        }
    })?;
    fs::read_dir(&p).map_err(|e| format!("Папка не читается: {e}. На телефоне нужен «Доступ ко всем файлам» для хаба"))?;
    Ok(p)
}

/// Пометить папку: метка .hubsync в папке, описание — в данных хаба (другие устройства его увидят).
#[tauri::command]
pub async fn folder_add(hub: State<'_, Hub>, store: State<'_, Store>, path: String, name: String, mode: String, exclude: Vec<String>) -> Result<String, String> {
    let p = check_dir(&path)?;
    let name = if name.trim().is_empty() { p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or("Папка".into()) } else { name.trim().to_string() };
    let def = match sync::read_marker(&p).and_then(|m| m.get("id").and_then(Value::as_str).map(str::to_string)) {
        Some(id) if store.get_json("hub", &format!("sync-folders/{id}"))?.is_some() => folder_def(&store, &id)?,
        _ => FolderDef { id: sync::folder_id(&name), name, mode: if mode == "backup" { "backup".into() } else { "two-way".into() }, exclude },
    };
    sync::write_marker(&p, &def)?;
    store.set_json("hub", &format!("sync-folders/{}", def.id), &serde_json::to_value(&def).map_err(|e| e.to_string())?)?;
    let mut rt = hub.rt();
    rt.folders.insert(def.id.clone(), LocalFolder { path: p.to_string_lossy().to_string(), started: false, problem: None, last_sync: None });
    hub.save_runtime(&store, &mut rt)?;
    Ok(def.id)
}

/// Папка с другого устройства: куда её положить здесь.
#[tauri::command]
pub async fn folder_place(hub: State<'_, Hub>, store: State<'_, Store>, id: String, path: String) -> Result<(), String> {
    folder_def(&store, &id)?;
    let p = check_dir(&path)?;
    let mut rt = hub.rt();
    rt.folders.insert(id, LocalFolder { path: p.to_string_lossy().to_string(), started: false, problem: None, last_sync: None });
    hub.save_runtime(&store, &mut rt)
}

fn with_rclone<T>(hub: &Hub, store: &Store, f: impl FnOnce(&Rclone) -> T) -> Result<T, String> {
    let mut rt = hub.rt();
    hub.rclone(store, &mut rt)?;
    let r = rt.rclone.as_ref().expect("rclone есть").clone();
    drop(rt);
    Ok(f(&r))
}

fn local_folder(hub: &Hub, id: &str) -> Result<LocalFolder, String> {
    hub.rt().folders.get(id).cloned().filter(|f| !f.path.is_empty()).ok_or_else(|| "Папка ещё не выбрана на этом устройстве".to_string())
}

/// Пробный прогон: что уйдёт, что придёт, что различается. Ничего не меняет.
#[tauri::command]
pub async fn folder_preview(hub: State<'_, Hub>, store: State<'_, Store>, id: String) -> Result<sync::Preview, String> {
    let def = folder_def(&store, &id)?;
    let lf = local_folder(&hub, &id)?;
    with_rclone(&hub, &store, |r| sync::folder_preview(r, &def, Path::new(&lf.path)))?.map_err(|e| e.message)
}

/// Запустить синхронизацию папки. action: "start" (первая, после пробного прогона, или восстановление),
/// "force" (подтверждённое массовое удаление), "sync" (обычная).
#[tauri::command]
pub async fn folder_sync(app: AppHandle, hub: State<'_, Hub>, store: State<'_, Store>, id: String, action: String) -> Result<Vec<String>, String> {
    let def = folder_def(&store, &id)?;
    let mut lf = local_folder(&hub, &id)?;
    let wd = hub.sync_dir().join("bisync").join(&id);
    let res = with_rclone(&hub, &store, |r| sync::folder_sync(r, &def, Path::new(&lf.path), &wd, action == "start", action == "force"))?;
    let out = match res {
        Ok(rep) => {
            lf.started = true;
            lf.problem = None;
            lf.last_sync = Some(now_ms());
            Ok(rep.conflicts)
        }
        Err(e) => {
            let m = e.message.clone();
            lf.problem = Some(e);
            Err(m)
        }
    };
    {
        let mut rt = hub.rt();
        rt.folders.insert(id, lf);
        hub.save_runtime(&store, &mut rt)?;
    }
    let _ = app.emit("hub://sync", hub.status(&store));
    out
}

#[tauri::command]
pub fn folder_resolve(hub: State<'_, Hub>, id: String, keep: String) -> Result<String, String> {
    let lf = local_folder(&hub, &id)?;
    let r = sync::resolve_conflict(Path::new(&lf.path), &keep)?;
    hub.poke();
    Ok(r)
}

/// Перестать синхронизировать папку на этом устройстве (файлы и копия на Drive остаются).
#[tauri::command]
pub fn folder_forget(hub: State<'_, Hub>, store: State<'_, Store>, id: String) -> Result<(), String> {
    let mut rt = hub.rt();
    rt.folders.remove(&id);
    hub.save_runtime(&store, &mut rt)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn setup_never_overwrites_a_damaged_profile() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path();
        let hub = Hub::new(base.to_owned());
        let data = base.join("data");
        fs::create_dir_all(data.join("hub")).unwrap();
        assert!(hub.can_initialize(false).is_ok());
        fs::write(data.join("hub/note.json"), b"{}").unwrap();
        assert!(hub.can_initialize(true).is_ok());
        assert!(hub.can_initialize(false).is_err());
        let note = crypto::seal(&DataKey::random(), b"private");
        fs::write(data.join("hub/note.json"), &note).unwrap();
        assert!(hub.can_initialize(true).is_err());
        for path in [base.join("keys.json"), data.join(".restore-keys")] {
            fs::write(&path, b"broken").unwrap();
            assert!(hub.can_initialize(true).is_err());
            assert!(hub.can_initialize(false).is_err());
            assert_eq!(fs::read(&path).unwrap(), b"broken");
            fs::remove_file(path).unwrap();
        }
        assert_eq!(fs::read(data.join("hub/note.json")).unwrap(), note);
        fs::write(data.join("hub/note.json"), b"{}").unwrap();
        fs::write(data.join(".records-v2"), b"broken").unwrap();
        assert!(hub.can_initialize(true).is_err());
    }

    #[test]
    fn device_entry_only_opens_the_original_password_wrapper() {
        let directory = tempfile::tempdir().unwrap();
        let hub = Hub::new(directory.path().to_path_buf());
        let local = "local device credential";
        let password = "new user password";
        let created = crypto::create(local).unwrap();
        hub.write_device_password(&created.file, local).unwrap();
        let entry = hub.device_password(&created.file).unwrap();
        let key = crypto::unlock_password(&created.file, &entry).unwrap();
        let encrypted = crypto::seal(&key, b"saved note");
        let protected = crypto::change_password(&created.file, &key, password).unwrap();
        let (protected, recovery) = crypto::rotate_recovery(&protected, &key);

        assert!(hub.device_password(&protected).is_none());
        let unlocked = crypto::unlock_password(&protected, password).unwrap();
        assert_eq!(crypto::open(&unlocked, &encrypted).unwrap(), b"saved note");
        let recovered = crypto::unlock_recovery(&protected, &recovery).unwrap();
        assert_eq!(crypto::open(&recovered, &encrypted).unwrap(), b"saved note");
    }

    #[test]
    fn password_rule() {
        assert!(check_password("коротко").is_err());
        assert!(check_password("достаточно длинный").is_ok());
    }
}
