use super::*;

#[test]
fn moving_files_leaves_database_available_and_invalidates_older_scan() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("from.md");
    let destination = root.path().join("to");
    std::fs::create_dir(&destination).unwrap();
    std::fs::write(&source, "[[next.md]]").unwrap();
    let conn = db::init_db(root.path().to_str()).unwrap();
    conn.execute("INSERT INTO terminal_history VALUES ('command', 0)", [])
        .unwrap();
    conn.execute(
        "INSERT INTO logical_refs VALUES (?1, 'category')",
        [source.to_str().unwrap()],
    )
    .unwrap();
    let connection = std::sync::Mutex::new(Some(conn));
    let opts = fs::TransferOptions::default();
    let plan = fs::MovePlan::new(&source, &destination, None, &opts).unwrap();
    let old_scan = Scan::begin([root.path()]);
    let (outcome, pending) = execute_local_move(&connection, &plan, || {
        let guard = connection.try_lock().expect("磁盘操作期间不能持有数据库锁");
        let conn = guard.as_ref().unwrap();
        assert_eq!(
            conn.query_row("SELECT command FROM terminal_history", [], |row| row
                .get::<_, String>(0))
                .unwrap(),
            "command"
        );
        conn.execute(
            "INSERT INTO global_settings VALUES ('setting', 'value')",
            [],
        )
        .unwrap();
        assert!(Write::begin([plan.source.as_path()]).is_err());
        drop(guard);
        let outcome = plan.execute(&opts);
        assert!(old_scan.apply(|| ()).is_none());
        outcome
    })
    .unwrap();
    assert!(pending.is_none());
    assert!(outcome.error.is_none());
    assert!(!source.exists());
    let guard = connection.lock().unwrap();
    let conn = guard.as_ref().unwrap();
    assert_eq!(
        conn.query_row("SELECT path FROM logical_refs", [], |row| row
            .get::<_, String>(0))
            .unwrap(),
        outcome.target
    );
    let links = db::get_links(conn, &outcome.target, false).unwrap();
    assert_eq!(links.len(), 1);
    assert!(links[0].0.ends_with("/to/next.md"));
}

#[test]
fn merging_moves_only_entries_that_were_not_skipped() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source");
    let target_dir = root.path().join("target");
    let destination = target_dir.join("source");
    std::fs::create_dir(&source).unwrap();
    std::fs::create_dir_all(&destination).unwrap();
    let skipped = source.join("keep.md");
    let moved = source.join("move.md");
    for file in [&skipped, &moved, &destination.join("keep.md")] {
        std::fs::write(file, "note").unwrap();
    }
    let conn = db::init_db(root.path().to_str()).unwrap();
    for path in [&skipped, &moved] {
        conn.execute(
            "INSERT INTO logical_refs VALUES (?1, 'category')",
            [path.to_str().unwrap()],
        )
        .unwrap();
    }
    let opts = fs::TransferOptions {
        merge_folders: true,
        skip_all: true,
        ..Default::default()
    };
    let plan = fs::MovePlan::new(&source, &target_dir, None, &opts).unwrap();
    let connection = std::sync::Mutex::new(Some(conn));
    let (outcome, pending) =
        execute_local_move(&connection, &plan, || plan.execute(&opts)).unwrap();
    assert!(outcome.error.is_none());
    assert!(pending.is_none());
    assert_eq!(outcome.moved.len(), 1);
    assert!(skipped.exists());
    assert!(!moved.exists());
    let guard = connection.lock().unwrap();
    let conn = guard.as_ref().unwrap();
    for path in [skipped.to_string_lossy().as_ref(), &outcome.moved[0].target] {
        assert!(
            conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM logical_refs WHERE path=?1)",
                [path],
                |row| row.get::<_, bool>(0)
            )
            .unwrap()
        );
    }
}

#[test]
fn index_write_contention_can_retry_without_moving_the_file_again() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source.md");
    std::fs::write(&source, "note").unwrap();
    let conn = db::init_db(root.path().to_str()).unwrap();
    conn.execute(
        "INSERT INTO logical_refs VALUES (?1, 'category')",
        [source.to_str().unwrap()],
    )
    .unwrap();
    let blocker = rusqlite::Connection::open(root.path().join(".nexus/index.db")).unwrap();
    blocker.execute_batch("BEGIN IMMEDIATE").unwrap();
    let connection = std::sync::Mutex::new(Some(conn));
    let opts = fs::TransferOptions::default();
    let plan = fs::MovePlan::new(&source, root.path(), Some("target.md"), &opts).unwrap();
    let (outcome, pending) =
        execute_local_move(&connection, &plan, || plan.execute(&opts)).unwrap();
    let pending = pending.expect("应保留索引提交任务");
    assert!(!source.exists());
    assert!(plan.target.is_file());
    let guard = connection.try_lock().unwrap();
    assert_eq!(
        guard
            .as_ref()
            .unwrap()
            .query_row("SELECT path FROM logical_refs", [], |row| row
                .get::<_, String>(0))
            .unwrap(),
        source.to_string_lossy()
    );
    drop(guard);
    blocker.execute_batch("COMMIT").unwrap();
    commit_move_index(&connection, &outcome.moved).unwrap();
    drop(pending);
    let guard = connection.lock().unwrap();
    assert_eq!(
        guard
            .as_ref()
            .unwrap()
            .query_row("SELECT path FROM logical_refs", [], |row| row
                .get::<_, String>(0))
            .unwrap(),
        outcome.target
    );
}
#[test]
fn moving_back_to_an_indexed_path_preserves_source_metadata() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    conn.execute_batch("CREATE TABLE file_meta(path TEXT UNIQUE, tags TEXT);
        CREATE TABLE logical_refs(path TEXT PRIMARY KEY, category TEXT);
        CREATE TABLE graph_files(category TEXT, path TEXT, PRIMARY KEY(category,path));
        INSERT INTO file_meta VALUES ('project/old.md','stale'), ('project/new.md','current');
        INSERT INTO logical_refs VALUES ('project/old.md','stale'), ('project/new.md','current');
        INSERT INTO graph_files VALUES ('shared','project/old.md'), ('shared','project/new.md'), ('extra','project/new.md');").unwrap();
    super::remap_entry_paths(&conn, "project/new.md", "project/old.md").unwrap();
    let tags: String = conn
        .query_row(
            "SELECT tags FROM file_meta WHERE path='project/old.md'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(tags, "current");
    let category: String = conn
        .query_row(
            "SELECT category FROM logical_refs WHERE path='project/old.md'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(category, "current");
    let memberships: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM graph_files WHERE path='project/old.md'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(memberships, 2);
    super::remap_entry_paths(&conn, "project/old.md", "project/new.md").unwrap();
    assert_eq!(
        conn.query_row("SELECT tags FROM file_meta", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "current"
    );
}

#[test]
fn directory_move_replaces_stale_nested_index_entries() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE file_meta(path TEXT UNIQUE, tags TEXT);
        INSERT INTO file_meta VALUES ('project/folder/note.md','current');",
    )
    .unwrap();
    let target = std::path::Path::new("project/moved").join("note.md");
    conn.execute(
        "INSERT INTO file_meta VALUES (?1,'stale')",
        [target.to_str().unwrap()],
    )
    .unwrap();
    super::remap_entry_paths(&conn, "project/folder", "project/moved").unwrap();
    let rows: (i64, String) = conn
        .query_row("SELECT COUNT(*), tags FROM file_meta", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap();
    assert_eq!(rows, (1, "current".into()));
}

#[cfg(windows)]
#[test]
fn moving_windows_paths_preserves_legacy_logical_rules() {
    let root = tempfile::tempdir().unwrap();
    let conn = db::init_db(root.path().to_str()).unwrap();
    for table in ["logical_refs", "logical_copies", "logical_hidden"] {
        for path in [
            r"\\?\C:\Project\Note.md",
            r"\\?\unc\Server\Share\Folder\Nested.md",
            r"\\?\unc\Server\Share\Folder-other\Keep.md",
        ] {
            conn.execute(&format!("INSERT INTO {table} VALUES (?1, 'notes')"), [path])
                .unwrap();
        }
    }

    update_moved_paths(
        &conn,
        &[
            fs::MovedPath {
                source: r"C:\Project\Note.md".into(),
                target: r"C:\Project\Renamed.md".into(),
                subtree: false,
            },
            fs::MovedPath {
                source: r"\\?\unc\Server\Share\Folder".into(),
                target: r"\\Server\Share\Moved".into(),
                subtree: true,
            },
        ],
    )
    .unwrap();

    for table in ["logical_refs", "logical_copies", "logical_hidden"] {
        let mut stmt = conn
            .prepare(&format!("SELECT path FROM {table} ORDER BY path"))
            .unwrap();
        let paths = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(
            paths,
            [
                r"C:\Project\Renamed.md",
                r"\\?\unc\Server\Share\Folder-other\Keep.md",
                r"\\Server\Share\Moved\Nested.md",
            ]
        );
    }
}

#[test]
fn rename_and_directory_move_preserve_graph_memberships() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    conn.execute_batch("CREATE TABLE graph_files(category TEXT, path TEXT, PRIMARY KEY(category,path));
        INSERT INTO graph_files VALUES ('a','project/old.tree'), ('b','project/old.tree'), ('c','project/folder/nested.tree'), ('d','project/folder-other/keep.tree');").unwrap();
    super::remap_entry_paths(&conn, "project/old.tree", "project/new.tree").unwrap();
    super::remap_entry_paths(&conn, "project/folder", "project/moved").unwrap();
    let count = |path: &str| {
        conn.query_row(
            "SELECT COUNT(*) FROM graph_files WHERE replace(path, char(92), '/')=?1",
            [path],
            |row| row.get::<_, i64>(0),
        )
        .unwrap()
    };
    assert_eq!(count("project/new.tree"), 2);
    assert_eq!(count("project/moved/nested.tree"), 1);
    assert_eq!(count("project/folder-other/keep.tree"), 1);
    assert_eq!(count("project/old.tree"), 0);
}
