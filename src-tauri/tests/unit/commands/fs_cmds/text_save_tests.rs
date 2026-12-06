use super::*;
use crate::core::{local_history, text_file};
use std::sync::Mutex;

#[tokio::test]
async fn matching_versions_do_not_send_file_contents_back_to_the_watcher() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("note.txt");
    std::fs::write(&path, "unchanged").unwrap();
    let baseline = text_file::version("unchanged");
    let snapshot = read_file_snapshot(
        path.to_string_lossy().into_owned(),
        None,
        Some(baseline.clone()),
        None,
    )
    .await
    .unwrap();
    assert!(snapshot.content.is_none());
    assert_eq!(snapshot.version, baseline);
    let snapshot = read_file_snapshot(
        path.to_string_lossy().into_owned(),
        None,
        Some("outdated".into()),
        None,
    )
    .await
    .unwrap();
    assert_eq!(snapshot.content.as_deref(), Some("unchanged"));
}

#[test]
fn external_snapshots_skip_hashing_until_metadata_changes_or_a_full_read_is_requested() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("note.txt");
    std::fs::write(&path, "initial").unwrap();
    let first = file_snapshot(
        &path,
        false,
        None,
        Some(TextMetadataCheck { known_stamp: None }),
    )
    .unwrap();
    assert_eq!(first.content.as_deref(), Some("initial"));
    let stamp = first.metadata_stamp.unwrap();

    // 使用不同于实际哈希的版本，验证命中元数据时直接返回已知版本。
    let skipped = file_snapshot(
        &path,
        false,
        Some("known".into()),
        Some(TextMetadataCheck {
            known_stamp: Some(stamp.clone()),
        }),
    )
    .unwrap();
    assert!(skipped.content.is_none());
    assert_eq!(skipped.version, "known");

    let forced = file_snapshot(
        &path,
        false,
        Some("known".into()),
        Some(TextMetadataCheck { known_stamp: None }),
    )
    .unwrap();
    assert_eq!(forced.content.as_deref(), Some("initial"));
    assert_eq!(forced.version, first.version);

    std::fs::write(&path, "changed size").unwrap();
    let changed = file_snapshot(
        &path,
        false,
        Some(first.version),
        Some(TextMetadataCheck {
            known_stamp: Some(stamp.clone()),
        }),
    )
    .unwrap();
    assert_eq!(changed.content.as_deref(), Some("changed size"));
    assert_ne!(changed.metadata_stamp.as_deref(), Some(stamp.as_str()));
}

#[cfg(windows)]
#[test]
fn failed_replacement_rolls_back_history_and_can_be_retried() {
    use std::os::windows::fs::OpenOptionsExt;
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("locked.md");
    let connection = Mutex::new(Some(
        db::init_db(Some(directory.path().to_str().unwrap())).unwrap(),
    ));
    std::fs::write(&path, "original").unwrap();
    let baseline = text_file::version("original");
    let locked = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(&path)
        .unwrap();
    assert!(
        write_file_checked(
            path.to_str().unwrap(),
            "local",
            &connection,
            Some(&baseline)
        )
        .is_err()
    );
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "original");
    assert!(
        local_history::list(
            connection.lock().unwrap().as_ref().unwrap(),
            path.to_str().unwrap()
        )
        .unwrap()
        .is_empty()
    );
    drop(locked);
    write_file_checked(
        path.to_str().unwrap(),
        "local",
        &connection,
        Some(&baseline),
    )
    .unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "local");
}

#[test]
fn same_size_external_changes_require_a_new_baseline_and_preserve_history() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("note.md");
    let connection = Mutex::new(Some(
        db::init_db(Some(directory.path().to_str().unwrap())).unwrap(),
    ));
    std::fs::write(&path, "first").unwrap();
    let baseline = text_file::version("first");
    std::fs::write(&path, "other").unwrap();
    let error = write_file_checked(
        path.to_str().unwrap(),
        "local",
        &connection,
        Some(&baseline),
    )
    .unwrap_err();
    assert!(error.contains("FILE_CONFLICT:"));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "other");
    assert!(
        local_history::list(
            connection.lock().unwrap().as_ref().unwrap(),
            path.to_str().unwrap()
        )
        .unwrap()
        .is_empty()
    );
    write_file_checked(
        path.to_str().unwrap(),
        "local",
        &connection,
        Some(&text_file::version("other")),
    )
    .unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "local");
    let guard = connection.lock().unwrap();
    let conn = guard.as_ref().unwrap();
    let entries = local_history::list(conn, path.to_str().unwrap()).unwrap();
    assert!(entries.iter().any(|entry| {
        local_history::content(conn, path.to_str().unwrap(), entry.id).unwrap() == "other"
    }));
    let count = entries.len();
    write_file_checked(
        path.to_str().unwrap(),
        "local",
        &Mutex::new(None),
        Some(&baseline),
    )
    .unwrap();
    assert_eq!(
        local_history::list(conn, path.to_str().unwrap())
            .unwrap()
            .len(),
        count
    );
}

#[test]
fn retrying_an_already_written_file_repairs_link_metadata() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("note.md");
    let connection = Mutex::new(Some(
        db::init_db(Some(directory.path().to_str().unwrap())).unwrap(),
    ));
    std::fs::write(&path, "[[target.md]]").unwrap();
    let version = text_file::version("[[target.md]]");
    write_file_checked(
        path.to_str().unwrap(),
        "[[target.md]]",
        &connection,
        Some(&version),
    )
    .unwrap();
    {
        let guard = connection.lock().unwrap();
        guard
            .as_ref()
            .unwrap()
            .execute("DELETE FROM links", [])
            .unwrap();
    }
    assert!(
        !write_file_checked(
            path.to_str().unwrap(),
            "[[target.md]]",
            &connection,
            Some("stale-version"),
        )
        .unwrap()
    );
    let guard = connection.lock().unwrap();
    assert_eq!(
        db::get_links(guard.as_ref().unwrap(), path.to_str().unwrap(), false)
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn deleted_files_are_not_recreated_without_explicit_missing_baseline() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("deleted.md");
    let connection = Mutex::new(None);
    let error = write_file_checked(
        path.to_str().unwrap(),
        "local",
        &connection,
        Some(&text_file::version("old")),
    )
    .unwrap_err();
    assert!(error.contains("FILE_CONFLICT:"));
    assert!(!path.exists());
    write_file_checked(
        path.to_str().unwrap(),
        "local",
        &connection,
        Some("missing"),
    )
    .unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "local");
}

#[test]
fn concurrent_windows_cannot_both_save_against_the_same_baseline() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("shared.md");
    std::fs::write(&path, "baseline").unwrap();
    let barrier = std::sync::Barrier::new(2);
    let connection = Mutex::new(None);
    let outcomes = std::thread::scope(|scope| {
        let handles: Vec<_> = ["first edit", "second edit"]
            .into_iter()
            .map(|content| {
                let path = &path;
                let barrier = &barrier;
                let connection = &connection;
                scope.spawn(move || {
                    barrier.wait();
                    write_file_checked(
                        path.to_str().unwrap(),
                        content,
                        connection,
                        Some(&text_file::version("baseline")),
                    )
                })
            })
            .collect();
        handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .collect::<Vec<_>>()
    });
    assert_eq!(outcomes.iter().filter(|result| result.is_ok()).count(), 1);
    assert_eq!(
        outcomes
            .iter()
            .filter(|result| result
                .as_ref()
                .is_err_and(|error| error.contains("FILE_CONFLICT:")))
            .count(),
        1
    );
}
