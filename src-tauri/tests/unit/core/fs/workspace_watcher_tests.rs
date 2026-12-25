use super::*;

#[test]
fn captures_unopened_text_baseline_and_external_writes() {
    use crate::core::local_history;

    let directory = tempfile::tempdir().unwrap();
    let root = directory.path();
    let source = root.join("unopened.txt");
    let source_path = source.to_str().unwrap();
    let ignored = root.join("ignored.txt");
    let binary = root.join("image.bin");
    let large = root.join("large.txt");
    let new_file = root.join("new.txt");
    let repo = git2::Repository::init(root).unwrap();
    fs::write(&source, "staged version").unwrap();
    let mut index = repo.index().unwrap();
    index.add_path(Path::new("unopened.txt")).unwrap();
    index.write().unwrap();
    fs::write(&source, "uncommitted before launch").unwrap();
    fs::write(root.join(".gitignore"), "ignored.txt\n").unwrap();
    fs::write(&ignored, "ignored").unwrap();
    fs::write(&binary, b"binary\0data").unwrap();
    fs::File::create(&large)
        .unwrap()
        .set_len(MAX_HISTORY_FILE_SIZE + 1)
        .unwrap();

    let conn = Connection::open_in_memory().unwrap();
    local_history::init(&conn).unwrap();
    let database = Mutex::new(Some(conn));
    capture_workspace_history(&database, root, [root], false).unwrap();
    for version in ["first Codex edit", "second Codex edit"] {
        fs::write(&source, version).unwrap();
        assert_eq!(
            capture_workspace_history(&database, root, [source.as_path()], true).unwrap(),
            [source_path]
        );
        assert!(
            capture_workspace_history(&database, root, [source.as_path()], true)
                .unwrap()
                .is_empty()
        );
    }
    fs::write(&new_file, "created externally").unwrap();
    capture_workspace_history(&database, root, [new_file.as_path()], true).unwrap();
    {
        let locked = database.lock().unwrap();
        let conn = locked.as_ref().unwrap();
        let path = if cfg!(windows) {
            source_path.replace('\\', "/").to_ascii_lowercase()
        } else {
            source_path.to_owned()
        };
        let entries = local_history::list(conn, &path).unwrap();
        assert_eq!(entries.len(), 3);
        assert_eq!(
            entries
                .iter()
                .map(|entry| (
                    local_history::content(conn, &path, entry.id).unwrap(),
                    entry.external
                ))
                .collect::<Vec<_>>(),
            [
                ("second Codex edit".into(), true),
                ("first Codex edit".into(), true),
                ("uncommitted before launch".into(), false)
            ]
        );
        assert!(local_history::list(conn, new_file.to_str().unwrap()).unwrap()[0].external);
        for excluded in [&ignored, &binary, &large] {
            assert!(
                local_history::list(conn, excluded.to_str().unwrap())
                    .unwrap()
                    .is_empty()
            );
        }
        local_history::record(
            conn,
            &path,
            "second Codex edit",
            "NexusDesk save",
            local_history::now(),
        )
        .unwrap();
    }
    fs::write(&source, "NexusDesk save").unwrap();
    assert!(
        capture_workspace_history(&database, root, [source.as_path()], true)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn policy_filters_build_noise_preserves_tracked_and_reloads_rules() {
    let root = std::env::temp_dir().join(format!(
        "nexus-watch-{}-{}",
        std::process::id(),
        chrono::Local::now().timestamp_nanos_opt().unwrap()
    ));
    std::fs::create_dir_all(root.join("target")).unwrap();
    std::fs::create_dir_all(root.join("docs")).unwrap();
    std::fs::create_dir_all(root.join(".nexus")).unwrap();
    let repo = git2::Repository::init(&root).unwrap();
    std::fs::write(root.join("target/tracked.md"), "tracked").unwrap();
    let mut index = repo.index().unwrap();
    index.add_path(Path::new("target/tracked.md")).unwrap();
    index.write().unwrap();
    std::fs::write(root.join("target/noise.md"), "noise").unwrap();
    std::fs::write(root.join("docs/hidden.md"), "hidden").unwrap();
    std::fs::write(root.join(".gitignore"), "target/\ndocs/hidden.md\n").unwrap();
    let policy = WorkspacePathPolicy::new(&root);
    assert!(policy.allows(&root.join("target/tracked.md")));
    assert!(policy.allows(&root.join("target")));
    assert!(!policy.allows(&root.join("target/noise.md")));
    assert!(!policy.allows(&root.join("docs/hidden.md")));
    assert!(policy.allows(&root.join(".nexus/watch.json")));
    let files = collect_workspace_metadata_in(&root, &root).unwrap();
    assert_eq!(files.len(), 1);
    assert!(files[0].path.ends_with("tracked.md"));
    assert!(
        collect_workspace_metadata_in(&root, &root.join("target/noise.md"))
            .unwrap()
            .is_empty()
    );
    std::fs::write(
        root.join(".nexus/watch.json"),
        r#"{"excludeDirectories":[],"includeIgnored":true}"#,
    )
    .unwrap();
    assert_eq!(
        collect_workspace_metadata_in(&root, &root).unwrap().len(),
        3
    );
    drop(policy);
    drop(index);
    drop(repo);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn browsable_files_emit_events_but_index_database_writes_do_not() {
    let root = Path::new("workspace");
    for relative in [
        "node_modules/package/index.js",
        "node_modules/package/new.js",
        ".nexus/settings.json",
        "docs/.nexus/note.md",
        "docs/index.db",
        ".nexus/index.db.backup",
    ] {
        assert!(should_emit_workspace_path(root, &root.join(relative)));
    }
    for relative in [
        ".nexusdesk-save-temporary",
        "docs/.nexusdesk-save-temporary",
        ".git/index",
        "nested/.git/HEAD",
        ".nexus/index.db",
        ".nexus/index.db-wal",
        ".nexus/index.db-shm",
        ".nexus/index.db-journal",
    ] {
        assert!(!should_emit_workspace_path(root, &root.join(relative)));
    }
    assert!(!should_emit_workspace_path(
        root,
        Path::new("outside/note.md")
    ));
}
