use super::*;

fn workspace() -> (PathBuf, std::sync::Mutex<Option<rusqlite::Connection>>) {
    let root = std::env::temp_dir().join(format!(
        "nexusdesk-incremental-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let conn = db::init_db(Some(root.to_str().unwrap())).unwrap();
    (root, std::sync::Mutex::new(Some(conn)))
}

fn category(
    connection: &std::sync::Mutex<Option<rusqlite::Connection>>,
    path: &std::path::Path,
) -> String {
    connection
        .lock()
        .unwrap()
        .as_ref()
        .unwrap()
        .query_row(
            "SELECT logical_type FROM file_meta WHERE path=?1",
            [path.to_str().unwrap()],
            |r| r.get(0),
        )
        .unwrap()
}

#[test]
fn git_ignored_documents_keep_categories_and_links_in_full_and_incremental_indexes() {
    let (root, conn) = workspace();
    std::fs::create_dir_all(root.join("private")).unwrap();
    std::fs::write(root.join(".gitignore"), "private/\n").unwrap();
    std::fs::write(root.join(".ignore"), "private/\n").unwrap();
    let path = root.join("private").join("note.md");
    std::fs::write(&path, "---\ntype: initial\n---\n[[old.md]]").unwrap();
    let root_path = root.to_string_lossy().into_owned();
    let file_path = path.to_string_lossy().into_owned();
    sync_project_index_blocking(root_path.clone(), None, &conn).unwrap();
    assert_eq!(category(&conn, &path), "initial");

    std::fs::write(&path, "---\ntype: updated\n---\n[[new.md]]").unwrap();
    sync_project_index_blocking(root_path.clone(), Some(vec![file_path.clone()]), &conn).unwrap();
    assert_eq!(category(&conn, &path), "updated");

    std::fs::write(&path, "---\ntype: rescanned\n---\n[[final.md]]").unwrap();
    sync_project_index_blocking(root_path, None, &conn).unwrap();
    assert_eq!(category(&conn, &path), "rescanned");
    {
        let guard = conn.lock().unwrap();
        let links = db::get_links(guard.as_ref().unwrap(), &file_path, false).unwrap();
        assert_eq!(links.len(), 1);
        assert!(links[0].0.ends_with("/final.md"));
    }
    drop(conn);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn incremental_index_only_reads_changed_paths_and_preserves_renamed_references() {
    let (root, conn) = workspace();
    let old_dir = root.join("old");
    std::fs::create_dir_all(&old_dir).unwrap();
    let a = old_dir.join("a.md");
    let b = root.join("b.md");
    std::fs::write(&a, "---\ntype: alpha\n---\n[[../b.md]]").unwrap();
    std::fs::write(&b, "---\ntype: beta\n---").unwrap();
    sync_project_index_blocking(root.to_string_lossy().into_owned(), None, &conn).unwrap();
    std::fs::write(&a, "---\ntype: changed\n---").unwrap();
    std::fs::write(&b, "---\ntype: not-in-this-event\n---").unwrap();
    sync_project_index_blocking(
        root.to_string_lossy().into_owned(),
        Some(vec![a.to_string_lossy().into_owned()]),
        &conn,
    )
    .unwrap();
    assert_eq!(category(&conn, &a), "changed");
    assert_eq!(category(&conn, &b), "beta");
    let new_dir = root.join("renamed");
    std::fs::rename(&old_dir, &new_dir).unwrap();
    sync_project_index_blocking(
        root.to_string_lossy().into_owned(),
        Some(vec![
            old_dir.to_string_lossy().into_owned(),
            new_dir.to_string_lossy().into_owned(),
        ]),
        &conn,
    )
    .unwrap();
    assert_eq!(category(&conn, &new_dir.join("a.md")), "changed");
    let tree = get_logical_tree_blocking(&AppState {
        db_conn: std::sync::Arc::new(conn),
    })
    .unwrap();
    let entries = tree
        .iter()
        .find(|n| n.name == "changed")
        .unwrap()
        .children
        .as_ref()
        .unwrap();
    assert!(
        entries
            .iter()
            .any(|n| n.id == a.to_string_lossy() && n.missing)
    );
    assert!(
        entries
            .iter()
            .any(|n| n.id == new_dir.join("a.md").to_string_lossy() && !n.missing)
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn saved_metadata_cannot_be_overwritten_by_an_older_index_snapshot() {
    let (root, conn) = workspace();
    let path = root.join("note.md");
    std::fs::write(&path, "---\ntype: old\n---\n[[old.md]]").unwrap();
    let snapshot = fs::collect_workspace_metadata(&root).unwrap();
    assert!(
        write_file_blocking(
            path.to_str().unwrap(),
            "---\ntype: new\n---\n[[new.md]]",
            &conn
        )
        .unwrap()
    );
    {
        let guard = conn.lock().unwrap();
        let db = guard.as_ref().unwrap();
        fs::apply_workspace_metadata(&snapshot, db).unwrap();
        let links = db::get_links(db, path.to_str().unwrap(), false).unwrap();
        assert_eq!(links.len(), 1);
        assert!(links[0].0.ends_with("/new.md"));
    }
    assert_eq!(category(&conn, &path), "new");
    assert!(
        !write_file_blocking(
            path.to_str().unwrap(),
            "---\ntype: new\n---\nbody only",
            &conn
        )
        .unwrap()
    );
    drop(conn);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn changed_scopes_merge_subtrees_and_reject_outside_paths() {
    let root = PathBuf::from("workspace");
    let scopes = index_scopes(
        &root,
        Some(vec![
            "workspace/a/note.md".into(),
            "workspace/a".into(),
            "workspace/a-other/note.md".into(),
            "workspace2/out.md".into(),
            "workspace/../out.md".into(),
        ]),
    );
    assert_eq!(scopes, vec![root.join("a"), root.join("a-other/note.md")]);
}
