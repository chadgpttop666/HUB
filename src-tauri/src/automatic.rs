//! Архивы принадлежат конкретной настройке и профилю. Чужие файлы не перечисляем.
#[cfg(any(windows, test))]
use serde::{Deserialize, Serialize};
#[cfg(any(windows, test))]
use std::collections::BTreeSet;

#[cfg(any(windows, test))]
const DAY: u64 = 86_400_000;

#[cfg(any(windows, test))]
#[derive(Clone, Serialize, Deserialize)]
struct Generation {
    at: u64,
    digest: String,
}

#[cfg(any(windows, test))]
/// По одной последней проверенной копии на период, UTC, начало недели в понедельник.
fn keep(files: &[Generation]) -> BTreeSet<u64> {
    let (mut days, mut weeks, mut months) = (BTreeSet::new(), BTreeSet::new(), BTreeSet::new());
    let mut result = BTreeSet::new();
    for file in files.iter().rev() {
        let day = file.at / DAY;
        let iso = crate::quick::iso(file.at);
        let daily = days.len() < 7 && days.insert(day);
        let weekly = weeks.len() < 4 && weeks.insert((day + 3) / 7);
        let monthly = months.len() < 3 && months.insert(iso[..7].to_owned());
        if daily || weekly || monthly {
            result.insert(file.at);
        }
    }
    result
}

#[cfg(any(windows, test))]
fn digest(path: &std::path::Path) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let mut file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    std::io::copy(&mut file, &mut hash).map_err(|e| e.to_string())?;
    Ok(format!("{:x}", hash.finalize()))
}

#[cfg(any(windows, all(desktop, test)))]
mod windows_schedule {
    use super::*;
    use crate::{
        backup,
        chronos_quick::protect,
        store::{now_ms, write_atomic, Store},
    };
    use std::{fs, path::PathBuf};
    use zeroize::Zeroizing;
    #[derive(Serialize, Deserialize)]
    struct Config {
        folder: PathBuf,
        period: u64,
        password: Vec<u8>,
        id: String,
        files: Vec<Generation>,
    }
    pub(super) fn schedule(
        db: &Store,
        action: &str,
        folder: Option<String>,
        period: Option<u64>,
        password: Option<String>,
    ) -> Result<String, String> {
        static JOB: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _job = JOB.try_lock().map_err(|_| "Копирование уже идёт")?;
        let session = db.session();
        let key = db.data_key()?;
        let path = db
            .root()
            .parent()
            .ok_or("Нет папки профиля")?
            .join("auto.sealed");
        let save = |cfg: &Config| {
            let bytes = serde_json::to_vec(cfg).map_err(|e| e.to_string())?;
            write_atomic(
                &path,
                &crate::crypto::seal_record(&key, b"hub auto v1", &bytes),
            )
        };
        if action == "off" {
            if path.try_exists().map_err(|e| e.to_string())? {
                fs::remove_file(path).map_err(|e| e.to_string())?;
            }
            return Ok("Автокопии отключены. Файлы сохранены.".into());
        }
        let mut cfg: Config = if action == "enable" {
            let pw = Zeroizing::new(password.ok_or("Введите пароль архива")?);
            crate::hubsvc::check_password(&pw)?;
            let folder =
                fs::canonicalize(folder.ok_or("Выберите папку")?).map_err(|e| e.to_string())?;
            let profile =
                fs::canonicalize(db.root().parent().unwrap()).map_err(|e| e.to_string())?;
            if !folder.is_dir() || folder.starts_with(profile) {
                return Err("Выберите папку вне профиля".into());
            }
            let period = period
                .filter(|v| matches!(v, 1 | 7 | 30))
                .ok_or("Выберите период")?;
            let config = Config {
                folder,
                period,
                password: protect(pw.as_bytes(), true)?,
                id: format!("{:032x}", rand::random::<u128>()),
                files: vec![],
            };
            // Commit replacement settings only after the first verified archive.
            config
        } else {
            if !path.try_exists().map_err(|e| e.to_string())? {
                return Ok("Автокопии отключены".into());
            }
            let bytes = fs::read(&path).map_err(|e| e.to_string())?;
            serde_json::from_slice(&crate::crypto::open_record(&key, b"hub auto v1", &bytes)?)
                .map_err(|e| e.to_string())?
        };
        let now = now_ms();
        let status = |cfg: &Config| {
            format!(
                "Период в днях — {}. Папка — {}. Последняя проверенная копия — {}",
                cfg.period,
                cfg.folder.display(),
                cfg.files
                    .last()
                    .map(|f| crate::quick::iso(f.at))
                    .unwrap_or_else(|| "ещё не создана".into())
            )
        };
        if action == "status"
            || cfg
                .files
                .last()
                .is_some_and(|f| now.saturating_sub(f.at) < cfg.period * DAY)
        {
            return Ok(status(&cfg));
        }
        let secret = Zeroizing::new(protect(&cfg.password, false)?);
        let pw = std::str::from_utf8(&secret).map_err(|_| "Настройте пароль заново")?;
        let target = cfg.folder.join(format!("Hub-{}", cfg.id));
        if !cfg.folder.is_dir() {
            return Err("Папка автокопий недоступна".into());
        }
        if !target.exists() {
            fs::create_dir(&target).map_err(|e| e.to_string())?;
        }
        if fs::canonicalize(&target).map_err(|e| e.to_string())? != target {
            return Err("Папка автокопий изменилась".into());
        }
        let file = backup::verified_archive(&target, db, pw, |_| {})?;
        if db.session() != session {
            return Err("Сеанс завершён".into());
        }
        let hash = digest(file.path())?;
        let dest = |stamp| target.join(format!("Hub-{stamp}.zip"));
        file.persist_noclobber(dest(now))
            .map_err(|e| e.to_string())?;
        cfg.files.push(Generation {
            at: now,
            digest: hash,
        });
        save(&cfg)?;
        let wanted = keep(&cfg.files);
        cfg.files.retain(|f| {
            let p = dest(f.at);
            wanted.contains(&f.at)
                || p.is_symlink()
                || digest(&p).ok().as_ref() != Some(&f.digest)
                || fs::remove_file(&p).is_err()
        });
        save(&cfg)?;
        Ok(status(&cfg))
    }
}

#[tauri::command]
pub async fn auto_backup(
    window: tauri::WebviewWindow,
    action: String,
    folder: Option<String>,
    period: Option<u64>,
    password: Option<String>,
) -> Result<String, String> {
    crate::trusted_shell(&window)?;
    #[cfg(windows)]
    {
        use tauri::Manager;
        if action == "due" || action == "enable" {
            if let Err(error) = window.state::<crate::hubsvc::Hub>().require_idle_transfer() {
                if action == "due" {return Ok("deferred".into());}
                return Err(error);
            }
        }
        tauri::async_runtime::spawn_blocking(move || {
            windows_schedule::schedule(
                &window.state::<crate::store::Store>(),
                &action,
                folder,
                period,
                password,
            )
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = (action, folder, period, password);
        Ok(String::new())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(desktop)]
    #[test]
    fn schedule_is_opt_in_and_preserves_previous_files() {
        let temp = tempfile::tempdir().unwrap();
        let db = crate::store::Store::new(temp.path().join("profile/data"));
        db.open_with_key(crate::crypto::DataKey::random(), true)
            .unwrap();
        let dest = temp.path().join("archives");
        std::fs::create_dir(&dest).unwrap();
        let call = |action| windows_schedule::schedule(&db, action, None, None, None);
        assert!(call("due").unwrap().contains("отключены"));
        windows_schedule::schedule(
            &db,
            "enable",
            Some(dest.to_string_lossy().to_string()),
            Some(1),
            Some("test password".into()),
        )
        .unwrap();
        call("due").unwrap();
        let config = temp.path().join("profile/auto.sealed");
        let before = std::fs::read(&config).unwrap();
        db.set_json("books","materials/b/m",&serde_json::json!({"files":["missing.epub"]})).unwrap();
        let err = windows_schedule::schedule(&db,"enable",Some(dest.to_string_lossy().to_string()),
            Some(7),Some("another password".into())).unwrap_err();
        assert!(err.contains("missing.epub"));
        assert_eq!(std::fs::read(config).unwrap(),before);
        assert!(call("status").unwrap().contains("днях — 1"));
        call("off").unwrap();
        let series = std::fs::read_dir(&dest)
            .unwrap()
            .find(|e| e.as_ref().unwrap().path().read_dir().unwrap().next().is_some())
            .unwrap()
            .unwrap()
            .path();
        assert_eq!(std::fs::read_dir(series).unwrap().count(), 1);
    }
    #[test]
    fn keeps_separate_generations() {
        let files: Vec<_> = (0..100)
            .map(|d| Generation {
                at: d * DAY,
                digest: String::new(),
            })
            .collect();
        let kept = keep(&files);
        assert!(kept.len() <= 14 && kept.len() > 7);
        assert!((93..100).all(|d| kept.contains(&(d * DAY))));
        assert!(!kept.contains(&0));
        assert!(kept.contains(&(58 * DAY)));
    }
}
