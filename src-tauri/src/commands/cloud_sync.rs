use crate::core::db::with_global_db;
use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::OptionalExtension;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

fn array<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value[key].as_array().map(Vec::as_slice).unwrap_or(&[])
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or("")
}

fn logical_path(path: &str) -> String {
    let path = path.replace('\\', "/");
    let path = if path.to_lowercase().starts_with("//?/unc/") {
        format!("//{}", &path[8..])
    } else {
        path.strip_prefix("//?/").unwrap_or(&path).into()
    };
    if path.starts_with("//") || path.as_bytes().get(1) == Some(&b':') {
        path.to_lowercase()
    } else {
        path
    }
}

fn entry_key(value: &Value) -> String {
    json!([
        value["kind"],
        logical_path(text(value, "path")),
        value["category"]
    ])
    .to_string()
}
fn file_key(value: &Value) -> String {
    json!([
        text(value, "category").to_lowercase(),
        text(value, "path").replace('\\', "/")
    ])
    .to_string()
}
fn strings(value: &Value, key: &str) -> BTreeSet<String> {
    array(value, key)
        .iter()
        .filter_map(Value::as_str)
        .map(String::from)
        .collect()
}
fn keyed(value: &Value, key: &str, f: fn(&Value) -> String) -> BTreeMap<String, Value> {
    array(value, key)
        .iter()
        .map(|item| (f(item), item.clone()))
        .collect()
}

fn cloud_merge(
    channel: String,
    local: Value,
    remote: Value,
    baseline: Value,
) -> Result<Value, String> {
    if channel == "navigation" {
        let mut categories: Vec<Value> = Vec::new();
        for incoming in array(&local, "categories")
            .iter()
            .chain(array(&remote, "categories"))
        {
            let id = text(incoming, "categoryId");
            if id.is_empty()
                || text(incoming, "categoryName").is_empty()
                || !incoming["sites"].is_array()
            {
                continue;
            }
            let index = categories
                .iter()
                .position(|item| text(item, "categoryId") == id)
                .unwrap_or_else(|| {
                    let mut item = incoming.clone();
                    item["sites"] = json!([]);
                    categories.push(item);
                    categories.len() - 1
                });
            let sites = categories[index]["sites"].as_array_mut().unwrap();
            for site in array(incoming, "sites") {
                if text(site, "url").is_empty()
                    || text(site, "title").is_empty()
                    || sites.iter().any(|existing| {
                        text(existing, "url").to_lowercase() == text(site, "url").to_lowercase()
                    })
                {
                    continue;
                }
                let mut site = site.clone();
                if text(&site, "id").is_empty() {
                    site["id"] = json!(uuid::Uuid::new_v4().to_string());
                }
                sites.push(site);
            }
        }
        return Ok(json!({"categories":categories}));
    }
    let graph = channel == "graph";
    if !graph && channel != "logical" {
        return Err("不支持的同步频道".into());
    }
    let (groups, items, deleted_groups, deleted_items) = if graph {
        ("categories", "files", "deletedCategories", "deletedFiles")
    } else {
        ("folders", "entries", "deletedFolders", "deletedEntries")
    };
    // 合并前验证完整结构，损坏的远端数据不能被当作空集合覆盖。
    for value in [&local, &remote, &baseline] {
        if value.is_null() {
            continue;
        }
        if !value[groups].is_array()
            || !value[items].is_array()
            || array(value, groups).iter().any(|item| {
                if graph {
                    !item["name"].is_string()
                        || !(item["color"].is_null() || item["color"].is_string())
                } else {
                    !item.is_string()
                }
            })
            || array(value, items).iter().any(|item| {
                !item["path"].is_string()
                    || !item["category"].is_string()
                    || !graph && !["reference", "copy", "hidden"].contains(&text(item, "kind"))
            })
            || [deleted_groups, deleted_items].iter().any(|key| {
                !value[*key].is_null()
                    && (!value[*key].is_array()
                        || array(value, key).iter().any(|item| !item.is_string()))
            })
        {
            return Err("同步分区数据格式无效".into());
        }
    }
    let group_key: fn(&Value) -> String = if graph {
        |value| text(value, "name").to_lowercase()
    } else {
        |value| value.as_str().unwrap_or("").into()
    };
    let item_key = if graph { file_key } else { entry_key };
    let local_groups = keyed(&local, groups, group_key);
    let previous_groups = keyed(&baseline, groups, group_key);
    let local_items = keyed(&local, items, item_key);
    let previous_items = keyed(&baseline, items, item_key);
    let mut removed_groups = strings(&remote, deleted_groups);
    let mut removed_items = strings(&remote, deleted_items);
    if !graph {
        removed_items = removed_items
            .into_iter()
            .map(|key| {
                let parts: Value = serde_json::from_str(&key).unwrap_or(Value::Null);
                if parts.is_array() && parts[1].is_string() {
                    entry_key(&json!({"kind":parts[0],"path":parts[1],"category":parts[2]}))
                } else {
                    key
                }
            })
            .collect();
    }
    for key in previous_groups.keys() {
        if !local_groups.contains_key(key) {
            removed_groups.insert(key.clone());
        }
    }
    for key in previous_items.keys() {
        if !local_items.contains_key(key) {
            removed_items.insert(key.clone());
        }
    }
    if !baseline.is_null() {
        for key in local_groups.keys() {
            if !previous_groups.contains_key(key) {
                removed_groups.remove(key);
            }
        }
        for key in local_items.keys() {
            if !previous_items.contains_key(key) {
                removed_items.remove(key);
            }
        }
    }
    let mut merged_groups = keyed(&remote, groups, group_key);
    for (key, value) in &local_groups {
        let replace = !graph
            || !merged_groups.contains_key(key)
            || if let Some(previous) = previous_groups.get(key) {
                value["color"] != previous["color"]
            } else {
                !value["color"].as_str().unwrap_or("").is_empty()
                    || merged_groups[key]["color"]
                        .as_str()
                        .unwrap_or("")
                        .is_empty()
            };
        if replace {
            merged_groups.insert(key.clone(), value.clone());
        }
    }
    merged_groups.retain(|key, _| !removed_groups.contains(key));
    let mut merged_items = keyed(&remote, items, item_key);
    merged_items.extend(local_items);
    merged_items.retain(|key, item| {
        let group = if graph {
            text(item, "category").to_lowercase()
        } else {
            text(item, "category").into()
        };
        if removed_groups.contains(&group) {
            removed_items.insert(key.clone());
        }
        !removed_items.contains(key) && (!graph || merged_groups.contains_key(&group))
    });
    let mut result = json!({});
    result[groups] = json!(merged_groups.into_values().collect::<Vec<_>>());
    result[items] = json!(merged_items.into_values().collect::<Vec<_>>());
    result[deleted_groups] = json!(removed_groups);
    result[deleted_items] = json!(removed_items);
    Ok(result)
}

static WRITES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static SYNC: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[tauri::command]
pub async fn cloud_sync_navigation(
    provider: String,
    repo: String,
    branch: String,
    local: Value,
    proxy_mode: bool,
    merge_remote: bool,
) -> Result<Value, String> {
    let _guard = SYNC.lock().await;
    let snapshot = cloud_read(
        provider.clone(),
        repo.clone(),
        branch.clone(),
        "navhub.json".into(),
    )
    .await?;
    let previous = &snapshot["value"];
    let mut remote = previous["navigationData"].clone();
    if !remote["categories"].is_array() {
        let mut categories = Vec::new();
        if previous["customUserSites"]["sites"].is_array()
            && previous["customUserSites"]["categoryId"].is_string()
        {
            categories.push(previous["customUserSites"].clone());
        }
        for source in array(previous, "customSources") {
            categories.extend(array(&source["data"], "categories").iter().cloned());
        }
        remote = json!({"categories":categories});
    }
    let merged = if merge_remote {
        cloud_merge("navigation".into(), local, remote.clone(), Value::Null)?
    } else {
        local
    };
    let navigation = json!({"categories":array(&merged,"categories").iter().filter(|category|category["categoryId"]=="custom-user-sites").collect::<Vec<_>>()});
    let preference = if merge_remote {
        previous["preferences"]["proxyMode"]
            .as_bool()
            .unwrap_or(proxy_mode)
    } else {
        proxy_mode
    };
    let preferences = json!({"proxyMode":preference});
    if previous["navigationData"] != navigation || previous["preferences"] != preferences {
        let mut content = if previous.is_object() {
            previous.clone()
        } else {
            json!({})
        };
        content["navigationData"] = navigation.clone();
        content["preferences"] = preferences;
        content["updatedAt"] = json!(chrono::Utc::now().timestamp_millis());
        let message = navigation_message(&remote, &merged);
        cloud_write(
            provider,
            repo,
            branch,
            "navhub.json".into(),
            content,
            message,
            snapshot,
        )
        .await?;
    }
    Ok(
        json!({"data":merged,"proxyMode":preference,"snapshot":{"navigationData":navigation,"preferences":{"proxyMode":preference}}}),
    )
}

fn navigation_message(previous: &Value, next: &Value) -> String {
    let categories = |data: &Value| {
        array(data, "categories")
            .iter()
            .map(|category| (text(category, "categoryId").to_string(), category.clone()))
            .collect::<BTreeMap<_, _>>()
    };
    let sites = |data: &Value| {
        array(data, "categories")
            .iter()
            .flat_map(|category| {
                array(category, "sites").iter().map(move |site| {
                    (
                        format!(
                            "{}:{}",
                            text(category, "categoryId"),
                            site["id"]
                                .as_str()
                                .filter(|s| !s.is_empty())
                                .unwrap_or(text(site, "url"))
                        ),
                        site.clone(),
                    )
                })
            })
            .collect::<BTreeMap<_, _>>()
    };
    let old_categories = categories(previous);
    let new_categories = categories(next);
    let old_sites = sites(previous);
    let new_sites = sites(next);
    let added = new_sites
        .keys()
        .filter(|key| !old_sites.contains_key(*key))
        .count()
        + new_categories
            .keys()
            .filter(|key| !old_categories.contains_key(*key))
            .count();
    let deleted = old_sites
        .keys()
        .filter(|key| !new_sites.contains_key(*key))
        .count()
        + old_categories
            .keys()
            .filter(|key| !new_categories.contains_key(*key))
            .count();
    let modified = new_sites
        .iter()
        .filter(|(key, value)| old_sites.get(*key).is_some_and(|old| old != *value))
        .count()
        + new_categories
            .iter()
            .filter(|(key, value)| {
                old_categories
                    .get(*key)
                    .is_some_and(|old| old["categoryName"] != value["categoryName"])
            })
            .count();
    if added + deleted + modified == 0 {
        "同步我的导航：更新显示偏好".into()
    } else {
        format!("同步我的导航：新增 {added} 项，修改 {modified} 项，删除 {deleted} 项")
    }
}

#[tauri::command]
pub async fn cloud_sync_partitions(
    provider: String,
    repo: String,
    branch: String,
    channel: String,
    root: String,
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::state::AppState>,
) -> Result<Value, String> {
    let _guard = SYNC.lock().await;
    let graph = channel == "graph";
    if !graph && channel != "logical" {
        return Err("不支持的同步频道".into());
    }
    let local = if graph {
        serde_json::to_value(super::graph_cmds::get_graph_sync_data(
            root.clone(),
            state.clone(),
        )?)
        .map_err(|e| e.to_string())?
    } else {
        serde_json::to_value(super::fs_cmds::get_logical_sync_data(
            root.clone(),
            state.clone(),
        )?)
        .map_err(|e| e.to_string())?
    };
    let filename = if graph {
        "graph-partitions.json"
    } else {
        "logical-partitions.json"
    };
    let snapshot = cloud_read(
        provider.clone(),
        repo.clone(),
        branch.clone(),
        filename.into(),
    )
    .await?;
    let mut document = if snapshot["value"].is_null() {
        json!({"version":1,"workspaces":{}})
    } else {
        snapshot["value"].clone()
    };
    if document["version"] != 1 || !document["workspaces"].is_object() {
        return Err("云端分区文件格式无效或版本不受支持".into());
    }
    // 使用同一校验器检查所有工作区，防止覆盖损坏但当前未打开的记录。
    let empty = if graph {
        json!({"categories":[],"files":[]})
    } else {
        json!({"folders":[],"entries":[]})
    };
    for workspace in document["workspaces"].as_object().unwrap().values() {
        cloud_merge(
            channel.clone(),
            empty.clone(),
            workspace.clone(),
            Value::Null,
        )?;
    }
    let legacy_file = if !graph {
        cloud_read(
            provider.clone(),
            repo.clone(),
            branch.clone(),
            "navhub.json".into(),
        )
        .await?
    } else {
        Value::Null
    };
    let legacy = &legacy_file["value"]["logicalPartitions"];
    if !legacy.is_null() {
        cloud_merge(channel.clone(), empty.clone(), legacy.clone(), Value::Null)?;
        let workspace = legacy["workspace"]
            .as_str()
            .ok_or("旧版逻辑分区数据格式无效，已保留原文件")?;
        if document["workspaces"].get(workspace).is_none() {
            document["workspaces"][workspace] = legacy.clone();
        }
    }
    let workspace = if graph {
        text(&local, "workspace")
    } else {
        "global"
    };
    let mut remote = document["workspaces"][workspace].clone();
    if !graph && !root.is_empty() && !root.starts_with("sftp:") {
        if let Some(old) = local["legacyWorkspace"]
            .as_str()
            .filter(|old| *old != "global")
        {
            if let Some(mut previous) = document["workspaces"].get(old).cloned() {
                let absolute = |path: &str| {
                    if PathLike::absolute(path) {
                        path.into()
                    } else {
                        format!("{}/{path}", root.trim_end_matches(['/', '\\']))
                    }
                };
                for entry in previous["entries"]
                    .as_array_mut()
                    .ok_or("旧版逻辑分区数据格式无效")?
                {
                    entry["path"] = json!(absolute(text(entry, "path")));
                }
                let tombstones = array(&previous, "deletedEntries")
                    .iter()
                    .map(|key| {
                        let mut parts: Value =
                            serde_json::from_str(key.as_str().unwrap_or("")).unwrap_or(Value::Null);
                        if parts.is_array() && parts[1].is_string() {
                            parts[1] = json!(absolute(parts[1].as_str().unwrap()));
                            entry_key(&json!({"kind":parts[0],"path":parts[1],"category":parts[2]}))
                        } else {
                            key.as_str().unwrap_or("").into()
                        }
                    })
                    .collect::<Vec<_>>();
                if remote.is_null() {
                    remote = empty.clone();
                }
                for key in ["deletedFolders", "deletedEntries"] {
                    let mut values = array(&remote, key).to_vec();
                    values.extend(if key == "deletedEntries" {
                        tombstones.iter().map(|s| json!(s)).collect()
                    } else {
                        array(&previous, key).to_vec()
                    });
                    remote[key] = json!(values);
                }
                remote = cloud_merge(channel.clone(), previous, remote, Value::Null)?;
                document["workspaces"].as_object_mut().unwrap().remove(old);
            }
        }
    }
    let baseline_key = if graph {
        format!("nexusdesk.cloudSync.baseline:{provider}:{repo}:{root}:{workspace}:graph")
    } else {
        format!("nexusdesk.cloudSync.baseline:{provider}:{repo}:global")
    };
    let baseline = serde_json::from_str(&setting(&baseline_key, None)?).unwrap_or(Value::Null);
    let merged = cloud_merge(channel.clone(), local.clone(), remote, baseline)?;
    document["workspaces"][workspace] = merged.clone();
    if snapshot["value"]["workspaces"] != document["workspaces"] {
        document["updatedAt"] = json!(chrono::Utc::now().timestamp_millis());
        cloud_write(
            provider.clone(),
            repo.clone(),
            branch.clone(),
            filename.into(),
            document,
            format!("同步{}分区", if graph { "图谱" } else { "逻辑" }),
            snapshot,
        )
        .await?;
    }
    let latest = if graph {
        serde_json::to_value(super::graph_cmds::get_graph_sync_data(
            root.clone(),
            state.clone(),
        )?)
        .map_err(|e| e.to_string())?
    } else {
        serde_json::to_value(super::fs_cmds::get_logical_sync_data(
            root.clone(),
            state.clone(),
        )?)
        .map_err(|e| e.to_string())?
    };
    // 用户在网络请求期间编辑了数据时，下一轮重试，不能覆盖最新修改或推进基线。
    if latest != local {
        return Ok(json!({"changedDuringSync":true,"data":latest}));
    }
    let mut applied = merged;
    applied["workspace"] = json!(workspace);
    let unchanged = if graph {
        keyed(&local, "categories", |value| {
            text(value, "name").to_lowercase()
        }) == keyed(&applied, "categories", |value| {
            text(value, "name").to_lowercase()
        }) && keyed(&local, "files", file_key) == keyed(&applied, "files", file_key)
    } else {
        strings(&local, "folders") == strings(&applied, "folders")
            && keyed(&local, "entries", entry_key) == keyed(&applied, "entries", entry_key)
    };
    if !unchanged && graph {
        super::graph_cmds::apply_graph_sync_data(
            root,
            serde_json::from_value(applied.clone()).map_err(|e| e.to_string())?,
            app,
            state,
        )?;
    } else if !unchanged {
        super::fs_cmds::apply_logical_sync_data(
            root,
            serde_json::from_value(applied.clone()).map_err(|e| e.to_string())?,
            app,
            state,
        )?;
    }
    setting(&baseline_key, Some(&applied.to_string()))?;
    if !legacy.is_null() {
        let latest = cloud_read(
            provider.clone(),
            repo.clone(),
            branch.clone(),
            "navhub.json".into(),
        )
        .await?;
        if latest["value"]["logicalPartitions"] == *legacy {
            let mut content = latest["value"].clone();
            content
                .as_object_mut()
                .ok_or("导航数据无效")?
                .remove("logicalPartitions");
            cloud_write(
                provider,
                repo,
                branch,
                "navhub.json".into(),
                content,
                "迁移逻辑分区至独立文件".into(),
                latest,
            )
            .await?;
        }
    }
    Ok(json!({"changedDuringSync":false,"data":applied}))
}

struct PathLike;
impl PathLike {
    fn absolute(path: &str) -> bool {
        path.starts_with(['/', '\\']) || path.as_bytes().get(1) == Some(&b':')
    }
}

fn setting(key: &str, value: Option<&str>) -> Result<String, String> {
    with_global_db(|conn| {
        if let Some(value) = value {
            conn.execute("INSERT INTO global_settings(key,value) VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, value]).map_err(|e| e.to_string())?;
            return Ok(value.into());
        }
        conn.query_row(
            "SELECT value FROM global_settings WHERE key=?1",
            [key],
            |row| row.get(0),
        )
        .optional()
        .map(|v| v.unwrap_or_default())
        .map_err(|e| e.to_string())
    })
}

fn base(provider: &str) -> Result<&'static str, String> {
    match provider {
        "github" => Ok("https://api.github.com"),
        "gitlab" => Ok("https://gitlab.com/api/v4"),
        "gitee" => Ok("https://gitee.com/api/v5"),
        _ => Err("不支持的同步平台".into()),
    }
}

fn credential_key(provider: &str) -> Result<String, String> {
    base(provider)?;
    Ok(format!("nexusdesk.navigation.{provider}Token"))
}

pub fn is_credential(key: &str) -> bool {
    ["github", "gitlab", "gitee"]
        .iter()
        .any(|provider| key == format!("nexusdesk.navigation.{provider}Token"))
}

#[tauri::command]
pub fn cloud_credentials() -> Result<Value, String> {
    let mut result = json!({});
    for provider in ["github", "gitlab", "gitee"] {
        result[provider] = json!(!setting(&credential_key(provider)?, None)?.trim().is_empty());
    }
    Ok(result)
}

fn client(provider: &str, token: &str) -> Result<reqwest::Client, String> {
    let mut headers = reqwest::header::HeaderMap::new();
    let (key, value) = match provider {
        "github" => ("authorization", format!("Bearer {token}")),
        "gitlab" => ("private-token", token.into()),
        _ => ("authorization", format!("token {token}")),
    };
    headers.insert(
        reqwest::header::HeaderName::from_static(key),
        value.parse().map_err(|_| "无效的同步凭据")?,
    );
    reqwest::Client::builder()
        .default_headers(headers)
        .user_agent("NexusDesk")
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())
}

async fn response(response: reqwest::Response) -> Result<Value, String> {
    let status = response.status();
    let mut response = response;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "读取云同步响应失败")? {
        if bytes.len() + chunk.len() > 20 * 1024 * 1024 {
            return Err("云同步数据超过 20 MB".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let value: Value =
        serde_json::from_slice(&bytes).map_err(|_| format!("云同步响应格式无效 ({status})"))?;
    if !status.is_success() {
        let message = value["message"].as_str().unwrap_or("云同步请求失败");
        if status.as_u16() == 409
            || status.as_u16() == 422 && message.to_lowercase().contains("sha")
        {
            return Err("云端版本已变化，请重新同步后重试。".into());
        }
        return Err(format!("{message} ({status})"));
    }
    Ok(value)
}

fn repository_url(provider: &str, repo: &str) -> Result<String, String> {
    let parts: Vec<_> = repo.split('/').collect();
    if parts.len() != 2
        || parts.iter().any(|part| {
            part.is_empty()
                || *part == "."
                || *part == ".."
                || !part
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
        })
    {
        return Err("仓库名称应为 owner/repository 格式".into());
    }
    Ok(if provider == "gitlab" {
        format!("{}/projects/{}", base(provider)?, repo.replace('/', "%2F"))
    } else {
        format!("{}/repos/{repo}", base(provider)?)
    })
}

fn private(provider: &str, value: &Value) -> Result<(), String> {
    if if provider == "gitlab" {
        value["visibility"] == "private"
    } else {
        value["private"] == true
    } {
        Ok(())
    } else {
        Err("导航云同步仅允许连接私有仓库，请将仓库设为私有后重试。".into())
    }
}

#[tauri::command]
pub async fn cloud_connect(
    provider: String,
    token: String,
    repo: String,
    create: bool,
) -> Result<Value, String> {
    let _guard = SYNC.lock().await;
    let key = credential_key(&provider)?;
    let token = if token.trim().is_empty() {
        setting(&key, None)?
    } else {
        token.trim().into()
    };
    if token.is_empty() {
        return Err("请输入同步 Token".into());
    }
    let client = client(&provider, &token)?;
    let user = response(
        client
            .get(format!("{}/user", base(&provider)?))
            .send()
            .await
            .map_err(|_| "连接同步平台失败")?,
    )
    .await?;
    let username = user["login"]
        .as_str()
        .or(user["username"].as_str())
        .ok_or("同步用户无效")?;
    let repo = if repo.trim().is_empty() {
        format!("{username}/nexus-data")
    } else if !repo.contains('/') {
        format!("{username}/{}", repo.trim())
    } else {
        repo.trim().into()
    };
    let url = repository_url(&provider, &repo)?;
    let result = client
        .get(&url)
        .send()
        .await
        .map_err(|_| "无法访问同步仓库")?;
    let repository = if result.status().as_u16() == 404 && create && provider == "github" {
        let repository = response(client.post(format!("{}/user/repos", base(&provider)?)).json(&json!({"name":repo.split('/').next_back(),"description":"NexusDesk 导航数据","private":true,"auto_init":true})).send().await.map_err(|_| "创建仓库失败")?).await?;
        let branch = repository["default_branch"].as_str().unwrap_or("main");
        for attempt in 0..6 {
            let ready = client
                .get(format!("{url}/git/ref/heads/{branch}"))
                .send()
                .await
                .map_err(|_| "检查仓库初始化失败")?;
            if ready.status().is_success() {
                break;
            }
            if attempt == 5 {
                return Err("仓库仍在初始化，请稍后重新连接".into());
            }
            tokio::time::sleep(Duration::from_millis(500 * (attempt + 1))).await;
        }
        repository
    } else {
        response(result).await?
    };
    private(&provider, &repository)?;
    setting(&key, Some(&token))?;
    let branch = repository["default_branch"]
        .as_str()
        .unwrap_or(if provider == "gitee" {
            "master"
        } else {
            "main"
        });
    Ok(json!({"user": username,"repo":repo,"branch":branch}))
}

fn file_url(provider: &str, repo: &str, name: &str) -> Result<String, String> {
    if ![
        "navhub.json",
        "logical-partitions.json",
        "graph-partitions.json",
    ]
    .contains(&name)
    {
        return Err("不支持的同步文件".into());
    }
    let repository = repository_url(provider, repo)?;
    Ok(if provider == "gitlab" {
        format!("{repository}/repository/files/{name}")
    } else {
        format!("{repository}/contents/{name}")
    })
}

async fn cloud_read(
    provider: String,
    repo: String,
    branch: String,
    name: String,
) -> Result<Value, String> {
    let client = client(&provider, &setting(&credential_key(&provider)?, None)?)?;
    let result = client
        .get(file_url(&provider, &repo, &name)?)
        .query(&[("ref", &branch)])
        .send()
        .await
        .map_err(|_| "读取云同步文件失败")?;
    if result.status().as_u16() == 404 {
        return Ok(json!({"value":null,"sha":null,"exists":false}));
    }
    let file = response(result).await?;
    let content = file["content"]
        .as_str()
        .ok_or("同步文件缺少内容，可能超过平台接口大小限制")?;
    let bytes = if content.is_empty() && provider == "github" {
        let mut download = client
            .get(file_url(&provider, &repo, &name)?)
            .query(&[("ref", &branch)])
            .header("Accept", "application/vnd.github.raw+json")
            .send()
            .await
            .map_err(|_| "下载云同步文件失败")?
            .error_for_status()
            .map_err(|_| "下载云同步文件失败")?;
        let mut bytes = Vec::new();
        while let Some(chunk) = download.chunk().await.map_err(|_| "下载云同步文件失败")? {
            if bytes.len() + chunk.len() > 20 * 1024 * 1024 {
                return Err("云同步数据超过 20 MB".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        bytes
    } else if provider == "gitlab" && file["encoding"] != "base64" {
        content.as_bytes().to_vec()
    } else {
        STANDARD
            .decode(content.split_whitespace().collect::<String>())
            .map_err(|_| "同步文件编码无效")?
    };
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| "云端文件格式无效")?;
    if !value.is_object() {
        return Err("云端文件格式无效".into());
    }
    Ok(
        json!({"value":value,"sha":file.get("sha").or(file.get("last_commit_id")).or(file.get("blob_id")),"exists":true}),
    )
}

async fn cloud_write(
    provider: String,
    repo: String,
    branch: String,
    name: String,
    content: Value,
    message: String,
    snapshot: Value,
) -> Result<Value, String> {
    // 同一进程共用提交锁；其他实例的并发修改由云端版本检查拦截。
    let _guard = WRITES.lock().await;
    let client = client(&provider, &setting(&credential_key(&provider)?, None)?)?;
    let repository = response(
        client
            .get(repository_url(&provider, &repo)?)
            .send()
            .await
            .map_err(|_| "验证仓库隐私设置失败")?,
    )
    .await?;
    private(&provider, &repository)?;
    let serialized = serde_json::to_string_pretty(&content).map_err(|e| e.to_string())?;
    if serialized.len() > 10 * 1024 * 1024 {
        return Err("同步文件超过 10 MB".into());
    }
    let exists = snapshot["exists"] == true;
    let mut body = if provider == "gitlab" {
        json!({"branch":branch,"commit_message":message,"content":serialized})
    } else {
        json!({"branch":branch,"message":message,"content":STANDARD.encode(serialized)})
    };
    if let Some(sha) = snapshot["sha"].as_str() {
        body[if provider == "gitlab" {
            "last_commit_id"
        } else {
            "sha"
        }] = json!(sha);
    }
    let method = if provider == "github" || exists {
        reqwest::Method::PUT
    } else {
        reqwest::Method::POST
    };
    let result = response(
        client
            .request(method, file_url(&provider, &repo, &name)?)
            .json(&body)
            .send()
            .await
            .map_err(|_| "保存云同步文件失败")?,
    )
    .await?;
    Ok(json!({"value":content,"sha":result["content"]["sha"],"exists":true}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_invalid_repository_and_file_targets() {
        for repo in ["../repo", "owner/../repo", "owner/repo?token=x", "owner/"] {
            assert!(repository_url("github", repo).is_err());
        }
        assert!(file_url("github", "owner/repo", "../auth.json").is_err());
        assert_eq!(
            repository_url("gitlab", "owner/repo").unwrap(),
            "https://gitlab.com/api/v4/projects/owner%2Frepo"
        );
        assert!(private("github", &json!({"private":false})).is_err());
        assert!(private("gitlab", &json!({"visibility":"public"})).is_err());
        assert!(private("gitee", &json!({"private":true})).is_ok());
    }

    #[test]
    fn logical_deletions_survive_stale_devices_and_explicit_recreation() {
        let old = json!({"folders":["notes"],"entries":[{"path":"C:/project/a.md","category":"notes","kind":"reference"}]});
        let empty = json!({"folders":[],"entries":[]});
        let deleted =
            cloud_merge("logical".into(), empty.clone(), old.clone(), old.clone()).unwrap();
        assert_eq!(deleted["deletedFolders"], json!(["notes"]));
        let stale =
            cloud_merge("logical".into(), old.clone(), deleted.clone(), old.clone()).unwrap();
        assert_eq!(stale["folders"], json!([]));
        assert_eq!(stale["entries"], json!([]));
        let recreated = cloud_merge("logical".into(), old, deleted, empty).unwrap();
        assert_eq!(recreated["folders"], json!(["notes"]));
        assert_eq!(recreated["entries"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn windows_entry_keys_and_legacy_tombstones_are_normalized() {
        assert_eq!(
            logical_path(r"\\?\UNC\Server\Share\A.md"),
            "//server/share/a.md"
        );
        let local = json!({"folders":["notes"],"entries":[{"path":"C:/PROJECT/A.md","category":"notes","kind":"reference"}]});
        let remote = json!({"folders":["notes"],"entries":[],"deletedEntries":[json!(["reference","c:\\project\\a.md","notes"]).to_string()]});
        let merged = cloud_merge("logical".into(), local, remote, Value::Null).unwrap();
        assert_eq!(merged["entries"], json!([]));
    }

    #[test]
    fn graph_preserves_remote_color_and_removes_orphaned_files() {
        let baseline = json!({"categories":[{"name":"Notes","color":"red"}],"files":[]});
        let remote = json!({"categories":[{"name":"Notes","color":"blue"}],"files":[{"category":"Missing","path":"a.md"}]});
        let result = cloud_merge("graph".into(), baseline.clone(), remote, baseline).unwrap();
        assert_eq!(result["categories"][0]["color"], "blue");
        assert_eq!(result["files"], json!([]));
        assert!(
            cloud_merge(
                "logical".into(),
                json!({"folders":[],"entries":[]}),
                json!({"folders":[]}),
                Value::Null
            )
            .is_err()
        );
    }

    #[test]
    fn navigation_merge_keeps_local_edits_and_deduplicates_urls() {
        let local = json!({"categories":[{"categoryId":"custom-user-sites","categoryName":"我的导航","sites":[{"id":"1","title":"本地","url":"https://EXAMPLE.com"}]}]});
        let remote = json!({"categories":[{"categoryId":"custom-user-sites","categoryName":"旧名称","sites":[{"id":"2","title":"远端","url":"https://example.com"},{"id":"3","title":"其他","url":"https://other.com"}]}]});
        let result = cloud_merge("navigation".into(), local, remote, Value::Null).unwrap();
        assert_eq!(
            result["categories"][0]["sites"].as_array().unwrap().len(),
            2
        );
        assert_eq!(result["categories"][0]["sites"][0]["title"], "本地");
    }
}
