use crate::core::db::with_global_db;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use tauri::{Emitter, Manager};

#[derive(Default)]
pub(crate) struct GlobalSettingsWatcher {
    watcher: std::sync::Mutex<Option<notify::RecommendedWatcher>>,
    failed: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

#[tauri::command]
pub fn watch_global_settings(app: tauri::AppHandle) -> Result<(), String> {
    use notify::Watcher;
    use std::sync::atomic::Ordering;
    let state = app.state::<GlobalSettingsWatcher>();
    let mut current = state.watcher.lock().map_err(|error| error.to_string())?;
    if current.is_some() && !state.failed.swap(false, Ordering::AcqRel) {
        return Ok(());
    }
    *current = None;
    let signal = crate::core::db::global_settings_signal()?;
    let parent = signal
        .parent()
        .ok_or("Missing settings directory")?
        .to_owned();
    std::fs::create_dir_all(&parent).map_err(|error| error.to_string())?;
    let notifier = app.clone();
    let watcher_failed = state.failed.clone();
    let mut watcher = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
        let (changed, failed) = match result {
            Ok(event) => (
                event.need_rescan()
                    || event.paths.iter().any(|path| path == &signal)
                        && !matches!(event.kind, notify::EventKind::Access(_)),
                false,
            ),
            Err(error) => {
                watcher_failed.store(true, Ordering::Release);
                log::warn!("Global settings watcher failed: {error}");
                (true, true)
            }
        };
        if changed {
            let _ = notifier.emit("global-settings-invalidated", failed);
        }
    })
    .map_err(|error| error.to_string())?;
    watcher
        .watch(&parent, notify::RecursiveMode::NonRecursive)
        .map_err(|error| error.to_string())?;
    *current = Some(watcher);
    Ok(())
}
type Settings = BTreeMap<String, String>;

fn database_settings(conn: &Connection) -> Result<Settings, String> {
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
        serde_json::from_str(include_str!("global_setting_keys.json"))
            .expect("Invalid global setting key contract")
    });
    contract.keys.iter().any(|allowed| allowed == key)
        || contract
            .prefixes
            .iter()
            .any(|prefix| key.starts_with(prefix))
}

// 锁定独立文件，防止 JSON 的原子替换绕过锁。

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
        && current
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
    after.clone()
}

fn update(current: Option<&str>, key: &str, previous: Option<&str>, value: &str) -> String {
    let decode = |text: &str| serde_json::from_str(text).unwrap_or(Value::String(text.into()));
    let before = previous.map(decode).unwrap_or(Value::Object(Map::new()));
    let current = current.map(decode).unwrap_or_else(|| before.clone());
    let mut merged = merge(&current, &before, &decode(value));
    if key == "nexusdesk-workspace-storage"
        && let Some(entries) = merged
            .pointer_mut("/state/recentProjects")
            .and_then(Value::as_array_mut)
    {
        entries.truncate(10);
    }
    if key == "nexusdesk-browser-history"
        && let Some(entries) = merged
            .pointer_mut("/state/entries")
            .and_then(Value::as_array_mut)
    {
        entries.sort_by_key(|entry| {
            std::cmp::Reverse(entry.get("visitedAt").and_then(Value::as_u64).unwrap_or(0))
        });
        entries.truncate(500);
    }
    match merged {
        Value::String(text) if serde_json::from_str::<Value>(value).is_err() => text,
        value => value.to_string(),
    }
}

#[tauri::command]
pub async fn read_global_settings() -> Result<Settings, String> {
    tauri::async_runtime::spawn_blocking(|| {
        with_global_db(|conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|error| error.to_string())?;
            let basic: Option<String> = tx
                .query_row("SELECT value FROM global_settings WHERE key='nexusdesk.debugMode'", [], |row| row.get(0))
                .optional()
                .map_err(|error| error.to_string())?;
            let browser: Option<String> = tx
                .query_row("SELECT value FROM global_settings WHERE key='nexusdesk.browser.developerTools'", [], |row| row.get(0))
                .optional()
                .map_err(|error| error.to_string())?;
            let repaired = basic.as_deref() == Some("true") && browser.as_deref() == Some("true");
            if repaired {
                tx.execute(
                    "UPDATE global_settings SET value='false' WHERE key='nexusdesk.browser.developerTools'",
                    [],
                )
                .map_err(|error| error.to_string())?;
            }
            tx.commit().map_err(|error| error.to_string())?;
            if repaired {
                crate::core::db::notify_global_settings_changed();
            }
            database_settings(conn)
        })
    })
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
            if result == "true" {
                let conflicting_key = match key.as_str() {
                    "nexusdesk.debugMode" => Some("nexusdesk.browser.developerTools"),
                    "nexusdesk.browser.developerTools" => Some("nexusdesk.debugMode"),
                    _ => None,
                };
                if let Some(conflicting_key) = conflicting_key {
                    tx.execute(
                        "INSERT INTO global_settings(key,value) VALUES (?1,'false') ON CONFLICT(key) DO UPDATE SET value='false'",
                        [conflicting_key],
                    )
                    .map_err(|error| error.to_string())?;
                }
            }
            tx.commit().map_err(|error| error.to_string())?;
            crate::core::db::notify_global_settings_changed();
            Ok(result)
        })
    })
    .await
    .map_err(|e| e.to_string())?
}
