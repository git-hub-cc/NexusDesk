use super::*;
#[test]
fn detached_snapshot_preserves_source_and_can_be_removed() {
    let root = std::env::temp_dir().join(format!(
        "nexusdesk-snapshot-test-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let source = root.join("source");
    std::fs::create_dir_all(&source).unwrap();
    let repo = git2::Repository::init(&source).unwrap();
    std::fs::write(source.join("note.md"), "historical").unwrap();
    let mut index = repo.index().unwrap();
    index.add_path(Path::new("note.md")).unwrap();
    index.write().unwrap();
    let tree_id = index.write_tree().unwrap();
    let tree = repo.find_tree(tree_id).unwrap();
    let author = git2::Signature::now("Test", "test@example.com").unwrap();
    let oid = repo
        .commit(Some("HEAD"), &author, &author, "initial", &tree, &[])
        .unwrap();
    std::fs::write(source.join("note.md"), "staged").unwrap();
    index.add_path(Path::new("note.md")).unwrap();
    index.write().unwrap();
    let index_before = std::fs::read(repo.path().join("index")).unwrap();
    std::fs::write(source.join("note.md"), "unsaved on disk").unwrap();
    let snapshot = root.join("snapshot");
    git(
        &source,
        &[
            "worktree",
            "add",
            "--detach",
            &snapshot.to_string_lossy(),
            &oid.to_string(),
        ],
    )
    .unwrap();
    assert_eq!(
        std::fs::read_to_string(snapshot.join("note.md")).unwrap(),
        "historical"
    );
    assert!(
        git2::Repository::open(&snapshot)
            .unwrap()
            .head_detached()
            .unwrap()
    );
    remove(&source, &snapshot);
    assert!(!snapshot.exists());
    assert_eq!(
        std::fs::read_to_string(source.join("note.md")).unwrap(),
        "unsaved on disk"
    );
    assert_eq!(
        std::fs::read(repo.path().join("index")).unwrap(),
        index_before
    );
    drop(tree);
    drop(index);
    drop(repo);
    std::fs::remove_dir_all(root).unwrap();
}
#[test]
fn snapshot_blocks_mutations_and_shells() {
    for command in [
        "write_file",
        "write_binary_file",
        "move_entry",
        "delete_entry",
        "stage_git_file",
        "commit_git",
        "save_git_settings",
        "start_terminal",
        "write_terminal",
        "init_project_db",
        "sync_project_index",
    ] {
        assert!(!allowed_command(command), "{command}");
    }
    for command in [
        "read_file",
        "read_directory",
        "search_everywhere",
        "get_git_log",
    ] {
        assert!(allowed_command(command), "{command}");
    }
}
