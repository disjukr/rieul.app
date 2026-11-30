use std::os::windows::{ffi::OsStrExt, fs::MetadataExt};
use std::path::{Component, Path, PathBuf, Prefix};
use std::ptr::null_mut;

use windows_sys::Win32::{
    Graphics::Gdi::*,
    Storage::FileSystem::{FILE_ATTRIBUTE_REPARSE_POINT, GetDriveTypeW},
    UI::{Shell::SHDefExtractIconW, WindowsAndMessaging::*},
};

const SIDE: usize = 32;

fn safe_image_path(path: &Path) -> Option<Vec<u16>> {
    let mut parts = path.components();
    let Component::Prefix(prefix) = parts.next()? else {
        return None;
    };
    let Prefix::Disk(drive) = prefix.kind() else {
        return None;
    };
    if parts.next()? != Component::RootDir {
        return None;
    }
    if !path.extension()?.eq_ignore_ascii_case("exe") {
        return None;
    }
    let path_wide = path.as_os_str().encode_wide().collect::<Vec<_>>();
    if path_wide.len() > 1024
        || path_wide.get(2).copied() != Some(u16::from(b'\\'))
        || path_wide[2..].iter().any(|value| matches!(*value, 0 | 58))
    {
        return None;
    }
    let drive_root = [u16::from(drive), u16::from(b':'), u16::from(b'\\'), 0];
    // DRIVE_FIXED; do not touch remote drives, removable media or UNC paths.
    if unsafe { GetDriveTypeW(drive_root.as_ptr()) } != 3 {
        return None;
    }

    let mut checked = PathBuf::from(format!("{}:\\", char::from(drive)));
    let mut parts = parts.peekable();
    while let Some(part) = parts.next() {
        let Component::Normal(part) = part else {
            return None;
        };
        if part
            .encode_wide()
            .last()
            .is_some_and(|c| c == 32 || c == 46)
        {
            return None;
        }
        checked.push(part);
        let metadata = std::fs::symlink_metadata(&checked).ok()?;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return None;
        }
        if parts.peek().is_some() {
            if !metadata.is_dir() {
                return None;
            }
        } else if !metadata.is_file() || metadata.len() > 512 * 1024 * 1024 {
            return None;
        }
    }
    Some(path_wide.into_iter().chain([0]).collect())
}

pub(super) fn icon_for_exe(path: &Path) -> Option<Vec<u8>> {
    let path = safe_image_path(path)?;
    let mut icon = null_mut();
    // Read embedded icon resources from a checked local executable; do not
    // invoke file associations, shell extension handlers, or the executable.
    let status =
        unsafe { SHDefExtractIconW(path.as_ptr(), 0, 0, &mut icon, null_mut(), SIDE as u32) };
    if icon.is_null() {
        return None;
    }
    let frames = if status == 0 { render_icon(icon) } else { None };
    unsafe {
        DestroyIcon(icon);
    }
    Some(png_rgba(&frames?))
}

fn render_icon(icon: HICON) -> Option<Vec<u8>> {
    let dc = unsafe { CreateCompatibleDC(null_mut()) };
    if dc.is_null() {
        return None;
    }
    let mut info = BITMAPINFO::default();
    info.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
    info.bmiHeader.biWidth = SIDE as i32;
    info.bmiHeader.biHeight = -(SIDE as i32);
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;
    info.bmiHeader.biCompression = BI_RGB;
    let mut pixels = null_mut();
    let bitmap = unsafe { CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut pixels, null_mut(), 0) };
    let result = if !bitmap.is_null() && !pixels.is_null() {
        let previous = unsafe { SelectObject(dc, bitmap) };
        if !previous.is_null() && previous as isize != -1 {
            // Paint on black and white to recover alpha, including legacy icons
            // that encode transparency in an AND mask instead of an alpha channel.
            // GDI mutates this mapped storage through the selected bitmap.
            // Do not hold a Rust mutable slice across that external write:
            // optimized builds could otherwise read the pre-draw fill bytes.
            let address = pixels.cast::<u8>();
            let byte_count = SIDE * SIDE * 4;
            let result = (|| {
                let draw = |bg: u8| -> Option<Vec<u8>> {
                    unsafe { std::ptr::write_bytes(address, bg, byte_count) };
                    let drawn = unsafe {
                        DrawIconEx(
                            dc,
                            0,
                            0,
                            icon,
                            SIDE as i32,
                            SIDE as i32,
                            0,
                            null_mut(),
                            DI_NORMAL,
                        )
                    };
                    unsafe {
                        GdiFlush();
                    }
                    (drawn != 0).then(|| unsafe {
                        std::slice::from_raw_parts(address, byte_count).to_vec()
                    })
                };
                let black = draw(0)?;
                let white = draw(255)?;
                let mut rgba = Vec::with_capacity(byte_count);
                for (dark, light) in black.chunks_exact(4).zip(white.chunks_exact(4)) {
                    let alpha = 255 - light[1].saturating_sub(dark[1]);
                    for ix in [2, 1, 0] {
                        let value = (u32::from(dark[ix]) * 255 + u32::from(alpha) / 2)
                            .checked_div(u32::from(alpha))
                            .unwrap_or(0)
                            .min(255);
                        rgba.push(value as u8);
                    }
                    rgba.push(alpha);
                }
                rgba.chunks_exact(4)
                    .any(|pixel| pixel[3] != 0)
                    .then_some(rgba)
            })();
            unsafe {
                SelectObject(dc, previous);
            }
            result
        } else {
            None
        }
    } else {
        None
    };
    unsafe {
        if !bitmap.is_null() {
            DeleteObject(bitmap);
        }
        DeleteDC(dc);
    }
    result
}

// Fixed-dimension PNG in a single uncompressed zlib block: 4.2 KiB maximum.
fn png_rgba(rgba: &[u8]) -> Vec<u8> {
    let mut raw = Vec::with_capacity(SIDE * (1 + 4 * SIDE));
    for line in rgba.chunks_exact(4 * SIDE) {
        raw.push(0);
        raw.extend_from_slice(line);
    }
    let mut zlib = vec![0x78, 0x01, 0x01];
    zlib.extend_from_slice(&(raw.len() as u16).to_le_bytes());
    zlib.extend_from_slice(&(!(raw.len() as u16)).to_le_bytes());
    let (mut a, mut b) = (1u32, 0u32);
    for byte in &raw {
        a = (a + u32::from(*byte)) % 65521;
        b = (b + a) % 65521;
    }
    zlib.extend_from_slice(&raw);
    zlib.extend_from_slice(&(b << 16 | a).to_be_bytes());
    fn chunk(out: &mut Vec<u8>, tag: &[u8; 4], data: &[u8]) {
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        out.extend_from_slice(tag);
        out.extend_from_slice(data);
        let mut crc = !0u32;
        for value in tag.iter().chain(data) {
            crc ^= u32::from(*value);
            for _ in 0..8 {
                crc = (crc >> 1) ^ (0xedb88320 & (0u32.wrapping_sub(crc & 1)));
            }
        }
        out.extend_from_slice(&(!crc).to_be_bytes());
    }
    let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
    let header = [0, 0, 0, SIDE as u8, 0, 0, 0, SIDE as u8, 8, 6, 0, 0, 0];
    chunk(&mut png, b"IHDR", &header);
    chunk(&mut png, b"IDAT", &zlib);
    chunk(&mut png, b"IEND", &[]);
    png
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_icon_lookup_ignores_invalid_paths() {
        for path in [
            r"\\example\share\program.exe",
            r"\\.\C:\program.exe",
            r"\\?\C:\program.exe",
            r"C:\program.exe:stream.exe",
            r"C:program.exe",
            r"C:\Windows\explorer.exe. ",
        ] {
            assert!(safe_image_path(Path::new(path)).is_none(), "{path}");
        }
    }

    #[test]
    fn windows_icon_lookup_reads_real_executable() {
        let system_root = std::env::var_os("SystemRoot").expect("Windows system root");
        let path = PathBuf::from(system_root).join("explorer.exe");
        let png = icon_for_exe(&path).expect("local Explorer icon");
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
        assert!(png.len() < 16 * 1024);
        assert_eq!(&png[16..24], &[0, 0, 0, SIDE as u8, 0, 0, 0, SIDE as u8]);
    }
}
