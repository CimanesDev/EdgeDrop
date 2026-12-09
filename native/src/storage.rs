use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};

pub const CHUNK: usize = 32 * 1024;
const LIMIT: u64 = 100 * 1024 * 1024;

pub fn valid_name(name: &str) -> bool {
    if name.is_empty()
        || name.encode_utf16().count() > 160
        || name.starts_with([' ', '.'])
        || name.ends_with([' ', '.'])
        || name.chars().any(|c| {
            c.is_control()
                || "<>:\"/\\|?*".contains(c)
                || matches!(c, '\u{061c}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')
        })
    {
        return false;
    }
    let base = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_uppercase();
    if matches!(
        base.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) {
        return false;
    }
    !["COM", "LPT"].iter().any(|prefix| {
        base.strip_prefix(prefix).is_some_and(|n| {
            ["1", "2", "3", "4", "5", "6", "7", "8", "9", "¹", "²", "³"].contains(&n)
        })
    })
}

fn error(message: &str) -> io::Error {
    io::Error::other(message)
}

#[derive(Clone, Serialize)]
pub struct Offer {
    pub name: String,
    pub size: u64,
}

pub struct Source {
    file: File,
    remaining: u64,
    size: u64,
    hash: Sha256,
    previewable: bool,
}

impl Source {
    pub fn open(path: &Path) -> io::Result<(Self, Offer)> {
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .filter(|name| valid_name(name))
            .ok_or_else(|| error("Choose a local file with a supported name."))?;
        let metadata = fs::symlink_metadata(path)?;
        if !metadata.is_file() || metadata.len() > LIMIT {
            return Err(error("Choose a regular local file up to 100 MiB."));
        }
        let file = File::open(path)?;
        let metadata = file.metadata()?;
        if !metadata.is_file() || metadata.len() > LIMIT {
            return Err(error("Choose a regular local file up to 100 MiB."));
        }
        let size = metadata.len();
        Ok((
            Self {
                file,
                remaining: size,
                size,
                hash: Sha256::new(),
                previewable: size <= 4 * 1024 * 1024
                    && path
                        .extension()
                        .and_then(|ext| ext.to_str())
                        .is_some_and(|ext| {
                            matches!(
                                ext.to_ascii_lowercase().as_str(),
                                "png" | "jpeg" | "jpg" | "webp"
                            )
                        }),
            },
            Offer {
                name: name.into(),
                size,
            },
        ))
    }

    pub fn preview_data(&mut self) -> Option<Vec<u8>> {
        if !self.previewable || self.remaining != self.size {
            return None;
        }
        let mut bytes = vec![0; self.size as usize];
        let result = self.file.read_exact(&mut bytes);
        self.file.seek(SeekFrom::Start(0)).ok()?;
        result.ok()?;
        Some(bytes)
    }

    pub fn read(&mut self) -> io::Result<Vec<u8>> {
        if self.remaining == 0 {
            if self.file.metadata()?.len() != self.size {
                return Err(error("The source file changed during transfer."));
            }
            let digest = format!("{:x}", self.hash.clone().finalize());
            let mut payload = vec![0];
            payload.extend(digest.bytes());
            return Ok(payload);
        }
        let length = (self.remaining as usize).min(CHUNK);
        let mut payload = vec![1; length + 1];
        self.file.read_exact(&mut payload[1..])?;
        self.hash.update(&payload[1..]);
        self.remaining -= length as u64;
        Ok(payload)
    }
}

pub struct Incoming {
    file: Option<File>,
    temp: PathBuf,
    offer: Offer,
    offset: u64,
    hash: Sha256,
}

impl Incoming {
    pub fn create(folder: &Path, name: String, size: u64) -> io::Result<Self> {
        if !valid_name(&name) || size > LIMIT {
            return Err(error("Unsupported filename or file size."));
        }
        fs::create_dir_all(folder)?;
        let temp = folder.join(format!(".{}.partial", uuid::Uuid::new_v4()));
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)?;
        Ok(Self {
            file: Some(file),
            temp,
            offer: Offer { name, size },
            offset: 0,
            hash: Sha256::new(),
        })
    }

    pub fn write(&mut self, data: &[u8]) -> io::Result<u64> {
        if data.is_empty()
            || data.len() > CHUNK
            || self.offset + data.len() as u64 > self.offer.size
        {
            return Err(error("Unexpected file data."));
        }
        self.file
            .as_mut()
            .ok_or_else(|| error("File closed."))?
            .write_all(data)?;
        self.hash.update(data);
        self.offset += data.len() as u64;
        Ok(self.offset)
    }

    /// SHA-256 of what was written so far, for callers that check integrity another way.
    pub fn digest(&self) -> String {
        format!("{:x}", self.hash.clone().finalize())
    }

    pub fn finish(mut self, digest: &str) -> io::Result<PathBuf> {
        if self.offset != self.offer.size || format!("{:x}", self.hash.clone().finalize()) != digest
        {
            return Err(error("File verification failed."));
        }
        if let Some(file) = self.file.take() {
            file.sync_all()?;
        }
        #[cfg(windows)]
        {
            let mut stream = self.temp.as_os_str().to_os_string();
            stream.push(":Zone.Identifier");
            fs::write(stream, "[ZoneTransfer]\r\nZoneId=3\r\n")?;
        }
        let name = Path::new(&self.offer.name);
        let folder = self
            .temp
            .parent()
            .ok_or_else(|| error("Missing download directory."))?;
        let stem = name
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(&self.offer.name);
        let extension = name
            .extension()
            .and_then(|s| s.to_str())
            .map(|s| format!(".{s}"))
            .unwrap_or_default();
        for index in 0..1000 {
            let final_path = if index == 0 {
                folder.join(name)
            } else {
                folder.join(format!("{stem} ({index}){extension}"))
            };
            match fs::hard_link(&self.temp, &final_path) {
                Ok(()) => return Ok(final_path),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error),
            }
        }
        Err(error("Too many files with this name."))
    }
}

impl Drop for Incoming {
    fn drop(&mut self) {
        self.file.take();
        let _ = fs::remove_file(&self.temp);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_names_and_verifies_publication() {
        for name in [
            "../x",
            "aux.txt",
            "file:stream",
            "LPT¹",
            "bad\u{202e}.txt",
            "ends.",
        ] {
            assert!(!valid_name(name));
        }
        let dir = std::env::temp_dir().join(format!("edgedrop-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("notes.txt"), b"original").unwrap();
        let mut receive = Incoming::create(&dir, "notes.txt".into(), 3).unwrap();
        receive.write(b"new").unwrap();
        let saved = receive
            .finish(&format!("{:x}", Sha256::digest(b"new")))
            .unwrap();
        assert_eq!(saved, dir.join("notes (1).txt"));
        assert_eq!(fs::read(saved).unwrap(), b"new");
        assert_eq!(fs::read(dir.join("notes.txt")).unwrap(), b"original");
        assert!(Incoming::create(&dir, "other.txt".into(), 1)
            .unwrap()
            .finish("invalid")
            .is_err());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        fs::remove_dir_all(&dir).unwrap();
    }
}
