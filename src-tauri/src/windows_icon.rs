//! Значок окна, трея и ярлыков текущей установки Хаба.
use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256};
use std::ffi::OsString;
use std::fs;
use std::io::Cursor;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{image::Image, AppHandle, Manager};
use windows::{
    core::{Interface, PCWSTR},
    Win32::{
        Foundation::RPC_E_CHANGED_MODE,
        System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile, CLSCTX_INPROC_SERVER,
            COINIT_APARTMENTTHREADED, STGM_READ},
        UI::Shell::{IShellLinkW, SHChangeNotify, ShellLink, SHCNE_UPDATEITEM, SHCNF_FLUSHNOWAIT, SHCNF_PATHW},
    },
};

const SAVED: &str = "launcher-icon.png";
static CHANGE: Mutex<()> = Mutex::new(());

fn read_png(bytes: &[u8]) -> Result<Image<'static>, String> {
    if bytes.len() > 150_000 { return Err("Логотип слишком большой".into()); }
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().map_err(|e| e.to_string())?;
    if !(1..=192).contains(&reader.info().width) || !(1..=192).contains(&reader.info().height) {
        return Err("Размер логотипа должен быть до 192 × 192".into());
    }
    let mut bytes = vec![0; reader.output_buffer_size().ok_or("Логотип слишком большой")?];
    let frame = reader.next_frame(&mut bytes).map_err(|e| e.to_string())?;
    let pixels = &bytes[..frame.buffer_size()];
    let rgba = match frame.color_type {
        png::ColorType::Rgba => pixels.to_vec(),
        png::ColorType::Rgb => pixels.chunks_exact(3).flat_map(|p| [p[0], p[1], p[2], 255]).collect(),
        png::ColorType::Grayscale => pixels.iter().flat_map(|g| [*g, *g, *g, 255]).collect(),
        png::ColorType::GrayscaleAlpha => pixels.chunks_exact(2).flat_map(|p| [p[0], p[0], p[0], p[1]]).collect(),
        png::ColorType::Indexed => return Err("Логотип не читается".into()),
    };
    Ok(Image::new_owned(rgba, frame.width, frame.height))
}

fn ico(png: &[u8], width: u32, height: u32) -> Vec<u8> {
    let mut out = vec![0, 0, 1, 0, 1, 0, width as u8, height as u8, 0, 0, 1, 0, 32, 0];
    out.extend((png.len() as u32).to_le_bytes());
    out.extend(22u32.to_le_bytes());
    out.extend(png);
    out
}

fn apply(app: &AppHandle, image: Image<'static>) {
    for label in ["main", "mini"] {
        if let Some(w) = app.get_webview_window(label) {
            if let Err(e) = w.set_icon(image.clone()) { eprintln!("[хаб] значок окна: {e}"); }
        }
    }
    if let Some(tray) = app.tray_by_id("hub") {
        if let Err(e) = tray.set_icon(Some(image)) { eprintln!("[хаб] значок в трее: {e}"); }
    }
}

pub fn restore(app: &AppHandle) {
    let Some(bytes) = app.path().app_data_dir().ok().and_then(|dir| fs::read(dir.join(SAVED)).ok()) else { return };
    if let Ok(icon) = read_png(&bytes) { apply(app, icon); }
}

pub fn set(app: &AppHandle, source: &str) -> Result<(), String> {
    let _guard = CHANGE.lock().unwrap_or_else(|e| e.into_inner());
    let bytes = STANDARD.decode(source).map_err(|_| "Логотип не читается")?;
    let icon = read_png(&bytes)?;
    let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let digest = format!("{:x}", Sha256::digest(&bytes));
    let path = base.join(format!("launcher-{}.ico", &digest[..16]));
    if !path.exists() {
        crate::store::write_atomic(&path, &ico(&bytes, icon.width(), icon.height()))?;
    }
    let saved = base.join(SAVED);
    if !fs::read(&saved).is_ok_and(|old| old == bytes) {
        crate::store::write_atomic(&saved, &bytes)?;
    }
    apply(app, icon);
    if let Err(e) = update_shortcuts(app, &path) { eprintln!("[хаб] значок ярлыка: {e}"); }
    Ok(())
}

fn wide(path: &Path) -> Vec<u16> { path.as_os_str().encode_wide().chain([0]).collect() }

fn from_wide(value: &[u16]) -> PathBuf {
    PathBuf::from(OsString::from_wide(&value[..value.iter().position(|c| *c == 0).unwrap_or(value.len())]))
}

fn shortcuts(dir: &Path, depth: u8, out: &mut Vec<PathBuf>) {
    let Ok(entries) = dir.read_dir() else { return };
    for entry in entries.flatten() {
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_dir() && depth > 0 {
            shortcuts(&entry.path(), depth - 1, out);
        } else if kind.is_file() && entry.path().extension().is_some_and(|ext| ext.eq_ignore_ascii_case("lnk")) {
            out.push(entry.path());
        }
    }
}

fn update_shortcuts(app: &AppHandle, icon: &Path) -> Result<(), String> {
    let exe = std::env::current_exe().and_then(fs::canonicalize).map_err(|e| e.to_string())?;
    let mut paths = Vec::new();
    if let Ok(desktop) = app.path().desktop_dir() { shortcuts(&desktop, 0, &mut paths); }
    if let Ok(roaming) = app.path().data_dir() {
        shortcuts(&roaming.join("Microsoft/Windows/Start Menu/Programs"), 4, &mut paths);
        shortcuts(&roaming.join("Microsoft/Internet Explorer/Quick Launch/User Pinned/TaskBar"), 0, &mut paths);
    }
    // COM принадлежит этому потоку. Существующий STA/MTA остаётся настроен как был.
    let init = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    if init.is_err() && init != RPC_E_CHANGED_MODE { return Err(init.message()); }
    for path in paths {
        if let Err(e) = update_shortcut(&path, &exe, icon) {
            eprintln!("[хаб] ярлык {}: {e}", path.display());
        }
    }
    if init.is_ok() { unsafe { CoUninitialize(); } }
    Ok(())
}

fn update_shortcut(path: &Path, exe: &Path, icon: &Path) -> windows::core::Result<()> {
    let path_wide = wide(path);
    let icon_wide = wide(icon);
    let path_arg = PCWSTR(path_wide.as_ptr());
    // IPersistFile только меняет IconLocation. Цель, AUMID и остальные свойства сохраняются.
    unsafe {
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
        let file: IPersistFile = link.cast()?;
        file.Load(path_arg, STGM_READ)?;
        let mut buffer = [0u16; 1024];
        link.GetPath(&mut buffer, std::ptr::null_mut(), 0)?;
        let target = from_wide(&buffer);
        if !target.file_name().is_some_and(|name| exe.file_name().is_some_and(|file| name.eq_ignore_ascii_case(file))) {
            return Ok(());
        }
        let Ok(target) = fs::canonicalize(target) else { return Ok(()) };
        if !target.to_string_lossy().eq_ignore_ascii_case(&exe.to_string_lossy()) { return Ok(()); }
        buffer.fill(0);
        let mut index = 0;
        if link.GetIconLocation(&mut buffer, &mut index).is_ok() && index == 0 && from_wide(&buffer) == icon {
            return Ok(());
        }
        link.SetIconLocation(PCWSTR(icon_wide.as_ptr()), 0)?;
        file.Save(path_arg, true)?;
        SHChangeNotify(SHCNE_UPDATEITEM, SHCNF_PATHW | SHCNF_FLUSHNOWAIT, Some(path_wide.as_ptr().cast()), None);
        Ok(())
    }
}
