use crate::core::fs::FileNode;
use rusqlite::{Connection, Result, TransactionBehavior, params};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;

pub(crate) type Database = Mutex<Option<Connection>>;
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
    })?;
    notify_global_settings_changed();
    Ok(())
}

pub(crate) fn global_settings_signal() -> Result<PathBuf, String> {
    dirs::home_dir()
        .map(|home| home.join(".nexus/data/global-settings.changed"))
        .ok_or_else(|| "Cannot find home directory".into())
}

pub(crate) fn notify_global_settings_changed() {
    // 文件只用于跨进程通知，设置始终从已提交的 SQLite 快照读取。
    if let Err(error) = global_settings_signal().and_then(|path| {
        fs::write(path, uuid::Uuid::new_v4().to_string()).map_err(|error| error.to_string())
    }) {
        log::warn!("Cannot notify global settings change: {error}");
    }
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
        CREATE TABLE IF NOT EXISTS terminal_history (command TEXT PRIMARY KEY, position INTEGER NOT NULL);")?;
    if global {
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS software_installations (
                package_id TEXT PRIMARY KEY COLLATE NOCASE
            );",
        )?;
    }
    conn.execute_batch("CREATE INDEX IF NOT EXISTS links_source ON links(source_path);")?;
    let collation = if cfg!(windows) { " COLLATE NOCASE" } else { "" };
    for column in ["source_path", "target_path"] {
        conn.execute_batch(&format!(
            "CREATE INDEX IF NOT EXISTS links_{column}_normalized ON links(REPLACE({column}, '\\', '/'){collation});"
        ))?;
    }
    if cfg!(windows) {
        let expression = indexed_path_expression("source_path");
        conn.execute_batch(&format!(
            "CREATE INDEX IF NOT EXISTS links_source_path_move_key ON links({expression});"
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
    let path = format!("REPLACE({column}, '\\', '/')");
    if cfg!(windows) {
        format!(
            "RTRIM(CASE
                WHEN SUBSTR({path}, 1, 8) = '//?/UNC/' COLLATE NOCASE THEN '//' || SUBSTR({path}, 9)
                WHEN SUBSTR({path}, 1, 4) = '//?/' THEN SUBSTR({path}, 5)
                ELSE {path}
            END, '/') COLLATE NOCASE"
        )
    } else {
        path
    }
}

pub fn index_move_paths(conn: &Connection, table: &str) -> Result<()> {
    let expression = indexed_path_expression("path");
    let index = if cfg!(windows) {
        "path_move_key"
    } else {
        "path_normalized"
    };
    conn.execute_batch(&format!(
        "CREATE INDEX IF NOT EXISTS {table}_{index} ON {table}({expression});"
    ))?;
    if cfg!(windows) {
        conn.execute_batch(&format!("DROP INDEX IF EXISTS {table}_path_normalized;"))?;
    }
    Ok(())
}

pub fn indexed_file_paths_in_scope_sql() -> String {
    let path = indexed_path_expression("path");
    // 目录自身与子路径范围互不重叠，分别查询可保留表达式索引查找。
    format!(
        "SELECT path FROM file_meta WHERE {path}=?1
         UNION ALL
         SELECT path FROM file_meta WHERE {path}>=?2 AND {path}<?3"
    )
}

pub fn without_logical_reference(path: &str) -> String {
    let reference = indexed_path_expression("logical_refs.path");
    let path = indexed_path_expression(path);
    format!("NOT EXISTS (SELECT 1 FROM logical_refs WHERE {reference}={path})")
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
    for name in folder_iter.flatten() {
        type_map.entry(name).or_default();
    }

    let without_reference = without_logical_reference("file_meta.path");
    let mut stmt = conn.prepare(&format!(
        "SELECT path, logical_type FROM file_meta
         WHERE logical_type IS NOT NULL AND logical_type != '' AND {without_reference}"
    ))?;
    let file_iter = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;

    for (path, logical_type) in file_iter.flatten() {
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
        type_map.entry(logical_type).or_default().push(node);
    }

    let mut refs = conn.prepare("SELECT path, category FROM logical_refs WHERE category != '' UNION SELECT path, category FROM logical_copies ORDER BY path")?;
    for reference in refs.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })? {
        let (path, category) = reference?;
        // 显式引用优先于旧 frontmatter 分类。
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
        let mut paths = std::collections::HashSet::new();
        children.retain(|node| paths.insert(crate::core::fs::index_path_key(&node.id)));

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
    fn read_directory(path: &std::path::Path) -> Vec<FileNode> {
        let mut nodes = crate::core::fs::read_dir_shallow_partial(path).unwrap_or_default();
        for node in &mut nodes {
            if !node.is_leaf {
                node.children = Some(read_directory(std::path::Path::new(&node.id)));
            }
        }
        nodes
    }

    for category in &mut nodes {
        if let Some(children) = &mut category.children {
            for node in children.iter_mut() {
                let path = std::path::Path::new(&node.id);
                let metadata = std::fs::metadata(path).ok();
                node.missing = metadata.is_none();
                let directory = !node.is_leaf && metadata.is_some_and(|meta| meta.is_dir());
                node.is_leaf = !directory;
                node.children = if directory {
                    Some(read_directory(path))
                } else {
                    None
                };
            }
            children.sort_by(|a, b| a.is_leaf.cmp(&b.is_leaf).then_with(|| a.name.cmp(&b.name)));
        }
    }
    nodes
}

pub fn touch_file(conn: &Connection, path: &str) -> Result<()> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    conn.execute("INSERT INTO file_meta(path,last_accessed) VALUES (?1,MAX(?2,COALESCE((SELECT MAX(last_accessed)+1 FROM file_meta),?2))) ON CONFLICT(path) DO UPDATE SET last_accessed=MAX(?2,COALESCE((SELECT MAX(last_accessed)+1 FROM file_meta),?2))", params![path,now])?;
    Ok(())
}
