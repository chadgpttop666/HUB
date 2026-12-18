use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager};
use crate::chronos_quick::{apply_widget_actions, WidgetAction};

struct Widget {
    plugin: tauri::plugin::PluginHandle<tauri::Wry>,
    refresh: tauri::async_runtime::Mutex<()>,
}

pub fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("hub-chronos-widget")
        .setup(|app, api| {
            app.manage(Widget {
                plugin: api.register_android_plugin("local.hub.mobile2", "ChronosWidgetPlugin")?,
                refresh: tauri::async_runtime::Mutex::new(()),
            });
            Ok(())
        })
        .build()
}

#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Timer {
    started_at: u64,
    preceding_ms: u64,
}

#[derive(Deserialize)]
struct Request {
    open: bool,
}

#[tauri::command]
pub async fn chronos_widget_set(app: AppHandle, timer: Option<Timer>) -> Result<(), String> {
    app.state::<crate::store::Store>().data_key()?;
    const MAX_TIME: u64 = 32_503_680_000_000;
    if timer.as_ref().is_some_and(|t| t.started_at == 0 || t.started_at > MAX_TIME || t.preceding_ms > MAX_TIME) {
        return Err("Некорректное время таймера".into());
    }
    app.state::<Widget>().plugin.run_mobile_plugin_async("setTimer", serde_json::json!({ "timer": timer }))
        .await.map_err(|error| error.to_string())
}

#[derive(Deserialize)]
struct WidgetQueue {
    enabled: bool,
    actions: Vec<WidgetAction>,
}

#[tauri::command]
pub async fn chronos_widget_refresh(app: AppHandle) -> Result<(), String> {
    let widget = app.state::<Widget>();
    let _refresh = widget.refresh.lock().await;
    let store = app.state::<crate::store::Store>();
    store.data_key()?;
    let session = store.session();
    let queue: WidgetQueue = widget.plugin.run_mobile_plugin_async("readQuick", ())
        .await.map_err(|error| error.to_string())?;
    if !queue.enabled && queue.actions.is_empty() { return Ok(()); }
    let ids: Vec<_> = queue.actions.iter().map(|action| action.id.clone()).collect();
    let worker = app.clone();
    let (view, changed) = tauri::async_runtime::spawn_blocking(move || {
        apply_widget_actions(&worker.state::<crate::store::Store>(), &queue.actions, session)
    }).await.map_err(|error| error.to_string())??;
    if store.session() != session { return Err("Сеанс Хаба завершён".into()); }
    if !changed.is_empty() {
        let _ = app.emit_to("main", "hub://data-changed",
            serde_json::json!({"namespaces": ["chronos"], "keys": {"chronos": changed}}));
    }
    widget.plugin.run_mobile_plugin_async("publishQuick", serde_json::json!({ "view": view, "ack": ids }))
        .await.map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn chronos_widget_take_open(app: AppHandle) -> Result<bool, String> {
    take_open(app, "takeOpenRequest").await
}

#[tauri::command]
pub async fn inbox_widget_take_open(app: AppHandle) -> Result<bool, String> {
    take_open(app, "takeCaptureOpenRequest").await
}

#[tauri::command]
pub async fn inbox_widget_show_keyboard(app: AppHandle) -> Result<(), String> {
    app.state::<Widget>().plugin.run_mobile_plugin_async("showCaptureKeyboard", ())
        .await.map_err(|error| error.to_string())
}

async fn take_open(app: AppHandle, method: &str) -> Result<bool, String> {
    let request: Request = app.state::<Widget>().plugin.run_mobile_plugin_async(method, ())
        .await.map_err(|error| error.to_string())?;
    Ok(request.open)
}
