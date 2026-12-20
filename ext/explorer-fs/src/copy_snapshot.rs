//! Copy undo records only entries created by the copy, never an after-the-fact
//! directory listing that might already contain unrelated files.
use crate::copy_link::Link;
use std::fs;
use std::io;
use std::path::Path;
use std::sync::Mutex;

pub(crate) struct CopySnapshot {
    // Workers may finish out of order. A failed inspection disables undo for this
    // item without turning an otherwise successful copy into an I/O failure.
    entries: Mutex<Option<Vec<[u8; 32]>>>,
}

impl CopySnapshot {
    pub(crate) fn new() -> Self {
        Self {
            entries: Mutex::new(Some(Vec::new())),
        }
    }

    pub(crate) fn record(&self, path: &Path, content: Option<blake3::Hash>) {
        let result = fingerprint(path, content);
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        match result {
            Ok((hash, _)) => {
                if let Some(entries) = &mut *guard {
                    entries.push(hash);
                }
            }
            Err(_) => *guard = None,
        }
    }

    pub(crate) fn finish(self) -> Option<String> {
        let entries = self.entries.into_inner().ok()??;
        Some(combine(entries))
    }
}

// A rename never constructs a log. Cross-volume moves record both identities
// during copying so cleanup cannot adopt files from a later directory listing.
pub(crate) enum CopyLog<'a> {
    None,
    Undo(CopySnapshot),
    Move(&'a MoveManifest),
}

pub(crate) enum PendingCopy<'a> {
    None,
    Undo(&'a CopySnapshot),
    Move(&'a MoveManifest, &'a Path, io::Result<Stamp>),
}

impl CopyLog<'_> {
    pub(crate) fn begin<'a>(&'a self, src: &'a Path) -> PendingCopy<'a> {
        match self {
            Self::None => PendingCopy::None,
            Self::Undo(snapshot) => PendingCopy::Undo(snapshot),
            Self::Move(manifest) => PendingCopy::Move(manifest, src, stamp(src)),
        }
    }
}

impl PendingCopy<'_> {
    pub(crate) fn finish(self, dst: &Path, content: Option<blake3::Hash>) {
        match self {
            Self::None => {}
            Self::Undo(snapshot) => snapshot.record(dst, content),
            Self::Move(manifest, src, before) => {
                let pair = before.and_then(|before| {
                    let after = stamp(dst)?;
                    if before.link != after.link
                        || before.file.map(|f| f.0) != after.file.map(|f| f.0)
                    {
                        return Err(io::Error::other("Copied size or type changed"));
                    }
                    Ok(MovedEntry {
                        src: src.to_owned(),
                        dst: dst.to_owned(),
                        before,
                        after,
                    })
                });
                let mut entries = manifest.entries.lock().unwrap_or_else(|e| e.into_inner());
                if let Ok(items) = &mut *entries {
                    match pair {
                        Ok(item) => items.push(item),
                        Err(err) => *entries = Err(err),
                    }
                }
            }
        }
    }
}

#[derive(PartialEq)]
pub(crate) struct Stamp {
    identity: (u64, u64),
    // Directory mtimes change as the copy populates them.
    file: Option<(u64, std::time::SystemTime)>,
    link: Option<blake3::Hash>,
}

fn stamp(path: &Path) -> io::Result<Stamp> {
    let (identity, entry) = inspect(path, false)?;
    let (file, link) = match entry {
        Entry::File(_, meta) => (Some((meta.len(), meta.modified()?)), None),
        Entry::Link(digest) => (None, Some(digest)),
        Entry::Directory => (None, None),
    };
    Ok(Stamp {
        identity,
        file,
        link,
    })
}

struct MovedEntry {
    src: std::path::PathBuf,
    dst: std::path::PathBuf,
    before: Stamp,
    after: Stamp,
}

impl MovedEntry {
    fn verify(&self) -> io::Result<()> {
        if stamp(&self.src)? != self.before || stamp(&self.dst)? != self.after {
            return Err(io::Error::other("Source or destination changed"));
        }
        Ok(())
    }
}

pub(crate) struct MoveManifest {
    entries: Mutex<io::Result<Vec<MovedEntry>>>,
}

impl MoveManifest {
    pub(crate) fn new() -> Self {
        Self {
            entries: Mutex::new(Ok(Vec::new())),
        }
    }

    pub(crate) fn remove_sources(self, src: &Path, dst: &Path) -> io::Result<()> {
        self.verify_and_remove(src, dst)
            .map_err(|err| io::Error::other(format!("MOVE_CLEANUP_STOPPED: {err}")))
    }

    fn verify_and_remove(self, src: &Path, dst: &Path) -> io::Result<()> {
        let entries = self
            .entries
            .into_inner()
            .map_err(|_| io::Error::other("Missing move records"))??;
        if !entries
            .first()
            .is_some_and(|root| root.src == src && root.dst == dst)
        {
            return Err(io::Error::other("Missing move root"));
        }
        // Verify the whole batch before deleting anything, including empty directories.
        let mut count = 1;
        for entry in &entries {
            entry.verify()?;
            if entry.before.file.is_none() && entry.before.link.is_none() {
                for child in fs::read_dir(&entry.src)? {
                    child?;
                    count += 1;
                }
            }
        }
        if count != entries.len() {
            return Err(io::Error::other("Source directory contents changed"));
        }
        // Parents are always recorded before children. Never recursively delete
        // a source tree: new arrivals must survive even after the initial check.
        for entry in entries.into_iter().rev() {
            entry.verify()?;
            let remove_once = || {
                if entry.before.link.is_some() {
                    crate::copy_link::remove(&entry.src)
                } else if entry.before.file.is_some() {
                    fs::remove_file(&entry.src)
                } else {
                    fs::remove_dir(&entry.src)
                }
            };
            match remove_once() {
                Ok(()) => {}
                Err(e) if cfg!(windows) && e.kind() == io::ErrorKind::PermissionDenied => {
                    crate::ops::clear_readonly_attribute(&entry.src);
                    remove_once()?;
                }
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }
}

fn combine(mut entries: Vec<[u8; 32]>) -> String {
    entries.sort_unstable();
    let mut hash = blake3::Hasher::new();
    for entry in entries {
        hash.update(&entry);
    }
    hash.finalize().to_hex().to_string()
}

#[cfg(windows)]
fn open_entry(path: &Path, need_content: bool) -> io::Result<fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    };
    let mut options = fs::OpenOptions::new();
    options
        .read(true)
        .custom_flags((FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT).0);
    if !need_content {
        // The streaming copy already hashed the bytes as it wrote them.
        options.access_mode(0);
    }
    options.open(path)
}

enum Entry {
    File(fs::File, fs::Metadata),
    Directory,
    Link(blake3::Hash),
}

fn inspect(path: &Path, need_content: bool) -> io::Result<((u64, u64), Entry)> {
    #[cfg(windows)]
    let handle = open_entry(path, need_content)?;
    #[cfg(windows)]
    let meta = handle.metadata()?;
    #[cfg(not(windows))]
    let meta = fs::symlink_metadata(path)?;

    // Unix must inspect the link before opening a file. On Windows the handle
    // was opened with OPEN_REPARSE_POINT, so even dangling links have an ID.
    #[cfg(windows)]
    let link = Link::read_handle(path, &meta, &handle)?;
    #[cfg(not(windows))]
    let link = Link::read(path, &meta)?;
    if let Some(link) = link {
        #[cfg(windows)]
        let id = identity(&handle, &meta)?;
        #[cfg(unix)]
        let id = unix_identity(&meta);
        #[cfg(not(any(unix, windows)))]
        return Err(io::Error::other("File identity unavailable"));
        #[cfg(any(windows, unix))]
        return Ok((id, Entry::Link(link.digest())));
    }
    if !meta.is_dir() && !meta.is_file() {
        return Err(io::Error::other("Cannot verify a link or special file"));
    }
    #[cfg(not(windows))]
    let handle = {
        let _ = need_content;
        fs::File::open(path)?
    };
    #[cfg(not(windows))]
    let meta = handle.metadata()?;
    let id = identity(&handle, &meta)?;
    if meta.is_dir() {
        Ok((id, Entry::Directory))
    } else {
        Ok((id, Entry::File(handle, meta)))
    }
}

#[cfg(windows)]
fn identity(file: &fs::File, _: &fs::Metadata) -> io::Result<(u64, u64)> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
    };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // The file owns the handle for the entire call.
    unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }
        .map_err(io::Error::other)?;
    let index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
    if index == 0 {
        return Err(io::Error::other("File identity unavailable"));
    }
    Ok((u64::from(info.dwVolumeSerialNumber), index))
}

#[cfg(unix)]
fn identity(_: &fs::File, meta: &fs::Metadata) -> io::Result<(u64, u64)> {
    Ok(unix_identity(meta))
}

#[cfg(unix)]
fn unix_identity(meta: &fs::Metadata) -> (u64, u64) {
    use std::os::unix::fs::MetadataExt;
    (meta.dev(), meta.ino())
}

#[cfg(not(any(unix, windows)))]
fn identity(_: &fs::File, _: &fs::Metadata) -> io::Result<(u64, u64)> {
    Err(io::Error::other("File identity unavailable"))
}

fn signed_nanos(time: std::time::SystemTime) -> i128 {
    match time.duration_since(std::time::UNIX_EPOCH) {
        Ok(delta) => delta.as_nanos() as i128,
        Err(e) => -(e.duration().as_nanos() as i128),
    }
}

fn fingerprint(path: &Path, content: Option<blake3::Hash>) -> io::Result<([u8; 32], bool)> {
    let ((volume, index), entry) = inspect(path, content.is_none())?;
    let mut hash = blake3::Hasher::new();
    hash.update(&volume.to_le_bytes());
    hash.update(&index.to_le_bytes());
    let is_dir = matches!(entry, Entry::Directory);
    match entry {
        Entry::Link(digest) if content.is_none() => {
            hash.update(&[2]);
            hash.update(digest.as_bytes());
        }
        Entry::Directory if content.is_none() => {
            hash.update(&[1]);
        }
        Entry::File(file, meta) => {
            hash.update(&[0]);
            hash.update(&meta.len().to_le_bytes());
            let modified = meta.modified()?;
            hash.update(&signed_nanos(modified).to_le_bytes());
            let digest = match content {
                Some(digest) => digest,
                None => {
                    let digest = blake3::Hasher::new().update_reader(&file)?.finalize();
                    let after = file.metadata()?;
                    if after.len() != meta.len() || after.modified()? != modified {
                        return Err(io::Error::other("File changed during verification"));
                    }
                    digest
                }
            };
            hash.update(digest.as_bytes());
        }
        _ => return Err(io::Error::other("File changed during verification")),
    }
    hash.update(path.as_os_str().as_encoded_bytes());
    Ok((*hash.finalize().as_bytes(), is_dir))
}

pub(crate) fn matches(path: &Path, expected: &str) -> io::Result<bool> {
    let mut pending = vec![path.to_owned()];
    let mut entries = Vec::new();
    while let Some(next) = pending.pop() {
        let (entry, is_dir) = fingerprint(&next, None)?;
        entries.push(entry);
        if is_dir {
            for child in fs::read_dir(next)? {
                pending.push(child?.path());
            }
        }
    }
    Ok(combine(entries) == expected)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, UNIX_EPOCH};

    #[test]
    fn pre_epoch_file_can_be_verified_and_distinguished_from_post_epoch() {
        let root = crate::tests::make_temp_dir("snapshot_time");
        let path = root.join("old.txt");
        let file = fs::File::create(&path).unwrap();
        let delta = Duration::from_secs(86400);
        file.set_modified(UNIX_EPOCH - delta).unwrap();
        drop(file);
        let snapshot = CopySnapshot::new();
        snapshot.record(&path, None);
        let expected = snapshot.finish().unwrap();
        assert!(matches(&path, &expected).unwrap());
        fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(UNIX_EPOCH + delta)
            .unwrap();
        assert!(!matches(&path, &expected).unwrap());
        fs::remove_dir_all(root).unwrap();
    }
}
