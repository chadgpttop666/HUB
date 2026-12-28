//! Загрузка набора scripts/load-profile.mjs только во временную зашифрованную базу.
use crate::{backup, crypto::DataKey, store::Store};
use serde_json::Value;
use std::{
    fs,
    io::{BufRead, BufReader},
    path::PathBuf,
    time::Instant,
};

#[test]
#[ignore = "требуется синтетический профиль HUB_FIXTURE"]
fn generated_profile() {
    let source = PathBuf::from(std::env::var_os("HUB_FIXTURE").expect("Укажите HUB_FIXTURE"));
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    let db = Store::new(data.clone());
    let key = DataKey::random();
    db.open_with_key(key.clone(), true).unwrap();
    let file = fs::File::open(source.join("records.jsonl")).unwrap();
    let mut count = 0;
    let start = Instant::now();
    for line in BufReader::new(file).lines() {
        let row: Vec<Value> = serde_json::from_str(&line.unwrap()).unwrap();
        let ns = row[0].as_str().unwrap();
        let name = row[1].as_str().unwrap();
        if let Some(filename) = row.get(3) {
            let filename = filename.as_str().unwrap();
            assert!(filename.starts_with('t') && filename.ends_with(".bin"));
            assert!(filename
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '.'));
            let path = source.join(filename);
            assert!(!path.is_symlink() && path.metadata().unwrap().len() <= 32 * 1024 * 1024);
            db.set_blob_quiet(
                ns,
                name,
                "application/octet-stream",
                &fs::read(path).unwrap(),
            )
            .unwrap();
        } else {
            db.set_json_quiet(ns, name, &row[2]).unwrap();
        }
        count += 1;
    }
    eprintln!("Запись {count} ключей за {:?}", start.elapsed());
    drop(db);
    let reopened = Store::new(data);
    reopened.open_with_key(key, false).unwrap();
    let start = Instant::now();
    let inventory = backup::inspect(&reopened).unwrap();
    eprintln!("Проверка за {:?}", start.elapsed());
    assert_eq!(inventory.hashes.len(), count);
    let n = inventory.modules["knowledge"].records;
    assert!(matches!(n, 100 | 10000));
    assert_eq!(inventory.modules["chronos"].records, n * 5);
    // Historical records in the fixture all end before 2026.
    let start = Instant::now();
    let recent = reopened.history_since(1_767_225_600_000).unwrap();
    let cold = start.elapsed();
    assert_eq!(recent.json.len(), 5);
    let mut warm = Vec::new();
    for _ in 0..30 {
        let start = Instant::now();
        assert_eq!(reopened.history_since(1_767_225_600_000).unwrap().json, recent.json);
        warm.push(start.elapsed());
    }
    warm.sort();
    eprintln!("Хронос: построение {cold:?}, медиана {:?}, p95 {:?}, IPC {} байт", (warm[14]+warm[15])/2, warm[28], serde_json::to_vec(&recent).unwrap().len());
    assert_eq!(inventory.modules["calendar"].records, n);
    assert_eq!(inventory.modules["nine-lists"].records, n / 2);
    assert_eq!(
        reopened.dump_prefix("books", "books").unwrap().json.len(),
        n / 10
    );
    assert_eq!(
        reopened
            .get_json("repetition", "localstorage/tb-records")
            .unwrap()
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        n
    );
}
