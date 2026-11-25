use crate::core::fs::FileNode;
use rusqlite::{Connection, Result, TransactionBehavior, params};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;

type Database = Mutex<Option<Connection>>;
pub const BUSY_TIMEOUT: Duration = Duration::from_secs(5);

pub fn global_db() -> &'static Arc<Database> {
    static DB: OnceLock<Arc<Database>> = OnceLock::new();
    DB.get_or_init(Arc::default)
}

pub fn lock_db(db: &Database) -> Result<MutexGuard<'_, Option<Connection>>, String> {
    let mut connection = db.lock().map_err(|error| error.to_string())?;
    if connection.is_none() {
        *connection = Some(init_db(None).map_err(|error| error.to_string())?);
    }
    Ok(connection)
}

pub fn with_global_db<T>(
    operation: impl FnOnce(&mut Connection) -> Result<T, String>,
) -> Result<T, String> {
    let mut connection = lock_db(global_db())?;
    operation(connection.as_mut().expect("SQLite connection initialized"))
}

#[cfg(test)]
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
        let query = format!(
            "EXPLAIN QUERY PLAN SELECT path FROM file_meta WHERE REPLACE(path, '\\', '/'){collation}=?1 OR (REPLACE(path, '\\', '/'){collation}>=?2 AND REPLACE(path, '\\', '/'){collation}<?3)"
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
        let files = crate::core::fs::collect_workspace_metadata(&root).unwrap();
        std::fs::remove_dir_all(&root).unwrap();
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE file_meta(path TEXT UNIQUE, logical_type TEXT, tags TEXT, last_modified INTEGER);
            CREATE TABLE links(source_path TEXT, target_path TEXT, anchor TEXT);").unwrap();
        let tx = conn.unchecked_transaction().unwrap();
        crate::core::fs::apply_workspace_metadata(&files, &tx).unwrap();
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
    fn relations_refresh_after_replacing_links_and_normalize_targets() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE links (source_path TEXT, target_path TEXT, anchor TEXT);")
            .unwrap();
        let source = std::path::Path::new("/notes/sub/source.md");
        crate::core::fs::index_links(
            source,
            "[[../target.md#Title]] [[../target.md#Title]] [[#Local]] [[../other.md|Alias]]",
            &conn,
        )
        .unwrap();
        let outgoing = super::get_links(&conn, "/notes/sub/source.md", false).unwrap();
        assert_eq!(outgoing.len(), 3);
        assert!(outgoing.contains(&("/notes/target.md".into(), "Title".into())));
        assert!(outgoing.contains(&("/notes/sub/source.md".into(), "Local".into())));
        assert_eq!(
            super::get_links(&conn, "/notes/target.md", true).unwrap(),
            vec![("/notes/sub/source.md".into(), "Title".into())]
        );
        crate::core::fs::index_links(source, "[[../other.md#New]]", &conn).unwrap();
        assert!(
            super::get_links(&conn, "/notes/target.md", true)
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            super::get_links(&conn, "/notes/sub/source.md", false).unwrap(),
            vec![("/notes/other.md".into(), "New".into())]
        );
        crate::core::fs::index_links(source, "No links", &conn).unwrap();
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
        crate::core::fs::sync_workspace_to_db(&root, &conn).unwrap();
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

pub fn read_global_value(key: &str) -> Result<Option<String>, String> {
    use rusqlite::OptionalExtension;
    with_global_db(|conn| {
        conn.query_row(
            "SELECT value FROM global_settings WHERE key = ?1",
            [key],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| error.to_string())
    })
}

pub fn write_global_value(key: &str, value: &str) -> Result<(), String> {
    with_global_db(|conn| {
        conn.execute(
            "INSERT INTO global_settings(key,value) VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![key, value],
        )
        .map(|_| ())
        .map_err(|error| error.to_string())
    })
}

pub fn init_db(
    custom_path: Option<&str>,
) -> std::result::Result<Connection, Box<dyn std::error::Error>> {
    let mut db_path = match custom_path {
        Some(p) => PathBuf::from(p),
        None => dirs::home_dir().ok_or("Cannot find home directory")?,
    };
    let global = custom_path.is_none();
    if global {
        db_path.push(".nexus/data");
    } else {
        db_path.push(".nexus");
    }
    fs::create_dir_all(&db_path)?;
    db_path.push(if global { "nexus.db" } else { "index.db" });
    let mut connection = Connection::open(db_path)?;
    connection.busy_timeout(BUSY_TIMEOUT)?;
    connection.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")?;
    let conn = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;

    conn.execute(
        "CREATE TABLE IF NOT EXISTS file_meta (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            path TEXT UNIQUE NOT NULL,
            logical_type TEXT,
            tags TEXT,
            last_modified INTEGER
        )",
        [],
    )?;

    conn.execute(
        "CREATE TABLE IF NOT EXISTS links (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            source_path TEXT NOT NULL,
            target_path TEXT NOT NULL,
            anchor TEXT
        )",
        [],
    )?;

    conn.execute(
        "CREATE TABLE IF NOT EXISTS logical_folders (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT UNIQUE NOT NULL
        )",
        [],
    )?;

    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS logical_refs (path TEXT PRIMARY KEY, category TEXT NOT NULL);",
    )?;
    conn.execute_batch("CREATE TABLE IF NOT EXISTS logical_copies (path TEXT NOT NULL, category TEXT NOT NULL, PRIMARY KEY(path, category));")?;
    conn.execute_batch("CREATE TABLE IF NOT EXISTS logical_hidden (path TEXT NOT NULL, category TEXT NOT NULL, PRIMARY KEY(path, category));")?;
    let has_accessed = conn
        .prepare("PRAGMA table_info(file_meta)")?
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<Result<Vec<_>>>()?
        .iter()
        .any(|name| name == "last_accessed");
    if !has_accessed {
        conn.execute_batch("ALTER TABLE file_meta ADD COLUMN last_accessed INTEGER;")?;
    }
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS file_meta_accessed ON file_meta(last_accessed DESC);",
    )?;
    conn.execute_batch("CREATE TABLE IF NOT EXISTS global_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS terminal_history (command TEXT PRIMARY KEY, position INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS colors (category TEXT PRIMARY KEY COLLATE NOCASE, color TEXT NOT NULL);")?;
    conn.execute_batch("CREATE INDEX IF NOT EXISTS links_source ON links(source_path);")?;
    let collation = if cfg!(windows) { " COLLATE NOCASE" } else { "" };
    for column in ["source_path", "target_path"] {
        conn.execute_batch(&format!(
            "CREATE INDEX IF NOT EXISTS links_{column}_normalized ON links(REPLACE({column}, '\\', '/'){collation});"
        ))?;
    }
    crate::core::local_history::init(&conn)?;
    for table in [
        "file_meta",
        "logical_refs",
        "logical_copies",
        "logical_hidden",
        "local_history",
        "local_history_heads",
    ] {
        index_move_paths(&conn, table)?;
    }
    if conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='graph_files')",
        [],
        |row| row.get::<_, bool>(0),
    )? {
        index_move_paths(&conn, "graph_files")?;
    }
    conn.commit()?;
    Ok(connection)
}

pub fn indexed_path_expression(column: &str) -> String {
    let collation = if cfg!(windows) { " COLLATE NOCASE" } else { "" };
    format!("REPLACE({column}, '\\', '/'){collation}")
}

pub fn index_move_paths(conn: &Connection, table: &str) -> Result<()> {
    let expression = indexed_path_expression("path");
    conn.execute_batch(&format!(
        "CREATE INDEX IF NOT EXISTS {table}_path_normalized ON {table}({expression});"
    ))
}

pub fn upsert_file_meta(
    conn: &Connection,
    path: &str,
    logical_type: Option<&str>,
    tags: Option<&str>,
    last_modified: i64,
) -> Result<()> {
    conn.execute(
        "INSERT INTO file_meta (path, logical_type, tags, last_modified)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(path) DO UPDATE SET
         logical_type = excluded.logical_type,
         tags = excluded.tags,
         last_modified = excluded.last_modified",
        params![path, logical_type, tags, last_modified],
    )?;
    Ok(())
}

pub fn replace_links(conn: &Connection, source: &str, targets: &[(String, String)]) -> Result<()> {
    conn.execute("DELETE FROM links WHERE source_path=?1", [source])?;
    for (target, anchor) in targets {
        conn.execute(
            "INSERT INTO links(source_path,target_path,anchor) VALUES (?1,?2,?3)",
            params![source, target, anchor],
        )?;
    }
    Ok(())
}

pub fn get_links(conn: &Connection, path: &str, reverse: bool) -> Result<Vec<(String, String)>> {
    let (result, filter) = if reverse {
        ("source_path", "target_path")
    } else {
        ("target_path", "source_path")
    };
    let collation = if cfg!(windows) { " COLLATE NOCASE" } else { "" };
    let sql = format!(
        "SELECT DISTINCT REPLACE({result}, '\\', '/'), anchor FROM links WHERE REPLACE({filter}, '\\', '/')=?1{collation} ORDER BY 1, 2"
    );
    let mut stmt = conn.prepare(&sql)?;
    stmt.query_map([path.replace('\\', "/")], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect()
}

pub fn insert_logical_folder(conn: &Connection, name: &str) -> Result<()> {
    conn.execute(
        "INSERT OR IGNORE INTO logical_folders (name) VALUES (?1)",
        params![name],
    )?;
    Ok(())
}

pub fn get_logical_tree(conn: &Connection) -> Result<Vec<FileNode>> {
    Ok(resolve_logical_tree(read_logical_tree(conn)?))
}

pub fn read_logical_tree(conn: &Connection) -> Result<Vec<FileNode>> {
    let mut type_map: HashMap<String, Vec<FileNode>> = HashMap::new();

    let mut folder_stmt = conn.prepare("SELECT name FROM logical_folders")?;
    let folder_iter = folder_stmt.query_map([], |row| row.get::<_, String>(0))?;
    for folder in folder_iter {
        if let Ok(name) = folder {
            type_map.entry(name).or_insert_with(Vec::new);
        }
    }

    let mut stmt = conn.prepare("SELECT path, logical_type FROM file_meta WHERE logical_type IS NOT NULL AND logical_type != '' AND path NOT IN (SELECT path FROM logical_refs)")?;
    let file_iter = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;

    for file in file_iter {
        if let Ok((path, logical_type)) = file {
            let name = PathBuf::from(&path)
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_string();
            let node = FileNode {
                missing: false,
                id: path,
                name,
                children: None,
                is_leaf: true,
            };
            type_map
                .entry(logical_type)
                .or_insert_with(Vec::new)
                .push(node);
        }
    }

    let mut refs = conn.prepare("SELECT path, category FROM logical_refs WHERE category != '' UNION SELECT path, category FROM logical_copies ORDER BY path")?;
    for reference in refs.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })? {
        let (path, category) = reference?;
        // Explicit references take precedence over legacy frontmatter categories.
        let source = PathBuf::from(&path);
        type_map.entry(category).or_default().push(FileNode {
            missing: false,
            id: path,
            name: source
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_string(),
            children: None,
            is_leaf: false,
        });
    }
    let mut root_nodes = Vec::new();
    for (logical_type, mut children) in type_map {
        children.sort_by(|a, b| {
            if a.is_leaf == b.is_leaf {
                a.name.cmp(&b.name)
            } else if a.is_leaf {
                std::cmp::Ordering::Greater
            } else {
                std::cmp::Ordering::Less
            }
        });

        root_nodes.push(FileNode {
            id: format!("logical_{}", logical_type),
            name: logical_type,
            children: Some(children),
            is_leaf: false,
            missing: false,
        });
    }

    root_nodes.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(root_nodes)
}

pub fn resolve_logical_tree(mut nodes: Vec<FileNode>) -> Vec<FileNode> {
    for category in &mut nodes {
        if let Some(children) = &mut category.children {
            for node in children.iter_mut() {
                let path = std::path::Path::new(&node.id);
                let metadata = std::fs::metadata(path).ok();
                node.missing = metadata.is_none();
                let directory = !node.is_leaf && metadata.is_some_and(|meta| meta.is_dir());
                node.is_leaf = !directory;
                node.children = if directory {
                    Some(crate::core::fs::read_dir_shallow(path).unwrap_or_default())
                } else {
                    None
                };
            }
            children.sort_by(|a, b| a.is_leaf.cmp(&b.is_leaf).then_with(|| a.name.cmp(&b.name)));
        }
    }
    nodes
}

#[cfg(test)]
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
    fn references_include_directories_and_leave_source_unchanged() {
        let root = std::env::temp_dir().join(format!(
            "nexusdesk-reference-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(root.join("folder")).unwrap();
        let file = root.join("folder/note.txt");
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
        assert_eq!(std::path::PathBuf::from(&entries[0].id), file);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "same file");
        drop(conn);
        std::fs::remove_dir_all(root).unwrap();
    }
}

pub fn touch_file(conn: &Connection, path: &str) -> Result<()> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    conn.execute("INSERT INTO file_meta(path,last_accessed) VALUES (?1,MAX(?2,COALESCE((SELECT MAX(last_accessed)+1 FROM file_meta),?2))) ON CONFLICT(path) DO UPDATE SET last_accessed=MAX(?2,COALESCE((SELECT MAX(last_accessed)+1 FROM file_meta),?2))", params![path,now])?;
    Ok(())
}

#[cfg(test)]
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
