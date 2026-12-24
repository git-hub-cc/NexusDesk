#[test]
fn logical_sync_snapshot_shares_absolute_paths_across_projects() {
    let root = std::env::temp_dir().join(format!(
        "nexusdesk-logical-sync-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let inside = root.join("notes/inside.md");
    std::fs::create_dir_all(inside.parent().unwrap()).unwrap();
    std::fs::write(&inside, "note").unwrap();
    let outside = root.parent().unwrap().join("outside.md");
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE file_meta(path TEXT UNIQUE, logical_type TEXT);
         CREATE TABLE logical_folders(id INTEGER PRIMARY KEY, name TEXT UNIQUE);
         CREATE TABLE logical_refs(path TEXT PRIMARY KEY, category TEXT NOT NULL);
         CREATE TABLE logical_copies(path TEXT NOT NULL, category TEXT NOT NULL, PRIMARY KEY(path, category));
         CREATE TABLE logical_hidden(path TEXT NOT NULL, category TEXT NOT NULL, PRIMARY KEY(path, category));
         INSERT INTO logical_folders(name) VALUES ('notes'), ('empty');",
    )
    .unwrap();
    conn.execute(
        "INSERT INTO logical_refs(path,category) VALUES (?1,'notes')",
        [inside.to_string_lossy().as_ref()],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO logical_copies(path,category) VALUES (?1,'copy')",
        [outside.to_string_lossy().as_ref()],
    )
    .unwrap();

    let snapshot = super::logical_sync_data(&conn, root.to_str().unwrap()).unwrap();
    assert_eq!(snapshot.workspace, "global");
    assert_eq!(snapshot.entries.len(), 2);
    assert!(
        snapshot
            .entries
            .iter()
            .any(|entry| entry.path == super::sync_absolute_path(inside.to_str().unwrap()))
    );
    assert!(
        snapshot
            .entries
            .iter()
            .any(|entry| entry.path == super::sync_absolute_path(outside.to_str().unwrap()))
    );
    let other = super::logical_sync_data(&conn, "nonexistent-project").unwrap();
    assert_eq!(other.workspace, snapshot.workspace);
    assert_eq!(other.entries.len(), snapshot.entries.len());
    assert!(snapshot.folders.contains(&"empty".to_string()));
    conn.execute(
        "INSERT INTO file_meta(path,logical_type) VALUES (?1,'notes')",
        [inside.to_string_lossy().as_ref()],
    )
    .unwrap();
    let mut invalid: super::LogicalSyncData =
        serde_json::from_value(serde_json::to_value(&snapshot).unwrap()).unwrap();
    invalid.entries[0].path = "relative.md".into();
    assert!(super::apply_logical_sync_data_in_db(&conn, "", invalid).is_err());
    assert_eq!(
        super::logical_sync_data(&conn, "").unwrap().entries.len(),
        2
    );
    let restored: super::LogicalSyncData =
        serde_json::from_value(serde_json::to_value(&snapshot).unwrap()).unwrap();
    super::apply_logical_sync_data_in_db(&conn, "another-project", restored).unwrap();
    assert_eq!(
        super::logical_sync_data(&conn, "").unwrap().entries.len(),
        2
    );
    super::apply_logical_sync_data_in_db(
        &conn,
        root.to_str().unwrap(),
        super::LogicalSyncData {
            workspace: snapshot.workspace,
            folders: vec!["empty".into()],
            entries: vec![],
            deleted_folders: vec!["notes".into()],
        },
    )
    .unwrap();
    let after = super::logical_sync_data(&conn, root.to_str().unwrap()).unwrap();
    assert_eq!(after.folders, vec!["empty"]);
    assert!(after.entries.iter().all(|entry| entry.category != "notes"));
    let outside_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM logical_copies", [], |row| row.get(0))
        .unwrap();
    assert_eq!(outside_count, 0);
    std::fs::remove_dir_all(root).unwrap();
}
#[cfg(windows)]
#[test]
fn logical_sync_reuses_path_for_new_windows_aliases() {
    let root = tempfile::tempdir().unwrap();
    let conn = crate::core::db::init_db(root.path().to_str()).unwrap();
    let entries = [
        ("C:/Notes/README.md", "Final", "reference"),
        ("c:/notes/readme.md", "Final", "reference"),
        ("C:\\NOTES\\README.md", "Archive", "copy"),
    ]
    .map(|(path, category, kind)| super::LogicalSyncEntry {
        path: path.into(),
        category: category.into(),
        kind: kind.into(),
    });
    super::apply_logical_sync_data_in_db(
        &conn,
        "",
        super::LogicalSyncData {
            workspace: "global".into(),
            folders: vec![],
            entries: entries.into(),
            deleted_folders: vec![],
        },
    )
    .unwrap();
    let snapshot = super::logical_sync_data(&conn, "").unwrap();
    assert_eq!(snapshot.entries.len(), 2);
    assert!(
        snapshot
            .entries
            .iter()
            .all(|entry| entry.path == "C:/Notes/README.md")
    );
    assert!(
        snapshot
            .entries
            .iter()
            .any(|entry| entry.category == "Final")
    );
    assert!(
        snapshot
            .entries
            .iter()
            .any(|entry| entry.category == "Archive")
    );
}
