//! Замена значка запуска на этом устройстве.

use tauri::AppHandle;

#[cfg(target_os = "android")]
use tauri::Manager;

#[cfg(target_os = "android")]
struct Launcher(tauri::plugin::PluginHandle<tauri::Wry>);

#[cfg(target_os = "android")]
pub fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("hub-launcher-icon")
        .setup(|app, api| {
            app.manage(Launcher(api.register_android_plugin("local.hub.mobile2", "LauncherIcon")?));
            Ok(())
        })
        .build()
}

#[tauri::command]
pub async fn set_launcher_icon(app: AppHandle, variant: String, image: Option<String>, pin: Option<bool>) -> Result<serde_json::Value, String> {
    if !matches!(variant.as_str(), "modular" | "orbit" | "custom") {
        return Err("Неизвестный логотип".into());
    }
    if image.as_ref().is_some_and(|value| value.len() > 200_000) {
        return Err("Логотип слишком большой".into());
    }
    #[cfg(target_os = "android")]
    {
        app.state::<Launcher>().0
            .run_mobile_plugin_async("setIcon", serde_json::json!({ "variant": variant, "image": image, "pin": pin.unwrap_or(false) }))
            .await.map_err(|e| e.to_string())
    }
    #[cfg(windows)]
    {
        let _ = pin;
        let source = image.ok_or("Изображение не передано")?;
        tauri::async_runtime::spawn_blocking(move || {
            crate::windows_icon::set(&app, &source)?;
            Ok(serde_json::json!({}))
        }).await.map_err(|e| e.to_string())?
    }
    #[cfg(not(any(windows, target_os = "android")))]
    {
        let _ = (app, image, pin);
        Ok(serde_json::json!({}))
    }
}
