use tauri::{AppHandle, Manager};

struct SystemBars(tauri::plugin::PluginHandle<tauri::Wry>);

pub fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("hub-system-bars")
        .setup(|app, api| {
            app.manage(SystemBars(api.register_android_plugin("local.hub.mobile2", "SystemBars")?));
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

pub(crate) fn device(app: &AppHandle, op: &str, value: &str) -> Result<String,String> {
    let v: serde_json::Value = app.state::<SystemBars>().0
        .run_mobile_plugin("accessKey", serde_json::json!({"op":op,"value":value}))
        .map_err(|_|"Не удалось открыть ключ Android. Сохраните данные приложения.")?;
    v["value"].as_str().map(str::to_owned).ok_or("Ответ Android недоступен".into())
}

#[tauri::command]
pub async fn phone_action(window: tauri::WebviewWindow, action: String, value: Option<String>) -> Result<serde_json::Value,String> {
    if window.label()!="main" {return Err(crate::store::LOCKED.into());}
    let app=window.app_handle().clone();
    let hub=app.state::<crate::hubsvc::Hub>();
    let path=app.path().app_data_dir().map_err(|e|e.to_string())?.join("bio.sealed");
    if action=="available" {return Ok(serde_json::json!(path.is_file()));}
    if action!="login" {crate::trusted_shell(&window)?;}
    match action.as_str() {
        "disable" => {if path.exists(){std::fs::remove_file(path).map_err(|e|e.to_string())?;}}
        "login"|"enable" => {
            let login=action=="login";
            let input=if login {std::fs::read_to_string(&path).map_err(|e|e.to_string())?} else {
                let password=value.ok_or("Введите пароль")?;
                if !crate::hubsvc::password_matches(hub.clone(), password.clone()).await? {return Err("Неверный пароль".into());}
                password
            };
            let session=app.state::<crate::store::Store>().session();
            let response:serde_json::Value=app.state::<SystemBars>().0.run_mobile_plugin_async("accessKey",
                serde_json::json!({"op":if login {"bioOpen"} else {"bioSeal"},"value":input})).await
                .map_err(|_|"Вход отменён или биометрия недоступна. Используйте пароль.")?;
            if app.state::<crate::store::Store>().session()!=session {return Err("Сеанс изменился".into());}
            let output=response["value"].as_str().ok_or("Нет ответа Android")?;
            if login {crate::hubsvc::unlock(app.clone(),hub,Some(output.to_owned())).await?;}
            else {crate::store::write_atomic(&path,output.as_bytes())?;}
        }
        "share"|"shareDone" => {
            let store = app.state::<crate::store::Store>();
            let session = store.session();
            let key = store.data_key()?;
            let pending = path.with_file_name("pending-share.sealed");
            if action == "shareDone" {
                crate::share_pending::acknowledge(&pending,&key,&value.ok_or("Нет номера отправления")?)?;
            } else {
                let item = match crate::share_pending::read(&pending,&key)? {
                    Some(item) => item,
                    None => {
                        let item: serde_json::Value = app.state::<SystemBars>().0
                            .run_mobile_plugin_async("phoneAction", serde_json::json!({"op":"share","value":""}))
                            .await.map_err(|error| error.to_string())?;
                        crate::share_pending::save(&pending,&key,item)?
                    }
                };
                if store.session()!=session {return Err("Сеанс изменился".into());}
                return Ok(item);
            }
        }
        "preview" => return app.state::<SystemBars>().0.run_mobile_plugin_async("phoneAction",
            serde_json::json!({"op":action,"value":value.unwrap_or_default()})).await.map_err(|e|e.to_string()),
        _=>return Err("Неизвестная команда".into())
    }
    Ok(serde_json::Value::Null)
}
