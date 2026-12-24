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
    assert_eq!(
        fs::index_path_key(&links[0].0),
        fs::index_path_key(&root.path().join("next.md").to_string_lossy())
    );
}

#[test]
fn moving_tree_file_rebases_relative_markdown_and_wiki_links() {
    let root = tempfile::tempdir().unwrap();
    let source_dir = root.path().join("trees/nested");
    let target_dir = root.path().join("archive");
    let docs = root.path().join("docs");
    std::fs::create_dir_all(&source_dir).unwrap();
    std::fs::create_dir_all(&target_dir).unwrap();
    std::fs::create_dir_all(&docs).unwrap();
    let source = source_dir.join("map.tree");
    let content =
        "\u{feff}map\r\n    [需求](../../docs/需求.md#范围)\r\n\t[[../../docs/主题|主题]]";
    std::fs::write(&source, content.as_bytes()).unwrap();
    let connection = std::sync::Mutex::new(Some(db::init_db(root.path().to_str()).unwrap()));
    let opts = fs::TransferOptions::default();
    let plan = fs::MovePlan::new(&source, &target_dir, None, &opts).unwrap();

    let (outcome, pending) =
        execute_local_move(&connection, &plan, || plan.execute(&opts)).unwrap();

    assert!(pending.is_none());
    assert!(outcome.link_warnings.is_empty());
    let target = target_dir.join("map.tree");
    let bytes = std::fs::read(&target).unwrap();
    assert_eq!(
        bytes,
        "\u{feff}map\r\n    [需求](../docs/%E9%9C%80%E6%B1%82.md#范围)\r\n\t[[../docs/主题.md|主题]]".as_bytes()
    );
    let content = fs::read_markdown_file(&target).unwrap();
    assert!(content.starts_with("map"));
    let links = fs::collect_links(&target, &content).unwrap();
    assert_eq!(links.len(), 2);
    assert_eq!(
        fs::index_path_key(&links[0].0),
        fs::index_path_key(&docs.join("需求.md").to_string_lossy())
    );
    assert_eq!(
        fs::index_path_key(&links[1].0),
        fs::index_path_key(&docs.join("主题.md").to_string_lossy())
    );
}

#[test]
fn moving_directory_rebases_tree_links_and_external_backlinks() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("docs");
    let target_dir = root.path().join("archive");
    std::fs::create_dir_all(&source).unwrap();
    std::fs::create_dir_all(&target_dir).unwrap();
    let tree_path = source.join("map.tree");
    let internal_target = source.join("plan.md");
    let external_target = root.path().join("shared.md");
    let backlink_source = root.path().join("README.md");
    std::fs::write(&tree_path, "map\n  [计划](plan.md)\n  [[../shared|共享]]").unwrap();
    std::fs::write(&internal_target, "计划").unwrap();
    std::fs::write(&external_target, "共享").unwrap();
    std::fs::write(&backlink_source, "[图谱](docs/map.tree)").unwrap();
    let conn = db::init_db(root.path().to_str()).unwrap();
    let indexed = fs::collect_workspace_metadata(root.path()).unwrap();
    fs::apply_workspace_metadata(&indexed, &conn).unwrap();
    let connection = std::sync::Mutex::new(Some(conn));
    let opts = fs::TransferOptions::default();
    let plan = fs::MovePlan::new(&source, &target_dir, None, &opts).unwrap();

    let (outcome, pending) =
        execute_local_move(&connection, &plan, || plan.execute(&opts)).unwrap();

    assert!(pending.is_none());
    assert!(outcome.link_warnings.is_empty());
    let moved_tree = target_dir.join("docs/map.tree");
    let content = std::fs::read_to_string(&moved_tree).unwrap();
    assert!(content.contains("[计划](plan.md)"));
    assert!(content.contains("[[../../shared.md|共享]]"));
    let links = fs::collect_links(&moved_tree, &content).unwrap();
    assert_eq!(links.len(), 2);
    assert_eq!(
        fs::index_path_key(&links[0].0),
        fs::index_path_key(&target_dir.join("docs/plan.md").to_string_lossy())
    );
    assert_eq!(
        fs::index_path_key(&links[1].0),
        fs::index_path_key(&external_target.to_string_lossy())
    );
    assert_eq!(
        std::fs::read_to_string(&backlink_source).unwrap(),
        "[图谱](archive/docs/map.tree)"
    );
    let guard = connection.lock().unwrap();
    let conn = guard.as_ref().unwrap();
    assert_eq!(
        db::get_links(conn, &external_target.to_string_lossy(), true)
            .unwrap()
            .into_iter()
            .map(|(path, anchor)| (fs::index_path_key(&path), anchor))
            .collect::<Vec<_>>(),
        vec![(
            fs::index_path_key(&moved_tree.to_string_lossy()),
            String::new()
        )]
    );
    assert_eq!(
        db::get_links(conn, &moved_tree.to_string_lossy(), true)
            .unwrap()
            .into_iter()
            .map(|(path, anchor)| (fs::index_path_key(&path), anchor))
            .collect::<Vec<_>>(),
        vec![(
            fs::index_path_key(&backlink_source.to_string_lossy()),
            String::new()
        )]
    );
}

#[test]
fn moving_markdown_preserves_reference_definition_syntax() {
    let root = tempfile::tempdir().unwrap();
    let source_dir = root.path().join("source");
    let target_dir = root.path().join("archive");
    std::fs::create_dir_all(source_dir.join("docs")).unwrap();
    std::fs::create_dir_all(&target_dir).unwrap();
    let source = source_dir.join("README.md");
    let content = concat!(
        "[手册][guide] [附录][a\\]:b] [引用][quoted]\r\n\r\n",
        "[guide]: docs/a&#46;md&#63;view=short\r\n",
        "[a\\]:b]: <docs/章节%20一.md?view=all#内容> \"附录\"\r\n",
        "> [quoted]:\r\n>   docs/b\\(1\\).md '引用'\r\n",
    );
    std::fs::write(&source, content).unwrap();
    let connection = std::sync::Mutex::new(Some(db::init_db(root.path().to_str()).unwrap()));
    let opts = fs::TransferOptions::default();
    let plan = fs::MovePlan::new(&source, &target_dir, None, &opts).unwrap();
    let (outcome, pending) =
        execute_local_move(&connection, &plan, || plan.execute(&opts)).unwrap();
    assert!(pending.is_none());
    assert!(outcome.link_warnings.is_empty());
    assert_eq!(
        std::fs::read_to_string(&plan.target).unwrap(),
        concat!(
            "[手册][guide] [附录][a\\]:b] [引用][quoted]\r\n\r\n",
            "[guide]: ../source/docs/a.md&#63;view=short\r\n",
            "[a\\]:b]: <../source/docs/%E7%AB%A0%E8%8A%82%20%E4%B8%80.md?view=all#内容> \"附录\"\r\n",
            "> [quoted]:\r\n>   ../source/docs/b%281%29.md '引用'\r\n",
        ),
    );
    let guard = connection.lock().unwrap();
    let links = db::get_links(guard.as_ref().unwrap(), &outcome.target, false).unwrap();
    assert_eq!(links.len(), 3);
    for (file, anchor) in [("a.md", ""), ("章节 一.md", "内容"), ("b(1).md", "")] {
        let path = fs::index_path_key(&source_dir.join("docs").join(file).to_string_lossy());
        assert!(
            links
                .iter()
                .any(|(target, value)| fs::index_path_key(target) == path && value == anchor)
        );
    }
}

#[cfg(windows)]
#[test]
fn rebasing_across_windows_roots_produces_indexable_links() {
    for (source, destination, expected) in [
        (
            r"\\?\C:\project\trees\map.tree",
            r"C:\project\archive\nested\map.tree",
            "../../docs/plan.md",
        ),
        (
            r"\\?\C:\project\trees\map.tree",
            r"D:\archive\map.tree",
            "C%3A/project/docs/plan.md",
        ),
        (
            r"\\?\UNC\server\share\trees\map.tree",
            r"\\server\share\archive\nested\map.tree",
            "../../docs/plan.md",
        ),
        (
            r"\\?\UNC\server\share\trees\map.tree",
            r"D:\archive\map.tree",
            "%2F%2Fserver/share/docs/plan.md",
        ),
    ] {
        let content = "[plan](../docs/plan.md)";
        let source = Path::new(source);
        let moved = fs::MovedPath {
            source: source.to_string_lossy().into_owned(),
            target: destination.into(),
            subtree: false,
        };
        let rewritten = fs::rewrite_moved_document_links(content, source, &[moved]);
        assert_eq!(rewritten, format!("[plan]({expected})"));
        let old = fs::collect_links(source, content).unwrap();
        let new = fs::collect_links(Path::new(destination), &rewritten).unwrap();
        assert_eq!(old.len(), 1);
        assert_eq!(new.len(), 1);
        assert_eq!(fs::index_path_key(&old[0].0), fs::index_path_key(&new[0].0));
    }
}

#[test]
fn overwriting_backlink_document_rewrites_only_the_moved_content() {
    let root = tempfile::tempdir().unwrap();
    let source_dir = root.path().join("source");
    let target_dir = root.path().join("target");
    std::fs::create_dir(&source_dir).unwrap();
    std::fs::create_dir(&target_dir).unwrap();
    let source = source_dir.join("entry.md");
    let target = target_dir.join("entry.md");
    let content = "[entry](../source/entry.md) [guide](guide.md)";
    std::fs::write(&source, content).unwrap();
    std::fs::write(&target, content).unwrap();
    let conn = db::init_db(root.path().to_str()).unwrap();
    fs::apply_workspace_metadata(&fs::collect_workspace_metadata(root.path()).unwrap(), &conn)
        .unwrap();
    let connection = std::sync::Mutex::new(Some(conn));
    let opts = fs::TransferOptions {
        overwrite_all: true,
        ..Default::default()
    };
    let plan = fs::MovePlan::new(&source, &target_dir, None, &opts).unwrap();

    let (outcome, pending) =
        execute_local_move(&connection, &plan, || plan.execute(&opts)).unwrap();

    assert!(pending.is_none());
    assert!(outcome.error.is_none());
    assert!(outcome.link_warnings.is_empty());
    assert_eq!(
        std::fs::read_to_string(&target).unwrap(),
        "[entry](entry.md) [guide](../source/guide.md)"
    );
}

#[test]
fn merging_rewrites_existing_backlink_inside_destination() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("incoming/team");
    let target_dir = root.path().join("destination");
    let target = target_dir.join("team");
    std::fs::create_dir_all(&source).unwrap();
    std::fs::create_dir_all(&target).unwrap();
    std::fs::write(source.join("todo.md"), "待办").unwrap();
    let backlink = target.join("README.md");
    std::fs::write(&backlink, "[待办](../../incoming/team/todo.md)").unwrap();
    let conn = db::init_db(root.path().to_str()).unwrap();
    fs::apply_workspace_metadata(&fs::collect_workspace_metadata(root.path()).unwrap(), &conn)
        .unwrap();
    let connection = std::sync::Mutex::new(Some(conn));
    let opts = fs::TransferOptions {
        merge_folders: true,
        ..Default::default()
    };
    let plan = fs::MovePlan::new(&source, &target_dir, None, &opts).unwrap();

    let (outcome, pending) =
        execute_local_move(&connection, &plan, || plan.execute(&opts)).unwrap();

    assert!(pending.is_none());
    assert!(outcome.error.is_none());
    assert!(outcome.link_warnings.is_empty());
    assert_eq!(
        std::fs::read_to_string(backlink).unwrap(),
        "[待办](todo.md)"
    );
}

#[test]
fn failed_backlink_writes_allow_other_links_and_index_to_update() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source.md");
    let readonly = root.path().join("a.md");
    let modified = root.path().join("b.md");
    let writable = root.path().join("z.md");
    std::fs::write(&source, "待办").unwrap();
    for backlink in [&readonly, &modified, &writable] {
        std::fs::write(backlink, "[待办](source.md)").unwrap();
    }
    let original_permissions = std::fs::metadata(&readonly).unwrap().permissions();
    let mut permissions = original_permissions.clone();
    permissions.set_readonly(true);
    std::fs::set_permissions(&readonly, permissions).unwrap();
    let conn = db::init_db(root.path().to_str()).unwrap();
    fs::apply_workspace_metadata(&fs::collect_workspace_metadata(root.path()).unwrap(), &conn)
        .unwrap();
    let connection = std::sync::Mutex::new(Some(conn));
    let opts = fs::TransferOptions::default();
    let plan = fs::MovePlan::new(&source, root.path(), Some("target.md"), &opts).unwrap();

    let result = execute_local_move(&connection, &plan, || {
        let outcome = plan.execute(&opts);
        std::fs::write(&modified, "[外部修改](other.md)").unwrap();
        outcome
    });
    std::fs::set_permissions(&readonly, original_permissions).unwrap();
    let (outcome, pending) = result.unwrap();

    assert!(pending.is_none());
    assert!(!outcome.index_pending);
    assert!(outcome.index_warning.is_none());
    assert_eq!(outcome.link_warnings.len(), 2);
    assert_eq!(
        std::fs::read_to_string(&readonly).unwrap(),
        "[待办](source.md)"
    );
    assert_eq!(
        std::fs::read_to_string(&modified).unwrap(),
        "[外部修改](other.md)"
    );
    assert_eq!(
        std::fs::read_to_string(&writable).unwrap(),
        "[待办](target.md)"
    );
    assert!(Write::begin([root.path()]).is_ok());
    assert!(Scan::begin([root.path()]).apply(|| ()).is_some());
    let guard = connection.lock().unwrap();
    let conn = guard.as_ref().unwrap();
    let links = db::get_links(conn, &outcome.target, true).unwrap();
    assert_eq!(links.len(), 1);
    assert_eq!(
        fs::index_path_key(&links[0].0),
        fs::index_path_key(&writable.to_string_lossy())
    );
    let links = db::get_links(conn, &modified.to_string_lossy(), false).unwrap();
    assert_eq!(links.len(), 1);
    assert!(links[0].0.ends_with("other.md"));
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
    let backlink = root.path().join("README.md");
    std::fs::write(&source, "note").unwrap();
    std::fs::write(&backlink, "[原文件](source.md)").unwrap();
    let conn = db::init_db(root.path().to_str()).unwrap();
    fs::apply_workspace_metadata(&fs::collect_workspace_metadata(root.path()).unwrap(), &conn)
        .unwrap();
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
    assert!(outcome.index_pending);
    assert!(!source.exists());
    assert!(plan.target.is_file());
    assert!(Write::begin([plan.source.as_path(), plan.target.as_path()]).is_ok());
    assert_eq!(
        std::fs::read_to_string(&backlink).unwrap(),
        "[原文件](target.md)"
    );
    assert!(!retry_move_index(&connection, &pending, false).unwrap());

    let next_plan = fs::MovePlan::new(&plan.target, root.path(), Some("final.md"), &opts).unwrap();
    let (next, worker) =
        execute_local_move(&connection, &next_plan, || next_plan.execute(&opts)).unwrap();
    assert!(next.index_pending);
    assert!(worker.is_none());
    assert!(!plan.target.exists());
    assert_eq!(
        std::fs::read_to_string(&backlink).unwrap(),
        "[原文件](final.md)"
    );
    let scan = Scan::begin([root.path()]);
    assert!(scan.apply(|| ()).is_some());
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
    assert!(retry_move_index(&connection, &pending, false).unwrap());
    assert!(scan.apply(|| ()).is_none());
    let guard = connection.lock().unwrap();
    assert_eq!(
        guard
            .as_ref()
            .unwrap()
            .query_row("SELECT path FROM logical_refs", [], |row| row
                .get::<_, String>(0))
            .unwrap(),
        next.target
    );
    assert!(next_plan.target.is_file());
    assert!(!plan.target.exists());
    let conn = guard.as_ref().unwrap();
    let links = db::get_links(conn, &next.target, true).unwrap();
    assert_eq!(links.len(), 1);
    assert_eq!(
        fs::index_path_key(&links[0].0),
        fs::index_path_key(&backlink.to_string_lossy())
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

#[test]
fn restoring_a_stashed_folder_preserves_links_and_reindexes_original_paths() {
    let root = tempfile::tempdir().unwrap();
    let project = root.path();
    let folder = project.join("nested/deep");
    let tree = folder.join("目录 内链接.tree");
    let note = folder.join("引用.md");
    let docs = project.join("docs");
    let destination = docs.join("中文 目标.md");
    let backlink = project.join("backlink.md");
    let tree_content = "\u{feff}导航\r\n    [跳转](../../docs/中文%20目标.md)\r\n";
    let note_content = "\u{feff}[目标][ref]\r\n\r\n[ref]: ../../docs/中文%20目标.md\r\n";
    let backlink_content = "[导航](nested/deep/目录%20内链接.tree)";
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::create_dir_all(&docs).unwrap();
    std::fs::write(&destination, "# 目标").unwrap();
    std::fs::write(&backlink, backlink_content).unwrap();

    let db = db::init_db(project.to_str()).unwrap();
    fs::apply_workspace_metadata(&fs::collect_workspace_metadata(project).unwrap(), &db).unwrap();
    let connection = std::sync::Mutex::new(Some(db));
    std::fs::write(&tree, tree_content).unwrap();
    std::fs::write(&note, note_content).unwrap();

    for cycle in 0..2 {
        let backup = PathBuf::from(
            tauri::async_runtime::block_on(stash_entry(folder.to_string_lossy().into_owned()))
                .unwrap(),
        );
        assert!(!folder.exists());

        if cycle == 0 {
            std::fs::create_dir(&folder).unwrap();
            std::fs::write(&tree, "新文件").unwrap();
            assert!(restore_stashed_path(&connection, &backup, &folder).is_err());
            assert_eq!(std::fs::read_to_string(&tree).unwrap(), "新文件");
            assert_eq!(
                std::fs::read(backup.join(tree.file_name().unwrap())).unwrap(),
                tree_content.as_bytes(),
            );
            std::fs::remove_file(&tree).unwrap();
            std::fs::remove_dir(&folder).unwrap();
        }

        let (outcome, retry) = restore_stashed_path(&connection, &backup, &folder).unwrap();
        assert!(retry.is_none());
        assert!(outcome.index_warning.is_none());
        assert!(!backup.exists());
        assert_eq!(std::fs::read(&tree).unwrap(), tree_content.as_bytes());
        assert_eq!(std::fs::read(&note).unwrap(), note_content.as_bytes());
        assert_eq!(std::fs::read_to_string(&backlink).unwrap(), backlink_content);

        let guard = connection.lock().unwrap();
        let db = guard.as_ref().unwrap();
        for source in [&tree, &note] {
            let links = db::get_links(db, &source.to_string_lossy(), false).unwrap();
            assert_eq!(links.len(), 1);
            assert_eq!(
                fs::index_path_key(&links[0].0),
                fs::index_path_key(&destination.to_string_lossy()),
            );
        }
        let inbound = db::get_links(db, &tree.to_string_lossy(), true).unwrap();
        assert_eq!(inbound.len(), 1);
        assert_eq!(
            fs::index_path_key(&inbound[0].0),
            fs::index_path_key(&backlink.to_string_lossy()),
        );
    }
}
