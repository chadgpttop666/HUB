// The manifest is hashed byte-for-byte, including the ID, version, API and permissions.
use crate::{packages::Package, store::Store};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

const ENVELOPE: &str = "hub-signature.json";
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Envelope {
    format: u32,
    public_key: String,
    signature: String,
    rotation: Option<String>,
}

fn payload(pkg: &Package) -> Vec<u8> {
    let mut data = b"HUB-extension-v1\n".to_vec();
    for (name, file) in &pkg.files {
        if name == ENVELOPE {
            continue;
        }
        data.extend_from_slice(
            format!("{}:{}:{:x}\n", name.len(), name, Sha256::digest(file)).as_bytes(),
        );
    }
    data
}
fn decode(s: &str) -> Result<Vec<u8>, String> {
    STANDARD
        .decode(s)
        .map_err(|_| "Неверная кодировка подписи расширения".into())
}
fn verify(key: &str, msg: &[u8], sig: &str) -> Result<(), String> {
    let raw = decode(key)?;
    if raw.len() != 32 || STANDARD.encode(&raw) != key {
        return Err("Неверный ключ автора".into());
    }
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, raw)
        .verify(msg, &decode(sig)?)
        .map_err(|_| "Подпись расширения не совпадает. Установка отменена.".into())
}
fn rights(m: &Value) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    if let Some(obj) = m["permissions"].as_object() {
        for (k, v) in obj {
            if let Some(list) = v.as_array() {
                for a in list {
                    out.insert(format!("{k} · {a}"));
                }
            } else if !v.is_null() && v != false {
                out.insert(format!("{k} · {v}"));
            }
        }
    }
    if let Some(list) = m["accepts"].as_array() {
        for a in list {
            out.insert(format!("Приём · {}", a["type"]));
        }
    }
    if m["card"] == true {
        out.insert("Фоновая карточка".into());
    }
    out
}
pub fn inspect(pkg: &Package, store: &Store, id: &str) -> Result<Value, String> {
    let m = &pkg.manifest;
    if m.get("packageFormat").is_some_and(|v| v != 1)
        || m.get("minHubApi")
            .is_some_and(|v| !matches!(v.as_u64(), Some(1 | 2)))
    {
        return Err("Неподдерживаемый формат пакета или версия Hub API".into());
    }
    for field in [
        "packageRevision",
        "packageFiles",
        "installedAt",
        "publisherKey",
    ] {
        if m.get(field).is_some() {
            return Err(format!("Поле {field} зарезервировано Хабом"));
        }
    }
    let old = store.get_json("hub", &format!("apps/{id}/manifest"))?;
    let pin = store.get_json("hub", &format!("developer-keys/{id}"))?;
    let pinned = old
        .as_ref()
        .and_then(|v| v["publisherKey"].as_str())
        .or_else(|| pin.as_ref().and_then(Value::as_str));
    let mut trust = json!({"kind":"personal","previous":old.as_ref().map(|v|format!("{:x}",Sha256::digest(v.to_string().as_bytes())) )});
    if let Some(old) = old.as_ref() {
        let added = rights(m)
            .difference(&rights(old))
            .cloned()
            .collect::<Vec<_>>();
        trust["added"] = json!(added);
    }
    if let Some(raw) = pkg.files.get(ENVELOPE) {
        let env: Envelope = serde_json::from_slice(raw).map_err(|_| "Повреждён файл подписи")?;
        if env.format != 1
            || m["packageFormat"] != 1
            || m.get("minHubApi").is_none()
            || m["version"].as_str().unwrap_or("").trim().is_empty()
        {
            return Err("Для подписи укажите packageFormat, minHubApi и version".into());
        }
        verify(&env.public_key, &payload(pkg), &env.signature)?;
        if let Some(prev) = pinned {
            if prev != env.public_key {
                let proof = env
                    .rotation
                    .ok_or("Ключ автора изменился без подтверждения прежнего ключа")?;
                verify(
                    prev,
                    format!("HUB-rotate-v1\n{id}\n{}\n", env.public_key).as_bytes(),
                    &proof,
                )?;
                trust["rotated"] = json!(true);
            }
        } else if old.is_some() {
            trust["migration"] = json!(true);
        }
        trust["kind"] = json!("signed");
        trust["key"] = json!(env.public_key);
        trust["fingerprint"] = json!(format!("{:x}", Sha256::digest(decode(&env.public_key)?)));
    } else if pinned.is_some() {
        return Err("Для этого ID уже закреплён ключ. Требуется подписанное обновление.".into());
    }
    Ok(trust)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        crypto::DataKey,
        packages::{self, Kind},
    };
    use ring::signature::{Ed25519KeyPair, KeyPair};
    fn sign(pkg: &mut Package, key: &Ed25519KeyPair, prev: Option<&Ed25519KeyPair>) {
        let pk = STANDARD.encode(key.public_key().as_ref());
        let sig = STANDARD.encode(key.sign(&payload(pkg)).as_ref());
        let proof = prev.map(|k| {
            STANDARD.encode(
                k.sign(format!("HUB-rotate-v1\ndemo\n{pk}\n").as_bytes())
                    .as_ref(),
            )
        });
        pkg.files.insert(
            ENVELOPE.into(),
            json!({"format":1,"publicKey":pk,"signature":sig,"rotation":proof})
                .to_string()
                .into_bytes(),
        );
    }
    #[test]
    fn node_signer_matches_native_verifier() {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::new(dir.path().join("data"));
        db.open_with_key(DataKey::random(), true).unwrap();
        let app = dir.path().join("demo");
        std::fs::create_dir(&app).unwrap();
        std::fs::write(
            app.join("manifest.json"),
            include_bytes!("../../templates/app/manifest.json"),
        )
        .unwrap();
        std::fs::write(app.join("index.html"), "demo").unwrap();
        std::fs::write(app.join("тест.js"), "demo").unwrap();
        let key = dir.path().join("author.pem");
        assert!(std::process::Command::new("node").args(["-e", "require('fs').writeFileSync(process.argv[1],require('crypto').generateKeyPairSync('ed25519').privateKey.export({format:'pem',type:'pkcs8'}))"]).arg(&key).status().unwrap().success());
        assert!(std::process::Command::new("node")
            .arg("../scripts/sign-extension.mjs")
            .arg(&app)
            .arg(key)
            .status()
            .unwrap()
            .success());
        packages::install(&packages::read(&app).unwrap(), &db).unwrap();
    }
    #[test]
    fn publisher_and_files_are_bound() {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::new(dir.path().join("data"));
        db.open_with_key(DataKey::random(), true).unwrap();
        let a = Ed25519KeyPair::from_seed_unchecked(&[1; 32]).unwrap();
        let b = Ed25519KeyPair::from_seed_unchecked(&[2; 32]).unwrap();
        let manifest =
            json!({"id":"demo","name":"Demo","version":"1","packageFormat":1,"minHubApi":2});
        let mut p = Package {
            kind: Kind::App,
            source: "test".into(),
            files: [
                ("manifest.json".into(), manifest.to_string().into_bytes()),
                ("index.html".into(), b"hello".to_vec()),
            ]
            .into(),
            manifest,
        };
        sign(&mut p, &a, None);
        packages::install(&p, &db).unwrap();
        db.set_json("demo", "note", &json!(42)).unwrap();
        p.files.insert("extra.js".into(), vec![1]);
        assert!(packages::install(&p, &db).is_err());
        p.files.remove("extra.js");
        p.files.insert("index.html".into(), b"updated".to_vec());
        assert!(packages::install(&p, &db).is_err());
        sign(&mut p, &b, None);
        assert!(packages::install(&p, &db).is_err());
        assert_eq!(
            packages::app_file(&db, "demo", "index.html").unwrap(),
            b"hello"
        );
        sign(&mut p, &b, Some(&a));
        packages::install(&p, &db).unwrap();
        assert_eq!(db.get_json("demo", "note").unwrap(), Some(json!(42)));
        p.files.remove(ENVELOPE);
        assert!(packages::install(&p, &db).is_err());
        packages::uninstall_app(&db, "demo", false).unwrap();
        assert!(packages::install(&p, &db).is_err());
    }
}
