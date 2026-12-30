//! Переносимая зашифрованная копия записей. Пути ZIP не используются при восстановлении.

use crate::crypto::{self, KeyFile};
#[cfg(test)]
use crate::crypto::DataKey;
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

fn validate_file(store: &Store, record: &Record, key: &str, size: Option<u64>) -> Result<(), String> {
    let stat = store.stat(&record.namespace, key)?;
    match stat {
        None => Err(format!("Отсутствует вложение {key} в {}. Проверьте завершение обмена и повторите проверку.",record.namespace)),
        Some(file) if file.kind != "blob" => Err(format!("Неверный тип вложения {key}")),
        Some(file) if size.is_some_and(|expected| file.size != expected) => Err(format!("Размер вложения {key} не совпадает с записью")),
        _ => Ok(()),
    }
}

// Пока идёт доставка, вложение принадлежит deliveries/<id> даже после удаления
// записи из Корзины. Не удаляем одиночные файлы с диска во время обмена.
fn inbox_files(ns: &str, records: &serde_json::Map<String, Value>) -> BTreeSet<String> {
    let mut files = BTreeSet::new();
    if ns != "hub" { return files; }
    for (key, value) in records {
        let (id, item) = if let Some(id) = key.strip_prefix("inbox/") { (id, value) }
            else if key.starts_with("deliveries/") {
                let Some(id) = value["item"]["id"].as_str() else { continue };
                (id, &value["item"])
            } else { continue };
        if item["purging"] == true { continue; }
        if let Some(attachments) = item["attachments"].as_array() {
            for index in 0..attachments.len() { files.insert(format!("inbox-files/{id}/{index}")); }
        }
    }
    files
}

fn unlinked_inbox_file(ns: &str, key: &str, linked: &BTreeSet<String>) -> bool {
    ns == "hub" && key.starts_with("inbox-files/") && !linked.contains(key)
}

fn validate_links(store: &Store, record: &Record, value: &Value) -> Result<(), String> {
    if value["purging"] == true { return Ok(()); }
    match record.namespace.as_str() {
        "hub" if record.key.starts_with("inbox/") || record.key.starts_with("deliveries/") => {
            let item = if record.key.starts_with("deliveries/") { &value["item"] } else { value };
            if let Some(files) = item["attachments"].as_array() {
                let id = record.key.strip_prefix("inbox/").or_else(|| item["id"].as_str())
                    .ok_or("У записи Корзины с вложениями отсутствует идентификатор")?;
                for (index, file) in files.iter().enumerate() {
                    validate_file(store, record, &format!("inbox-files/{id}/{index}"), file["size"].as_u64())?;
                }
            }
        }
        "books" if record.key.starts_with("materials/") => {
            if let Some(files)=value.get("files") {
                let base=record.key.trim_start_matches("materials/");
                for (i,name) in files.as_array().ok_or("Некорректный список файлов книги")?.iter().enumerate() {
                    validate_file(store,record,&format!("material-files/{base}/{i}"),None)
                        .map_err(|reason|format!("Файл книги «{}». {reason}",name.as_str().unwrap_or("без названия")))?;
                }
            }
        }
        "hub" if record.key.starts_with("apps/") && record.key.ends_with("/manifest") => {
            let root=record.key.trim_end_matches("/manifest");
            let base=match value["packageRevision"].as_str(){
                Some(rev)=>format!("{root}/releases/{rev}"),
                None=>format!("{root}/files"),
            };
            let entry=value["entry"].as_str().unwrap_or("index.html");
            validate_file(store,record,&format!("{base}/{entry}"),None)?;
            if let Some(files)=value["packageFiles"].as_object(){
                for (path,size) in files {
                    validate_file(store,record,&format!("{base}/{path}"),Some(size.as_u64().ok_or("Размер файла пакета не указан")?))?;
                }
            }
        }
        "nine-lists" if record.key.starts_with("records/") => {
            if let Some(files) = value["attachments"].as_array() {
                let id = record.key.trim_start_matches("records/");
                for file in files {
                    let key = file["key"].as_str().filter(|key| key.starts_with(&format!("attachments/{id}/")))
                        .ok_or_else(|| format!("Некорректная ссылка на вложение в записи «9 списков»: {id}"))?;
                    validate_file(store, record, key, file["size"].as_u64())?;
                }
            }
        }
        "knowledge" if record.key.starts_with("attachments/") && record.key.ends_with("/meta") => {
            use crate::attachment::{layout, CHUNK};
            let base = record.key.trim_end_matches("/meta");
            let (directory, size) = layout(base, value)?;
            for index in 0..size.div_ceil(CHUNK) {
                validate_file(store, record, &format!("{directory}/{index}"), Some((size - index * CHUNK).min(CHUNK)))?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn linked_record(record: &Record) -> bool {
    match record.namespace.as_str() {
        "books" => record.key.starts_with("materials/"),
        "hub" => (record.key.starts_with("apps/") && record.key.ends_with("/manifest")) || record.key.starts_with("inbox/") || record.key.starts_with("deliveries/"),
        "nine-lists" => record.key.starts_with("records/"),
        "knowledge" => record.key.starts_with("attachments/") && record.key.ends_with("/meta"),
        _ => false,
    }
}

#[derive(Default,Serialize)]
pub(crate) struct Usage {
    pub records:usize, pub files:usize, pub bytes:u64, pub duplicates:usize, pub unlinked:usize,
}

#[derive(Default,Serialize)]
pub(crate) struct Inventory {
    pub modules: std::collections::BTreeMap<String,Usage>,
    #[serde(skip)]
    pub hashes: std::collections::BTreeMap<(String,String),[u8;32]>,
}

pub(crate) fn inspect(store:&Store)->Result<Inventory,String>{
    use sha2::{Sha256,Digest};
    let mut result=Inventory::default();
    let mut seen=BTreeSet::new();
    store.backup_snapshot(|namespaces|{
        for ns in namespaces {
            let dump=store.backup_inventory(&ns)?;
            let usage=result.modules.entry(ns.clone()).or_default();
            let linked = inbox_files(&ns, &dump.json);
            // Отсутствие родителя может быть временным при обмене. Только сообщаем.
            for path in dump.blobs.keys() {
                let mut parts = path.split('/');
                let parent = match (ns.as_str(), parts.next(), parts.next(), parts.next()) {
                    ("books",Some("material-files"),Some(book),Some(material)) => Some(format!("materials/{book}/{material}")),
                    ("books",Some("covers"),Some(book),_) => Some(format!("books/{book}")),
                    ("knowledge",Some("attachments"),Some(note),Some(id)) => Some(format!("attachments/{note}/{id}/meta")),
                    ("nine-lists",Some("attachments"),Some(id),_) => Some(format!("records/{id}")),
                    _ => None,
                };
                if parent.is_some_and(|p| !dump.json.contains_key(&p)) || unlinked_inbox_file(&ns, path, &linked) {
                    usage.unlinked += 1;
                }
            }
            for (key,value) in dump.json {
                if dump.blobs.contains_key(&key){return Err("Дублирование записи и файла".into());}
                let record=Record{namespace:ns.clone(),key:key.clone(),mime:None};
                validate_links(store,&record,&value)?;
                let bytes=serde_json::to_vec(&value).map_err(|e|e.to_string())?;
                usage.bytes+=bytes.len() as u64;
                usage.records+=1;
                result.hashes.insert((ns.clone(),key),Sha256::digest(bytes).into());
            }
            for key in dump.blobs.keys() {
                let bytes=store.get_blob(&ns,key)?.ok_or("Вложение отсутствует")?;
                let hash:[u8;32]=Sha256::digest(&bytes).into();
                if !seen.insert(hash){usage.duplicates+=1;}
                usage.files+=1;
                usage.bytes+=bytes.len() as u64;
                result.hashes.insert((ns.clone(),key.clone()),hash);
            }
        }
        Ok(())
    })?;
    Ok(result)
}

pub(crate) fn verified_archive(dir:&std::path::Path, store:&Store, password:&str, progress:impl FnMut(usize))->Result<tempfile::NamedTempFile,String>{
    let file=tempfile::NamedTempFile::new_in(dir).map_err(|e|e.to_string())?;
    let file=write(file,store,password,progress)?;
    file.as_file().sync_all().map_err(|e|e.to_string())?;
    let scratch=tempfile::tempdir_in(store.root().parent().ok_or("Нет каталога для проверки")?).map_err(|e|e.to_string())?;
    let target=Store::new(scratch.path().join("test"));
    restore(file.reopen().map_err(|e|e.to_string())?,&target,password,|_|{})?;
    inspect(&target)?;
    Ok(file)
}

pub(crate) fn write<W: Write + Seek>(
    output: W, store: &Store, password: &str, mut progress: impl FnMut(usize),
) -> Result<W, String> {
    let session = store.session();
    let check_session = || {
        if store.session() != session { return Err("Создание копии прервано при смене сеанса".to_owned()); }
        Ok(())
    };
    let created = crypto::create(password)?;
    let header = serde_json::to_vec(&Header { version: VERSION, keys: created.file }).map_err(|e| e.to_string())?;
    let key = created.key;
    let mut zip = ZipWriter::new(output);
    add(&mut zip, HEADER, &header)?;
    let mut count = 0;
    let mut total = 0;
    store.export_snapshot(|store, namespaces| {
        for ns in namespaces {
            check_session()?;
            let dump = store.backup_inventory(&ns).map_err(|e| format!("Пространство {ns}: {e}"))?;
            if let Some(key) = dump.json.keys().find(|key| dump.blobs.contains_key(*key)) {
                return Err(format!("В хранилище две версии записи: {ns}/{key}"));
            }
            let linked = inbox_files(&ns, &dump.json);
            let json_records = dump.json.into_iter().map(|(key, value)| (key, Some(value), None));
            let blob_records = dump.blobs.into_iter().map(|(key, meta)| (key, None, Some(meta)));
            for (record_key, json, blob) in json_records.chain(blob_records) {
                check_session()?;
                if !portable(&ns, &record_key) || unlinked_inbox_file(&ns, &record_key, &linked) { continue; }
                let mime = blob.as_ref().and_then(|meta| meta["type"].as_str()).map(str::to_owned);
                let record = Record { namespace: ns.clone(), key: record_key, mime };
                let metadata = serde_json::to_vec(&record).map_err(|e| e.to_string())?;
                let header_len = u32::try_from(metadata.len()).map_err(|e| e.to_string())?;
                let mut payload = Zeroizing::new(header_len.to_le_bytes().to_vec());
                payload.extend_from_slice(&metadata);
                if let Some(value) = json {
                    validate_links(store, &record, &value)?;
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
    check_session()?;
    let manifest = serde_json::to_vec(&Manifest { version: VERSION, count }).map_err(|e| e.to_string())?;
    add(&mut zip, MANIFEST, &crypto::seal_record(&key, &context(MANIFEST), &manifest))?;
    zip.finish().map_err(zip_error)
}

fn entry<R: Read + Seek>(zip: &mut ZipArchive<R>, index: usize, name: &str, limit: u64) -> Result<Vec<u8>, String> {
    let file = zip.by_index(index).map_err(zip_error)?;
    if file.name().map_err(zip_error)?.as_ref() != name || !file.is_file() || file.compression() != zip::CompressionMethod::Stored || file.size() > limit {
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
    let mut links = Vec::new();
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
            if linked_record(&record) { links.push(record); }
        }
        if (index + 1) % 32 == 0 { progress(index + 1); }
    }
    for record in links {
        let value = staging.get_json(&record.namespace, &record.key)?.ok_or("Запись с вложением не восстановилась")?;
        validate_links(staging, &record, &value)?;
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
    fn export_allows_edits_and_keeps_the_original_attachment() {
        let dir = tempfile::tempdir().unwrap();
        let db = std::sync::Arc::new(Store::new(dir.path().join("live")));
        db.open_with_key(DataKey::random(), true).unwrap();
        for index in 0..32 {
            db.set_json("calendar", &format!("events/{index}"), &json!({"id":index})).unwrap();
        }
        db.set_blob("knowledge", "sample", "text/plain", b"before").unwrap();
        let archive = write(Cursor::new(vec![]), &db, PASSWORD, |count| {
            if count != 32 { return; }
            let live = db.clone();
            let (send, receive) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                let _ = send.send(live.set_blob("knowledge", "sample", "text/plain", b"after"));
            });
            receive.recv_timeout(std::time::Duration::from_secs(5)).expect("запись заблокирована").unwrap();
        }).unwrap();
        let restored = Store::new(dir.path().join("restored"));
        restore(archive, &restored, PASSWORD, |_| {}).unwrap();
        assert_eq!(restored.get_blob("knowledge", "sample").unwrap().unwrap(), b"before");
        assert_eq!(db.get_blob("knowledge", "sample").unwrap().unwrap(), b"after");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn export_stops_on_lock() {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::new(dir.path().join("live"));
        db.open_with_key(DataKey::random(), true).unwrap();
        db.set_json("calendar", "events/one", &json!({})).unwrap();
        let result = write(Cursor::new(vec![]), &db, PASSWORD, |_| db.set_key(None));
        assert!(result.unwrap_err().contains("смене сеанса"));
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn failed_archive_write_never_modifies_source() {
        struct FullDisk(Cursor<Vec<u8>>);
        impl Seek for FullDisk {
            fn seek(&mut self, pos: std::io::SeekFrom) -> std::io::Result<u64> {
                self.0.seek(pos)
            }
        }
        impl Write for FullDisk {
            fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
                let left = 96usize.saturating_sub(self.0.position() as usize);
                if left == 0 {return Err(std::io::ErrorKind::StorageFull.into());}
                self.0.write(&data[..left.min(data.len())])
            }
            fn flush(&mut self) -> std::io::Result<()> { Ok(()) }
        }
        let temp=tempfile::tempdir().unwrap();
        let db=Store::new(temp.path().join("data"));
        db.open_with_key(DataKey::random(),true).unwrap();
        db.set_json("knowledge","notes/1",&json!({"title":"test"})).unwrap();
        let before=inspect(&db).unwrap().hashes;
        assert!(write(FullDisk(Cursor::new(vec![])),&db,PASSWORD,|_|{}).is_err());
        assert_eq!(inspect(&db).unwrap().hashes,before);
    }

    #[test]
    fn encrypted_roundtrip_preserves_records_and_attachments() {
        let dir = tempfile::tempdir().unwrap();
        let source = Store::new(dir.path().join("source"));
        source.open_with_key(DataKey::random(), true).unwrap();
        let record = json!({"text":"секретный текст", "attachments":[{"size":3}], "createdWhileLocked":true});
        source.set_json("hub", "inbox/test", &record).unwrap();
        source.set_blob("hub", "inbox-files/test/0", "application/pdf", b"pdf").unwrap();
        source.set_blob("hub", "inbox-files/undone/0", "text/plain", b"private").unwrap();
        source.set_blob("hub", "inbox-files/moving/0", "text/plain", b"sent").unwrap();
        source.set_json("hub", "deliveries/transfer", &json!({"item":{"id":"moving","attachments":[{"size":4}]}})).unwrap();
        assert_eq!(inspect(&source).unwrap().modules["hub"].unlinked, 1);
        source.set_json("hub", "settings", &json!({"theme":"forest"})).unwrap();
        source.set_json("hub", "device/inbox-secret", &json!("не переносится")).unwrap();
        source.set_json("calendar", "events/ноябрь", &json!({"title":"встреча"})).unwrap();
        source.set_json("chronos", "sessions/1", &json!({"duration":1500})).unwrap();
        source.set_json("third-party", "records/test", &Value::Null).unwrap();
        let package = "apps/third-party/releases/test/index.html";
        source.set_blob("hub", package, "", b"<html>").unwrap();
        let canvas = json!({"title":"Исследование","body":concat!(
            "```hub-visual Холст\n",
            r##"{"v":1,"id":"doc","kind":"canvas","nodes":[{"id":"a","text":"Тезис","shape":"text","color":"#25867c","x":-20,"y":50,"w":180,"h":84},{"id":"b","text":"","shape":"note","note":"note","color":"#25867c","x":280,"y":50,"w":180,"h":84}],"edges":[{"id":"line","from":"a","to":"b","label":"Причина"}]}"##,
            "\n```")});
        source.set_json("knowledge","notes/canvas",&canvas).unwrap();
        source.set_json("knowledge","notes/note",&json!({"title":"Текст","body":"Материал"})).unwrap();
        let knowledge = "attachments/note/file";
        source.set_json("knowledge", &format!("{knowledge}/meta"),
            &json!({"base":knowledge, "size":3, "count":1})).unwrap();
        source.set_blob("knowledge", &format!("{knowledge}/chunks/0"), "", b"doc").unwrap();
        let list_file = "attachments/task/file";
        source.set_json("nine-lists", "records/task", &json!({"attachments":[{"key":list_file, "size":4}]})).unwrap();
        source.set_blob("nine-lists", list_file, "text/plain", b"list").unwrap();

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
        assert_eq!(target.get_blob("hub", "inbox-files/moving/0").unwrap().unwrap(), b"sent");
        assert!(target.get_blob("hub", "inbox-files/undone/0").unwrap().is_none());
        assert!(source.get_blob("hub", "inbox-files/undone/0").unwrap().is_some());
        assert_eq!(target.stat("hub", "inbox-files/test/0").unwrap().unwrap().mime.as_deref(), Some("application/pdf"));
        assert_eq!(target.get_blob("hub", package).unwrap().unwrap(), b"<html>");
        assert_eq!(target.get_json("knowledge","notes/canvas").unwrap(), Some(canvas));
        assert_eq!(target.get_blob("knowledge", &format!("{knowledge}/chunks/0")).unwrap().unwrap(), b"doc");
        assert_eq!(target.get_blob("nine-lists", list_file).unwrap().unwrap(), b"list");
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

    #[test]
    fn missing_book_and_package_block_installation() {
        let temp=tempfile::tempdir().unwrap();
        let db=Store::new(temp.path().join("data"));
        db.open_with_key(DataKey::random(),true).unwrap();
        db.set_json("books","materials/b/m",&json!({"files":["history.epub"]})).unwrap();
        assert!(inspect(&db).err().unwrap().contains("history.epub"));
        assert!(write(Cursor::new(vec![]),&db,PASSWORD,|_|{}).is_err());
        db.set_blob("books","material-files/b/m/0","",b"epub").unwrap();
        db.set_json("hub","apps/test/manifest",&json!({"packageFiles":{"style.css":3}})).unwrap();
        db.set_blob("hub","apps/test/files/index.html","",b"entry").unwrap();
        assert!(inspect(&db).is_err());
        db.set_blob("hub","apps/test/files/style.css","",b"css").unwrap();
        db.set_blob("books","material-files/b/other/0","",b"epub").unwrap();
        let stats=inspect(&db).unwrap();
        assert_eq!(stats.modules["books"].files,2);
        assert_eq!(stats.modules["books"].duplicates,1);
        assert_eq!(stats.modules["books"].unlinked,1);
        verified_archive(temp.path(),&db,PASSWORD,|_|{}).unwrap();
    }

    #[test]
    fn export_detects_missing_knowledge_chunk() {
        let dir = tempfile::tempdir().unwrap();
        let source = Store::new(dir.path().join("source"));
        source.open_with_key(DataKey::random(), true).unwrap();
        let base = "attachments/note/file";
        source.set_json("knowledge", &format!("{base}/meta"), &json!({"base":base, "size":4, "count":1})).unwrap();
        let error = write(Cursor::new(Vec::new()), &source, PASSWORD, |_| {}).unwrap_err();
        assert!(error.contains("вложение") && error.contains("chunks/0"));
    }
}
