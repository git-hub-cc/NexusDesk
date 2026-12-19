#[test]
fn graph_sync_accepts_absolute_tree_memberships_across_projects() {
    let data = super::GraphSyncData {
        workspace: "global".into(),
        categories: vec![super::GraphSyncCategory {
            name: "分类".into(),
        }],
        files: ["/first/map.tree", r"D:\second\map.TREE", r"\\server\share\map.tree"]
            .into_iter()
            .map(|path| super::GraphSyncFile {
                category: "分类".into(),
                path: path.into(),
            })
            .collect(),
    };
    assert!(super::validate_graph_sync_data(&data).is_ok());
    let mut invalid = data.clone();
    for path in ["notes/map.tree", "D:map.tree", "/notes/../outside.tree", "/notes/map.md"] {
        invalid.files[0].path = path.into();
        assert!(super::validate_graph_sync_data(&invalid).is_err());
    }
    invalid.files[0].path = "/notes/map.tree".into();
    invalid.files[0].category = "missing".into();
    assert!(super::validate_graph_sync_data(&invalid).is_err());
    invalid = data;
    invalid.workspace = "folder:old".into();
    assert!(super::validate_graph_sync_data(&invalid).is_err());
}

#[test]
fn category_edits_preserve_links_and_reject_duplicates() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    super::schema(&conn).unwrap();
    conn.execute(
        "INSERT INTO graph_categories(name) VALUES ('first'), ('occupied')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO graph_files(category,path) VALUES ('first','sample.tree')",
        [],
    )
    .unwrap();
    assert!(super::edit_category(&conn, "first", Some("occupied")).is_err());
    super::edit_category(&conn, "first", Some("FIRST")).unwrap();
    super::edit_category(&conn, "FIRST", Some("renamed")).unwrap();
    let category: String = conn
        .query_row("SELECT category FROM graph_files", [], |row| row.get(0))
        .unwrap();
    assert_eq!(category, "renamed");
    super::edit_category(&conn, "renamed", None).unwrap();
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM graph_files", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM graph_categories", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
}

#[test]
fn links_only_tree_files_to_existing_categories_without_copying() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    super::schema(&conn).unwrap();
    conn.execute("INSERT INTO graph_categories(name) VALUES ('分类')", [])
        .unwrap();
    let folder = std::env::temp_dir().join(format!("nexusdesk-graph-{}", std::process::id()));
    std::fs::create_dir_all(&folder).unwrap();
    let path = folder.join("sample.tree");
    std::fs::write(&path, "根节点\n  子节点").unwrap();
    let paths = vec![path.to_string_lossy().to_string()];
    assert!(super::link_files(&conn, "", &paths, &[]).is_err());
    super::link_files(&conn, "分类", &paths, &[]).unwrap();
    super::link_files(&conn, "分类", &paths, &[]).unwrap();
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM graph_files", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "根节点\n  子节点");
    assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 1);
    let invalid = folder.join("invalid.md");
    std::fs::write(&invalid, "text").unwrap();
    assert!(
        super::link_files(&conn, "分类", &[invalid.to_string_lossy().to_string()], &[]).is_err()
    );
    std::fs::remove_dir_all(folder).unwrap();
}

#[test]
fn moving_graph_files_rolls_back_target_links_when_removing_sources_fails() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("map.tree");
    std::fs::write(&path, "root").unwrap();
    let paths = vec![path.to_string_lossy().into_owned()];
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    super::schema(&conn).unwrap();
    conn.execute(
        "INSERT INTO graph_categories(name) VALUES ('source'), ('target')",
        [],
    )
    .unwrap();
    super::link_files(&conn, "source", &paths, &[]).unwrap();
    let sources = vec![super::GraphSyncFile {
        category: "source".into(),
        path: conn
            .query_row("SELECT path FROM graph_files", [], |row| row.get(0))
            .unwrap(),
    }];
    conn.execute_batch(
        "CREATE TRIGGER reject_removal BEFORE DELETE ON graph_files
         BEGIN SELECT RAISE(ABORT, 'removal failed'); END;",
    )
    .unwrap();
    assert!(super::link_files(&conn, "target", &paths, &sources).is_err());
    assert!(
        super::read_category_files(&conn, "target")
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        super::read_category_files(&conn, "source").unwrap(),
        [sources[0].path.clone()]
    );
    conn.execute_batch("DROP TRIGGER reject_removal;").unwrap();
    super::link_files(&conn, "target", &paths, &sources).unwrap();
    assert!(
        super::read_category_files(&conn, "source")
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        super::read_category_files(&conn, "target").unwrap(),
        [sources[0].path.clone()]
    );
}
