use super::{invalid, svg, too_large, DaemonImage, DaemonImageKind, ImageResult};
use image::codecs::jpeg::{JpegDecoder, JpegEncoder};
use image::codecs::png::PngDecoder;
use image::{DynamicImage, ImageDecoder, ImageFormat, Limits};
use std::io::Cursor;

const MAX_SVG: usize = 64 * 1024;
const MAX_PNG: usize = 96 * 1024;
const MAX_JPEG: usize = 1024 * 1024;

fn size(data: &[u8], max: usize) -> ImageResult<()> {
    if data.is_empty() {
        return Err(invalid("The image is empty."));
    }
    if data.len() > max {
        return Err(too_large(&format!("Image exceeds {} KiB.", max / 1024)));
    }
    Ok(())
}

fn decode_raster(data: &[u8], png: bool) -> ImageResult<DynamicImage> {
    let bad_image = |_| invalid("Could not decode the image.");
    let mut limits = Limits::default();
    limits.max_alloc = Some(32 * 1024 * 1024);
    let mut decoder: Box<dyn ImageDecoder + '_> = if png {
        size(data, MAX_PNG)?;
        let decoder =
            PngDecoder::with_limits(Cursor::new(data), limits.clone()).map_err(bad_image)?;
        if decoder.is_apng().map_err(bad_image)? {
            return Err(invalid("Use a static PNG icon."));
        }
        Box::new(decoder)
    } else {
        size(data, MAX_JPEG)?;
        if !data.starts_with(&[0xff, 0xd8]) || !data.ends_with(&[0xff, 0xd9]) {
            return Err(invalid("Expected a complete JPEG photo."));
        }
        Box::new(JpegDecoder::new(Cursor::new(data)).map_err(bad_image)?)
    };
    let (width, height) = decoder.dimensions();
    if width == 0 || height == 0 || (png && width != height) {
        return Err(invalid("Invalid dimensions. PNG icons must be square."));
    }
    let max = if png { 128 } else { 1600 };
    if width.max(height) > max {
        return Err(too_large(&format!(
            "The longest edge cannot exceed {max} px."
        )));
    }
    limits.max_image_width = Some(max);
    limits.max_image_height = Some(max);
    decoder.set_limits(limits).map_err(bad_image)?;
    DynamicImage::from_decoder(decoder).map_err(bad_image)
}

// Re-encode only on upload. This drops EXIF, locations, embedded thumbnails,
// comments and other ancillary data without changing bytes on future reads.
pub(super) fn validate(
    kind: DaemonImageKind,
    image: DaemonImage,
    stored: bool,
) -> ImageResult<DaemonImage> {
    match (kind, image) {
        (DaemonImageKind::Icon, DaemonImage::Svg { data }) => {
            size(&data, MAX_SVG)?;
            let clean = svg::sanitize(&data)?;
            size(&clean, MAX_SVG)?;
            if stored && clean != data {
                return Err(invalid("Invalid stored SVG."));
            }
            Ok(DaemonImage::Svg { data: clean })
        }
        (DaemonImageKind::Icon, DaemonImage::Png { mut data }) => {
            let pixels = decode_raster(&data, true)?;
            if !stored {
                data.clear();
                pixels
                    .write_to(&mut Cursor::new(&mut data), ImageFormat::Png)
                    .map_err(|_| invalid("Could not encode the PNG icon."))?;
                size(&data, MAX_PNG)?;
            }
            Ok(DaemonImage::Png { data })
        }
        (DaemonImageKind::Photo, DaemonImage::Jpeg { mut data }) => {
            let pixels = decode_raster(&data, false)?;
            if !stored {
                let rgb = pixels.into_rgb8();
                for quality in [92, 85, 75, 60] {
                    data.clear();
                    JpegEncoder::new_with_quality(&mut data, quality)
                        .encode_image(&rgb)
                        .map_err(|_| invalid("Could not encode the JPEG photo."))?;
                    if data.len() <= MAX_JPEG {
                        break;
                    }
                }
                size(&data, MAX_JPEG)?;
            }
            Ok(DaemonImage::Jpeg { data })
        }
        _ => Err(invalid("Use SVG or PNG for an icon and JPEG for a photo.")),
    }
}
