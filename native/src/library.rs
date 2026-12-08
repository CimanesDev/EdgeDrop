//! Read-only access to files in the save folder, so received files can be previewed in the app.
use crate::storage::valid_name;
use serde::Serialize;
use std::{
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

const MAX_ENTRIES: usize = 400;
const READ_LIMIT: u64 = 100 * 1024 * 1024;
const THUMB_LIMIT: u64 = 40 * 1024 * 1024;

#[derive(Serialize)]
pub struct Entry {
    name: String,
    size: u64,
    modified: u64,
    folder: bool,
}

fn error(message: &str) -> io::Error {
    io::Error::other(message)
}

/// Resolve a bare file name inside `folder`, refusing paths, hidden files, links and folders.
pub fn resolve(folder: &Path, name: &str) -> io::Result<PathBuf> {
    if !valid_name(name) || name.starts_with('.') {
        return Err(error("That file is not in your save folder."));
    }
    let path = folder.join(name);
    let metadata = fs::symlink_metadata(&path)?;
    if !metadata.is_file() {
        return Err(error("That file is not in your save folder."));
    }
    Ok(path)
}

pub fn list(folder: &Path) -> io::Result<Vec<Entry>> {
    let reader = match fs::read_dir(folder) {
        Ok(reader) => reader,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let mut entries: Vec<Entry> = reader
        .filter_map(Result::ok)
        .filter_map(|item| {
            let name = item.file_name().into_string().ok()?;
            if name.starts_with('.') || !valid_name(&name) {
                return None;
            }
            let metadata = item.metadata().ok()?;
            if !(metadata.is_file() || metadata.is_dir()) || item.file_type().ok()?.is_symlink() {
                return None;
            }
            let modified = metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|time| time.as_millis() as u64)
                .unwrap_or_default();
            let folder = metadata.is_dir();
            Some(Entry { name, size: if folder { 0 } else { metadata.len() }, modified, folder })
        })
        .collect();
    entries.sort_by(|a, b| b.modified.cmp(&a.modified).then_with(|| a.name.cmp(&b.name)));
    entries.truncate(MAX_ENTRIES);
    Ok(entries)
}

/// Resolve a bare folder name inside `folder`, refusing paths, hidden folders and links.
pub fn resolve_folder(folder: &Path, name: &str) -> io::Result<PathBuf> {
    if !valid_name(name) || name.starts_with('.') {
        return Err(error("That folder is not in your save folder."));
    }
    let path = folder.join(name);
    if !fs::symlink_metadata(&path)?.is_dir() {
        return Err(error("That folder is not in your save folder."));
    }
    Ok(path)
}

/// Read up to `limit` bytes of a file for an in-app preview.
pub fn read(path: &Path, limit: Option<u64>) -> io::Result<Vec<u8>> {
    let file = File::open(path)?;
    let size = file.metadata()?.len();
    let limit = limit.unwrap_or(READ_LIMIT).min(READ_LIMIT);
    if limit == READ_LIMIT && size > READ_LIMIT {
        return Err(error("This file is too large to preview."));
    }
    let mut bytes = Vec::with_capacity(size.min(limit) as usize);
    file.take(limit).read_to_end(&mut bytes)?;
    Ok(bytes)
}

pub fn thumbnail_source(path: &Path) -> Option<Vec<u8>> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    if !matches!(extension.as_str(), "png" | "jpg" | "jpeg" | "webp") {
        return None;
    }
    if fs::metadata(path).ok()?.len() > THUMB_LIMIT {
        return None;
    }
    fs::read(path).ok()
}

/// Types that run code when opened. These are only ever shown in Explorer, never launched.
pub fn launchable(name: &str) -> bool {
    let extension = Path::new(name)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    !matches!(
        extension.as_str(),
        "" | "exe" | "com" | "bat" | "cmd" | "msi" | "msix" | "msp" | "appx" | "appxbundle"
            | "ps1" | "psm1" | "psd1" | "vbs" | "vbe" | "js" | "jse" | "wsf" | "wsh" | "hta"
            | "scr" | "pif" | "cpl" | "lnk" | "url" | "reg" | "jar" | "dll" | "sys" | "inf"
            | "application" | "appref-ms" | "gadget" | "msc" | "scf" | "iso" | "img" | "vhd"
            | "vhdx" | "chm" | "settingcontent-ms" | "library-ms" | "search-ms" | "xll"
            | "xlam" | "ppam" | "docm" | "xlsm" | "pptm" | "sh" | "py" | "pyw" | "rb" | "pl"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_files_and_folders_and_resolves_plain_files() {
        let dir = std::env::temp_dir().join(format!("fling-lib-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("photo.png"), b"x").unwrap();
        fs::write(dir.join(".hidden.partial"), b"x").unwrap();
        fs::create_dir(dir.join("folder")).unwrap();
        let mut names: Vec<_> = list(&dir).unwrap().into_iter().map(|e| (e.name, e.folder)).collect();
        names.sort();
        assert_eq!(names, [("folder".to_string(), true), ("photo.png".to_string(), false)]);
        assert!(resolve_folder(&dir, "folder").is_ok() && resolve_folder(&dir, "photo.png").is_err());
        assert!(resolve_folder(&dir, "..").is_err());
        assert!(resolve(&dir, "photo.png").is_ok());
        for bad in ["../photo.png", ".hidden.partial", "folder", "missing.txt", r"a\b"] {
            assert!(resolve(&dir, bad).is_err(), "{bad}");
        }
        assert_eq!(read(&dir.join("photo.png"), Some(0)).unwrap(), b"");
        assert!(launchable("notes.pdf") && !launchable("setup.EXE") && !launchable("README"));
        fs::remove_dir_all(&dir).unwrap();
    }
}
