//! Проверка до настройки. Любая неоднозначность запрещает запись новых ключей.
use crate::crypto::{self, KeyFile};
use std::{fs, io::Read, path::Path};

const IO: &str = "Нет доступа к файлам профиля. Проверьте права и повторите попытку.";
const DAMAGED: &str = "Файл ключей повреждён или имеет неизвестный формат.";
const MISSING: &str = "Есть данные Хаба, но нет подходящего файла ключей.";

pub fn parse(bytes: &[u8]) -> Result<KeyFile, String> {
    use base64::{
        engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
        Engine,
    };
    let k: KeyFile = serde_json::from_slice(bytes).map_err(|_| DAMAGED)?;
    let valid = |w: &crypto::Wrapped| {
        STANDARD.decode(&w.nonce).is_ok_and(|v| v.len() == 24)
            && STANDARD.decode(&w.ct).is_ok_and(|v| v.len() == 48)
    };
    if k.v != 1
        || k.kdf.alg != "argon2id"
        || (k.kdf.m, k.kdf.t, k.kdf.p) != (65536, 3, 1)
        || !STANDARD.decode(&k.kdf.salt).is_ok_and(|v| v.len() == 16)
        || !URL_SAFE_NO_PAD.decode(&k.id).is_ok_and(|v| v.len() == 8)
        || !valid(&k.by_password)
        || !valid(&k.by_recovery)
    {
        return Err(DAMAGED.into());
    }
    Ok(k)
}

fn exists(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_symlink() => Err(IO.into()),
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(IO.into()),
    }
}

pub fn keys(base: &Path) -> Result<Option<KeyFile>, String> {
    for path in [base.join("keys.json"), base.join("data/.restore-keys")] {
        if exists(&path)? {
            let m = fs::metadata(&path).map_err(|_| IO)?;
            if !m.is_file() || m.len() > 4096 {
                return Err(DAMAGED.into());
            }
            return parse(&fs::read(path).map_err(|_| IO)?).map(Some);
        }
    }
    Ok(None)
}

fn legacy(dir: &Path, depth: u32) -> Result<bool, String> {
    if depth > 64 {
        return Err(MISSING.into());
    }
    let mut found = false;
    for item in fs::read_dir(dir).map_err(|_| IO)? {
        let item = item.map_err(|_| IO)?;
        let ty = item.file_type().map_err(|_| IO)?;
        let p = item.path();
        if ty.is_dir() {
            found |= legacy(&p, depth + 1)?;
            continue;
        }
        if !ty.is_file() || depth == 0 {
            return Err(MISSING.into());
        }
        let mut f = fs::File::open(&p).map_err(|_| IO)?;
        let mut magic = [0; 4];
        if f.read(&mut magic).map_err(|_| IO)? == 4
            && (&magic == crypto::MAGIC || &magic == crypto::RECORD_MAGIC)
        {
            return Err(MISSING.into());
        }
        match p.extension().and_then(|x| x.to_str()) {
            Some("json") => {
                serde_json::from_reader::<_, serde_json::Value>(fs::File::open(p).map_err(|_| IO)?)
                    .map_err(|_| MISSING)?;
            }
            Some("bin" | "type") => {}
            _ => return Err(MISSING.into()),
        }
        found = true;
    }
    Ok(found)
}

pub fn empty_or_legacy(base: &Path) -> Result<bool, String> {
    for name in [
        "device-entry",
        "sync/state.json",
        "sync/target.json",
        "sync/folders.json",
    ] {
        if exists(&base.join(name))? {
            return Err(MISSING.into());
        }
    }
    for name in ["sync/outbox", "pending"] {
        let dir = base.join(name);
        if exists(&dir)? && fs::read_dir(dir).map_err(|_| IO)?.next().is_some() {
            return Err(MISSING.into());
        }
    }
    let dir = base.join("data");
    if exists(&dir)? {
        legacy(&dir, 0)
    } else {
        Ok(false)
    }
}

pub fn verify(base: &Path, file: &KeyFile, password: &str) -> Result<(), String> {
    let key = crypto::unlock_password(file, password)?;
    let marker = fs::read(base.join("data/.records-v2"))
        .map_err(|_| "Нет отметки базы для проверки ключей")?;
    let value = crypto::open_record(&key, b"HUB2:store-migration", &marker)?;
    if value != b"complete" && value != b"initial" {
        return Err(MISSING.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_matching_key_opens_the_migration_marker() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::store::Store::new(dir.path().join("data"));
        let k = crypto::create("testing password").unwrap();
        db.open_with_key(k.key, true).unwrap();
        let bytes = serde_json::to_vec(&k.file).unwrap();
        fs::write(db.root().join(".restore-keys"), &bytes).unwrap();
        let parsed = keys(dir.path()).unwrap().unwrap();
        verify(dir.path(), &parsed, "testing password").unwrap();
        let other = crypto::create("testing password").unwrap();
        assert!(verify(dir.path(), &other.file, "testing password").is_err());
    }
}
