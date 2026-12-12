//! Локальная точка возврата. Копируем уже зашифрованные записи и очередь.
//! Связь со снимком и имена файлов защищены аутентифицированным оглавлением.
use crate::{
    backup::Inventory,
    crypto::{self, DataKey},
    store::{now_ms, write_atomic},
    sync,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs, io,
    path::{Path, PathBuf},
};

const WEEK: u64 = 7 * 86_400_000;
type Files = BTreeMap<String, String>;
fn collect(dir: &Path, rel: &Path, out: &mut Files) -> io::Result<()> {
    for item in fs::read_dir(dir.join(rel))? {
        let item = item?;
        let name = rel.join(item.file_name());
        if name == Path::new("data/.restore-keys") {
            continue;
        }
        let ty = item.file_type()?;
        if ty.is_dir() {
            collect(dir, &name, out)?;
        } else if ty.is_file() {
            let mut hash = Sha256::new();
            io::copy(&mut fs::File::open(item.path())?, &mut hash)?;
            let id = name
                .to_str()
                .ok_or_else(|| io::Error::other("Некорректное имя файла"))?;
            out.insert(id.to_owned(), format!("{:x}", hash.finalize()));
        } else {
            return Err(io::Error::other("Неожиданный тип файла в профиле"));
        }
    }
    Ok(())
}
fn inventory(root: &Path) -> Result<Files, String> {
    let mut files = Files::new();
    for dir in ["data", "sync/outbox"] {
        if root.join(dir).try_exists().map_err(|e| e.to_string())? {
            collect(root, Path::new(dir), &mut files).map_err(|e| e.to_string())?;
        }
    }
    Ok(files)
}
fn copy(from: &Path, to: &Path, files: &Files) -> Result<(), String> {
    for name in files.keys() {
        let target = to.join(name);
        fs::create_dir_all(target.parent().unwrap()).map_err(|e| e.to_string())?;
        fs::copy(from.join(name), &target)
            .map_err(|e| format!("Недостаточно места или файл недоступен. {e}"))?;
    }
    fs::create_dir_all(to.join("sync/outbox")).map_err(|e| e.to_string())?;
    if &inventory(to)? != files {
        return Err("Проверка точки возврата не прошла".into());
    }
    Ok(())
}
fn context(id: u64) -> Vec<u8> {
    format!("hub return v1 {id}").into_bytes()
}
fn folder(base: &Path, id: u64) -> PathBuf {
    base.join("return-points").join(id.to_string())
}
fn manifest(base: &Path, id: u64, key: &DataKey) -> Result<(Files, sync::State), String> {
    let file = fs::read(folder(base, id).join("manifest")).map_err(|e| e.to_string())?;
    serde_json::from_slice(&crypto::open_record(key, &context(id), &file)?)
        .map_err(|e| e.to_string())
}
pub fn list(base: &Path) -> Vec<u64> {
    let mut ids = Vec::new();
    if let Ok(entries) = fs::read_dir(base.join("return-points")) {
        let now = now_ms();
        for entry in entries.flatten() {
            if let Ok(id) = entry.file_name().to_string_lossy().parse::<u64>() {
                if id <= now && now - id <= WEEK && entry.path().join("manifest").is_file() {
                    ids.push(id);
                }
            }
        }
    }
    ids.sort_unstable_by(|a, b| b.cmp(a));
    ids
}
pub fn save(base: &Path, key: &DataKey, state: &sync::State) -> Result<u64, String> {
    let id = now_ms();
    let dest = folder(base, id);
    let parent = dest.parent().unwrap();
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let temp = tempfile::tempdir_in(parent).map_err(|e| e.to_string())?;
    let files = inventory(base)?;
    copy(base, temp.path(), &files)?;
    let data = serde_json::to_vec(&(&files, state)).map_err(|e| e.to_string())?;
    write_atomic(
        &temp.path().join("manifest"),
        &crypto::seal_record(key, &context(id), &data),
    )?;
    fs::rename(temp.path(), &dest).map_err(|e| e.to_string())?;
    if manifest(base, id, key)?.0 != files {
        return Err("Оглавление точки возврата повреждено".into());
    }
    Ok(id)
}
pub fn expire(base: &Path, key: &DataKey) {
    let Ok(entries) = fs::read_dir(base.join("return-points")) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(id) = entry.file_name().to_string_lossy().parse::<u64>() else {
            continue;
        };
        if now_ms().saturating_sub(id) <= WEEK
            || entry.path() != folder(base, id)
            || entry.path().is_symlink()
        {
            continue;
        }
        if let Ok((files, _)) = manifest(base, id, key) {
            if inventory(&entry.path()).ok().as_ref() == Some(&files) {
                let _ = fs::remove_dir_all(entry.path());
            }
        }
    }
}
pub fn stage(base: &Path, id: u64, key: &DataKey, incoming: &Path) -> Result<sync::State, String> {
    if !list(base).contains(&id) {
        return Err("Срок хранения точки возврата истёк".into());
    }
    let (files, mut state) = manifest(base, id, key)?;
    let from = folder(base, id);
    if inventory(&from)? != files {
        return Err("Точка возврата повреждена".into());
    }
    copy(&from, incoming, &files)?;
    state.paused = true;
    Ok(state)
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Diff {
    local_only: usize,
    cloud_only: usize,
    changed: usize,
    pending: usize,
    conflicts: usize,
    token: String,
    pub installed: bool,
}
pub fn compare(
    old: &Inventory,
    new: &Inventory,
    session: u64,
    stamp: u64,
    pending: usize,
    point: Option<u64>,
) -> Diff {
    let mut hash = Sha256::new();
    let mut diff = Diff {
        pending,
        ..Default::default()
    };
    hash.update(format!("{session}/{stamp}/{pending}/{point:?}"));
    for (side, inv) in [old, new].iter().enumerate() {
        hash.update([side as u8]);
        for ((ns, k), value) in &inv.hashes {
            if ns == "hub" && k.starts_with("conflicts/") && side == 0 {
                diff.conflicts += 1;
            }
            if crate::store::local_only(ns, k) {
                continue;
            }
            hash.update(serde_json::to_vec(&(ns, k)).unwrap());
            hash.update(value);
            let peer = if side == 0 { new } else { old };
            match peer.hashes.get(&(ns.clone(), k.clone())) {
                None if side == 0 => diff.local_only += 1,
                None => diff.cloud_only += 1,
                Some(v) if side == 0 && v != value => diff.changed += 1,
                _ => {}
            }
        }
    }
    diff.token = format!("{:x}", hash.finalize());
    diff
}
impl Diff {
    pub fn confirmed(&self, token: &str) -> Result<(), String> {
        if token != self.token {
            return Err("Данные изменились. Сравните базы ещё раз.".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{install_cloud_rebuild, recover_cloud_rebuild, Store};
    #[test]
    fn damaged_point_cannot_replace_the_live_queue_or_conflicts() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let key = DataKey::random();
        let db = Store::with_outbox(base.join("data"),base.join("sync/outbox"));
        db.open_with_key(key.clone(),true).unwrap();
        db.set_json("hub","conflicts/test",&serde_json::json!({"v":1})).unwrap();
        db.set_json("knowledge","notes/1",&serde_json::json!({"title":"local"})).unwrap();
        let mut state = sync::State::for_restore("test");
        state.seen.insert("peer".into(), 17);
        let id = save(base,&key,&state).unwrap();
        let initial = inventory(base).unwrap();
        let incoming = base.join("stage");
        let restored = stage(base,id,&key,&incoming).unwrap();
        assert!(restored.paused);
        assert_eq!(restored.seen["peer"],17);
        assert_eq!(inventory(&incoming).unwrap(),initial);
        let broken = folder(base,id);
        let files = inventory(&broken).unwrap();
        let path = files.keys().find(|f|Path::new(f).starts_with("sync/outbox")).unwrap();
        fs::write(broken.join(path),b"truncated").unwrap();
        assert!(stage(base,id,&key,&base.join("retry")).is_err());
        assert!(stage(base,id,&DataKey::random(),&base.join("wrong")).is_err());
        assert_eq!(inventory(base).unwrap(),initial);
    }

    #[test]
    fn return_point_retains_1015_records_and_queue() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let key = DataKey::random();
        let db = Store::with_outbox(base.join("data"), base.join("sync/outbox"));
        db.open_with_key(key.clone(), true).unwrap();
        for n in 0..1015 {
            let k = format!("note/{n}");
            if n < 1000 {
                db.set_json_quiet("knowledge", &k, &serde_json::json!(n))
                    .unwrap();
            } else {
                db.set_json("knowledge", &k, &serde_json::json!(n)).unwrap();
            }
        }
        let id = save(base, &key, &sync::State::for_restore("test")).unwrap();
        for n in 1000..1015 {
            db.remove_quiet("knowledge", &format!("note/{n}")).unwrap();
        }
        assert_eq!(db.dump("knowledge").unwrap().json.len(), 1000);
        let txn = base.join(".cloud-rebuild");
        let incoming = txn.join("incoming");
        assert!(stage(base, id, &key, &incoming).unwrap().paused);
        let target = Store::with_outbox(incoming.join("data"), incoming.join("sync/outbox"));
        target.open_with_key(key.clone(), false).unwrap();
        target.load_outbox().unwrap();
        assert_eq!(target.changes().len(), 15);
        assert_eq!(target.dump("knowledge").unwrap().json.len(), 1015);
        let saved = stage(base, id, &key, &base.join("check")).unwrap();
        sync::save_sealed(&incoming.join("sync/state.json"), &key, &saved).unwrap();
        let stamp = db.change_stamp();
        db.set_json("knowledge", "new", &serde_json::json!(42))
            .unwrap();
        assert!(db
            .install_cloud_data(db.session(), stamp, &target, || panic!(
                "устаревшее подтверждение"
            ))
            .is_err());
        let mut newer = 0;
        db.install_cloud_data(db.session(), db.change_stamp(), &target, || {
            newer = save(base, &key, &sync::State::for_restore("test"))?;
            install_cloud_rebuild(base, &txn)
        })
        .unwrap();
        recover_cloud_rebuild(base).unwrap();
        db.load_outbox().unwrap();
        assert_eq!(db.changes().len(), 15);
        assert_eq!(db.dump("knowledge").unwrap().json.len(), 1015);
        let protect = base.join("later");
        stage(base, newer, &key, &protect).unwrap();
        let later = Store::new(protect.join("data"));
        later.open_with_key(key.clone(), false).unwrap();
        assert_eq!(
            later.get_json("knowledge", "new").unwrap(),
            Some(serde_json::json!(42))
        );
        fs::write(folder(base, id).join("data/.records-v2"), b"broken").unwrap();
        assert!(stage(base, id, &key, &base.join("bad")).is_err());
    }
}
