// Received shares stay local to the unlocked profile and outside its sync tree.
use crate::{
    crypto::{self, DataKey},
    store::write_atomic,
};
use serde_json::Value;
use std::{fs, path::Path};

const CONTEXT: &[u8] = b"hub android pending share v1";

pub fn read(path: &Path, key: &DataKey) -> Result<Option<Value>, String> {
    let sealed = match fs::read(path) {
        Ok(v) => v,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    serde_json::from_slice(&crypto::open_record(key, CONTEXT, &sealed)?)
        .map(Some)
        .map_err(|e| e.to_string())
}

pub fn save(path: &Path, key: &DataKey, mut item: Value) -> Result<Value, String> {
    if !item["data"].is_string() && item["text"].as_str().unwrap_or("").is_empty() {
        return Ok(item);
    }
    if path.try_exists().map_err(|e| e.to_string())? {
        return Err("Сначала завершите предыдущий приём.".into());
    }
    item["receipt"] = Value::String(format!("{:032x}", rand::random::<u128>()));
    let data = serde_json::to_vec(&item).map_err(|e| e.to_string())?;
    write_atomic(path, &crypto::seal_record(key, CONTEXT, &data))?;
    Ok(item)
}

pub fn acknowledge(path: &Path, key: &DataKey, receipt: &str) -> Result<(), String> {
    let Some(item) = read(path, key)? else {
        return Ok(());
    };
    if item["receipt"].as_str() != Some(receipt) {
        return Err("Отправление изменилось. Повторите приём.".into());
    }
    fs::remove_file(path).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn encrypted_until_acknowledged() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("share");
        let key = DataKey::random();
        let item = save(
            &path,
            &key,
            serde_json::json!({"text":"test-private-content"}),
        )
        .unwrap();
        assert!(
            !String::from_utf8_lossy(&fs::read(&path).unwrap()).contains("test-private-content")
        );
        assert!(read(&path, &DataKey::random()).is_err());
        assert!(acknowledge(&path, &key, "stale").is_err());
        assert!(save(&path, &key, item.clone()).is_err());
        assert_eq!(read(&path, &key).unwrap().unwrap(), item);
        acknowledge(&path, &key, item["receipt"].as_str().unwrap()).unwrap();
        assert!(read(&path, &key).unwrap().is_none());
    }
}
