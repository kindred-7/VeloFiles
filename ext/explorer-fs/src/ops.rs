use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::copy_snapshot::{CopyLog, CopySnapshot, MoveManifest};
use crate::types::{
    CleanupStage, ConflictPolicy, DirListing, FileEntry, FileKind, PathSegment, QuickAccessItem,
    TransferCleanup, TransferKind, TransferPair, TransferResult,
};

#[cfg(windows)]
fn resolve_known_folder(folder_id: &windows::core::GUID) -> Option<PathBuf> {
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::UI::Shell::{KF_FLAG_DEFAULT, SHGetKnownFolderPath};

    let pwstr = unsafe { SHGetKnownFolderPath(folder_id, KF_FLAG_DEFAULT, None) }.ok()?;
    let path_str = unsafe { pwstr.to_string() }.ok();
    unsafe { CoTaskMemFree(Some(pwstr.0.cast())) };
    let trimmed = path_str?.trim().to_owned();
    if trimmed.is_empty() {
        None
    } else {
        Some(PathBuf::from(trimmed))
    }
}

pub fn resolve_home_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(profile) = resolve_known_folder(&windows::Win32::UI::Shell::FOLDERID_Profile) {
            if profile.is_dir() {
                return profile;
            }
        }
        if let Ok(profile) = std::env::var("USERPROFILE") {
            return PathBuf::from(profile);
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        return PathBuf::from(home);
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

pub fn quick_access() -> Vec<QuickAccessItem> {
    let home = resolve_home_dir();
    let mut items = vec![QuickAccessItem {
        id: "home".to_owned(),
        label: "Home".to_owned(),
        path: home.to_string_lossy().into_owned(),
    }];

    #[cfg(windows)]
    let resolve_user_folder = |id: &str, fallback_sub: &str| -> Option<PathBuf> {
        use windows::Win32::UI::Shell::{
            FOLDERID_Desktop, FOLDERID_Documents, FOLDERID_Downloads, FOLDERID_Music,
            FOLDERID_Pictures, FOLDERID_Videos,
        };
        let folder_id = match id {
            "desktop" => Some(&FOLDERID_Desktop),
            "downloads" => Some(&FOLDERID_Downloads),
            "documents" => Some(&FOLDERID_Documents),
            "pictures" => Some(&FOLDERID_Pictures),
            "music" => Some(&FOLDERID_Music),
            "videos" => Some(&FOLDERID_Videos),
            _ => None,
        };
        if let Some(guid) = folder_id {
            if let Some(known) = resolve_known_folder(guid) {
                if known.is_dir() {
                    return Some(known);
                }
            }
        }
        let fallback = home.join(fallback_sub);
        if fallback.is_dir() {
            Some(fallback)
        } else {
            None
        }
    };

    #[cfg(not(windows))]
    let resolve_user_folder = |_id: &str, fallback_sub: &str| -> Option<PathBuf> {
        let fallback = home.join(fallback_sub);
        if fallback.is_dir() {
            Some(fallback)
        } else {
            None
        }
    };

    let candidates = [
        ("desktop", "Desktop", "Desktop"),
        ("downloads", "Downloads", "Downloads"),
        ("documents", "Documents", "Documents"),
        ("pictures", "Pictures", "Pictures"),
        ("music", "Music", "Music"),
        ("videos", "Videos", "Videos"),
    ];
    for (id, label, sub) in candidates {
        if let Some(p) = resolve_user_folder(id, sub) {
            items.push(QuickAccessItem {
                id: id.to_owned(),
                label: label.to_owned(),
                path: p.to_string_lossy().into_owned(),
            });
        }
    }
    items
}

pub fn list_dir(path: &str, show_hidden: bool) -> Result<DirListing, String> {
    let target = PathBuf::from(path);
    let read_dir =
        fs::read_dir(&target).map_err(|e| format!("Could not open \"{path}\": {e}"))?;

    let mut entries = Vec::new();
    for item in read_dir.flatten() {
        let entry_path = item.path();
        let name = item.file_name().to_string_lossy().into_owned();
        let meta = item.metadata().ok();
        let is_dir = meta.as_ref().map(|m| m.is_dir()).unwrap_or(false);
        if is_protected_system_entry(meta.as_ref()) {
            continue;
        }
        let is_hidden = is_entry_hidden(&name, meta.as_ref());

        if !show_hidden && is_hidden {
            continue;
        }

        let size = if is_dir {
            0.0
        } else {
            meta.as_ref().map(|m| m.len() as f64).unwrap_or(0.0)
        };

        let modified_ms = meta
            .as_ref()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as f64)
            .unwrap_or(0.0);

        let extension = if is_dir {
            String::new()
        } else {
            entry_path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.to_ascii_lowercase())
                .unwrap_or_default()
        };

        let kind = classify_kind(is_dir, &extension);
        let has_custom_icon = has_custom_folder_icon(is_dir, meta.as_ref());

        entries.push(FileEntry {
            name,
            path: entry_path.to_string_lossy().into_owned(),
            is_dir,
            is_hidden,
            size,
            modified_ms,
            extension,
            kind,
            has_custom_icon,
        });
    }

    Ok(DirListing {
        path: normalize_path(&target),
        entries,
    })
}

/// Returns `FileEntry` metadata for each existing path in `paths` (silently skipping missing ones).
pub fn stat_entries(paths: &[String]) -> Vec<FileEntry> {
    let mut entries = Vec::with_capacity(paths.len());
    for raw in paths {
        let p = Path::new(raw);
        // Keep dangling links visible to the conflict prompt even without target metadata.
        let Ok(meta) = fs::metadata(p).or_else(|_| fs::symlink_metadata(p)) else {
            continue;
        };
        let Some(name_os) = p.file_name() else {
            continue;
        };
        let name = name_os.to_string_lossy().into_owned();
        let is_dir = meta.is_dir();
        let is_hidden = is_entry_hidden(&name, Some(&meta));
        let size = if is_dir { 0.0 } else { meta.len() as f64 };
        let modified_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as f64)
            .unwrap_or(0.0);
        let extension = if is_dir {
            String::new()
        } else {
            p.extension()
                .and_then(|e| e.to_str())
                .map(|e| e.to_ascii_lowercase())
                .unwrap_or_default()
        };
        let kind = classify_kind(is_dir, &extension);
        let has_custom_icon = has_custom_folder_icon(is_dir, Some(&meta));
        entries.push(FileEntry {
            name,
            path: p.to_string_lossy().into_owned(),
            is_dir,
            is_hidden,
            size,
            modified_ms,
            extension,
            kind,
            has_custom_icon,
        });
    }
    entries
}

pub fn parent_dir(path: &str) -> Option<String> {
    let p = Path::new(path);
    p.parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .map(|parent| parent.to_string_lossy().into_owned())
}

pub fn split_path_segments(path: &str) -> Vec<PathSegment> {
    let p = Path::new(path);
    let mut segments = Vec::new();
    let mut current = PathBuf::new();

    for comp in p.components() {
        match comp {
            Component::Prefix(prefix) => {
                current.push(prefix.as_os_str());
            }
            Component::RootDir => {
                current.push(comp.as_os_str());
                let full = current.to_string_lossy().into_owned();
                let label = full.trim_end_matches(['\\', '/']).to_owned();
                let display = if label.is_empty() { "/".to_owned() } else { label };
                segments.push(PathSegment {
                    label: display,
                    path: full,
                });
            }
            Component::Normal(part) => {
                current.push(part);
                segments.push(PathSegment {
                    label: part.to_string_lossy().into_owned(),
                    path: current.to_string_lossy().into_owned(),
                });
            }
            Component::CurDir | Component::ParentDir => {}
        }
    }

    if segments.is_empty() && !path.is_empty() {
        segments.push(PathSegment {
            label: path.to_owned(),
            path: path.to_owned(),
        });
    }
    segments
}

/// An entry occupies its name even if it points to a missing target. Propagate
/// inspection failures so an inaccessible entry never looks like a free name.
pub(crate) fn entry_metadata(path: &Path) -> Result<Option<fs::Metadata>, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Could not inspect “{}”: {e}", path.display())),
    }
}

pub(crate) fn entry_exists(path: &Path) -> Result<bool, String> {
    Ok(entry_metadata(path)?.is_some())
}

pub fn create_dir(parent: &str, name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    validate_entry_name(trimmed)?;
    let target = Path::new(parent).join(trimmed);
    if entry_exists(&target)? {
        return Err(format!("“{trimmed}” already exists."));
    }
    fs::create_dir(&target).map_err(|e| format!("Could not create folder: {e}"))?;
    Ok(target.to_string_lossy().into_owned())
}

pub fn create_file(parent: &str, name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    validate_entry_name(trimmed)?;
    let target = Path::new(parent).join(trimmed);
    if entry_exists(&target)? {
        return Err(format!("“{trimmed}” already exists."));
    }
    fs::File::create_new(&target).map_err(|e| format!("Could not create file: {e}"))?;
    Ok(target.to_string_lossy().into_owned())
}

pub fn write_text_file(path: &str, content: &str) -> Result<(), String> {
    fs::write(path, content.as_bytes()).map_err(|e| format!("Could not write \"{path}\": {e}"))
}

pub fn rename_entry(path: &str, new_name: &str) -> Result<String, String> {
    let trimmed = new_name.trim();
    validate_entry_name(trimmed)?;
    let src = Path::new(path);
    let parent = src
        .parent()
        .ok_or_else(|| "Cannot rename a root directory.".to_owned())?;
    let dst = parent.join(trimmed);
    if dst == src {
        return Ok(path.to_owned());
    }
    if entry_exists(&dst)? {
        return Err(format!("“{trimmed}” already exists."));
    }
    fs::rename(src, &dst).map_err(|e| format!("Could not rename: {e}"))?;
    Ok(dst.to_string_lossy().into_owned())
}

pub fn delete_entries(paths: &[String]) -> Result<u32, String> {
    crate::watch::unwatch_under(paths);
    let mut count = 0u32;
    for p in paths {
        let target = Path::new(p);
        if !target.exists() {
            continue;
        }
        if target.is_dir() {
            fs::remove_dir_all(target).map_err(|e| format!("Could not delete “{p}”: {e}"))?;
        } else {
            fs::remove_file(target).map_err(|e| format!("Could not delete “{p}”: {e}"))?;
        }
        count += 1;
    }
    Ok(count)
}

pub fn copy_entries(sources: &[String], dest_dir: &str) -> Result<u32, String> {
    Ok(copy_entries_detailed(sources, dest_dir)?.len() as u32)
}

pub fn copy_entries_detailed(
    sources: &[String],
    dest_dir: &str,
) -> Result<Vec<TransferPair>, String> {
    legacy_transfer(sources, dest_dir, TransferKind::Copy)
}

pub fn move_entries(sources: &[String], dest_dir: &str) -> Result<u32, String> {
    let pairs = move_entries_detailed(sources, dest_dir)?;
    // Count-only callers cannot inspect a committed pair's cleanup warning.
    for pair in &pairs {
        if let Some(warning) = &pair.cleanup {
            return Err(source_cleanup_error(&pair.from, &pair.to, warning));
        }
    }
    Ok(pairs.len() as u32)
}

pub fn move_entries_detailed(
    sources: &[String],
    dest_dir: &str,
) -> Result<Vec<TransferPair>, String> {
    legacy_transfer(sources, dest_dir, TransferKind::Move)
}

// Older count/pair APIs skip missing sources and surface the first error.
fn legacy_transfer(
    sources: &[String],
    dest_dir: &str,
    kind: TransferKind,
) -> Result<Vec<TransferPair>, String> {
    let dest = Path::new(dest_dir);
    if !dest.is_dir() {
        return Err(format!("Destination “{dest_dir}” is not a directory."));
    }
    let mut completed = Vec::new();
    for source in sources {
        if entry_exists(Path::new(source))? {
            completed.push(transfer_one(source, dest, kind)?);
        }
    }
    Ok(completed)
}

pub fn transfer_entries(sources: &[String], dest_dir: &str, kind: TransferKind) -> TransferResult {
    let mut completed = Vec::new();
    let dest = Path::new(dest_dir);
    if !dest.is_dir() {
        return TransferResult {
            completed,
            error: Some(format!("Destination “{dest_dir}” is not a directory.")),
        };
    }
    for source in sources {
        match transfer_one(source, dest, kind) {
            Ok(pair) => completed.push(pair),
            Err(reason) => {
                return TransferResult {
                    completed,
                    error: Some(format!("“{source}”: {reason}")),
                };
            }
        }
    }
    TransferResult {
        completed,
        error: None,
    }
}

fn transfer_one(source: &str, dest: &Path, kind: TransferKind) -> Result<TransferPair, String> {
    transfer_with_policy(source, dest, kind, ConflictPolicy::KeepBoth)?
        .ok_or_else(|| format!("Unexpectedly skipped “{source}”."))
}

static TEMP_REPLACE_COUNTER: AtomicU64 = AtomicU64::new(1);

fn unique_temp_backup(dest_dir: &Path) -> Result<PathBuf, String> {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    loop {
        let seq = TEMP_REPLACE_COUNTER.fetch_add(1, Ordering::Relaxed);
        let candidate = dest_dir.join(format!(".velofiles_replace_tmp_{stamp}_{seq}"));
        if !entry_exists(&candidate)? {
            return Ok(candidate);
        }
    }
}

#[cfg(windows)]
pub(crate) fn clear_readonly_attribute(path: &Path) {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_READONLY, GetFileAttributesW, INVALID_FILE_ATTRIBUTES, SetFileAttributesW,
    };
    use windows::core::PCWSTR;
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    // GetFileAttributesW/SetFileAttributesW operate on the entry itself without following links.
    let attrs = unsafe { GetFileAttributesW(PCWSTR(wide.as_ptr())) };
    if attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_READONLY.0) != 0 {
        let _ = unsafe { SetFileAttributesW(PCWSTR(wide.as_ptr()), windows::Win32::Storage::FileSystem::FILE_FLAGS_AND_ATTRIBUTES(attrs & !FILE_ATTRIBUTE_READONLY.0)) };
    }
}

#[cfg(not(windows))]
pub(crate) fn clear_readonly_attribute(_path: &Path) {}

fn remove_dir_all_safe(path: &Path) -> std::io::Result<()> {
    match fs::remove_dir_all(path) {
        Ok(()) => Ok(()),
        Err(e) if cfg!(windows) && e.kind() == std::io::ErrorKind::PermissionDenied => {
            // Clear read-only attributes bottom-up without traversing links.
            let mut stack = vec![path.to_path_buf()];
            let mut dirs = Vec::new();
            while let Some(dir) = stack.pop() {
                clear_readonly_attribute(&dir);
                dirs.push(dir.clone());
                if let Ok(entries) = fs::read_dir(&dir) {
                    for entry in entries.flatten() {
                        let child = entry.path();
                        clear_readonly_attribute(&child);
                        let Ok(meta) = fs::symlink_metadata(&child) else {
                            continue;
                        };
                        #[cfg(windows)]
                        let is_link = {
                            use std::os::windows::fs::FileTypeExt;
                            meta.file_type().is_symlink_dir()
                                || meta.file_type().is_symlink_file()
                                || (is_reparse_point(&meta)
                                    && redirects_path(&child, &meta).unwrap_or(true))
                        };
                        #[cfg(not(windows))]
                        let is_link = meta.file_type().is_symlink();
                        if !is_link && meta.is_dir() {
                            stack.push(child);
                        }
                    }
                }
            }
            for dir in dirs.into_iter().rev() {
                clear_readonly_attribute(&dir);
            }
            fs::remove_dir_all(path)
        }
        Err(e) => Err(e),
    }
}

fn remove_path_impl(path: &Path) -> std::io::Result<()> {
    let meta = fs::symlink_metadata(path)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileTypeExt;
        // Directory links need RemoveDirectoryW even after their targets disappear.
        if meta.file_type().is_symlink_dir() || (meta.is_dir() && redirects_path(path, &meta)?) {
            return match fs::remove_dir(path) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
                    clear_readonly_attribute(path);
                    fs::remove_dir(path)
                }
                Err(e) => Err(e),
            };
        }
    }
    if meta.is_dir() {
        remove_dir_all_safe(path)
    } else {
        match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(e) if cfg!(windows) && e.kind() == std::io::ErrorKind::PermissionDenied => {
                clear_readonly_attribute(path);
                fs::remove_file(path)
            }
            Err(e) => Err(e),
        }
    }
}

pub(crate) fn same_existing_path(a: &Path, b: &Path) -> bool {
    // Compare canonical parents + entry names so symlinks are not dereferenced
    // onto their targets and dangling links still compare case-insensitively on Windows.
    if let (Some(ap), Some(an), Some(bp), Some(bn)) =
        (a.parent(), a.file_name(), b.parent(), b.file_name())
        && let (Ok(cap), Ok(cbp)) = (ap.canonicalize(), bp.canonicalize())
    {
        if cap != cbp {
            return false;
        }
        #[cfg(windows)]
        return an.to_string_lossy().eq_ignore_ascii_case(&bn.to_string_lossy());
        #[cfg(not(windows))]
        return an == bn;
    }
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => {
            #[cfg(windows)]
            {
                a.to_string_lossy().eq_ignore_ascii_case(&b.to_string_lossy())
            }
            #[cfg(not(windows))]
            {
                a == b
            }
        }
    }
}

pub fn transfer_entry_with_policy(
    source: &str,
    dest_dir: &str,
    kind: TransferKind,
    policy: ConflictPolicy,
) -> Result<Option<TransferPair>, String> {
    let dest = Path::new(dest_dir);
    if !dest.is_dir() {
        return Err(format!("Destination “{dest_dir}” is not a directory."));
    }
    transfer_with_policy(source, dest, kind, policy)
}

fn transfer_with_policy(
    source: &str,
    dest: &Path,
    kind: TransferKind,
    policy: ConflictPolicy,
) -> Result<Option<TransferPair>, String> {
    let src = Path::new(source);
    let Some((dst, overwrite)) = resolve_transfer_target(src, dest, policy)? else {
        return Ok(None);
    };
    let (cleanup, copy_snapshot) = transfer_target(src, &dst, kind, overwrite, |log| {
        copy_recursive(src, &dst, log)
    })?;
    Ok(Some(TransferPair {
        cleanup,
        copy_snapshot,
        from: source.to_owned(),
        to: dst.to_string_lossy().into_owned(),
    }))
}

/// Both sequential transfer paths must agree which items actually replace an existing target.
pub(crate) fn resolve_transfer_target(
    src: &Path,
    dest: &Path,
    policy: ConflictPolicy,
) -> Result<Option<(PathBuf, bool)>, String> {
    let metadata = fs::symlink_metadata(src).map_err(|e| e.to_string())?;
    let name = src
        .file_name()
        .ok_or_else(|| format!("Invalid source path: {}", src.display()))?;
    if metadata.is_dir() && copy_metadata(src)? == CopyEntry::Directory {
        let parent = dest.canonicalize().map_err(|e| e.to_string())?;
        let original = src.canonicalize().map_err(|e| e.to_string())?;
        if parent.starts_with(original) {
            return Err("Cannot transfer a folder into itself.".to_owned());
        }
    }
    let exact_dst = dest.join(name);
    let (dst, overwrite) = if !entry_exists(&exact_dst)? {
        (exact_dst, false)
    } else {
        match policy {
            ConflictPolicy::Skip => return Ok(None),
            ConflictPolicy::KeepBoth => (
                unique_destination(dest, &name.to_string_lossy(), None)?,
                false,
            ),
            ConflictPolicy::Overwrite => {
                if same_existing_path(src, &exact_dst) {
                    return Err("Cannot overwrite an item with itself.".to_owned());
                }
                (exact_dst, true)
            }
        }
    };
    Ok(Some((dst, overwrite)))
}

fn source_cleanup_error(src: &str, dst: &str, warning: &TransferCleanup) -> String {
    if let Some(reason) = warning.detail.strip_prefix("MOVE_CLEANUP_STOPPED: ") {
        return format!("Move cleanup stopped at “{src}”. Check destination “{dst}”: {reason}");
    }
    format!(
        "Copy kept at “{dst}”. Source cleanup incomplete at “{src}”: {}",
        warning.detail
    )
}

/// Moves `from` to the exact destination path `to` (failing if `to` already exists).
pub fn move_exact(from: &str, to: &str) -> Result<(), String> {
    if let Some(warning) = move_exact_detailed(from, to)? {
        return Err(source_cleanup_error(from, to, &warning));
    }
    Ok(())
}

/// Undo/redo must consume a committed move even when some source entries remain.
pub(crate) fn move_exact_detailed(from: &str, to: &str) -> Result<Option<TransferCleanup>, String> {
    let src = Path::new(from);
    if !entry_exists(src)? {
        return Err(format!("“{from}” no longer exists."));
    }
    let dst = Path::new(to);
    if src == dst {
        return Ok(None);
    }
    if entry_exists(dst)? {
        return Err(format!("Destination “{to}” already exists."));
    }
    if let Some(parent) = dst.parent()
        && !parent.is_dir()
    {
        return Err(format!("Destination folder “{}” does not exist.", parent.display()));
    }
    transfer_target(src, dst, TransferKind::Move, false, |log| {
        copy_recursive(src, dst, log)
    })
    .map(|(cleanup, _)| cleanup)
}

pub(crate) enum Placement {
    Complete,
    CopiedAcrossVolumes(MoveManifest),
}

/// Only an unsuccessful placement can roll back an overwrite. Once source cleanup starts,
/// the new destination can be the only remaining copy of some files.
pub(crate) fn transfer_target<E: From<String> + std::fmt::Display>(
    src: &Path,
    dst: &Path,
    kind: TransferKind,
    overwrite: bool,
    copy: impl FnOnce(&CopyLog<'_>) -> Result<(), E>,
) -> Result<(Option<TransferCleanup>, Option<String>), E> {
    let backup = if overwrite {
        let parent = dst.parent().ok_or_else(|| "Missing destination parent".to_owned())?;
        let path = unique_temp_backup(parent)?;
        fs::rename(dst, &path)
            .map_err(|e| format!("Could not prepare overwrite for “{}”: {e}", dst.display()))?;
        Some(path)
    } else {
        None
    };

    let mut copy_snapshot = None;
    let placement = match kind {
        TransferKind::Copy => {
            let log = if overwrite {
                CopyLog::None
            } else {
                CopyLog::Undo(CopySnapshot::new())
            };
            copy(&log).map(|_| {
                if let CopyLog::Undo(snapshot) = log {
                    copy_snapshot = snapshot.finish();
                }
                Placement::Complete
            })
        }
        TransferKind::Move => match fs::rename(src, dst) {
            Ok(()) => Ok(Placement::Complete),
            Err(e) if e.kind() == std::io::ErrorKind::CrossesDevices => {
                let manifest = MoveManifest::new();
                let copied = copy(&CopyLog::Move(&manifest));
                copied.map(|_| Placement::CopiedAcrossVolumes(manifest))
            }
            Err(e) => Err(E::from(format!("Could not move “{}”: {e}", src.display()))),
        },
    };
    finish_transfer(src, dst, backup.as_deref(), placement).map(|cleanup| (cleanup, copy_snapshot))
}

pub(crate) fn finish_transfer<E: From<String> + std::fmt::Display>(
    src: &Path,
    dst: &Path,
    backup: Option<&Path>,
    placement: Result<Placement, E>,
) -> Result<Option<TransferCleanup>, E> {
    let remove_source = match placement {
        Ok(Placement::Complete) => None,
        Ok(Placement::CopiedAcrossVolumes(manifest)) => Some(manifest),
        Err(err) => {
            // Copy routines clean up their own incomplete output. Never remove a
            // destination that may have been created by another operation.
            if let Some(old) = backup {
                let restore = match entry_exists(dst) {
                    Ok(false) => fs::rename(old, dst).map_err(|e| e.to_string()),
                    Ok(true) => Err(format!("Destination “{}” already exists.", dst.display())),
                    Err(e) => Err(e),
                };
                if let Err(e) = restore {
                    let reason = err.to_string();
                    return Err(format!(
                        "{}. Could not restore “{}” from backup “{}”: {e}",
                        reason.trim_end_matches('.'),
                        dst.display(),
                        old.display()
                    )
                    .into());
                }
            }
            return Err(err);
        }
    };
    // The destination has been committed. Returning Err here would discard the
    // pair, allowing a later paste to repeat a move whose source is already partial.
    let warning = |stage, error: std::io::Error| TransferCleanup {
        stage,
        backup_path: backup.map(|old| old.to_string_lossy().into_owned()),
        detail: error.to_string(),
    };
    if let Some(manifest) = remove_source
        && let Err(e) = manifest.remove_sources(src, dst)
    {
        return Ok(Some(warning(CleanupStage::Source, e)));
    }
    if let Some(old) = backup
        && let Err(e) = remove_path_impl(old)
    {
        return Ok(Some(warning(CleanupStage::Backup, e)));
    }
    Ok(None)
}

pub fn classify_kind(is_dir: bool, ext: &str) -> FileKind {
    if is_dir {
        return FileKind::Folder;
    }
    match ext {
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "bmp" | "ico" | "heic" | "avif" => {
            FileKind::Image
        }
        "rs" | "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "py" | "go" | "c" | "cc" | "cpp"
        | "h" | "hpp" | "java" | "cs" | "swift" | "kt" | "rb" | "php" | "json" | "toml"
        | "yaml" | "yml" | "xml" | "html" | "css" | "scss" | "sql" | "sh" | "ps1" | "bat"
        | "cmd" | "lock" | "ini" | "cfg" => FileKind::Code,
        "md" | "txt" | "pdf" | "doc" | "docx" | "rtf" | "odt" | "xls" | "xlsx" | "csv" | "ppt"
        | "pptx" | "log" => FileKind::Document,
        "zip" | "tar" | "gz" | "tgz" | "bz2" | "xz" | "7z" | "rar" | "zst" => FileKind::Archive,
        "mp3" | "wav" | "flac" | "aac" | "m4a" | "ogg" | "opus" => FileKind::Audio,
        // Video containers. Windows Explorer lists these as video, and third-party codec and
        // thumbnail packs (K-Lite, Icaros, FFmpeg-based providers, ...) register poster providers
        // for many more, so this covers every widely used container family instead of the handful
        // NSH's own `<Video>` renderer can play. Note that `ts` stays a TypeScript file.
        "mp4" | "m4v" | "mov" | "qt" | "mkv" | "mk3d" | "webm" | "avi" | "divx" | "xvid"
        | "wmv" | "asf" | "dvr-ms" | "wtv" | "flv" | "f4v" | "mpg" | "mpeg" | "mpe" | "m1v"
        | "m2v" | "m2p" | "m2t" | "mts" | "m2ts" | "vob" | "evo" | "ogv" | "ogm" | "rm"
        | "rmvb" | "rv" | "3gp" | "3g2" | "amv" | "mxf" | "braw" | "r3d" | "dv" | "hdv"
        | "tod" | "dav" | "h264" | "h265" | "264" | "265" | "hevc" | "avc" | "nsv" | "ivf"
        | "y4m" | "mvi" | "roq" => FileKind::Video,
        "exe" | "msi" | "dll" | "so" | "dylib" | "app" | "bin" | "deb" | "rpm" => {
            FileKind::Executable
        }
        _ => FileKind::File,
    }
}

pub(crate) fn unique_destination(
    dest_dir: &Path,
    name: &str,
    reserved: Option<&std::collections::HashSet<String>>,
) -> Result<PathBuf, String> {
    let is_reserved = |path: &Path| {
        reserved.is_some_and(|names| names.contains(&path.to_string_lossy().to_ascii_lowercase()))
    };
    let initial = dest_dir.join(name);
    if !is_reserved(&initial) && !entry_exists(&initial)? {
        return Ok(initial);
    }
    let path = Path::new(name);
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or(name);
    let ext = path.extension().and_then(|e| e.to_str());

    for n in 1u64.. {
        let candidate_name = match ext {
            Some(e) if !e.is_empty() => {
                if n == 1 {
                    format!("{stem} - Copy.{e}")
                } else {
                    format!("{stem} - Copy ({n}).{e}")
                }
            }
            _ => {
                if n == 1 {
                    format!("{name} - Copy")
                } else {
                    format!("{name} - Copy ({n})")
                }
            }
        };
        let candidate = dest_dir.join(candidate_name);
        if !is_reserved(&candidate) && !entry_exists(&candidate)? {
            return Ok(candidate);
        }
    }
    unreachable!("exhausted available copy names")
}

#[cfg(windows)]
pub(crate) fn is_reparse_point(meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
    meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0
}

#[cfg(windows)]
fn redirects_path(path: &Path, meta: &fs::Metadata) -> std::io::Result<bool> {
    if !is_reparse_point(meta) {
        return Ok(false);
    }
    Ok(redirects_name(reparse_tag(&open_reparse_point(path)?)?))
}

#[cfg(windows)]
pub(crate) fn open_reparse_point(path: &Path) -> std::io::Result<fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    };
    fs::OpenOptions::new()
        .read(true)
        .access_mode(0)
        .custom_flags((FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS).0)
        .open(path)
}

#[cfg(windows)]
pub(crate) fn redirects_name(tag: u32) -> bool {
    const NAME_SURROGATE: u32 = 0x2000_0000;
    tag & NAME_SURROGATE != 0
}

#[cfg(windows)]
pub(crate) fn reparse_tag(file: &fs::File) -> std::io::Result<u32> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_TAG_INFO, FileAttributeTagInfo, GetFileInformationByHandleEx,
    };
    let mut tag = FILE_ATTRIBUTE_TAG_INFO::default();
    // The handle references the link itself and the output buffer lives through the call.
    unsafe {
        GetFileInformationByHandleEx(
            HANDLE(file.as_raw_handle()),
            FileAttributeTagInfo,
            (&mut tag as *mut FILE_ATTRIBUTE_TAG_INFO).cast(),
            std::mem::size_of_val(&tag) as u32,
        )
    }
    .map_err(std::io::Error::other)?;
    Ok(tag.ReparseTag)
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum CopyEntry {
    Directory,
    File(u64),
    Link,
}

pub(crate) fn copy_metadata(path: &Path) -> Result<CopyEntry, String> {
    let inspect_error = |e| format!("Could not inspect “{}”: {e}", path.display());
    let meta = fs::symlink_metadata(path).map_err(inspect_error)?;
    #[cfg(windows)]
    let redirect = meta.is_symlink() || redirects_path(path, &meta).map_err(inspect_error)?;
    #[cfg(not(windows))]
    let redirect = meta.is_symlink();
    if redirect {
        Ok(CopyEntry::Link)
    } else if meta.is_dir() {
        Ok(CopyEntry::Directory)
    } else if meta.is_file() {
        Ok(CopyEntry::File(meta.len()))
    } else {
        // A named pipe may block forever if opened as an ordinary file.
        Err(format!("Cannot copy special file “{}”.", path.display()))
    }
}

/// Visit directories parent-first. A link is never added to the directory stack.
pub(crate) fn walk_copy_tree<E: From<String>>(
    root: &Path,
    check: impl Fn() -> Result<(), E>,
    mut visit: impl FnMut(&Path, CopyEntry) -> Result<(), E>,
) -> Result<(), E> {
    let mut pending = vec![root.to_owned()];
    while let Some(dir) = pending.pop() {
        check()?;
        if copy_metadata(&dir)? != CopyEntry::Directory {
            return Err(format!("Source directory changed: “{}”", dir.display()).into());
        }
        let entries = fs::read_dir(&dir)
            .map_err(|e| format!("Could not read “{}”: {e}", dir.display()))?;
        for entry in entries {
            check()?;
            let path = entry.map_err(|e| e.to_string())?.path();
            let meta = copy_metadata(&path)?;
            visit(&path, meta)?;
            if meta == CopyEntry::Directory {
                pending.push(path);
            }
        }
    }
    Ok(())
}

fn copy_recursive(src: &Path, dst: &Path, log: &CopyLog<'_>) -> Result<(), String> {
    match copy_metadata(src)? {
        CopyEntry::Directory => {}
        CopyEntry::Link => return copy_link(src, dst, log),
        CopyEntry::File(_) => return copy_file(src, dst, log),
    }

    let pending = log.begin(src);
    // Reserve a new destination before writing so cleanup only touches our own output.
    fs::create_dir(dst).map_err(|e| format!("Could not create directory: {e}"))?;
    pending.finish(dst, None);
    let copied = walk_copy_tree(
        src,
        || Ok(()),
        |child, meta| {
            let target = dst.join(child.strip_prefix(src).map_err(|e| e.to_string())?);
            match meta {
                CopyEntry::Directory => {}
                CopyEntry::Link => return copy_link(child, &target, log),
                CopyEntry::File(_) => return copy_file(child, &target, log),
            }
            let pending = log.begin(child);
            fs::create_dir(&target).map_err(|e| format!("Could not create directory: {e}"))?;
            pending.finish(&target, None);
            Ok(())
        },
    );
    if let Err(err) = copied {
        if let Err(cleanup) = fs::remove_dir_all(dst) {
            return Err(format!(
                "{err} (also failed to clean up incomplete copy at “{}”: {cleanup})",
                dst.display()
            ));
        }
        return Err(err);
    }
    Ok(())
}

pub(crate) fn copy_options() -> fs::OpenOptions {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows::Win32::Storage::FileSystem::FILE_SHARE_READ;
        // Other readers are compatible. A writer or deleter must wait for close.
        let mut options = fs::OpenOptions::new();
        options.share_mode(FILE_SHARE_READ.0);
        options
    }
    #[cfg(not(windows))]
    fs::OpenOptions::new()
}

fn copy_link(src: &Path, dst: &Path, log: &CopyLog<'_>) -> Result<(), String> {
    crate::copy_link::copy(src, dst, log)
        .map_err(|e| format!("Could not preserve link “{}”: {e}", src.display()))
}

fn copy_file(src: &Path, dst: &Path, log: &CopyLog<'_>) -> Result<(), String> {
    if !matches!(copy_metadata(src)?, CopyEntry::File(_)) {
        return Err(format!("Source file changed: “{}”", src.display()));
    }
    let pending = log.begin(src);
    // Keep the source stable while the platform copy preserves file metadata.
    #[cfg(windows)]
    let _source = copy_options()
        .read(true)
        .open(src)
        .map_err(|e| format!("Could not read “{}”: {e}", src.display()))?;
    fs::File::create_new(dst).map_err(|e| format!("Could not create file: {e}"))?;
    if let Err(e) = fs::copy(src, dst) {
        let base = format!("Could not copy file: {e}");
        if let Err(cleanup) = fs::remove_file(dst) {
            return Err(format!(
                "{base} (also failed to clean up incomplete copy at “{}”: {cleanup})",
                dst.display()
            ));
        }
        return Err(base);
    }
    pending.finish(dst, None);
    Ok(())
}

fn normalize_path(path: &Path) -> String {
    let s = path.to_string_lossy().into_owned();
    if s.len() > 3 && (s.ends_with('\\') || s.ends_with('/')) {
        s.trim_end_matches(['\\', '/']).to_owned()
    } else {
        s
    }
}

#[cfg(windows)]
fn is_windows_reserved_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name).trim_end_matches(' ');
    let upper = stem.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn validate_entry_name(name: &str) -> Result<(), String> {
    if name.is_empty() {
        return Err("Name cannot be empty.".to_owned());
    }
    if name == "." || name == ".." {
        return Err("Invalid name.".to_owned());
    }
    if name.contains(['/', '\\', '\0']) {
        return Err("Name cannot contain path separators.".to_owned());
    }
    #[cfg(windows)]
    {
        if name
            .chars()
            .any(|c| matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|') || (c as u32) < 0x20)
        {
            return Err(
                "Name cannot contain invalid characters (\\ / : * ? \" < > |).".to_owned(),
            );
        }
        if name.ends_with('.') || name.ends_with(' ') {
            return Err("Name cannot end with a space or period.".to_owned());
        }
        if is_windows_reserved_device_name(name) {
            return Err(format!("“{name}” is a reserved device name."));
        }
    }
    Ok(())
}

/// Matches Windows Explorer's "Hide protected operating system files":
/// entries marked with both `FILE_ATTRIBUTE_HIDDEN` (0x2) and `FILE_ATTRIBUTE_SYSTEM` (0x4),
/// such as `desktop.ini`, `Thumbs.db`, `$RECYCLE.BIN`, and `System Volume Information`.
fn is_protected_system_entry(meta: Option<&fs::Metadata>) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
        const FILE_ATTRIBUTE_SYSTEM: u32 = 0x4;
        const SUPER_HIDDEN: u32 = FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM;
        if let Some(m) = meta {
            return (m.file_attributes() & SUPER_HIDDEN) == SUPER_HIDDEN;
        }
    }
    let _ = meta;
    false
}

/// On Windows, Explorer only queries custom folder icons (`desktop.ini`, Known Folders, OneDrive,
/// etc.) for directories carrying `FILE_ATTRIBUTE_READONLY` (0x1) or `FILE_ATTRIBUTE_SYSTEM` (0x4).
/// Checking the already-loaded metadata flags adds zero extra filesystem syscalls.
fn has_custom_folder_icon(is_dir: bool, meta: Option<&fs::Metadata>) -> Option<bool> {
    if !is_dir {
        return None;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_READONLY: u32 = 0x1;
        const FILE_ATTRIBUTE_SYSTEM: u32 = 0x4;
        if let Some(m) = meta {
            if (m.file_attributes() & (FILE_ATTRIBUTE_READONLY | FILE_ATTRIBUTE_SYSTEM)) != 0 {
                return Some(true);
            }
        }
    }
    let _ = meta;
    None
}

fn is_entry_hidden(name: &str, meta: Option<&fs::Metadata>) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
        let _ = name;
        if let Some(m) = meta {
            return (m.file_attributes() & FILE_ATTRIBUTE_HIDDEN) != 0;
        }
        false
    }
    #[cfg(not(windows))]
    {
        let _ = meta;
        name.starts_with('.')
    }
}

#[cfg(test)]
mod tests {
    use super::validate_entry_name;

    #[test]
    fn validates_entry_names_including_windows_illegal_characters() {
        assert!(validate_entry_name("report_2026.pdf").is_ok());
        assert!(validate_entry_name("").is_err());
        assert!(validate_entry_name("..").is_err());
        assert!(validate_entry_name("a/b").is_err());
        #[cfg(windows)]
        {
            assert!(validate_entry_name("a:b").unwrap_err().contains("invalid characters"));
            assert!(validate_entry_name("foo*bar").is_err());
            assert!(validate_entry_name("name.").unwrap_err().contains("space or period"));
            assert!(validate_entry_name("CON.txt").unwrap_err().contains("reserved device name"));
        }
    }
}
