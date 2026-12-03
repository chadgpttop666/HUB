use serde::Deserialize;
use tauri::{AppHandle, Manager};

struct Widget(tauri::plugin::PluginHandle<tauri::Wry>);

pub fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("hub-chronos-widget")
        .setup(|app, api| {
            app.manage(Widget(api.register_android_plugin("local.hub.mobile", "ChronosWidgetPlugin")?));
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
    app.state::<Widget>().0.run_mobile_plugin_async("setTimer", serde_json::json!({ "timer": timer }))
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
    app.state::<Widget>().0.run_mobile_plugin_async("showCaptureKeyboard", ())
        .await.map_err(|error| error.to_string())
}

async fn take_open(app: AppHandle, method: &str) -> Result<bool, String> {
    let request: Request = app.state::<Widget>().0.run_mobile_plugin_async(method, ())
        .await.map_err(|error| error.to_string())?;
    Ok(request.open)
}
