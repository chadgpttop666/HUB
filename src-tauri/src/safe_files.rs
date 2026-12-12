//! Открытие файлов пакетов и локальных ресурсов без переходов по ссылкам.
use std::fs::File;
use std::io::{self, Read};
use std::path::{Component, Path};

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, "ссылки, специальные файлы и небезопасные пути не поддерживаются")
}

pub fn open(path: &Path, directory: bool) -> io::Result<File> {
    let file = open_path(path, directory)?;
    let meta = file.metadata()?;
    if (directory && !meta.is_dir()) || (!directory && !meta.is_file()) { return Err(invalid()); }
    Ok(file)
}

#[cfg(unix)]
fn open_path(path: &Path, directory: bool) -> io::Result<File> {
    let parent = File::open(if path.is_absolute() { "/" } else { "." })?;
    open_below(parent, path, directory)
}

#[cfg(unix)]
fn open_below(mut parent: File, path: &Path, directory: bool) -> io::Result<File> {
    use rustix::fs::{openat, Mode, OFlags};
    let mut parts = path.components().filter(|c| !matches!(c, Component::RootDir | Component::CurDir)).peekable();
    while let Some(part) = parts.next() {
        let Component::Normal(name) = part else { return Err(invalid()); };
        let mut flags = OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK;
        if directory || parts.peek().is_some() { flags |= OFlags::DIRECTORY; }
        parent = File::from(openat(&parent, name, flags, Mode::empty())?);
    }
    Ok(parent)
}

#[cfg(windows)]
fn open_path(path: &Path, directory: bool) -> io::Result<File> {
    use std::fs::OpenOptions;
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use std::path::PathBuf;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x02000000;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x00200000;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    let absolute = std::path::absolute(path)?;
    let mut prefix = PathBuf::new();
    let mut held = Vec::new();
    let mut parts = absolute.components().peekable();
    while let Some(part) = parts.next() {
        prefix.push(part.as_os_str());
        match part {
            Component::Prefix(_) | Component::RootDir => continue,
            Component::Normal(_) => {}
            _ => return Err(invalid()),
        }
        let file = OpenOptions::new().read(true)
            // Без FILE_SHARE_DELETE предки остаются на месте до открытия конечного файла.
            .share_mode(3).custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&prefix)?;
        let meta = file.metadata()?;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 { return Err(invalid()); }
        if parts.peek().is_none() {
            if directory != meta.is_dir() { return Err(invalid()); }
            return Ok(file);
        }
        if !meta.is_dir() { return Err(invalid()); }
        held.push(file);
    }
    Err(invalid())
}

pub fn bounded_read(mut reader: impl io::Read, budget: u64) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    reader.by_ref().take(budget + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > budget { return Err("Превышен допустимый размер данных".into()); }
    Ok(bytes)
}

// Android grants traversal through system-owned parents of the app cache,
// but opening those parents for reading fails. Anchor at the private cache instead.
#[cfg(target_os = "android")]
pub fn open_cached(cache: &Path, relative: &Path) -> io::Result<File> {
    if relative.as_os_str().is_empty() || relative.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err(invalid());
    }
    let file = open_below(File::open(cache)?, relative, false)?;
    if !file.metadata()?.is_file() { return Err(invalid()); }
    Ok(file)
}
