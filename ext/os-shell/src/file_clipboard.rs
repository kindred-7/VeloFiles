//! File interoperability with Explorer and the Windows desktop.
use crate::drag_out::{build_dropfiles_bytes, normalize_drag_path};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL, HWND};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardSequenceNumber, OpenClipboard,
    RegisterClipboardFormatW, SetClipboardData,
};
use windows::Win32::System::Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock};
use windows::Win32::System::Ole::{CF_HDROP, DROPEFFECT_COPY, DROPEFFECT_MOVE};
use windows::Win32::UI::Shell::CFSTR_PREFERREDDROPEFFECT;
use windows::core::Result;

pub fn sequence() -> u32 {
    unsafe { GetClipboardSequenceNumber() }
}

struct Block(HGLOBAL);

impl Drop for Block {
    fn drop(&mut self) {
        unsafe {
            let _ = GlobalFree(self.0);
        }
    }
}

impl Block {
    fn new(bytes: &[u8]) -> Result<Self> {
        unsafe {
            let block = Self(GlobalAlloc(GMEM_MOVEABLE, bytes.len())?);
            let ptr = GlobalLock(block.0);
            if ptr.is_null() {
                return Err(windows::core::Error::from_win32());
            }
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr.cast(), bytes.len());
            let _ = GlobalUnlock(block.0);
            Ok(block)
        }
    }

    fn publish(self, format: u32) -> Result<()> {
        unsafe {
            SetClipboardData(format, HANDLE(self.0.0))?;
        }
        // Windows takes ownership only on success.
        std::mem::forget(self);
        Ok(())
    }
}

struct Open;
impl Drop for Open {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseClipboard();
        }
    }
}

fn publish(owner: HWND, paths: &[String], cut: bool, expected: u32) -> Result<u32> {
    let format = unsafe { RegisterClipboardFormatW(CFSTR_PREFERREDDROPEFFECT) };
    if format == 0 || owner.is_invalid() {
        return Ok(0);
    }
    // Allocate both formats before replacing any existing clipboard contents.
    let data = if paths.is_empty() {
        None
    } else {
        let effect = if cut {
            DROPEFFECT_MOVE
        } else {
            DROPEFFECT_COPY
        };
        Some((
            Block::new(&build_dropfiles_bytes(paths))?,
            Block::new(&effect.0.to_le_bytes())?,
        ))
    };
    for _ in 0..4 {
        if unsafe { OpenClipboard(owner) }.is_ok() {
            let _open = Open;
            // A transfer may finish after another application has copied new data.
            if expected != 0 && sequence() != expected {
                return Ok(0);
            }
            unsafe {
                EmptyClipboard()?;
            }
            if let Some((files, effect)) = data {
                effect.publish(format)?;
                if let Err(err) = files.publish(CF_HDROP.0.into()) {
                    unsafe {
                        EmptyClipboard()?;
                    }
                    return Err(err);
                }
            }
            return Ok(sequence());
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    Ok(0)
}

pub fn write(paths: Vec<String>, cut: bool, expected: u32) -> u32 {
    let paths: Vec<_> = paths.iter().map(|p| normalize_drag_path(p)).collect();
    if (paths.is_empty() && expected == 0)
        || paths
            .iter()
            .any(|p| p.contains('\0') || !std::path::Path::new(p).is_absolute())
    {
        return 0;
    }
    let timeout = Duration::from_millis(250);
    let start = Instant::now();
    crate::sta::call(timeout, move |owner| {
        // A timed-out STA job can still be dequeued later.
        if start.elapsed() >= timeout {
            return 0;
        }
        publish(owner, &paths, cut, expected).unwrap_or_default()
    })
    .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::System::DataExchange::GetClipboardData;
    use windows::Win32::UI::Shell::{DragQueryFileW, HDROP};

    #[test]
    #[ignore = "replaces the interactive Windows clipboard"]
    fn round_trip_file_clipboard() {
        let paths = vec![
            r"C:\Temp\测试 文件.txt".to_string(),
            r"D:\folder".to_string(),
        ];
        let mut previous = 0;
        for cut in [false, true] {
            let revision = write(paths.clone(), cut, 0);
            assert_ne!(revision, 0);
            assert_eq!(sequence(), revision);
            if previous != 0 {
                // Completing an older cut must not clear a newer publication.
                assert_eq!(write(vec![], false, previous), 0);
            }
            unsafe {
                OpenClipboard(HWND::default()).unwrap();
                let _open = Open;
                let files = HDROP(GetClipboardData(CF_HDROP.0.into()).unwrap().0);
                assert_eq!(DragQueryFileW(files, u32::MAX, None), 2);
                for (i, path) in paths.iter().enumerate() {
                    let mut buf = [0u16; 260];
                    let n = DragQueryFileW(files, i as u32, Some(&mut buf)) as usize;
                    assert_eq!(&String::from_utf16(&buf[..n]).unwrap(), path);
                }
                let format = RegisterClipboardFormatW(CFSTR_PREFERREDDROPEFFECT);
                let block = HGLOBAL(GetClipboardData(format).unwrap().0);
                let ptr = GlobalLock(block);
                assert!(!ptr.is_null());
                let effect = *ptr.cast::<u32>();
                let _ = GlobalUnlock(block);
                assert_eq!(
                    effect,
                    if cut {
                        DROPEFFECT_MOVE.0
                    } else {
                        DROPEFFECT_COPY.0
                    }
                );
            }
            previous = revision;
        }
        assert_ne!(write(vec![], false, previous), 0);
    }
}
