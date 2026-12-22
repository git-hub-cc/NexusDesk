use super::*;
use crate::core::{local_history, text_file};
use std::sync::Mutex;

#[test]
fn encoding_only_conversion_writes_bytes_and_detects_external_bom_changes() {
    use text_file::TextEncoding;

    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("encoding.txt");
    let connection = Mutex::new(None);
    let content = "中文\r\n";
    std::fs::write(&path, content).unwrap();
    let original = file_snapshot(&path, false, None, None, None).unwrap();
    let saved = write_file_checked(
        path.to_str().unwrap(),
        content,
        &connection,
        Some(&original.version),
        TextWriteFormat {
            source_encoding: original.encoding,
            target_encoding: Some(TextEncoding::Utf8Bom),
            ..Default::default()
        },
    )
    .unwrap();
    let converted = file_snapshot(&path, false, Some(original.version), None, None).unwrap();
    assert_eq!(converted.encoding, Some(TextEncoding::Utf8Bom));
    assert_eq!(converted.content.as_deref(), Some(content));
    assert_eq!(converted.version, saved.version);
    assert!(std::fs::read(&path).unwrap().starts_with(&[0xef, 0xbb, 0xbf]));

    std::fs::write(&path, content).unwrap();
    let error = write_file_checked(
        path.to_str().unwrap(),
        content,
        &connection,
        Some(&saved.version),
        TextWriteFormat {
            source_encoding: Some(saved.encoding),
            target_encoding: Some(TextEncoding::Gb18030),
            ..Default::default()
        },
    )
    .unwrap_err();
    assert_eq!(error, text_file::CONFLICT);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), content);
}

#[test]
fn reopens_legacy_text_and_preserves_explicit_byte_format_when_saving() {
    use text_file::TextEncoding;

    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("legacy.txt");
    let connection = Mutex::new(None);
    for (bytes, selected, detected, content, edited, expected) in [
        (
            &[b'A', 0][..], TextEncoding::Utf16Le, TextEncoding::Utf16LeNoBom,
            "A", "AB", &[b'A', 0, b'B', 0][..],
        ),
        (
            &[0xd6, 0xd0][..], TextEncoding::Gb18030, TextEncoding::Gb18030,
            "中", "中文", &[0xd6, 0xd0, 0xce, 0xc4][..],
        ),
    ] {
        std::fs::write(&path, bytes).unwrap();
        assert_eq!(file_snapshot(&path, false, None, None, None).err().unwrap(), text_file::INVALID_ENCODING);
        let snapshot = file_snapshot(&path, false, None, None, Some(selected)).unwrap();
        assert_eq!(snapshot.content.as_deref(), Some(content));
        assert_eq!(snapshot.encoding, Some(detected));
        let saved = write_file_checked(
            path.to_str().unwrap(), edited, &connection, Some(&snapshot.version),
            TextWriteFormat { source_encoding: snapshot.encoding, ..Default::default() },
        ).unwrap();
        assert_eq!(saved.encoding, detected);
        assert_eq!(std::fs::read(&path).unwrap(), expected);
    }
}

#[test]
fn saves_utf16_in_its_original_byte_order() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("utf16.txt");
    let connection = Mutex::new(None);
    for (original, expected) in [
        (
            [0xff, 0xfe, b'A', 0],
            [0xff, 0xfe, 0x2d, 0x4e, 0x3d, 0xd8, 0x00, 0xde],
        ),
        (
            [0xfe, 0xff, 0, b'A'],
            [0xfe, 0xff, 0x4e, 0x2d, 0xd8, 0x3d, 0xde, 0x00],
        ),
    ] {
        std::fs::write(&path, original).unwrap();
        let snapshot = file_snapshot(&path, false, None, None, None).unwrap();
        assert_eq!(snapshot.content.as_deref(), Some("A"));
        write_file_checked(
            path.to_str().unwrap(),
            "中😀",
            &connection,
            Some(&snapshot.version),
            TextWriteFormat::default(),
        )
        .unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), expected);
        assert_eq!(fs::read_markdown_file(&path).unwrap(), "中😀");
    }
}

#[test]
fn rejects_opening_or_overwriting_utf32() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("utf32.txt");
    let connection = Mutex::new(None);
    for bytes in [
        [0xff, 0xfe, 0, 0, b'A', 0, 0, 0],
        [0, 0, 0xfe, 0xff, 0, 0, 0, b'A'],
    ] {
        std::fs::write(&path, bytes).unwrap();
        let error = "不支持 UTF-32 编码";
        assert_eq!(fs::read_markdown_file(&path).unwrap_err(), error);
        assert_eq!(
            write_file_checked(path.to_str().unwrap(), "replacement", &connection, None, TextWriteFormat::default())
                .unwrap_err(),
            error
        );
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
    }
}

#[test]
fn can_save_again_after_growing_past_the_editor_read_limit() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("large.txt");
    let connection = Mutex::new(None);
    std::fs::write(&path, "initial").unwrap();
    let snapshot = file_snapshot(&path, false, None, None, None).unwrap();
    let large = "a".repeat(100 * 1024 * 1024 + 1);
    write_file_checked(
        path.to_str().unwrap(),
        &large,
        &connection,
        Some(&snapshot.version),
        TextWriteFormat::default(),
    )
    .unwrap();
    let saved_version = text_file::version(&large);
    drop(large);
    assert!(fs::read_markdown_file(&path).is_err());
    write_file_checked(
        path.to_str().unwrap(),
        "smaller",
        &connection,
        Some(&saved_version),
        TextWriteFormat::default(),
    )
    .unwrap();
    assert_eq!(fs::read_markdown_file(&path).unwrap(), "smaller");
}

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
        None,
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
        None,
    )
    .unwrap();
    assert!(skipped.content.is_none());
    assert_eq!(skipped.version, "known");

    let forced = file_snapshot(
        &path,
        false,
        Some("known".into()),
        Some(TextMetadataCheck { known_stamp: None }),
        None,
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
        None,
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
            Some(&baseline),
            TextWriteFormat::default(),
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
        TextWriteFormat::default(),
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
        TextWriteFormat::default(),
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
        TextWriteFormat::default(),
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
        TextWriteFormat::default(),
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
        TextWriteFormat::default(),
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
            TextWriteFormat::default(),
        )
        .unwrap().logical_changed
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
        TextWriteFormat::default(),
    )
    .unwrap_err();
    assert!(error.contains("FILE_CONFLICT:"));
    assert!(!path.exists());
    write_file_checked(
        path.to_str().unwrap(),
        "local",
        &connection,
        Some("missing"),
        TextWriteFormat::default(),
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
                        TextWriteFormat::default(),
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
