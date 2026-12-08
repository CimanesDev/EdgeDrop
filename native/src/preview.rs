use base64::{engine::general_purpose::STANDARD, Engine};
use image::{codecs::jpeg::JpegEncoder, ImageFormat, ImageReader, Limits};
use std::io::Cursor;

pub fn thumbnail(bytes: Vec<u8>) -> Option<String> {
    sized(bytes, 240, 160, 4096, 68, 15 * 1024)
}

/// A larger thumbnail for the received-files library. Never leaves this device.
pub fn library(bytes: Vec<u8>) -> Option<String> {
    sized(bytes, 480, 360, 8192, 76, 160 * 1024)
}

fn sized(bytes: Vec<u8>, width: u32, height: u32, max: u32, quality: u8, cap: usize) -> Option<String> {
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    if !matches!(
        reader.format()?,
        ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP
    ) {
        return None;
    }
    let mut limits = Limits::default();
    limits.max_image_width = Some(max);
    limits.max_image_height = Some(max);
    limits.max_alloc = Some(if max > 4096 { 280 } else { 48 } * 1024 * 1024);
    reader.limits(limits);
    let image = reader.decode().ok()?.thumbnail(width, height).into_rgb8();
    let mut output = Vec::new();
    JpegEncoder::new_with_quality(&mut output, quality)
        .encode_image(&image)
        .ok()?;
    if output.len() > cap {
        return None;
    }
    Some(format!(
        "data:image/jpeg;base64,{}",
        STANDARD.encode(output)
    ))
}
