use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use nsh_core::prelude::*;

const WINDOWS_EPOCH_DIFF_100NS: u64 = 116_444_736_000_000_000;

/// Metadata for a single item currently stored in the system Recycle Bin / Trash.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct TrashItem {
    /// Internal identifier (path to the Recycle Bin metadata file or trashed entry).
    pub id: String,
    /// Original file or folder name before deletion.
    pub name: String,
    /// Full original path where the item lived before deletion.
    pub original_path: String,
    /// Original parent folder path before deletion.
    pub original_dir: String,
    /// Whether the trashed item is a folder.
    pub is_dir: bool,
    /// Item size in bytes.
    pub size: f64,
    /// Deletion timestamp in Unix epoch milliseconds (0 if unavailable).
    pub deleted_ms: f64,
}

/// Live progress and outcome snapshot for an asynchronous Recycle Bin job.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct TrashJobProgress {
    /// Unique numeric identifier for the trash job.
    pub job_id: u32,
    /// Lifecycle state: `"running"`, `"done"`, `"cancelled"`, or `"error"`.
    pub state: String,
    /// Total top-level items queued for recycling.
    pub total_items: u32,
    /// Number of items recycled so far.
    pub processed_items: u32,
    /// Total planned bytes across queued items (when measured).
    pub total_bytes: f64,
    /// Bytes processed so far.
    pub processed_bytes: f64,
    /// Display filename of the item currently being recycled.
    pub current_name: String,
    /// Error message when `state` is `"error"` (including `RECYCLE_TOO_LARGE:` / `RECYCLE_UNAVAILABLE:`).
    pub error: Option<String>,
    /// Top-level items that could not be moved (e.g. locked by another process) when `state` is `"done"`.
    pub failed_items: Vec<String>,
}

pub fn trash_entries(paths: Vec<String>) -> Result<u32, String> {
    let existing: Vec<String> = paths
        .into_iter()
        .filter(|p| std::fs::symlink_metadata(p).is_ok())
        .collect();
    if existing.is_empty() {
        return Ok(0);
    }
    move_to_trash(&existing)
}

#[cfg(test)]
pub fn format_double_null_utf16(paths: &[String]) -> Vec<u16> {
    let mut buf = Vec::new();
    for p in paths {
        buf.extend(p.encode_utf16());
        buf.push(0);
    }
    buf.push(0);
    buf
}

pub(crate) fn filetime_to_unix_ms(filetime: u64) -> f64 {
    if filetime <= WINDOWS_EPOCH_DIFF_100NS {
        0.0
    } else {
        ((filetime - WINDOWS_EPOCH_DIFF_100NS) / 10_000) as f64
    }
}

/// Parses a Windows Recycle Bin `$I*` binary metadata file into `(original_path, size_bytes, deleted_ms)`.
pub(crate) fn parse_windows_recycle_i_file(bytes: &[u8]) -> Option<(String, u64, f64)> {
    if bytes.len() < 26 {
        return None;
    }
    let version = u64::from_le_bytes(bytes[0..8].try_into().ok()?);
    let size = u64::from_le_bytes(bytes[8..16].try_into().ok()?);
    let filetime = u64::from_le_bytes(bytes[16..24].try_into().ok()?);
    let deleted_ms = filetime_to_unix_ms(filetime);

    let utf16_slice = match version {
        1 => {
            let max_end = bytes.len().min(24 + 520);
            &bytes[24..max_end]
        }
        2 => {
            if bytes.len() < 28 {
                return None;
            }
            let char_len = u32::from_le_bytes(bytes[24..28].try_into().ok()?) as usize;
            let byte_len = char_len.saturating_mul(2);
            let max_end = bytes.len().min(28 + byte_len);
            &bytes[28..max_end]
        }
        _ => return None,
    };

    let mut units = Vec::with_capacity(utf16_slice.len() / 2);
    for chunk in utf16_slice.chunks_exact(2) {
        let code = u16::from_le_bytes([chunk[0], chunk[1]]);
        if code == 0 {
            break;
        }
        units.push(code);
    }
    if units.is_empty() {
        return None;
    }
    let original_path = String::from_utf16_lossy(&units);
    Some((original_path, size, deleted_ms))
}

fn unique_restore_target(original: &Path) -> PathBuf {
    if !original.exists() {
        return original.to_path_buf();
    }
    let parent = original.parent().unwrap_or_else(|| Path::new("."));
    let name = original
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "restored".to_owned());
    let stem = original
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(&name);
    let ext = original.extension().and_then(|e| e.to_str());

    for n in 1u64.. {
        let candidate_name = match ext {
            Some(e) if !e.is_empty() => {
                if n == 1 {
                    format!("{stem} - Restored.{e}")
                } else {
                    format!("{stem} - Restored ({n}).{e}")
                }
            }
            _ => {
                if n == 1 {
                    format!("{name} - Restored")
                } else {
                    format!("{name} - Restored ({n})")
                }
            }
        };
        let candidate = parent.join(candidate_name);
        if !candidate.exists() {
            return candidate;
        }
    }
    unreachable!("exhausted restore candidate names")
}

fn copy_recursive_fallback(src: &Path, dst: &Path) -> Result<(), String> {
    if src.is_dir() {
        fs::create_dir_all(dst).map_err(|e| format!("Could not create directory: {e}"))?;
        let entries = fs::read_dir(src).map_err(|e| e.to_string())?;
        for entry in entries {
            let child = entry.map_err(|e| e.to_string())?;
            copy_recursive_fallback(&child.path(), &dst.join(child.file_name()))?;
        }
        Ok(())
    } else {
        fs::copy(src, dst).map_err(|e| format!("Could not copy file: {e}"))?;
        Ok(())
    }
}

fn move_across_volumes(src: &Path, dst: &Path) -> Result<(), String> {
    match fs::rename(src, dst) {
        Ok(()) => return Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::CrossesDevices => {}
        Err(e) => return Err(format!("Could not move “{}”: {e}", src.display())),
    }
    copy_recursive_fallback(src, dst)?;
    if src.is_dir() {
        fs::remove_dir_all(src).map_err(|e| e.to_string())
    } else {
        fs::remove_file(src).map_err(|e| e.to_string())
    }
}

fn remove_any_path(path: &Path) -> Result<(), String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(_) => return Ok(()),
    };
    if meta.is_dir() {
        fs::remove_dir_all(path)
            .map_err(|e| format!("Could not permanently delete “{}”: {e}", path.display()))
    } else {
        fs::remove_file(path)
            .map_err(|e| format!("Could not permanently delete “{}”: {e}", path.display()))
    }
}

#[cfg(windows)]
fn current_user_sid() -> Option<String> {
    use std::ffi::c_void;

    const TOKEN_QUERY: u32 = 0x0008;
    const TOKEN_USER_CLASS: u32 = 1;

    #[repr(C)]
    struct TokenUserHeader {
        user_sid: *mut c_void,
        attributes: u32,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentProcess() -> *mut c_void;
        fn CloseHandle(h_object: *mut c_void) -> i32;
        fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
    }

    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn OpenProcessToken(
            process_handle: *mut c_void,
            desired_access: u32,
            token_handle: *mut *mut c_void,
        ) -> i32;
        fn GetTokenInformation(
            token_handle: *mut c_void,
            token_information_class: u32,
            token_information: *mut c_void,
            token_information_length: u32,
            return_length: *mut u32,
        ) -> i32;
        fn ConvertSidToStringSidW(sid: *mut c_void, string_sid: *mut *mut u16) -> i32;
    }

    let mut token: *mut c_void = std::ptr::null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0
        || token.is_null()
    {
        return None;
    }

    let result = (|| -> Option<String> {
        let mut needed: u32 = 0;
        unsafe {
            GetTokenInformation(
                token,
                TOKEN_USER_CLASS,
                std::ptr::null_mut(),
                0,
                &mut needed,
            );
        }
        if needed == 0 {
            return None;
        }
        let mut buf = vec![0u8; needed as usize];
        let ok = unsafe {
            GetTokenInformation(
                token,
                TOKEN_USER_CLASS,
                buf.as_mut_ptr().cast::<c_void>(),
                needed,
                &mut needed,
            )
        };
        if ok == 0 {
            return None;
        }
        let header = unsafe { &*(buf.as_ptr().cast::<TokenUserHeader>()) };
        let _ = header.attributes;
        if header.user_sid.is_null() {
            return None;
        }
        let mut sid_ptr: *mut u16 = std::ptr::null_mut();
        if unsafe { ConvertSidToStringSidW(header.user_sid, &mut sid_ptr) } == 0
            || sid_ptr.is_null()
        {
            return None;
        }
        let mut len = 0usize;
        unsafe {
            while *sid_ptr.add(len) != 0 {
                len += 1;
            }
            let slice = std::slice::from_raw_parts(sid_ptr, len);
            let s = String::from_utf16_lossy(slice);
            LocalFree(sid_ptr.cast::<c_void>());
            Some(s)
        }
    })();

    unsafe {
        CloseHandle(token);
    }
    result
}

#[cfg(windows)]
fn paired_r_path(i_path: &Path) -> Option<PathBuf> {
    let file_name = i_path.file_name()?.to_string_lossy();
    let suffix = file_name.strip_prefix("$I")?;
    Some(i_path.with_file_name(format!("$R{suffix}")))
}

#[cfg(windows)]
pub fn list_trash() -> Result<Vec<TrashItem>, String> {
    let Some(sid) = current_user_sid() else {
        return Ok(Vec::new());
    };
    let mut items = Vec::new();
    for drive in crate::drives::list_drives() {
        let bin_dir = PathBuf::from(&drive.path)
            .join("$Recycle.Bin")
            .join(&sid);
        let Ok(read_dir) = fs::read_dir(&bin_dir) else {
            continue;
        };
        for entry in read_dir.flatten() {
            let i_path = entry.path();
            let Some(fname) = i_path.file_name().map(|s| s.to_string_lossy().into_owned()) else {
                continue;
            };
            if !fname.starts_with("$I") {
                continue;
            }
            let Some(r_path) = paired_r_path(&i_path) else {
                continue;
            };
            let Ok(r_meta) = fs::symlink_metadata(&r_path) else {
                continue;
            };
            let Ok(bytes) = fs::read(&i_path) else {
                continue;
            };
            let Some((original_path, parsed_size, deleted_ms)) = parse_windows_recycle_i_file(&bytes) else {
                continue;
            };
            let orig = Path::new(&original_path);
            let name = orig
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| original_path.clone());
            let original_dir = orig
                .parent()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_default();
            let is_dir = r_meta.is_dir();
            let size = if parsed_size > 0 || is_dir {
                parsed_size as f64
            } else {
                r_meta.len() as f64
            };
            items.push(TrashItem {
                id: i_path.to_string_lossy().into_owned(),
                name,
                original_path,
                original_dir,
                is_dir,
                size,
                deleted_ms,
            });
        }
    }
    items.sort_by(|a, b| {
        b.deleted_ms
            .partial_cmp(&a.deleted_ms)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(items)
}

#[cfg(windows)]
pub fn restore_trash_items(ids: Vec<String>) -> Result<u32, String> {
    let mut restored = 0u32;
    for id in ids {
        let i_path = PathBuf::from(&id);
        let Some(r_path) = paired_r_path(&i_path) else {
            continue;
        };
        if !i_path.is_file() || !r_path.exists() {
            continue;
        }
        let bytes = fs::read(&i_path)
            .map_err(|e| format!("Could not read Recycle Bin metadata “{id}”: {e}"))?;
        let Some((original_path, _, _)) = parse_windows_recycle_i_file(&bytes) else {
            return Err(format!("Invalid Recycle Bin metadata “{id}”."));
        };
        let orig = PathBuf::from(&original_path);
        if let Some(parent) = orig.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent).map_err(|e| {
                format!(
                    "Could not create restore folder “{}”: {e}",
                    parent.display()
                )
            })?;
        }
        let target = unique_restore_target(&orig);
        move_across_volumes(&r_path, &target)?;
        let _ = fs::remove_file(&i_path);
        restored += 1;
    }
    Ok(restored)
}

#[cfg(windows)]
pub fn delete_trash_items(ids: Vec<String>) -> Result<u32, String> {
    let mut deleted = 0u32;
    for id in ids {
        let i_path = PathBuf::from(&id);
        let Some(r_path) = paired_r_path(&i_path) else {
            continue;
        };
        let existed = i_path.exists() || r_path.exists();
        remove_any_path(&r_path)?;
        if i_path.exists() {
            fs::remove_file(&i_path)
                .map_err(|e| format!("Could not remove Recycle Bin metadata “{id}”: {e}"))?;
        }
        if existed {
            deleted += 1;
        }
    }
    Ok(deleted)
}

#[cfg(windows)]
pub fn empty_trash() -> Result<(), String> {
    const SHERB_NOCONFIRMATION: u32 = 0x0000_0001;
    const SHERB_NOPROGRESSUI: u32 = 0x0000_0002;
    const SHERB_NOSOUND: u32 = 0x0000_0004;
    const E_UNEXPECTED: i32 = -2_147_418_113;

    #[link(name = "shell32")]
    unsafe extern "system" {
        fn SHEmptyRecycleBinW(
            hwnd: *mut std::ffi::c_void,
            psz_root_path: *const u16,
            dw_flags: u32,
        ) -> i32;
    }

    let hr = unsafe {
        SHEmptyRecycleBinW(
            std::ptr::null_mut(),
            std::ptr::null(),
            SHERB_NOCONFIRMATION | SHERB_NOPROGRESSUI | SHERB_NOSOUND,
        )
    };
    if hr == 0 || hr == E_UNEXPECTED {
        Ok(())
    } else {
        Err(format!("Could not empty Recycle Bin (HRESULT 0x{hr:08X})."))
    }
}

#[cfg(not(windows))]
fn posix_trash_files_dir() -> PathBuf {
    let home = std::env::var("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."));
    #[cfg(target_os = "macos")]
    {
        home.join(".Trash")
    }
    #[cfg(not(target_os = "macos"))]
    {
        home.join(".local/share/Trash/files")
    }
}

#[cfg(not(windows))]
pub fn list_trash() -> Result<Vec<TrashItem>, String> {
    let dir = posix_trash_files_dir();
    let Ok(read_dir) = fs::read_dir(&dir) else {
        return Ok(Vec::new());
    };
    let mut items = Vec::new();
    for entry in read_dir.flatten() {
        let p = entry.path();
        let Ok(meta) = fs::symlink_metadata(&p) else {
            continue;
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        let deleted_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as f64)
            .unwrap_or(0.0);
        items.push(TrashItem {
            id: p.to_string_lossy().into_owned(),
            name,
            original_path: p.to_string_lossy().into_owned(),
            original_dir: dir.to_string_lossy().into_owned(),
            is_dir: meta.is_dir(),
            size: if meta.is_dir() { 0.0 } else { meta.len() as f64 },
            deleted_ms,
        });
    }
    Ok(items)
}

#[cfg(not(windows))]
pub fn restore_trash_items(ids: Vec<String>) -> Result<u32, String> {
    let home = std::env::var("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."));
    let mut restored = 0u32;
    for id in ids {
        let src = PathBuf::from(&id);
        if !src.exists() {
            continue;
        }
        let name = src.file_name().ok_or_else(|| format!("Invalid path: {id}"))?;
        let target = unique_restore_target(&home.join(name));
        move_across_volumes(&src, &target)?;
        restored += 1;
    }
    Ok(restored)
}

#[cfg(not(windows))]
pub fn delete_trash_items(ids: Vec<String>) -> Result<u32, String> {
    let mut deleted = 0u32;
    for id in ids {
        let p = PathBuf::from(&id);
        if p.exists() {
            remove_any_path(&p)?;
            deleted += 1;
        }
    }
    Ok(deleted)
}

#[cfg(not(windows))]
pub fn empty_trash() -> Result<(), String> {
    let dir = posix_trash_files_dir();
    let Ok(read_dir) = fs::read_dir(&dir) else {
        return Ok(());
    };
    for entry in read_dir.flatten() {
        remove_any_path(&entry.path())?;
    }
    Ok(())
}

/// Walks `paths` (without following symlinks/reparse points) and returns `true` as soon as
/// the accumulated byte size exceeds `limit_bytes`.
#[cfg(test)]
pub(crate) fn exceeds_size_limit(paths: &[PathBuf], limit_bytes: u64) -> bool {
    let mut acc: u64 = 0;
    let mut stack: Vec<PathBuf> = paths.to_vec();
    while let Some(cur) = stack.pop() {
        let Ok(meta) = fs::symlink_metadata(&cur) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
            if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
                continue;
            }
        }
        if meta.is_file() {
            acc = acc.saturating_add(meta.len());
            if acc > limit_bytes {
                return true;
            }
        } else if meta.is_dir() {
            if let Ok(entries) = fs::read_dir(&cur) {
                for entry in entries.flatten() {
                    stack.push(entry.path());
                }
            }
        }
    }
    false
}

/// Extracts `{guid}` from a Windows volume GUID path like `\\?\Volume{91927d2d-...}\`.
pub(crate) fn extract_volume_guid(volume_name: &str) -> Option<String> {
    let start = volume_name.find('{')?;
    let end = volume_name[start..].find('}')?;
    Some(volume_name[start..=start + end].to_owned())
}

#[cfg(windows)]
mod win_recycle {
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};

    use windows::Win32::Foundation::{E_ABORT, MAX_PATH, RPC_E_CHANGED_MODE};
    use windows::Win32::Storage::FileSystem::{
        GetDriveTypeW, GetVolumeNameForVolumeMountPointW, GetVolumePathNameW,
    };
    use windows::Win32::System::Com::{
        CLSCTX_ALL, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx, CoTaskMemFree,
        CoUninitialize,
    };
    use windows::Win32::System::Registry::{
        HKEY_CURRENT_USER, KEY_READ, RRF_RT_REG_DWORD, RegCloseKey, RegGetValueW, RegOpenKeyExW,
    };
    use windows::Win32::UI::Shell::{
        FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT, FOFX_RECYCLEONDELETE,
        FileOperation, IFileOperation, IFileOperationProgressSink,
        IFileOperationProgressSink_Impl, IShellItem, SHCreateItemFromParsingName,
        SIGDN_NORMALDISPLAY,
    };
    use windows::core::{HRESULT, PCWSTR, implement};

    // TRANSFER_SOURCE_FLAGS::TSF_DELETE_RECYCLE_IF_POSSIBLE (0x0080):
    // Set by Windows in PreDeleteItem when the item will actually be moved to the Recycle Bin.
    // Cleared when Windows has decided to permanently delete (nuke) the item instead.
    const TSF_DELETE_RECYCLE_IF_POSSIBLE: u32 = 0x0080;

    // Windows Copy Engine Recycle Bin HRESULTs (sherrors.h).
    const COPYENGINE_E_RECYCLE_UNKNOWN_ERROR: i32 = 0x8027_0035u32 as i32;
    const COPYENGINE_E_RECYCLE_BIN_NOT_FOUND: i32 = 0x8027_0036u32 as i32;
    const COPYENGINE_E_RECYCLE_SIZE_TOO_BIG: i32 = 0x8027_0037u32 as i32;
    const COPYENGINE_E_RECYCLE_FORCE_NUKE: i32 = 0x8027_0038u32 as i32;
    const COPYENGINE_E_RECYCLE_PATH_TOO_LONG: i32 = 0x8027_0039u32 as i32;

    const DRIVE_REMOTE: u32 = 4;
    const DRIVE_CDROM: u32 = 5;
    const DRIVE_RAMDISK: u32 = 6;

    fn wide_null(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn read_hkcu_dword(subkey: &str, value_name: &str) -> Option<u32> {
        let subkey_w = wide_null(subkey);
        let value_w = wide_null(value_name);
        let mut hkey = windows::Win32::System::Registry::HKEY::default();
        let open_res = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(subkey_w.as_ptr()),
                0,
                KEY_READ,
                &mut hkey,
            )
        };
        if open_res.is_err() {
            return None;
        }
        let mut data: u32 = 0;
        let mut size = std::mem::size_of::<u32>() as u32;
        let res = unsafe {
            RegGetValueW(
                hkey,
                None,
                PCWSTR(value_w.as_ptr()),
                RRF_RT_REG_DWORD,
                None,
                Some((&mut data as *mut u32).cast()),
                Some(&mut size),
            )
        };
        unsafe {
            let _ = RegCloseKey(hkey);
        }
        if res.is_ok() { Some(data) } else { None }
    }

    struct VolumeRecyclePolicy {
        nuke_on_delete: bool,
        max_capacity_bytes: Option<u64>,
    }

    fn query_volume_recycle_policy(path: &Path) -> Option<(String, VolumeRecyclePolicy)> {
        let path_str = path.to_string_lossy();
        if path_str.starts_with(r"\\") && !path_str.starts_with(r"\\?\") {
            return Some((
                "unc".to_owned(),
                VolumeRecyclePolicy {
                    nuke_on_delete: true,
                    max_capacity_bytes: None,
                },
            ));
        }

        let wide_path = wide_null(&path_str);
        let mut mount_buf = vec![0u16; MAX_PATH as usize + 16];
        let got_mount = unsafe { GetVolumePathNameW(PCWSTR(wide_path.as_ptr()), &mut mount_buf) };
        if got_mount.is_err() {
            return None;
        }
        let mount_len = mount_buf.iter().position(|&c| c == 0).unwrap_or(0);
        let mount_str = String::from_utf16_lossy(&mount_buf[..mount_len]);
        if mount_str.is_empty() {
            return None;
        }

        let mount_w = wide_null(&mount_str);
        let drive_type = unsafe { GetDriveTypeW(PCWSTR(mount_w.as_ptr())) };
        if matches!(drive_type, DRIVE_REMOTE | DRIVE_CDROM | DRIVE_RAMDISK) {
            return Some((
                mount_str,
                VolumeRecyclePolicy {
                    nuke_on_delete: true,
                    max_capacity_bytes: None,
                },
            ));
        }

        let mut vol_buf = vec![0u16; 128];
        if unsafe { GetVolumeNameForVolumeMountPointW(PCWSTR(mount_w.as_ptr()), &mut vol_buf) }
            .is_err()
        {
            return None;
        }
        let vol_len = vol_buf.iter().position(|&c| c == 0).unwrap_or(0);
        let vol_str = String::from_utf16_lossy(&vol_buf[..vol_len]);
        let guid = super::extract_volume_guid(&vol_str)?;
        let reg_key = format!(
            r"Software\Microsoft\Windows\CurrentVersion\Explorer\BitBucket\Volume\{guid}"
        );
        let nuke_on_delete = read_hkcu_dword(&reg_key, "NukeOnDelete").unwrap_or(0) != 0;
        let max_capacity_mb = read_hkcu_dword(&reg_key, "MaxCapacity").unwrap_or(0);
        let max_capacity_bytes = if max_capacity_mb > 0 {
            Some(u64::from(max_capacity_mb) * 1024 * 1024)
        } else {
            None
        };
        Some((
            guid,
            VolumeRecyclePolicy {
                nuke_on_delete,
                max_capacity_bytes,
            },
        ))
    }

    #[derive(Clone)]
    pub(super) struct TrashProgressContext {
        pub cancel: Arc<AtomicBool>,
        pub total_bytes: Arc<AtomicU64>,
        pub processed_bytes: Arc<AtomicU64>,
        pub processed_items: Arc<AtomicU32>,
        pub current_name: Arc<Mutex<String>>,
    }

    impl TrashProgressContext {
        pub(super) fn noop() -> Self {
            Self {
                cancel: Arc::new(AtomicBool::new(false)),
                total_bytes: Arc::new(AtomicU64::new(0)),
                processed_bytes: Arc::new(AtomicU64::new(0)),
                processed_items: Arc::new(AtomicU32::new(0)),
                current_name: Arc::new(Mutex::new(String::new())),
            }
        }
    }

    #[derive(Debug)]
    pub(super) enum TrashOutcome {
        Done,
        Cancelled,
        Partial { failed: Vec<String> },
        Error(String),
    }

    const PREFLIGHT_SCAN_BUDGET: std::time::Duration = std::time::Duration::from_millis(120);
    const PREFLIGHT_BUDGET_CHECK_STRIDE: u32 = 256;

    /// Measures total file bytes under `paths` within `budget` using `FindNextFileW` metadata
    /// (zero extra kernel stat calls per child entry).
    /// - Returns `Ok(Some(bytes))` when measurement completed cleanly within budget.
    /// - Returns `Ok(None)` when `budget` elapsed on a very deep/large directory tree so the
    ///   caller can immediately hand off to `IFileOperation` + `RecycleGuardSink` (which still
    ///   hard-blocks silent permanent deletion and reports `COPYENGINE_E_RECYCLE_SIZE_TOO_BIG`).
    /// - Returns `Err(TrashOutcome::Error("RECYCLE_TOO_LARGE:..."))` immediately once exceeded.
    pub(super) fn measure_volume_bytes(
        paths: &[PathBuf],
        limit_bytes: Option<u64>,
        cancel: &AtomicBool,
        budget: std::time::Duration,
    ) -> Result<Option<u64>, TrashOutcome> {
        use std::os::windows::fs::FileTypeExt;

        let is_link = |meta: &std::fs::Metadata| {
            let ft = meta.file_type();
            ft.is_symlink() || ft.is_symlink_dir() || ft.is_symlink_file()
        };

        let mut acc: u64 = 0;
        let mut dir_stack: Vec<PathBuf> = Vec::new();

        // Check all top-level entries first so oversized single files fail immediately.
        for p in paths {
            if cancel.load(Ordering::Relaxed) {
                return Err(TrashOutcome::Cancelled);
            }
            let Ok(meta) = std::fs::symlink_metadata(p) else {
                continue;
            };
            if is_link(&meta) {
                continue;
            }
            if meta.is_file() {
                acc = acc.saturating_add(meta.len());
                if let Some(limit) = limit_bytes
                    && acc > limit
                {
                    return Err(TrashOutcome::Error(format!("RECYCLE_TOO_LARGE:{limit}")));
                }
            } else if meta.is_dir() {
                dir_stack.push(p.clone());
            }
        }

        if dir_stack.is_empty() {
            return Ok(Some(acc));
        }

        let started = std::time::Instant::now();
        let mut visited: u32 = 0;

        while let Some(dir) = dir_stack.pop() {
            if cancel.load(Ordering::Relaxed) {
                return Err(TrashOutcome::Cancelled);
            }
            if started.elapsed() >= budget {
                return Ok(None);
            }
            let Ok(entries) = std::fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                visited = visited.wrapping_add(1);
                if visited.is_multiple_of(PREFLIGHT_BUDGET_CHECK_STRIDE) {
                    if cancel.load(Ordering::Relaxed) {
                        return Err(TrashOutcome::Cancelled);
                    }
                    if started.elapsed() >= budget {
                        return Ok(None);
                    }
                }
                // On Windows `DirEntry::metadata()` reads WIN32_FIND_DATA directly without
                // issuing a second kernel stat call and does not follow symlinks.
                let Ok(meta) = entry.metadata() else {
                    continue;
                };
                if is_link(&meta) {
                    continue;
                }
                if meta.is_file() {
                    acc = acc.saturating_add(meta.len());
                    if let Some(limit) = limit_bytes
                        && acc > limit
                    {
                        return Err(TrashOutcome::Error(format!("RECYCLE_TOO_LARGE:{limit}")));
                    }
                } else if meta.is_dir() {
                    dir_stack.push(entry.path());
                }
            }
        }
        Ok(Some(acc))
    }

    fn preflight_recycle_check(
        abs_paths: &[PathBuf],
        ctx: &TrashProgressContext,
    ) -> Result<Option<u64>, TrashOutcome> {
        let mut by_volume: HashMap<String, (VolumeRecyclePolicy, Vec<PathBuf>)> = HashMap::new();
        let mut known_limit: Option<u64> = None;
        for p in abs_paths {
            if ctx.cancel.load(Ordering::Relaxed) {
                return Err(TrashOutcome::Cancelled);
            }
            let Some((vol_key, policy)) = query_volume_recycle_policy(p) else {
                continue;
            };
            if policy.nuke_on_delete {
                return Err(TrashOutcome::Error(
                    "RECYCLE_UNAVAILABLE: Recycle Bin is disabled or unavailable on this drive."
                        .to_owned(),
                ));
            }
            if let Some(cap) = policy.max_capacity_bytes {
                known_limit = Some(known_limit.map_or(cap, |cur| cur.min(cap)));
            }
            by_volume
                .entry(vol_key)
                .or_insert_with(|| (policy, Vec::new()))
                .1
                .push(p.clone());
        }
        let mut grand_total: u64 = 0;
        let mut all_measured = true;
        for (_vol, (policy, vol_paths)) in by_volume {
            match measure_volume_bytes(
                &vol_paths,
                policy.max_capacity_bytes,
                &ctx.cancel,
                PREFLIGHT_SCAN_BUDGET,
            )? {
                Some(vol_bytes) => {
                    grand_total = grand_total.saturating_add(vol_bytes);
                }
                None => {
                    all_measured = false;
                    break;
                }
            }
        }
        ctx.total_bytes
            .store(if all_measured { grand_total } else { 0 }, Ordering::Relaxed);
        Ok(known_limit)
    }

    #[implement(IFileOperationProgressSink)]
    struct RecycleGuardSink {
        nuke_blocked: Arc<AtomicBool>,
        cancel: Arc<AtomicBool>,
        total_bytes: Arc<AtomicU64>,
        processed_bytes: Arc<AtomicU64>,
        processed_items: Arc<AtomicU32>,
        current_name: Arc<Mutex<String>>,
    }

    impl IFileOperationProgressSink_Impl for RecycleGuardSink_Impl {
        fn StartOperations(&self) -> windows::core::Result<()> {
            Ok(())
        }
        fn FinishOperations(&self, _hrresult: HRESULT) -> windows::core::Result<()> {
            Ok(())
        }
        fn PreRenameItem(
            &self,
            _dwflags: u32,
            _psiitem: Option<&IShellItem>,
            _psznewname: &PCWSTR,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PostRenameItem(
            &self,
            _dwflags: u32,
            _psiitem: Option<&IShellItem>,
            _psznewname: &PCWSTR,
            _hrrename: HRESULT,
            _psinewlycreated: Option<&IShellItem>,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PreMoveItem(
            &self,
            _dwflags: u32,
            _psiitem: Option<&IShellItem>,
            _psidestinationfolder: Option<&IShellItem>,
            _psznewname: &PCWSTR,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PostMoveItem(
            &self,
            _dwflags: u32,
            _psiitem: Option<&IShellItem>,
            _psidestinationfolder: Option<&IShellItem>,
            _psznewname: &PCWSTR,
            _hrmove: HRESULT,
            _psinewlycreated: Option<&IShellItem>,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PreCopyItem(
            &self,
            _dwflags: u32,
            _psiitem: Option<&IShellItem>,
            _psidestinationfolder: Option<&IShellItem>,
            _psznewname: &PCWSTR,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PostCopyItem(
            &self,
            _dwflags: u32,
            _psiitem: Option<&IShellItem>,
            _psidestinationfolder: Option<&IShellItem>,
            _psznewname: &PCWSTR,
            _hrcopy: HRESULT,
            _psinewlycreated: Option<&IShellItem>,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PreDeleteItem(
            &self,
            dwflags: u32,
            psiitem: Option<&IShellItem>,
        ) -> windows::core::Result<()> {
            if self.cancel.load(Ordering::Relaxed) {
                return Err(E_ABORT.into());
            }
            // Refuse silent permanent deletion when the caller explicitly requested Recycle Bin.
            if (dwflags & TSF_DELETE_RECYCLE_IF_POSSIBLE) == 0 {
                self.nuke_blocked.store(true, Ordering::SeqCst);
                return Err(E_ABORT.into());
            }
            if let Some(item) = psiitem {
                unsafe {
                    if let Ok(pw) = item.GetDisplayName(SIGDN_NORMALDISPLAY) {
                        if let Ok(name) = pw.to_string()
                            && let Ok(mut cur) = self.current_name.lock()
                        {
                            *cur = name;
                        }
                        CoTaskMemFree(Some(pw.0.cast()));
                    }
                }
            }
            Ok(())
        }
        fn PostDeleteItem(
            &self,
            _dwflags: u32,
            _psiitem: Option<&IShellItem>,
            hrdelete: HRESULT,
            _psinewlycreated: Option<&IShellItem>,
        ) -> windows::core::Result<()> {
            if hrdelete.is_ok() {
                self.processed_items.fetch_add(1, Ordering::Relaxed);
            }
            Ok(())
        }
        fn PreNewItem(
            &self,
            _dwflags: u32,
            _psidestinationfolder: Option<&IShellItem>,
            _psznewname: &PCWSTR,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PostNewItem(
            &self,
            _dwflags: u32,
            _psidestinationfolder: Option<&IShellItem>,
            _psznewname: &PCWSTR,
            _psztemplatename: &PCWSTR,
            _dwfileattributes: u32,
            _hrnew: HRESULT,
            _psinewitem: Option<&IShellItem>,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn UpdateProgress(
            &self,
            iworktotal: u32,
            iworksofar: u32,
        ) -> windows::core::Result<()> {
            if self.cancel.load(Ordering::Relaxed) {
                return Err(E_ABORT.into());
            }
            if iworktotal > 0 {
                let tb = self.total_bytes.load(Ordering::Relaxed);
                if tb > 0 {
                    let done = ((tb as u128).saturating_mul(iworksofar as u128)
                        / (iworktotal as u128)) as u64;
                    self.processed_bytes.store(done.min(tb), Ordering::Relaxed);
                }
            }
            Ok(())
        }
        fn ResetTimer(&self) -> windows::core::Result<()> {
            Ok(())
        }
        fn PauseTimer(&self) -> windows::core::Result<()> {
            Ok(())
        }
        fn ResumeTimer(&self) -> windows::core::Result<()> {
            Ok(())
        }
    }

    struct ComGuard(bool);
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    pub(super) fn move_to_trash_with_progress(
        paths: &[String],
        ctx: &TrashProgressContext,
    ) -> TrashOutcome {
        let abs_paths: Vec<PathBuf> = paths
            .iter()
            .map(|p| {
                let pb = PathBuf::from(p);
                let abs = if pb.is_absolute() {
                    pb
                } else {
                    std::env::current_dir().map(|d| d.join(&pb)).unwrap_or(pb)
                };
                PathBuf::from(abs.to_string_lossy().replace('/', "\\"))
            })
            .collect();

        // Fast pre-flight check against the drive's Recycle Bin policy & MaxCapacity (MB).
        let known_limit = match preflight_recycle_check(&abs_paths, ctx) {
            Ok(limit) => limit,
            Err(outcome) => return outcome,
        };
        if ctx.cancel.load(Ordering::Relaxed) {
            return TrashOutcome::Cancelled;
        }

        unsafe {
            let hr_init = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            if hr_init == RPC_E_CHANGED_MODE {
                // Caller thread is already initialized as MTA; IFileOperation + non-FTM sink requires STA.
                let paths_owned: Vec<String> = paths.to_vec();
                let ctx_owned = ctx.clone();
                return match std::thread::Builder::new()
                    .name("velofiles-trash-sta".to_owned())
                    .spawn(move || move_to_trash_with_progress(&paths_owned, &ctx_owned))
                {
                    Ok(handle) => handle
                        .join()
                        .unwrap_or_else(|_| TrashOutcome::Error("Recycle Bin STA worker panicked.".to_owned())),
                    Err(e) => TrashOutcome::Error(format!("Could not spawn Recycle Bin STA thread: {e}")),
                };
            }
            let _com_guard = ComGuard(hr_init.is_ok());
            if hr_init.is_err() {
                return TrashOutcome::Error(format!(
                    "Could not initialize COM for Recycle Bin (0x{:08X}).",
                    hr_init.0 as u32
                ));
            }

            let op: IFileOperation = match CoCreateInstance(&FileOperation, None, CLSCTX_ALL) {
                Ok(v) => v,
                Err(e) => return TrashOutcome::Error(format!("Could not create IFileOperation: {e}")),
            };

            let flags = FOF_ALLOWUNDO
                | FOFX_RECYCLEONDELETE
                | FOF_SILENT
                | FOF_NOCONFIRMATION
                | FOF_NOERRORUI;
            if let Err(e) = op.SetOperationFlags(flags) {
                return TrashOutcome::Error(format!("Could not configure Recycle Bin flags: {e}"));
            }

            let nuke_blocked = Arc::new(AtomicBool::new(false));
            let sink: IFileOperationProgressSink = RecycleGuardSink {
                nuke_blocked: Arc::clone(&nuke_blocked),
                cancel: Arc::clone(&ctx.cancel),
                total_bytes: Arc::clone(&ctx.total_bytes),
                processed_bytes: Arc::clone(&ctx.processed_bytes),
                processed_items: Arc::clone(&ctx.processed_items),
                current_name: Arc::clone(&ctx.current_name),
            }
            .into();
            let cookie = match op.Advise(&sink) {
                Ok(c) => c,
                Err(e) => {
                    return TrashOutcome::Error(format!(
                        "Could not attach Recycle Bin guard sink: {e}"
                    ));
                }
            };

            let mut prep_err: Option<String> = None;
            for abs in &abs_paths {
                if ctx.cancel.load(Ordering::Relaxed) {
                    let _ = op.Unadvise(cookie);
                    return TrashOutcome::Cancelled;
                }
                let w = wide_null(&abs.to_string_lossy());
                match SHCreateItemFromParsingName::<_, _, IShellItem>(PCWSTR(w.as_ptr()), None) {
                    Ok(item) => {
                        if let Err(e) = op.DeleteItem(&item, None) {
                            prep_err = Some(format!("Could not queue item for Recycle Bin: {e}"));
                            break;
                        }
                    }
                    Err(e) => {
                        prep_err = Some(format!(
                            "Could not resolve “{}” for Recycle Bin: {e}",
                            abs.display()
                        ));
                        break;
                    }
                }
            }

            let perf_res = if let Some(err) = prep_err {
                let _ = op.Unadvise(cookie);
                return TrashOutcome::Error(err);
            } else {
                op.PerformOperations()
            };
            let _ = op.Unadvise(cookie);

            if ctx.cancel.load(Ordering::Relaxed) {
                return TrashOutcome::Cancelled;
            }
            if nuke_blocked.load(Ordering::SeqCst) {
                return TrashOutcome::Error(
                    "RECYCLE_UNAVAILABLE: Item cannot be moved to the Recycle Bin without permanent deletion."
                        .to_owned(),
                );
            }

            // Per-item outcome: a queued item that no longer exists was recycled; anything still
            // present (e.g. locked by another process) was kept and reported as failed.
            let mut failed: Vec<String> = Vec::new();
            for (orig, abs) in paths.iter().zip(abs_paths.iter()) {
                if std::fs::symlink_metadata(abs).is_ok() {
                    failed.push(orig.clone());
                }
            }

            if failed.is_empty() {
                let tb = ctx.total_bytes.load(Ordering::Relaxed);
                if tb > 0 {
                    ctx.processed_bytes.store(tb, Ordering::Relaxed);
                }
                return TrashOutcome::Done;
            }
            if failed.len() < abs_paths.len() {
                return TrashOutcome::Partial { failed };
            }

            if let Err(err) = perf_res {
                let code = err.code().0;
                if code == COPYENGINE_E_RECYCLE_SIZE_TOO_BIG {
                    return TrashOutcome::Error(format!(
                        "RECYCLE_TOO_LARGE:{}",
                        known_limit.unwrap_or(0)
                    ));
                }
                if matches!(
                    code,
                    COPYENGINE_E_RECYCLE_BIN_NOT_FOUND
                        | COPYENGINE_E_RECYCLE_FORCE_NUKE
                        | COPYENGINE_E_RECYCLE_UNKNOWN_ERROR
                        | COPYENGINE_E_RECYCLE_PATH_TOO_LONG
                ) {
                    return TrashOutcome::Error(format!(
                        "RECYCLE_UNAVAILABLE: Recycle Bin unavailable (0x{:08X}).",
                        code as u32
                    ));
                }
                return TrashOutcome::Error(format!(
                    "Could not move to Recycle Bin (0x{:08X}).",
                    code as u32
                ));
            }
            TrashOutcome::Error(
                "Could not move to Recycle Bin (operation aborted).".to_owned(),
            )
        }
    }

    pub fn move_to_trash(paths: &[String]) -> Result<u32, String> {
        match move_to_trash_with_progress(paths, &TrashProgressContext::noop()) {
            TrashOutcome::Done => Ok(paths.len() as u32),
            TrashOutcome::Cancelled => Err("Recycle Bin operation cancelled.".to_owned()),
            TrashOutcome::Partial { failed } => Ok(paths.len() as u32 - failed.len() as u32),
            TrashOutcome::Error(msg) => Err(msg),
        }
    }
}

#[cfg(windows)]
fn move_to_trash(paths: &[String]) -> Result<u32, String> {
    win_recycle::move_to_trash(paths)
}

#[cfg(not(windows))]
fn move_to_trash(paths: &[String]) -> Result<u32, String> {
    let trash_dir = posix_trash_files_dir();
    fs::create_dir_all(&trash_dir)
        .map_err(|e| format!("Could not access Trash directory: {e}"))?;
    for p in paths {
        let src = Path::new(p);
        let name = src
            .file_name()
            .ok_or_else(|| format!("Invalid path: {p}"))?;
        let dst = trash_dir.join(name);
        fs::rename(src, &dst).map_err(|e| format!("Could not move “{p}” to Trash: {e}"))?;
    }
    Ok(paths.len() as u32)
}

struct TrashJob {
    id: u32,
    total_items: u32,
    cancel: Arc<AtomicBool>,
    total_bytes: Arc<AtomicU64>,
    processed_bytes: Arc<AtomicU64>,
    processed_items: Arc<AtomicU32>,
    current_name: Arc<Mutex<String>>,
    failed_items: Mutex<Vec<String>>,
    state: Mutex<(String, Option<String>)>,
}

static NEXT_TRASH_JOB_ID: AtomicU32 = AtomicU32::new(1);
static TRASH_JOBS: OnceLock<Mutex<HashMap<u32, Arc<TrashJob>>>> = OnceLock::new();

fn trash_jobs_map() -> &'static Mutex<HashMap<u32, Arc<TrashJob>>> {
    TRASH_JOBS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn run_trash_job(job: Arc<TrashJob>, paths: Vec<String>) {
    let existing: Vec<String> = paths
        .into_iter()
        .filter(|p| std::fs::symlink_metadata(p).is_ok())
        .collect();
    if existing.is_empty() {
        if let Ok(mut st) = job.state.lock() {
            st.0 = "done".to_owned();
        }
        return;
    }

    #[cfg(windows)]
    {
        let ctx = win_recycle::TrashProgressContext {
            cancel: Arc::clone(&job.cancel),
            total_bytes: Arc::clone(&job.total_bytes),
            processed_bytes: Arc::clone(&job.processed_bytes),
            processed_items: Arc::clone(&job.processed_items),
            current_name: Arc::clone(&job.current_name),
        };
        let outcome = win_recycle::move_to_trash_with_progress(&existing, &ctx);
        if let win_recycle::TrashOutcome::Partial { failed } = &outcome
            && let Ok(mut items) = job.failed_items.lock()
        {
            *items = failed.clone();
        }
        if let Ok(mut st) = job.state.lock() {
            match outcome {
                win_recycle::TrashOutcome::Done | win_recycle::TrashOutcome::Partial { .. } => {
                    st.0 = "done".to_owned();
                }
                win_recycle::TrashOutcome::Cancelled => {
                    st.0 = "cancelled".to_owned();
                }
                win_recycle::TrashOutcome::Error(msg) => {
                    st.0 = "error".to_owned();
                    st.1 = Some(msg);
                }
            }
        }
    }

    #[cfg(not(windows))]
    {
        let trash_dir = posix_trash_files_dir();
        if let Err(e) = fs::create_dir_all(&trash_dir) {
            if let Ok(mut st) = job.state.lock() {
                st.0 = "error".to_owned();
                st.1 = Some(format!("Could not access Trash directory: {e}"));
            }
            return;
        }
        for p in existing {
            if job.cancel.load(Ordering::Relaxed) {
                if let Ok(mut st) = job.state.lock() {
                    st.0 = "cancelled".to_owned();
                }
                return;
            }
            let src = Path::new(&p);
            let name = match src.file_name() {
                Some(n) => n.to_string_lossy().into_owned(),
                None => continue,
            };
            if let Ok(mut cur) = job.current_name.lock() {
                *cur = name.clone();
            }
            let dst = trash_dir.join(&name);
            if let Err(e) = fs::rename(src, &dst) {
                if let Ok(mut st) = job.state.lock() {
                    st.0 = "error".to_owned();
                    st.1 = Some(format!("Could not move “{p}” to Trash: {e}"));
                }
                return;
            }
            job.processed_items.fetch_add(1, Ordering::Relaxed);
        }
        if let Ok(mut st) = job.state.lock() {
            st.0 = "done".to_owned();
        }
    }
}

pub fn start_trash_job(paths: Vec<String>) -> u32 {
    let id = NEXT_TRASH_JOB_ID.fetch_add(1, Ordering::Relaxed);
    let initial_name = paths
        .first()
        .and_then(|p| Path::new(p).file_name())
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let job = Arc::new(TrashJob {
        id,
        total_items: paths.len() as u32,
        cancel: Arc::new(AtomicBool::new(false)),
        total_bytes: Arc::new(AtomicU64::new(0)),
        processed_bytes: Arc::new(AtomicU64::new(0)),
        processed_items: Arc::new(AtomicU32::new(0)),
        current_name: Arc::new(Mutex::new(initial_name)),
        failed_items: Mutex::new(Vec::new()),
        state: Mutex::new(("running".to_owned(), None)),
    });
    if let Ok(mut map) = trash_jobs_map().lock() {
        map.insert(id, Arc::clone(&job));
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        std::thread::spawn(move || run_trash_job(job, paths));
    }
    #[cfg(target_arch = "wasm32")]
    {
        run_trash_job(job, paths);
    }
    id
}

pub fn poll_trash_job(job_id: u32) -> Option<TrashJobProgress> {
    let job = trash_jobs_map().lock().ok()?.get(&job_id).cloned()?;
    let (state, error) = job.state.lock().ok()?.clone();
    let current_name = job.current_name.lock().ok().map(|s| s.clone()).unwrap_or_default();
    let failed_items = job
        .failed_items
        .lock()
        .ok()
        .map(|items| items.clone())
        .unwrap_or_default();
    Some(TrashJobProgress {
        job_id: job.id,
        state,
        total_items: job.total_items,
        processed_items: job.processed_items.load(Ordering::Relaxed),
        total_bytes: job.total_bytes.load(Ordering::Relaxed) as f64,
        processed_bytes: job.processed_bytes.load(Ordering::Relaxed) as f64,
        current_name,
        error,
        failed_items,
    })
}

pub fn cancel_trash_job(job_id: u32) {
    if let Ok(map) = trash_jobs_map().lock()
        && let Some(job) = map.get(&job_id)
    {
        job.cancel.store(true, Ordering::Relaxed);
    }
}

pub fn release_trash_job(job_id: u32) {
    if let Ok(mut map) = trash_jobs_map().lock()
        && let Some(job) = map.remove(&job_id)
    {
        job.cancel.store(true, Ordering::Relaxed);
    }
}

pub fn cancel_all_trash_jobs() {
    if let Ok(mut map) = trash_jobs_map().lock() {
        for (_, job) in map.drain() {
            job.cancel.store(true, Ordering::Relaxed);
        }
    }
}

#[cfg(all(test, windows))]
mod preflight_tests {
    use super::win_recycle::{TrashOutcome, measure_volume_bytes};
    use std::fs;
    use std::sync::atomic::AtomicBool;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    #[test]
    fn measure_volume_bytes_counts_enforces_limit_and_respects_time_budget() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("velofiles_trash_preflight_{stamp}"));
        let nested = root.join("sub");
        fs::create_dir_all(&nested).unwrap();
        let f1 = root.join("a.bin");
        let f2 = nested.join("b.bin");
        fs::write(&f1, vec![1u8; 600]).unwrap();
        fs::write(&f2, vec![2u8; 900]).unwrap();

        let cancel = AtomicBool::new(false);

        // 1. Complete measurement within generous budget
        let exact = measure_volume_bytes(
            std::slice::from_ref(&root),
            Some(10_000),
            &cancel,
            Duration::from_secs(5),
        )
        .unwrap();
        assert_eq!(exact, Some(1500));

        // 2. Exceeding Recycle Bin quota fails fast with RECYCLE_TOO_LARGE:<limit>
        let over = measure_volume_bytes(
            std::slice::from_ref(&root),
            Some(1000),
            &cancel,
            Duration::from_secs(5),
        );
        match over {
            Err(TrashOutcome::Error(msg)) => assert_eq!(msg, "RECYCLE_TOO_LARGE:1000"),
            _ => panic!("expected RECYCLE_TOO_LARGE error"),
        }

        // 3. Zero budget on a directory yields Ok(None) immediately for fast handoff
        let deferred = measure_volume_bytes(
            std::slice::from_ref(&root),
            Some(10_000),
            &cancel,
            Duration::ZERO,
        )
        .unwrap();
        assert_eq!(deferred, None);

        // 4. Oversized top-level file is still caught immediately even with zero directory budget
        let single_over = measure_volume_bytes(
            std::slice::from_ref(&f1),
            Some(500),
            &cancel,
            Duration::ZERO,
        );
        match single_over {
            Err(TrashOutcome::Error(msg)) => assert_eq!(msg, "RECYCLE_TOO_LARGE:500"),
            _ => panic!("expected immediate RECYCLE_TOO_LARGE for oversized top-level file"),
        }

        let _ = fs::remove_dir_all(&root);
    }
}
