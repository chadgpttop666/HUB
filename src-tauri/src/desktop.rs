//! Только для ПК: значок в трее, мини-окно ввода поверх других программ, автозапуск, закрытие в трей.
//!
//! Настройки этого устройства, которые нужны до входа (окно закрывается в трей ещё до пароля),
//! лежат открытым файлом `prefs.json` рядом с data/: в них нет ничего личного.

use serde::{Deserialize, Serialize};
use serde_json::json;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

use crate::hubsvc::Hub;
use crate::chronos_quick::ChronosQuick;
use crate::store::Store;

pub const MINI: &str = "mini";
pub const CHRONOS_POPUP: &str = "chronos-popup";
const MINI_W: f64 = 600.0;
const MINI_H: f64 = 132.0;
const CHRONOS_W: f64 = 460.0;
const CHRONOS_H: f64 = 560.0;
const DEFAULT_CAPTURE: &str = "Ctrl+Alt+Space";
const DEFAULT_CHRONOS: &str = "Ctrl+Alt+KeyJ";

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct Prefs {
    /// Крестик прячет хаб в трей. Системная клавиша продолжает работать.
    pub close_to_tray: bool,
    pub capture_shortcut: String,
    pub chronos_shortcut: String,
    pub chronos_when_locked: bool,
    /// Подсказку «хаб в трее» уже показывали
    pub tray_hint_shown: bool,
}

impl Default for Prefs {
    fn default() -> Self {
        Prefs { close_to_tray: true, tray_hint_shown: false, capture_shortcut: DEFAULT_CAPTURE.into(), chronos_shortcut: DEFAULT_CHRONOS.into(), chronos_when_locked: cfg!(windows) }
    }
}

pub struct Desktop {
    file: PathBuf,
    prefs: Mutex<Prefs>,
    shortcut_change: Mutex<()>,
    quick_windows: Mutex<()>,
    mini_picking: AtomicBool,
}

impl Desktop {
    pub fn new(base: PathBuf) -> Self {
        let file = base.join("prefs.json");
        let prefs = fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Desktop { file, prefs: Mutex::new(prefs), shortcut_change: Mutex::new(()), quick_windows: Mutex::new(()), mini_picking: AtomicBool::new(false) }
    }
    fn get(&self) -> Prefs {
        self.prefs.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
    pub(crate) fn chronos_when_locked(&self) -> bool { self.get().chronos_when_locked }
    fn update(&self, f: impl FnOnce(&mut Prefs)) -> Result<(), String> {
        let mut p = self.prefs.lock().unwrap_or_else(|e| e.into_inner());
        let mut next = p.clone();
        f(&mut next);
        crate::store::write_atomic(&self.file, &serde_json::to_vec_pretty(&next).map_err(|e| e.to_string())?)?;
        *p = next;
        Ok(())
    }
}

/* ───────── окна ───────── */

pub fn bring_to_front(app: &AppHandle) {
    hide_mini(app);
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn main_in_front(app: &AppHandle) -> bool {
    app.get_webview_window("main")
        .map(|w| w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false) && !w.is_minimized().unwrap_or(false))
        .unwrap_or(false)
}

/// Хаб впереди — курсор в его строку ввода; иначе — мини-окно поверх других программ.
fn capture_hotkey(app: &AppHandle) {
    if app.state::<Store>().is_open() && main_in_front(app) {
        let _ = app.emit_to("main", "hub://capture", ());
    } else {
        open_mini_in_background(app);
    }
}

#[cfg(windows)]
pub fn maximize_after_unlock(app: &AppHandle) {
    bring_to_front(app);
    if let Some(w) = app.get_webview_window("main") {
        if let Err(e) = w.maximize() {
            eprintln!("[хаб] главное окно не развернулось: {e}");
        }
    }
}

fn parse_shortcut(text: &str) -> Result<Shortcut, String> {
    let shortcut = text.replace("Meta+", "Super+").parse::<Shortcut>()
        .map_err(|_| "Это сочетание не поддерживается системой".to_owned())?;
    if !shortcut.mods.intersects(Modifiers::CONTROL | Modifiers::ALT | Modifiers::SUPER) {
        return Err("Добавьте Ctrl, Alt или Win к системному сочетанию".into());
    }
    Ok(shortcut)
}

#[derive(Clone, Copy)]
enum DesktopShortcut { Capture, Chronos }

impl DesktopShortcut {
    fn binding(self, prefs: &mut Prefs) -> &mut String {
        match self { Self::Capture => &mut prefs.capture_shortcut, Self::Chronos => &mut prefs.chronos_shortcut }
    }

    fn other(self) -> Self {
        match self { Self::Capture => Self::Chronos, Self::Chronos => Self::Capture }
    }
}

fn register_hotkey(app: &AppHandle, key: Shortcut, action: DesktopShortcut) -> Result<(), String> {
    app.global_shortcut().on_shortcut(key, move |app, _, event| {
        if event.state() != ShortcutState::Pressed { return; }
        match action {
            DesktopShortcut::Capture => capture_hotkey(app),
            DesktopShortcut::Chronos => open_chronos_in_background(app),
        }
    }).map_err(|e| format!("Система не приняла сочетание. Оно может быть занято другой программой. {e}"))
}

pub fn register_saved_shortcuts(app: &AppHandle) {
    let mut prefs = app.state::<Desktop>().get();
    for action in [DesktopShortcut::Capture, DesktopShortcut::Chronos] {
        let binding = action.binding(&mut prefs);
        if let Err(e) = parse_shortcut(binding).and_then(|key| register_hotkey(app, key, action)) {
            eprintln!("[хаб] системное сочетание {binding} не зарегистрировано: {e}");
        }
    }
}

fn ensure_mini(app: &AppHandle) -> tauri::Result<tauri::WebviewWindow> {
    let desktop = app.state::<Desktop>();
    let _opening = desktop.quick_windows.lock().unwrap_or_else(|error| error.into_inner());
    if let Some(window) = app.get_webview_window(MINI) { return Ok(window); }
    WebviewWindowBuilder::new(app, MINI, WebviewUrl::App("mini.html".into()))
        .title("Мысль в корзину")
        .inner_size(MINI_W, MINI_H)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .build()
}

fn open_mini_in_background(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let w = match ensure_mini(&app) {
            Ok(window) => window,
            Err(error) => {
                eprintln!("[хаб] мини-окно не открылось: {error}");
                return bring_to_front(&app);
            }
        };
        position_popup(&app, &w, MINI_W, MINI_H);
        let _ = w.show();
        let _ = w.set_focus();
        let _ = app.emit_to(MINI, "mini://shown", ());
    });
}

fn position_popup(app: &AppHandle, window: &tauri::WebviewWindow, width: f64, height: f64) {
    // По центру текущего экрана, с запасом снизу для небольших дисплеев.
    let monitor = app
        .cursor_position()
        .ok()
        .and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten())
        .or_else(|| window.primary_monitor().ok().flatten());
    if let Some(m) = monitor {
        let (pos, size, scale) = (m.position(), m.size(), m.scale_factor());
        let x = pos.x + ((size.width as f64 - width * scale) / 2.0).max(0.0) as i32;
        let y = pos.y + (size.height as f64 * 0.16).min((size.height as f64 - height * scale).max(0.0)) as i32;
        let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
    }
}

fn open_chronos_in_background(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = show_chronos_popup(&app) { eprintln!("[хаб] окно Хроноса не открылось: {e}"); }
    });
}

fn ensure_chronos_popup(app: &AppHandle) -> tauri::Result<tauri::WebviewWindow> {
    let desktop = app.state::<Desktop>();
    let _opening = desktop.quick_windows.lock().unwrap_or_else(|error| error.into_inner());
    if let Some(window) = app.get_webview_window(CHRONOS_POPUP) { return Ok(window); }
    let window = WebviewWindowBuilder::new(app, CHRONOS_POPUP, WebviewUrl::App("chronos-popup.html".into()))
        .title("Хронос — быстрые занятия")
        .inner_size(CHRONOS_W, CHRONOS_H)
        .min_inner_size(340.0, 340.0)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .build()?;
    position_popup(app, &window, CHRONOS_W, CHRONOS_H);
    Ok(window)
}

#[cfg(windows)]
pub fn prewarm_quick_windows(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = ensure_mini(&app);
        let _ = ensure_chronos_popup(&app);
    });
}

fn show_chronos_popup(app: &AppHandle) -> Result<(), String> {
    let window = ensure_chronos_popup(app).map_err(|error| error.to_string())?;
    let _ = window.unminimize();
    window.show().map_err(|error| error.to_string())?;
    let _ = window.set_focus();
    let _ = app.emit_to("main", "hub://chronos-popup-activity", ());
    let _ = app.emit_to(CHRONOS_POPUP, "hub://chronos-shown", ());
    Ok(())
}

pub fn close_chronos_popup(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(CHRONOS_POPUP) {
        let _ = window.destroy();
    }
}

pub fn chronos_data_changed(window: &tauri::WebviewWindow, key: &str) {
    window.state::<ChronosQuick>().changed();
    let target = if window.label() == CHRONOS_POPUP { "main" } else { CHRONOS_POPUP };
    let _ = window.emit_to(target, "hub://data-changed", json!({
        "namespaces": ["chronos"], "keys": { "chronos": [key] }
    }));
}

#[tauri::command]
pub async fn desktop_chronos_popup(app: AppHandle) -> Result<(), String> {
    show_chronos_popup(&app)
}

pub fn hide_mini(app: &AppHandle) {
    app.state::<Desktop>().mini_picking.store(false, Ordering::Release);
    if let Some(w) = app.get_webview_window(MINI) {
        let _ = w.hide();
    }
}

/// События окон: крестик главного окна — в трей; мини-окно прячется, когда уходит фокус.
pub fn on_window_event(window: &tauri::Window, event: &WindowEvent) {
    let app = window.app_handle();
    match (window.label(), event) {
        ("main", WindowEvent::CloseRequested { api, .. }) => {
            let d = app.state::<Desktop>();
            if !d.get().close_to_tray {
                let _ = app.state::<ChronosQuick>().view(&app.state::<Store>());
                let _ = app.state::<Hub>().flush(&app.state::<Store>());
                // спрятанное мини-окно не должно держать хаб запущенным
                if let Some(m) = app.get_webview_window(MINI) {
                    let _ = m.destroy();
                }
                close_chronos_popup(app);
                return;
            }
            api.prevent_close();
            let _ = window.hide();
            if !d.get().tray_hint_shown {
                let _ = d.update(|p| p.tray_hint_shown = true);
                use tauri_plugin_notification::NotificationExt;
                let _ = app
                    .notification()
                    .builder()
                    .title("Хаб работает в трее")
                    .body("Системное сочетание открывает мини-окно для записи мысли. Выйти можно через меню значка Хаба.")
                    .show();
            }
        }
        (MINI, WindowEvent::CloseRequested { api, .. }) => {
            api.prevent_close();
            let _ = window.hide();
        }
        (MINI, WindowEvent::Focused(false)) => {
            if !app.state::<Desktop>().mini_picking.load(Ordering::Acquire) { let _ = window.hide(); }
        }
        (CHRONOS_POPUP, WindowEvent::CloseRequested { api, .. }) => {
            api.prevent_close();
            let _ = window.hide();
        }
        _ => {}
    }
}

/* ───────── трей ───────── */

pub fn tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Открыть хаб", true, None::<&str>)?;
    let capture = MenuItem::with_id(app, "capture", "Мысль в корзину", true, None::<&str>)?;
    let chronos = MenuItem::with_id(app, "chronos", "Быстрые занятия Хроноса", true, None::<&str>)?;
    let lock = MenuItem::with_id(app, "lock", "Заблокировать", true, None::<&str>)?;
    let exit = MenuItem::with_id(app, "quit", "Выйти", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &capture, &chronos, &lock, &PredefinedMenuItem::separator(app)?, &exit])?;
    let mut b = TrayIconBuilder::with_id("hub").tooltip("Хаб").menu(&menu).show_menu_on_left_click(false);
    if let Some(icon) = app.default_window_icon() {
        b = b.icon(icon.clone());
    }
    b.on_menu_event(|app, e| match e.id().as_ref() {
        "open" => bring_to_front(app),
        "capture" => open_mini_in_background(app),
        "chronos" => open_chronos_in_background(app),
        "lock" => {
            // запирает оболочка: она закрывает приложения и сама вызывает lock
            let _ = app.emit_to("main", "hub://lock-request", ());
        }
        "quit" => quit(app),
        _ => {}
    })
    .on_tray_icon_event(|tray, e| {
        if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
            bring_to_front(tray.app_handle());
        }
    })
    .build(app)?;
    Ok(())
}

fn quit(app: &AppHandle) {
    let _ = app.state::<ChronosQuick>().view(&app.state::<Store>());
    let _ = app.state::<Hub>().flush(&app.state::<Store>());
    app.exit(0);
}

/* ───────── команды ───────── */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureResult {
    /// saved — в корзине; sealed — заперто до входа
    status: &'static str,
}

#[tauri::command]
pub async fn quick_capture(app: AppHandle, hub: State<'_, Hub>, store: State<'_, Store>, text: String, files: Option<Vec<crate::quick::CaptureFile>>) -> Result<CaptureResult, String> {
    let captured = hub.quick().capture(&store, &text, &hub.device(), files.unwrap_or_default())?;
    if let Some((item, revision)) = captured.saved {
        let _ = app.emit_to("main", "hub://inbox-captured", json!({ "item": item, "revision": revision }));
        hub.poke();
    }
    Ok(CaptureResult { status: captured.status })
}

#[tauri::command]
pub fn mini_picking(window: tauri::WebviewWindow, desktop: State<'_, Desktop>, active: bool) -> Result<(), String> {
    if window.label() != MINI { return Err("Доступно из окна записи мысли".into()); }
    desktop.mini_picking.store(active, Ordering::Release);
    Ok(())
}

#[tauri::command]
pub fn mini_hide(app: AppHandle) {
    hide_mini(&app);
}

#[tauri::command]
pub fn mini_open_hub(app: AppHandle) {
    bring_to_front(&app);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPrefs {
    close_to_tray: bool,
    autostart: bool,
    pending: usize,
    capture_shortcut: String,
    capture_available: bool,
    chronos_shortcut: String,
    chronos_available: bool,
    chronos_when_locked: bool,
}

#[tauri::command]
pub fn desktop_prefs(app: AppHandle, d: State<'_, Desktop>, hub: State<'_, Hub>) -> DesktopPrefs {
    let p = d.get();
    let capture = parse_shortcut(&p.capture_shortcut).ok();
    let chronos = parse_shortcut(&p.chronos_shortcut).ok();
    let manager = app.global_shortcut();
    DesktopPrefs {
        close_to_tray: p.close_to_tray,
        autostart: app.autolaunch().is_enabled().unwrap_or(false),
        pending: hub.quick().pending_count(),
        capture_available: capture.is_some_and(|key| manager.is_registered(key)),
        capture_shortcut: p.capture_shortcut,
        chronos_available: chronos != capture && chronos.is_some_and(|key| manager.is_registered(key)),
        chronos_shortcut: p.chronos_shortcut,
        chronos_when_locked: p.chronos_when_locked,
    }
}

#[tauri::command]
pub async fn desktop_capture_shortcut(app: AppHandle, d: State<'_, Desktop>, shortcut: String) -> Result<(), String> {
    change_shortcut(&app, &d, DesktopShortcut::Capture, shortcut)
}

#[tauri::command]
pub async fn desktop_chronos_shortcut(app: AppHandle, d: State<'_, Desktop>, shortcut: String) -> Result<(), String> {
    change_shortcut(&app, &d, DesktopShortcut::Chronos, shortcut)
}

fn change_shortcut(app: &AppHandle, d: &Desktop, action: DesktopShortcut, shortcut: String) -> Result<(), String> {
    let next = parse_shortcut(&shortcut)?;
    let _change = d.shortcut_change.lock().unwrap_or_else(|e| e.into_inner());
    let manager = app.global_shortcut();
    let mut prefs = d.get();
    let old = parse_shortcut(action.binding(&mut prefs)).ok();
    let other = parse_shortcut(action.other().binding(&mut prefs)).ok();
    if Some(next) == other { return Err("Это сочетание уже назначено другой команде Хаба".into()); }
    if old == Some(next) && manager.is_registered(next) { return Ok(()); }
    register_hotkey(app, next, action)?;
    let registered_old = old.filter(|key| *key != next && Some(*key) != other && manager.is_registered(*key));
    if let Some(key) = registered_old {
        if let Err(e) = manager.unregister(key) {
            let _ = manager.unregister(next);
            return Err(format!("Не удалось заменить системное сочетание. {e}"));
        }
    }
    if let Err(e) = d.update(|p| *action.binding(p) = shortcut) {
        let _ = manager.unregister(next);
        if let Some(key) = registered_old { let _ = register_hotkey(app, key, action); }
        return Err(e);
    }
    Ok(())
}

#[tauri::command]
pub fn desktop_set(app: AppHandle, d: State<'_, Desktop>, close_to_tray: Option<bool>, autostart: Option<bool>, chronos_when_locked: Option<bool>) -> Result<(), String> {
    if close_to_tray.is_some() || chronos_when_locked.is_some() {
        d.update(|p| {
            if let Some(value) = close_to_tray { p.close_to_tray = value; }
            if let Some(value) = chronos_when_locked { p.chronos_when_locked = value; }
        })?;
    }
    if let Some(v) = autostart {
        let a = app.autolaunch();
        if v { a.enable() } else { a.disable() }.map_err(|e| format!("Автозапуск не изменился: {e}"))?;
    }
    Ok(())
}

/// Обновить существующую запись Windows, в которой раньше был аргумент --hidden.
#[cfg(windows)]
pub fn refresh_autostart(app: &AppHandle) {
    let autostart = app.autolaunch();
    if let Err(e) = autostart.is_enabled().and_then(|on| if on { autostart.enable() } else { Ok(()) }) {
        eprintln!("[хаб] запись автозапуска не обновилась: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_desktop_prefs_get_default_shortcut_and_new_chords_parse() {
        let prefs: Prefs = serde_json::from_str(r#"{"closeToTray":false}"#).unwrap();
        assert!(!prefs.close_to_tray);
        assert_eq!(prefs.capture_shortcut, DEFAULT_CAPTURE);
        assert_eq!(prefs.chronos_shortcut, DEFAULT_CHRONOS);
        assert_ne!(parse_shortcut(DEFAULT_CAPTURE).unwrap(), parse_shortcut(DEFAULT_CHRONOS).unwrap());
        assert!(parse_shortcut("Ctrl+Shift+KeyJ").is_ok());
        assert!(parse_shortcut("Meta+Digit3").is_ok());
        assert!(parse_shortcut("Shift+KeyJ").is_err());
    }
}
