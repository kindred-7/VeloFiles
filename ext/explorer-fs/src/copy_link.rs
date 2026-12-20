//! A link is a leaf. Read its stored target, never canonicalize or enumerate it.
use crate::copy_snapshot::CopyLog;
use std::{
    fs, io,
    path::{Path, PathBuf},
};

#[derive(Debug, PartialEq)]
pub(crate) enum Link {
    Symbolic {
        target: PathBuf,
        directory: bool,
    },
    #[cfg(windows)]
    Junction(Vec<u8>),
}

impl Link {
    pub(crate) fn read(path: &Path, meta: &fs::Metadata) -> io::Result<Option<Self>> {
        #[cfg(windows)]
        {
            if !crate::ops::is_reparse_point(meta) {
                return Ok(None);
            }
            Self::read_handle(path, meta, &crate::ops::open_reparse_point(path)?)
        }
        #[cfg(not(windows))]
        if meta.is_symlink() {
            Ok(Some(Self::Symbolic {
                target: fs::read_link(path)?,
                directory: false,
            }))
        } else {
            Ok(None)
        }
    }

    #[cfg(windows)]
    pub(crate) fn read_handle(
        path: &Path,
        meta: &fs::Metadata,
        file: &fs::File,
    ) -> io::Result<Option<Self>> {
        use std::os::windows::fs::MetadataExt;
        use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_DIRECTORY;
        use windows::Win32::System::SystemServices::{
            IO_REPARSE_TAG_MOUNT_POINT, IO_REPARSE_TAG_SYMLINK,
        };
        if !crate::ops::is_reparse_point(meta) {
            return Ok(None);
        }
        let tag = crate::ops::reparse_tag(file)?;
        if !crate::ops::redirects_name(tag) {
            return Ok(None);
        }
        let directory = meta.file_attributes() & FILE_ATTRIBUTE_DIRECTORY.0 != 0;
        match tag {
            IO_REPARSE_TAG_MOUNT_POINT if directory => {
                junction::read(file).map(Self::Junction).map(Some)
            }
            IO_REPARSE_TAG_SYMLINK => Ok(Some(Self::Symbolic {
                target: fs::read_link(path)?,
                directory,
            })),
            _ => Err(io::Error::other("Unsupported reparse point")),
        }
    }

    pub(crate) fn digest(&self) -> blake3::Hash {
        let mut hash = blake3::Hasher::new();
        match self {
            Self::Symbolic { target, directory } => {
                hash.update(&[0, *directory as u8]);
                hash.update(target.as_os_str().as_encoded_bytes());
            }
            #[cfg(windows)]
            Self::Junction(data) => {
                hash.update(&[1]);
                hash.update(data);
            }
        }
        hash.finalize()
    }

    fn create(&self, dst: &Path) -> io::Result<()> {
        match self {
            #[cfg(windows)]
            Self::Junction(data) => junction::create(dst, data),
            #[cfg(windows)]
            Self::Symbolic {
                target,
                directory: true,
            } => std::os::windows::fs::symlink_dir(target, dst),
            #[cfg(windows)]
            Self::Symbolic {
                target,
                directory: false,
            } => std::os::windows::fs::symlink_file(target, dst),
            #[cfg(unix)]
            Self::Symbolic { target, .. } => std::os::unix::fs::symlink(target, dst),
            #[cfg(not(any(unix, windows)))]
            _ => Err(io::Error::other("Unsupported link type")),
        }
    }
}

pub(crate) fn remove(path: &Path) -> io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_DIRECTORY;
        if fs::symlink_metadata(path)?.file_attributes() & FILE_ATTRIBUTE_DIRECTORY.0 != 0 {
            return fs::remove_dir(path);
        }
    }
    fs::remove_file(path)
}

pub(crate) fn copy(src: &Path, dst: &Path, log: &CopyLog<'_>) -> io::Result<()> {
    let pending = log.begin(src);
    let link = Link::read(src, &fs::symlink_metadata(src)?)?
        .ok_or_else(|| io::Error::other("Link changed during copy"))?;
    link.create(dst)?;
    pending.finish(dst, None);
    Ok(())
}

#[cfg(windows)]
mod junction {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use std::{fs, io, path::Path};
    use windows::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
            MAXIMUM_REPARSE_DATA_BUFFER_SIZE,
        },
        System::{
            IO::DeviceIoControl,
            Ioctl::{FSCTL_GET_REPARSE_POINT, FSCTL_SET_REPARSE_POINT},
            SystemServices::IO_REPARSE_TAG_MOUNT_POINT,
        },
    };

    pub(super) fn read(file: &fs::File) -> io::Result<Vec<u8>> {
        let mut data = vec![0u8; MAXIMUM_REPARSE_DATA_BUFFER_SIZE as usize];
        let mut used = 0;
        // Synchronous ioctl. The handle and output buffer live through the call.
        unsafe {
            DeviceIoControl(
                HANDLE(file.as_raw_handle()),
                FSCTL_GET_REPARSE_POINT,
                None,
                0,
                Some(data.as_mut_ptr().cast()),
                data.len() as u32,
                Some(&mut used),
                None,
            )
        }
        .map_err(io::Error::other)?;
        data.truncate(used as usize);
        // Mount points and junctions share a tag. Only clone local drive paths
        // (\??\D:\...), never a mounted volume or an arbitrary device name.
        if !is_junction(&data) {
            return Err(io::Error::other("Unsupported mount point"));
        }
        Ok(data)
    }

    fn is_junction(data: &[u8]) -> bool {
        if data.len() < 16 || data[..4] != IO_REPARSE_TAG_MOUNT_POINT.to_le_bytes() {
            return false;
        }
        // REPARSE_DATA_BUFFER stores lengths and offsets in bytes, relative
        // to the start of MountPointReparseBuffer.PathBuffer.
        let word = |i: usize| u16::from_le_bytes([data[i], data[i + 1]]) as usize;
        let start = 16 + word(8);
        let length = word(10);
        if word(4) + 8 != data.len()
            || start % 2 != 0
            || length % 2 != 0
            || length < 14
            || start + length > data.len()
        {
            return false;
        }
        let target = &data[start..start + length];
        target.starts_with(b"\\\0?\0?\0\\\0")
            && target[8].is_ascii_alphabetic()
            && &target[9..14] == b"\0:\0\\\0"
    }

    pub(super) fn create(dst: &Path, data: &[u8]) -> io::Result<()> {
        fs::create_dir(dst)?;
        let result = (|| {
            let dir = fs::OpenOptions::new()
                .write(true)
                .custom_flags((FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT).0)
                .share_mode(0)
                .open(dst)?;
            let mut used = 0;
            // Only a checked junction buffer from the filesystem reaches this call.
            unsafe {
                DeviceIoControl(
                    HANDLE(dir.as_raw_handle()),
                    FSCTL_SET_REPARSE_POINT,
                    Some(data.as_ptr().cast()),
                    data.len() as u32,
                    None,
                    0,
                    Some(&mut used),
                    None,
                )
            }
            .map_err(io::Error::other)
        })();
        if let Err(err) = result {
            // Never recursively remove a junction or somebody else's files.
            fs::remove_dir(dst).map_err(|cleanup| io::Error::other(format!("{err}; {cleanup}")))?;
            return Err(err);
        }
        Ok(())
    }
}
