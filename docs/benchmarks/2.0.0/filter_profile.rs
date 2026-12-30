use crate::{crypto, store};

#[test]
fn filter_profile() {
    use serde_json::json;
    use std::time::Instant;
    let dir = tempfile::tempdir().unwrap();
    let db = store::Store::new(dir.path().into());
    let key = crypto::DataKey::random();
    db.set_key(Some(key.clone()));
    let ns = "knowledge";
    for i in 0..10000 {
        let tags = if i % 100 == 0 {
            vec!["проект"]
        } else {
            vec![]
        };
        let date = format!("2026-03-{:02}", 1 + i % 30);
        let note = json!({
            "id": format!("n{i}"),
            "title": format!("Заметка номер {i}"),
            "body": format!("Материал для поиска по заметкам. Параграф {i}."),
            "vaultId": "default",
            "date": date,
            "updatedAt": i,
            "tags": tags
        });
        db.set_json_quiet(ns, &format!("notes/n{i}"), &note)
            .unwrap();
    }
    let ask = |term: &str| {
        db.search_candidates(db.session(), ns, vec![vec![term.to_string()]], vec![])
            .unwrap()
    };
    let t = Instant::now();
    assert_eq!(ask("9999").len(), 1);
    eprintln!("initial {} ms", t.elapsed().as_millis());
    for name in ["restart", "word", "tag", "date", "widget"] {
        let mut times = vec![];
        let mut bytes = 0;
        for i in 0..10 {
            if name == "restart" {
                db.set_key(None);
                db.set_key(Some(key.clone()));
            }
            let start = Instant::now();
            let raw = match name {
                "word" | "restart" => {
                    let result = ask(&(9980 + i).to_string());
                    assert_eq!(result.len(), 1);
                    serde_json::to_vec(&result).unwrap()
                }
                "widget" => {
                    #[cfg(feature = "current")]
                    let result = db.dashboard(db.session(), ns, &[]).unwrap();
                    #[cfg(not(feature = "current"))]
                    let result = db
                        .json_fields(
                            ns,
                            "notes",
                            &[
                                "id",
                                "vaultId",
                                "folderId",
                                "title",
                                "updatedAt",
                                "deleted",
                                "trashedAt",
                            ],
                        )
                        .unwrap();
                    serde_json::to_vec(&result).unwrap()
                }
                _ => {
                    #[cfg(feature = "current")]
                    let result = ask(if name == "tag" {
                        "#проект"
                    } else {
                        "@2026-03-01"
                    });
                    #[cfg(not(feature = "current"))]
                    let result = db.search_dump(ns, "notes").unwrap().json;
                    let raw = serde_json::to_vec(&result).unwrap();
                    let n = if name == "tag" { 100 } else { 334 };
                    assert_eq!(
                        result.len(),
                        if cfg!(feature = "current") { n } else { 10000 }
                    );
                    raw
                }
            };
            times.push(start.elapsed().as_micros() as f64 / 1000.);
            bytes = raw.len();
        }
        times.sort_by(|a, b| a.total_cmp(b));
        eprintln!(
            "profile {name} median {:.3} p95 {:.3} bytes {bytes}",
            (times[4] + times[5]) / 2.,
            times[9]
        );
    }
}
