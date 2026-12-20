use super::copy::{CHUNK_SIZE, copy_recursive_chunked};
use super::new_transfer_job;
use super::planner::{estimate_copy_bytes, is_same_volume};
use super::worker::run_transfer_job;
use crate::types::{ConflictPolicy, TransferJobState, TransferKind, TransferPlanItem};
use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::Ordering;

use crate::copy_snapshot::{CopyLog, MoveManifest};
use crate::tests::make_temp_dir;

#[cfg(windows)]
#[test]
fn volume_hint_handles_extended_paths_and_distinguishes_shares() {
    assert!(is_same_volume(
        Path::new(r"\\?\C:\src"),
        Path::new(r"c:\dest")
    ));
    assert!(!is_same_volume(Path::new(r"C:\src"), Path::new(r"D:\dest")));
    assert!(is_same_volume(
        Path::new(r"\\?\UNC\Server\Share\src"),
        Path::new(r"\\server\share\dest"),
    ));
    assert!(!is_same_volume(
        Path::new(r"\\server\share\src"),
        Path::new(r"\\server\other\dest"),
    ));
}

#[test]
fn same_volume_move_skips_sizing_and_preserves_conflict_policies() {
    let root = make_temp_dir("move_no_scan");
    let dest = root.join("dest");
    fs::create_dir(&dest).unwrap();
    let mut items = Vec::new();
    for (name, policy) in [
        ("project", ConflictPolicy::KeepBoth),
        ("skip", ConflictPolicy::Skip),
        ("replace", ConflictPolicy::Overwrite),
        ("both", ConflictPolicy::KeepBoth),
    ] {
        let src = root.join(name);
        fs::create_dir_all(src.join("nested")).unwrap();
        fs::write(src.join("nested/data"), b"new").unwrap();
        if name != "project" {
            fs::create_dir(dest.join(name)).unwrap();
            fs::write(dest.join(name).join("old"), b"old").unwrap();
        }
        items.push(TransferPlanItem {
            source: src.to_string_lossy().into_owned(),
            policy,
        });
    }
    let job = new_transfer_job(0, &items);
    for item in &items {
        assert_eq!(
            estimate_copy_bytes(item, &dest, TransferKind::Move, &job).unwrap(),
            None
        );
    }
    assert_eq!(
        estimate_copy_bytes(&items[0], &dest, TransferKind::Copy, &job).unwrap(),
        Some(3)
    );
    run_transfer_job(Arc::clone(&job), items, dest.clone(), TransferKind::Move);
    let snap = job.snapshot.lock().unwrap();
    assert_eq!(snap.state, TransferJobState::Done);
    assert_eq!(snap.processed_items, 4);
    assert_eq!(
        snap.skipped_sources,
        vec![root.join("skip").to_string_lossy().into_owned()]
    );
    assert_eq!(snap.completed.len(), 3);
    assert_eq!(snap.overwritten_destinations.len(), 1);
    assert_eq!(job.total_bytes.load(Ordering::Relaxed), 0);
    assert_eq!(job.transferred_bytes.load(Ordering::Relaxed), 0);
    assert!(!root.join("project").exists());
    assert_eq!(fs::read(root.join("skip/nested/data")).unwrap(), b"new");
    for name in ["project", "replace", "both - Copy"] {
        assert_eq!(
            fs::read(dest.join(name).join("nested/data")).unwrap(),
            b"new"
        );
    }
    assert_eq!(fs::read(dest.join("both/old")).unwrap(), b"old");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn unmeasured_copy_fallback_adds_bytes_to_a_mixed_batch() {
    let root = make_temp_dir("move_fallback");
    let src = root.join("source");
    fs::create_dir_all(src.join("nested")).unwrap();
    fs::write(src.join("nested/file"), b"test").unwrap();
    let job = new_transfer_job(0, &[]);
    job.total_bytes.store(7, Ordering::Relaxed);
    let mut buf = vec![0; CHUNK_SIZE];
    // Exercise the copy branch after a failed rename without needing a second volume.
    for (path, name) in [(src.clone(), "tree"), (src.join("nested/file"), "file")] {
        copy_recursive_chunked(
            &path,
            &root.join(name),
            &mut buf,
            &job,
            0,
            None,
            true,
            &CopyLog::None,
        )
        .unwrap();
    }
    assert_eq!(job.total_bytes.load(Ordering::Relaxed), 15);
    assert_eq!(job.transferred_bytes.load(Ordering::Relaxed), 8);
    assert_eq!(fs::read(root.join("tree/nested/file")).unwrap(), b"test");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn move_cleanup_requires_an_intact_copy_and_unchanged_sources() {
    for change in ["missing", "replaced", "edited", "added", "unchanged"] {
        let root = make_temp_dir("guarded_move");
        let src = root.join("source");
        let dst = root.join("destination");
        fs::create_dir_all(src.join("nested")).unwrap();
        fs::write(src.join("nested/file"), b"original").unwrap();
        fs::write(src.join("sibling"), b"keep").unwrap();
        let job = new_transfer_job(0, &[]);
        let manifest = MoveManifest::new();
        let mut buf = vec![0; CHUNK_SIZE];
        copy_recursive_chunked(
            &src,
            &dst,
            &mut buf,
            &job,
            0,
            None,
            true,
            &CopyLog::Move(&manifest),
        )
        .unwrap();
        match change {
            "missing" => fs::remove_file(dst.join("nested/file")).unwrap(),
            "replaced" => {
                fs::rename(&dst, root.join("old")).unwrap();
                fs::create_dir_all(dst.join("nested")).unwrap();
                fs::write(dst.join("nested/file"), b"original").unwrap();
                fs::write(dst.join("sibling"), b"keep").unwrap();
            }
            "edited" => fs::write(src.join("nested/file"), b"new data here").unwrap(),
            "added" => fs::write(src.join("added"), b"unrelated").unwrap(),
            _ => {}
        }
        let warning = crate::ops::finish_transfer::<String>(
            &src,
            &dst,
            None,
            Ok(crate::ops::Placement::CopiedAcrossVolumes(manifest)),
        )
        .unwrap();
        if change == "unchanged" {
            assert!(warning.is_none());
            assert!(!src.exists());
            assert_eq!(fs::read(dst.join("nested/file")).unwrap(), b"original");
        } else {
            assert_eq!(warning.unwrap().stage, crate::types::CleanupStage::Source);
            assert!(src.join("nested/file").exists());
            assert_eq!(fs::read(src.join("sibling")).unwrap(), b"keep");
            if change == "added" {
                assert_eq!(fs::read(src.join("added")).unwrap(), b"unrelated");
            }
        }
        fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(windows)]
#[test]
fn open_transfer_handles_allow_shared_reads_but_prevent_delete() {
    let root = make_temp_dir("transfer_sharing");
    let src = root.join("src");
    let dst = root.join("dst");
    fs::write(&src, b"data").unwrap();
    let reader = crate::ops::copy_options().read(true).open(&src).unwrap();
    let writer = crate::ops::copy_options()
        .write(true)
        .create_new(true)
        .open(&dst)
        .unwrap();
    assert!(fs::File::open(&src).is_ok());
    assert!(fs::remove_file(&src).is_err());
    assert!(fs::remove_file(&dst).is_err());
    drop((reader, writer));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn cross_volume_link_cleanup_only_removes_the_original_link() {
    let root = make_temp_dir("move_link");
    let target = root.join("external");
    fs::create_dir(&target).unwrap();
    fs::write(target.join("data"), b"outside").unwrap();
    let src = root.join("source");
    fs::create_dir(&src).unwrap();
    crate::tests::directory_link(&target, &src.join("link"));
    let dst = root.join("copied");
    let job = new_transfer_job(0, &[]);
    let mut buf = vec![0; CHUNK_SIZE];
    let manifest = MoveManifest::new();
    copy_recursive_chunked(
        &src,
        &dst,
        &mut buf,
        &job,
        0,
        None,
        true,
        &CopyLog::Move(&manifest),
    )
    .unwrap();
    assert_eq!(job.total_bytes.load(Ordering::Relaxed), 0);
    assert_eq!(
        fs::read_link(dst.join("link")).unwrap(),
        fs::read_link(src.join("link")).unwrap()
    );
    manifest.remove_sources(&src, &dst).unwrap();
    assert!(!src.exists());
    assert_eq!(fs::read(target.join("data")).unwrap(), b"outside");
    assert_eq!(fs::read(dst.join("link/data")).unwrap(), b"outside");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn interactive_link_errors_wait_for_skip_or_cancel() {
    use super::{TransferStop, make_transfer_job, signal_cancel};
    use std::time::{Duration, Instant};
    for (whole, cancel) in [(false, false), (true, false), (false, true)] {
        let job = make_transfer_job(0, &[], true);
        let worker = Arc::clone(&job);
        let result = std::thread::spawn(move || {
            worker.link_failure(
                Path::new("folder/link"),
                whole.then_some(Path::new("folder")),
                std::io::ErrorKind::PermissionDenied.into(),
                None,
            )
        });
        let start = Instant::now();
        while job.snapshot.lock().unwrap().link_issue.is_none() {
            assert!(start.elapsed() < Duration::from_secs(5));
            std::thread::sleep(Duration::from_millis(5));
        }
        if cancel {
            signal_cancel(&job);
        } else {
            job.skip_link();
        }
        let result = result.join().unwrap();
        if cancel {
            assert!(matches!(result, Err(TransferStop::Cancelled)));
        } else if whole {
            assert!(matches!(result, Err(TransferStop::SkipItem)));
        } else {
            assert!(result.is_ok());
            assert_eq!(job.snapshot.lock().unwrap().skipped_links, 1);
        }
        assert!(job.snapshot.lock().unwrap().link_issue.is_none());
    }
}

#[test]
fn skipping_failed_link_in_overwrite_restores_the_previous_destination() {
    use super::TransferStop;
    let root = make_temp_dir("skip_overwrite");
    let source = root.join("source");
    let dest = root.join("destination");
    fs::create_dir(&source).unwrap();
    fs::write(source.join("data"), b"source").unwrap();
    crate::tests::directory_link(&source, &source.join("link"));
    fs::write(&dest, b"original").unwrap();
    let result = crate::ops::transfer_target(&source, &dest, TransferKind::Copy, true, |_| {
        Err(TransferStop::SkipItem)
    });
    assert!(matches!(result, Err(TransferStop::SkipItem)));
    assert_eq!(fs::read(&dest).unwrap(), b"original");
    assert_eq!(fs::read(source.join("data")).unwrap(), b"source");
    assert_eq!(fs::read_dir(&root).unwrap().count(), 2);
    fs::remove_dir_all(root).unwrap();
}

#[cfg(windows)]
#[test]
fn windows_file_and_directory_symlinks_keep_their_type_and_relative_target() {
    use std::os::windows::fs::{FileTypeExt, symlink_dir, symlink_file};
    let root = make_temp_dir("relative_symlinks");
    let source = root.join("source");
    let dest = root.join("destination");
    fs::create_dir(&source).unwrap();
    fs::create_dir(&dest).unwrap();
    if let Err(err) = symlink_file("missing.txt", source.join("file")) {
        fs::remove_dir_all(&root).unwrap();
        if err.raw_os_error() == Some(1314) {
            return; // No symlink privilege or developer mode on this runner.
        }
        panic!("{err}");
    }
    symlink_dir("missing", source.join("folder")).unwrap();
    let job = new_transfer_job(0, &[]);
    let mut buf = vec![0; CHUNK_SIZE];
    copy_recursive_chunked(
        &source,
        &dest.join("copy"),
        &mut buf,
        &job,
        0,
        None,
        true,
        &CopyLog::None,
    )
    .unwrap();
    let file = dest.join("copy/file");
    let folder = dest.join("copy/folder");
    assert!(
        fs::symlink_metadata(&file)
            .unwrap()
            .file_type()
            .is_symlink_file()
    );
    assert!(
        fs::symlink_metadata(&folder)
            .unwrap()
            .file_type()
            .is_symlink_dir()
    );
    assert_eq!(fs::read_link(file).unwrap(), Path::new("missing.txt"));
    assert_eq!(fs::read_link(folder).unwrap(), Path::new("missing"));
    fs::remove_dir_all(root).unwrap();
}

#[cfg(windows)]
#[test]
fn move_cleanup_and_overwrite_backup_remove_readonly_files() {
    let root = make_temp_dir("readonly_cleanup");
    let source = root.join("source");
    let dest = root.join("dest");
    let existing = root.join("existing");
    fs::create_dir_all(source.join("nested")).unwrap();
    let ro_src = source.join("nested/packed.idx");
    fs::write(&ro_src, b"readonly-source").unwrap();
    let mut perms = fs::metadata(&ro_src).unwrap().permissions();
    perms.set_readonly(true);
    fs::set_permissions(&ro_src, perms).unwrap();

    // Cross-volume move manifest removes read-only source files cleanly after verification.
    let manifest = crate::copy_snapshot::MoveManifest::new();
    let job = new_transfer_job(0, &[]);
    let mut buf = vec![0; CHUNK_SIZE];
    copy_recursive_chunked(
        &source,
        &dest,
        &mut buf,
        &job,
        0,
        None,
        true,
        &CopyLog::Move(&manifest),
    )
    .unwrap();
    manifest.remove_sources(&source, &dest).unwrap();
    assert!(!source.exists());
    assert_eq!(fs::read(dest.join("nested/packed.idx")).unwrap(), b"readonly-source");

    // Overwriting an existing folder containing a read-only file removes its temp backup cleanly.
    fs::create_dir(&existing).unwrap();
    let ro_old = existing.join("old.idx");
    fs::write(&ro_old, b"old-readonly").unwrap();
    let mut old_perms = fs::metadata(&ro_old).unwrap().permissions();
    old_perms.set_readonly(true);
    fs::set_permissions(&ro_old, old_perms).unwrap();
    let (cleanup, _) = crate::ops::transfer_target(&dest, &existing, TransferKind::Copy, true, |log| {
        copy_recursive_chunked(&dest, &existing, &mut buf, &job, 0, None, true, log)
    })
    .unwrap();
    assert!(cleanup.is_none(), "unexpected backup cleanup warning: {cleanup:?}");
    assert_eq!(fs::read(existing.join("nested/packed.idx")).unwrap(), b"readonly-source");
    fs::remove_dir_all(root).unwrap();
}

#[cfg(windows)]
#[test]
fn same_existing_path_handles_symlinks_and_dangling_case_insensitively() {
    let root = make_temp_dir("same_existing_path");
    let target = root.join("TargetDir");
    let link = root.join("LinkDir");
    fs::create_dir(&target).unwrap();
    crate::tests::directory_link(&target, &link);
    // A junction and its target are distinct directory entries.
    assert!(!crate::ops::same_existing_path(&link, &target));
    // Removing the target turns the junction dangling; case variants still match itself.
    fs::remove_dir(&target).unwrap();
    let upper_link = root.join("LINKDIR");
    assert!(crate::ops::same_existing_path(&link, &upper_link));
    fs::remove_dir(&link).unwrap();
    fs::remove_dir_all(root).unwrap();
}
