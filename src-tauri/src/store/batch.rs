//! Локальная транзакция одного пространства. До публикации готовим зашифрованные
//! файлы рядом с очередью. Пока есть манифест, при запуске возвращаем старые
//! файлы и маркеры. Удаление манифеста фиксирует весь набор.
use super::*;
use std::collections::BTreeSet;

const JOURNAL: &str = "batch-v1";
const MANIFEST: &str = "rollback";
const CONTEXT: &[u8] = b"hub/outbox/batch/v1";
const INVALID: &str = "Не удалось прочитать пакет изменений";
type BatchResult = (String, Vec<String>, Vec<Option<Clock>>);
const MAX_BYTES: usize = 144 * 1024 * 1024;

#[derive(Deserialize)]
struct Packet {
    ns: String,
    entries: Vec<Entry>,
}

#[derive(Deserialize)]
struct Entry {
    key: String,
    basis: Clock,
    #[serde(flatten)]
    op: Action,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Action {
    Json { value: Value },
    Blob { mime: String, size: usize },
    Delete,
}

#[derive(Serialize, Deserialize)]
struct Manifest {
    ns: String,
    files: Vec<FileChange>,
}

#[derive(Serialize, Deserialize)]
struct FileChange {
    key: String,
    ext: String,
    existed: bool,
    replace: bool,
}

impl FileChange {
    fn path(&self, store: &Store, ns: &str) -> Result<PathBuf, String> {
        let base = store.key_base(ns, &self.key)?;
        match self.ext.as_str() {
            ".json" | ".bin" | ".type" => Ok(with_ext(&base, &self.ext)),
            ".sealed" => Ok(store
                .outbox
                .as_ref()
                .ok_or(INVALID)?
                .join(format!("{}.sealed", change_id(ns, &self.key)))),
            _ => Err(INVALID.into()),
        }
    }
}

fn exists(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => Ok(true),
        Ok(_) => Err("Вместо файла записи найден другой объект".into()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err.to_string()),
    }
}

impl Manifest {
    fn stage(
        &mut self,
        store: &Store,
        dir: &Path,
        key: &str,
        ext: &str,
        data: Option<Vec<u8>>,
    ) -> Result<(), String> {
        let mut file = FileChange {
            key: key.into(),
            ext: ext.into(),
            existed: false,
            replace: data.is_some(),
        };
        let path = file.path(store, &self.ns)?;
        file.existed = exists(&path)?;
        if let Some(bytes) = data {
            fs::create_dir_all(path.parent().ok_or(INVALID)?).map_err(|e| e.to_string())?;
            write_atomic(&dir.join(format!("{}.new", self.files.len())), &bytes)?;
        }
        self.files.push(file);
        Ok(())
    }

    fn publish(&self, store: &Store, dir: &Path) -> Result<(), String> {
        for (i, file) in self.files.iter().enumerate() {
            let path = file.path(store, &self.ns)?;
            if file.existed {
                fs::rename(&path, dir.join(format!("{i}.old"))).map_err(|e| e.to_string())?;
            }
            if file.replace {
                fs::rename(dir.join(format!("{i}.new")), &path).map_err(|e| e.to_string())?;
            }
        }
        remove_if_exists(&dir.join(MANIFEST))
    }

    fn rollback(&self, store: &Store, dir: &Path) -> Result<(), String> {
        for (i, file) in self.files.iter().enumerate().rev() {
            let path = file.path(store, &self.ns)?;
            let previous = dir.join(format!("{i}.old"));
            if file.existed {
                // Отсутствие .old означает, что этот шаг ещё не начат или уже отменён.
                if exists(&previous)? {
                    fs::rename(previous, path).map_err(|e| e.to_string())?;
                } else if !exists(&path)? {
                    return Err("Не найден файл для восстановления записи".into());
                }
            } else {
                remove_if_exists(&path)?;
            }
        }
        remove_if_exists(&dir.join(MANIFEST))
    }
}

impl Store {
    // Вызывается под mutation до загрузки маркеров и до повторной записи.
    pub(super) fn recover_batch(&self, outbox: &Path) -> Result<(), String> {
        let dir = outbox.join(JOURNAL);
        if !dir.try_exists().map_err(|e| e.to_string())? {
            return Ok(());
        }
        let _files = self.guard();
        let marker = dir.join(MANIFEST);
        if exists(&marker)? {
            self.batch_pending.store(true, Ordering::Release);
            let bytes = fs::read(&marker).map_err(|e| e.to_string())?;
            let plain = crypto::open_record(&self.data_key()?, CONTEXT, &bytes)?;
            let manifest: Manifest = serde_json::from_slice(&plain).map_err(|_| INVALID)?;
            for file in &manifest.files { self.invalidate_disk_history(&manifest.ns, &file.key); self.invalidate_search(&manifest.ns, &file.key); }
            manifest.rollback(self, &dir)?;
            self.history.clear();
            self.batch_epoch.fetch_add(1, Ordering::Release);
        }
        self.batch_pending.store(false, Ordering::Release);
        fs::remove_dir_all(dir).map_err(|e| e.to_string())
    }

    /// Тело IPC — длина заголовка (u32 LE), JSON и байты Blob в порядке ключей.
    pub(crate) fn apply_batch(&self, session: u64, packet: &[u8]) -> Result<BatchResult, String> {
        if packet.len() > MAX_BYTES {
            return Err("Пакет изменений превышает 144 МБ".into());
        }
        let size = u32::from_le_bytes(
            packet
                .get(..4)
                .ok_or(INVALID)?
                .try_into()
                .map_err(|_| INVALID)?,
        ) as usize;
        let (header, mut bytes) = packet[4..].split_at_checked(size).ok_or(INVALID)?;
        let Packet { ns, entries } = serde_json::from_slice(header).map_err(|_| INVALID)?;
        if entries.is_empty() || entries.len() > 8192 {
            return Err("В пакете должно быть от 1 до 8192 записей".into());
        }
        let mut keys = BTreeSet::new();
        for entry in &entries {
            self.key_base(&ns, &entry.key)?;
            if !keys.insert(&entry.key) {
                return Err("Ключ повторяется в пакете".into());
            }
        }

        let _mutation = self.mutation_guard();
        let outbox = self.outbox.as_ref().ok_or("Недоступна очередь изменений")?;
        self.recover_if_needed()?;
        self.recover_batch(outbox)?;
        let key = self.data_key()?;
        if session != self.session() {
            return Err(LOCKED.into());
        }
        let dir = outbox.join(JOURNAL);
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let mut manifest = Manifest {
            ns: ns.clone(),
            files: Vec::new(),
        };
        let mut prepared = Vec::new();
        for entry in entries {
            let change = self.prepare_change(&ns, &entry.key, Some(entry.basis))?;
            prepared.push((entry.key, change, entry.op));
        }
        let prepared_files = (|| {
            for (name, change, op) in &prepared {
                let seal = |kind, data: &[u8]| {
                    crypto::seal_record(&key, &record_context(&ns, name, kind), data)
                };
                let (json, bin, mime) = match op {
                    Action::Json { value } => {
                        (Some(seal("json", &Self::json_bytes(value)?)), None, None)
                    }
                    Action::Blob { mime, size } => {
                        let (data, rest) = bytes.split_at_checked(*size).ok_or(INVALID)?;
                        bytes = rest;
                        (
                            None,
                            Some(seal("bin", data)),
                            Some(seal("type", mime.as_bytes())),
                        )
                    }
                    Action::Delete => (None, None, None),
                };
                manifest.stage(self, &dir, name, ".json", json)?;
                manifest.stage(self, &dir, name, ".bin", bin)?;
                manifest.stage(self, &dir, name, ".type", mime)?;
                if let Some(change) = change {
                    let marker = serde_json::to_vec(change).map_err(|e| e.to_string())?;
                    manifest.stage(
                        self,
                        &dir,
                        name,
                        ".sealed",
                        Some(crypto::seal(&key, &marker)),
                    )?;
                }
            }
            if !bytes.is_empty() {
                return Err(INVALID.to_owned());
            }
            Ok(())
        })();
        if let Err(error) = prepared_files {
            let _ = fs::remove_dir_all(&dir);
            return Err(error);
        }
        // Пока шифровали пакет, обычные чтения и подтверждения предыдущего
        // обмена продолжались. Снимаем состояние файлов под блокировкой.
        let _files = self.guard();
        let mut revisions = self.revisions.lock().unwrap_or_else(|e| e.into_inner());
        let mut changes = self.changes.lock().unwrap_or_else(|e| e.into_inner());
        let prepared_files = (|| {
            for file in &mut manifest.files {
                file.existed = exists(&file.path(self, &ns)?)?;
            }
            let data = serde_json::to_vec(&manifest).map_err(|e| e.to_string())?;
            write_atomic(
                &dir.join(MANIFEST),
                &crypto::seal_record(&key, CONTEXT, &data),
            )
        })();
        if let Err(error) = prepared_files {
            let _ = fs::remove_dir_all(&dir);
            return Err(error);
        }
        // Ключ нельзя заменить между последней проверкой и фиксацией.
        let active = self.key.read().unwrap_or_else(|e| e.into_inner());
        self.batch_pending.store(true, Ordering::Release);
        let result = if active.is_none() || self.session() != session {
            Err(LOCKED.to_owned())
        } else {
            for (name, _, _) in &prepared { self.invalidate_disk_history(&ns, name); self.invalidate_search(&ns, name); }
            manifest.publish(self, &dir)
        };
        self.batch_epoch.fetch_add(1, Ordering::Release);
        if let Err(error) = result {
            manifest
                .rollback(self, &dir)
                .map_err(|_| "Не удалось отменить запись. Проверьте диск и откройте Хаб заново.")?;
            self.batch_pending.store(false, Ordering::Release);
            let _ = fs::remove_dir_all(&dir);
            return Err(error);
        }
        self.batch_pending.store(false, Ordering::Release);
        let mut saved = Vec::new();
        let mut names = Vec::new();
        for (name, change, _) in prepared {
            self.dashboard.mark(&ns, &name);
            self.history.mark(&ns, &name);
            self.search.mark(&ns, &name);
            saved.push(change.map(|c| {
                let revision = Revision {
                    ts: c.ts,
                    dev: revisions.device.clone(),
                    context: c.context.clone(),
                };
                let clock = revision.clock();
                revisions
                    .namespaces
                    .entry(ns.clone())
                    .or_default()
                    .insert(name.clone(), revision);
                changes.insert(change_id(&ns, &name), c);
                clock
            }));
            names.push(name);
        }
        let _ = fs::remove_dir_all(&dir);
        Ok((ns, names, saved))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn packet(ns: &str, entries: Value, bytes: &[u8]) -> Vec<u8> {
        let header = serde_json::to_vec(&json!({"ns":ns, "entries":entries})).unwrap();
        [&(header.len() as u32).to_le_bytes()[..], &header, bytes].concat()
    }
    fn open(root: &Path, key: &DataKey) -> Store {
        let store = Store::with_outbox(root.join("data"), root.join("outbox"));
        store.set_key(Some(key.clone()));
        store.load_outbox().unwrap();
        store.init_revisions("pc", std::iter::empty());
        store
    }

    #[test]
    fn journal_after_257_changes_matches_cold_rebuild() {
        let temp = tempfile::tempdir().unwrap();
        let key = DataKey::random();
        let db = open(temp.path(), &key);
        let query = |s: &Store| s.journal(s.session(), &[1,86400000,172800000],180000000).unwrap();
        db.set_json_quiet("chronos","records/r-first",&json!({"id":"first","startedAt":10,"endedAt":11,"name":"До импорта"})).unwrap();
        query(&db);
        let entries: Vec<_> = (0..257).map(|i|json!({
            "key":format!("records/r-{i}"),"basis":{},"kind":"json",
            "value":{"id":i.to_string(),"name":"Книга","startedAt":86399744+i,"endedAt":86400001+i}
        })).collect();
        db.apply_batch(db.session(), &packet("chronos",json!(entries),&[])).unwrap();
        let updated=query(&db);
        assert_eq!(updated["days"][1].as_array().unwrap().len(),257);
        assert_eq!(db.history.source_reads(),258);
        db.history.clear();
        std::fs::write(temp.path().join("data/.chronos-head-v1"),b"interrupted").unwrap();
        assert_eq!(updated,query(&db));
    }

    #[test]
    fn history_cache_never_survives_a_batch_with_stale_values() {
        let temp = tempfile::tempdir().unwrap();
        let key = DataKey::random();
        let db = open(temp.path(), &key);
        let row = |name:&str| json!({"id":"a","name":name,"startedAt":1,"endedAt":null});
        db.set_json_quiet("chronos","records/r-a",&row("old")).unwrap();
        assert_eq!(db.history_since(1).unwrap().json["records/r-a"],row("old"));
        let hits = |term: &str| db.search_candidates(db.session(),"chronos",vec![vec![term.into()]],vec![]).unwrap();
        assert_eq!(hits("old").len(),1);
        let payload = packet("chronos",json!([
            {"key":"records/r-a","basis":{},"kind":"json","value":row("new")}
        ]), &[]);
        db.apply_batch(db.session(),&payload).unwrap();
        assert!(hits("old").is_empty());
        assert_eq!(hits("new").len(),1);
        assert_eq!(open(temp.path(),&key).history_since(1).unwrap().json["records/r-a"],row("new"));
        assert_eq!(db.history_since(1).unwrap().json["records/r-a"],row("new"));
    }

    #[test]
    fn commits_values_files_deletions_and_queue_together() {
        let temp = tempfile::tempdir().unwrap();
        let k = DataKey::random();
        let s = open(temp.path(), &k);
        let b = s.set_json_from("calendar", "old", &json!(1), None).unwrap();
        let payload = packet(
            "calendar",
            json!([
                {"key":"event","basis":{},"kind":"json","value":null},
                {"key":"file","basis":{},"kind":"blob","mime":"text/plain","size":3},
                {"key":"device/calendar-import","basis":{},"kind":"json","value":["a"]},
                {"key":"old","basis":b,"kind":"delete"}
            ]),
            b"abc",
        );
        let (_, names, clocks) = s.apply_batch(s.session(), &payload).unwrap();
        assert_eq!(names.len(), 4);
        assert!(clocks[2].is_none());
        let reopened = open(temp.path(), &k);
        assert_eq!(reopened.changes(), s.changes());
        assert_eq!(reopened.changes().len(), 3);
        assert_eq!(
            reopened.get_blob("calendar", "file").unwrap().unwrap(),
            b"abc"
        );
        let dump = reopened.dump("calendar").unwrap();
        assert_eq!(dump.json["event"], Value::Null);
        assert_eq!(dump.json["device/calendar-import"], json!(["a"]));
        assert!(!dump.json.contains_key("old"));
        assert_eq!(Some(&dump.basis["file"]), clocks[1].as_ref());
    }

    #[test]
    fn rejects_stale_duplicate_and_truncated_batches_without_visible_changes() {
        let temp = tempfile::tempdir().unwrap();
        let k = DataKey::random();
        let s = open(temp.path(), &k);
        s.set_json("books", "old", &json!(1)).unwrap();
        let changes = s.changes();
        let item = json!({"key":"file","basis":{},"kind":"blob","mime":"","size":3});
        for (entries, body) in [
            (
                json!([item,{"key":"old","basis":{},"kind":"delete"}]),
                "abc",
            ),
            (json!([item, item]), "abcdef"),
            (json!([item]), "ab"),
            (json!([item]), "abcd"),
            (
                json!([item,{"key":"../bad","basis":{},"kind":"delete"}]),
                "abc",
            ),
        ] {
            assert!(s
                .apply_batch(s.session(), &packet("books", entries, body.as_bytes()))
                .is_err());
        }
        let session = s.session();
        s.set_key(Some(k.clone()));
        assert!(s
            .apply_batch(session, &packet("books", json!([item]), b"abc"))
            .is_err());
        let db = open(temp.path(), &k);
        assert_eq!(db.changes(), changes);
        assert!(db.stat("books", "file").unwrap().is_none());
        assert_eq!(db.get_json("books", "old").unwrap(), Some(json!(1)));
    }

    #[test]
    fn restart_during_publish_or_rollback_restores_both_data_and_outbox() {
        for step in 0..=6 {
            let temp = tempfile::tempdir().unwrap();
            let k = DataKey::random();
            let s = open(temp.path(), &k);
            let ns = "books";
            s.set_json(ns, "item", &json!("original")).unwrap();
            let before = s.changes();
            let dir = temp.path().join("outbox").join(JOURNAL);
            let mut m = Manifest {
                ns: ns.into(),
                files: vec![],
            };
            for (name, ext) in [("item", ".json"), ("item", ".sealed"), ("new", ".bin")] {
                m.stage(&s, &dir, name, ext, Some(crypto::seal(&k, b"new")))
                    .unwrap();
            }
            write_atomic(
                &dir.join(MANIFEST),
                &crypto::seal_record(&k, CONTEXT, &serde_json::to_vec(&m).unwrap()),
            )
            .unwrap();
            let mut n = 0;
            for (i, f) in m.files.iter().enumerate() {
                let p = f.path(&s, ns).unwrap();
                if step == n {
                    break;
                }
                if f.existed {
                    fs::rename(&p, dir.join(format!("{i}.old"))).unwrap();
                    n += 1;
                }
                if step == n {
                    break;
                }
                fs::rename(dir.join(format!("{i}.new")), p).unwrap();
                n += 1;
            }
            if step == 6 {
                fs::rename(dir.join("1.old"), m.files[1].path(&s, ns).unwrap()).unwrap();
            }
            drop(s);
            let db = open(temp.path(), &k);
            assert_eq!(db.get_json(ns, "item").unwrap(), Some(json!("original")));
            assert!(db.get_blob(ns, "new").unwrap().is_none());
            assert_eq!(db.changes(), before);
            assert!(!dir.exists());
        }
    }
}
