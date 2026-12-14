// Device-only, intentionally available while the encrypted profile is locked.
// The shell decodes selected audio. Only bounded mono PCM ever reaches a native player.
use base64::{engine::general_purpose::STANDARD, Engine};
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{Manager, WebviewWindow};

pub(crate) fn path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("alarm-tone.wav"))
}

fn wave(samples: &[u8]) -> Result<Vec<u8>, String> {
    let len = samples.len();
    if !(4410..=2_646_000).contains(&len) || len % 2 != 0 || samples.iter().all(|v| *v == 0) {
        return Err("Нужна запись со звуком длиной от 0,1 до 60 секунд".into());
    }
    let mut wav = Vec::with_capacity(len + 44);
    wav.extend(b"RIFF");
    wav.extend((36 + len as u32).to_le_bytes());
    wav.extend(b"WAVEfmt ");
    wav.extend(16u32.to_le_bytes());
    wav.extend([1, 0, 1, 0]);
    wav.extend(22050u32.to_le_bytes());
    wav.extend(44100u32.to_le_bytes());
    wav.extend([2, 0, 16, 0]);
    wav.extend(b"data");
    wav.extend((len as u32).to_le_bytes());
    wav.extend(samples);
    Ok(wav)
}

#[tauri::command]
pub async fn alarm_tone(
    window: WebviewWindow,
    action: String,
    pcm: Option<String>,
) -> Result<String, String> {
    crate::trusted_shell(&window)?;
    let dest = path(window.app_handle())?;
    match action.as_str() {
        "save" => {
            let text = pcm
                .filter(|v| v.len() <= 3_528_000)
                .ok_or("Слишком длинная запись")?;
            let audio = STANDARD.decode(text).map_err(|_| "Ошибка чтения мелодии")?;
            crate::store::write_atomic(&dest, &wave(&audio)?)?;
        }
        "reset" => {
            if dest.exists() {
                std::fs::remove_file(dest).map_err(|e| e.to_string())?;
            }
        }
        "read" if dest.is_file() => {
            let bytes = std::fs::read(dest).map_err(|e| e.to_string())?;
            if bytes.len() > 2_646_044 {
                return Err("Ошибка размера мелодии".into());
            }
            return Ok(STANDARD.encode(bytes));
        }
        "read" => {}
        _ => return Err("Неизвестное действие".into()),
    }
    Ok(String::new())
}

#[derive(Default)]
pub struct Answer(pub Mutex<Option<(String, bool)>>);

#[tauri::command]
pub fn alarm_answer(window: WebviewWindow, snooze: bool) -> Result<(), String> {
    if !window.label().starts_with("alarm-") {
        return Err("Нет активного будильника".into());
    }
    *window
        .state::<Answer>()
        .0
        .lock()
        .map_err(|e| e.to_string())? = Some((window.label().into(), snooze));
    Ok(())
}

#[cfg(desktop)]
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn present(app: &tauri::AppHandle, label: &str, external: bool) -> tauri::Result<()> {
    let url = if external {
        "alarm.html?source=app"
    } else {
        "alarm.html"
    };
    let popup = tauri::WebviewWindowBuilder::new(app, label, tauri::WebviewUrl::App(url.into()))
        .title("Будильник Хаба")
        .decorations(false)
        .always_on_top(true)
        .inner_size(430., 340.)
        .resizable(false)
        .center()
        .focused(true)
        .disable_drag_drop_handler()
        .build()?;
    let _ = popup.show();
    let _ = popup.set_focus();
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn bounded_wave() {
        let w = super::wave(&vec![1; 44100]).unwrap();
        assert_eq!(&w[..4], b"RIFF");
        assert_eq!(&w[36..40], b"data");
        assert_eq!(w.len(), 44144);
        assert!(super::wave(&[1; 100]).is_err());
        assert!(super::wave(&[0; 4410]).is_err());
        assert!(super::wave(&[1; 4411]).is_err());
        assert!(super::wave(&vec![1; 2646002]).is_err());
    }
}
