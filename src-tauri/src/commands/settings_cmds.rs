use crate::core::db::with_global_db;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde_json::{Map, Value};
use std::{collections::BTreeMap, path::PathBuf};
#[cfg(test)]
use std::{fs::OpenOptions, path::Path};

type Settings = BTreeMap<String, String>;

fn settings_path() -> Result<PathBuf, String> {
    Ok(dirs::home_dir()
        .ok_or("Cannot find home directory")?
        .join(".nexus/global_settings.json"))
}

fn import_sftp_connections(
    conn: &rusqlite::Connection,
    directory: &std::path::Path,
) -> Result<(), String> {
    if let Ok(entries) = std::fs::read_dir(directory) {
        for entry in entries.flatten() {
            let id = entry.file_name().to_string_lossy().into_owned();
            if id.len() != 36 || !id.chars().all(|c| c.is_ascii_hexdigit() || c == '-') {
                continue;
            }
            let key = format!("sftp-connection:{id}");
            let exists: bool = conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM global_settings WHERE key = ?1)",
                    [&key],
                    |row| row.get(0),
                )
                .map_err(|error| error.to_string())?;
            if exists {
                continue;
            }
            if let Ok(raw) = std::fs::read_to_string(entry.path()) {
                if serde_json::from_str::<super::remote_cmds::Connection>(&raw).is_ok() {
                    conn.execute(
                        "INSERT OR IGNORE INTO global_settings(key,value) VALUES (?1,?2)",
                        rusqlite::params![key, raw],
                    )
                    .map_err(|error| error.to_string())?;
                }
            }
        }
    }
    Ok(())
}

fn database_settings(conn: &Connection) -> Result<Settings, String> {
    if let Some(base) = dirs::config_dir() {
        import_sftp_connections(conn, &base.join("NexusDesk").join("sftp-connections"))?;
    }
    let mut statement = conn
        .prepare("SELECT key,value FROM global_settings WHERE key NOT IN ('nexusdesk.navigation.githubToken', 'nexusdesk.navigation.gitlabToken', 'nexusdesk.navigation.giteeToken')")
        .map_err(|error| error.to_string())?;
    statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|error| error.to_string())?
        .collect::<Result<_, _>>()
        .map_err(|error| error.to_string())
}

fn allowed(key: &str) -> bool {
    #[derive(serde::Deserialize)]
    struct Contract {
        keys: Vec<String>,
        prefixes: Vec<String>,
    }
    static CONTRACT: std::sync::OnceLock<Contract> = std::sync::OnceLock::new();
    let contract = CONTRACT.get_or_init(|| {
        serde_json::from_str(include_str!("../../../src/utils/globalSettingKeys.json"))
            .expect("Invalid global setting key contract")
    });
    contract.keys.iter().any(|allowed| allowed == key)
        || contract
            .prefixes
            .iter()
            .any(|prefix| key.starts_with(prefix))
}

// 锁定独立文件，防止 JSON 的原子替换绕过锁。
#[cfg(test)]
fn transaction<T>(
    path: &Path,
    operation: impl FnOnce(&mut Settings) -> Result<T, String>,
    write: bool,
) -> Result<T, String> {
    std::fs::create_dir_all(path.parent().ok_or("Missing settings directory")?)
        .map_err(|e| e.to_string())?;
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path.with_extension("lock"))
        .map_err(|e| e.to_string())?;
    lock.lock().map_err(|e| e.to_string())?;
    let mut values = match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice::<Settings>(&bytes)
            .map_err(|e| format!("Invalid global settings: {e}"))?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Settings::new(),
        Err(error) => return Err(error.to_string()),
    };
    let result = operation(&mut values)?;
    if write {
        use std::io::Write;
        let temporary = path.with_extension("json.tmp");
        let mut file = std::fs::File::create(&temporary).map_err(|e| e.to_string())?;
        file.write_all(&serde_json::to_vec_pretty(&values).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        drop(file);
        std::fs::rename(&temporary, path).map_err(|e| e.to_string())?;
    }
    Ok(result)
}

fn identity(value: &Value) -> Option<String> {
    value.as_str().map(str::to_owned).or_else(|| {
        value
            .get("id")
            .or_else(|| value.get("url"))?
            .as_str()
            .map(str::to_owned)
    })
}

// 三方合并保留其他项目在读取后所做的无关编辑。
fn merge(current: &Value, before: &Value, after: &Value) -> Value {
    if before == after {
        return current.clone();
    }
    if current == before {
        return after.clone();
    }
    if let (Some(current), Some(before), Some(after)) =
        (current.as_object(), before.as_object(), after.as_object())
    {
        let mut result = current.clone();
        for key in before.keys().chain(after.keys()) {
            if before.get(key) == after.get(key) {
                continue;
            }
            if let Some(value) = after.get(key) {
                result.insert(
                    key.clone(),
                    merge(
                        current.get(key).unwrap_or(&Value::Null),
                        before.get(key).unwrap_or(&Value::Null),
                        value,
                    ),
                );
            } else {
                result.remove(key);
            }
        }
        return Value::Object(result);
    }
    if let (Some(current), Some(before), Some(after)) =
        (current.as_array(), before.as_array(), after.as_array())
    {
        if current
            .iter()
            .chain(before)
            .chain(after)
            .all(|entry| identity(entry).is_some())
        {
            let mut result = Vec::new();
            for entry in after {
                let id = identity(entry);
                let old = before.iter().find(|item| identity(item) == id);
                let remote = current.iter().find(|item| identity(item) == id);
                // 本地未更改的条目不能恢复远端已删除的条目。
                if old == Some(entry) && remote.is_none() {
                    continue;
                }
                result.push(merge(
                    remote.unwrap_or(&Value::Null),
                    old.unwrap_or(&Value::Null),
                    entry,
                ));
            }
            for entry in current {
                let id = identity(entry);
                if !before.iter().chain(after).any(|item| identity(item) == id) {
                    result.push(entry.clone());
                }
            }
            return Value::Array(result);
        }
    }
    after.clone()
}

fn update(current: Option<&str>, key: &str, previous: Option<&str>, value: &str) -> String {
    let decode = |text: &str| serde_json::from_str(text).unwrap_or(Value::String(text.into()));
    let before = previous.map(decode).unwrap_or(Value::Object(Map::new()));
    let current = current.map(decode).unwrap_or_else(|| before.clone());
    let mut merged = merge(&current, &before, &decode(value));
    if key == "nexusdesk-workspace-storage" {
        if let Some(entries) = merged
            .pointer_mut("/state/recentProjects")
            .and_then(Value::as_array_mut)
        {
            entries.truncate(10);
        }
    }
    if key == "nexusdesk-browser-history" {
        if let Some(entries) = merged
            .pointer_mut("/state/entries")
            .and_then(Value::as_array_mut)
        {
            entries.sort_by_key(|entry| {
                std::cmp::Reverse(entry.get("visitedAt").and_then(Value::as_u64).unwrap_or(0))
            });
            entries.truncate(500);
        }
    }
    match merged {
        Value::String(text) if serde_json::from_str::<Value>(value).is_err() => text,
        value => value.to_string(),
    }
}

pub fn needs_migration() -> Result<bool, String> {
    Ok(with_global_db(|conn| database_settings(conn))?.is_empty() && !settings_path()?.exists())
}

#[cfg(test)]
fn import_entries(values: &mut Settings, entries: Settings) {
    for (key, value) in entries {
        if allowed(&key) {
            values.entry(key).or_insert(value);
        }
    }
}

pub fn start_migration(app: &tauri::AppHandle) -> tauri::Result<()> {
    // 仅此短生命周期 WebView 使用旧默认 UDF；
    // 在其导入设置并关闭之前，不创建项目 UI。
    tauri::WebviewWindowBuilder::new(
        app,
        "settings-migration",
        tauri::WebviewUrl::App("src/settings-migration.html".into()),
    )
    .visible(false)
    .focused(false)
    .skip_taskbar(true)
    .build()?;
    Ok(())
}

#[tauri::command]
pub async fn import_global_settings(
    window: tauri::WebviewWindow,
    entries: Settings,
) -> Result<(), String> {
    use tauri::Manager;
    if window.label() != "settings-migration" {
        return Err("Only the migration window can import settings".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        with_global_db(|conn| {
            let tx = conn.transaction().map_err(|error| error.to_string())?;
            for (key, value) in entries {
                if allowed(&key) {
                    tx.execute(
                        "INSERT OR IGNORE INTO global_settings(key,value) VALUES (?1,?2)",
                        rusqlite::params![key, value],
                    )
                    .map_err(|error| error.to_string())?;
                }
            }
            tx.commit().map_err(|error| error.to_string())
        })
    })
    .await
    .map_err(|e| e.to_string())??;
    let app = window.app_handle().clone();
    window.destroy().map_err(|e| e.to_string())?;
    crate::profiles::create_main(&app).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn read_global_settings() -> Result<Settings, String> {
    tauri::async_runtime::spawn_blocking(|| with_global_db(|conn| database_settings(conn)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn write_global_setting(
    key: String,
    previous: Option<String>,
    value: String,
) -> Result<String, String> {
    if !allowed(&key) || super::cloud_sync::is_credential(&key) {
        return Err(format!("Unknown global setting: {key}"));
    }
    tauri::async_runtime::spawn_blocking(move || {
        with_global_db(|conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|error| error.to_string())?;
            let current: Option<String> = tx
                .query_row("SELECT value FROM global_settings WHERE key=?1", [&key], |row| {
                    row.get(0)
                })
                .optional()
                .map_err(|error| error.to_string())?;
            let result = update(current.as_deref(), &key, previous.as_deref(), &value);
            tx.execute(
                "INSERT INTO global_settings(key,value) VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                rusqlite::params![key, result],
            )
            .map_err(|error| error.to_string())?;
            tx.commit().map_err(|error| error.to_string())?;
            Ok(result)
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/unit/commands/settings_cmds/tests.rs"
    ));
}
