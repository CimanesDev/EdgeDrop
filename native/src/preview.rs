use base64::{engine::general_purpose::STANDARD, Engine};
use image::{codecs::jpeg::JpegEncoder, ImageFormat, ImageReader, Limits};
use std::io::Cursor;

pub fn thumbnail(bytes: Vec<u8>) -> Option<String> {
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
    limits.max_image_width = Some(4096);
    limits.max_image_height = Some(4096);
    limits.max_alloc = Some(48 * 1024 * 1024);
    reader.limits(limits);
    let image = reader.decode().ok()?.thumbnail(240, 160).into_rgb8();
    let mut output = Vec::new();
    JpegEncoder::new_with_quality(&mut output, 68)
        .encode_image(&image)
        .ok()?;
    if output.len() > 15 * 1024 {
        return None;
    }
    Some(format!(
        "data:image/jpeg;base64,{}",
        STANDARD.encode(output)
    ))
}
