use crate::state::AppState;
use rusqlite::{Connection, params};
use tauri::State;

#[derive(serde::Serialize, serde::Deserialize, Clone)]
pub struct GraphSyncCategory {
    pub name: String,
}

#[derive(serde::Serialize, serde::Deserialize, Clone)]
pub struct GraphSyncFile {
    pub category: String,
    pub path: String,
}

#[derive(serde::Serialize, serde::Deserialize, Clone)]
pub struct GraphSyncData {
    pub workspace: String,
    pub categories: Vec<GraphSyncCategory>,
    pub files: Vec<GraphSyncFile>,
}

#[derive(serde::Serialize)]
pub struct GraphCategory {
    name: String,
    pub(crate) files: Vec<String>,
    #[serde(rename = "missingFiles")]
    pub(crate) missing_files: Vec<String>,
}

pub(in crate::commands) fn schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS graph_categories (name TEXT PRIMARY KEY COLLATE NOCASE);
        CREATE TABLE IF NOT EXISTS graph_files (category TEXT NOT NULL COLLATE NOCASE, path TEXT NOT NULL, PRIMARY KEY(category, path));")
        .and_then(|()| crate::core::db::index_move_paths(conn, "graph_files"))
        .map_err(|e| e.to_string())
}

fn is_absolute_tree_path(path: &str) -> bool {
    if path.starts_with('\\') && !path.starts_with(r"\\") {
        return false;
    }
    let normalized = crate::commands::files::fs_cmds::sync_absolute_path(path);
    let bytes = normalized.as_bytes();
    let drive = matches!(bytes, [letter, b':', b'/', ..] if letter.is_ascii_alphabetic());
    let absolute = if let Some(unc) = normalized.strip_prefix("//") {
        let mut parts = unc.split('/');
        matches!((parts.next(), parts.next(), parts.next()), (Some(host), Some(share), Some(_))
            if !host.is_empty() && !matches!(host, "." | "?") && !share.is_empty())
    } else {
        drive || normalized.starts_with('/')
    };
    absolute
        && !normalized.contains('\0')
        && !normalized.split('/').any(|part| part == "..")
        && std::path::Path::new(&normalized)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("tree"))
}

pub(in crate::commands) fn validate_graph_sync_data(data: &GraphSyncData) -> Result<(), String> {
    if data.workspace != "global" {
        return Err("云端图谱分区必须使用全局数据".into());
    }
    let mut names = std::collections::HashSet::new();
    for category in &data.categories {
        if category.name.trim().is_empty() || !names.insert(category.name.to_lowercase()) {
            return Err("云端图谱分类包含无效或重复名称".into());
        }
    }
    for file in &data.files {
        if !is_absolute_tree_path(&file.path) || !names.contains(&file.category.to_lowercase()) {
            return Err("云端图谱分区包含无效文件关联".into());
        }
    }
    Ok(())
}

#[tauri::command]
pub fn get_graph_sync_data(state: State<'_, AppState>) -> Result<GraphSyncData, String> {
    let guard = state.db_conn.lock().map_err(|error| error.to_string())?;
    let conn = guard.as_ref().ok_or("数据库未初始化")?;
    schema(conn)?;
    let categories = read_categories(conn)?;
    let mut files = Vec::new();
    let mut statement = conn
        .prepare("SELECT category, path FROM graph_files ORDER BY category, path")
        .map_err(|e| e.to_string())?;
    let rows = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (category, path) = row.map_err(|e| e.to_string())?;
        files.push(GraphSyncFile {
            category,
            path: crate::commands::files::fs_cmds::sync_absolute_path(&path),
        });
    }
    Ok(GraphSyncData {
        workspace: "global".into(),
        categories,
        files,
    })
}

fn read_categories(conn: &Connection) -> Result<Vec<GraphSyncCategory>, String> {
    let mut statement = conn
        .prepare_cached("SELECT name FROM graph_categories ORDER BY name")
        .map_err(|error| error.to_string())?;
    statement
        .query_map([], |row| Ok(GraphSyncCategory { name: row.get(0)? }))
        .map_err(|error| error.to_string())?
        .collect::<Result<_, _>>()
        .map_err(|error| error.to_string())
}

fn read_category_files(conn: &Connection, category: &str) -> Result<Vec<String>, String> {
    let mut statement = conn
        .prepare_cached("SELECT path FROM graph_files WHERE category=?1 ORDER BY path")
        .map_err(|e| e.to_string())?;
    statement
        .query_map([category], |row| row.get(0))
        .map_err(|e| e.to_string())?
        .collect::<Result<_, _>>()
        .map_err(|e| e.to_string())
}

pub(in crate::commands) fn category_sources(
    conn: &Connection,
    category: &str,
) -> Result<Vec<String>, String> {
    schema(conn)?;
    let exists: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM graph_categories WHERE name=?1)",
            [category],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if !exists {
        return Err("图谱分类不存在".into());
    }
    read_category_files(conn, category)
}

pub(in crate::commands) fn apply_graph_sync_data(
    data: GraphSyncData,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    validate_graph_sync_data(&data)?;
    let guard = state.db_conn.lock().map_err(|error| error.to_string())?;
    let conn = guard.as_ref().ok_or("数据库未初始化")?;
    schema(conn)?;
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM graph_files", [])
        .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM graph_categories", [])
        .map_err(|e| e.to_string())?;
    for category in &data.categories {
        tx.execute(
            "INSERT INTO graph_categories(name) VALUES (?1)",
            [&category.name],
        )
        .map_err(|e| e.to_string())?;
    }
    for file in &data.files {
        let path = crate::commands::files::fs_cmds::sync_absolute_path(&file.path);
        let path = if cfg!(windows) && std::path::Path::new(&path).is_absolute() {
            path.replace('/', "\\")
        } else {
            path
        };
        tx.execute(
            "INSERT INTO graph_files(category,path) VALUES (?1,?2)",
            params![file.category, path],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    drop(guard);
    use tauri::Emitter;
    let _ = app.emit("nexusdesk-graph-data-changed", ());
    Ok(())
}

#[tauri::command]
pub fn get_graph_categories(state: State<'_, AppState>) -> Result<Vec<GraphCategory>, String> {
    let guard = state.db_conn.lock().unwrap();
    let Some(conn) = guard.as_ref() else {
        return Ok(vec![]);
    };
    schema(conn)?;
    let mut categories = Vec::new();
    for GraphSyncCategory { name } in read_categories(conn)? {
        categories.push(GraphCategory {
            files: read_category_files(conn, &name)?,
            name,
            missing_files: Vec::new(),
        });
    }
    drop(guard);
    for category in &mut categories {
        category.missing_files = category
            .files
            .iter()
            .filter(|path| {
                let path = std::path::Path::new(path);
                !path.is_absolute() || !path.is_file()
            })
            .cloned()
            .collect();
    }
    Ok(categories)
}

#[tauri::command]
pub fn create_graph_category(name: String, state: State<'_, AppState>) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("请输入分类名称".into());
    }
    let guard = state.db_conn.lock().unwrap();
    let conn = guard.as_ref().ok_or("请先打开项目")?;
    schema(conn)?;
    conn.execute("INSERT INTO graph_categories(name) VALUES (?1)", [name])
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn link_files(
    conn: &Connection,
    category: &str,
    paths: &[String],
    sources: &[GraphSyncFile],
) -> Result<(), String> {
    schema(conn)?;
    let exists: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM graph_categories WHERE name=?1)",
            [category],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if !exists {
        return Err("请将文件拖入图谱分类，不能放在根目录".into());
    }
    let paths = paths
        .iter()
        .map(|path| {
            let path = std::path::Path::new(path);
            if !path.is_file()
                || !path
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("tree"))
            {
                return Err("图谱分类仅接受 .tree 文件".to_string());
            }
            std::fs::canonicalize(path)
                .map(|path| {
                    let value = path.to_string_lossy().to_string();
                    if let Some(unc) = value.strip_prefix(r"\\?\UNC\") {
                        format!(r"\\{}", unc)
                    } else {
                        value.strip_prefix(r"\\?\").unwrap_or(&value).to_string()
                    }
                })
                .map_err(|e| e.to_string())
        })
        .collect::<Result<Vec<_>, _>>()?;
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    for path in paths {
        tx.execute(
            "INSERT OR IGNORE INTO graph_files(category, path) VALUES (?1, ?2)",
            params![category, path],
        )
        .map_err(|e| e.to_string())?;
    }
    delete_file_links(&tx, sources, Some(category))?;
    tx.commit().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn link_graph_files(
    category: String,
    paths: Vec<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let guard = state.db_conn.lock().unwrap();
    let conn = guard.as_ref().ok_or("请先打开项目")?;
    link_files(conn, &category, &paths, &[])
}

#[tauri::command]
pub fn move_graph_files(
    category: String,
    paths: Vec<String>,
    sources: Vec<GraphSyncFile>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let guard = state.db_conn.lock().map_err(|error| error.to_string())?;
    let conn = guard.as_ref().ok_or("请先打开项目")?;
    link_files(conn, &category, &paths, &sources)
}

fn edit_category(conn: &Connection, name: &str, new_name: Option<&str>) -> Result<(), String> {
    schema(conn)?;
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    if let Some(new_name) = new_name {
        let new_name = new_name.trim();
        if new_name.is_empty() {
            return Err("请输入分类名称".into());
        }
        let changed = tx
            .execute(
                "UPDATE graph_categories SET name=?1 WHERE name=?2",
                params![new_name, name],
            )
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            return Err("图谱分类不存在".into());
        }
        tx.execute(
            "UPDATE graph_files SET category=?1 WHERE category=?2",
            params![new_name, name],
        )
        .map_err(|e| e.to_string())?;
    } else {
        tx.execute("DELETE FROM graph_files WHERE category=?1", [name])
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM graph_categories WHERE name=?1", [name])
            .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn edit_graph_category(
    name: String,
    new_name: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let guard = state.db_conn.lock().unwrap();
    let conn = guard.as_ref().ok_or("请先打开项目")?;
    edit_category(conn, &name, new_name.as_deref())
}

#[tauri::command]
pub fn remove_graph_files(
    entries: Vec<GraphSyncFile>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let guard = state.db_conn.lock().unwrap();
    let conn = guard.as_ref().ok_or("请先打开项目")?;
    schema(conn)?;
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    delete_file_links(&tx, &entries, None)?;
    tx.commit().map_err(|e| e.to_string())
}

pub(in crate::commands) fn delete_file_links(
    conn: &Connection,
    entries: &[GraphSyncFile],
    keep_category: Option<&str>,
) -> Result<(), String> {
    if entries.is_empty() {
        return Ok(());
    }
    let mut delete = conn
        .prepare("DELETE FROM graph_files WHERE category=?1 AND path=?2 AND (?3 IS NULL OR category<>?3)")
        .map_err(|e| e.to_string())?;
    for entry in entries {
        delete
            .execute(params![entry.category, entry.path, keep_category])
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}
