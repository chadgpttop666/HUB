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
    let reopened = Store::new(data.clone());
    reopened.open_with_key(key.clone(), false).unwrap();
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
        assert_eq!(
            reopened.history_since(1_767_225_600_000).unwrap().json,
            recent.json
        );
        warm.push(start.elapsed());
    }
    warm.sort();
    eprintln!(
        "Хронос: построение {cold:?}, медиана {:?}, p95 {:?}, IPC {} байт",
        (warm[14] + warm[15]) / 2,
        warm[28],
        serde_json::to_vec(&recent).unwrap().len()
    );
    let mut hot = Vec::new();
    for _ in 0..30 {
        let session = Store::new(data.clone());
        session.open_with_key(key.clone(), false).unwrap();
        let start = Instant::now();
        assert_eq!(
            session.history_since(1_767_225_600_000).unwrap().json,
            recent.json
        );
        hot.push(start.elapsed());
    }
    hot.sort();
    eprintln!(
        "Сводка после повторного входа, медиана {:?}, p95 {:?}",
        (hot[14] + hot[15]) / 2,
        hot[28]
    );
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

// Cross-language regression check on synthetic data, including stale timers
// from other devices, overlapping sessions and edits across midnight.
#[test]
#[ignore = "требуется Node.js"]
fn history_parity() {
    use serde_json::json;
    use std::io::Write;
    use std::process::{Command, Stdio};
    let dir = tempfile::tempdir().unwrap();
    let db = Store::new(dir.path().into());
    db.set_key(Some(DataKey::random()));
    let day = 86_400_000u64;
    let since = 1_767_225_600_000u64;
    let now = since + day * 2 - 1;
    let save = |id: &str, start: u64, end: Option<u64>, series: Option<&str>| {
        let row = json!({"id":id, "name":format!("Урок {}",start % 3), "timer":true,
            "startedAt":start, "endedAt":end, "seriesId":series});
        db.set_json_quiet("chronos", &format!("records/r-{id}"), &row)
            .unwrap();
    };
    for i in 1..=42 {
        let t = since - day * i;
        save(&i.to_string(), t, Some(t + 600_000), None);
    }
    save("stale", since - 20 * day - 5000, None, None);
    save("midnight", since - 1000, Some(since + 20_000), None);
    save("other", since + 2000, Some(since + 30_000), None);
    save(
        "split",
        since + day - 60_000,
        Some(since + day + 60_000),
        Some("41"),
    );
    save("now", now - 60_000, None, Some("41"));
    let mut cases = Vec::new();
    for i in 0..30 {
        let full = db.dump("chronos").unwrap().json;
        let indexed = db.history_since(since).unwrap().json;
        let bounds = [since, since + day, since + 2 * day];
        let report = db.history_report(&bounds, false, now).unwrap();
        let home = db.history_report(&bounds, true, now).unwrap();
        let journal = db.journal(db.session(), &bounds, now).unwrap();
        cases.push(json!({"full":full,"indexed":indexed,"since":since,"now":now,"report":report["facts"],"home":home["facts"],"journal":journal}));
        if i % 3 == 2 {
            db.remove_quiet("chronos", "records/r-edit").unwrap();
        } else {
            let start = since + day - 100_000 + i * 7000;
            save("edit", start, Some(start + 120_000), Some("41"));
        }
    }
    let mut child = Command::new("node")
        .arg("../tests/history-parity.mjs")
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(&serde_json::to_vec(&cases).unwrap())
        .unwrap();
    assert!(child.wait().unwrap().success());
}

#[test]
#[ignore = "нагрузка на диск при сохранении заметок"]
fn concurrent_note_saves() {
    use serde_json::json;
    use std::{sync::Barrier, thread, time::Duration};
    let dir = tempfile::tempdir().unwrap();
    let db = Store::new(dir.path().into());
    db.set_key(Some(DataKey::random()));
    for i in 0..1000 {
        db.set_json_quiet(
            "chronos",
            &format!("records/r-{i}"),
            &json!({
                "id":i.to_string(), "name":"Урок", "startedAt":1+i, "endedAt":2+i
            }),
        )
        .unwrap();
    }
    let barrier = Barrier::new(3);
    let mut samples = Vec::new();
    thread::scope(|scope| {
        scope.spawn(|| {
            barrier.wait();
            for _ in 0..10 {
                assert_eq!(db.dump("chronos").unwrap().json.len(), 1000);
            }
        });
        scope.spawn(|| {
            barrier.wait();
            for i in 0..30 {
                db.set_json_quiet(
                    "calendar",
                    "events/e",
                    &json!({"title":"Встреча","revision":i}),
                )
                .unwrap();
                thread::sleep(Duration::from_millis(5));
            }
        });
        barrier.wait();
        for i in 0..30 {
            let start = Instant::now();
            db.set_json(
                "knowledge",
                "notes/n",
                &json!({"body":"Правка","revision":i}),
            )
            .unwrap();
            samples.push(start.elapsed());
            thread::sleep(Duration::from_millis(5));
        }
    });
    for (ns, key) in [("knowledge", "notes/n"), ("calendar", "events/e")] {
        assert_eq!(db.get_json(ns, key).unwrap().unwrap()["revision"], 29);
    }
    samples.sort();
    eprintln!(
        "Сохранение заметки при фоновом чтении и записи, медиана {:?}, p95 {:?}, максимум {:?}",
        (samples[14] + samples[15]) / 2,
        samples[28],
        samples[29]
    );
}
