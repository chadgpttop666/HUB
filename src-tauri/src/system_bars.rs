use tauri::{AppHandle, Manager};

struct SystemBars(tauri::plugin::PluginHandle<tauri::Wry>);

pub fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("hub-system-bars")
        .setup(|app, api| {
            app.manage(SystemBars(api.register_android_plugin("local.hub.mobile", "SystemBars")?));
            Ok(())
        })
        .build()
}

pub async fn open_pdf(app: &AppHandle, uri: &str) -> Result<(), String> {
    app.state::<SystemBars>().0.run_mobile_plugin_async("openPdf", serde_json::json!({ "uri": uri }))
        .await.map_err(|error| format!("Файл сохранён. Не удалось открыть PDF: {error}"))
}

#[tauri::command]
pub async fn set_system_bar_color(app: AppHandle, color: String) -> Result<(), String> {
    app.state::<SystemBars>()
        .0
        .run_mobile_plugin_async("setColor", serde_json::json!({ "color": color }))
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn request_microphone(window: tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != "main" || !window.state::<crate::store::Store>().is_open() {
        return Err(crate::store::LOCKED.into());
    }
    window.state::<SystemBars>()
        .0
        .run_mobile_plugin_async("microphone", serde_json::json!({}))
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn share_book_image(window: tauri::WebviewWindow, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    if window.label() != "main" || !window.state::<crate::store::Store>().is_open() { return Err(crate::store::LOCKED.into()); }
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("Ожидалось изображение PNG".into()); };
    if bytes.len() > 16 * 1024 * 1024 || !bytes.starts_with(b"\x89PNG\r\n\x1a\n") { return Err("Проверьте размер и формат PNG".into()); }
    let dir = window.path().app_cache_dir().map_err(|error| error.to_string())?.join("hub-book-share");
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            if entry.path().extension().is_some_and(|ext| ext == "png") && entry.metadata().and_then(|meta| meta.modified()).ok()
                .and_then(|modified| modified.elapsed().ok()).is_some_and(|age| age.as_secs() > 3600) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    let name = format!("hub-review-{:016x}.png", rand::random::<u64>());
    crate::store::write_atomic(&dir.join(&name), bytes)?;
    window.state::<SystemBars>().0.run_mobile_plugin_async("shareBookImage", serde_json::json!({ "name": name }))
        .await.map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn request_camera(window: tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != "main" { return Err(crate::store::LOCKED.into()); }
    window.state::<SystemBars>().0.run_mobile_plugin_async("camera", serde_json::json!({}))
        .await.map_err(|error| error.to_string())
}
