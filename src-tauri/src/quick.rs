//! Мысль в корзину из мини-окна (Ctrl+Alt+Пробел) — в том числе когда хаб заперт.
//!
//! Хаб открыт — элемент сразу ложится в корзину (`hub/inbox/<id>`).
//! Хаб заперт — данные хаба закрыты, писать в них нечем. Тогда мысль запирается **открытым ключом**
//! этого устройства (sealed box: X25519 + XSalsa20-Poly1305) и ложится файлом в `pending/`.
//! Закрытый ключ хранится в данных хаба (`hub/device/inbox-secret`, зашифрован ключом данных,
//! не синхронизируется), поэтому прочитать такие мысли можно только после пароля: при входе они
//! переезжают в корзину, а файлы удаляются.
//! Кто сел за запертый ПК, может добавить мысль, но не может прочитать ни её, ни остальное.

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;

pub(crate) const ATTACHMENT_LIMIT: u64 = 128 * 1024 * 1024;
use dryoc::classic::crypto_box::{crypto_box_seal, crypto_box_seal_open};
use dryoc::constants::CRYPTO_BOX_SEALBYTES;
use dryoc::dryocbox::StackKeyPair;
use dryoc::types::ByteArray;
use zeroize::Zeroizing;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::store::{now_ms, write_atomic, Store};
use crate::sync::Clock;

const SECRET_KEY: &str = "device/inbox-secret";
const LOCKED_PENDING_LIMIT: usize = 32;
const LOCKED_BYTES_LIMIT: u64 = 192 * 1024 * 1024;
static LAST_LOCKED_CAPTURE: Mutex<Option<Instant>> = Mutex::new(None);

pub struct Quick {
    pending: PathBuf,
    public: PathBuf,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureFile {
    name: String,
    #[serde(rename = "type")]
    mime: String,
    last_modified: u64,
    data: String,
}

#[derive(Deserialize, Serialize)]
struct Pending {
    item: Value,
    files: Vec<CaptureFile>,
}

pub struct Captured {
    pub status: &'static str,
    pub saved: Option<(Value, Option<Clock>)>,
}

impl Pending {
    fn save(&self, store: &Store) -> Result<Option<Clock>, String> {
        let id = self.item["id"].as_str().filter(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric()))
            .ok_or("Мысль из мини-окна повреждена")?;
        let key = format!("inbox/{id}");
        if store.get_json("hub", &key)?.is_some() { return Ok(None); }
        for (index, file) in self.files.iter().enumerate() {
            let bytes = B64.decode(&file.data).map_err(|_| "Вложение повреждено")?;
            store.set_blob("hub", &format!("inbox-files/{id}/{index}"), &file.mime, &bytes)?;
        }
        store.set_json_from("hub", &key, &self.item, None)
    }
}

impl Quick {
    pub fn new(base: &Path) -> Self {
        Quick { pending: base.join("pending"), public: base.join("inbox.pub") }
    }

    /// После входа: убедиться, что пара ключей есть, и забрать мысли, оставленные при запертом хабе.
    pub fn after_unlock(&self, store: &Store) -> Result<usize, String> {
        let keys = match store.get_json("hub", SECRET_KEY)?.and_then(|v| v.as_str().map(str::to_string)) {
            Some(b) => {
                let bytes: [u8; 32] = B64.decode(b).map_err(|e| e.to_string())?.try_into().map_err(|_| "ключ корзины повреждён")?;
                StackKeyPair::from_secret_key(bytes.into())
            }
            None => {
                let keys = StackKeyPair::generate();
                store.set_json_quiet("hub", SECRET_KEY, &json!(B64.encode(keys.secret_key.as_array())))?;
                keys
            }
        };
        let public = B64.encode(keys.public_key.as_array());
        if fs::read_to_string(&self.public).ok().as_deref() != Some(public.as_str()) {
            write_atomic(&self.public, public.as_bytes())?;
        }
        let mut n = 0;
        let Ok(rd) = fs::read_dir(&self.pending) else { return Ok(0) };
        let mut files: Vec<PathBuf> = rd.flatten().map(|e| e.path()).filter(|p| p.extension().map(|x| x == "bin").unwrap_or(false)).collect();
        files.sort();
        for f in files {
            let opened = crate::safe_files::open(&f, false).ok()
                .and_then(|file| crate::safe_files::bounded_read(file, LOCKED_BYTES_LIMIT).ok())
                .and_then(|b| {
                    let mut plain = Zeroizing::new(vec![0; b.len().checked_sub(CRYPTO_BOX_SEALBYTES)?]);
                    crypto_box_seal_open(&mut plain, &b, keys.public_key.as_array(), keys.secret_key.as_array()).ok()?;
                    Some(plain)
                }).and_then(|plain| {
                serde_json::from_slice::<Pending>(&plain).ok().or_else(|| {
                    let item: Value = serde_json::from_slice(&plain).ok()?;
                    item["id"].as_str()?;
                    Some(Pending { item, files: Vec::new() })
                })
            });
            match opened {
                Some(mut pending) => {
                    let Some(item) = pending.item.as_object_mut() else { continue; };
                    item.retain(|field, _| matches!(field.as_str(), "id" | "text" | "created" | "device" | "tags" | "attachments"));
                    item.insert("createdWhileLocked".into(), json!(true));
                    pending.save(store)?;
                    n += 1;
                    let _ = fs::remove_file(&f);
                }
                None => eprintln!("[хаб] мысль из мини-окна не открылась и оставлена: {}", f.display()),
            }
        }
        Ok(n)
    }

    /// Сохранить мысль: в корзину или, если хаб заперт, запертым файлом. Возвращает "saved" или "sealed".
    pub fn capture(&self, store: &Store, text: &str, device: &str, mut files: Vec<CaptureFile>) -> Result<Captured, String> {
        let text = text.trim();
        if text.is_empty() && files.is_empty() {
            return Err("Напишите мысль или добавьте файл".into());
        }
        if text.chars().count() > 4000 { return Err("Текст не должен превышать 4000 знаков".into()); }
        const LIMIT: usize = ATTACHMENT_LIMIT as usize;
        if files.len() > 8 || files.iter().map(|file| file.data.len()).sum::<usize>() > LIMIT / 3 * 4 + 8 * 4 {
            return Err("До 8 файлов общим размером до 128 МиБ".into());
        }
        let mut item = make_item(text, device);
        if !files.is_empty() {
            let mut size = 0;
            let mut attachments = Vec::new();
            for file in &mut files {
                let bytes = B64.decode(&file.data).map_err(|_| "Вложение повреждено")?;
                if file.name.trim().is_empty() || file.name == "." || file.name == ".."
                    || file.name.chars().any(|c| c.is_control() || matches!(c, '/' | '\\' | ':')) {
                    return Err("Недопустимое имя вложения".into());
                }
                file.name = file.name.chars().take(200).collect();
                let mime_part = |part: &str| !part.is_empty() && part.bytes().all(|c| c.is_ascii_alphanumeric() || b"!#$&^_.+-".contains(&c));
                if file.mime.len() > 120 || !file.mime.split_once('/').is_some_and(|(family, subtype)| mime_part(family) && mime_part(subtype)) {
                    file.mime = "application/octet-stream".into();
                }
                size += bytes.len();
                attachments.push(json!({"name": file.name, "type": file.mime, "lastModified": file.last_modified, "size": bytes.len()}));
            }
            if size > LIMIT { return Err("Суммарный размер вложений превышает 128 МиБ".into()); }
            item["attachments"] = json!(attachments);
        }
        let pending = Pending { item, files };
        if store.is_open() {
            match pending.save(store) {
                Ok(revision) => return Ok(Captured { status: "saved", saved: Some((pending.item, revision)) }),
                Err(error) if error == crate::store::LOCKED => {}
                Err(error) => return Err(error),
            }
        }
        let public = fs::read_to_string(&self.public).map_err(|_| "Хаб ещё не настроен — войдите в него хотя бы раз".to_string())?;
        let bytes: [u8; 32] = B64.decode(public.trim()).map_err(|e| e.to_string())?.try_into().map_err(|_| "ключ корзины повреждён")?;
        let mut last = LAST_LOCKED_CAPTURE.lock().unwrap_or_else(|e| e.into_inner());
        if last.is_some_and(|time| time.elapsed() < Duration::from_secs(1)) {
            return Err("Подождите секунду перед следующей записью".into());
        }
        let mut pending_count = 0;
        let mut pending_bytes = 0u64;
        match fs::read_dir(&self.pending) {
            Ok(entries) => for entry in entries {
                let entry = entry.map_err(|e| e.to_string())?;
                if entry.path().extension().is_some_and(|ext| ext == "bin") {
                    pending_count += 1;
                    pending_bytes = pending_bytes.saturating_add(entry.metadata().map_err(|e| e.to_string())?.len());
                }
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("Очередь корзины: {error}")),
        }
        if pending_count >= LOCKED_PENDING_LIMIT || pending_bytes >= LOCKED_BYTES_LIMIT {
            return Err("Очередь корзины заполнена. Войдите в Хаб, чтобы её разобрать".into());
        }
        let plain = Zeroizing::new(serde_json::to_vec(&pending).map_err(|e| e.to_string())?);
        let mut sealed = vec![0; plain.len() + CRYPTO_BOX_SEALBYTES];
        crypto_box_seal(&mut sealed, &plain, &bytes).map_err(|_| "мысль не запечаталась")?;
        if pending_bytes + sealed.len() as u64 > LOCKED_BYTES_LIMIT {
            return Err("Очередь корзины заполнена. Войдите в Хаб, чтобы её разобрать".into());
        }
        let name = format!("{}-{}.bin", now_ms(), &pending.item["id"].as_str().unwrap_or("x"));
        write_atomic(&self.pending.join(name), &sealed)?;
        *last = Some(Instant::now());
        Ok(Captured { status: "sealed", saved: None })
    }

    pub fn pending_count(&self) -> usize {
        fs::read_dir(&self.pending).map(|rd| rd.flatten().filter(|e| e.path().extension().map(|x| x == "bin").unwrap_or(false)).count()).unwrap_or(0)
    }
}

/// Элемент корзины того же вида, что делает оболочка (ui/js/state.js).
pub fn make_item(text: &str, device: &str) -> Value {
    let ms = now_ms();
    let mut r = [0u8; 4];
    rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut r);
    let id = format!("{}{}", base36(ms), base36(u32::from_le_bytes(r) as u64 % 2_176_782_336)); // как в JS: время + 6 случайных знаков
    json!({ "id": id, "text": text, "created": iso(ms), "device": device, "tags": tags(text), "source": Value::Null })
        .as_object()
        .map(|o| Value::Object(o.iter().filter(|(_, v)| !v.is_null()).map(|(k, v)| (k.clone(), v.clone())).collect()))
        .unwrap_or(Value::Null)
}

fn base36(mut n: u64) -> String {
    const D: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if n == 0 {
        return "0".into();
    }
    let mut out = Vec::new();
    while n > 0 {
        out.push(D[(n % 36) as usize]);
        n /= 36;
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_default()
}

/// «#слово» → метки (строчными, без повторов)
pub fn tags(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '#' && (i == 0 || chars[i - 1].is_whitespace()) {
            let w: String = chars[i + 1..].iter().take_while(|c| c.is_alphanumeric() || **c == '_' || **c == '-').collect();
            if !w.is_empty() {
                let w = w.to_lowercase();
                if !out.contains(&w) {
                    out.push(w);
                }
            }
        }
        i += 1;
    }
    out
}

/// ISO-время в UTC, как Date.toISOString(): 2026-11-20T18:30:05.123Z
pub fn iso(ms: u64) -> String {
    let secs = ms / 1000;
    let (y, mo, d) = crate::sync::civil_from_days((secs / 86_400) as i64);
    let s = secs % 86_400;
    format!("{y:04}-{mo:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z", s / 3600, (s / 60) % 60, s % 60, ms % 1000)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::DataKey;

    #[test]
    fn opens_pending_capture_from_1_1_1_and_retains_invalid_files() {
        let d = tempfile::tempdir().unwrap();
        let store = Store::new(d.path().join("data"));
        store.set_key(Some(DataKey::random()));
        let q = Quick::new(d.path());
        fs::create_dir_all(&q.pending).unwrap();
        // Синтетическая очередь, созданная crypto_box 0.9.1 с тестовым ключом.
        store.set_json_quiet("hub", SECRET_KEY, &json!(B64.encode([0x42; 32]))).unwrap();
        let mut bytes = B64.decode("gk9Ms+T5VypwFORhLQ5g8PKGmoyCwUmyny1OlyD9MmyZH95MIjhjZqicc1m+vNGCJ7b34KC57zKQKlLZvBCxRq0qy/2Qugt4IAM083pnX5j8ft62HA4r02hGaEd+PjnkdxOA9iTnBhN4lnF/tTVeP604kER8m2GvbRnQLn2//UdFsJn6wvP5yPtNsKs/FYujjNrgbJ4lQJu2MwGdKgRoJxHI+eB/PBrU5w1uy7gGtbAs85WUWqyfKFfeGnzV1WkiwM0iT548ce9474ckG+6Nn7Qd6LfN8vTjJUtwqQ==").unwrap();
        fs::write(q.pending.join("1.bin"), &bytes).unwrap();
        bytes[42] ^= 1;
        fs::write(q.pending.join("2.bin"), &bytes).unwrap();
        fs::write(q.pending.join("3.bin"), b"short").unwrap();
        assert_eq!(q.after_unlock(&store).unwrap(), 1);
        assert_eq!(store.get_json("hub", "inbox/legacy111").unwrap().unwrap()["text"], "old capture");
        assert_eq!(store.get_blob("hub", "inbox-files/legacy111/0").unwrap().unwrap(), b"abc");
        assert_eq!(q.after_unlock(&store).unwrap(), 0);
        assert_eq!(q.pending_count(), 2);
    }

    #[test]
    fn locked_capture_is_sealed_and_arrives_after_unlock() {
        let d = tempfile::tempdir().unwrap();
        let store = Store::new(d.path().join("data"));
        let key = DataKey::random();
        let q = Quick::new(d.path());
        // до первого входа ключа корзины нет — запечатать нечем
        assert!(q.capture(&store, "мысль", "pc", vec![]).is_err());
        store.set_key(Some(key.clone()));
        assert_eq!(q.after_unlock(&store).unwrap(), 0);
        assert_eq!(q.capture(&store, "открыто #Учёба", "pc", vec![]).unwrap().status, "saved");
        store.set_key(None);
        let file = CaptureFile { name: "заметка.txt".into(), mime: "text/plain".into(), last_modified: 5, data: B64.encode(b"saved bytes") };
        let bad_name = CaptureFile { name: "../заметка.txt".into(), mime: "text/plain".into(), last_modified: 5, data: B64.encode(b"x") };
        assert!(q.capture(&store, "вложение", "pc", vec![bad_name]).is_err());
        assert!(q.capture(&store, &"а".repeat(4001), "pc", vec![]).is_err());
        assert_eq!(q.capture(&store, "секретная мысль при запертом хабе #идея", "pc", vec![file]).unwrap().status, "sealed");
        assert!(q.capture(&store, "слишком быстро", "pc", vec![]).is_err());
        assert_eq!(q.pending_count(), 1);
        let raw = fs::read_dir(d.path().join("pending")).unwrap().flatten().next().unwrap().path();
        assert!(!String::from_utf8_lossy(&fs::read(&raw).unwrap()).contains("секрет"), "на диске не читается");
        store.set_key(Some(key));
        assert_eq!(q.after_unlock(&store).unwrap(), 1);
        assert_eq!(q.pending_count(), 0);
        let inbox: Vec<Value> = store.dump("hub").unwrap().json.into_iter().filter(|(k, _)| k.starts_with("inbox/")).map(|(_, v)| v).collect();
        assert_eq!(inbox.len(), 2);
        let sealed = inbox.iter().find(|i| i["text"].as_str().unwrap().starts_with("секретная")).unwrap();
        assert_eq!(sealed["tags"], json!(["идея"]));
        assert_eq!(sealed["createdWhileLocked"], true);
        assert!(sealed.get("captureReviewed").is_none());
        assert_eq!(sealed["attachments"][0]["name"], "заметка.txt");
        assert_eq!(store.get_blob("hub", &format!("inbox-files/{}/0", sealed["id"].as_str().unwrap())).unwrap().unwrap(), b"saved bytes");
        assert!(sealed["created"].as_str().unwrap().ends_with('Z'));
    }

    #[test]
    fn helpers() {
        assert_eq!(tags("#А и #б-в, #а не#г"), vec!["а", "б-в"]);
        assert_eq!(iso(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso(1_795_200_000_123), "2026-11-20T18:40:00.123Z");
        assert_eq!(base36(35), "z");
    }
}
