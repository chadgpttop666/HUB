//! Переносимая зашифрованная копия записей. Пути ZIP не используются при восстановлении.

use crate::crypto::{self, DataKey, KeyFile};
use crate::safe_files::bounded_read;
use crate::store::Store;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeSet;
use std::io::{Read, Seek, Write};
use zip::{write::SimpleFileOptions, ZipArchive, ZipWriter};
use zeroize::Zeroizing;

const VERSION: u32 = 1;
pub(crate) const MAX_ARCHIVE: u64 = 32 * 1024 * 1024 * 1024;
const MAX_RECORD: u64 = 256 * 1024 * 1024;
const MAX_RECORDS: usize = 200_000;
const HEADER: &str = "backup.json";
const MANIFEST: &str = "manifest.sealed";

#[derive(Deserialize, Serialize)]
struct Header {
    version: u32,
    keys: KeyFile,
}

#[derive(Deserialize, Serialize)]
struct Manifest {
    version: u32,
    count: usize,
}

#[derive(Deserialize, Serialize)]
struct Record {
    namespace: String,
    key: String,
    mime: Option<String>,
}

fn portable(ns: &str, key: &str) -> bool {
    ns != "hub" || !(key.starts_with("device/") || key.starts_with("conflicts/")
        || key.starts_with("security/") || key.starts_with("cards/") || key.starts_with("sync-folders/"))
}

fn entry_name(index: usize) -> String { format!("records/{index}") }

fn context(entry: &str) -> Vec<u8> { format!("hub backup v1:{entry}").into_bytes() }

fn zip_error(error: zip::result::ZipError) -> String { format!("Архив Хаба: {error}") }

fn add<W: Write + Seek>(zip: &mut ZipWriter<W>, name: &str, bytes: &[u8]) -> Result<(), String> {
    let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    zip.start_file(name, opts).map_err(zip_error)?;
    zip.write_all(bytes).map_err(|e| e.to_string())
}

fn validate_inbox(store: &Store, metadata: &Record, value: &Value) -> Result<(), String> {
    let Some(id) = metadata.key.strip_prefix("inbox/").filter(|_| metadata.namespace == "hub") else {
        return Ok(());
    };
    if value["purging"] == true { return Ok(()); }
    if let Some(files) = value["attachments"].as_array() {
        for (index, file) in files.iter().enumerate() {
            let actual = store.stat("hub", &format!("inbox-files/{id}/{index}"))?;
            if !actual.is_some_and(|stat| stat.kind == "blob" && file["size"].as_u64().is_none_or(|size| size == stat.size)) {
                return Err(format!("В записи корзины {id} отсутствует или повреждено вложение №{}", index + 1));
            }
        }
    }
    Ok(())
}

pub(crate) fn write<W: Write + Seek>(
    output: W, store: &Store, password: &str, mut progress: impl FnMut(usize),
) -> Result<W, String> {
    let created = crypto::create(password)?;
    let header = serde_json::to_vec(&Header { version: VERSION, keys: created.file }).map_err(|e| e.to_string())?;
    let key = created.key;
    let mut zip = ZipWriter::new(output);
    add(&mut zip, HEADER, &header)?;
    let mut count = 0;
    let mut total = 0;
    store.backup_snapshot(|namespaces| {
        for ns in namespaces {
            let dump = store.backup_inventory(&ns).map_err(|e| format!("Пространство {ns}: {e}"))?;
            if let Some(key) = dump.json.keys().find(|key| dump.blobs.contains_key(*key)) {
                return Err(format!("В хранилище две версии записи: {ns}/{key}"));
            }
            let json_records = dump.json.into_iter().map(|(key, value)| (key, Some(value), None));
            let blob_records = dump.blobs.into_iter().map(|(key, meta)| (key, None, Some(meta)));
            for (record_key, json, blob) in json_records.chain(blob_records) {
                if !portable(&ns, &record_key) { continue; }
                let mime = blob.as_ref().and_then(|meta| meta["type"].as_str()).map(str::to_owned);
                let record = Record { namespace: ns.clone(), key: record_key, mime };
                let metadata = serde_json::to_vec(&record).map_err(|e| e.to_string())?;
                let header_len = u32::try_from(metadata.len()).map_err(|e| e.to_string())?;
                let mut payload = Zeroizing::new(header_len.to_le_bytes().to_vec());
                payload.extend_from_slice(&metadata);
                if let Some(value) = json {
                    validate_inbox(store, &record, &value)?;
                    serde_json::to_writer(&mut *payload, &value).map_err(|e| e.to_string())?;
                } else {
                    let size = blob.as_ref().and_then(|meta| meta["size"].as_u64()).ok_or("Размер вложения неизвестен")?;
                    if size > MAX_RECORD { return Err(format!("Вложение слишком велико: {ns}/{}", record.key)); }
                    let bytes = Zeroizing::new(store.get_blob(&ns, &record.key)?
                        .ok_or_else(|| format!("Вложение не найдено: {ns}/{}", record.key))?);
                    payload.extend_from_slice(&bytes);
                }
                let name = entry_name(count);
                total += payload.len() as u64;
                if count >= MAX_RECORDS || total > MAX_ARCHIVE - 128 * 1024 * 1024 || payload.len() as u64 > MAX_RECORD {
                    return Err(format!("Превышен размер копии или записи: {ns}/{}", record.key));
                }
                add(&mut zip, &name, &crypto::seal_record(&key, &context(&name), &payload))?;
                count += 1;
                if count % 32 == 0 { progress(count); }
            }
        }
        Ok(())
    })?;
    progress(count);
    let manifest = serde_json::to_vec(&Manifest { version: VERSION, count }).map_err(|e| e.to_string())?;
    add(&mut zip, MANIFEST, &crypto::seal_record(&key, &context(MANIFEST), &manifest))?;
    zip.finish().map_err(zip_error)
}

fn entry<R: Read + Seek>(zip: &mut ZipArchive<R>, index: usize, name: &str, limit: u64) -> Result<Vec<u8>, String> {
    let file = zip.by_index(index).map_err(zip_error)?;
    if file.name() != name || !file.is_file() || file.compression() != zip::CompressionMethod::Stored || file.size() > limit {
        return Err(format!("Неожиданный файл архива: {name}"));
    }
    bounded_read(file, limit)
}

/// Writes only to a newly created staging store. The caller publishes it after validation.
pub(crate) fn restore<R: Read + Seek>(
    mut input: R, staging: &Store, password: &str, mut progress: impl FnMut(usize),
) -> Result<(KeyFile, String), String> {
    if input.seek(std::io::SeekFrom::End(0)).map_err(|e| e.to_string())? > MAX_ARCHIVE {
        return Err("Архив больше 32 ГиБ".into());
    }
    input.rewind().map_err(|e| e.to_string())?;
    let mut zip = ZipArchive::new(input).map_err(zip_error)?;
    let len = zip.len();
    if !(2..=MAX_RECORDS + 2).contains(&len) { return Err("Некорректное число файлов в архиве".into()); }
    let header: Header = serde_json::from_slice(&entry(&mut zip, 0, HEADER, 4_096)?)
        .map_err(|_| "Заголовок архива повреждён")?;
    if header.version != VERSION || header.keys.v != 1 || header.keys.kdf.alg != "argon2id"
        || (header.keys.kdf.m, header.keys.kdf.t, header.keys.kdf.p) != (64 * 1024, 3, 1) {
        return Err("Эта версия резервной копии не поддерживается".into());
    }
    let archive_key = crypto::unlock_password(&header.keys, password)?;
    let manifest = entry(&mut zip, len - 1, MANIFEST, 4_096)?;
    let manifest: Manifest = serde_json::from_slice(&crypto::open_record(&archive_key, &context(MANIFEST), &manifest)?)
        .map_err(|_| "Оглавление архива повреждено")?;
    if manifest.version != VERSION || manifest.count != len - 2 { return Err("В архиве отсутствуют записи".into()); }

    // Ключ установленной базы и её идентификатор независимы от архива.
    let created = crypto::create(password)?;
    staging.open_with_key(created.key, true)?;
    let mut records = BTreeSet::new();
    let mut inbox = Vec::new();
    for index in 0..manifest.count {
        let name = entry_name(index);
        let sealed = entry(&mut zip, index + 1, &name, MAX_RECORD + 44)?;
        let plain = Zeroizing::new(crypto::open_record(&archive_key, &context(&name), &sealed)
            .map_err(|e| format!("Запись №{}: {e}", index + 1))?);
        let len = plain.get(..4).ok_or("Запись архива повреждена")?;
        let metadata_len = u32::from_le_bytes(len.try_into().map_err(|_| "Запись архива повреждена")?) as usize;
        let start = 4usize.checked_add(metadata_len).ok_or("Запись архива повреждена")?;
        let meta = plain.get(4..start).ok_or("Запись архива повреждена")?;
        let record: Record = serde_json::from_slice(meta).map_err(|_| "Имя записи в архиве повреждено")?;
        if !portable(&record.namespace, &record.key) || !records.insert((record.namespace.clone(), record.key.clone())) {
            return Err("В архиве есть недопустимая или повторная запись".into());
        }
        // Store validates namespace and every key component before touching the filesystem.
        if let Some(mime) = &record.mime {
            staging.set_blob_quiet(&record.namespace, &record.key, mime, &plain[start..])?;
        } else {
            let json = serde_json::from_slice(&plain[start..]).map_err(|_| "Данные записи повреждены")?;
            staging.set_json_quiet(&record.namespace, &record.key, &json)?;
            if record.namespace == "hub" && record.key.starts_with("inbox/") { inbox.push(record); }
        }
        if (index + 1) % 32 == 0 { progress(index + 1); }
    }
    for record in inbox {
        let value = staging.get_json("hub", &record.key)?.ok_or("Запись корзины не восстановилась")?;
        validate_inbox(staging, &record, &value)?;
    }
    progress(manifest.count);
    Ok((created.file, created.recovery))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, io::Cursor};
    use serde_json::json;

    const PASSWORD: &str = "тестовая копия";

    #[test]
    fn encrypted_roundtrip_preserves_records_and_attachments() {
        let dir = tempfile::tempdir().unwrap();
        let source = Store::new(dir.path().join("source"));
        source.open_with_key(DataKey::random(), true).unwrap();
        let record = json!({"text":"секретный текст", "attachments":[{"size":3}], "createdWhileLocked":true});
        source.set_json("hub", "inbox/test", &record).unwrap();
        source.set_blob("hub", "inbox-files/test/0", "application/pdf", b"pdf").unwrap();
        source.set_json("hub", "settings", &json!({"theme":"forest"})).unwrap();
        source.set_json("hub", "device/inbox-secret", &json!("не переносится")).unwrap();
        source.set_json("calendar", "events/ноябрь", &json!({"title":"встреча"})).unwrap();
        source.set_json("chronos", "sessions/1", &json!({"duration":1500})).unwrap();
        source.set_json("third-party", "records/test", &Value::Null).unwrap();
        source.set_blob("hub", "packages/apps/third-party/index.html", "", b"<html>").unwrap();

        let archive = write(Cursor::new(Vec::new()), &source, PASSWORD, |_| {}).unwrap().into_inner();
        for plain in ["секретный текст", "inbox/test", "не переносится", "third-party", PASSWORD] {
            assert!(!archive.windows(plain.len()).any(|window| window == plain.as_bytes()));
        }
        let target = Store::new(dir.path().join("target"));
        let keys = restore(Cursor::new(&archive), &target, PASSWORD, |_| {}).unwrap().0;
        target.set_key(None);
        target.open_with_key(crypto::unlock_password(&keys, PASSWORD).unwrap(), false).unwrap();
        for (ns, key) in [("hub", "inbox/test"), ("hub", "settings"), ("calendar", "events/ноябрь"),
                          ("chronos", "sessions/1"), ("third-party", "records/test")] {
            assert_eq!(source.get_json(ns, key).unwrap(), target.get_json(ns, key).unwrap());
        }
        assert_eq!(target.get_blob("hub", "inbox-files/test/0").unwrap().unwrap(), b"pdf");
        assert_eq!(target.stat("hub", "inbox-files/test/0").unwrap().unwrap().mime.as_deref(), Some("application/pdf"));
        assert_eq!(target.get_blob("hub", "packages/apps/third-party/index.html").unwrap().unwrap(), b"<html>");
        assert!(target.get_json("hub", "device/inbox-secret").unwrap().is_none());

        let untouched = Store::new(dir.path().join("untouched"));
        assert!(restore(Cursor::new(&archive), &untouched, "другой пароль", |_| {}).is_err());
        assert!(!untouched.root().exists());
        assert!(restore(Cursor::new(&archive[..archive.len() / 2]), &untouched, PASSWORD, |_| {}).is_err());
        assert!(!untouched.root().exists());
    }

    #[test]
    fn export_fails_on_missing_attachment_and_corrupt_record() {
        let dir = tempfile::tempdir().unwrap();
        let source = Store::new(dir.path().join("source"));
        source.open_with_key(DataKey::random(), true).unwrap();
        source.set_json("hub", "inbox/test", &json!({"attachments":[{"size":3}]})).unwrap();
        assert!(write(Cursor::new(Vec::new()), &source, PASSWORD, |_| {}).unwrap_err().contains("вложение"));
        source.set_blob("hub", "inbox-files/test/0", "text/plain", b"abc").unwrap();
        let path = source.root().join("hub/inbox-files/test/0.bin");
        let mut bytes = fs::read(&path).unwrap();
        *bytes.last_mut().unwrap() ^= 1;
        fs::write(&path, bytes).unwrap();
        assert!(write(Cursor::new(Vec::new()), &source, PASSWORD, |_| {}).is_err());
    }
}
