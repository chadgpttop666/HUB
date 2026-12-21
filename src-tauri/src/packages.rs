//! Пакеты: приложения и темы из папки или zip (этап 3).
//!
//! Установленное хранится в данных хаба, а не отдельной папкой:
//!   hub/apps/<id>/manifest            манифест (JSON)
//!   hub/apps/<id>/files/<путь>        файлы приложения (двоичные значения)
//!   hub/themes/<id>                   theme.json
//!   hub/themes/<id>/photo             фото темы
//! Поэтому приложения и темы шифруются и уезжают на телефон той же синхронизацией, что и данные.
//! Страницы установленных приложений отдаёт протокол hubapp:// (см. lib.rs) — прямо из хранилища.

use serde::Serialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path};

use crate::store::{valid_ns, Store};
use crate::safe_files::{bounded_read, open};

pub const BUILTIN_IDS: &[&str] = &["repetition", "calendar", "chronos", "statistics", "nine-lists", "knowledge", "books", "challenges"];
pub const MAX_TOTAL: u64 = 64 * 1024 * 1024;
pub const MAX_FILES: usize = 3000;
const MAX_DEPTH: usize = 12;
const NS: &str = "hub";

#[derive(Debug, Clone)]
pub struct Package {
    pub kind: Kind,
    pub manifest: Value,
    pub files: BTreeMap<String, Vec<u8>>,
    pub source: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    App,
    Theme,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub kind: Kind,
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub icon: String,
    pub accepts: Vec<String>,
    pub capabilities: Vec<String>,
    pub network: Vec<String>,
    pub card: bool,
    pub files: usize,
    pub size: u64,
    pub source: String,
    /// уже установлено: версия
    pub installed: Option<String>,
    pub trust: Value,
    /// почему нельзя ставить (пусто — можно)
    pub errors: Vec<String>,
    /// что нарушает правила APP_SPEC.md, но не мешает работе
    pub warnings: Vec<String>,
}

fn safe_rel(p: &str) -> Option<String> {
    let p = p.replace('\\', "/");
    let p = p.trim_start_matches("./");
    if p.is_empty() || p.len() > 350 || p.contains(['\0', ':'])
        || p.split('/').count() > MAX_DEPTH || p.split('/').any(|part| part.is_empty() || part == "." || part == ".." || part.len() > 78) {
        return None;
    }
    let path = Path::new(p);
    if !path.components().all(|c| matches!(c, Component::Normal(_))) {
        return None;
    }
    Some(p.to_string())
}

fn skip(rel: &str) -> bool {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    rel.split('/').any(|s| s == "__MACOSX" || s == ".git" || s == "node_modules") || name == ".DS_Store" || name == "Thumbs.db"
}

/// Отличить установочный ZIP от выгрузки приложения по оглавлению архива.
pub fn is_package_zip(path: &Path) -> bool {
    let Ok(file) = open(path, false) else { return false };
    if file.metadata().map_or(true, |m| m.len() > MAX_TOTAL) { return false; }
    let Ok(archive) = zip::ZipArchive::new(file) else { return false };
    if archive.len() > MAX_FILES {
        return false;
    }
    let mut root = None;
    let mut nested_manifest = false;
    let mut single_root = true;
    for name in archive.file_names() {
        let Ok(name) = name else { return false };
        if name.ends_with('/') || skip(&name) { continue; }
        let Some(name) = safe_rel(&name) else { continue };
        if matches!(name.as_str(), "manifest.json" | "theme.json") {
            return true;
        }
        if let Some((folder, relative)) = name.split_once('/') {
            let first = root.get_or_insert_with(|| folder.to_string());
            single_root &= *first == folder;
            nested_manifest |= matches!(relative, "manifest.json" | "theme.json");
        } else {
            single_root = false;
        }
    }
    single_root && nested_manifest
}

/// Прочитать папку или zip. В архиве допускается одна общая папка верхнего уровня.
pub fn read(path: &Path) -> Result<Package, String> {
    let mut files = BTreeMap::new();
    let mut ignored = false;
    let mut visited = 0;
    let mut seen = std::collections::BTreeSet::new();
    let mut total = 0;
    let mut add = |rel: String, size: u64, reader: &mut dyn std::io::Read| -> Result<(), String> {
        if size > MAX_TOTAL - total { return Err("Пакет больше 64 МБ".into()); }
        if !seen.insert(rel.to_lowercase()) { return Err(format!("Повторяющийся путь в пакете: {rel}")); }
        let bytes = bounded_read(reader, MAX_TOTAL - total)?;
        total += bytes.len() as u64;
        files.insert(rel, bytes);
        Ok(())
    };
    let root = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if root.is_dir() {
        open(path, true).map_err(|e| e.to_string())?;
        let mut stack = vec![path.to_path_buf()];
        while let Some(dir) = stack.pop() {
            open(&dir, true).map_err(|e| e.to_string())?;
            for entry in fs::read_dir(&dir).map_err(|e| e.to_string())? {
                let entry = entry.map_err(|e| e.to_string())?;
                visited += 1;
                if visited > MAX_FILES { return Err("В пакете слишком много файлов и каталогов".into()); }
                let p = entry.path();
                let rel = p.strip_prefix(path).map_err(|e| e.to_string())?.to_str().ok_or("Имя файла не читается")?;
                let rel = safe_rel(rel).ok_or("Недопустимый путь в пакете")?;
                if skip(&rel) { ignored = true; continue; }
                if entry.file_type().map_err(|e| e.to_string())?.is_dir() {
                    open(&p, true).map_err(|e| e.to_string())?;
                    stack.push(p);
                } else {
                    let mut file = open(&p, false).map_err(|e| format!("{rel}: {e}"))?;
                    let size = file.metadata().map_err(|e| e.to_string())?.len();
                    add(rel, size, &mut file)?;
                }
            }
        }
    } else {
        let file = open(path, false).map_err(|e| e.to_string())?;
        if file.metadata().map_err(|e| e.to_string())?.len() > MAX_TOTAL { return Err("ZIP больше 64 МБ".into()); }
        let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("это не zip-архив: {e}"))?;
        if archive.len() > MAX_FILES { return Err("В ZIP слишком много файлов и каталогов".into()); }
        for i in 0..archive.len() {
            let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
            let entry_kind = entry.unix_mode().unwrap_or_default() & 0o170000;
            if !matches!(entry_kind, 0 | 0o100000 | 0o040000) { return Err("В пакете есть ссылка или специальный файл".into()); }
            let name = entry.name().map_err(|e| format!("Имя файла в ZIP не читается: {e}"))?;
            let rel = safe_rel(name.trim_end_matches('/')).ok_or("Недопустимый путь в ZIP")?;
            if !entry.is_dir() && skip(&rel) { ignored = true; }
            if !entry.is_dir() && !skip(&rel) { add(rel, entry.size(), &mut entry)?; }
        }
    }
    // одна общая папка верхнего уровня (calendar/manifest.json) — снять её
    let roots: std::collections::BTreeSet<&str> = files.keys().map(|k| k.split('/').next().unwrap_or("")).collect();
    let has_top_manifest = files.contains_key("manifest.json") || files.contains_key("theme.json");
    if !has_top_manifest && roots.len() == 1 && files.keys().all(|k| k.contains('/')) {
        let root = format!("{}/", roots.iter().next().unwrap());
        files = files.into_iter().map(|(k, v)| (k[root.len()..].to_string(), v)).collect();
    }
    let source = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let (kind, mfile) = if files.contains_key("manifest.json") {
        (Kind::App, "manifest.json")
    } else if files.contains_key("theme.json") {
        (Kind::Theme, "theme.json")
    } else {
        return Err("в пакете нет manifest.json (приложение) или theme.json (тема)".into());
    };
    if files.contains_key("hub-signature.json") && (ignored || kind != Kind::App) {
        return Err("В подписанном приложении не допускаются исключённые файлы или каталоги".into());
    }
    let manifest: Value = serde_json::from_slice(&files[mfile]).map_err(|e| format!("{mfile} не читается: {e}"))?;
    Ok(Package { kind, manifest, files, source })
}

fn s(v: &Value, k: &str) -> String {
    v.get(k).and_then(Value::as_str).unwrap_or("").to_string()
}

/// Проверка по APP_SPEC.md: ошибки — ставить нельзя, предупреждения — можно, но стоит поправить.
pub fn check(pkg: &Package, store: &Store) -> Preview {
    let m = &pkg.manifest;
    let mut errors = Vec::new();
    let mut warnings = Vec::new();
    let id = s(m, "id");
    let name = s(m, "name");
    if id.is_empty() {
        errors.push("в манифесте нет поля «id»".to_string());
    } else if !valid_ns(&id) || id == "hub" {
        errors.push(format!("«id» = «{id}»: только строчные латинские буквы, цифры и - _ . (до 64 знаков), не «hub»"));
    }
    if name.trim().is_empty() {
        errors.push("в манифесте нет поля «name»".to_string());
    }
    let mut accepts = Vec::new();
    let mut capabilities = Vec::new();
    let mut network = Vec::new();
    let mut card = false;
    let installed;
    match pkg.kind {
        Kind::App => {
            if BUILTIN_IDS.contains(&id.as_str()) { errors.push("Этот идентификатор зарезервирован встроенным приложением".into()); }
            let entry = m.get("entry").and_then(Value::as_str).unwrap_or("index.html");
            if !pkg.files.contains_key(entry) {
                errors.push(format!("нет файла страницы «{entry}»"));
            }
            if let Some(a) = m.get("accepts") {
                match a.as_array() {
                    Some(list) => {
                        for x in list {
                            if s(x, "type").is_empty() {
                                errors.push("в «accepts» у элемента нет «type»".to_string());
                            } else {
                                let label = if s(x, "label").is_empty() { s(x, "type") } else { s(x, "label") };
                                match x.get("files") {
                                    Some(Value::Bool(true)) => accepts.push(format!("{label} · с вложениями")),
                                    None | Some(Value::Bool(false)) => accepts.push(label),
                                    _ => errors.push("«accepts.files» должен быть true или false".into()),
                                }
                            }
                        }
                    }
                    None => errors.push("«accepts» должен быть списком".to_string()),
                }
            }
            if let Some(value) = m.pointer("/permissions/network") {
                if let Some(list) = value.as_array().filter(|list| list.len() <= 32) {
                    for h in list {
                        let source = h.as_str().unwrap_or("");
                        match network_source(source) {
                            Some(origin) => network.push(origin),
                            None => errors.push(format!("Недопустимый сетевой адрес «{source}»")),
                        }
                    }
                } else { errors.push("«permissions.network» — список до 32 HTTPS-адресов".into()); }
            }
            for (field, label) in [
                ("calendar", "Создание и обновление своих событий в календаре"),
                ("reminders", "Напоминания и будильники с подтверждением"),
                ("files", "Выбор файлов по запросу и отправка вложений в корзину"),
                ("metrics", "Передача числовых показателей приложения в Статистику"),
            ] {
                match m.get("permissions").and_then(|p| p.get(field)) {
                    Some(Value::Bool(true)) => capabilities.push(label.into()),
                    None | Some(Value::Bool(false)) => {}
                    _ => errors.push(format!("«permissions.{field}» должен быть true или false")),
                }
            }
            if let Some(open) = m.pointer("/permissions/openApps") {
                if let Some(list) = open.as_array().filter(|list| list.len() <= 64) {
                    for app in list {
                        if let Some(id) = app.as_str().filter(|id| *id != "hub" && valid_ns(id)) {
                            capabilities.push(format!("Открытие приложения «{id}»"));
                        } else {
                            errors.push("«permissions.openApps» должен содержать идентификаторы приложений".into());
                        }
                    }
                } else {
                    errors.push("«permissions.openApps» должен быть списком до 64 приложений".into());
                }
            }
            if let Some(actions) = m.get("actions") {
                let valid = actions.as_array().is_some_and(|list| list.len() <= 64 && list.iter().all(|a| {
                    a.as_str().is_some_and(|s| !s.is_empty() && s.len() <= 48
                        && s.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-' || c == b'_'))
                }));
                if !valid {
                    errors.push("«actions» — до 64 имён экранов из строчных латинских букв, цифр, дефисов и подчёркиваний (до 48 знаков)".into());
                }
            }
            card = m.get("card").and_then(Value::as_bool).unwrap_or(false);
            installed = store.get_json(NS, &format!("apps/{id}/manifest")).ok().flatten().map(|v| s(&v, "version"));
            lint(pkg, &network, &mut warnings);
        }
        Kind::Theme => {
            let base = s(m, "base");
            if !["dark", "light", "solid"].contains(&base.as_str()) {
                errors.push("«base» — dark, light или solid".to_string());
            }
            let photo = s(m, "photo");
            if !photo.is_empty() && !pkg.files.contains_key(&photo) {
                errors.push(format!("нет файла фото «{photo}»"));
            }
            if let Some(t) = m.get("tokens").and_then(Value::as_object) {
                for (k, v) in t {
                    if !v.is_string() || !k.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-') {
                        errors.push(format!("токен «{k}»: имя из строчных букв и дефисов, значение — строка"));
                    }
                }
            }
            installed = store.get_json(NS, &format!("themes/{id}")).ok().flatten().map(|v| s(&v, "version"));
        }
    }
    let trust = if pkg.kind==Kind::App && errors.is_empty() {
        crate::extension_signing::inspect(pkg, store, &id).unwrap_or_else(|error|{errors.push(error);Value::Null})
    } else {Value::Null};
    Preview {
        trust,
        kind: pkg.kind,
        id,
        name,
        version: s(m, "version"),
        description: s(m, "description"),
        icon: s(m, "icon"),
        accepts,
        capabilities,
        network,
        card,
        files: pkg.files.len(),
        size: pkg.files.values().map(|v| v.len() as u64).sum(),
        source: pkg.source.clone(),
        installed,
        errors,
        warnings,
    }
}

fn network_source(source: &str) -> Option<String> {
    if source.len() > 200 { return None; }
    let rest = source.strip_prefix("https://")?;
    let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
    if !authority.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b':'))
        || !path.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'~' | b'-' | b'/'))
        || path.contains("//") { return None; }
    let url = reqwest::Url::parse(source).ok()?;
    url.host_str()?;
    Some(url.origin().ascii_serialization() + url.path())
}

/// Правила оформления из APP_SPEC.md — по тексту файлов, без запуска.
fn lint(pkg: &Package, network: &[String], warnings: &mut Vec<String>) {
    let mut colors = Vec::new();
    let mut fonts = Vec::new();
    let mut external = Vec::new();
    for (rel, bytes) in &pkg.files {
        let ext = rel.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
        if !["html", "htm", "css", "js", "mjs"].contains(&ext.as_str()) {
            continue;
        }
        let text = String::from_utf8_lossy(bytes);
        for (i, line) in text.lines().enumerate() {
            let low = line.to_ascii_lowercase();
            let hex = hex_color(line);
            if hex || low.contains("rgb(") || low.contains("rgba(") || low.contains("hsl(") {
                if colors.len() < 3 {
                    colors.push(format!("{rel}:{}", i + 1));
                }
            }
            if let Some(p) = low.find("font-family") {
                let rest = &low[p..];
                if !rest.contains("var(--") && !rest.contains("inherit") && fonts.len() < 3 {
                    fonts.push(format!("{rel}:{}", i + 1));
                }
            }
            for marker in ["src=\"http", "src='http", "href=\"http", "href='http", "@import url(http", "@import \"http"] {
                if let Some(p) = low.find(marker) {
                    let url: String = line[p..].split(['"', '\'', '(']).nth(1).unwrap_or("").chars().take(80).collect();
                    let is_link_tag = low.contains("<a ") && marker.starts_with("href");
                    if !is_link_tag && !network.iter().any(|h| url.starts_with(h.as_str())) && external.len() < 3 {
                        external.push(format!("{rel}:{} ({url})", i + 1));
                    }
                }
            }
        }
    }
    if !colors.is_empty() {
        warnings.push(format!("свои цвета вместо токенов темы: {}", colors.join(", ")));
    }
    if !fonts.is_empty() {
        warnings.push(format!("свои шрифты вместо var(--font-…): {}", fonts.join(", ")));
    }
    if !external.is_empty() {
        warnings.push(format!("загрузка из интернета без заявки в манифесте (хаб её заблокирует): {}", external.join(", ")));
    }
}

fn hex_color(line: &str) -> bool {
    let b = line.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'#' && (i == 0 || !(b[i - 1].is_ascii_alphanumeric() || b[i - 1] == b'&')) {
            let n = b[i + 1..].iter().take_while(|c| c.is_ascii_hexdigit()).count();
            let after = b.get(i + 1 + n).copied().unwrap_or(b' ');
            if matches!(n, 3 | 4 | 6 | 8) && !after.is_ascii_alphanumeric() && after != b'-' && after != b'_' {
                // #fff, #f0b46a — но не #id в селекторе вида #abc { … } и не якорь «#top»
                let tail = line[i + 1 + n..].trim_start();
                if !tail.starts_with('{') && !tail.starts_with(',') && !tail.starts_with('.') && !tail.starts_with(':') {
                    return true;
                }
            }
        }
        i += 1;
    }
    false
}

fn mime_of(rel: &str) -> &'static str {
    match rel.rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        _ => "application/octet-stream",
    }
}

/// Поставить (или обновить) проверенный пакет. Старые файлы приложения убираются, данные приложения остаются.
pub fn install(pkg: &Package, store: &Store) -> Result<String, String> {
    let p = check(pkg, store);
    if !p.errors.is_empty() {
        return Err(p.errors.join("; "));
    }
    match pkg.kind {
        Kind::App => {
            let revision = format!("{:032x}", rand::random::<u128>());
            let base = format!("apps/{}/releases/{revision}/", p.id);
            let result = (|| {
                for (relative, bytes) in &pkg.files {
                    store.set_blob(NS, &format!("{base}{relative}"), "", bytes)?;
                }
                let mut manifest = pkg.manifest.clone();
                if let Some(key)=p.trust["key"].as_str() {
                    manifest["publisherKey"]=json!(key);
                }
                manifest["installedAt"] = json!(crate::store::now_ms());
                manifest["packageRevision"] = json!(revision);
                manifest["packageFiles"] = json!(pkg.files.iter().map(|(path,bytes)| (path,bytes.len())).collect::<BTreeMap<_,_>>());
                store.set_json(NS, &format!("apps/{}/manifest", p.id), &manifest)
            })();
            if result.is_err() { let _ = remove_prefix(store, &base); }
            result?;

        }
        Kind::Theme => {
            let mut m = pkg.manifest.clone();
            let photo = s(&m, "photo");
            if !photo.is_empty() {
                store.set_blob(NS, &format!("themes/{}/photo", p.id), mime_of(&photo), &pkg.files[&photo])?;
            }
            m["custom"] = json!(true);
            store.set_json(NS, &format!("themes/{}", p.id), &m)?;
        }
    }
    Ok(p.id)
}

pub fn remove_prefix(store: &Store, prefix: &str) -> Result<usize, String> {
    let keys: Vec<String> = store.keys(NS)?.into_iter().map(|(k, _)| k).filter(|k| k.starts_with(prefix)).collect();
    for k in &keys {
        store.remove(NS, k)?;
    }
    Ok(keys.len())
}

/// Удалить приложение; с data = true — и его данные (карточку, доставки оставляем разбирать хабу).
pub fn uninstall_app(store: &Store, id: &str, data: bool) -> Result<(), String> {
    if !valid_ns(id) || id == NS || BUILTIN_IDS.contains(&id) { return Err("Это приложение нельзя удалить".into()); }
    if !data {
        if let Some(m)=store.get_json(NS,&format!("apps/{id}/manifest"))? {
            if let Some(key)=m["publisherKey"].as_str(){
                store.set_json(NS,&format!("developer-keys/{id}"),&json!(key))?;
            }
        }
    }
    remove_prefix(store, &format!("apps/{id}/"))?;
    let _ = store.remove(NS, &format!("cards/{id}"));
    if data && valid_ns(id) {
        for (k, _) in store.keys(id)? {
            store.remove(id, &k)?;
        }
        store.remove(NS,&format!("developer-keys/{id}"))?;
    }
    Ok(())
}

pub fn remove_theme(store: &Store, id: &str) -> Result<(), String> {
    store.remove(NS, &format!("themes/{id}"))?;
    let _ = store.remove(NS, &format!("themes/{id}/photo"));
    Ok(())
}

/// Установленные приложения: (id, манифест)
pub fn installed_apps(store: &Store) -> Vec<(String, Value)> {
    let Ok(d) = store.dump_prefix(NS, "apps") else { return vec![] };
    d.json
        .into_iter()
        .filter_map(|(k, v)| {
            let id = k.strip_prefix("apps/")?.strip_suffix("/manifest")?.to_string();
            (!id.contains('/')).then_some((id, v))
        })
        .collect()
}

/// Файл установленного приложения для hubapp://
pub fn app_file(store: &Store, id: &str, rel: &str) -> Option<Vec<u8>> {
    let manifest = store.get_json(NS, &format!("apps/{id}/manifest")).ok().flatten()?;
    let key = if let Some(revision) = manifest["packageRevision"].as_str() {
        if revision.len() != 32 || !revision.bytes().all(|byte| byte.is_ascii_hexdigit()) { return None; }
        format!("apps/{id}/releases/{revision}/{rel}")
    } else { format!("apps/{id}/files/{rel}") };
    store.get_blob(NS, &key).ok().flatten()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::DataKey;
    use std::io::Write;

    fn store() -> (tempfile::TempDir, Store) {
        let d = tempfile::tempdir().unwrap();
        let s = Store::new(d.path().join("data"));
        s.set_key(Some(DataKey::random()));
        (d, s)
    }

    fn write_app(dir: &Path, html: &str, manifest: Value) {
        fs::create_dir_all(dir).unwrap();
        fs::write(dir.join("manifest.json"), manifest.to_string()).unwrap();
        fs::write(dir.join("index.html"), html).unwrap();
    }

    #[test]
    fn folder_install_serve_update_uninstall() {
        let (d, st) = store();
        let app = d.path().join("cal");
        write_app(&app, "<h1 class=\"hub-page-title\">Календарь</h1>", json!({"id": "user-calendar", "name": "Календарь", "version": "0.1.0", "accepts": [{"type": "task", "label": "Событие"}]}));
        let pkg = read(&app).unwrap();
        let p = check(&pkg, &st);
        assert!(p.errors.is_empty() && p.warnings.is_empty(), "{p:?}");
        assert_eq!((p.kind, p.accepts.clone(), p.installed.clone()), (Kind::App, vec!["Событие".to_string()], None));
        install(&pkg, &st).unwrap();
        assert_eq!(installed_apps(&st)[0].0, "user-calendar");
        assert!(String::from_utf8(app_file(&st, "user-calendar", "index.html").unwrap()).unwrap().contains("Календарь"));
        // обновление: видна прежняя версия, лишние старые файлы уходят
        fs::write(app.join("old.js"), "1").unwrap();
        install(&read(&app).unwrap(), &st).unwrap();
        fs::remove_file(app.join("old.js")).unwrap();
        write_app(&app, "<h1>v2</h1>", json!({"id": "user-calendar", "name": "Календарь", "version": "0.2.0"}));
        let pkg2 = read(&app).unwrap();
        assert_eq!(check(&pkg2, &st).installed.as_deref(), Some("0.1.0"));
        install(&pkg2, &st).unwrap();
        assert!(app_file(&st, "user-calendar", "old.js").is_none());
        st.set_json("user-calendar", "events/1", &json!({"t": 1})).unwrap();
        uninstall_app(&st, "user-calendar", false).unwrap();
        assert!(installed_apps(&st).is_empty());
        assert!(st.get_json("user-calendar", "events/1").unwrap().is_some(), "данные остались");
    }

    #[test]
    fn zip_with_top_folder_and_checks() {
        let (d, st) = store();
        let zpath = d.path().join("cal.zip");
        let mut z = zip::ZipWriter::new(fs::File::create(&zpath).unwrap());
        let o = zip::write::SimpleFileOptions::default();
        z.start_file("calendar/manifest.json", o).unwrap();
        z.write_all(json!({"id": "Cal!", "name": ""}).to_string().as_bytes()).unwrap();
        z.start_file("calendar/index.html", o).unwrap();
        z.write_all(b"<style>body{color:#ff0000;font-family:Arial}</style><script src=\"https://cdn.example.com/x.js\"></script><a href=\"https://site\">ok</a>").unwrap();
        z.start_file("__MACOSX/._x", o).unwrap();
        z.finish().unwrap();
        assert!(is_package_zip(&zpath));
        let backup = d.path().join("backup.zip");
        let mut z = zip::ZipWriter::new(fs::File::create(&backup).unwrap());
        z.start_file("theory-base.json", o).unwrap();
        z.write_all(b"{}").unwrap();
        z.finish().unwrap();
        assert!(!is_package_zip(&backup));
        let pkg = read(&zpath).unwrap();
        assert!(pkg.files.contains_key("index.html") && !pkg.files.keys().any(|k| k.contains("evil") || k.contains("MACOSX")), "{:?}", pkg.files.keys());
        let p = check(&pkg, &st);
        assert_eq!(p.errors.len(), 2, "{:?}", p.errors);
        assert_eq!(p.warnings.len(), 3, "{:?}", p.warnings);
        assert!(install(&pkg, &st).is_err());
    }

    #[test]
    fn rejects_duplicate_paths_and_folder_links() {
        let d = tempfile::tempdir().unwrap();
        let archive = d.path().join("app.zip");
        let o = zip::write::SimpleFileOptions::default();
        let mut zip = zip::ZipWriter::new(fs::File::create(&archive).unwrap());
        for name in ["index.html", "INDEX.HTML"] {
            zip.start_file(name, o).unwrap();
            zip.write_all(b"test").unwrap();
        }
        zip.finish().unwrap();
        assert!(read(&archive).unwrap_err().contains("Повторяющийся путь"));
        #[cfg(unix)]
        {
            let folder = d.path().join("app");
            write_app(&folder, "test", json!({"id":"example","name":"Example"}));
            std::os::unix::fs::symlink(&archive, folder.join("linked.zip")).unwrap();
            assert!(read(&folder).is_err());
        }
    }

    #[test]
    fn theme_package() {
        let (d, st) = store();
        let t = d.path().join("dawn");
        fs::create_dir_all(&t).unwrap();
        fs::write(t.join("theme.json"), json!({"id": "dawn", "name": "Рассвет", "base": "dark", "photo": "photo.jpg", "tokens": {"scrim-top": "rgba(6,12,9,0.6)"}}).to_string()).unwrap();
        fs::write(t.join("photo.jpg"), b"\xff\xd8jpeg").unwrap();
        let pkg = read(&t).unwrap();
        assert_eq!(pkg.kind, Kind::Theme);
        assert!(check(&pkg, &st).errors.is_empty());
        install(&pkg, &st).unwrap();
        assert_eq!(st.get_json(NS, "themes/dawn").unwrap().unwrap()["custom"], json!(true));
        assert!(st.get_blob(NS, "themes/dawn/photo").unwrap().is_some());
        remove_theme(&st, "dawn").unwrap();
        assert!(st.get_json(NS, "themes/dawn").unwrap().is_none());
    }

    /// Шаблон и календарь — по правилам APP_SPEC.md: проверка установщика не находит ни одного нарушения.
    #[test]
    fn template_and_calendar_follow_spec() {
        let (_d, st) = store();
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        for dir in ["templates/app", "apps/calendar"] {
            let p = check(&read(&root.join(dir)).unwrap(), &st);
            let expected = if dir == "apps/calendar" { vec!["Этот идентификатор зарезервирован встроенным приложением"] } else { vec![] };
            assert_eq!(p.errors, expected, "{dir}");
            assert!(p.warnings.is_empty(), "{dir}: {:?}", p.warnings);
        }
    }

    #[test]
    fn hex_detection() {
        assert!(hex_color("color: #fff;"));
        assert!(hex_color("background:#f0b46a"));
        assert!(!hex_color("#app { display: grid }"));
        assert!(!hex_color("<a href=\"#top\">"));
        assert!(!hex_color("&#123; entity"));
        assert!(!hex_color("color: var(--text)"));
    }
}
