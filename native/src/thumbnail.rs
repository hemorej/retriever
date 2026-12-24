//! In-process replacement for `sips` for JPEG, PNG, TIFF and WebP. Any error
//! makes thumbnail-worker.js fall back to `sips`, so when in doubt, fail.

use std::error::Error;
use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::Path;

use fast_image_resize::{images::Image, FilterType, PixelType, ResizeAlg, ResizeOptions, Resizer};
use image::codecs::{jpeg::JpegEncoder, png::PngEncoder};
use image::{DynamicImage, ExtendedColorType, ImageDecoder, ImageEncoder, ImageReader};

type AnyResult<T> = Result<T, Box<dyn Error>>;

pub fn generate(src: &Path, dest: &Path, max_dimension: u32, quality: &str, format: &str) -> AnyResult<()> {
    let mut decoder = ImageReader::open(src)?.with_guessed_format()?.into_decoder()?;
    let icc = decoder.icc_profile()?;
    let orientation = decoder.orientation()?;
    let img = DynamicImage::from_decoder(decoder)?;

    let gray = !img.color().has_color();
    // An ICC profile must match the output's colour space (e.g. a CMYK
    // profile on RGB pixels gives wrong colours), otherwise leave it to sips.
    if let Some(profile) = &icc {
        let expected: &[u8] = if gray { b"GRAY" } else { b"RGB " };
        if profile.get(16..20) != Some(expected) {
            return Err("ICC profile doesn't match output colour space".into());
        }
    }

    let (pixels, width, height, pixel_type, color) = if gray && !img.color().has_alpha() {
        let g = img.into_luma8();
        let (w, h) = g.dimensions();
        (g.into_raw(), w, h, PixelType::U8, ExtendedColorType::L8)
    } else if gray {
        // Gray + alpha with a gray profile is rare; not worth handling.
        return Err("grayscale with alpha".into());
    } else {
        let rgb = if img.color().has_alpha() {
            flatten_on_white(img)
        } else {
            img.into_rgb8()
        };
        let (w, h) = rgb.dimensions();
        (rgb.into_raw(), w, h, PixelType::U8x3, ExtendedColorType::Rgb8)
    };

    let (out_w, out_h) = fit(width, height, max_dimension);
    let source = Image::from_vec_u8(width, height, pixels, pixel_type)?;
    let mut resized = Image::new(out_w, out_h, pixel_type);
    let options = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(FilterType::Lanczos3));
    Resizer::new().resize(&source, &mut resized, &options)?;

    // The output carries no EXIF, so rotate the pixels themselves. Only now
    // that they're few: turning the full-size image costs more than the rest.
    let pixels = resized.into_vec();
    let mut out = if pixel_type == PixelType::U8 {
        image::GrayImage::from_raw(out_w, out_h, pixels).map(DynamicImage::ImageLuma8)
    } else {
        image::RgbImage::from_raw(out_w, out_h, pixels).map(DynamicImage::ImageRgb8)
    }
    .ok_or("unexpected buffer size")?;
    out.apply_orientation(orientation);
    let (out_w, out_h) = (out.width(), out.height());

    let mut writer = BufWriter::new(File::create(dest)?);
    if format == "png" {
        let mut encoder = PngEncoder::new(&mut writer);
        if let Some(profile) = icc {
            encoder.set_icc_profile(profile)?;
        }
        encoder.write_image(out.as_bytes(), out_w, out_h, color)?;
    } else {
        let q = if quality == "best" { 92 } else { 75 };
        let mut encoder = JpegEncoder::new_with_quality(&mut writer, q);
        if let Some(profile) = icc {
            encoder.set_icc_profile(profile)?;
        }
        encoder.write_image(out.as_bytes(), out_w, out_h, color)?;
    }
    writer.flush()?;
    Ok(())
}

/// JPEG has no alpha channel.
fn flatten_on_white(img: DynamicImage) -> image::RgbImage {
    let rgba = img.into_rgba8();
    image::RgbImage::from_fn(rgba.width(), rgba.height(), |x, y| {
        let [r, g, b, a] = rgba.get_pixel(x, y).0;
        let blend = |c: u8| ((u32::from(c) * u32::from(a) + 255 * (255 - u32::from(a))) / 255) as u8;
        image::Rgb([blend(r), blend(g), blend(b)])
    })
}

/// Longest edge becomes at most `max`; small images are never upscaled.
fn fit(width: u32, height: u32, max: u32) -> (u32, u32) {
    let long = width.max(height);
    if long <= max {
        return (width, height);
    }
    let scale = |side: u32| ((u64::from(side) * u64::from(max) + u64::from(long) / 2) / u64::from(long)).max(1) as u32;
    (scale(width), scale(height))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn turns_the_thumbnail_upright() {
        // 80x40, left half black, right half white, stored needing a quarter
        // turn clockwise (orientation 6): upright, black is on top.
        let img = image::RgbImage::from_fn(80, 40, |x, _| image::Rgb([if x < 40 { 0 } else { 255 }; 3]));
        let mut jpeg = Vec::new();
        JpegEncoder::new_with_quality(&mut jpeg, 95).encode_image(&img).unwrap();
        let mut exif = b"\xff\xe1\x00\x22Exif\0\0II*\0\x08\0\0\0\x01\0".to_vec();
        exif.extend(b"\x12\x01\x03\0\x01\0\0\0\x06\0\0\0\0\0\0\0");
        jpeg.splice(2..2, exif);

        let dir = std::env::temp_dir();
        let src = dir.join(format!("retriever-test-{}.jpg", std::process::id()));
        let dest = dir.join(format!("retriever-test-{}.png", std::process::id()));
        std::fs::write(&src, jpeg).unwrap();
        generate(&src, &dest, 20, "normal", "png").unwrap();
        let out = image::open(&dest).unwrap().into_rgb8();
        std::fs::remove_file(&src).unwrap();
        std::fs::remove_file(&dest).unwrap();

        assert_eq!(out.dimensions(), (10, 20));
        assert!(out.get_pixel(5, 2).0[0] < 40);
        assert!(out.get_pixel(5, 17).0[0] > 215);
    }

    #[test]
    fn fit_keeps_aspect_and_never_upscales() {
        assert_eq!(fit(4000, 3000, 440), (440, 330));
        assert_eq!(fit(100, 50, 440), (100, 50));
        assert_eq!(fit(10000, 1, 440), (440, 1));
    }
}
