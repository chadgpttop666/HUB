//! Последовательная выгрузка вложений Базы знаний без сборки файла в WebView.
use crate::store::{Store, LOCKED};
use serde_json::Value;
use std::io::{self, Read};
use zeroize::Zeroizing;

pub(crate) const CHUNK: u64 = 4 * 1024 * 1024;

pub(crate) fn layout(base: &str, value: &Value) -> Result<(String, u64), String> {
    let size = value["size"].as_u64().filter(|&size| size <= 32 * CHUNK);
    let size = size
        .filter(|size| {
            value["base"] == base && value["count"].as_u64() == Some(size.div_ceil(CHUNK))
        })
        .ok_or_else(|| format!("Некорректное описание вложения Базы знаний: {base}"))?;
    let directory = if let Some(revision) = value.get("chunkRevision") {
        let revision = revision
            .as_str()
            .filter(|id| id.len() == 36 && id.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-'))
            .ok_or_else(|| format!("Некорректная версия вложения Базы знаний: {base}"))?;
        format!("{base}/revisions/{revision}")
    } else {
        format!("{base}/chunks")
    };
    Ok((directory, size))
}

pub(crate) struct Attachment<'a> {
    store: &'a Store,
    session: u64,
    directory: String,
    meta: String,
    record: &'a Value,
    size: u64,
    position: u64,
    piece: Zeroizing<Vec<u8>>,
}

impl<'a> Attachment<'a> {
    pub fn open(store: &'a Store, session: u64, record: &'a Value) -> Result<Self, String> {
        let base = record["base"]
            .as_str()
            .filter(|s| s.starts_with("attachments/") && s.split('/').count() == 3)
            .ok_or("Недопустимый путь вложения")?;
        let (directory, size) = layout(base, record)?;
        let reader = Self {
            store,
            session,
            directory,
            meta: format!("{base}/meta"),
            record,
            size,
            position: 0,
            piece: Zeroizing::default(),
        };
        reader.check()?;
        Ok(reader)
    }
    fn check(&self) -> Result<(), String> {
        if self.store.session() != self.session {
            return Err(LOCKED.into());
        }
        if self.store.get_json("knowledge", &self.meta)?.as_ref() != Some(self.record) {
            return Err("Вложение изменилось. Откройте его заново.".into());
        }
        Ok(())
    }
    fn next_piece(&mut self) -> Result<(), String> {
        let _lock = self.store.mutation_guard();
        self.check()?;
        let key = format!("{}/{}", self.directory, self.position / CHUNK);
        let expected = (self.size - self.position).min(CHUNK);
        let meta = self
            .store
            .stat("knowledge", &key)?
            .ok_or("Вложение ещё не получено")?;
        if meta.kind != "blob" || meta.size != expected {
            return Err("Размер вложения изменился".into());
        }
        self.piece = Zeroizing::default();
        let data = self
            .store
            .get_blob("knowledge", &key)?
            .ok_or("Вложение ещё не получено")?;
        if data.len() as u64 != expected {
            return Err("Размер вложения изменился".into());
        }
        self.piece = Zeroizing::new(data);
        Ok(())
    }
}

impl Read for Attachment<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        if self.store.session() != self.session {
            return Err(io::Error::other(LOCKED));
        }
        if self.position == self.size {
            self.check().map_err(io::Error::other)?;
            return Ok(0);
        }
        let offset = (self.position % CHUNK) as usize;
        if offset == 0 {
            self.next_piece().map_err(io::Error::other)?;
        }
        let n = buf.len().min(self.piece.len() - offset);
        buf[..n].copy_from_slice(&self.piece[offset..offset + n]);
        self.position += n as u64;
        Ok(n)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::DataKey;
    use serde_json::json;

    #[test]
    fn streams_revision_one_piece_at_a_time_and_checks_session() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store::new(temp.path().join("data"));
        store.set_key(Some(DataKey::random()));
        let base = "attachments/note/file";
        let record = json!({"base":base,"count":2,"size":CHUNK+3,"chunkRevision":"00000000-0000-0000-0000-000000000001"});
        let (dir, _) = layout(base, &record).unwrap();
        store
            .set_json("knowledge", &format!("{base}/meta"), &record)
            .unwrap();
        store
            .set_blob(
                "knowledge",
                &format!("{dir}/0"),
                "",
                &vec![1; CHUNK as usize],
            )
            .unwrap();
        let mut reader = Attachment::open(&store, store.session(), &record).unwrap();
        assert_eq!(
            io::copy(&mut (&mut reader).take(CHUNK), &mut io::sink()).unwrap(),
            CHUNK
        );
        assert!(reader.read(&mut [0; 8]).is_err());
        store
            .set_blob("knowledge", &format!("{dir}/1"), "", b"end")
            .unwrap();
        let mut tail = Vec::new();
        reader.read_to_end(&mut tail).unwrap();
        assert_eq!(tail, b"end");
        assert_eq!(reader.piece.len(), 3);
        store.set_key(None);
        assert!(reader.read(&mut [0]).is_err());
    }
}
