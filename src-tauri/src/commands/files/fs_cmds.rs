use crate::core::db;
use crate::core::fs::{self, FileNode};
use crate::core::path_operations::{self, Scan, Write};
use crate::state::AppState;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use tauri::{Emitter, State};

use crate::commands::graph::graph_cmds::{self, GraphSyncFile};

fn project_db(
    state: &AppState,
) -> Result<std::sync::MutexGuard<'_, Option<rusqlite::Connection>>, String> {
    db::lock_db(&state.db_conn)
}

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CategoryPartition {
    Logical,
    Graph,
}

#[tauri::command]
pub async fn prepare_category_sandbox(
    project: String,
    category: String,
    partition: CategoryPartition,
    state: State<'_, AppState>,
) -> Result<String, String> {
    if project.starts_with("sftp:") {
        return Err("镜像沙箱仅支持本地项目".into());
    }
    let connection = state.db_conn.clone();
    tauri::async_runtime::spawn_blocking(move || {
        static PREPARATIONS: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _preparation = PREPARATIONS.lock().map_err(|error| error.to_string())?;
        let mut base = dirs::home_dir()
            .ok_or("无法获取用户目录")?
            .join(".nexus/sandboxes");
        if matches!(partition, CategoryPartition::Graph) {
            base.push("graph");
        }
        let read_sources = || {
            let guard = connection.lock().map_err(|e| e.to_string())?;
            let conn = guard.as_ref().ok_or("数据库未初始化")?;
            match partition {
                CategoryPartition::Logical => logical_sandbox_sources(conn, &category),
                CategoryPartition::Graph => {
                    crate::commands::graph::graph_cmds::category_sources(conn, &category)
                }
            }
        };
        let sources = read_sources()?;
        let existing = sources
            .iter()
            .filter(|path| match partition {
                CategoryPartition::Logical => Path::new(path).exists(),
                CategoryPartition::Graph => Path::new(path).is_file(),
            })
            .cloned()
            .collect::<Vec<_>>();
        let sandbox =
            crate::core::sandbox::prepare(&base, Path::new(&project), &category, &existing)?;
        if read_sources()? != sources {
            return Err("沙箱准备期间分类成员已变更，请重试".into());
        }
        Ok(sandbox.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn logical_sandbox_sources(
    conn: &rusqlite::Connection,
    category: &str,
) -> Result<Vec<String>, String> {
    let tree = db::read_logical_tree(conn).map_err(|e| e.to_string())?;
    let node = tree
        .iter()
        .find(|node| node.name == category)
        .ok_or("分类不存在")?;
    let mut statement = conn
        .prepare("SELECT path FROM logical_hidden WHERE category=?1")
        .map_err(|e| e.to_string())?;
    let hidden = statement
        .query_map([category], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .map(|path| path.map(|path| fs::index_path_key(&path)))
        .collect::<Result<std::collections::HashSet<_>, _>>()
        .map_err(|e| e.to_string())?;
    let mut sources = node
        .children
        .as_deref()
        .unwrap_or_default()
        .iter()
        .filter(|entry| !hidden.contains(&fs::index_path_key(&entry.id)))
        .map(|entry| entry.id.clone())
        .collect::<Vec<_>>();
    sources.sort_unstable();
    sources.dedup();
    Ok(sources)
}

#[tauri::command]
pub async fn read_binary_file(path: String) -> Result<Vec<u8>, String> {
    tauri::async_runtime::spawn_blocking(move || std::fs::read(path).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn read_binary_file_limited(
    path: String,
    max_size_bytes: usize,
) -> Result<Vec<u8>, String> {
    if max_size_bytes == 0 {
        return Err("图片大小限制必须大于 0".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        use std::io::Read;

        let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
        let mut bytes = Vec::new();
        file.take(max_size_bytes.saturating_add(1) as u64)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        if bytes.len() > max_size_bytes {
            return Err(format!(
                "图片文件超过 {} MB 限制",
                max_size_bytes / (1024 * 1024)
            ));
        }
        Ok(bytes)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn write_binary_file(path: String, bytes: Vec<u8>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::write(path, bytes).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn import_asset(
    note_path: String,
    target_dir: Option<String>,
    source_path: Option<String>,
    name: Option<String>,
    bytes: Option<Vec<u8>>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let note = std::path::Path::new(&note_path);
        let directory = match target_dir {
            Some(path) => PathBuf::from(path),
            None => note.parent().ok_or("Invalid note path")?.join(".asset"),
        };
        std::fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
        if let Some(source) = source_path {
            if !std::path::Path::new(&source).is_file() {
                return Err("Only files can be inserted into Markdown".into());
            }
            return fs::transfer_entry(
                std::path::Path::new(&source),
                &directory,
                true,
                &fs::TransferOptions::default(),
            );
        }
        let name = name.ok_or("Missing asset name")?;
        if name.is_empty()
            || name.contains(['/', '\\', ':', '<', '>', '"', '|', '?', '*'])
            || name == "."
            || name == ".."
            || name.ends_with(['.', ' '])
            || name.chars().any(|c| c.is_control())
        {
            return Err("Invalid asset name".into());
        }
        let bytes = bytes.ok_or("Missing asset data")?;
        let path = std::path::Path::new(&name);
        let stem = path.file_stem().unwrap_or_default().to_string_lossy();
        let extension = path
            .extension()
            .map(|e| format!(".{}", e.to_string_lossy()))
            .unwrap_or_default();
        for index in 0..10000 {
            let target = directory.join(if index == 0 {
                name.clone()
            } else {
                format!("{stem} ({index}){extension}")
            });
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&target)
            {
                Ok(mut output) => {
                    use std::io::Write;
                    output.write_all(&bytes).map_err(|e| e.to_string())?;
                    return Ok(target.to_string_lossy().to_string());
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e.to_string()),
            }
        }
        Err("Too many duplicate assets".into())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn project_directory_exists(path: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || match std::fs::metadata(&path) {
        Ok(metadata) => Ok(metadata.is_dir()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("{}: {}", path, error)),
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn is_directory(path: String) -> Result<bool, String> {
    let metadata = std::fs::metadata(&path).map_err(|error| format!("{}: {}", path, error))?;
    if !metadata.is_dir() && !metadata.is_file() {
        return Err(format!("Unsupported path: {}", path));
    }
    Ok(metadata.is_dir())
}

#[tauri::command]
pub async fn init_project_db(
    path: String,
    app: tauri::AppHandle,
    watcher: State<'_, fs::WatcherState>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    fs::start_file_watcher(&path, app, &watcher)?;
    let connection = state.db_conn.clone();
    tauri::async_runtime::spawn_blocking(move || {
        init_project_db_blocking(&AppState {
            db_conn: connection,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn init_project_db_blocking(state: &AppState) -> Result<(), String> {
    let _guard = project_db(state)?;
    Ok(())
}

#[tauri::command]
pub async fn read_file(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || fs::read_markdown_file(path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn text_version(content: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || crate::core::text_file::version(&content))
        .await
        .map_err(|error| error.to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextSnapshot {
    #[serde(skip_serializing_if = "Option::is_none")]
    content: Option<String>,
    version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    metadata_stamp: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    encoding: Option<crate::core::text_file::TextEncoding>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextMetadataCheck {
    known_stamp: Option<String>,
}

#[tauri::command]
pub async fn read_file_snapshot(
    path: String,
    allow_missing: Option<bool>,
    known_version: Option<String>,
    metadata_check: Option<TextMetadataCheck>,
    encoding: Option<crate::core::text_file::TextEncoding>,
) -> Result<TextSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        file_snapshot(
            Path::new(&path),
            allow_missing == Some(true),
            known_version,
            metadata_check,
            encoding,
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

fn file_snapshot(
    path: &Path,
    allow_missing: bool,
    known_version: Option<String>,
    metadata_check: Option<TextMetadataCheck>,
    encoding: Option<crate::core::text_file::TextEncoding>,
) -> Result<TextSnapshot, String> {
    use crate::core::text_file;

    if allow_missing && text_file::metadata(path)?.is_none() {
        return Ok(TextSnapshot {
            content: Some(String::new()),
            version: "missing".into(),
            metadata_stamp: None,
            encoding: None,
        });
    }
    let mut metadata_stamp = metadata_check
        .as_ref()
        .and_then(|_| text_file::metadata_stamp(path));
    if let Some(version) = known_version.as_ref()
        && metadata_stamp.is_some()
        && metadata_stamp == metadata_check.and_then(|check| check.known_stamp)
    {
        return Ok(TextSnapshot {
            content: None,
            version: version.clone(),
            metadata_stamp,
            encoding: None,
        });
    }
    let bytes = fs::read_text_bytes(path)?;
    let version = text_file::byte_version(&bytes);
    let (content, encoding) = fs::decode_text_file(bytes, encoding)?;
    // 读取期间文件发生变化时，下一轮必须重新校验正文。
    if metadata_stamp.is_some() && metadata_stamp != text_file::metadata_stamp(path) {
        metadata_stamp = None;
    }
    Ok(TextSnapshot {
        content: (known_version.as_deref() != Some(&version)).then_some(content),
        version,
        metadata_stamp,
        encoding: Some(encoding),
    })
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextSaveResult {
    logical_changed: bool,
    version: String,
    encoding: crate::core::text_file::TextEncoding,
}

#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextWriteFormat {
    source_encoding: Option<crate::core::text_file::TextEncoding>,
    target_encoding: Option<crate::core::text_file::TextEncoding>,
    #[serde(skip)]
    allow_stale_if_unchanged: bool,
}

#[tauri::command]
pub async fn write_file_snapshot(
    path: String,
    content: String,
    expected_version: String,
    format: Option<TextWriteFormat>,
    state: State<'_, AppState>,
) -> Result<TextSaveResult, String> {
    let connection = state.db_conn.clone();
    tauri::async_runtime::spawn_blocking(move || {
        write_file_checked(
            &path,
            &content,
            &connection,
            Some(&expected_version),
            format.unwrap_or_default(),
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn write_file(
    path: String,
    content: String,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let connection = state.db_conn.clone();
    tauri::async_runtime::spawn_blocking(move || write_file_blocking(&path, &content, &connection))
        .await
        .map_err(|e| e.to_string())?
}

fn write_file_blocking(
    path: &str,
    content: &str,
    connection: &std::sync::Mutex<Option<rusqlite::Connection>>,
) -> Result<bool, String> {
    write_file_checked(path, content, connection, None, TextWriteFormat::default())
        .map(|result| result.logical_changed)
}

fn write_file_checked(
    path: &str,
    content: &str,
    connection: &std::sync::Mutex<Option<rusqlite::Connection>>,
    expected_version: Option<&str>,
    format: TextWriteFormat,
) -> Result<TextSaveResult, String> {
    use crate::core::text_file::{self, TextEncoding};
    use std::sync::{Arc, Mutex, OnceLock, Weak};
    static WRITES: OnceLock<Mutex<std::collections::HashMap<String, Weak<Mutex<()>>>>> =
        OnceLock::new();
    let file_lock = {
        let mut writes = WRITES
            .get_or_init(Mutex::default)
            .lock()
            .map_err(|e| e.to_string())?;
        writes.retain(|_, lock| lock.strong_count() > 0);
        let canonical = std::path::Path::new(path).canonicalize().ok();
        let identity = canonical
            .as_deref()
            .unwrap_or(std::path::Path::new(path))
            .to_string_lossy();
        let key = if cfg!(windows) {
            identity.replace('\\', "/").to_lowercase()
        } else {
            identity.into_owned()
        };
        let lock = writes
            .get(&key)
            .and_then(Weak::upgrade)
            .unwrap_or_else(|| Arc::new(Mutex::new(())));
        writes.insert(key, Arc::downgrade(&lock));
        lock
    };
    let _file_guard = file_lock.lock().map_err(|e| e.to_string())?;
    let key = path_operations::canonical_key_path(std::path::Path::new(path));
    let _operation = Write::begin([key.as_path()])?;
    let source = std::path::Path::new(path);
    let before = text_file::metadata(source)?;
    let original = std::fs::read(source);
    if !text_file::unchanged(&before, &text_file::metadata(source)?) {
        return Err(text_file::CONFLICT.into());
    }
    let (old, source_encoding, disk_version) = match original {
        Ok(bytes) => {
            let version = text_file::byte_version(&bytes);
            if !format.allow_stale_if_unchanged
                && expected_version.is_some_and(|expected| expected != version)
                && (format.source_encoding.is_some() || format.target_encoding.is_some())
            {
                return Err(text_file::CONFLICT.into());
            }
            let (content, encoding) = text_file::decode(bytes, format.source_encoding)?;
            (content, encoding, version)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            (String::new(), TextEncoding::Utf8, "missing".into())
        }
        Err(e) => return Err(e.to_string()),
    };
    let existed = disk_version != "missing";
    if expected_version.is_some_and(|expected| expected != disk_version)
        && (!existed || old != content)
    {
        return Err(text_file::CONFLICT.into());
    }
    let content_changed = !existed || old != content;
    let encoding = format.target_encoding.unwrap_or(source_encoding);
    let bytes_changed = content_changed || encoding != source_encoding;
    let original_time = before
        .as_ref()
        .and_then(|metadata| metadata.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|t| t.as_millis() as i64)
        .unwrap_or_else(crate::core::local_history::now);
    let markdown = fs::is_markdown_document(source);
    let logical_type = markdown.then(|| fs::markdown_type(content)).flatten();
    let logical_changed = !existed || (markdown && fs::markdown_type(&old) != logical_type);
    let links = fs::collect_links(source, content)?;
    // 大文件写入临时文件时不占用项目数据库锁。
    let prepared = if bytes_changed {
        Some(text_file::prepare_write(
            source, content, encoding, &before,
        )?)
    } else {
        None
    };
    let version = match &prepared {
        Some(write) if encoding != TextEncoding::Utf8 => write.version()?,
        Some(_) => text_file::version(content),
        None => disk_version,
    };
    {
        let guard = connection.lock().map_err(|e| e.to_string())?;
        if let Some(conn) = guard.as_ref() {
            let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
            if content_changed {
                crate::core::local_history::record(&tx, path, &old, content, original_time)?;
            }
            if let Some(prepared) = prepared {
                prepared.commit()?;
            }
            tx.commit().map_err(|e| e.to_string())?;
        } else {
            if let Some(prepared) = prepared {
                prepared.commit()?;
            }
        }
    }
    let modified = std::fs::metadata(path)
        .and_then(|m| m.modified())
        .unwrap_or(std::time::SystemTime::UNIX_EPOCH)
        .duration_since(std::time::SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    let guard = connection.lock().map_err(|e| e.to_string())?;
    if let Some(conn) = guard.as_ref() {
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        db::replace_links(&tx, path, &links).map_err(|e| e.to_string())?;
        if fs::is_link_document(source) {
            db::upsert_file_meta(&tx, path, logical_type.as_deref(), None, modified)
                .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
    }
    fs::invalidate_index_snapshot(path);
    Ok(TextSaveResult {
        logical_changed: logical_changed && content_changed,
        version,
        encoding,
    })
}

#[derive(serde::Serialize)]
pub struct RelatedFileLink {
    path: String,
    anchor: String,
    missing: bool,
}

#[tauri::command]
pub async fn get_file_links(
    path: String,
    reverse: bool,
    state: State<'_, AppState>,
) -> Result<Vec<RelatedFileLink>, String> {
    let source = std::path::Path::new(&path);
    let indexed_links = if !reverse && source.is_absolute() && fs::is_link_document(source) {
        None
    } else {
        let guard = state.db_conn.lock().map_err(|e| e.to_string())?;
        Some(match guard.as_ref() {
            Some(conn) => db::get_links(conn, &path, reverse).map_err(|e| e.to_string())?,
            None => Vec::new(),
        })
    };
    tauri::async_runtime::spawn_blocking(move || {
        let links = if let Some(links) = indexed_links {
            links
        } else {
            // 直接读取当前文档，支持被 Git 忽略或刚由外部程序更新的文件。
            let source = std::path::Path::new(&path);
            let content = fs::read_markdown_file(source)?;
            let mut links = fs::collect_links(source, &content)?;
            for (target, _) in &mut links {
                *target = target.replace('\\', "/");
            }
            links.sort_unstable();
            links.dedup();
            links
        };
        Ok(links
            .into_iter()
            .map(|(path, anchor)| RelatedFileLink {
                missing: fs::is_missing_link_target(&path),
                path,
                anchor,
            })
            .collect())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn parse_tree_file_links(
    path: String,
    content: String,
) -> Result<Vec<fs::TreeFileLinks>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut links = fs::tree_file_links(std::path::Path::new(&path), &content);
        for node in &mut links {
            node.check_targets();
        }
        links
    })
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn read_directory(
    path: String,
    automatic: Option<bool>,
) -> Result<Vec<FileNode>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = Path::new(&path);
        if automatic.unwrap_or(false) {
            fs::read_dir_if_present(path).map(Option::unwrap_or_default)
        } else {
            fs::read_dir_shallow(path)
        }
        .map_err(|error| error.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn read_workspace_root(path: String) -> Result<Option<Vec<FileNode>>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        fs::read_dir_if_present(Path::new(&path)).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

fn index_scopes(root: &std::path::Path, paths: Option<Vec<String>>) -> Vec<PathBuf> {
    let root_key = fs::index_path_key(&root.to_string_lossy());
    let mut scopes: Vec<PathBuf> = paths
        .unwrap_or_else(|| vec![root.to_string_lossy().into_owned()])
        .into_iter()
        .map(PathBuf::from)
        .filter(|path| {
            let key = fs::index_path_key(&path.to_string_lossy());
            (key == root_key || key.starts_with(&format!("{root_key}/")))
                && !path
                    .components()
                    .any(|part| matches!(part.as_os_str().to_str(), Some(".." | ".git" | ".nexus")))
        })
        .collect();
    scopes.sort_by_key(|path| fs::index_path_key(&path.to_string_lossy()));
    scopes.dedup_by_key(|path| fs::index_path_key(&path.to_string_lossy()));
    let mut selected: Vec<PathBuf> = Vec::new();
    let mut selected_keys = std::collections::HashSet::new();
    for scope in scopes {
        let key = fs::index_path_key(&scope.to_string_lossy());
        if !scope
            .ancestors()
            .any(|parent| selected_keys.contains(&fs::index_path_key(&parent.to_string_lossy())))
        {
            selected_keys.insert(key);
            selected.push(scope);
        }
    }
    selected
}

#[tauri::command]
pub async fn sync_project_index(
    path: String,
    paths: Option<Vec<String>>,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let connection = state.db_conn.clone();
    tauri::async_runtime::spawn_blocking(move || {
        sync_project_index_blocking(path, paths, &connection)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn sync_project_index_blocking(
    path: String,
    paths: Option<Vec<String>>,
    connection: &std::sync::Mutex<Option<rusqlite::Connection>>,
) -> Result<bool, String> {
    let root = std::path::Path::new(&path);
    let scopes = index_scopes(root, paths);
    let keys = scopes
        .iter()
        .map(|path| path_operations::canonical_key_path(path))
        .collect::<Vec<_>>();
    loop {
        let scan = Scan::begin(keys.iter().map(PathBuf::as_path));
        match try_sync_project_index(root, &scopes, connection, &scan) {
            Ok(Some(changed)) => return Ok(changed),
            Err(error) if scan.apply(|| ()).is_some() => return Err(error),
            Ok(None) | Err(_) => {}
        }
    }
}

fn try_sync_project_index(
    root: &std::path::Path,
    scopes: &[PathBuf],
    connection: &std::sync::Mutex<Option<rusqlite::Connection>>,
    scan: &Scan,
) -> Result<Option<bool>, String> {
    let indexed_paths = {
        let guard = connection.lock().map_err(|e| e.to_string())?;
        let Some(conn) = guard.as_ref() else {
            return Ok(Some(false));
        };
        let sql = db::indexed_file_paths_in_scope_sql();
        let mut statement = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mut paths = Vec::new();
        for scope in scopes {
            let key = fs::index_path_key(&scope.to_string_lossy());
            paths.extend(
                statement
                    .query_map(
                        rusqlite::params![key, format!("{key}/"), format!("{key}0")],
                        |r| r.get::<_, String>(0),
                    )
                    .map_err(|e| e.to_string())?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|e| e.to_string())?,
            );
        }
        paths
    };
    let mut files = Vec::new();
    for scope in scopes {
        if scope.exists() {
            files.extend(fs::collect_workspace_metadata_in(root, scope)?);
        }
    }
    let policy = fs::WorkspacePathPolicy::new(root);
    let missing: Vec<_> = indexed_paths
        .into_iter()
        .filter_map(|p| {
            let revision = fs::index_revision(&p);
            let path = std::path::Path::new(&p);
            (!path.exists() || !policy.allows(path)).then_some((p, revision))
        })
        .collect();

    let guard = connection.lock().map_err(|e| e.to_string())?;
    scan.apply(|| {
        let Some(conn) = guard.as_ref() else { return Ok(Some(false)); };
        let transaction = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        let before: i64 = conn.query_row("SELECT total_changes()", [], |row| row.get(0)).map_err(|e| e.to_string())?;
        fs::apply_workspace_metadata(&files, &transaction)?;
        let without_reference = db::without_logical_reference("file_meta.path");
        for (p, revision) in missing {
            if fs::index_revision(&p) != revision {
                continue;
            }
            transaction.execute(&format!("INSERT OR IGNORE INTO logical_refs(path, category) SELECT path, logical_type FROM file_meta WHERE path=?1 AND logical_type IS NOT NULL AND logical_type != '' AND {without_reference}"), [&p]).map_err(|e| e.to_string())?;
            transaction
                .execute("DELETE FROM file_meta WHERE path=?1", [&p])
                .map_err(|e| e.to_string())?;
            transaction
                .execute("DELETE FROM links WHERE source_path=?1", [&p])
                .map_err(|e| e.to_string())?;
        }
        transaction.commit().map_err(|e| e.to_string())?;
        let after: i64 = conn.query_row("SELECT total_changes()", [], |row| row.get(0)).map_err(|e| e.to_string())?;
        Ok(Some(after != before))
    }).unwrap_or(Ok(None))
}

#[tauri::command]
pub async fn get_logical_tree(state: State<'_, AppState>) -> Result<Vec<FileNode>, String> {
    let connection = state.db_conn.clone();
    tauri::async_runtime::spawn_blocking(move || {
        get_logical_tree_blocking(&AppState {
            db_conn: connection,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(serde::Serialize, serde::Deserialize)]
pub struct LogicalSyncEntry {
    pub path: String,
    pub category: String,
    pub kind: String,
}

#[derive(serde::Serialize, serde::Deserialize)]
pub struct LogicalSyncData {
    pub workspace: String,
    pub folders: Vec<String>,
    pub entries: Vec<LogicalSyncEntry>,
    #[serde(
        default,
        rename = "deletedFolders",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub deleted_folders: Vec<String>,
}

pub(in crate::commands) fn sync_absolute_path(path: &str) -> String {
    path.strip_prefix(r"\\?\UNC\")
        .map(|rest| format!(r"\\{rest}"))
        .or_else(|| path.strip_prefix(r"\\?\").map(str::to_string))
        .unwrap_or_else(|| path.to_string())
        .replace('\\', "/")
}

fn logical_sync_data(conn: &rusqlite::Connection, _root: &str) -> Result<LogicalSyncData, String> {
    let workspace = "global".to_string();
    let mut entries = Vec::new();
    for (table, kind) in [
        ("logical_refs", "reference"),
        ("logical_copies", "copy"),
        ("logical_hidden", "hidden"),
    ] {
        let mut stmt = conn
            .prepare(&format!("SELECT path, category FROM {table}"))
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (path, category) = row.map_err(|e| e.to_string())?;
            entries.push(LogicalSyncEntry {
                path: sync_absolute_path(&path),
                category,
                kind: kind.into(),
            });
        }
    }
    let without_reference = db::without_logical_reference("file_meta.path");
    let mut metadata = conn
        .prepare(&format!("SELECT path, logical_type FROM file_meta WHERE logical_type IS NOT NULL AND logical_type != '' AND {without_reference}"))
        .map_err(|e| e.to_string())?;
    let rows = metadata
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (path, category) = row.map_err(|e| e.to_string())?;
        entries.push(LogicalSyncEntry {
            path: sync_absolute_path(&path),
            category,
            kind: "reference".into(),
        });
    }
    entries.sort_by(|a, b| (&a.path, &a.category, &a.kind).cmp(&(&b.path, &b.category, &b.kind)));
    let mut folders = entries
        .iter()
        .map(|entry| entry.category.clone())
        .filter(|category| !category.is_empty())
        .collect::<std::collections::BTreeSet<_>>();
    let mut stmt = conn
        .prepare("SELECT name FROM logical_folders")
        .map_err(|e| e.to_string())?;
    for folder in stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?
    {
        folders.insert(folder.map_err(|e| e.to_string())?);
    }
    Ok(LogicalSyncData {
        workspace,
        folders: folders.into_iter().collect(),
        entries,
        deleted_folders: Vec::new(),
    })
}

#[tauri::command]
pub fn get_logical_sync_data(
    root: String,
    state: State<'_, AppState>,
) -> Result<LogicalSyncData, String> {
    let guard = project_db(&state)?;
    logical_sync_data(guard.as_ref().ok_or("数据库未初始化")?, &root)
}

pub(in crate::commands) fn apply_logical_sync_data(
    root: String,
    data: LogicalSyncData,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let guard = project_db(&state)?;
    apply_logical_sync_data_in_db(guard.as_ref().ok_or("数据库未初始化")?, &root, data)?;
    use tauri::Emitter;
    let _ = app.emit("logical-tree-updated", ());
    Ok(())
}

fn apply_logical_sync_data_in_db(
    conn: &rusqlite::Connection,
    _root: &str,
    data: LogicalSyncData,
) -> Result<(), String> {
    if data.workspace != "global" {
        return Err("云端逻辑分区必须使用全局数据".into());
    }
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let mut stmt = tx
        .prepare("SELECT path FROM file_meta UNION SELECT path FROM logical_refs UNION SELECT path FROM logical_copies UNION SELECT path FROM logical_hidden")
        .map_err(|e| e.to_string())?;
    let existing_paths = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    drop(stmt);
    let path_key = |path: &str| {
        let value = sync_absolute_path(path);
        if cfg!(windows) {
            value.to_lowercase()
        } else {
            value
        }
    };
    let mut existing_paths: std::collections::HashMap<_, _> = existing_paths
        .into_iter()
        .map(|path| (path_key(&path), path))
        .collect();
    for table in [
        "logical_refs",
        "logical_copies",
        "logical_hidden",
        "logical_folders",
    ] {
        tx.execute(&format!("DELETE FROM {table}"), [])
            .map_err(|e| e.to_string())?;
    }
    for folder in &data.folders {
        db::insert_logical_folder(&tx, folder).map_err(|e| e.to_string())?;
    }
    for folder in &data.deleted_folders {
        tx.execute("DELETE FROM logical_folders WHERE name=?1", [folder])
            .map_err(|e| e.to_string())?;
    }
    // 保留显式空引用，阻止旧 frontmatter 分类在下次读取时恢复已删除条目。
    let mut stmt = tx
        .prepare("SELECT path FROM file_meta WHERE logical_type IS NOT NULL AND logical_type != ''")
        .map_err(|e| e.to_string())?;
    let paths = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    drop(stmt);
    for path in paths {
        let path = existing_paths.entry(path_key(&path)).or_insert(path);
        tx.execute(
            "INSERT OR IGNORE INTO logical_refs(path, category) VALUES (?1, '')",
            [path.as_str()],
        )
        .map_err(|e| e.to_string())?;
    }
    for entry in data.entries {
        if !std::path::Path::new(&entry.path).is_absolute() {
            return Err("云端逻辑分区必须使用绝对路径".into());
        }
        let path = existing_paths
            .entry(path_key(&entry.path))
            .or_insert(entry.path);
        if !entry.category.is_empty() {
            db::insert_logical_folder(&tx, &entry.category).map_err(|e| e.to_string())?;
        }
        let table = match entry.kind.as_str() {
            "reference" => "logical_refs",
            "copy" => "logical_copies",
            "hidden" => "logical_hidden",
            _ => return Err("云端逻辑分区包含未知记录类型".into()),
        };
        tx.execute(
            &format!("INSERT OR REPLACE INTO {table}(path, category) VALUES (?1, ?2)"),
            rusqlite::params![path.as_str(), entry.category],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

fn get_logical_tree_blocking(state: &AppState) -> Result<Vec<FileNode>, String> {
    let snapshot = {
        let guard = project_db(state)?;
        match guard.as_ref() {
            Some(conn) => db::read_logical_tree(conn).map_err(|e| e.to_string())?,
            None => Vec::new(),
        }
    };
    Ok(db::resolve_logical_tree(snapshot))
}

#[tauri::command]
pub async fn create_logical_folder(name: String, state: State<'_, AppState>) -> Result<(), String> {
    let connection = state.db_conn.clone();
    tauri::async_runtime::spawn_blocking(move || {
        create_logical_folder_blocking(
            name,
            &AppState {
                db_conn: connection,
            },
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

fn create_logical_folder_blocking(name: String, state: &AppState) -> Result<(), String> {
    let guard = state.db_conn.lock().unwrap();
    if let Some(conn) = guard.as_ref() {
        db::insert_logical_folder(conn, &name).map_err(|e| e.to_string())
    } else {
        Err("数据库未初始化".to_string())
    }
}

#[tauri::command]
pub async fn update_file_frontmatter(
    path: String,
    new_type: String,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let connection = state.db_conn.clone();
    tauri::async_runtime::spawn_blocking(move || {
        update_file_frontmatter_blocking(
            path,
            new_type,
            &AppState {
                db_conn: connection,
            },
        )
    })
    .await
    .map_err(|e| e.to_string())??;
    use tauri::Emitter;
    let _ = app.emit("logical-tree-updated", ());
    Ok(())
}

#[tauri::command]
pub async fn set_logical_references(
    paths: Vec<String>,
    category: String,
    graph_sources: Vec<GraphSyncFile>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let connection = state.db_conn.clone();
    tauri::async_runtime::spawn_blocking(move || {
        set_logical_references_blocking(
            &paths,
            &category,
            &graph_sources,
            &AppState {
                db_conn: connection,
            },
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn link_logical_files(
    category: String,
    paths: Vec<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    if paths.is_empty()
        || paths
            .iter()
            .any(|path| !std::path::Path::new(path).exists())
    {
        return Err("剪贴板中没有有效的文件或目录".into());
    }
    let guard = project_db(&state)?;
    let conn = guard
        .as_ref()
        .expect("project_db initializes the connection");
    link_logical_files_in_db(conn, &category, &paths).map_err(|e| e.to_string())
}

fn link_logical_files_in_db(
    conn: &rusqlite::Connection,
    category: &str,
    paths: &[String],
) -> rusqlite::Result<()> {
    let tx = conn.unchecked_transaction()?;
    db::insert_logical_folder(&tx, category)?;
    let path_expr = db::indexed_path_expression("path");
    for path in paths {
        let key = fs::index_path_key(path);
        tx.execute(
            &format!("DELETE FROM logical_hidden WHERE {path_expr}=?1 AND category=?2"),
            rusqlite::params![key, category],
        )?;
        tx.execute(
            &format!(
                "DELETE FROM logical_copies WHERE {path_expr}=?1 AND category=?2 AND path<>?3"
            ),
            rusqlite::params![key, category, path],
        )?;
        tx.execute(
            "INSERT OR IGNORE INTO logical_copies(path, category) VALUES (?1, ?2)",
            rusqlite::params![path, category],
        )?;
    }
    tx.commit()
}

#[tauri::command]
pub fn remove_logical_file(
    path: String,
    category: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let guard = project_db(&state)?;
    let conn = guard
        .as_ref()
        .expect("project_db initializes the connection");
    remove_logical_file_in_db(conn, &path, &category).map_err(|e| e.to_string())
}

fn remove_logical_file_in_db(
    conn: &rusqlite::Connection,
    path: &str,
    category: &str,
) -> rusqlite::Result<()> {
    let tx = conn.unchecked_transaction()?;
    db::insert_logical_folder(&tx, category)?;
    let path_expr = db::indexed_path_expression("path");
    let key = fs::index_path_key(path);
    tx.execute(
        &format!("DELETE FROM logical_hidden WHERE {path_expr}=?1 AND category=?2 AND path<>?3"),
        rusqlite::params![key, category, path],
    )?;
    tx.execute(
        "INSERT OR IGNORE INTO logical_hidden(path, category) VALUES (?1, ?2)",
        rusqlite::params![path, category],
    )?;
    let removed = tx.execute(
        &format!("DELETE FROM logical_refs WHERE {path_expr}=?1 AND category=?2"),
        rusqlite::params![key, category],
    )?;
    // 空覆盖值可隐藏旧 frontmatter 的归属关系，无需编辑文件。
    tx.execute(
        &format!(
            "INSERT INTO logical_refs(path, category)
             SELECT ?1, '' WHERE NOT EXISTS (SELECT 1 FROM logical_refs WHERE {path_expr}=?2)
               AND (?4 OR EXISTS (SELECT 1 FROM file_meta WHERE {path_expr}=?2 AND logical_type=?3))"
        ),
        rusqlite::params![path, key, category, removed > 0],
    )?;
    tx.execute(
        &format!("DELETE FROM logical_copies WHERE {path_expr}=?1 AND category=?2"),
        rusqlite::params![key, category],
    )?;
    tx.commit()
}

#[tauri::command]
pub fn get_hidden_logical_files(
    state: State<'_, AppState>,
) -> Result<Vec<(String, String)>, String> {
    let guard = project_db(&state)?;
    let conn = guard
        .as_ref()
        .expect("project_db initializes the connection");
    let mut stmt = conn
        .prepare("SELECT path, category FROM logical_hidden")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

fn update_file_frontmatter_blocking(
    path: String,
    new_type: String,
    state: &AppState,
) -> Result<(), String> {
    set_logical_references_blocking(&[path], &new_type, &[], state)
}

fn set_logical_references_blocking(
    paths: &[String],
    category: &str,
    graph_sources: &[GraphSyncFile],
    state: &AppState,
) -> Result<(), String> {
    if paths.is_empty() || paths.iter().any(|path| !Path::new(path).exists()) {
        return Err("Source does not exist".into());
    }
    let guard = project_db(state)?;
    let conn = guard
        .as_ref()
        .expect("project_db initializes the connection");
    if !graph_sources.is_empty() {
        graph_cmds::schema(conn)?;
    }
    // 所有条目（包括 Markdown）的归属关系均保存在 .nexus/index.db 中。
    // 显式引用覆盖旧 frontmatter，且不修改用户文件。
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    db::insert_logical_folder(&tx, category).map_err(|e| e.to_string())?;
    let path_expr = db::indexed_path_expression("path");
    for path in paths {
        let key = fs::index_path_key(path);
        tx.execute(
            &format!("DELETE FROM logical_hidden WHERE {path_expr}=?1 AND category=?2"),
            rusqlite::params![key, category],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            &format!("DELETE FROM logical_refs WHERE {path_expr}=?1 AND path<>?2"),
            rusqlite::params![key, path],
        )
        .map_err(|e| e.to_string())?;
        tx.execute("INSERT INTO logical_refs(path, category) VALUES (?1, ?2) ON CONFLICT(path) DO UPDATE SET category=excluded.category", rusqlite::params![path, category]).map_err(|e| e.to_string())?;
    }
    graph_cmds::delete_file_links(&tx, graph_sources, None)?;
    tx.commit().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn copy_file_to_dir(
    source_path: String,
    target_dir: String,
    opts: Option<fs::TransferOptions>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        fs::transfer_entry(
            std::path::Path::new(&source_path),
            std::path::Path::new(&target_dir),
            true,
            &opts.unwrap_or_default(),
        )
        .map(|_| ())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn move_entry(
    source_path: String,
    target_dir: String,
    opts: Option<fs::TransferOptions>,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<fs::MoveOutcome, String> {
    move_local_entry(
        source_path,
        target_dir,
        None,
        opts,
        app,
        state.db_conn.clone(),
    )
    .await
}

#[tauri::command]
pub async fn rename_entry(
    source_path: String,
    name: String,
    opts: Option<fs::TransferOptions>,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<fs::MoveOutcome, String> {
    let target_dir = std::path::Path::new(&source_path)
        .parent()
        .ok_or("Invalid source path")?
        .to_string_lossy()
        .to_string();
    move_local_entry(
        source_path,
        target_dir,
        Some(name),
        opts,
        app,
        state.db_conn.clone(),
    )
    .await
}

async fn move_local_entry(
    source_path: String,
    target_dir: String,
    name: Option<String>,
    opts: Option<fs::TransferOptions>,
    app: tauri::AppHandle,
    connection: Arc<Mutex<Option<rusqlite::Connection>>>,
) -> Result<fs::MoveOutcome, String> {
    let database = connection.clone();
    let (outcome, retry) = tauri::async_runtime::spawn_blocking(move || {
        let opts = opts.unwrap_or_default();
        let plan = fs::MovePlan::new(
            std::path::Path::new(&source_path),
            std::path::Path::new(&target_dir),
            name.as_deref(),
            &opts,
        )?;
        execute_local_move(&database, &plan, || plan.execute(&opts))
    })
    .await
    .map_err(|error| error.to_string())??;
    finish_move_index(
        &app,
        &connection,
        retry,
        !outcome.moved.is_empty(),
        &outcome,
    );
    Ok(outcome)
}

fn finish_move_index(
    app: &tauri::AppHandle,
    connection: &Arc<db::Database>,
    retry: Option<MoveIndexQueue>,
    changed: bool,
    outcome: &fs::MoveOutcome,
) {
    if let Some(queue) = retry {
        let app = app.clone();
        let connection = connection.clone();
        tauri::async_runtime::spawn(async move {
            let mut delay = std::time::Duration::from_millis(250);
            for attempt in 1..=8 {
                tokio::time::sleep(delay).await;
                let queue = queue.clone();
                let connection = connection.clone();
                let result = tauri::async_runtime::spawn_blocking(move || {
                    retry_move_index(&connection, &queue, attempt == 8)
                })
                .await;
                match result {
                    Ok(Ok(true)) => {
                        emit_move_index_updated(&app);
                        return;
                    }
                    Ok(Ok(false)) => {}
                    Ok(Err(error)) => {
                        log::warn!("移动后的索引提交失败: {error}");
                        let _ = app.emit("workspace-move-index-failed", error);
                        return;
                    }
                    Err(error) => {
                        log::warn!("移动后的索引重试任务失败: {error}");
                        let _ = app.emit("workspace-move-index-failed", error.to_string());
                        return;
                    }
                }
                delay = (delay * 2).min(std::time::Duration::from_secs(30));
            }
        });
    } else if changed && !outcome.index_pending && outcome.index_warning.is_none() {
        emit_move_index_updated(app);
    }
}

fn execute_local_move(
    connection: &std::sync::Mutex<Option<rusqlite::Connection>>,
    plan: &fs::MovePlan,
    execute: impl FnOnce() -> fs::MoveOutcome,
) -> Result<(fs::MoveOutcome, Option<MoveIndexQueue>), String> {
    let queue = move_index_queue(connection)?;
    let mut pending = queue.lock().map_err(|error| error.to_string())?;
    let mut external_paths = read_inbound_link_sources(connection, &plan.source)?;
    for entry in pending.iter() {
        for path in &mut external_paths {
            if let Some(target) = fs::remap_moved_path(path, &entry.moved) {
                *path = target;
            }
        }
        external_paths.extend(entry.updated_sources.iter().cloned());
    }
    let mut seen = std::collections::HashSet::new();
    external_paths.retain(|path| {
        !path_is_within(path, &plan.source)
            && seen.insert(fs::index_path_key(&path.to_string_lossy()))
    });

    let paths = [plan.source.as_path(), plan.target.as_path()]
        .into_iter()
        .chain(external_paths.iter().map(PathBuf::as_path));
    let _operation = Write::begin(paths)?;
    let mut snapshots = fs::collect_link_document_snapshots(&plan.source)?;
    for path in external_paths {
        snapshots.extend(fs::collect_link_document_snapshots(&path)?);
    }

    let mut outcome = execute();
    if outcome.moved.is_empty() {
        return Ok((outcome, None));
    }
    let rewrites = prepare_link_rewrites(&snapshots, &outcome.moved);
    let updated_sources = rewrites
        .iter()
        .map(|rewrite| rewrite.path.clone())
        .collect();
    outcome.link_warnings = apply_link_rewrites(&rewrites);

    let entry = PendingMoveIndex {
        moved: outcome.moved.clone(),
        updated_sources,
    };
    let retry = queue_index_update(connection, &queue, &mut pending, entry, &mut outcome);
    Ok((outcome, retry))
}

fn queue_index_update(
    connection: &db::Database,
    queue: &MoveIndexQueue,
    pending: &mut Vec<PendingMoveIndex>,
    entry: PendingMoveIndex,
    outcome: &mut fs::MoveOutcome,
) -> Option<MoveIndexQueue> {
    let has_worker = !pending.is_empty();
    pending.push(entry);
    if has_worker {
        outcome.index_pending = true;
        return None;
    }
    match commit_move_index(connection, pending) {
        Ok(()) => pending.clear(),
        Err(MoveIndexError::Busy(_)) => {
            outcome.index_pending = true;
            return Some(queue.clone());
        }
        Err(MoveIndexError::Failed(error)) => {
            pending.clear();
            outcome.index_warning = Some(error);
        }
    }
    None
}

struct PreparedLinkRewrite {
    path: PathBuf,
    original: String,
    rewritten: String,
    encoding: crate::core::text_file::TextEncoding,
}

struct PendingMoveIndex {
    moved: Vec<fs::MovedPath>,
    updated_sources: Vec<PathBuf>,
}

type PendingMoveIndexes = Mutex<Vec<PendingMoveIndex>>;
type MoveIndexQueue = Arc<PendingMoveIndexes>;

fn move_index_queue(connection: &db::Database) -> Result<MoveIndexQueue, String> {
    static QUEUES: OnceLock<Mutex<HashMap<usize, Weak<PendingMoveIndexes>>>> = OnceLock::new();
    let mut queues = QUEUES
        .get_or_init(Mutex::default)
        .lock()
        .map_err(|error| error.to_string())?;
    queues.retain(|_, queue| queue.strong_count() > 0);
    let key = std::ptr::from_ref(connection) as usize;
    if let Some(queue) = queues.get(&key).and_then(Weak::upgrade) {
        return Ok(queue);
    }
    let queue = Arc::new(Mutex::new(Vec::new()));
    queues.insert(key, Arc::downgrade(&queue));
    Ok(queue)
}

fn retry_move_index(
    connection: &db::Database,
    queue: &MoveIndexQueue,
    last: bool,
) -> Result<bool, String> {
    let mut pending = queue.lock().map_err(|error| error.to_string())?;
    let result = {
        let paths = pending.iter().flat_map(|entry| {
            entry
                .moved
                .iter()
                .flat_map(|path| [Path::new(&path.source), Path::new(&path.target)])
                .chain(entry.updated_sources.iter().map(PathBuf::as_path))
        });
        Write::begin(paths)
            .map_err(MoveIndexError::Busy)
            .and_then(|_operation| commit_move_index(connection, &pending))
    };
    match result {
        Ok(()) => {
            pending.clear();
            Ok(true)
        }
        Err(MoveIndexError::Busy(_)) if !last => Ok(false),
        Err(MoveIndexError::Busy(error) | MoveIndexError::Failed(error)) => {
            pending.clear();
            Err(error)
        }
    }
}

fn read_inbound_link_sources(
    connection: &std::sync::Mutex<Option<rusqlite::Connection>>,
    source: &Path,
) -> Result<Vec<PathBuf>, String> {
    let guard = connection.lock().map_err(|error| error.to_string())?;
    let Some(conn) = guard.as_ref() else {
        return Ok(Vec::new());
    };
    let table_exists: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='links')",
            [],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    if !table_exists {
        return Ok(Vec::new());
    }

    let source_key = fs::index_path_key(&source.to_string_lossy());
    let path_expression = db::indexed_path_expression("target_path");
    let sql = if source.is_dir() {
        format!(
            "SELECT DISTINCT source_path FROM links WHERE {path_expression}=?1 OR ({path_expression}>=?2 AND {path_expression}<?3)"
        )
    } else {
        format!("SELECT DISTINCT source_path FROM links WHERE {path_expression}=?1")
    };
    let mut statement = conn.prepare(&sql).map_err(|error| error.to_string())?;
    let rows = if source.is_dir() {
        statement
            .query_map(
                rusqlite::params![
                    source_key,
                    format!("{source_key}/"),
                    format!("{source_key}0")
                ],
                |row| row.get::<_, String>(0),
            )
            .map_err(|error| error.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?
    } else {
        statement
            .query_map([source_key], |row| row.get::<_, String>(0))
            .map_err(|error| error.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?
    };
    Ok(rows.into_iter().map(PathBuf::from).collect())
}

fn path_is_within(path: &Path, parent: &Path) -> bool {
    let path = fs::index_path_key(&path.to_string_lossy());
    let parent = fs::index_path_key(&parent.to_string_lossy());
    path == parent || path.starts_with(&format!("{}/", parent.trim_end_matches('/')))
}

fn prepare_link_rewrites(
    snapshots: &[fs::LinkDocumentSnapshot],
    moved: &[fs::MovedPath],
) -> Vec<PreparedLinkRewrite> {
    snapshots
        .iter()
        .filter_map(|snapshot| {
            let path = match fs::remap_moved_path(&snapshot.path, moved) {
                Some(path) => path,
                None if fs::move_replaced_path(&snapshot.path, moved) => return None,
                None => snapshot.path.clone(),
            };
            let rewritten =
                fs::rewrite_moved_document_links(&snapshot.content, &snapshot.path, moved);
            (rewritten != snapshot.content).then(|| PreparedLinkRewrite {
                path,
                original: snapshot.content.clone(),
                rewritten,
                encoding: snapshot.encoding,
            })
        })
        .collect()
}

fn apply_link_rewrites(rewrites: &[PreparedLinkRewrite]) -> Vec<String> {
    rewrites
        .iter()
        .filter_map(|rewrite| {
            apply_link_rewrite(rewrite).err().map(|error| {
                let warning = format!("{}（{error}）", rewrite.path.display());
                log::warn!("未能更新移动相关链接: {warning}");
                warning
            })
        })
        .collect()
}

fn apply_link_rewrite(rewrite: &PreparedLinkRewrite) -> Result<(), String> {
    use crate::core::text_file;

    let before = std::fs::symlink_metadata(&rewrite.path).map_err(|error| error.to_string())?;
    if !before.is_file() {
        return Err("链接文档已被替换".into());
    }
    let bytes = fs::read_text_bytes(&rewrite.path)?;
    let (current, encoding) = fs::decode_text_file(bytes, None)?;
    if current == rewrite.rewritten && encoding == rewrite.encoding {
        return Ok(());
    }
    if current != rewrite.original || encoding != rewrite.encoding {
        return Err("文件移动期间链接文档已被修改".into());
    }
    let prepared =
        text_file::prepare_write(&rewrite.path, &rewrite.rewritten, encoding, &Some(before))?;
    prepared.commit()
}

enum MoveIndexError {
    Busy(String),
    Failed(String),
}

impl From<rusqlite::Error> for MoveIndexError {
    fn from(error: rusqlite::Error) -> Self {
        if matches!(
            error.sqlite_error_code(),
            Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
        ) {
            Self::Busy(error.to_string())
        } else {
            Self::Failed(error.to_string())
        }
    }
}

fn emit_move_index_updated(app: &tauri::AppHandle) {
    let _ = app.emit("logical-tree-updated", ());
    let _ = app.emit("workspace-move-indexed", ());
}

fn commit_move_index(
    connection: &db::Database,
    pending: &[PendingMoveIndex],
) -> Result<(), MoveIndexError> {
    let mut paths = std::collections::HashSet::new();
    for entry in pending {
        paths.extend(entry.moved.iter().filter_map(|path| {
            let target = Path::new(&path.target);
            (path.subtree || target.is_file()).then_some(target)
        }));
        paths.extend(entry.updated_sources.iter().map(PathBuf::as_path));
    }
    let mut files = Vec::new();
    for path in paths {
        if path.exists() {
            files.extend(fs::collect_workspace_metadata(path).map_err(MoveIndexError::Failed)?);
        }
    }
    let guard = connection
        .lock()
        .map_err(|error| MoveIndexError::Failed(error.to_string()))?;
    let Some(conn) = guard.as_ref() else {
        return Ok(());
    };
    // 其他进程占用写锁时，交给后台重试，避免阻塞此进程的其他数据库操作。
    conn.busy_timeout(std::time::Duration::ZERO)?;
    let result = (|| {
        let tx =
            rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
        for entry in pending {
            update_moved_paths(&tx, &entry.moved)?;
            clear_moved_links(&tx, &entry.moved)?;
        }
        fs::apply_workspace_metadata(&files, &tx).map_err(MoveIndexError::Failed)?;
        tx.commit()?;
        Ok(())
    })();
    conn.busy_timeout(db::BUSY_TIMEOUT)?;
    result
}

fn update_moved_paths(
    conn: &rusqlite::Connection,
    moved: &[fs::MovedPath],
) -> rusqlite::Result<()> {
    for table in [
        "file_meta",
        "logical_refs",
        "logical_copies",
        "logical_hidden",
        "local_history",
        "local_history_heads",
        "graph_files",
    ] {
        let exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
            [table],
            |row| row.get(0),
        )?;
        if !exists {
            continue;
        }
        let path_expr = db::indexed_path_expression("path");
        let suffix = format!("substr({}, length(?1) + 1)", path_expr);
        let suffix = if cfg!(windows) {
            format!("replace({}, '/', char(92))", suffix)
        } else {
            suffix
        };
        let updated = format!("?2 || {}", suffix);
        let mut exact = conn.prepare_cached(&format!(
            "UPDATE OR REPLACE {table} SET path=?2 WHERE {path_expr}=?1"
        ))?;
        let mut descendants = conn.prepare_cached(&format!(
            "UPDATE OR REPLACE {table} SET path={updated} WHERE {path_expr}>=?3 AND {path_expr}<?4"
        ))?;
        for path in moved {
            let source = fs::index_path_key(&path.source);
            let target = &path.target;
            exact.execute(rusqlite::params![source, target])?;
            if path.subtree {
                descendants.execute(rusqlite::params![
                    source,
                    target,
                    format!("{source}/"),
                    format!("{source}0")
                ])?;
            }
        }
    }
    Ok(())
}

fn clear_moved_links(conn: &rusqlite::Connection, moved: &[fs::MovedPath]) -> rusqlite::Result<()> {
    let path = db::indexed_path_expression("source_path");
    let mut exact = conn.prepare_cached(&format!("DELETE FROM links WHERE {path}=?1"))?;
    let mut descendants =
        conn.prepare_cached(&format!("DELETE FROM links WHERE {path}>=?1 AND {path}<?2"))?;
    for path in moved {
        for name in [&path.source, &path.target] {
            let key = fs::index_path_key(name);
            exact.execute([&key])?;
            if path.subtree {
                descendants.execute([format!("{key}/"), format!("{key}0")])?;
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub fn create_physical_file(path: String) -> Result<(), String> {
    fs::create_empty_file(path)
}

#[tauri::command]
pub fn create_physical_dir(path: String) -> Result<(), String> {
    fs::create_directory(path)
}

#[tauri::command]
pub async fn compare_text(left: String, right: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut options = git2::DiffOptions::new();
        options.context_lines(3);
        options.force_text(true);
        options.ignore_whitespace_eol(true);
        options.ignore_whitespace_change(true);
        let mut patch = git2::Patch::from_buffers(
            left.as_bytes(),
            None,
            right.as_bytes(),
            None,
            Some(&mut options),
        )
        .map_err(|error| error.to_string())?;
        let buffer = patch.to_buf().map_err(|error| error.to_string())?;
        Ok(String::from_utf8_lossy(buffer.as_ref()).into_owned())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn touch_file(path: String, state: State<'_, AppState>) -> Result<(), String> {
    if !std::path::Path::new(&path).is_file() {
        return Ok(());
    }
    if let Some(conn) = state.db_conn.lock().map_err(|e| e.to_string())?.as_ref() {
        db::touch_file(conn, &path).map_err(|e| e.to_string())?;
    }
    Ok(())
}
#[tauri::command]
pub fn recent_files(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    let guard = state.db_conn.lock().map_err(|e| e.to_string())?;
    let Some(conn) = guard.as_ref() else {
        return Ok(vec![]);
    };
    let mut stmt = conn.prepare("SELECT path FROM file_meta WHERE last_accessed IS NOT NULL ORDER BY last_accessed DESC, path").map_err(|e| e.to_string())?;
    let paths = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    paths
        .filter_map(|r| match r {
            Ok(p) if std::path::Path::new(&p).is_file() => Some(Ok(p)),
            Ok(_) => None,
            Err(e) => Some(Err(e.to_string())),
        })
        .take(100)
        .collect()
}

// 删除的条目在恢复前存放于项目外部，绝不覆盖备份。
#[tauri::command]
pub async fn stash_entry(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let key = path_operations::canonical_key_path(std::path::Path::new(&path));
        let _operation = Write::begin([key.as_path()])?;
        crate::core::delete_guard::check_directory(std::path::Path::new(&path))?;
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_nanos();
        let directory =
            std::env::temp_dir().join(format!("nexusdesk-trash-{}-{stamp}", std::process::id()));
        std::fs::create_dir(&directory).map_err(|e| e.to_string())?;
        let source = std::path::Path::new(&path);
        let target = directory.join(source.file_name().ok_or("Invalid entry path")?);
        // 同卷删除通过原子重命名完成，包括目录和链接。
        if std::fs::rename(source, &target).is_ok() {
            return Ok(target.to_string_lossy().to_string());
        }
        // 跨卷操作时，先完成备份再删除任何内容。
        let backup = fs::transfer_entry(source, &directory, true, &fs::TransferOptions::default())?;
        if source.is_dir() {
            std::fs::remove_dir_all(source)
        } else {
            std::fs::remove_file(source)
        }
        .map_err(|e| e.to_string())?;
        Ok(backup)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn restore_stashed_entry(
    backup: String,
    path: String,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<fs::MoveOutcome, String> {
    let connection = state.db_conn.clone();
    let database = connection.clone();
    let (outcome, retry) = tauri::async_runtime::spawn_blocking(move || {
        restore_stashed_path(&database, Path::new(&backup), Path::new(&path))
    })
    .await
    .map_err(|error| error.to_string())??;
    finish_move_index(&app, &connection, retry, true, &outcome);
    Ok(outcome)
}

fn restore_stashed_path(
    connection: &db::Database,
    backup: &Path,
    path: &Path,
) -> Result<(fs::MoveOutcome, Option<MoveIndexQueue>), String> {
    let name = path.file_name().ok_or("Invalid restore path")?;
    let backup_dir = backup
        .parent()
        .ok_or("Invalid backup path")?
        .canonicalize()
        .map_err(|error| error.to_string())?;
    let temp_dir = std::env::temp_dir()
        .canonicalize()
        .map_err(|error| error.to_string())?;
    let prefix = format!("nexusdesk-trash-{}-", std::process::id());
    let valid_backup_dir = backup_dir
        .file_name()
        .and_then(|name| name.to_str())
        .and_then(|name| name.strip_prefix(&prefix))
        .is_some_and(|stamp| stamp.parse::<u128>().is_ok());
    if backup_dir.parent() != Some(temp_dir.as_path())
        || !valid_backup_dir
        || backup.file_name() != Some(name)
    {
        return Err("Invalid backup path".into());
    }

    let backup = backup_dir.join(name);
    let target = path
        .parent()
        .ok_or("Invalid restore path")?
        .canonicalize()
        .map_err(|error| error.to_string())?
        .join(name);
    let queue = move_index_queue(connection)?;
    let mut pending = queue.lock().map_err(|error| error.to_string())?;
    let _operation = Write::begin([backup.as_path(), target.as_path()])?;
    fs::restore_backup(&backup, &target)?;
    if let Err(error) = std::fs::remove_dir(&backup_dir) {
        log::warn!("无法清理删除备份目录 {}: {error}", backup_dir.display());
    }
    // 备份保留原位置的内容，只在恢复位置重新读取索引。
    let mut outcome = fs::MoveOutcome {
        target: path.to_string_lossy().into_owned(),
        moved: Vec::new(),
        error: None,
        index_pending: false,
        link_warnings: Vec::new(),
        index_warning: None,
    };
    let entry = PendingMoveIndex {
        moved: Vec::new(),
        updated_sources: vec![path.to_path_buf()],
    };
    let retry = queue_index_update(connection, &queue, &mut pending, entry, &mut outcome);
    Ok((outcome, retry))
}

#[tauri::command]
pub async fn delete_entry(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = std::path::Path::new(&path);
        let key = path_operations::canonical_key_path(path);
        let _operation = Write::begin([key.as_path()])?;
        crate::core::delete_guard::check_directory(path)?;
        let metadata = std::fs::symlink_metadata(path).map_err(|e| e.to_string())?;
        if metadata.is_dir() && !metadata.file_type().is_symlink() {
            std::fs::remove_dir_all(path)
        } else {
            std::fs::remove_file(path)
        }
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn list_local_history(
    path: String,
    state: State<'_, AppState>,
) -> Result<Vec<crate::core::local_history::Entry>, String> {
    let guard = state.db_conn.lock().map_err(|e| e.to_string())?;
    crate::core::local_history::list(
        guard.as_ref().ok_or("Local History database unavailable")?,
        &path,
    )
}
#[tauri::command]
pub fn local_history_content(
    path: String,
    id: i64,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let guard = state.db_conn.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("Local History database unavailable")?;
    crate::core::local_history::prune(conn).map_err(|e| e.to_string())?;
    crate::core::local_history::content(conn, &path, id)
}

#[tauri::command]
pub fn edit_logical_folder(
    name: String,
    new_name: Option<String>,
    copy: bool,
    restore_frontmatter_ids: Option<Vec<i64>>,
    state: State<'_, AppState>,
) -> Result<Vec<i64>, String> {
    let guard = state.db_conn.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("数据库未初始化")?;
    edit_logical_folder_in_db(
        conn,
        &name,
        new_name.as_deref(),
        copy,
        restore_frontmatter_ids.as_deref().unwrap_or_default(),
    )
}

fn edit_logical_folder_in_db(
    conn: &rusqlite::Connection,
    name: &str,
    new_name: Option<&str>,
    copy: bool,
    restore_frontmatter_ids: &[i64],
) -> Result<Vec<i64>, String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let tree = db::read_logical_tree(&tx).map_err(|e| e.to_string())?;
    let source = tree
        .iter()
        .find(|node| node.name == name)
        .ok_or("分类不存在")?;
    let mut frontmatter_ids = Vec::new();
    let without_reference = db::without_logical_reference("file_meta.path");
    if let Some(target) = new_name {
        if target.trim().is_empty()
            || tree.iter().any(|node| {
                (copy || node.name != name) && node.name.to_lowercase() == target.to_lowercase()
            })
        {
            return Err("分类名称为空或已存在".into());
        }
        if !copy && target == name {
            return Ok(Vec::new());
        }
        db::insert_logical_folder(&tx, target).map_err(|e| e.to_string())?;
        tx.execute("INSERT OR IGNORE INTO logical_hidden(path, category) SELECT path, ?1 FROM logical_hidden WHERE category=?2", rusqlite::params![target, name]).map_err(|e| e.to_string())?;
        if !copy {
            frontmatter_ids = {
                let mut stmt = tx
                    .prepare(&format!(
                        "SELECT id FROM file_meta WHERE logical_type=?1 AND {without_reference}"
                    ))
                    .map_err(|e| e.to_string())?;
                stmt.query_map([name], |row| row.get(0))
                    .map_err(|e| e.to_string())?
                    .collect::<rusqlite::Result<Vec<_>>>()
                    .map_err(|e| e.to_string())?
            };
            // 用显式引用覆盖旧 frontmatter，防止重新索引后恢复旧分类。
            tx.execute(
                &format!(
                    "INSERT INTO logical_refs(path, category)
                 SELECT path, ?1 FROM file_meta WHERE logical_type=?2 AND {without_reference}"
                ),
                rusqlite::params![target, name],
            )
            .map_err(|e| e.to_string())?;
            tx.execute(
                "UPDATE logical_refs SET category=?1 WHERE category=?2",
                rusqlite::params![target, name],
            )
            .map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT OR IGNORE INTO logical_copies(path, category)
                 SELECT path, ?1 FROM logical_copies WHERE category=?2",
                rusqlite::params![target, name],
            )
            .map_err(|e| e.to_string())?;
            if !restore_frontmatter_ids.is_empty() {
                let mut restore = tx
                    .prepare(
                        "DELETE FROM logical_refs WHERE category=?1
                     AND path=(SELECT path FROM file_meta WHERE id=?2 AND logical_type=?1)",
                    )
                    .map_err(|e| e.to_string())?;
                for id in restore_frontmatter_ids {
                    restore
                        .execute(rusqlite::params![target, id])
                        .map_err(|e| e.to_string())?;
                }
            }
        } else {
            for child in source.children.as_deref().unwrap_or_default() {
                tx.execute(
                    "INSERT OR IGNORE INTO logical_copies(path, category) VALUES (?1, ?2)",
                    rusqlite::params![child.id, target],
                )
                .map_err(|e| e.to_string())?;
            }
        }
    }
    if !copy {
        if new_name.is_none() {
            // 显式空覆盖值可防止已索引的 frontmatter 恢复已移除的分类。
            tx.execute(&format!("INSERT INTO logical_refs(path, category) SELECT path, '' FROM file_meta WHERE logical_type=?1 AND {without_reference}"), [&name]).map_err(|e| e.to_string())?;
            tx.execute(
                "UPDATE logical_refs SET category='' WHERE category=?1",
                [&name],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.execute("DELETE FROM logical_copies WHERE category=?1", [&name])
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM logical_hidden WHERE category=?1", [&name])
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM logical_folders WHERE name=?1", [&name])
            .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(frontmatter_ids)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitTextSaveResult {
    version: String,
    index_version: String,
    logical_changed: bool,
}
#[tauri::command]
pub async fn save_git_worktree_and_index(
    repo_path: String,
    path: String,
    content: String,
    expected_version: String,
    expected_index: String,
    state: State<'_, AppState>,
) -> Result<GitTextSaveResult, String> {
    let connection = state.db_conn.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (index_version, logical_changed) =
            crate::core::git::diff_model::save_worktree_and_index(
                &repo_path,
                &path,
                &content,
                &expected_index,
                |disk, text, rollback_version| {
                    write_file_checked(
                        disk,
                        text,
                        &connection,
                        Some(rollback_version.unwrap_or(&expected_version)),
                        TextWriteFormat {
                            source_encoding: Some(crate::core::text_file::TextEncoding::Utf8),
                            target_encoding: None,
                            allow_stale_if_unchanged: rollback_version.is_some(),
                        },
                    )
                    .map(|result| result.logical_changed)
                },
            )?;
        Ok(GitTextSaveResult {
            version: crate::core::text_file::version(&content),
            index_version,
            logical_changed,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}
