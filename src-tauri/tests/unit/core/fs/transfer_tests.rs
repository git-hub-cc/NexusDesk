use super::{TransferOptions, transfer_entry_named};

#[test]
fn copy_fallback_preserves_both_files_on_conflict_and_publishes_complete_contents() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source");
    let target = root.path().join("target");
    let bytes = vec![42; 262144];
    std::fs::write(&source, &bytes).unwrap();
    std::fs::write(&target, "existing").unwrap();
    assert!(super::copy_then_remove(&source, &target, false).is_err());
    assert_eq!(std::fs::read(&source).unwrap(), bytes);
    assert_eq!(std::fs::read(&target).unwrap(), b"existing");
    assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 2);
    super::copy_then_remove(&source, &target, true).unwrap();
    assert!(!source.exists());
    assert_eq!(std::fs::read(&target).unwrap(), bytes);
}
#[test]
fn rename_preserves_contents_and_rejects_overwrite_and_invalid_names() {
    let root = std::env::temp_dir().join(format!("nexusdesk-rename-{}", std::process::id()));
    std::fs::create_dir_all(root.join("folder")).unwrap();
    std::fs::write(root.join("folder/note.md"), "content").unwrap();
    transfer_entry_named(
        &root.join("folder"),
        &root,
        false,
        Some("renamed"),
        &TransferOptions::default(),
    )
    .unwrap();
    assert_eq!(
        std::fs::read_to_string(root.join("renamed/note.md")).unwrap(),
        "content"
    );
    std::fs::write(root.join("occupied.md"), "keep").unwrap();
    assert!(
        transfer_entry_named(
            &root.join("renamed/note.md"),
            &root,
            false,
            Some("occupied.md"),
            &TransferOptions::default()
        )
        .is_err()
    );
    assert!(
        transfer_entry_named(
            &root.join("renamed"),
            &root,
            false,
            Some("../escape"),
            &TransferOptions::default()
        )
        .is_err()
    );
    assert_eq!(
        std::fs::read_to_string(root.join("occupied.md")).unwrap(),
        "keep"
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn creating_existing_entries_preserves_contents() {
    let root = std::env::temp_dir().join(format!(
        "nexusdesk-create-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir(&root).unwrap();
    let path = root.join("note.txt");
    super::create_empty_file(&path).unwrap();
    std::fs::write(&path, "keep me").unwrap();
    assert!(super::create_empty_file(&path).is_err());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "keep me");
    assert!(super::create_directory(&root).is_err());
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn listing_shows_root_and_nested_gitignore_but_hides_git_metadata() {
    let root = std::env::temp_dir().join(format!(
        "nexusdesk-dotfiles-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(root.join(".git")).unwrap();
    std::fs::create_dir_all(root.join("docs")).unwrap();
    for path in [".gitignore", "docs/.gitignore", ".env"] {
        std::fs::write(root.join(path), "").unwrap();
    }
    let shallow = super::read_dir_shallow(&root).unwrap();
    assert!(shallow.iter().any(|n| n.name == ".gitignore" && n.is_leaf));
    assert!(shallow.iter().any(|n| n.name == ".env" && n.is_leaf));
    assert!(!shallow.iter().any(|n| n.name == ".git"));
    let docs = super::read_dir_shallow(root.join("docs")).unwrap();
    assert_eq!(docs[0].name, ".gitignore");
    std::fs::remove_dir_all(root).unwrap();
}
#[test]
fn shallow_listing_defers_nested_directories() {
    let root = std::env::temp_dir().join(format!(
        "nexusdesk-shallow-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(root.join("folder/nested")).unwrap();
    std::fs::write(root.join("folder/nested/note.md"), "content").unwrap();
    std::fs::write(root.join("root.md"), "root").unwrap();
    let entries = super::read_dir_shallow(&root).unwrap();
    assert_eq!(entries.len(), 2);
    assert!(!entries[0].is_leaf);
    assert!(entries[0].children.as_ref().unwrap().is_empty());
    assert!(entries[1].is_leaf);
    let children = super::read_dir_shallow(root.join("folder")).unwrap();
    assert_eq!(children[0].name, "nested");
    assert!(children[0].children.as_ref().unwrap().is_empty());
    assert_eq!(
        super::read_dir_shallow(root.join("folder/nested")).unwrap()[0].name,
        "note.md"
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn move_and_copy_preserve_data_and_reject_cycles() {
    let root = std::env::temp_dir().join(format!(
        "nexusdesk-transfer-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(root.join("source/nested")).unwrap();
    std::fs::create_dir(root.join("destination")).unwrap();
    std::fs::write(root.join("source/nested/note.txt"), "original").unwrap();
    assert!(
        super::transfer_entry(
            &root.join("source"),
            &root.join("source/nested"),
            false,
            &TransferOptions::default()
        )
        .is_err()
    );
    let copied = super::transfer_entry(
        &root.join("source"),
        &root.join("destination"),
        true,
        &TransferOptions::default(),
    )
    .unwrap();
    assert_eq!(
        std::fs::read_to_string(std::path::Path::new(&copied).join("nested/note.txt")).unwrap(),
        "original"
    );
    let second = super::transfer_entry(
        &root.join("source"),
        &root.join("destination"),
        true,
        &TransferOptions::default(),
    )
    .unwrap();
    assert_ne!(copied, second);
    assert!(
        super::transfer_entry(
            &root.join("source"),
            &root.join("destination"),
            false,
            &TransferOptions::default()
        )
        .is_err()
    );
    let moved = super::transfer_entry(
        &root.join("source/nested/note.txt"),
        &root,
        false,
        &TransferOptions::default(),
    )
    .unwrap();
    assert!(!root.join("source/nested/note.txt").exists());
    assert_eq!(std::fs::read_to_string(moved).unwrap(), "original");
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn copying_binary_file_in_same_directory_creates_unique_intact_copies() {
    let root = std::env::temp_dir().join(format!(
        "nexusdesk-binary-copy-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir(&root).unwrap();
    let bytes = [0, 255, 128, 10, 13, 0];
    let source = root.join("资源.bin");
    std::fs::write(&source, bytes).unwrap();
    let first = super::transfer_entry(&source, &root, true, &TransferOptions::default()).unwrap();
    let second = super::transfer_entry(&source, &root, true, &TransferOptions::default()).unwrap();
    assert_ne!(first, second);
    assert_ne!(std::path::Path::new(&first), source);
    for path in [
        &source,
        std::path::Path::new(&first),
        std::path::Path::new(&second),
    ] {
        assert_eq!(std::fs::read(path).unwrap(), bytes);
    }
    std::fs::remove_dir_all(root).unwrap();
}
