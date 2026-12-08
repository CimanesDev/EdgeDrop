//! Reads what the user copied, so it can be sent: text, or an image such as a screenshot.
use std::io::Cursor;
use windows::{
    core::PCWSTR,
    Win32::{
        Foundation::{HANDLE, HGLOBAL},
        System::{
            DataExchange::{CloseClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard, RegisterClipboardFormatW},
            Memory::{GlobalLock, GlobalSize, GlobalUnlock},
            Ole::{CF_DIB, CF_UNICODETEXT},
        },
    },
};

/// Most text Fling sends in one message.
pub const MAX_TEXT: usize = 10_000;
const MAX_IMAGE: usize = 60 * 1024 * 1024;

pub struct Copied {
    pub text: Option<String>,
    /// PNG bytes.
    pub image: Option<Vec<u8>>,
}

unsafe fn bytes(handle: HANDLE, limit: usize) -> Option<Vec<u8>> {
    let global = HGLOBAL(handle.0);
    let pointer = GlobalLock(global) as *const u8;
    if pointer.is_null() {
        return None;
    }
    let size = GlobalSize(global);
    let result = (size <= limit).then(|| std::slice::from_raw_parts(pointer, size).to_vec());
    let _ = GlobalUnlock(global);
    result
}

unsafe fn format(name: &str) -> u32 {
    let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    RegisterClipboardFormatW(PCWSTR(wide.as_ptr()))
}

/// A device-independent bitmap, made into a BMP file and re-encoded as PNG.
fn dib_to_png(dib: &[u8]) -> Option<Vec<u8>> {
    if dib.len() < 40 {
        return None;
    }
    let header = u32::from_le_bytes(dib[0..4].try_into().ok()?) as usize;
    let bits = u16::from_le_bytes(dib[14..16].try_into().ok()?) as usize;
    let compression = u32::from_le_bytes(dib[16..20].try_into().ok()?);
    let used = u32::from_le_bytes(dib[32..36].try_into().ok()?) as usize;
    let masks = if compression == 3 && header == 40 { 12 } else { 0 };
    let colors = if bits <= 8 && used == 0 { 1 << bits } else { used };
    let palette = colors * 4;
    let offset = 14 + header + masks + palette;
    let mut file = Vec::with_capacity(dib.len() + 14);
    file.extend_from_slice(b"BM");
    file.extend_from_slice(&((dib.len() + 14) as u32).to_le_bytes());
    file.extend_from_slice(&[0; 4]);
    file.extend_from_slice(&(offset as u32).to_le_bytes());
    file.extend_from_slice(dib);
    let image = image::load_from_memory_with_format(&file, image::ImageFormat::Bmp).ok()?;
    // 32-bit clipboard bitmaps often carry an empty alpha channel: show them opaque.
    let image = if bits == 32 && image.to_rgba8().pixels().all(|p| p.0[3] == 0) {
        image::DynamicImage::ImageRgb8(image.to_rgb8())
    } else {
        image
    };
    let mut png = Vec::new();
    image.write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png).ok()?;
    Some(png)
}

pub fn read() -> Copied {
    let mut copied = Copied { text: None, image: None };
    unsafe {
        let mut open = false;
        for _ in 0..10 {
            if OpenClipboard(None).is_ok() {
                open = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        if !open {
            return copied;
        }
        let png = format("PNG");
        if IsClipboardFormatAvailable(png).is_ok() {
            if let Ok(handle) = GetClipboardData(png) {
                copied.image = bytes(handle, MAX_IMAGE).filter(|data| data.starts_with(b"\\x89PNG"));
            }
        }
        if copied.image.is_none() && IsClipboardFormatAvailable(CF_DIB.0 as u32).is_ok() {
            if let Ok(handle) = GetClipboardData(CF_DIB.0 as u32) {
                copied.image = bytes(handle, MAX_IMAGE).as_deref().and_then(dib_to_png);
            }
        }
        if IsClipboardFormatAvailable(CF_UNICODETEXT.0 as u32).is_ok() {
            if let Ok(handle) = GetClipboardData(CF_UNICODETEXT.0 as u32) {
                if let Some(raw) = bytes(handle, 4 * 1024 * 1024) {
                    let units: Vec<u16> = raw.chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect();
                    let end = units.iter().position(|&unit| unit == 0).unwrap_or(units.len());
                    let text = String::from_utf16_lossy(&units[..end]);
                    if !text.trim().is_empty() {
                        copied.text = Some(text.chars().take(MAX_TEXT).collect());
                    }
                }
            }
        }
        let _ = CloseClipboard();
    }
    copied
}
