//! Native Windows Shell thumbnail extraction (video posters, Office documents, PDFs, ...).
//!
//! VeloFiles renders raster images directly through NSH's `<Image>`, but video files have no
//! inline renderer until Quick Look opens them. Windows File Explorer shows a poster frame for
//! those files by asking shell thumbnail providers (`IShellItemImageFactory`) for a bitmap; this
//! module exposes the same bitmap as a base64 JPEG data URI so Grid view and the Details pane can
//! show matching thumbnails.

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};

use nsh_core::prelude::*;

use crate::icons::base64_encode;

/// Extracted shell thumbnail data URI plus optional media duration in whole seconds.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct ShellThumbnailInfo {
    /// Base64 JPEG data URI (`data:image/jpeg;base64,...`).
    pub uri: String,
    /// Media duration in whole seconds (e.g. from `PKEY_Media_Duration`), or `null` if unavailable.
    pub duration_secs: Option<u32>,
}

/// Maximum number of extracted thumbnails kept in memory (path + mtime + size keyed).
const MAX_CACHE_ENTRIES: usize = 256;
/// Maximum number of negative hits ("no shell thumbnail provider") cached separately so browsing
/// folders full of unknown file types never evicts real video poster thumbnails.
const MAX_MISS_ENTRIES: usize = 512;
/// Maximum number of cached Windows Shell hover InfoTips.
const MAX_INFOTIP_ENTRIES: usize = 256;
/// Upper bound for the requested thumbnail edge; larger requests waste shell work and memory.
const MAX_EDGE_PX: u32 = 512;
/// Safety upper bound for decoded HBITMAP dimensions (higher than `MAX_EDGE_PX` so third-party
/// codec handlers that return a slightly oversized cached bitmap are not silently discarded).
const MAX_BITMAP_EDGE_PX: u32 = 2048;

struct ThumbnailCache {
    hits: HashMap<String, ShellThumbnailInfo>,
    misses: HashSet<String>,
    infotip_hits: HashMap<String, String>,
    infotip_misses: HashSet<String>,
}

fn thumbnail_cache() -> &'static Mutex<ThumbnailCache> {
    static CACHE: OnceLock<Mutex<ThumbnailCache>> = OnceLock::new();
    CACHE.get_or_init(|| {
        Mutex::new(ThumbnailCache {
            hits: HashMap::new(),
            misses: HashSet::new(),
            infotip_hits: HashMap::new(),
            infotip_misses: HashSet::new(),
        })
    })
}

/// Releases every cached thumbnail data URI and hover infotip (called when trimming idle memory).
pub fn trim_thumbnail_cache() {
    if let Ok(mut cache) = thumbnail_cache().lock() {
        cache.hits.clear();
        cache.hits.shrink_to_fit();
        cache.misses.clear();
        cache.misses.shrink_to_fit();
        cache.infotip_hits.clear();
        cache.infotip_hits.shrink_to_fit();
        cache.infotip_misses.clear();
        cache.infotip_misses.shrink_to_fit();
    }
}

/// Returns a `data:image/jpeg;base64,...` thumbnail for `path`, or `None` when the shell has no
/// thumbnail provider for the file (or extraction fails).
pub fn thumbnail_data_uri(path: &str, max_edge: u32) -> Option<String> {
    thumbnail_info(path, max_edge).map(|info| info.uri)
}

/// Returns a `data:image/jpeg;base64,...` thumbnail plus optional media duration (seconds) for
/// `path`, cached by path, modification time, file size, and requested edge length.
pub fn thumbnail_info(path: &str, max_edge: u32) -> Option<ShellThumbnailInfo> {
    if path.is_empty() {
        return None;
    }
    let edge = max_edge.clamp(32, MAX_EDGE_PX);
    let key = thumbnail_cache_key(path, edge);

    if let Ok(cache) = thumbnail_cache().lock() {
        if let Some(hit) = cache.hits.get(&key) {
            return Some(hit.clone());
        }
        if cache.misses.contains(&key) {
            return None;
        }
    }

    let result = extract_shell_thumbnail(path, edge);
    if let Ok(mut cache) = thumbnail_cache().lock() {
        match &result {
            Some(info) => {
                cache.misses.remove(&key);
                if cache.hits.len() >= MAX_CACHE_ENTRIES {
                    cache.hits.clear();
                }
                cache.hits.insert(key, info.clone());
            }
            None => {
                if cache.misses.len() >= MAX_MISS_ENTRIES {
                    cache.misses.clear();
                }
                cache.misses.insert(key);
            }
        }
    }
    result
}

/// Queries the native Windows Shell hover InfoTip (`IQueryInfo::GetInfoTip`) for `path` —
/// returning the same localized multi-line metadata Windows File Explorer displays on hover
/// (type, size, video/audio duration, image dimensions, executable version, etc.).
pub fn file_info_tip(path: &str) -> Option<String> {
    if path.is_empty() {
        return None;
    }
    let key = thumbnail_cache_key(path, 0);
    if let Ok(cache) = thumbnail_cache().lock() {
        if let Some(hit) = cache.infotip_hits.get(&key) {
            return Some(hit.clone());
        }
        if cache.infotip_misses.contains(&key) {
            return None;
        }
    }

    let result = query_shell_info_tip(path);
    if let Ok(mut cache) = thumbnail_cache().lock() {
        match &result {
            Some(tip) => {
                cache.infotip_misses.remove(&key);
                if cache.infotip_hits.len() >= MAX_INFOTIP_ENTRIES {
                    cache.infotip_hits.clear();
                }
                cache.infotip_hits.insert(key, tip.clone());
            }
            None => {
                if cache.infotip_misses.len() >= MAX_MISS_ENTRIES {
                    cache.infotip_misses.clear();
                }
                cache.infotip_misses.insert(key);
            }
        }
    }
    result
}

fn thumbnail_cache_key(path: &str, edge: u32) -> String {
    let (modified_ns, len) = std::fs::metadata(path)
        .ok()
        .map(|meta| {
            let modified_ns = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            (modified_ns, meta.len())
        })
        .unwrap_or((0, 0));
    format!(
        "{}\0{modified_ns}\0{len}\0{edge}",
        path.to_ascii_lowercase()
    )
}

/// Encodes opaque RGBA pixels into a JPEG data URI (video posters are photographic frames,
/// which stay small as JPEG and would be several times larger as lossless PNG).
fn encode_rgba_jpeg_data_uri(width: u32, height: u32, rgba: &[u8]) -> Option<String> {
    if width == 0 || height == 0 || rgba.len() < (width as usize) * (height as usize) * 4 {
        return None;
    }
    let mut rgb = Vec::with_capacity((width as usize) * (height as usize) * 3);
    for px in rgba.chunks_exact(4) {
        let alpha = px[3] as u32;
        for channel in &px[..3] {
            // JPEG has no alpha; composite any transparent pixels over white.
            rgb.push(((*channel as u32 * alpha + 255 * (255 - alpha)) / 255) as u8);
        }
    }
    let mut jpeg = Vec::new();
    jpeg_encoder::Encoder::new(&mut jpeg, 82)
        .encode(
            &rgb,
            width as u16,
            height as u16,
            jpeg_encoder::ColorType::Rgb,
        )
        .ok()?;
    Some(format!("data:image/jpeg;base64,{}", base64_encode(&jpeg)))
}

#[cfg(windows)]
fn extract_shell_thumbnail(path: &str, edge: u32) -> Option<ShellThumbnailInfo> {
    use windows::Win32::Foundation::SIZE;
    use windows::Win32::UI::Shell::PropertiesSystem::PROPERTYKEY;
    use windows::Win32::UI::Shell::{
        IShellItem2, IShellItemImageFactory, SHCreateItemFromParsingName, SIIGBF_THUMBNAILONLY,
    };
    use windows::core::{GUID, Interface, PCWSTR};

    // PKEY_Media_Duration ({64440490-4C8B-11D1-8B70-080036B11A03}, pid 3) in 100ns ticks.
    const PKEY_MEDIA_DURATION: PROPERTYKEY = PROPERTYKEY {
        fmtid: GUID::from_u128(0x64440490_4c8b_11d1_8b70_080036b11a03),
        pid: 3,
    };

    struct ComInitGuard {
        should_uninit: bool,
    }

    impl Drop for ComInitGuard {
        fn drop(&mut self) {
            if self.should_uninit {
                unsafe { windows::Win32::System::Com::CoUninitialize() };
            }
        }
    }

    let hr = unsafe {
        windows::Win32::System::Com::CoInitializeEx(
            None,
            windows::Win32::System::Com::COINIT_APARTMENTTHREADED
                | windows::Win32::System::Com::COINIT_DISABLE_OLE1DDE,
        )
    };
    let _com_guard = ComInitGuard {
        should_uninit: hr.is_ok(),
    };

    let wide: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
    let factory: IShellItemImageFactory =
        unsafe { SHCreateItemFromParsingName(PCWSTR(wide.as_ptr()), None).ok()? };
    let duration_secs = factory
        .cast::<IShellItem2>()
        .ok()
        .and_then(|item2| unsafe { item2.GetUInt64(&PKEY_MEDIA_DURATION) }.ok())
        .map(|ticks| (ticks / 10_000_000) as u32)
        .filter(|&secs| secs > 0);
    let hbitmap = unsafe {
        factory
            .GetImage(
                SIZE {
                    cx: edge as i32,
                    cy: edge as i32,
                },
                SIIGBF_THUMBNAILONLY,
            )
            .ok()?
    };

    let pixels = unsafe { hbitmap_to_rgba(hbitmap) };
    let uri =
        pixels.and_then(|(width, height, rgba)| encode_rgba_jpeg_data_uri(width, height, &rgba))?;
    Some(ShellThumbnailInfo { uri, duration_secs })
}

/// Normalizes a raw Windows Shell InfoTip string into clean newline-separated lines.
fn normalize_info_tip(raw: &str) -> Option<String> {
    let cleaned: Vec<String> = raw
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .split('\n')
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(str::to_owned)
        .collect();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned.join("\n"))
    }
}

#[cfg(windows)]
fn query_shell_info_tip(path: &str) -> Option<String> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Com::{
        COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, CoInitializeEx, CoTaskMemFree,
        CoUninitialize,
    };
    use windows::Win32::UI::Shell::Common::ITEMIDLIST;
    use windows::Win32::UI::Shell::{
        IQueryInfo, IShellFolder, QITIPF_DEFAULT, SHBindToParent, SHParseDisplayName,
    };
    use windows::core::PCWSTR;

    struct ComInitGuard(bool);
    impl Drop for ComInitGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    struct CoMemGuard(*mut std::ffi::c_void);
    impl Drop for CoMemGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CoTaskMemFree(Some(self.0)) };
            }
        }
    }

    let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
    let _com = ComInitGuard(hr.is_ok());

    let norm = path.trim().replace('/', "\\");
    let wide: Vec<u16> = norm.encode_utf16().chain(std::iter::once(0)).collect();
    let mut pidl: *mut ITEMIDLIST = std::ptr::null_mut();
    unsafe { SHParseDisplayName(PCWSTR(wide.as_ptr()), None, &mut pidl, 0, None) }.ok()?;
    let _pidl_guard = CoMemGuard(pidl.cast());

    let mut child_pidl: *mut ITEMIDLIST = std::ptr::null_mut();
    let parent: IShellFolder = unsafe { SHBindToParent(pidl, Some(&mut child_pidl)) }.ok()?;
    if child_pidl.is_null() {
        return None;
    }

    let children = [child_pidl as *const ITEMIDLIST];
    let query_info: IQueryInfo =
        unsafe { parent.GetUIObjectOf(HWND::default(), &children, None) }.ok()?;
    let tip_ptr = unsafe { query_info.GetInfoTip(QITIPF_DEFAULT) }.ok()?;
    if tip_ptr.is_null() {
        return None;
    }
    let _tip_guard = CoMemGuard(tip_ptr.0.cast());
    let raw = unsafe { tip_ptr.to_string() }.ok()?;
    normalize_info_tip(&raw)
}

/// Reads a 32-bit shell bitmap into straight (unpremultiplied) RGBA pixels and destroys it.
#[cfg(windows)]
unsafe fn hbitmap_to_rgba(
    hbitmap: windows::Win32::Graphics::Gdi::HBITMAP,
) -> Option<(u32, u32, Vec<u8>)> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Gdi::{
        BI_RGB, BITMAP, BITMAPINFOHEADER, DIB_RGB_COLORS, DeleteObject, GetDC, GetDIBits,
        GetObjectW, HGDIOBJ, ReleaseDC,
    };

    let mut bitmap: BITMAP = unsafe { std::mem::zeroed() };
    let got_bitmap = unsafe {
        GetObjectW(
            hbitmap,
            std::mem::size_of::<BITMAP>() as i32,
            Some((&mut bitmap as *mut BITMAP).cast()),
        )
    };
    let width = bitmap.bmWidth.max(0) as u32;
    let height = bitmap.bmHeight.max(0) as u32;
    if got_bitmap == 0
        || width == 0
        || height == 0
        || width > MAX_BITMAP_EDGE_PX
        || height > MAX_BITMAP_EDGE_PX
    {
        unsafe {
            let _ = DeleteObject(HGDIOBJ(hbitmap.0));
        };
        return None;
    }

    let mut header: BITMAPINFOHEADER = unsafe { std::mem::zeroed() };
    header.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
    header.biWidth = width as i32;
    header.biHeight = -(height as i32);
    header.biPlanes = 1;
    header.biBitCount = 32;
    header.biCompression = BI_RGB.0;

    let mut bgra = vec![0u8; (width as usize) * (height as usize) * 4];
    let hdc = unsafe { GetDC(HWND(std::ptr::null_mut())) };
    let lines = unsafe {
        GetDIBits(
            hdc,
            hbitmap,
            0,
            height,
            Some(bgra.as_mut_ptr().cast()),
            (&mut header as *mut BITMAPINFOHEADER).cast(),
            DIB_RGB_COLORS,
        )
    };
    unsafe { ReleaseDC(HWND(std::ptr::null_mut()), hdc) };
    unsafe {
        let _ = DeleteObject(HGDIOBJ(hbitmap.0));
    };

    if lines == 0 {
        return None;
    }

    // Shell bitmaps occasionally arrive as opaque DDBs with a fully-zero alpha channel.
    if bgra.chunks_exact(4).all(|px| px[3] == 0) {
        for px in bgra.chunks_exact_mut(4) {
            px[3] = 255;
        }
    } else {
        // HBITMAP pixels are premultiplied; JPEG expects straight alpha.
        for px in bgra.chunks_exact_mut(4) {
            let alpha = px[3] as u32;
            if alpha > 0 && alpha < 255 {
                for channel in 0..3 {
                    px[channel] = ((px[channel] as u32 * 255 + alpha / 2) / alpha).min(255) as u8;
                }
            }
        }
    }

    for px in bgra.chunks_exact_mut(4) {
        px.swap(0, 2);
    }

    Some((width, height, bgra))
}

#[cfg(not(windows))]
fn extract_shell_thumbnail(_path: &str, _edge: u32) -> Option<ShellThumbnailInfo> {
    None
}

#[cfg(not(windows))]
fn query_shell_info_tip(_path: &str) -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_rgba_pixels_as_jpeg_data_uri() {
        let uri = encode_rgba_jpeg_data_uri(2, 2, &[255u8; 16]).expect("jpeg data uri");
        assert!(uri.starts_with("data:image/jpeg;base64,/9j/"));
        assert!(encode_rgba_jpeg_data_uri(2, 2, &[0u8; 4]).is_none());
    }

    #[test]
    fn cache_key_tracks_path_size_and_edge() {
        let a = thumbnail_cache_key("C:\\clips\\a.mp4", 256);
        let b = thumbnail_cache_key("c:\\clips\\a.mp4", 256);
        assert_eq!(a, b);
        assert_ne!(a, thumbnail_cache_key("C:\\clips\\a.mp4", 128));
    }

    #[test]
    fn normalizes_shell_info_tip_lines() {
        assert_eq!(
            normalize_info_tip("  项目类型: MP4 文件\r\n\r\n大小: 21.8 MB\r\n时长: 00:01:06  \n"),
            Some("项目类型: MP4 文件\n大小: 21.8 MB\n时长: 00:01:06".to_owned())
        );
        assert_eq!(normalize_info_tip("   \r\n  "), None);
    }

    #[cfg(windows)]
    #[test]
    fn queries_real_windows_shell_info_tip_for_temp_file() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let file = std::env::temp_dir().join(format!("velofiles_infotip_{stamp}.txt"));
        std::fs::write(&file, "hello tooltip").unwrap();
        let tip = file_info_tip(&file.to_string_lossy());
        let _ = std::fs::remove_file(&file);
        assert!(tip.as_deref().is_some_and(|s| !s.is_empty()), "tip={tip:?}");
    }
}
