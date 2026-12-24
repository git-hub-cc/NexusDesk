use nexusdesk_lib::core::db::*;

mod tests {
    #[test]
    fn link_deletion_and_normalized_lookups_use_indexes() {
        let root = std::env::temp_dir().join(format!(
            "nexusdesk-link-plans-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let conn = super::init_db(Some(root.to_str().unwrap())).unwrap();
        let collation = if cfg!(windows) { " COLLATE NOCASE" } else { "" };
        let queries = [
            "DELETE FROM links WHERE source_path=?1".to_owned(),
            format!(
                "SELECT target_path FROM links WHERE REPLACE(source_path, '\\', '/')=?1{collation}"
            ),
            format!(
                "SELECT source_path FROM links WHERE REPLACE(target_path, '\\', '/')=?1{collation}"
            ),
        ];
        for query in queries {
            let mut statement = conn
                .prepare(&format!("EXPLAIN QUERY PLAN {query}"))
                .unwrap();
            let details = statement
                .query_map(["C:/notes/a.md"], |row| row.get::<_, String>(3))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap();
            assert!(
                details
                    .iter()
                    .any(|line| line.contains("SEARCH links") && line.contains("INDEX")),
                "{details:?}"
            );
        }
        let normalized = super::indexed_path_expression("path");
        let query = format!(
            "EXPLAIN QUERY PLAN SELECT path FROM file_meta WHERE {normalized}=?1 OR ({normalized}>=?2 AND {normalized}<?3)"
        );
        let mut statement = conn.prepare(&query).unwrap();
        let details = statement
            .query_map(["C:/notes", "C:/notes/", "C:/notes0"], |r| {
                r.get::<_, String>(3)
            })
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert!(
            details.iter().all(|line| !line.contains("SCAN file_meta")),
            "{details:?}"
        );
        drop(statement);
        drop(conn);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn wal_readers_can_read_during_an_uncommitted_write() {
        let root = std::env::temp_dir().join(format!(
            "nexusdesk-wal-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let conn = super::init_db(Some(root.to_str().unwrap())).unwrap();
        let mode: String = conn
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .unwrap();
        let synchronous: i64 = conn
            .query_row("PRAGMA synchronous", [], |r| r.get(0))
            .unwrap();
        assert_eq!(mode, "wal");
        assert_eq!(synchronous, 1);
        let reader = rusqlite::Connection::open(root.join(".nexus/index.db")).unwrap();
        reader.busy_timeout(std::time::Duration::ZERO).unwrap();
        let tx = conn.unchecked_transaction().unwrap();
        super::upsert_file_meta(&tx, "note.md", Some("note"), None, 1).unwrap();
        let count: i64 = reader
            .query_row("SELECT COUNT(*) FROM file_meta", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0);
        tx.commit().unwrap();
        let count: i64 = reader
            .query_row("SELECT COUNT(*) FROM file_meta", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
        drop(reader);
        drop(conn);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn collected_index_can_be_applied_without_source_files() {
        let root = std::env::temp_dir().join(format!(
            "nexusdesk-snapshot-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(root.join("nested")).unwrap();
        let path = root.join("nested/note.md");
        std::fs::write(&path, "---\ntype: tool\n---\n[[../target.md#Title]]").unwrap();
        let files = nexusdesk_lib::core::fs::collect_workspace_metadata(&root).unwrap();
        std::fs::remove_dir_all(&root).unwrap();
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE file_meta(path TEXT UNIQUE, logical_type TEXT, tags TEXT, last_modified INTEGER);
            CREATE TABLE links(source_path TEXT, target_path TEXT, anchor TEXT);").unwrap();
        let tx = conn.unchecked_transaction().unwrap();
        nexusdesk_lib::core::fs::apply_workspace_metadata(&files, &tx).unwrap();
        tx.commit().unwrap();
        let category: String = conn
            .query_row("SELECT logical_type FROM file_meta", [], |r| r.get(0))
            .unwrap();
        assert_eq!(category, "tool");
        assert_eq!(
            super::get_links(&conn, path.to_str().unwrap(), false).unwrap(),
            vec![(
                root.join("target.md").to_string_lossy().replace('\\', "/"),
                "Title".into()
            )]
        );
    }

    #[test]
    fn tree_relation_detects_missing_and_restored_targets() {
        use nexusdesk_lib::core::fs::tree_file_links;

        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("source.tree");
        let target = root.path().join("guide.pdf");
        let mut links = tree_file_links(&source, "[指南](guide.pdf#intro)");

        links[0].check_targets();
        let preview = serde_json::to_value(&links).unwrap();
        assert_eq!(preview[0]["files"][0]["missing"], true);
        assert_eq!(preview[0]["files"][0]["anchor"], "intro");

        std::fs::write(target, "").unwrap();
        links[0].check_targets();
        let preview = serde_json::to_value(&links).unwrap();
        assert_eq!(preview[0]["files"][0]["missing"], false);
    }

    #[test]
    fn relations_refresh_after_replacing_links_and_normalize_targets() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE links (source_path TEXT, target_path TEXT, anchor TEXT);")
            .unwrap();
        let source = std::path::Path::new("/notes/sub/source.md");
        let replace = |content: &str| {
            let links = nexusdesk_lib::core::fs::collect_links(source, content).unwrap();
            super::replace_links(&conn, &source.to_string_lossy(), &links).unwrap();
        };
        replace("[[../target.md#Title]] [[../target.md#Title]] [[#Local]] [[../other.md|Alias]]");
        let outgoing = super::get_links(&conn, "/notes/sub/source.md", false).unwrap();
        assert_eq!(outgoing.len(), 3);
        assert!(outgoing.contains(&("/notes/target.md".into(), "Title".into())));
        assert!(outgoing.contains(&("/notes/sub/source.md".into(), "Local".into())));
        assert_eq!(
            super::get_links(&conn, "/notes/target.md", true).unwrap(),
            vec![("/notes/sub/source.md".into(), "Title".into())]
        );
        replace("[[../other.md#New]]");
        assert!(
            super::get_links(&conn, "/notes/target.md", true)
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            super::get_links(&conn, "/notes/sub/source.md", false).unwrap(),
            vec![("/notes/other.md".into(), "New".into())]
        );
        replace("No links");
        assert!(
            super::get_links(&conn, "/notes/sub/source.md", false)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn relations_match_windows_path_separators() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE links (source_path TEXT, target_path TEXT, anchor TEXT);")
            .unwrap();
        super::replace_links(
            &conn,
            r"C:\notes\source.md",
            &[(r"C:\notes\target.md".into(), "Title".into())],
        )
        .unwrap();
        assert_eq!(
            super::get_links(&conn, "C:/notes/target.md", true).unwrap(),
            vec![("C:/notes/source.md".into(), "Title".into())]
        );
        assert_eq!(
            super::get_links(&conn, "C:/notes/source.md", false).unwrap(),
            vec![("C:/notes/target.md".into(), "Title".into())]
        );
    }

    #[test]
    fn index_path_conflict_returns_error_without_panicking() {
        let root = std::env::temp_dir().join(format!(
            "nexusdesk-index-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&root).unwrap();
        std::fs::write(
            root.join("missing-type.md"),
            "---\ntitle: Example\n---\nText",
        )
        .unwrap();
        std::fs::write(root.join("scalar.md"), "---\nhello\n---\nText").unwrap();
        std::fs::write(root.join("valid.md"), "---\ntype: tool\n---\nText").unwrap();
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE file_meta (path TEXT UNIQUE, logical_type TEXT, tags TEXT, last_modified INTEGER);").unwrap();
        let files = nexusdesk_lib::core::fs::collect_workspace_metadata(&root).unwrap();
        nexusdesk_lib::core::fs::apply_workspace_metadata(&files, &conn).unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM file_meta", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 3);
        let category: String = conn
            .query_row(
                "SELECT logical_type FROM file_meta WHERE logical_type IS NOT NULL",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(category, "tool");
        std::fs::write(root.join(".nexus"), "existing file").unwrap();
        let result = super::init_db(Some(root.to_str().unwrap()));
        assert!(result.is_err());
        drop(result);
        std::fs::remove_dir_all(&root).unwrap();
    }
}

mod reference_tests {
    #[test]
    fn missing_references_remain_visible_and_recover_when_restored() {
        let root = std::env::temp_dir().join(format!(
            "nexusdesk-missing-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("图片接口.http");
        std::fs::write(&path, "GET https://example.com").unwrap();
        let conn = super::init_db(Some(root.to_str().unwrap())).unwrap();
        conn.execute(
            "INSERT INTO logical_refs(path, category) VALUES (?1, 'notes')",
            [path.to_str().unwrap()],
        )
        .unwrap();
        let existing = super::get_logical_tree(&conn).unwrap();
        assert!(!existing[0].children.as_ref().unwrap()[0].missing);
        std::fs::remove_file(&path).unwrap();
        let missing = super::get_logical_tree(&conn).unwrap();
        assert!(missing[0].children.as_ref().unwrap()[0].missing);
        assert_eq!(
            missing[0].children.as_ref().unwrap()[0].name,
            "图片接口.http"
        );
        drop(conn);
        let conn = super::init_db(Some(root.to_str().unwrap())).unwrap();
        let reopened = super::get_logical_tree(&conn).unwrap();
        assert!(reopened[0].children.as_ref().unwrap()[0].missing);
        std::fs::write(&path, "GET https://example.com").unwrap();
        let restored = super::get_logical_tree(&conn).unwrap();
        assert!(!restored[0].children.as_ref().unwrap()[0].missing);
        std::fs::rename(&path, root.join("renamed.tree")).unwrap();
        let renamed = super::get_logical_tree(&conn).unwrap();
        assert!(renamed[0].children.as_ref().unwrap()[0].missing);
        drop(conn);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn directory_references_load_all_descendants_and_refresh_without_changing_source() {
        let root = std::env::temp_dir().join(format!(
            "nexusdesk-reference-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(root.join("folder/topics/deep")).unwrap();
        let file = root.join("folder/topics/deep/note.txt");
        std::fs::write(&file, "same file").unwrap();
        let conn = super::init_db(Some(root.to_str().unwrap())).unwrap();
        conn.execute(
            "INSERT INTO logical_refs(path, category) VALUES (?1, 'notes')",
            [root.join("folder").to_str().unwrap()],
        )
        .unwrap();
        let tree = super::get_logical_tree(&conn).unwrap();
        let directory = &tree[0].children.as_ref().unwrap()[0];
        assert!(!directory.is_leaf);
        let entries = directory.children.as_ref().unwrap();
        let nested = entries[0].children.as_ref().unwrap()[0]
            .children
            .as_ref()
            .unwrap();
        assert_eq!(std::path::PathBuf::from(&nested[0].id), file);
        let added = root.join("folder/topics/deep/added.txt");
        std::fs::write(&added, "new file").unwrap();
        let refreshed = super::get_logical_tree(&conn).unwrap();
        let refreshed_directory = &refreshed[0].children.as_ref().unwrap()[0];
        let refreshed_nested = refreshed_directory.children.as_ref().unwrap()[0]
            .children
            .as_ref()
            .unwrap()[0]
            .children
            .as_ref()
            .unwrap();
        assert_eq!(refreshed_nested.len(), 2);
        assert_eq!(std::path::PathBuf::from(&refreshed_nested[0].id), added);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "same file");
        drop(conn);
        std::fs::remove_dir_all(root).unwrap();
    }
}

mod recent_tests {
    #[test]
    fn migrates_legacy_database_and_indexing_preserves_access() {
        let root = std::env::temp_dir().join(format!(
            "nexusdesk-recent-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(root.join(".nexus")).unwrap();
        let legacy = rusqlite::Connection::open(root.join(".nexus/index.db")).unwrap();
        legacy.execute_batch("CREATE TABLE file_meta(path TEXT UNIQUE, logical_type TEXT, tags TEXT, last_modified INTEGER);").unwrap();
        drop(legacy);
        let conn = super::init_db(Some(root.to_str().unwrap())).unwrap();
        super::touch_file(&conn, "one.md").unwrap();
        super::touch_file(&conn, "two.md").unwrap();
        super::touch_file(&conn, "one.md").unwrap();
        super::upsert_file_meta(&conn, "one.md", Some("note"), None, 100).unwrap();
        let first: String = conn
            .query_row(
                "SELECT path FROM file_meta ORDER BY last_accessed DESC LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(first, "one.md");
        drop(conn);
        std::fs::remove_dir_all(root).unwrap();
    }
}
