//! Markdown import from the main window's one-shot drag-and-drop grant.
use crate::safe_files;
use serde::Serialize;
use base64::Engine;
use std::path::PathBuf;

#[derive(Serialize)]
pub struct Note {
    parts: Vec<String>,
    body: String,
    #[serde(skip_serializing_if="Option::is_none")]
    binary: Option<String>,
    created: Option<u64>,
    modified: Option<u64>,
}

fn decode(data: Vec<u8>) -> Option<String> {
    let order = match data.get(..2) {
        Some([0xff, 0xfe]) => u16::from_le_bytes,
        Some([0xfe, 0xff]) => u16::from_be_bytes,
        _ => return String::from_utf8(data).ok(),
    };
    if data.len() % 2 != 0 { return None; }
    let units = data[2..].chunks_exact(2).map(|p| order([p[0],p[1]])).collect::<Vec<_>>();
    String::from_utf16(&units).ok()
}

pub fn read(paths: Vec<PathBuf>) -> Result<Vec<Note>,String> {
    let mut notes = Vec::new();
    let mut remaining = 64 * 1024 * 1024;
    let mut count = paths.len();
    let limit = "Выберите до 4000 файлов и папок, до 64 МБ текста";
    if count > 4000 { return Err(limit.into()); }
    let mut stack: Vec<_> = paths.into_iter().rev().map(|p| (p, Vec::<String>::new())).collect();
    while let Some((path,mut parts)) = stack.pop() {
        let name = path.file_name().and_then(|n| n.to_str()).ok_or("Недопустимое имя файла")?;
        if name.starts_with('.') { continue; }
        if name.contains('\\') || parts.len()>64 { return Err("Недопустимый путь к заметке".into()); }
        let info = std::fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if info.is_symlink() { continue; }
        parts.push(name.to_owned());
        if info.is_dir() {
            let _directory = safe_files::open(&path,true).map_err(|e| e.to_string())?;
            let mut children = Vec::new();
            for entry in std::fs::read_dir(&path).map_err(|e| e.to_string())? {
                count += 1;
                if count > 4000 { return Err(limit.into()); }
                children.push(entry.map_err(|e| e.to_string())?.path());
            }
            children.sort();
            stack.extend(children.into_iter().rev().map(|p| (p, parts.clone())));
        } else if info.is_file() {
            let ext = path.extension().and_then(|s| s.to_str()).unwrap_or_default();
            let ext = ext.to_ascii_lowercase();
            let text = matches!(ext.as_str(),"md"|"markdown"|"txt");
            if !text && (parts.len()==1 || !matches!(ext.as_str(),"jpg"|"jpeg"|"png"|"webp"|"gif"|"avif"|"svg"|"pdf"|"xlsx"|"mp3"|"mp4"|"wav"|"ogg"|"epub"|"fb2"|"mobi"|"docx")) { continue; }
            let file = safe_files::open(&path,false).map_err(|e| e.to_string())?;
            let bytes = safe_files::bounded_read(file, remaining)?;
            remaining -= bytes.len() as u64;
            let stamp = |t:std::io::Result<std::time::SystemTime>| t.ok()?.duration_since(std::time::UNIX_EPOCH).ok().map(|d|d.as_millis() as u64);
            let (body,binary) = if text {
                (decode(bytes).ok_or_else(|| format!("Сохраните «{name}» в UTF-8"))?,None)
            } else {
                (String::new(),Some(base64::engine::general_purpose::STANDARD.encode(bytes)))
            };
            notes.push(Note {parts,body,binary,created:stamp(info.created()),modified:stamp(info.modified())});
        }
    }
    Ok(notes)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn relative_markdown_only() {
        let dir = std::env::temp_dir().join(format!("hub-notes-{}",std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        std::fs::create_dir(dir.join("Курс")).unwrap();
        std::fs::create_dir(dir.join(".obsidian")).unwrap();
        std::fs::write(dir.join(".obsidian/a.md"),"hidden").unwrap();
        std::fs::write(dir.join("Курс/Лекция.MD"),"Текст").unwrap();
        std::fs::write(dir.join("Фото.png"),"image").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(dir.join("Курс"),dir.join("link")).unwrap();
        let result=read(vec![dir.clone()]).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(result.len(),2);
        assert_eq!(result[1].binary.as_deref(),Some("aW1hZ2U="));
        assert_eq!(result[0].parts.len(),3);
        assert_eq!(&result[0].parts[1..],["Курс","Лекция.MD"]);
        assert_eq!(result[0].body,"Текст");
        assert_eq!(decode(vec![0xff,0xfe,0x10,0x04]).as_deref(),Some("А"));
    }
}
