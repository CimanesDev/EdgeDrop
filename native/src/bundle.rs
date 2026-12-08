//! Folders travel as one zip: packed on the sending PC, unpacked into a new folder on the other.
use crate::storage::valid_name;
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

const MAX_ENTRIES: usize = 5000;
/// Largest folder Fling packs, before compression.
const PACK_LIMIT: u64 = 400 * 1024 * 1024;
/// Largest total Fling unpacks, so a tiny archive cannot fill the disk.
const UNPACK_LIMIT: u64 = 1024 * 1024 * 1024;

fn error(message: &str) -> io::Error {
    io::Error::other(message)
}

fn walk(root: &Path, dir: &Path, out: &mut Vec<(PathBuf, bool)>, total: &mut u64) -> io::Result<()> {
    let mut entries: Vec<_> = fs::read_dir(dir)?.collect::<Result<_, _>>()?;
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let kind = entry.file_type()?;
        // Links and junctions could point anywhere on the PC: leave them out.
        if kind.is_symlink() {
            continue;
        }
        let path = entry.path();
        let relative = path.strip_prefix(root).map_err(|_| error("Bad folder entry."))?.to_path_buf();
        if out.len() >= MAX_ENTRIES {
            return Err(error("That folder has too many files. Zip it yourself or send part of it."));
        }
        if kind.is_dir() {
            out.push((relative, true));
            walk(root, &path, out, total)?;
        } else if kind.is_file() {
            *total += entry.metadata()?.len();
            if *total > PACK_LIMIT {
                return Err(error("That folder is too big to send. Folders can be up to 100 MB once zipped."));
            }
            out.push((relative, false));
        }
    }
    Ok(())
}

fn entry_name(relative: &Path) -> String {
    relative
        .components()
        .filter_map(|part| match part {
            Component::Normal(name) => Some(name.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// Zips `folder` into `temp/<folder name>.zip` and returns that path.
pub fn pack(folder: &Path, temp: &Path) -> io::Result<PathBuf> {
    let name = folder
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| valid_name(&format!("{name}.zip")))
        .ok_or_else(|| error("Choose a folder with a supported name."))?;
    let mut entries = Vec::new();
    let mut total = 0;
    walk(folder, folder, &mut entries, &mut total)?;
    fs::create_dir_all(temp)?;
    let target = temp.join(format!("{name}.zip"));
    let mut writer = ZipWriter::new(File::create(&target)?);
    let options = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .large_file(false);
    let mut buffer = vec![0; 64 * 1024];
    for (relative, is_dir) in entries {
        let entry = entry_name(&relative);
        if is_dir {
            writer.add_directory(format!("{entry}/"), options).map_err(io::Error::other)?;
            continue;
        }
        writer.start_file(entry, options).map_err(io::Error::other)?;
        let mut file = File::open(folder.join(&relative))?;
        loop {
            let read = file.read(&mut buffer)?;
            if read == 0 {
                break;
            }
            writer.write_all(&buffer[..read])?;
        }
    }
    writer.finish().map_err(io::Error::other)?;
    Ok(target)
}

#[cfg(windows)]
fn mark(path: &Path) {
    let mut stream = path.as_os_str().to_os_string();
    stream.push(":Zone.Identifier");
    let _ = fs::write(stream, "[ZoneTransfer]\r\nZoneId=3\r\n");
}
#[cfg(not(windows))]
fn mark(_: &Path) {}

/// A safe relative path for an archive entry, or None to skip it.
fn safe_path(raw: &str) -> Option<PathBuf> {
    let mut path = PathBuf::new();
    for part in raw.split(['/', '\\']) {
        if part.is_empty() {
            continue;
        }
        if part == "." || part == ".." || !valid_name(part) {
            return None;
        }
        path.push(part);
    }
    (!path.as_os_str().is_empty()).then_some(path)
}

/// Unpacks a received folder zip into a new folder beside it, removes the zip and returns
/// the new folder's name.
pub fn unpack(archive: &Path) -> io::Result<String> {
    let parent = archive.parent().ok_or_else(|| error("Missing folder."))?;
    let stem = archive
        .file_stem()
        .and_then(|stem| stem.to_str())
        .filter(|stem| valid_name(stem))
        .ok_or_else(|| error("Unsupported folder name."))?
        .to_string();
    let mut zip = ZipArchive::new(File::open(archive)?).map_err(|_| error("The folder arrived damaged."))?;
    if zip.len() > MAX_ENTRIES {
        return Err(error("That folder has too many files."));
    }
    let (target, name) = (0..1000)
        .map(|index| if index == 0 { stem.clone() } else { format!("{stem} ({index})") })
        .find_map(|name| {
            let path = parent.join(&name);
            fs::create_dir(&path).ok().map(|_| (path, name))
        })
        .ok_or_else(|| error("Too many folders with this name."))?;
    let result = (|| -> io::Result<()> {
        let mut written = 0u64;
        let mut buffer = vec![0; 64 * 1024];
        for index in 0..zip.len() {
            let mut entry = zip.by_index(index).map_err(|_| error("The folder arrived damaged."))?;
            let Some(relative) = safe_path(entry.name()) else { continue };
            let path = target.join(&relative);
            if entry.is_dir() {
                fs::create_dir_all(&path)?;
                continue;
            }
            if let Some(dir) = path.parent() {
                fs::create_dir_all(dir)?;
            }
            let mut out = fs::OpenOptions::new().write(true).create_new(true).open(&path)?;
            loop {
                let read = entry.read(&mut buffer)?;
                if read == 0 {
                    break;
                }
                written += read as u64;
                if written > UNPACK_LIMIT {
                    return Err(error("That folder unpacks to more than 1 GB, so Fling kept it zipped."));
                }
                out.write_all(&buffer[..read])?;
            }
            drop(out);
            mark(&path);
        }
        Ok(())
    })();
    match result {
        Ok(()) => {
            let _ = fs::remove_file(archive);
            Ok(name)
        }
        Err(problem) => {
            let _ = fs::remove_dir_all(&target);
            Err(problem)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packs_and_unpacks_a_folder_without_escaping() {
        let root = std::env::temp_dir().join(format!("fling-bundle-{}", uuid::Uuid::new_v4()));
        let source = root.join("Project");
        fs::create_dir_all(source.join("notes")).unwrap();
        fs::write(source.join("a.txt"), b"alpha").unwrap();
        fs::write(source.join("notes").join("b.md"), b"beta").unwrap();
        let zip = pack(&source, &root.join("out")).unwrap();
        let received = root.join("received");
        fs::create_dir_all(&received).unwrap();
        let copy = received.join("Project.zip");
        fs::copy(&zip, &copy).unwrap();
        let name = unpack(&copy).unwrap();
        assert_eq!(name, "Project");
        assert_eq!(fs::read(received.join("Project").join("notes").join("b.md")).unwrap(), b"beta");
        assert!(!copy.exists());
        assert!(safe_path("../evil.txt").is_none());
        assert!(safe_path("a/../../b").is_none());
        assert!(safe_path("C:/Windows/x").is_none());
        assert_eq!(safe_path("a/b.txt"), Some(PathBuf::from("a").join("b.txt")));
        fs::remove_dir_all(root).unwrap();
    }
}
