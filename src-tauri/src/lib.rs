//! Ядро хаба: зашифрованные файлы данных, пароль и замок, синхронизация через rclone,
//! список приложений, протокол hubapp:// для песочниц, уведомления, Ctrl+Alt+Пробел.

mod backup;
mod attachment;
mod checkpoint;
#[cfg(test)]
mod load_test;
mod automatic;
mod profile;
mod branding;
#[cfg(any(desktop, target_os = "android"))]
mod chronos_quick;
pub mod crypto;
#[cfg(desktop)]
pub mod desktop;
pub mod hubsvc;
pub mod packages;
mod extension_signing;
pub mod quick;
pub mod rclone;
mod reminders;
mod note_drop;
mod alarm;
pub mod sync;
pub mod safe_files;
mod store;
#[cfg(target_os = "android")]
mod system_bars;
#[cfg(target_os = "android")]
mod chronos_widget;
#[cfg(any(target_os = "android", test))]
mod share_pending;
mod updates;
#[cfg(windows)]
mod windows_icon;

use serde::Serialize;
use serde_json::Value;
use std::fs;
#[cfg(target_os = "android")]
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use store::{Dump, RecordPreview, Stat, Store};
use sync::Clock;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Manager, State, WebviewWindow};

struct Paths {
    data: PathBuf,
    apps: PathBuf,
}

/* ───────── данные ───────── */

#[tauri::command]
async fn data_dump(app: AppHandle, ns: String, prefix: Option<String>, search: Option<bool>, startup: Option<bool>, home_since: Option<u64>) -> Result<Dump, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = app.state::<Store>();
        if let Some(since) = home_since.filter(|_| ns == "chronos") {
            return store.history_since(since);
        }
        match prefix {
            Some(prefix) if search == Some(true) => store.search_dump(&ns, &prefix),
            Some(prefix) => store.dump_prefix(&ns, &prefix),
            None if startup == Some(true) => store.startup(&ns),
            None => store.dump(&ns),
        }
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
async fn data_dump_keys(app: AppHandle, ns: String, keys: Vec<String>) -> Result<Dump, String> {
    if keys.len() > 256 { return Err("Слишком много ключей в одном запросе".into()); }
    tauri::async_runtime::spawn_blocking(move || app.state::<Store>().dump_keys(&ns, &keys))
        .await.map_err(|error| error.to_string())?
}

#[tauri::command]
async fn report_series(window: WebviewWindow, input: Value) -> Result<Value, String> {
    trusted_shell(&window)?;
    let app = window.app_handle().clone();
    let session = app.state::<Store>().session();
    tauri::async_runtime::spawn_blocking(move || {
        let store = app.state::<Store>();
        if !store.is_open() || store.session() != session { return Err("Сеанс завершён".into()); }
        let result = store::report_series(input)?;
        if !store.is_open() || store.session() != session { return Err("Сеанс завершён".into()); }
        Ok(result)
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
async fn rank_search(window: WebviewWindow, query: String, nodes: store::SearchNodes, filter: Option<store::SearchFilter>) -> Result<store::Ranking, String> {
    trusted_shell(&window)?;
    let app = window.app_handle().clone();
    let session = app.state::<Store>().session();
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<Store>().rank_search(session, query, nodes, filter)
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
async fn search_candidates(window: WebviewWindow, ns: String, queries: Vec<Vec<String>>, linked: Vec<String>) -> Result<serde_json::Map<String,serde_json::Value>, String> {
    trusted_shell(&window)?;
    let app = window.app_handle().clone();
    let session = app.state::<Store>().session();
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<Store>().search_candidates(session, &ns, queries, linked)
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
async fn dashboard(window: WebviewWindow, ns: String, dates: Vec<String>) -> Result<Value, String> {
    trusted_shell(&window)?;
    let app = window.app_handle().clone();
    let session = app.state::<Store>().session();
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<Store>().dashboard(session, &ns, &dates)
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
async fn activity_suggestions(window: WebviewWindow, query: String) -> Result<Vec<String>, String> {
    #[cfg(desktop)]
    let popup = window.label() == desktop::CHRONOS_POPUP;
    #[cfg(not(desktop))]
    let popup = false;
    if !popup { trusted_shell(&window)?; }
    let app = window.app_handle().clone();
    let session = app.state::<Store>().session();
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<Store>().activity_suggestions(session, &query)
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
async fn category_range(window: WebviewWindow, bounds: Vec<u64>, now: u64, settings: Value, allowed: Vec<String>, check: Option<String>) -> Result<Value, String> {
    trusted_shell(&window)?;
    let app = window.app_handle().clone();
    let session = app.state::<Store>().session();
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<Store>().category_range(session, &bounds, now, &settings, allowed, check)
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
async fn calendar_range(window: WebviewWindow, query: store::CalendarRange) -> Result<Value, String> {
    trusted_shell(&window)?;
    let app = window.app_handle().clone();
    let session = app.state::<Store>().session();
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<Store>().calendar_range(session, query)
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
async fn journal(window: WebviewWindow, bounds: Vec<u64>, now: u64) -> Result<Value, String> {
    trusted_shell(&window)?;
    let app = window.app_handle().clone();
    let session = app.state::<Store>().session();
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<Store>().journal(session, &bounds, now)
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
async fn history_report(window: WebviewWindow, bounds: Vec<u64>, home: bool, now: u64, chart: Option<store::Chart>) -> Result<serde_json::Value, String> {
    trusted_shell(&window)?;
    let app = window.app_handle().clone();
    let session = app.state::<Store>().session();
    tauri::async_runtime::spawn_blocking(move || {
        let store = app.state::<Store>();
        if session != store.session() { return Err("Сеанс завершён".into()); }
        let result = match chart {
            Some(options) if !home => store.chart_report(&bounds, now, options),
            _ => store.history_report(&bounds, home, now),
        }?;
        if session != store.session() { return Err("Сеанс завершён".into()); }
        Ok(result)
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
async fn knowledge_note_metadata(window: WebviewWindow) -> Result<serde_json::Map<String, Value>, String> {
    trusted_shell(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<Store>().json_fields("knowledge", "notes", &["id", "vaultId", "folderId", "title", "updatedAt", "deleted", "trashedAt","createdAt","sourceCaptureId","sourceCapturedAt","private","hidden","archived","conflict","deletedAt","purged","purging"])
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
async fn data_get(window: WebviewWindow, store: State<'_, Store>, ns: String, key: String) -> Result<Option<Value>, String> {
    if window.label() != "main" && !(window.label() == "chronos-popup" && ns == "hub"
        && (key == "settings" || key.strip_prefix("themes/").is_some_and(store::valid_ns))) {
        return Err("Эта запись недоступна в данном окне".into());
    }
    store.get_json(&ns, &key)
}

#[tauri::command]
async fn data_stat(store: State<'_, Store>, ns: String, key: String) -> Result<Option<Stat>, String> {
    store.stat(&ns, &key)
}

#[tauri::command]
async fn data_preview(store: State<'_, Store>, ns: String, key: String) -> Result<RecordPreview, String> {
    store.record_preview(&ns, &key)
}

#[tauri::command]
async fn data_batch(window: WebviewWindow, request: Request<'_>) -> Result<Vec<Option<Clock>>, String> {
    trusted_shell(&window)?;
    let session = window.state::<Store>().session();
    let InvokeBody::Raw(packet) = request.body() else { return Err("Ожидался пакет изменений".into()); };
    let packet = packet.clone();
    let app = window.app_handle().clone();
    let (ns, keys, revisions) = tauri::async_runtime::spawn_blocking(move ||
        app.state::<Store>().apply_batch(session, &packet)
    ).await.map_err(|e| e.to_string())??;
    if keys.iter().any(|key| reminders::is_reminder_key(&ns, key)) {
        window.state::<reminders::Reminders>().changed();
    }
    #[cfg(desktop)]
    if ns == "chronos" {
        for key in &keys { desktop::chronos_data_changed(&window, key); }
    }
    Ok(revisions)
}

#[tauri::command]
async fn data_set(_window: WebviewWindow, store: State<'_, Store>, reminders: State<'_, reminders::Reminders>, ns: String, key: String, value: Value, basis: Option<Clock>) -> Result<Option<Clock>, String> {
    let revision = store.set_json_from(&ns, &key, &value, basis)?;
    if crate::reminders::is_reminder_key(&ns, &key) { reminders.changed(); }
    #[cfg(desktop)]
    if ns == "chronos" { desktop::chronos_data_changed(&_window, &key); }
    Ok(revision)
}

#[tauri::command]
async fn data_remove(_window: WebviewWindow, store: State<'_, Store>, reminders: State<'_, reminders::Reminders>, ns: String, key: String, basis: Option<Clock>) -> Result<Option<Clock>, String> {
    let revision = store.remove_from(&ns, &key, basis)?;
    if crate::reminders::is_reminder_key(&ns, &key) { reminders.changed(); }
    #[cfg(desktop)]
    if ns == "chronos" { desktop::chronos_data_changed(&_window, &key); }
    Ok(revision)
}

#[tauri::command]
async fn blob_get(store: State<'_, Store>, ns: String, key: String) -> Result<Response, String> {
    match store.get_blob(&ns, &key)? {
        Some(bytes) => Ok(Response::new(bytes)),
        None => Err(format!("нет данных: {key}")),
    }
}

/// Тело запроса — сами байты; пространство, ключ и тип — в заголовках hub-ns, hub-key, hub-type (ключ и тип — encodeURIComponent).
#[tauri::command]
async fn blob_put(store: State<'_, Store>, request: Request<'_>) -> Result<Option<Clock>, String> {
    let header = |name: &str| -> Result<String, String> {
        let raw = request.headers().get(name).ok_or(format!("нет заголовка {name}"))?;
        let s = raw.to_str().map_err(|e| e.to_string())?;
        percent_decode(s).ok_or(format!("заголовок {name} не читается"))
    };
    let (ns, key, mime) = (header("hub-ns")?, header("hub-key")?, header("hub-type").unwrap_or_default());
    let basis = if request.headers().contains_key("hub-basis") {
        Some(serde_json::from_str(&header("hub-basis")?).map_err(|_| "Версия данных не читается")?)
    } else { None };
    match request.body() {
        InvokeBody::Raw(bytes) => store.set_blob_from(&ns, &key, &mime, bytes, basis),
        InvokeBody::Json(_) => Err("ожидались байты".into()),
    }
}

#[tauri::command]
async fn save_attachment(window: WebviewWindow, record: Value) -> Result<bool, String> {
    trusted_shell(&window)?;
    let session = window.state::<Store>().session();
    let name = record["name"].as_str().ok_or("Укажите имя вложения")?
        .chars().map(|c| if c.is_control() || "<>:\"/\\|?*".contains(c) { '_' } else { c })
        .take(200).collect::<String>();
    if name.trim().is_empty() || name == "." || name == ".." { return Err("Недопустимое имя файла".into()); }
    let Some(path) = pick_export(&window, name, false).await? else { return Ok(false); };
    trusted_shell(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let store = app.state::<Store>();
        let mut reader = attachment::Attachment::open(&store, session, &record)?;
        write_export(&app, path, &mut reader)?;
        Ok(true)
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn save_export(window: WebviewWindow, request: Request<'_>) -> Result<bool, String> {
    trusted_shell(&window)?;
    let session = window.state::<Store>().session();
    let name = request.headers().get("hub-filename").and_then(|value| value.to_str().ok())
        .and_then(percent_decode).ok_or("Укажите имя файла")?;
    if name.trim().is_empty() || name == "." || name == ".." || name.chars().count() > 200 ||
        name.chars().any(|c| c.is_control() || "<>:\"/\\|?*".contains(c)) {
        return Err("Недопустимое имя файла".into());
    }
    let InvokeBody::Raw(bytes) = request.body() else { return Err("Ожидались данные файла".into()) };
    let open_pdf = request.headers().get("hub-open-pdf").is_some_and(|value| value == "1");
    if open_pdf && (!name.to_lowercase().ends_with(".pdf") || bytes.len() > 32 * 1024 * 1024 || !bytes.starts_with(b"%PDF-")) {
        return Err("Выберите файл PDF до 32 МБ".into());
    }
    let path = pick_export(&window, name, false).await?;
    let Some(path) = path else { return Ok(false) };
    trusted_shell(&window)?;
    if window.state::<Store>().session() != session { return Err("Сеанс сохранения завершён".into()); }
    if open_pdf {
        validate_pdf_export_path(&path)?;
        write_export(window.app_handle(), path.clone(), &mut std::io::Cursor::new(bytes))?;
        open_pdf_export(window.app_handle(), path).await?;
    } else {
        write_export(window.app_handle(), path, &mut std::io::Cursor::new(bytes))?;
    }
    Ok(true)
}

fn validate_pdf_export_path(path: &tauri_plugin_dialog::FilePath) -> Result<(), String> {
    #[cfg(target_os = "android")]
    let valid = matches!(path, tauri_plugin_dialog::FilePath::Url(url) if url.scheme() == "content");
    #[cfg(not(target_os = "android"))]
    let valid = path.clone().into_path().ok().and_then(|path| path.extension()?.to_str().map(str::to_owned))
        .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"));
    if valid { Ok(()) } else { Err("Выберите место сохранения файла PDF".into()) }
}

async fn open_pdf_export(app: &AppHandle, path: tauri_plugin_dialog::FilePath) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let tauri_plugin_dialog::FilePath::Url(uri) = path else { return Err("Файл PDF недоступен".into()); };
        system_bars::open_pdf(app, uri.as_str()).await
    }
    #[cfg(not(target_os = "android"))]
    {
        use tauri_plugin_opener::OpenerExt;
        let path = path.into_path().map_err(|error| error.to_string())?;
        app.opener().open_path(path.to_string_lossy(), None::<&str>).map_err(|error| format!("Файл сохранён. Не удалось открыть PDF: {error}"))
    }
}

async fn pick_export(window: &WebviewWindow, name: String, backup: bool) -> Result<Option<tauri_plugin_dialog::FilePath>, String> {
    use tauri_plugin_dialog::DialogExt;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let dialog = app.dialog().file().set_title("Сохранить файл").set_file_name(name);
        if backup { dialog.add_filter("Резервная копия Хаба", &["zip"]).blocking_save_file() }
        else { dialog.blocking_save_file() }
    }).await.map_err(|error| error.to_string())
}

fn write_export(
    _app: &AppHandle, path: tauri_plugin_dialog::FilePath, source: &mut impl std::io::Read,
) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        use tauri_plugin_fs::{FsExt, OpenOptions};
        let mut options = OpenOptions::new();
        options.read(false).write(true).truncate(true).create(true);
        let mut file = _app.fs().open(path, options).map_err(|e| format!("Не удалось открыть выбранный файл: {e}"))?;
        std::io::copy(source, &mut file).and_then(|_| file.flush()).map_err(|e| format!("Не удалось записать файл: {e}"))?;
    }
    #[cfg(not(target_os = "android"))]
    {
        let path = path.into_path().map_err(|e| e.to_string())?;
        let dir = path.parent().ok_or("Не указана папка для сохранения")?;
        let mut file = tempfile::NamedTempFile::new_in(dir).map_err(|e| format!("Не удалось открыть выбранную папку: {e}"))?;
        std::io::copy(source, &mut file).and_then(|_| file.as_file().sync_all())
            .map_err(|e| format!("Не удалось записать файл: {e}"))?;
        file.persist(path).map_err(|e| format!("Не удалось сохранить файл: {e}"))?;
    }
    Ok(())
}

fn backup_progress(window: &WebviewWindow, phase: &str, count: Option<usize>) {
    use tauri::Emitter;
    let _ = window.emit("hub://backup-progress", serde_json::json!({ "phase": phase, "count": count }));
}

#[derive(Serialize)]
struct CaptureResult {
    status: &'static str,
}

#[tauri::command]
async fn quick_capture(
    window: WebviewWindow, hub: State<'_, hubsvc::Hub>, store: State<'_, Store>, text: String, files: Option<Vec<quick::CaptureFile>>,
) -> Result<CaptureResult, String> {
    use tauri::Emitter;
    let files = files.unwrap_or_default();
    #[cfg(desktop)]
    if window.label() != desktop::MINI { return Err("Доступно из окна записи мысли".into()); }
    #[cfg(target_os = "android")]
    if window.label() != "main" || !files.is_empty() {
        return Err("Из виджета можно сохранить только текст".into());
    }
    let captured = hub.quick().capture(&store, &text, &hub.device(), files)?;
    if let Some((item, revision)) = captured.saved {
        let _ = window.app_handle().emit_to("main", "hub://inbox-captured", serde_json::json!({ "item": item, "revision": revision }));
        hub.poke();
    }
    Ok(CaptureResult { status: captured.status })
}

#[tauri::command]
async fn storage_check(window: WebviewWindow) -> Result<backup::Inventory,String> {
    trusted_shell(&window)?;
    window.state::<hubsvc::Hub>().require_idle_transfer()?;
    let session=window.state::<Store>().session();
    tauri::async_runtime::spawn_blocking(move || {
        let db=window.state::<Store>();
        let inventory=backup::inspect(&db)?;
        if db.session()!=session {return Err("Сеанс завершён".into());}
        Ok(inventory)
    }).await.map_err(|e|e.to_string())?
}

#[tauri::command]
async fn backup_export(window: WebviewWindow, password: String) -> Result<bool, String> {
    trusted_shell(&window)?;
    window.state::<hubsvc::Hub>().require_idle_transfer()?;
    hubsvc::check_password(&password)?;
    let password = zeroize::Zeroizing::new(password);
    let session = window.state::<Store>().session();
    let worker = window.clone();
    let mut archive = tauri::async_runtime::spawn_blocking(move || {
        backup_progress(&worker, "export", None);
        let dir = worker.app_handle().path().app_cache_dir().map_err(|e| e.to_string())?;
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        backup::verified_archive(&dir, &worker.state::<Store>(), &password, |n| backup_progress(&worker, "export", Some(n)))
    }).await.map_err(|e| e.to_string())??;
    if window.state::<Store>().session() != session { return Err("Сеанс сохранения завершён".into()); }
    let day = quick::iso(store::now_ms());
    backup_progress(&window, "choose", None);
    let Some(path) = pick_export(&window, format!("Хаб-копия-{}.zip", &day[..10]), true).await? else { return Ok(false); };
    trusted_shell(&window)?;
    if window.state::<Store>().session() != session { return Err("Сеанс сохранения завершён".into()); }
    tauri::async_runtime::spawn_blocking(move || {
        use std::io::Seek;
        backup_progress(&window, "write", None);
        archive.rewind().map_err(|e| e.to_string())?;
        write_export(window.app_handle(), path, &mut archive)?;
        Ok(true)
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn data_conflict_blob(hub: State<'_, hubsvc::Hub>, store: State<'_, Store>, id: String, sha: String) -> Result<Response, String> {
    let conflict = store.get_json("hub", &format!("conflicts/{id}"))?.ok_or("Конфликт уже закрыт")?;
    if !conflict["variants"].as_array().is_some_and(|v| v.iter().any(|op| op["blob"].as_str() == Some(&sha))) {
        return Err("Версия файла больше недоступна в этом конфликте".into());
    }
    hub.conflict_blob(&store, &sha).map(Response::new)
}

/* ───────── приложения ───────── */

#[derive(Serialize)]
struct AppEntry {
    id: String,
    source: &'static str,
    manifest: Value,
}

fn valid_app_id(id: &str) -> bool {
    store::valid_ns(id) && id != "hub"
}

/// Встроенное приложение всегда сохраняет свой идентификатор и источник.
#[tauri::command]
async fn apps_list(app: AppHandle) -> Result<Vec<AppEntry>, String> {
    let session = app.state::<Store>().session();
    tauri::async_runtime::spawn_blocking(move || list_apps(&app, session))
        .await.map_err(|error| error.to_string())?
}

fn list_apps(app: &AppHandle, session: u64) -> Result<Vec<AppEntry>, String> {
    let paths = app.state::<Paths>();
    let resolver = app.asset_resolver();
    let mut out: Vec<AppEntry> = Vec::new();
    for &id in packages::BUILTIN_IDS {
        if let Some(manifest) = resolver.get(format!("/apps/{id}/manifest.json")).and_then(|a| serde_json::from_slice::<Value>(&a.bytes).ok()) {
            out.push(AppEntry { id: id.into(), source: "builtin", manifest });
        }
    }
    let store = app.state::<Store>();
    if !store.is_open() || store.session() != session { return Ok(out); }
    for (id, manifest) in packages::installed_apps(&store) {
        if valid_app_id(&id) && !out.iter().any(|a| a.id == id) {
            out.push(AppEntry { id, source: "installed", manifest });
        }
    }
    if let Ok(rd) = fs::read_dir(&paths.apps) {
        let mut dirs: Vec<_> = rd.flatten().collect();
        dirs.sort_by_key(|e| e.file_name());
        for entry in dirs {
            let id = entry.file_name().to_string_lossy().to_string();
            if !valid_app_id(&id) || out.iter().any(|a| a.id == id) { continue; }
            let Ok(file) = safe_files::open(&entry.path().join("manifest.json"), false) else { continue };
            let Ok(bytes) = safe_files::bounded_read(file, 64 * 1024) else { continue };
            if let Ok(manifest) = serde_json::from_slice::<Value>(&bytes) {
                if manifest["id"].as_str() == Some(id.as_str()) { out.push(AppEntry { id, source: "user", manifest }); }
            }
        }
    }
    if store.session() != session { return Err("Профиль изменился".into()); }
    Ok(out)
}

/* ───────── протокол hubapp:// ─────────
   /_hub/<путь>  — hub.css, токены, шрифты, hub-app.js (из собранного интерфейса, папка hub/)
   /<id>/<путь>  — файлы приложения: сначала своя папка, потом встроенное
   Ответы с Access-Control-Allow-Origin: *, потому что страницы приложений — в песочнице с «пустым» происхождением. */

fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            out.push(u8::from_str_radix(std::str::from_utf8(&b[i + 1..i + 3]).ok()?, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn mime_of(path: &str) -> &'static str {
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "txt" | "md" => "text/plain; charset=utf-8",
        "mp3" => "audio/mpeg",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

/// относительный путь без «..», корня и обратных косых
fn safe_rel(path: &str) -> Option<PathBuf> {
    if path.is_empty() || path.contains(['\\', '\0', ':']) {
        return None;
    }
    let p = Path::new(path);
    if p.components().all(|c| matches!(c, Component::Normal(_))) {
        Some(p.to_path_buf())
    } else {
        None
    }
}

fn serve(app: &AppHandle, uri_path: &str) -> Option<(Vec<u8>, String)> {
    let path = percent_decode(uri_path)?;
    let path = path.trim_start_matches('/');
    let (first, rest) = path.split_once('/')?;
    let rest = if rest.is_empty() || rest.ends_with('/') { format!("{rest}index.html") } else { rest.to_string() };
    let rel = safe_rel(&rest)?;
    let resolver = app.asset_resolver();
    if first == "_hub" {
        let a = resolver.get(format!("/hub/{rest}"))?;
        return Some((a.bytes, mime_of(&rest).to_string()));
    }
    if !valid_app_id(first) {
        return None;
    }
    if packages::BUILTIN_IDS.contains(&first) {
        let asset = resolver.get(format!("/apps/{first}/{rest}"))?;
        return Some((asset.bytes, mime_of(&rest).to_string()));
    }
    let store = app.state::<Store>();
    if !store.is_open() { return None; }
    if store.get_json("hub", &format!("apps/{first}/manifest")).ok()?.is_some() {
        return packages::app_file(&store, first, &rest).map(|bytes| (bytes, mime_of(&rest).to_string()));
    }
    let paths = app.state::<Paths>();
    let own = paths.apps.join(first);
    safe_files::open(&own.join("manifest.json"), false).ok()?;
    let file = safe_files::open(&own.join(rel), false).ok()?;
    let bytes = safe_files::bounded_read(file, packages::MAX_TOTAL).ok()?;
    Some((bytes, mime_of(&rest).to_string()))
}

#[derive(Default)]
struct AppDocuments(std::sync::Mutex<std::collections::BTreeMap<String, AppDocument>>);
struct AppDocument {
    app_id: String,
    html: Option<String>,
    csp: String,
    session: u64,
}

fn trusted_shell(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" || !window.state::<Store>().is_open() {
        return Err("Действие доступно в открытом главном окне Хаба".into());
    }
    Ok(())
}

#[tauri::command]
fn app_entry(window: WebviewWindow, id: String, entry: String) -> Result<String, String> {
    trusted_shell(&window)?;
    let relative = safe_rel(&entry).ok_or("Недопустимый путь страницы")?;
    if !valid_app_id(&id) || !matches!(relative.extension().and_then(|e| e.to_str()), Some("html" | "htm")) {
        return Err("Ожидалась HTML-страница приложения".into());
    }
    let path = format!("/{id}/{entry}");
    let (bytes, _) = serve(window.app_handle(), &path).ok_or("Страница приложения не найдена")?;
    String::from_utf8(bytes).map_err(|_| "Ожидалась страница UTF-8".into())
}

#[tauri::command]
fn app_document(window: WebviewWindow, frames: State<'_, AppDocuments>, id: String, token: String, html: String, csp: String) -> Result<(), String> {
    trusted_shell(&window)?;
    if !valid_app_id(&id) || token.len() != 32 || !token.bytes().all(|c| c.is_ascii_hexdigit())
        || html.len() as u64 > packages::MAX_TOTAL || csp.len() > 8192
        || tauri::http::HeaderValue::from_str(&csp).is_err() {
        return Err("Страница приложения не прошла проверку".into());
    }
    let mut frames = frames.0.lock().map_err(|e| e.to_string())?;
    frames.retain(|_, frame| frame.app_id != id);
    if frames.len() >= 128 { return Err("Слишком много открытых приложений".into()); }
    frames.insert(token, AppDocument { app_id: id, html: Some(html), csp, session: window.state::<Store>().session() });
    Ok(())
}

#[tauri::command]
fn app_document_close(window: WebviewWindow, frames: State<'_, AppDocuments>, token: String) -> Result<(), String> {
    trusted_shell(&window)?;
    frames.0.lock().map_err(|e| e.to_string())?.remove(&token);
    Ok(())
}

pub(crate) fn clear_package_sessions(app: &AppHandle) {
    if let Ok(mut frames) = app.state::<AppDocuments>().0.lock() { frames.clear(); }
    if let Ok(mut pending) = app.state::<PackageStaging>().0.lock() { *pending = None; }
}

fn hubapp_response(app: &AppHandle, request: &tauri::http::Request<Vec<u8>>) -> tauri::http::Response<Vec<u8>> {
    let mut builder = tauri::http::Response::builder()
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff");
    let path = request.uri().path();
    let origin = request.headers().get("origin").and_then(|value| value.to_str().ok());
    if request.method() == tauri::http::Method::GET {
        if path.starts_with("/_hub/") {
            builder = builder.header("Access-Control-Allow-Origin", "*");
            if let Some((bytes, mime)) = serve(app, path) {
                return builder.status(200).header("Content-Type", mime).body(bytes).unwrap();
            }
        } else if let Some((token, relative)) = path.strip_prefix("/_frames/").and_then(|path| path.split_once('/')) {
            let store = app.state::<Store>();
            let session = store.session();
            if store.is_open() && matches!(origin, None | Some("null")) {
                let frames = app.state::<AppDocuments>();
                let frame = frames.0.lock().ok().and_then(|mut frames| {
                    let frame = frames.get_mut(token)?;
                    if frame.session != session { return None; }
                    if relative == "__document" {
                        Some((frame.app_id.clone(), frame.html.take(), Some(frame.csp.clone())))
                    } else { Some((frame.app_id.clone(), None, None)) }
                });
                if let Some((id, html, csp)) = frame.filter(|_| store.session() == session) {
                    if let Some(csp) = csp {
                        if let Some(html) = html {
                            return builder.status(200).header("Content-Type", "text/html; charset=utf-8")
                                .header("Content-Security-Policy", csp).body(html.into_bytes()).unwrap();
                        }
                    } else if let Some((bytes, mime)) = serve(app, &format!("/{id}/{relative}")) {
                        return builder.status(200).header("Access-Control-Allow-Origin", "null")
                            .header("Content-Type", mime).body(bytes).unwrap();
                    }
                }
            }
        }
    }
    builder.status(404).header("Content-Type", "text/plain; charset=utf-8").body("не найдено".as_bytes().to_vec()).unwrap()
}

/* ───────── пакеты: приложения и темы из папки или zip ───────── */

/// Оболочка перечитывает данные хаба и список приложений (установка могла прийти не из её окна).
fn hub_changed(app: &AppHandle) {
    use tauri::Emitter;
    let _ = app.emit("hub://data-changed", serde_json::json!({ "namespaces": ["hub"] }));
}

#[derive(Default)]
struct PackageStaging(std::sync::Mutex<Option<StagedPackage>>);
struct StagedPackage {
    token: String,
    at: std::time::Instant,
    pkg: packages::Package,
    session: u64,
    trust: Value,
}

#[tauri::command]
async fn package_inspect(window: WebviewWindow, store: State<'_, Store>, pending: State<'_, PackageStaging>, path: String) -> Result<Value, String> {
    trusted_shell(&window)?;
    let session = store.session();
    let pkg = tauri::async_runtime::spawn_blocking(move || packages::read(Path::new(&path))).await.map_err(|e| e.to_string())??;
    trusted_shell(&window)?;
    if session != store.session() { return Err("Сеанс установки уже завершён".into()); }
    let preview = packages::check(&pkg, &store);
    let mut output = serde_json::to_value(&preview).map_err(|e| e.to_string())?;
    if preview.errors.is_empty() {
        let token = format!("{:032x}", rand::random::<u128>());
        output["token"] = serde_json::json!(&token);
        *pending.0.lock().map_err(|e| e.to_string())? = Some(StagedPackage { session, trust:preview.trust, token, at: std::time::Instant::now(), pkg });
    }
    Ok(output)
}

#[tauri::command]
async fn package_install(window: WebviewWindow, store: State<'_, Store>, hub: State<'_, hubsvc::Hub>, pending: State<'_, PackageStaging>, token: String, confirm_rights: Option<bool>) -> Result<String, String> {
    trusted_shell(&window)?;
    let pkg = {
        let mut staged = pending.0.lock().map_err(|e| e.to_string())?;
        if !staged.as_ref().is_some_and(|entry| entry.token == token && entry.at.elapsed().as_secs() < 300) {
            return Err("Откройте предварительный просмотр пакета заново".into());
        }
        let entry=staged.take().expect("снимок проверен");
        if entry.session!=store.session() {return Err("Сеанс установки завершён".into());}
        if (entry.trust["added"].as_array().is_some_and(|v|!v.is_empty()) || entry.trust["rotated"]==true || entry.trust["migration"]==true) && confirm_rights!=Some(true) {
            return Err("Подтвердите изменения прав или ключа".into());
        }
        entry
    };
    let session = store.session();
    let app = window.app_handle().clone();
    let worker = app.clone();
    let id = tauri::async_runtime::spawn_blocking(move || {
        let store = worker.state::<Store>();
        if session != store.session() { return Err("Сеанс установки уже завершён".into()); }
        if pkg.session!=session || packages::check(&pkg.pkg,&store).trust!=pkg.trust {
            return Err("Приложение изменилось. Проверьте обновление заново.".into());
        }
        packages::install(&pkg.pkg, &store)
    }).await.map_err(|e| e.to_string())??;
    hub_changed(&app);
    hub.poke();
    Ok(id)
}

#[tauri::command]
async fn app_uninstall(app: AppHandle, store: State<'_, Store>, hub: State<'_, hubsvc::Hub>, id: String, data: bool) -> Result<(), String> {
    packages::uninstall_app(&store, &id, data)?;
    hub_changed(&app);
    hub.poke();
    Ok(())
}

#[tauri::command]
async fn theme_remove(store: State<'_, Store>, hub: State<'_, hubsvc::Hub>, id: String) -> Result<(), String> {
    packages::remove_theme(&store, &id)?;
    hub.poke();
    Ok(())
}

/* ───────── окно, уведомления, сведения ───────── */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HubInfo {
    data_dir: String,
    apps_dir: String,
    version: String,
    platform: &'static str,
    rclone: String,
    updates_supported: bool,
    update_mode: &'static str,
}

#[tauri::command]
fn hub_info(app: AppHandle, paths: State<'_, Paths>) -> HubInfo {
    HubInfo {
        data_dir: paths.data.display().to_string(),
        apps_dir: paths.apps.display().to_string(),
        version: app.package_info().version.to_string(),
        platform: hubsvc::PLATFORM,
        rclone: rclone::locate().display().to_string(),
        updates_supported: updates::SUPPORTED,
        update_mode: if cfg!(windows) { "windows" } else { "android" },
    }
}

#[cfg(desktop)]
#[tauri::command]
fn open_devtools(window: WebviewWindow) {
    if window.label() == "main" && window.state::<Store>().is_open() {
        window.open_devtools();
    }
}

#[cfg(desktop)]
#[tauri::command]
fn open_data_dir(paths: State<'_, Paths>) -> Result<(), String> {
    let dir = paths.data.parent().unwrap_or(&paths.data).to_path_buf();
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    #[cfg(target_os = "windows")]
    let cmd = "explorer";
    #[cfg(target_os = "macos")]
    let cmd = "open";
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let cmd = "xdg-open";
    std::process::Command::new(cmd).arg(&dir).spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
fn notify(app: AppHandle, title: String, body: String) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;
    let title = if title.is_empty() { "Хаб".to_string() } else { title };
    app.notification().builder().title(title).body(body).show().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_focused(window: WebviewWindow) -> bool {
    window.is_focused().unwrap_or(true) && !window.is_minimized().unwrap_or(false)
}

/* Разрешения на чтение явно переданных файлов относятся к окну, принявшему перетаскивание. */
#[derive(Default)]
struct DroppedFiles(std::sync::Mutex<std::collections::BTreeMap<String, Vec<PathBuf>>>);

fn remember_drop(app: &AppHandle, label: &str, event: &tauri::DragDropEvent) {
    if !matches!(label, "main" | "mini") {
        return;
    }
    if let tauri::DragDropEvent::Drop { paths, .. } = event {
        if let Some(files) = app.try_state::<DroppedFiles>() {
            files.0.lock().unwrap_or_else(|e| e.into_inner()).insert(label.into(), paths.clone());
        }
    }
}

#[tauri::command]
async fn dropped_package(window: WebviewWindow, store: State<'_, Store>, files: State<'_, DroppedFiles>, path: PathBuf) -> Result<bool, String> {
    if window.label() != "main" || !store.is_open() {
        return Err("Откройте хаб для установки".into());
    }
    if !files.0.lock().unwrap_or_else(|e| e.into_inner()).get("main").is_some_and(|paths| paths.contains(&path)) {
        return Err("Перетащите файл ещё раз".into());
    }
    tauri::async_runtime::spawn_blocking(move || Ok(path.is_dir() || packages::is_package_zip(&path)))
        .await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn read_dropped_notes(window: WebviewWindow, store: State<'_, Store>, files: State<'_, DroppedFiles>, paths: Vec<PathBuf>) -> Result<Vec<note_drop::Note>, String> {
    trusted_shell(&window)?;
    let granted = {
        let mut grants = files.0.lock().unwrap_or_else(|e| e.into_inner());
        if grants.get("main") != Some(&paths) { return Err("Перетащите папку ещё раз".into()); }
        grants.remove("main").unwrap()
    };
    let session = store.session();
    let notes = tauri::async_runtime::spawn_blocking(move || note_drop::read(granted))
        .await.map_err(|e|e.to_string())??;
    if !store.is_open() || store.session() != session { return Err("Сеанс завершён".into()); }
    Ok(notes)
}

#[tauri::command]
async fn read_dropped_file(window: WebviewWindow, store: State<'_, Store>, files: State<'_, DroppedFiles>, path: PathBuf) -> Result<Response, String> {
    let label = window.label();
    if label != "mini" && (label != "main" || !store.is_open()) {
        return Err("Откройте хаб для импорта файла".into());
    }
    {
        let mut by_window = files.0.lock().unwrap_or_else(|e| e.into_inner());
        let allowed = by_window.get_mut(label).ok_or("Перетащите файл ещё раз")?;
        let index = allowed.iter().position(|p| p == &path).ok_or("Перетащите файл ещё раз")?;
        allowed.swap_remove(index);
    }
    tauri::async_runtime::spawn_blocking(move || {
        use std::io::Read;
        let file = safe_files::open(&path, false).map_err(|e| format!("Не удалось открыть файл: {e}"))?;
        let mut bytes = Vec::new();
        file.take(quick::ATTACHMENT_LIMIT + 1).read_to_end(&mut bytes).map_err(|e| format!("Не удалось прочитать файл: {e}"))?;
        if bytes.len() as u64 > quick::ATTACHMENT_LIMIT {
            return Err("Файл больше 128 МБ".into());
        }
        Ok(Response::new(bytes))
    }).await.map_err(|e| e.to_string())?
}

/* ───────── запуск ───────── */

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default();

    #[cfg(desktop)]
    {
        // второй запуск хаба не открывает второе окно, а поднимает первое
        builder = builder
            .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| desktop::bring_to_front(app)))
            .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
            .on_window_event(desktop::on_window_event);
    }

    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri_plugin_fs::init()).plugin(updates::android_plugin()).plugin(system_bars::plugin()).plugin(reminders::android_plugin()).plugin(branding::plugin()).plugin(chronos_widget::plugin());

    builder
        .manage(updates::Updates::default())
        .manage(hubsvc::DriveAuth::default())
        .manage(DroppedFiles::default())
        .manage(AppDocuments::default())
        .manage(PackageStaging::default())
        .manage(reminders::Reminders::default())
        .manage(alarm::Answer::default())
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::DragDrop(drop) = event {
                remember_drop(window.app_handle(), window.label(), drop);
            }
        })
        .on_webview_event(|webview, event| {
            if let tauri::WebviewEvent::DragDrop(drop) = event {
                remember_drop(webview.app_handle(), webview.label(), drop);
            }
        })
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .register_asynchronous_uri_scheme_protocol("hubapp", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            std::thread::spawn(move || responder.respond(hubapp_response(&app, &request)));
        })
        .setup(|app| {
            let base = app.path().app_data_dir()?;
            store::recover_cloud_rebuild(&base)?;
            let paths = Paths { data: base.join("data"), apps: base.join("apps") };
            fs::create_dir_all(&paths.data)?;
            fs::create_dir_all(&paths.apps)?;
            app.manage(Store::with_outbox(paths.data.clone(), base.join("sync/outbox")));
            app.manage(hubsvc::Hub::new(base.clone()));
            #[cfg(target_os = "android")]
            let _ = app.state::<hubsvc::Hub>().phone.set(app.handle().clone());
            #[cfg(desktop)]
            app.manage(desktop::Desktop::new(base.clone()));
            #[cfg(desktop)]
            app.manage(chronos_quick::ChronosQuick::new(&base));
            app.manage(paths);
            hubsvc::Hub::spawn_worker(app.handle().clone());
            reminders::start(app.handle().clone());

            #[cfg(desktop)]
            {
                app.handle().plugin(tauri_plugin_global_shortcut::Builder::new().build())?;
                desktop::register_saved_shortcuts(app.handle());
                if let Err(e) = desktop::tray(app.handle()) {
                    eprintln!("[хаб] значок в трее не появился: {e}");
                }
                #[cfg(windows)]
                windows_icon::restore(app.handle());
                desktop::bring_to_front(app.handle());
                #[cfg(windows)]
                desktop::refresh_autostart(app.handle());
                #[cfg(windows)]
                desktop::prewarm_quick_windows(app.handle());
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            data_dump,
            data_dump_keys,
            knowledge_note_metadata,
            dashboard,
            activity_suggestions,
            category_range,
            calendar_range,
            journal,
            history_report,
            search_candidates,
            rank_search,
            report_series,
            data_get,
            data_stat,
            data_preview,
            data_batch,
            data_set,
            data_remove,
            data_conflict_blob,
            blob_get,
            blob_put,
            save_export,
            save_attachment,
            backup_export,
            hubsvc::backup_restore,
            apps_list,
            hub_info,
            branding::set_launcher_icon,
            #[cfg(target_os = "android")]
            system_bars::set_system_bar_color,
            #[cfg(target_os = "android")]
            system_bars::request_microphone,
            #[cfg(target_os = "android")]
            system_bars::share_book_image,
            #[cfg(target_os = "android")]
            chronos_widget::chronos_widget_refresh,
            #[cfg(target_os = "android")]
            chronos_widget::chronos_widget_set,
            #[cfg(target_os = "android")]
            chronos_widget::chronos_widget_take_open,
            #[cfg(target_os = "android")]
            chronos_widget::inbox_widget_take_open,
            #[cfg(target_os = "android")]
            chronos_widget::inbox_widget_show_keyboard,
            updates::update_check,
            updates::update_install,
            #[cfg(desktop)]
            open_devtools,
            #[cfg(desktop)]
            open_data_dir,
            notify,
            reminders::calendar_permissions,
            alarm::alarm_tone,
            alarm::alarm_answer,
            window_focused,
            app_entry,
            app_document,
            app_document_close,
            package_inspect,
            read_dropped_file,
            read_dropped_notes,
            dropped_package,
            package_install,
            app_uninstall,
            theme_remove,
            hubsvc::repair_keys,
            storage_check,
            automatic::auto_backup,
            hubsvc::sync_resume,
            #[cfg(target_os = "android")]
            system_bars::request_camera,
            #[cfg(target_os = "android")]
            system_bars::phone_action,
            hubsvc::hub_status,
            hubsvc::setup_create,
            hubsvc::setup_join,
            hubsvc::unlock,
            hubsvc::auto_unlock,
            hubsvc::confirm_login,
            hubsvc::password_matches,
            hubsvc::unlock_with_recovery,
            hubsvc::rotate_recovery,
            hubsvc::change_password,
            hubsvc::lock,
            hubsvc::sync_status,
            hubsvc::sync_now,
            hubsvc::sync_rebuild,
            hubsvc::sync_activity,
            hubsvc::drive_authorize,
            hubsvc::drive_cancel,
            hubsvc::sync_connect,
            hubsvc::sync_disconnect,
            hubsvc::sync_rclone_passwords,
            hubsvc::sync_saved_drive_client,
            hubsvc::folder_add,
            hubsvc::folder_place,
            hubsvc::folder_preview,
            hubsvc::folder_sync,
            hubsvc::folder_resolve,
            hubsvc::folder_forget,
            quick_capture,
            #[cfg(desktop)]
            desktop::mini_hide,
            #[cfg(desktop)]
            desktop::mini_picking,
            #[cfg(desktop)]
            desktop::mini_open_hub,
            #[cfg(desktop)]
            desktop::desktop_prefs,
            #[cfg(desktop)]
            desktop::desktop_capture_shortcut,
            #[cfg(desktop)]
            desktop::desktop_chronos_shortcut,
            #[cfg(desktop)]
            desktop::desktop_chronos_popup,
            #[cfg(desktop)]
            chronos_quick::chronos_quick_view,
            #[cfg(desktop)]
            chronos_quick::chronos_quick_action,
            #[cfg(desktop)]
            desktop::desktop_set
        ])
        .run(tauri::generate_context!())
        .expect("хаб не запустился");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_paths() {
        assert!(safe_rel("index.html").is_some());
        assert!(safe_rel("a/b.js").is_some());
        for bad in ["", "../x", "a/../../x", "/etc/passwd", "a\\b", "C:/x"] {
            assert!(safe_rel(bad).is_none() || bad == "C:/x" && cfg!(not(windows)), "{bad}");
        }
    }

    #[test]
    fn decode() {
        assert_eq!(percent_decode("a%20b").as_deref(), Some("a b"));
        assert_eq!(percent_decode("%D1%82%D0%B5").as_deref(), Some("те"));
        assert_eq!(percent_decode("x%").as_deref(), Some("x%"));
    }
}
