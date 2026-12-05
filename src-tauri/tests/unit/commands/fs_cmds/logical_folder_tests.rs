#[test]
fn markdown_membership_is_persisted_without_modifying_source() {
    let root = std::env::temp_dir().join(format!(
        "nexusdesk-membership-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let file = root.join("note.md");
    // 即使 frontmatter 格式错误，也不应阻止分配分类。
    let content = "---\r\ntags: [broken\r\n---\r\nKeep this content\r\n";
    std::fs::write(&file, content).unwrap();
    let state = crate::state::AppState {
        db_conn: std::sync::Arc::new(std::sync::Mutex::new(Some(
            crate::core::db::init_db(Some(root.to_str().unwrap())).unwrap(),
        ))),
    };
    for category in ["first", "second"] {
        super::update_file_frontmatter_blocking(
            file.to_string_lossy().into_owned(),
            category.into(),
            &state,
        )
        .unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), content.as_bytes());
    }
    drop(state);
    let conn = crate::core::db::init_db(Some(root.to_str().unwrap())).unwrap();
    crate::core::fs::sync_workspace_to_db(&root, &conn).unwrap();
    let tree = crate::core::db::get_logical_tree(&conn).unwrap();
    let category = tree.iter().find(|node| node.name == "second").unwrap();
    assert_eq!(
        category.children.as_ref().unwrap()[0].id,
        file.to_str().unwrap()
    );
    assert!(
        tree.iter()
            .find(|node| node.name == "first")
            .unwrap()
            .children
            .as_ref()
            .unwrap()
            .is_empty()
    );
    drop(conn);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn category_operations_preserve_files_and_survive_reindexing() {
    let root = std::env::temp_dir().join(format!(
        "nexusdesk-categories-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let file = root.join("note.md");
    let content = "---\ntype: original\n---\nKeep this content";
    std::fs::write(&file, content).unwrap();
    let conn = crate::core::db::init_db(Some(root.to_str().unwrap())).unwrap();
    let index = || {
        crate::core::db::upsert_file_meta(&conn, file.to_str().unwrap(), Some("original"), None, 0)
            .unwrap()
    };
    index();
    super::edit_logical_folder_in_db(&conn, "original", Some("copy"), true, &[]).unwrap();
    assert_eq!(crate::core::db::get_logical_tree(&conn).unwrap().len(), 2);
    assert!(super::edit_logical_folder_in_db(&conn, "original", Some("COPY"), true, &[]).is_err());
    let frontmatter_path = file.to_str().unwrap();
    conn.execute_batch(
        "INSERT INTO logical_refs VALUES ('explicit.md', 'original'), ('hidden.md', '');
         INSERT INTO logical_copies VALUES ('extra.md', 'original');
         INSERT INTO logical_hidden VALUES ('hidden.md', 'original');",
    )
    .unwrap();
    let undo_ids =
        super::edit_logical_folder_in_db(&conn, "original", Some("renamed"), false, &[]).unwrap();
    index();
    let tree = crate::core::db::get_logical_tree(&conn).unwrap();
    assert_eq!(
        tree.iter()
            .map(|node| node.name.as_str())
            .collect::<Vec<_>>(),
        vec!["copy", "renamed"]
    );
    assert!(tree.iter().all(|node| {
        node.children
            .as_ref()
            .unwrap()
            .iter()
            .any(|child| child.id == frontmatter_path)
    }));
    let category = |table: &str, path: &str| -> Option<String> {
        use rusqlite::OptionalExtension;
        conn.query_row(
            &format!("SELECT category FROM {table} WHERE path=?1"),
            [path],
            |row| row.get(0),
        )
        .optional()
        .unwrap()
    };
    assert_eq!(undo_ids.len(), 1);
    assert_eq!(
        category("logical_refs", frontmatter_path).as_deref(),
        Some("renamed")
    );
    let redo_ids =
        super::edit_logical_folder_in_db(&conn, "renamed", Some("original"), false, &undo_ids)
            .unwrap();
    assert_eq!(category("logical_refs", frontmatter_path), None);
    for (table, path) in [
        ("logical_refs", "explicit.md"),
        ("logical_copies", "extra.md"),
        ("logical_hidden", "hidden.md"),
    ] {
        assert_eq!(category(table, path).as_deref(), Some("original"));
    }
    assert_eq!(category("logical_refs", "hidden.md").as_deref(), Some(""));
    let undo_ids_again =
        super::edit_logical_folder_in_db(&conn, "original", Some("renamed"), false, &redo_ids)
            .unwrap();
    assert_eq!(undo_ids_again, undo_ids);
    for (table, path) in [
        ("logical_refs", frontmatter_path),
        ("logical_refs", "explicit.md"),
        ("logical_copies", "extra.md"),
        ("logical_hidden", "hidden.md"),
    ] {
        assert_eq!(category(table, path).as_deref(), Some("renamed"));
    }
    super::edit_logical_folder_in_db(&conn, "renamed", None, false, &[]).unwrap();
    super::edit_logical_folder_in_db(&conn, "copy", None, false, &[]).unwrap();
    index();
    assert!(crate::core::db::get_logical_tree(&conn).unwrap().is_empty());
    assert_eq!(std::fs::read_to_string(file).unwrap(), content);
    drop(conn);
    std::fs::remove_dir_all(root).unwrap();
}
