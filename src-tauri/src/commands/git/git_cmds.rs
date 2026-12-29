use crate::{clone_service, core::git};
use serde::Deserialize;
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
};

fn clone_requests() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    static REQUESTS: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();
    REQUESTS.get_or_init(|| Mutex::new(HashMap::new()))
}

#[tauri::command]
pub fn cancel_git_clone(request_id: String) -> bool {
    let requests = clone_requests().lock().unwrap();
    if let Some(cancelled) = requests.get(&request_id) {
        cancelled.store(true, Ordering::Relaxed);
        return true;
    }
    false
}

#[tauri::command]
pub async fn is_git_installed() -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut command = std::process::Command::new("git");
        command.arg("--version");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        command.output().is_ok_and(|output| output.status.success())
    })
    .await
    .map_err(|error| error.to_string())
}

fn provider_host(provider: &str) -> Result<&'static str, String> {
    match provider {
        "github" => Ok("github.com"),
        "gitlab" => Ok("gitlab.com"),
        "gitee" => Ok("gitee.com"),
        _ => Err("不支持的 Git 平台".into()),
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitRepository {
    name: String,
    full_name: String,
    clone_url: String,
    private: bool,
}

fn parse_repository(provider: &str, value: &serde_json::Value) -> Option<GitRepository> {
    let field = |key: &str| value[key].as_str().unwrap_or_default().to_owned();
    let (full_name, mut clone_url, private) = if provider == "gitlab" {
        (
            field("path_with_namespace"),
            field("http_url_to_repo"),
            field("visibility") != "public",
        )
    } else {
        (
            field("full_name"),
            field("clone_url"),
            value["private"].as_bool().unwrap_or(false),
        )
    };
    if clone_url.is_empty() && provider == "gitee" {
        let html_url = field("html_url");
        if !html_url.is_empty() {
            clone_url = format!(
                "{}.git",
                html_url.trim_end_matches('/').trim_end_matches(".git")
            );
        }
    }
    if clone_url.is_empty() {
        return None;
    }
    Some(GitRepository {
        name: field("name"),
        full_name,
        clone_url,
        private,
    })
}

fn validate_clone_host(url: &str, provider: &str) -> Result<&'static str, String> {
    let host = provider_host(provider)?;
    let parsed = reqwest::Url::parse(url)
        .map_err(|_| "使用 Token 克隆时请输入 HTTPS 仓库地址".to_string())?;
    if parsed.scheme() != "https"
        || parsed.host_str() != Some(host)
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err("仓库地址必须是所选平台的 HTTPS 地址".into());
    }
    Ok(host)
}

#[tauri::command]
pub async fn list_git_repositories(
    provider: String,
    token: String,
) -> Result<Vec<GitRepository>, String> {
    provider_host(&provider)?;
    let token = token.trim();
    if token.is_empty() {
        return Err("请输入访问 Token".into());
    }
    let client = reqwest::Client::builder()
        .user_agent("NexusDesk")
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|_| "无法创建网络连接".to_string())?;
    let endpoint = match provider.as_str() {
        "github" => "https://api.github.com/user/repos?affiliation=owner&sort=updated",
        "gitlab" => "https://gitlab.com/api/v4/projects?owned=true&order_by=last_activity_at",
        _ => "https://gitee.com/api/v5/user/repos?type=owner&sort=updated",
    };
    let mut repositories = Vec::new();
    let mut page = 1usize;
    loop {
        let mut request = client.get(format!("{endpoint}&per_page=100&page={page}"));
        request = if provider == "gitlab" {
            request.header("PRIVATE-TOKEN", token)
        } else if provider == "gitee" {
            request.query(&[("access_token", token)])
        } else {
            request.bearer_auth(token)
        };
        let response = request
            .send()
            .await
            .map_err(|_| "获取项目失败，请检查网络连接".to_string())?;
        if !response.status().is_success() {
            return Err(match response.status().as_u16() {
                401 => "Token 无效或已过期".into(),
                403 => "Token 权限不足或请求过于频繁".into(),
                status => format!("获取项目失败（HTTP {status}）"),
            });
        }
        let values: Vec<serde_json::Value> = response
            .json()
            .await
            .map_err(|_| "项目列表格式无效".to_string())?;
        let count = values.len();
        repositories.extend(
            values
                .iter()
                .filter_map(|value| parse_repository(&provider, value)),
        );
        if count < 100 {
            break;
        }
        page += 1;
    }
    Ok(repositories)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitSettingsInput {
    pub remote: String,
    pub token: String,
}
#[tauri::command]
pub async fn get_git_settings(repo_path: String) -> Result<git::GitSettings, String> {
    tauri::async_runtime::spawn_blocking(move || git::get_settings(&repo_path))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn save_git_settings(
    repo_path: String,
    settings: GitSettingsInput,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        git::save_settings(&repo_path, &settings.remote, "oauth2", &settings.token)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn clone_git_repository(
    request_id: String,
    url: String,
    target_path: String,
    token: Option<String>,
    provider: Option<String>,
) -> Result<(), String> {
    let cancelled = {
        let mut requests = clone_requests().lock().unwrap();
        if requests.contains_key(&request_id) {
            return Err("克隆请求已存在".into());
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        requests.insert(request_id.clone(), cancelled.clone());
        cancelled
    };
    tauri::async_runtime::spawn_blocking(move || {
        let request = CloneRequestGuard(Some(request_id));
        let url = url.trim();
        if url.is_empty() {
            return Err("请输入 Git 仓库链接".to_string());
        }
        let target = std::path::Path::new(&target_path);
        if !target.parent().is_some_and(std::path::Path::is_dir) {
            return Err("本地保存位置不存在".to_string());
        }
        if target.exists() {
            return Err("目标目录已存在，请更换项目名称".to_string());
        }
        let token = token.as_deref().unwrap_or_default().trim();
        let host = if token.is_empty() {
            None
        } else {
            Some(validate_clone_host(url, provider.as_deref().unwrap_or("github"))?.to_string())
        };
        std::fs::create_dir(target).map_err(|error| format!("无法创建目标目录：{error}"))?;
        let result = clone_service::run(
            &clone_service::CloneInput {
                url: url.to_string(),
                target_path: target_path.clone(),
                token: token.to_string(),
                host,
            },
            &cancelled,
        );
        if request.finish() {
            std::fs::remove_dir_all(target)
                .map_err(|error| format!("克隆已取消，但清理目标目录失败：{error}"))?;
            return Err("克隆已取消".into());
        }
        if let Err(error) = result {
            std::fs::remove_dir_all(target)
                .map_err(|cleanup| format!("{error}；清理目标目录失败：{cleanup}"))?;
            return Err(error);
        }
        if !token.is_empty() {
            git::save_settings(&target_path, "", "oauth2", token)
                .map_err(|_| "仓库已克隆，但 Token 保存失败，请打开项目后重新配置".to_string())?;
        }
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
}

struct CloneRequestGuard(Option<String>);

impl CloneRequestGuard {
    fn finish(mut self) -> bool {
        let request_id = self.0.take().unwrap();
        // 与取消操作共用锁，让请求结束和最后一次取消检查保持原子性。
        clone_requests()
            .lock()
            .unwrap()
            .remove(&request_id)
            .is_some_and(|cancelled| cancelled.load(Ordering::Relaxed))
    }
}

impl Drop for CloneRequestGuard {
    fn drop(&mut self) {
        if let Some(request_id) = &self.0 {
            clone_requests().lock().unwrap().remove(request_id);
        }
    }
}

#[tauri::command]
pub async fn init_git_repository(repo_path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || git::init_repository(&repo_path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn is_git_repository(repo_path: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || git::is_repository(&repo_path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_git_directory(repo_path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || git::repository_git_dir(&repo_path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_git_worktree_file_path(repo_path: String, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || git::worktree_file_path(&repo_path, &path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn push_git_repository(repo_path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || git::push(&repo_path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn pull_git_repository(repo_path: String) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || git::pull(&repo_path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fetch_git_repository(repo_path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || git::fetch(&repo_path))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn get_git_behind_count(repo_path: String) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || git::behind_count(&repo_path))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn resolve_git_conflict(repo_path: String, path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || git::mark_conflict_resolved(&repo_path, &path))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn get_git_conflict_versions(
    repo_path: String,
    path: String,
) -> Result<(String, String, String), String> {
    tauri::async_runtime::spawn_blocking(move || git::conflict_versions(&repo_path, &path))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn finish_git_merge(repo_path: String, message: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || git::finish_merge(&repo_path, &message))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn abort_git_merge(repo_path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || git::abort_merge(&repo_path))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn undo_git_commit(repo_path: String, commit_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || git::undo_commit(&repo_path, &commit_id))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn undo_pushed_git_commit(repo_path: String, commit_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || git::undo_pushed_commit(&repo_path, &commit_id))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn restore_pushed_git_commit(repo_path: String, base_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || git::restore_pushed_commit(&repo_path, &base_id))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn get_git_status_snapshot(repo_path: String) -> Result<git::StatusSnapshot, String> {
    let started = std::time::Instant::now();
    let result = tauri::async_runtime::spawn_blocking(move || git::status_snapshot(&repo_path))
        .await
        .map_err(|e| e.to_string())?;
    log::info!(target: "git", "status snapshot complete elapsed_ms={} files={} tree={} error={:?}", started.elapsed().as_millis(), result.as_ref().map(|snapshot| snapshot.files.len()).unwrap_or(0), result.as_ref().map(|snapshot| snapshot.tree.len()).unwrap_or(0), result.as_ref().err());
    result
}

#[tauri::command]
pub async fn get_git_staged_stats(repo_path: String) -> Result<git::StagedStats, String> {
    tauri::async_runtime::spawn_blocking(move || git::staged_stats(&repo_path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_git_image_diff(
    repo_path: String,
    path: String,
    mode: git::DiffMode,
    commit_id: Option<String>,
) -> Result<(Option<Vec<u8>>, Option<Vec<u8>>), String> {
    tauri::async_runtime::spawn_blocking(move || {
        git::image_diff(&repo_path, &path, mode, commit_id.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn stage_git_file(repo_path: String, path: String, staged: bool) -> Result<(), String> {
    stage_git_files(repo_path, vec![path], staged, None).await
}
#[tauri::command]
pub async fn stage_git_files(
    repo_path: String,
    paths: Vec<String>,
    staged: bool,
    unstage_paths: Option<Vec<String>>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let started = std::time::Instant::now();
        let unstage = unstage_paths.unwrap_or_default();
        let count = paths.len() + unstage.len();
        let result = if staged {
            git::update_index(&repo_path, &paths, &unstage)
        } else {
            git::stage_many(&repo_path, &paths, false)
        };
        log::info!(target: "git", "index update elapsed_ms={} files={} success={}", started.elapsed().as_millis(), count, result.is_ok());
        result
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn commit_git(repo_path: String, message: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || git::commit(&repo_path, &message))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn get_git_log(repo_path: String, limit: usize) -> Result<Vec<git::LogEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || git::log(&repo_path, limit))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn get_git_path_history(path: String, limit: usize) -> Result<git::PathHistory, String> {
    tauri::async_runtime::spawn_blocking(move || git::path_history(&path, limit))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn get_git_diff(
    repo_path: String,
    path: String,
    mode: git::DiffMode,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || git::diff(&repo_path, &path, mode))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn get_git_revision_files(
    repo_path: String,
    commit_id: String,
) -> Result<Vec<git::RevisionFile>, String> {
    tauri::async_runtime::spawn_blocking(move || git::revision_files(&repo_path, &commit_id))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn get_git_revision_changes(
    repo_path: String,
    commit_id: String,
) -> Result<Vec<git::RevisionChange>, String> {
    tauri::async_runtime::spawn_blocking(move || git::revision_changes(&repo_path, &commit_id))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn get_git_revision_diff(
    repo_path: String,
    commit_id: String,
    path: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || git::revision_diff(&repo_path, &commit_id, &path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_git_revision_text(
    repo_path: String,
    commit_id: String,
    path: String,
    encoding: Option<crate::core::text_file::TextEncoding>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        git::revision_text(&repo_path, &commit_id, &path, encoding)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn revert_git_file(repo_path: String, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || git::revert_files(&repo_path, &[path]))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn revert_git_files(repo_path: String, paths: Vec<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || git::revert_files(&repo_path, &paths))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn undo_git_revert(repo_path: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || git::undo_revert(&repo_path))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn undo_git_revert_record(
    repo_path: String,
    record_id: String,
) -> Result<git::RevertRedo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        git::undo_revert_record_with_redo(&repo_path, &record_id)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn redo_git_revert(repo_path: String, redo: git::RevertRedo) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || git::redo_revert(&repo_path, &redo))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn ignore_git_file(repo_path: String, path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || git::ignore_file(&repo_path, &path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn analyze_git_patch(patch: String) -> Result<git::diff_model::Model, String> {
    tauri::async_runtime::spawn_blocking(move || git::diff_model::analyze(&patch))
        .await
        .map_err(|e| e.to_string())
}
#[tauri::command]
pub async fn compare_text_model(
    left: String,
    right: String,
) -> Result<git::diff_model::Model, String> {
    tauri::async_runtime::spawn_blocking(move || git::diff_model::compare(&left, &right))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn get_git_comparison_snapshot(
    repo_path: String,
    path: String,
    mode: git::DiffMode,
) -> Result<git::diff_model::ComparisonSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        git::diff_model::comparison_snapshot(&repo_path, &path, mode)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn find_git_text_diff(
    repo_path: String,
    paths: Vec<String>,
    mode: git::DiffMode,
    commit_id: Option<String>,
) -> Result<Option<(String, String)>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        for path in paths {
            let patch = match &commit_id {
                Some(id) => git::revision_diff(&repo_path, id, &path)?,
                None => git::diff(&repo_path, &path, mode)?,
            };
            let model = git::diff_model::analyze(&patch);
            if !model.binary && !model.changes.is_empty() {
                return Ok(Some((path, patch)));
            }
        }
        Ok(None)
    })
    .await
    .map_err(|e| e.to_string())?
}
