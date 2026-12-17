use super::*;

/* ───────── помеченные папки ───────── */

/// Описание папки — общее для всех устройств (лежит в данных хаба: hub/sync-folders/<id>).
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct FolderDef {
    pub id: String,
    pub name: String,
    /// "two-way" — в обе стороны; "backup" — только копия в облако
    pub mode: String,
    #[serde(default)]
    pub exclude: Vec<String>,
}

pub const MARKER: &str = ".hubsync";

pub fn folder_id(name: &str) -> String {
    let base: String = name
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect::<String>()
        .split('-')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let mut b = [0u8; 2];
    rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut b);
    format!("{}-{:02x}{:02x}", if base.is_empty() { "folder" } else { &base[..base.len().min(24)] }, b[0], b[1])
}

pub fn write_marker(path: &Path, def: &FolderDef) -> Result<(), String> {
    let v = json!({ "id": def.id, "mode": def.mode, "encrypt": true, "exclude": def.exclude });
    fs::write(path.join(MARKER), serde_json::to_vec_pretty(&v).map_err(|e| e.to_string())?).map_err(|e| format!("{}: {e}", path.display()))
}

pub fn read_marker(path: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(path.join(MARKER)).ok()?).ok()
}

fn remote_of(def: &FolderDef) -> String {
    crypt(&format!("folders/{}", def.id))
}

fn filter_args(def: &FolderDef) -> Vec<String> {
    let mut a = Vec::new();
    for e in &def.exclude {
        a.push("--exclude".to_string());
        a.push(e.clone());
    }
    a
}

#[derive(Serialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    /// есть только здесь — уйдут на Drive
    pub upload: Vec<String>,
    /// есть только на Drive — придут сюда
    pub download: Vec<String>,
    /// Есть в обоих местах с разным содержимым. Автозамена запрещена.
    pub differ: Vec<String>,
    pub same: usize,
    pub backup: bool,
}

/// Пробный прогон: что сделает первая синхронизация. Ничего не меняет.
pub fn folder_preview(r: &Rclone, def: &FolderDef, path: &Path) -> Result<Preview, SyncError> {
    let remote = remote_of(def);
    let mk = r.run(&["mkdir", &remote], None);
    if !mk.ok {
        return Err(SyncError::from_output(&mk));
    }
    let local = path.to_string_lossy().to_string();
    let mut args: Vec<String> = vec!["check".into(), local, remote, "--download".into(), "--combined".into(), "-".into()];
    args.extend(filter_args(def));
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    let o = r.run(&argv, None);
    // check возвращает код 1, когда есть различия — это не ошибка
    if !o.ok && (o.code != 1 || o.stdout.is_empty()) {
        return Err(SyncError::from_output(&o));
    }
    // rclone check --combined (проверено на 1.76): «+» — только здесь, «-» — только на Drive, «*» — различаются, «=» — одинаковые
    let mut p = Preview { backup: def.mode == "backup", ..Default::default() };
    for line in o.text().lines() {
        let (mark, name) = line.split_once(' ').ok_or_else(|| SyncError::msg("Не удалось разобрать результат сверки файлов"))?;
        match mark {
            "+" => p.upload.push(name.into()),
            "-" => p.download.push(name.into()),
            "*" => p.differ.push(name.into()),
            "=" => p.same += 1,
            _ => return Err(SyncError::msg(format!("Не удалось проверить файл «{name}». Повторите сверку."))),
        }
    }
    if !o.ok && p.differ.is_empty() && p.upload.is_empty() && p.download.is_empty() {
        return Err(SyncError::from_output(&o));
    }
    Ok(p)
}

#[derive(Serialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FolderReport {
    pub conflicts: Vec<String>,
}

/// Синхронизировать папку. resync — первая синхронизация или восстановление после сбоя
/// (объединяет обе стороны, ничего не удаляя); force — пропустить стоп-кран (пользователь подтвердил удаление).
pub fn folder_sync(r: &Rclone, def: &FolderDef, path: &Path, workdir: &Path, resync: bool, force: bool) -> Result<FolderReport, SyncError> {
    if !path.is_dir() {
        return Err(SyncError::msg(format!("папки нет: {}", path.display())));
    }
    if resync {
        // Между пробным прогоном и подтверждением файлы могли измениться.
        // Та же защита действует при восстановлении и прямом вызове команды.
        let preview = folder_preview(r, def, path)?;
        if !preview.differ.is_empty() || (preview.backup && !preview.download.is_empty()) {
            return Err(SyncError {
                kind: "needs-resync".into(), code: "folder-differences".into(),
                message: "Обнаружены разные версии или файлы только в резервной копии. Проверьте пробный прогон. Файлы оставлены на месте.".into(),
            });
        }
    }
    fs::create_dir_all(workdir).map_err(|e| SyncError::msg(e.to_string()))?;
    let remote = remote_of(def);
    let local = path.to_string_lossy().to_string();
    let wd = workdir.to_string_lossy().to_string();
    let mut args: Vec<String> = if def.mode == "backup" {
        let mut a = vec!["sync".to_string(), local, remote.clone()];
        if !force {
            // В отличие от bisync, sync принимает количество, а не процент.
            let mut size = vec!["size".to_string(), remote, "--json".into()];
            size.extend(filter_args(def));
            let out = r.run(&size.iter().map(String::as_str).collect::<Vec<_>>(), None);
            if !out.ok { return Err(SyncError::from_output(&out)); }
            let count = serde_json::from_slice::<Value>(&out.stdout).ok()
                .and_then(|v| v["count"].as_u64()).ok_or_else(|| SyncError::msg("Не удалось проверить число файлов на Drive"))?;
            a.extend(["--max-delete".into(), (count / 2).to_string()]);
        }
        a
    } else {
        let mk = r.run(&["mkdir", &remote], None);
        if !mk.ok {
            return Err(SyncError::from_output(&mk));
        }
        let mut a: Vec<String> = vec![
            "bisync".into(), local, remote, "--workdir".into(), wd,
            "--compare".into(), "size,modtime".into(), "--create-empty-src-dirs".into(),
            "--resilient".into(), "--recover".into(),
            "--conflict-resolve".into(), "none".into(), "--conflict-loser".into(), "num".into(), "--conflict-suffix".into(), "sync-conflict".into(),
            "--max-delete".into(), "50".into(),
        ];
        if resync {
            a.push("--resync".into());
            a.push("--resync-mode".into());
            a.push("newer".into());
        }
        if force {
            a.push("--force".into());
        }
        a
    };
    args.extend(filter_args(def));
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    let o = r.run(&argv, None);
    if !o.ok {
        return Err(SyncError::from_output(&o));
    }
    Ok(FolderReport { conflicts: find_conflicts(path) })
}

/// Файлы-конфликты в папке: «заметка.md.sync-conflict1» и т. п. (пути относительно папки, через «/»)
pub fn find_conflicts(root: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(rd) = fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() {
                stack.push(p);
            } else if e.file_name().to_string_lossy().contains(".sync-conflict") {
                if let Ok(rel) = p.strip_prefix(root) {
                    out.push(rel.to_string_lossy().replace('\\', "/"));
                }
            }
        }
    }
    out.sort();
    out
}

/// Исходное имя для файла-конфликта: «a.md.sync-conflict2» → «a.md»
pub fn conflict_original(rel: &str) -> Option<String> {
    let i = rel.rfind(".sync-conflict")?;
    let tail = &rel[i + ".sync-conflict".len()..];
    if tail.chars().all(|c| c.is_ascii_digit()) {
        Some(rel[..i].to_string())
    } else {
        None
    }
}

/// Оставить выбранную версию: она получает исходное имя, остальные копии этого файла удаляются.
pub fn resolve_conflict(root: &Path, keep_rel: &str) -> Result<String, String> {
    let original = conflict_original(keep_rel).ok_or("это не файл-конфликт")?;
    let safe = |rel: &str| -> Result<PathBuf, String> {
        let p = Path::new(rel);
        if p.components().all(|c| matches!(c, std::path::Component::Normal(_))) { Ok(root.join(p)) } else { Err("недопустимый путь".into()) }
    };
    let keep = safe(keep_rel)?;
    for other in find_conflicts(root) {
        if other != keep_rel && conflict_original(&other).as_deref() == Some(original.as_str()) {
            fs::remove_file(safe(&other)?).map_err(|e| e.to_string())?;
        }
    }
    fs::rename(&keep, safe(&original)?).map_err(|e| e.to_string())?;
    Ok(original)
}
