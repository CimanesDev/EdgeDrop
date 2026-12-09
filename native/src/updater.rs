//! Updates from GitHub releases. A release is installed only when its zip carries an ed25519
//! signature made with the release key; the public half is built into Fling below.

use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde::Serialize;
use std::io::Read;
use std::path::{Path, PathBuf};

const LATEST: &str = "https://api.github.com/repos/CimanesDev/Fling/releases/latest";
const DOWNLOADS: &str = "https://github.com/CimanesDev/Fling/releases/download/";
pub const PAGE: &str = "https://github.com/CimanesDev/Fling/releases/latest";
const ASSET: &str = "Fling-windows-x64.zip";
const MAX_ZIP: u64 = 200 * 1024 * 1024;
const PUBLIC_KEY: [u8; 32] = [
    254, 181, 62, 212, 241, 60, 217, 72, 43, 101, 115, 239, 218, 43, 155, 109, 161, 124, 208, 93,
    53, 248, 22, 216, 176, 135, 211, 50, 131, 88, 166, 19,
];

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Release {
    pub version: String,
    pub notes: String,
    /// False for releases made before signing: those are offered only as a download page.
    pub signed: bool,
    #[serde(skip)]
    zip: String,
    #[serde(skip)]
    signature: String,
}

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(concat!("Fling/", env!("CARGO_PKG_VERSION")))
        .https_only(true)
        .timeout(std::time::Duration::from_secs(120))
        .build()
        .map_err(|error| error.to_string())
}

fn version(raw: &str) -> Option<(u64, u64, u64)> {
    let mut parts = raw.trim().trim_start_matches('v').split('.').map(|part| part.parse::<u64>().ok());
    let found = (parts.next()??, parts.next()??, parts.next()??);
    parts.next().is_none().then_some(found)
}

pub fn newer(latest: &str, current: &str) -> bool {
    matches!((version(latest), version(current)), (Some(a), Some(b)) if a > b)
}

/// The latest release, when it is newer than this copy.
pub async fn check() -> Result<Option<Release>, String> {
    let info: serde_json::Value = client()?
        .get(LATEST)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .and_then(|response| response.error_for_status())
        .map_err(|error| error.to_string())?
        .json()
        .await
        .map_err(|error| error.to_string())?;
    let tag = info["tag_name"].as_str().unwrap_or_default();
    if !newer(tag, env!("CARGO_PKG_VERSION")) {
        return Ok(None);
    }
    let asset = |name: &str| {
        info["assets"].as_array().into_iter().flatten()
            .find(|asset| asset["name"].as_str() == Some(name))
            .and_then(|asset| asset["browser_download_url"].as_str())
            .filter(|url| url.starts_with(DOWNLOADS))
            .map(str::to_owned)
    };
    let zip = asset(ASSET).unwrap_or_default();
    let signature = asset(&format!("{ASSET}.sig")).unwrap_or_default();
    let notes: String = info["body"].as_str().unwrap_or_default().chars().take(2000).collect();
    Ok(Some(Release {
        version: tag.trim_start_matches('v').to_owned(),
        notes,
        signed: !zip.is_empty() && !signature.is_empty(),
        zip,
        signature,
    }))
}

async fn download(client: &reqwest::Client, url: &str, limit: u64) -> Result<Vec<u8>, String> {
    let mut response = client.get(url).send().await
        .and_then(|response| response.error_for_status())
        .map_err(|error| error.to_string())?;
    if response.content_length().is_some_and(|length| length > limit) {
        return Err("The update is larger than expected.".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| error.to_string())? {
        if bytes.len() as u64 + chunk.len() as u64 > limit {
            return Err("The update is larger than expected.".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

/// Checks the zip against the signature file, which holds the 64 signature bytes in base64.
pub fn verify(zip: &[u8], signature: &str, key: &[u8; 32]) -> Result<(), String> {
    use base64::Engine;
    let raw = base64::engine::general_purpose::STANDARD
        .decode(signature.trim())
        .map_err(|_| "The update's signature is unreadable.".to_string())?;
    let signature = Signature::from_slice(&raw).map_err(|_| "The update's signature is unreadable.".to_string())?;
    let key = VerifyingKey::from_bytes(key).map_err(|error| error.to_string())?;
    key.verify(zip, &signature).map_err(|_| "The update's signature does not match. It was not installed.".into())
}

fn program(zip: &[u8]) -> Result<Vec<u8>, String> {
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(zip)).map_err(|error| error.to_string())?;
    let mut file = archive.by_name("Fling.exe").map_err(|_| "The update has no Fling.exe.".to_string())?;
    let mut bytes = Vec::with_capacity(file.size() as usize);
    file.by_ref().take(MAX_ZIP).read_to_end(&mut bytes).map_err(|error| error.to_string())?;
    if bytes.len() < 1024 || !bytes.starts_with(b"MZ") {
        return Err("The update's Fling.exe is not a program.".into());
    }
    Ok(bytes)
}

pub fn old_copy(exe: &Path) -> PathBuf {
    exe.with_extension("exe.old")
}

/// Puts the new program where this one is. Windows lets a running exe be renamed but not
/// overwritten, so this copy moves aside and is deleted on the next start.
fn replace(exe: &Path, bytes: &[u8]) -> Result<(), String> {
    let staged = exe.with_extension("exe.new");
    std::fs::write(&staged, bytes).map_err(|_| {
        "Fling can't write next to itself. Download the update from the website instead.".to_string()
    })?;
    let old = old_copy(exe);
    let _ = std::fs::remove_file(&old);
    if let Err(error) = std::fs::rename(exe, &old) {
        let _ = std::fs::remove_file(&staged);
        return Err(format!("Fling couldn't move itself aside ({error})."));
    }
    if let Err(error) = std::fs::rename(&staged, exe) {
        let _ = std::fs::rename(&old, exe);
        let _ = std::fs::remove_file(&staged);
        return Err(format!("Fling couldn't put the update in place ({error})."));
    }
    Ok(())
}

/// Downloads, verifies and installs the release. Returns the path of the new program.
pub async fn install(release: &Release) -> Result<PathBuf, String> {
    if !release.signed {
        return Err("This release isn't signed, so Fling won't install it by itself.".into());
    }
    let client = client()?;
    let signature = download(&client, &release.signature, 4096).await?;
    let zip = download(&client, &release.zip, MAX_ZIP).await?;
    verify(&zip, &String::from_utf8_lossy(&signature), &PUBLIC_KEY)?;
    let bytes = program(&zip)?;
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    tokio::task::spawn_blocking({
        let exe = exe.clone();
        move || replace(&exe, &bytes)
    })
    .await
    .map_err(|error| error.to_string())??;
    note_installed_version(&exe, &release.version);
    Ok(exe)
}

/// When this copy came from the installer, keep the version in Windows' list of installed
/// apps current. A portable copy (anywhere else) leaves the registry alone.
fn note_installed_version(exe: &Path, version: &str) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let reg = |args: &[&str]| {
        std::process::Command::new("reg").args(args).creation_flags(CREATE_NO_WINDOW).output().ok()
    };
    let Some(out) = reg(&["query", r"HKCU\Software\CimanesDev\Fling", "/ve"]) else { return };
    let text = String::from_utf8_lossy(&out.stdout);
    let installed = text.lines().find_map(|line| line.split_once("REG_SZ").map(|(_, dir)| dir.trim().to_string()));
    let here = exe.parent().map(|dir| dir.to_string_lossy().to_lowercase());
    if installed.map(|dir| dir.trim_end_matches('\\').to_lowercase()) == here {
        let version = version.trim_start_matches('v');
        let key = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\Fling";
        reg(&["add", key, "/v", "DisplayVersion", "/t", "REG_SZ", "/d", version, "/f"]);
    }
}

/// Removes the copy an update left behind. It may still be running for a moment.
pub fn clean_up() {
    if let Ok(exe) = std::env::current_exe() {
        let old = old_copy(&exe);
        if old.exists() {
            std::thread::spawn(move || {
                for _ in 0..20 {
                    if std::fs::remove_file(&old).is_ok() || !old.exists() {
                        return;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(500));
                }
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    #[test]
    fn compares_versions() {
        assert!(newer("v0.7.0", "0.6.0"));
        assert!(newer("v1.0.0", "0.9.9"));
        assert!(!newer("v0.6.0", "0.6.0"));
        assert!(!newer("v0.5.9", "0.6.0"));
        assert!(!newer("nightly", "0.6.0"));
        assert!(!newer("v0.7.0-beta", "0.6.0"));
    }

    #[test]
    fn accepts_only_matching_signatures() {
        use base64::Engine;
        let key = SigningKey::from_bytes(&[7; 32]);
        let public = key.verifying_key().to_bytes();
        let zip = b"pretend this is a zip".to_vec();
        let good = base64::engine::general_purpose::STANDARD.encode(key.sign(&zip).to_bytes());
        assert!(verify(&zip, &good, &public).is_ok());
        assert!(verify(b"changed bytes", &good, &public).is_err());
        assert!(verify(&zip, &good, &PUBLIC_KEY).is_err());
        assert!(verify(&zip, "not base64!", &public).is_err());
    }

    #[test]
    fn accepts_signatures_made_by_the_release_workflow() {
        // Signed with the release key by `openssl pkeyutl -sign -rawin`, as the workflow does.
        let signature = "HWhtm3SCas7rEVImt8MaTMHADWljvcZSIum9gphnlgGEyw2n5nmcgKHq0xk38z4X8T9xihmEkMnTGma3PclFDA==";
        assert!(verify(b"Fling update signature check", signature, &PUBLIC_KEY).is_ok());
    }

    #[test]
    fn swaps_the_program_and_keeps_the_old_copy() {
        let folder = std::env::temp_dir().join(format!("fling-update-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&folder).unwrap();
        let exe = folder.join("Fling.exe");
        std::fs::write(&exe, b"old").unwrap();
        replace(&exe, b"new").unwrap();
        assert_eq!(std::fs::read(&exe).unwrap(), b"new");
        assert_eq!(std::fs::read(old_copy(&exe)).unwrap(), b"old");
        std::fs::remove_dir_all(folder).unwrap();
    }
}
