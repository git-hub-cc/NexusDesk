use super::*;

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
