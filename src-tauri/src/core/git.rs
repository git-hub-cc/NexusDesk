use base64::Engine;
use git2::{
    Cred, CredentialType, DiffOptions, ErrorCode, PushOptions, RemoteCallbacks, Repository, Sort,
    Status, StatusOptions,
};
use serde::Serialize;
use std::path::{Component, Path};
pub mod diff_model;
mod revert_history;
pub use revert_history::{revert_files, undo_revert};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStatus {
    pub path: String,
    pub worktree_path: String,
    pub staged: bool,
    pub unstaged: bool,
    pub conflict: bool,
    pub status: String,
    pub additions: usize,
    pub deletions: usize,
    pub binary: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    pub id: String,
    pub parents: Vec<String>,
    pub message: String,
    pub author: String,
    pub time: i64,
    pub refs: Vec<String>,
    pub pushed: bool,
    pub recovery_patch: bool,
    #[serde(rename = "isHead")]
    pub is_head: bool,
}
fn open(path: &str) -> Result<Repository, String> {
    Repository::discover(path).map_err(|e| e.to_string())
}
pub fn is_repository(path: &str) -> Result<bool, String> {
    match Repository::discover(path) {
        Ok(_) => Ok(true),
        Err(error) if error.code() == ErrorCode::NotFound => Ok(false),
        Err(error) => Err(error.to_string()),
    }
}
pub fn repository_git_dir(path: &str) -> Result<String, String> {
    let repo = open(path)?;
    Ok(repo.path().to_string_lossy().into_owned())
}

pub fn worktree_file_path(repo_path: &str, path: &str) -> Result<String, String> {
    valid_path(path)?;
    let repo = open(repo_path)?;
    let workdir = repo.workdir().ok_or("Bare repository")?;
    Ok(workdir.join(path).to_string_lossy().into_owned())
}
pub fn init_repository(path: &str) -> Result<(), String> {
    if Repository::discover(path).is_ok() {
        return Err("该目录已经是 Git 仓库".into());
    }
    Repository::init(path)
        .map(|_| ())
        .map_err(|e| e.to_string())
}
fn valid_path(path: &str) -> Result<(), String> {
    if path.is_empty()
        || path.contains('\\')
        || !Path::new(path)
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
        || path.split('/').any(|p| p.eq_ignore_ascii_case(".git"))
    {
        return Err("Invalid repository-relative file path".into());
    }
    Ok(())
}
fn head_tree(repo: &Repository) -> Result<Option<git2::Tree<'_>>, String> {
    match repo.head() {
        Ok(head) => head.peel_to_tree().map(Some).map_err(|e| e.to_string()),
        Err(e) if matches!(e.code(), ErrorCode::UnbornBranch | ErrorCode::NotFound) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitSettings {
    pub remote: String,
    pub token: String,
}
fn token_path(repo: &Repository) -> Result<std::path::PathBuf, String> {
    let base = dirs::config_dir().ok_or("无法定位应用配置目录")?;
    let identity = repo.workdir().unwrap_or(repo.path()).to_string_lossy();
    let hash = format!(
        "{:x}",
        identity
            .bytes()
            .fold(2166136261u32, |hash, byte| (hash ^ byte as u32)
                .wrapping_mul(16777619))
    );
    Ok(base.join("NexusDesk").join("git-credentials").join(hash))
}
fn load_credentials(repo: &Repository) -> Result<(String, String), String> {
    let path = token_path(repo)?;
    let key = format!(
        "git-credentials:{}",
        path.file_name().unwrap().to_string_lossy()
    );
    if let Some(raw) = super::db::read_global_value(&key)? {
        return serde_json::from_str(&raw)
            .map_err(|_| "已保存的 Git 凭据格式无效，请重新保存 Token".into());
    }
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Default::default()),
        Err(_) => return Err("无法读取已保存的 Git Token，请在版本控制设置中重新保存".into()),
    };
    let credentials = serde_json::from_str(&raw)
        .map_err(|_| "已保存的 Git 凭据格式无效，请重新保存 Token".to_string())?;
    super::db::write_global_value(&key, &raw)?;
    Ok(credentials)
}
pub fn get_settings(repo_path: &str) -> Result<GitSettings, String> {
    let repo = open(repo_path)?;
    let remote = repo
        .find_remote("origin")
        .ok()
        .and_then(|remote| remote.url().map(str::to_owned))
        .unwrap_or_default();
    let (_, token) = load_credentials(&repo)?;
    Ok(GitSettings { remote, token })
}
pub fn save_settings(
    repo_path: &str,
    remote_url: &str,
    username: &str,
    token: &str,
) -> Result<(), String> {
    let repo = open(repo_path)?;
    let remote_url = remote_url.trim();
    if !remote_url.is_empty() && !remote_url.contains("://") && !remote_url.contains('@') {
        return Err("远程地址格式无效".into());
    }
    if !remote_url.is_empty() {
        if repo.find_remote("origin").is_ok() {
            repo.remote_set_url("origin", remote_url)
                .map_err(|e| e.to_string())?;
        } else {
            repo.remote("origin", remote_url)
                .map_err(|e| e.to_string())?;
        }
    }
    let path = token_path(&repo)?;
    if !token.is_empty() {
        let data = serde_json::to_string(&(username, token)).map_err(|e| e.to_string())?;
        let key = format!(
            "git-credentials:{}",
            path.file_name().unwrap().to_string_lossy()
        );
        super::db::write_global_value(&key, &data)?;
    }
    Ok(())
}
#[derive(Serialize)]
pub struct TreeStatus {
    pub path: String,
    pub status: String,
}

#[derive(Serialize, Default)]
pub struct StatusSnapshot {
    pub files: Vec<FileStatus>,
    pub tree: Vec<TreeStatus>,
}

pub fn status_snapshot(repo_path: &str) -> Result<StatusSnapshot, String> {
    let repo = match Repository::discover(repo_path) {
        Ok(repo) => repo,
        Err(error) if error.code() == ErrorCode::NotFound => return Ok(StatusSnapshot::default()),
        Err(error) => return Err(error.to_string()),
    };
    let workdir = repo.workdir().ok_or("Bare repository")?;
    let mut opts = StatusOptions::new();
    opts.include_unmodified(true)
        .include_untracked(true)
        .include_ignored(true)
        .recurse_untracked_dirs(true)
        .recurse_ignored_dirs(false)
        .renames_head_to_index(false)
        .renames_index_to_workdir(false)
        .update_index(true);
    let statuses = repo.statuses(Some(&mut opts)).map_err(|e| e.to_string())?;
    let mut snapshot = StatusSnapshot::default();
    for entry in statuses.iter() {
        let Some(path) = entry.path() else {
            continue;
        };
        let s = entry.status();
        if !s.is_empty() && !s.is_ignored() {
            snapshot.files.push(FileStatus {
                path: path.into(),
                worktree_path: workdir.join(path).to_string_lossy().replace('\\', "/"),
                staged: s.intersects(
                    Status::INDEX_NEW
                        | Status::INDEX_MODIFIED
                        | Status::INDEX_DELETED
                        | Status::INDEX_TYPECHANGE
                        | Status::INDEX_RENAMED,
                ),
                unstaged: s.intersects(
                    Status::WT_NEW
                        | Status::WT_MODIFIED
                        | Status::WT_DELETED
                        | Status::WT_TYPECHANGE
                        | Status::WT_RENAMED,
                ),
                conflict: s.is_conflicted(),
                status: if s.is_conflicted() {
                    "冲突"
                } else if s.intersects(Status::WT_DELETED | Status::INDEX_DELETED) {
                    "删除"
                } else if s.intersects(Status::WT_NEW | Status::INDEX_NEW) {
                    "新增"
                } else {
                    "修改"
                }
                .into(),
                additions: 0,
                deletions: 0,
                binary: false,
            });
        }
        let tree_entry = {
            let status = if s.is_conflicted() {
                "conflict"
            } else if s.is_ignored() {
                "ignored"
            } else if s.intersects(Status::INDEX_DELETED | Status::WT_DELETED) {
                "deleted"
            } else if s.contains(Status::INDEX_NEW) {
                "added"
            } else if s.contains(Status::WT_NEW) {
                "untracked"
            } else if s.is_empty() {
                "clean"
            } else {
                "modified"
            };
            TreeStatus {
                path: workdir.join(path).to_string_lossy().replace('\\', "/"),
                status: status.into(),
            }
        };
        snapshot.tree.push(tree_entry);
    }
    if snapshot.files.iter().any(|file| file.staged) {
        let tree = head_tree(&repo)?;
        let diff = repo
            .diff_tree_to_index(tree.as_ref(), None, None)
            .map_err(|error| error.to_string())?;
        let mut counts = std::collections::HashMap::new();
        for (index, delta) in diff.deltas().enumerate() {
            let path = delta.new_file().path().or_else(|| delta.old_file().path());
            let Some(path) = path.and_then(Path::to_str) else {
                continue;
            };
            let patch = git2::Patch::from_diff(&diff, index).map_err(|error| error.to_string())?;
            let (additions, deletions, binary) = if let Some(patch) = patch {
                let (_, additions, deletions) =
                    patch.line_stats().map_err(|error| error.to_string())?;
                (additions, deletions, patch.delta().flags().is_binary())
            } else {
                (
                    0,
                    0,
                    diff.get_delta(index)
                        .is_some_and(|delta| delta.flags().is_binary()),
                )
            };
            counts.insert(path.to_owned(), (additions, deletions, binary));
        }
        for file in &mut snapshot.files {
            if let Some(&(additions, deletions, binary)) = counts.get(&file.path) {
                file.additions = additions;
                file.deletions = deletions;
                file.binary = binary;
            }
        }
    }
    Ok(snapshot)
}

pub fn get_status(repo_path: &str) -> Result<Vec<FileStatus>, String> {
    Ok(status_snapshot(repo_path)?.files)
}

pub fn tree_status(repo_path: &str) -> Result<Vec<TreeStatus>, String> {
    Ok(status_snapshot(repo_path)?.tree)
}

pub fn stage(repo_path: &str, path: &str, staged: bool) -> Result<(), String> {
    stage_many(repo_path, &[path.to_owned()], staged)
}

pub fn stage_many(repo_path: &str, paths: &[String], staged: bool) -> Result<(), String> {
    let paths: std::collections::BTreeSet<&str> = paths.iter().map(String::as_str).collect();
    for path in &paths {
        valid_path(path)?;
    }
    if paths.is_empty() {
        return Ok(());
    }
    let repo = open(repo_path)?;
    let mut index = repo.index().map_err(|e| e.to_string())?;
    // 写入前校验所有路径，避免校验失败留下部分暂存结果。
    for path in &paths {
        let status = match repo.status_file(Path::new(path)) {
            Ok(status) => status,
            Err(error) if !staged && error.code() == ErrorCode::NotFound => Status::CURRENT,
            Err(error) => return Err(error.to_string()),
        };
        if status.is_conflicted() {
            return Err(format!("请先解决文件冲突：{path}"));
        }
        if staged
            && index.get_path(Path::new(path), 0).is_none()
            && repo
                .status_should_ignore(Path::new(path))
                .map_err(|e| e.to_string())?
        {
            return Err(format!("此文件已被 Git 忽略，不能暂存：{path}"));
        }
    }
    if !staged {
        let mut original = git2::Index::new().map_err(|e| e.to_string())?;
        if let Some(tree) = head_tree(&repo)? {
            original.read_tree(&tree).map_err(|e| e.to_string())?;
        }
        // 按完整路径恢复索引，避免方括号等字符被解释为匹配模式。
        for path in paths {
            if let Some(entry) = original.get_path(Path::new(path), 0) {
                index.add(&entry).map_err(|e| e.to_string())?;
            } else {
                match index.remove_path(Path::new(path)) {
                    Ok(()) => (),
                    Err(e) if e.code() == ErrorCode::NotFound => (),
                    Err(e) => return Err(e.to_string()),
                }
            }
        }
        return index.write().map_err(|e| e.to_string());
    }
    let workdir = repo.workdir().ok_or("Bare repository")?;
    for path in paths {
        if workdir.join(path).symlink_metadata().is_ok() {
            index.add_path(Path::new(path)).map_err(|e| e.to_string())?;
        } else {
            index
                .remove_path(Path::new(path))
                .map_err(|e| e.to_string())?;
        }
    }
    index.write().map_err(|e| e.to_string())
}
pub fn commit(repo_path: &str, message: &str) -> Result<String, String> {
    if message.trim().is_empty() {
        return Err("提交说明不能为空".into());
    }
    let repo = open(repo_path)?;
    if repo.state() == git2::RepositoryState::Merge {
        return finish_merge(repo_path, message);
    }
    if repo.state() != git2::RepositoryState::Clean {
        return Err("请先通过 Git 完成当前合并或变基操作".into());
    }
    let mut index = repo.index().map_err(|e| e.to_string())?;
    if index.has_conflicts() {
        return Err("请先解决冲突".into());
    }
    let tree_id = index.write_tree().map_err(|e| e.to_string())?;
    let tree = repo.find_tree(tree_id).map_err(|e| e.to_string())?;
    let parent_tree = head_tree(&repo)?;
    if parent_tree
        .as_ref()
        .map(|t| t.id() == tree_id)
        .unwrap_or(tree.is_empty())
    {
        return Err("没有已暂存的更改".into());
    }
    let signature = repo
        .signature()
        .map_err(|_| "请先配置 Git user.name 和 user.email".to_string())?;
    let parent = match repo.head() {
        Ok(h) => Some(h.peel_to_commit().map_err(|e| e.to_string())?),
        Err(e) if matches!(e.code(), ErrorCode::UnbornBranch | ErrorCode::NotFound) => None,
        Err(e) => return Err(e.to_string()),
    };
    let parents: Vec<_> = parent.iter().collect();
    repo.commit(
        Some("HEAD"),
        &signature,
        &signature,
        message.trim(),
        &tree,
        &parents,
    )
    .map(|id| id.to_string())
    .map_err(|e| e.to_string())
}
pub fn push(repo_path: &str) -> Result<(), String> {
    push_ref(repo_path, false)
}

pub fn behind_count(repo_path: &str) -> Result<usize, String> {
    let repo = open(repo_path)?;
    let head = match repo.head() {
        Ok(head) if head.is_branch() => head,
        _ => return Ok(0),
    };
    let branch = head.shorthand().ok_or("无法读取当前分支")?;
    let config = repo.config().map_err(|e| e.to_string())?;
    let remote = config
        .get_string(&format!("branch.{branch}.remote"))
        .unwrap_or_else(|_| "origin".into());
    let merge = match config.get_string(&format!("branch.{branch}.merge")) {
        Ok(merge) => merge,
        Err(_) => return Ok(0),
    };
    let remote_branch = merge.rsplit('/').next().unwrap_or(&merge);
    let remote_oid = match repo.refname_to_id(&format!("refs/remotes/{remote}/{remote_branch}")) {
        Ok(id) => id,
        Err(_) => return Ok(0),
    };
    let local_oid = head.target().ok_or("无法读取当前提交")?;
    repo.graph_ahead_behind(local_oid, remote_oid)
        .map(|(_, behind)| behind)
        .map_err(|e| e.to_string())
}

pub fn fetch(repo_path: &str) -> Result<(), String> {
    let repo = open(repo_path)?;
    let head = repo.head().map_err(|e| e.to_string())?;
    let branch = head.shorthand().ok_or("无法读取当前分支")?;
    let config = repo.config().map_err(|e| e.to_string())?;
    let remote_name = config
        .get_string(&format!("branch.{branch}.remote"))
        .unwrap_or_else(|_| "origin".into());
    let remote_ref = config
        .get_string(&format!("branch.{branch}.merge"))
        .map_err(|_| "当前分支没有配置上游远程分支".to_string())?;
    let mut remote = repo.find_remote(&remote_name).map_err(|e| e.to_string())?;
    let (username, token) = load_credentials(&repo)?;
    let mut callbacks = RemoteCallbacks::new();
    callbacks.credentials(move |url, user, allowed| {
        if allowed.contains(CredentialType::USER_PASS_PLAINTEXT) {
            push_https_credentials(&config, url, user, &username, &token)
        } else if allowed.contains(CredentialType::USERNAME) {
            Cred::username(user.unwrap_or("git"))
        } else if allowed.contains(CredentialType::SSH_KEY) {
            Cred::ssh_key_from_agent(user.unwrap_or("git"))
        } else {
            Cred::default()
        }
    });
    let mut options = git2::FetchOptions::new();
    options.remote_callbacks(callbacks);
    remote
        .fetch(&[&remote_ref], Some(&mut options), None)
        .map_err(|e| e.to_string())
}

pub fn pull(repo_path: &str) -> Result<usize, String> {
    let repo = open(repo_path)?;
    if repo.state() != git2::RepositoryState::Clean || !get_status(repo_path)?.is_empty() {
        return Err("拉取前请先提交或暂存工作区更改".into());
    }
    let head = repo.head().map_err(|e| e.to_string())?;
    let branch = head.shorthand().ok_or("当前 HEAD 不是本地分支")?;
    let config = repo.config().map_err(|e| e.to_string())?;
    let remote_name = config
        .get_string(&format!("branch.{branch}.remote"))
        .unwrap_or_else(|_| "origin".into());
    let remote_ref = config
        .get_string(&format!("branch.{branch}.merge"))
        .map_err(|_| "当前分支没有配置上游远程分支".to_string())?;
    let mut remote = repo.find_remote(&remote_name).map_err(|e| e.to_string())?;
    let (username, token) = load_credentials(&repo)?;
    let mut callbacks = RemoteCallbacks::new();
    callbacks.credentials(move |url, user, allowed| {
        if allowed.contains(CredentialType::USER_PASS_PLAINTEXT) {
            push_https_credentials(&config, url, user, &username, &token)
        } else if allowed.contains(CredentialType::USERNAME) {
            Cred::username(user.unwrap_or("git"))
        } else if allowed.contains(CredentialType::SSH_KEY) {
            Cred::ssh_key_from_agent(user.unwrap_or("git"))
        } else {
            Cred::default()
        }
    });
    let mut options = git2::FetchOptions::new();
    options.remote_callbacks(callbacks);
    remote
        .fetch(&[&remote_ref], Some(&mut options), None)
        .map_err(|e| e.to_string())?;
    let remote_oid = repo
        .refname_to_id(&format!(
            "refs/remotes/{remote_name}/{}",
            remote_ref.rsplit('/').next().unwrap_or(&remote_ref)
        ))
        .map_err(|e| e.to_string())?;
    let local_oid = head.target().ok_or("无法读取当前分支提交")?;
    let (ahead, behind) = repo
        .graph_ahead_behind(local_oid, remote_oid)
        .map_err(|e| e.to_string())?;
    if behind == 0 {
        return Ok(0);
    }
    let annotated = repo
        .find_annotated_commit(remote_oid)
        .map_err(|e| e.to_string())?;
    let analysis = repo
        .merge_analysis(&[&annotated])
        .map_err(|e| e.to_string())?;
    if analysis.0.is_fast_forward() {
        let mut reference = repo
            .find_reference(head.name().ok_or("无法读取分支引用")?)
            .map_err(|e| e.to_string())?;
        reference
            .set_target(remote_oid, "pull fast-forward")
            .map_err(|e| e.to_string())?;
        repo.checkout_head(Some(git2::build::CheckoutBuilder::new().safe()))
            .map_err(|e| e.to_string())?;
        return Ok(behind);
    }
    if ahead > 0 {
        repo.merge(&[&annotated], None, None)
            .map_err(|e| e.to_string())?;
        if repo.index().map_err(|e| e.to_string())?.has_conflicts() {
            return Ok(behind);
        }
        let mut index = repo.index().map_err(|e| e.to_string())?;
        let tree_id = index.write_tree().map_err(|e| e.to_string())?;
        let tree = repo.find_tree(tree_id).map_err(|e| e.to_string())?;
        let ours = repo.find_commit(local_oid).map_err(|e| e.to_string())?;
        let theirs = repo.find_commit(remote_oid).map_err(|e| e.to_string())?;
        let signature = repo.signature().map_err(|e| e.to_string())?;
        repo.commit(
            Some("HEAD"),
            &signature,
            &signature,
            "Merge remote changes",
            &tree,
            &[&ours, &theirs],
        )
        .map_err(|e| e.to_string())?;
        repo.cleanup_state().map_err(|e| e.to_string())?;
        return Ok(behind);
    }
    Err("无法快进或合并远程分支".into())
}

pub fn mark_conflict_resolved(repo_path: &str, path: &str) -> Result<(), String> {
    valid_path(path)?;
    let repo = open(repo_path)?;
    let mut index = repo.index().map_err(|e| e.to_string())?;
    if !index.has_conflicts()
        || repo
            .status_file(Path::new(path))
            .map_err(|e| e.to_string())?
            .is_conflicted()
            == false
    {
        return Err("所选文件当前没有待解决的冲突".into());
    }
    let workdir = repo.workdir().ok_or("Bare repository")?;
    let absolute = workdir.join(path);
    if !absolute.is_file() {
        return Err("工作区文件不存在；请先在文件管理器中处理删除冲突".into());
    }
    index.add_path(Path::new(path)).map_err(|e| e.to_string())?;
    index.write().map_err(|e| e.to_string())
}

pub fn conflict_versions(repo_path: &str, path: &str) -> Result<(String, String, String), String> {
    valid_path(path)?;
    let repo = open(repo_path)?;
    let index = repo.index().map_err(|e| e.to_string())?;
    let conflicts = index.conflicts().map_err(|e| e.to_string())?;
    for conflict in conflicts {
        let conflict = conflict.map_err(|e| e.to_string())?;
        let matches = |entry: &Option<git2::IndexEntry>| {
            entry
                .as_ref()
                .is_some_and(|e| std::str::from_utf8(&e.path).ok() == Some(path))
        };
        if matches(&conflict.our) || matches(&conflict.their) || matches(&conflict.ancestor) {
            let read = |entry: &Option<git2::IndexEntry>| -> Result<String, String> {
                let Some(entry) = entry.as_ref() else {
                    return Ok(String::new());
                };
                let blob = repo.find_blob(entry.id).map_err(|e| e.to_string())?;
                std::str::from_utf8(blob.content())
                    .map(|s| s.replace("\r\n", "\n"))
                    .map_err(|_| "冲突文件不是 UTF-8 文本".into())
            };
            return Ok((
                read(&conflict.our)?,
                read(&conflict.their)?,
                read(&conflict.ancestor)?,
            ));
        }
    }
    Err("未找到该文件的双方冲突版本".into())
}

pub fn finish_merge(repo_path: &str, message: &str) -> Result<String, String> {
    let repo = open(repo_path)?;
    if repo.state() != git2::RepositoryState::Merge {
        return Err("当前没有待完成的合并".into());
    }
    let mut index = repo.index().map_err(|e| e.to_string())?;
    if index.has_conflicts() {
        return Err("仍有冲突文件尚未解决".into());
    }
    let tree_id = index.write_tree().map_err(|e| e.to_string())?;
    let tree = repo.find_tree(tree_id).map_err(|e| e.to_string())?;
    let head = repo
        .head()
        .map_err(|e| e.to_string())?
        .peel_to_commit()
        .map_err(|e| e.to_string())?;
    let merge_head = repo
        .find_reference("MERGE_HEAD")
        .map_err(|e| e.to_string())?
        .peel_to_commit()
        .map_err(|e| e.to_string())?;
    let signature = repo
        .signature()
        .map_err(|_| "请先配置 Git user.name 和 user.email".to_string())?;
    let id = repo
        .commit(
            Some("HEAD"),
            &signature,
            &signature,
            if message.trim().is_empty() {
                "Merge remote changes"
            } else {
                message.trim()
            },
            &tree,
            &[&head, &merge_head],
        )
        .map_err(|e| e.to_string())?;
    repo.cleanup_state().map_err(|e| e.to_string())?;
    Ok(id.to_string())
}

pub fn abort_merge(repo_path: &str) -> Result<(), String> {
    let repo = open(repo_path)?;
    if repo.state() != git2::RepositoryState::Merge {
        return Err("当前没有待中止的合并".into());
    }
    repo.cleanup_state().map_err(|e| e.to_string())?;
    repo.reset(
        repo.head()
            .map_err(|e| e.to_string())?
            .peel_to_commit()
            .map_err(|e| e.to_string())?
            .as_object(),
        git2::ResetType::Hard,
        None,
    )
    .map_err(|e| e.to_string())
}

fn push_ref(repo_path: &str, force: bool) -> Result<(), String> {
    let repo = open(repo_path)?;
    let head = repo.head().map_err(|e| e.to_string())?;
    if !head.is_branch() {
        return Err("当前 HEAD 不是本地分支，请先切换到要推送的分支".into());
    }
    let branch = head.shorthand().ok_or("当前 HEAD 不是本地分支")?;
    let local_ref = head.name().ok_or("无法读取当前分支名称")?.to_string();
    let config = repo.config().map_err(|e| e.to_string())?;
    let remote_name = config
        .get_string(&format!("branch.{branch}.remote"))
        .unwrap_or_else(|_| "origin".into());
    if remote_name == "." {
        return Err("当前分支配置为推送到本地仓库，暂不支持此操作".into());
    }
    let remote_ref = config
        .get_string(&format!("branch.{branch}.merge"))
        .unwrap_or_else(|_| local_ref.clone());
    let mut remote = repo
        .find_remote(&remote_name)
        .map_err(|e| format!("无法找到远程仓库 {remote_name}: {e}"))?;
    let (saved_username, saved_token) = load_credentials(&repo)?;
    let mut push_rejection = None;
    let mut callbacks = RemoteCallbacks::new();
    callbacks.push_update_reference(|reference, status| {
        if let Some(reason) = status {
            push_rejection = Some(format!("远程拒绝推送 {reference}: {reason}"));
        }
        Ok(())
    });
    callbacks.credentials(move |url, username, allowed| {
        if allowed.contains(CredentialType::USER_PASS_PLAINTEXT) {
            push_https_credentials(&config, url, username, &saved_username, &saved_token)
        } else if allowed.contains(CredentialType::USERNAME) {
            Cred::username(if saved_username.trim().is_empty() {
                username.unwrap_or("git")
            } else {
                saved_username.trim()
            })
        } else if allowed.contains(CredentialType::SSH_KEY) {
            Cred::ssh_key_from_agent(username.unwrap_or("git"))
        } else if allowed.contains(CredentialType::DEFAULT) {
            Cred::default()
        } else {
            Err(git2::Error::from_str("No supported credentials available"))
        }
    });
    let mut options = PushOptions::new();
    options.remote_callbacks(callbacks);
    remote
        .push(
            &[format!(
                "{}{local_ref}:{remote_ref}",
                if force { "+" } else { "" }
            )],
            Some(&mut options),
        )
        .map_err(|e| e.to_string())?;
    // 传输成功仍可能包含服务端对引用更新的拒绝。
    // 检查结果或更新跟踪引用前，先释放回调借用。
    drop(options);
    if let Some(error) = push_rejection {
        return Err(error);
    }
    if let Some(branch_name) = remote_ref.strip_prefix("refs/heads/") {
        let tracking_ref = format!("refs/remotes/{remote_name}/{branch_name}");
        if let Some(target) = head.target() {
            repo.reference(&tracking_ref, target, true, "push")
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn validate_pushed_commit(
    repo: &Repository,
    branch: &str,
    remote_ref: &str,
    expected: git2::Oid,
) -> Result<(), String> {
    let config = repo.config().map_err(|e| e.to_string())?;
    let remote_name = config
        .get_string(&format!("branch.{branch}.remote"))
        .unwrap_or_else(|_| "origin".into());
    if remote_name == "." {
        return Err("当前分支配置为推送到本地仓库，暂不支持此操作".into());
    }
    let mut remote = repo
        .find_remote(&remote_name)
        .map_err(|e| format!("无法找到远程仓库 {remote_name}: {e}"))?;
    let (saved_username, saved_token) = load_credentials(repo)?;
    let mut callbacks = RemoteCallbacks::new();
    callbacks.credentials(move |url, username, allowed| {
        if allowed.contains(CredentialType::USER_PASS_PLAINTEXT) {
            push_https_credentials(&config, url, username, &saved_username, &saved_token)
        } else if allowed.contains(CredentialType::USERNAME) {
            Cred::username(if saved_username.trim().is_empty() {
                username.unwrap_or("git")
            } else {
                saved_username.trim()
            })
        } else if allowed.contains(CredentialType::SSH_KEY) {
            Cred::ssh_key_from_agent(username.unwrap_or("git"))
        } else if allowed.contains(CredentialType::DEFAULT) {
            Cred::default()
        } else {
            Err(git2::Error::from_str("No supported credentials available"))
        }
    });
    let connection = remote
        .connect_auth(git2::Direction::Push, Some(callbacks), None)
        .map_err(|e| format!("远程连接验证失败：{e}"))?;
    let advertised = connection
        .list()
        .map_err(|e| format!("读取远程分支失败：{e}"))?
        .iter()
        .find(|head| head.name() == remote_ref)
        .map(|head| head.oid());
    if advertised != Some(expected) {
        return Err("远程分支已变化或不可见，请刷新远程状态后重试；本地提交未修改".into());
    }
    Ok(())
}

fn push_https_credentials(
    config: &git2::Config,
    url: &str,
    username: Option<&str>,
    saved_username: &str,
    token: &str,
) -> Result<Cred, git2::Error> {
    let https = url
        .get(..8)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("https://"));
    if !token.trim().is_empty() {
        if !https {
            return Err(git2::Error::from_str(
                "已保存 Token，但当前认证地址不是 HTTPS。请将远程地址改为 https://github.com/用户名/仓库.git；SSH 地址需配置 SSH 密钥",
            ));
        }
        return Cred::userpass_plaintext(
            if saved_username.trim().is_empty() {
                username.unwrap_or("git")
            } else {
                saved_username.trim()
            },
            token.trim(),
        );
    }
    Cred::credential_helper(config, url, username).map_err(|_| git2::Error::from_str("未找到可用的 Git 凭据，请在当前项目的版本控制设置中填写并保存访问 Token；GitHub Token 推送请使用 HTTPS 远程地址"))
}

pub fn undo_commit(repo_path: &str, commit_id: &str) -> Result<(), String> {
    let repo = open(repo_path)?;
    if repo.state() != git2::RepositoryState::Clean {
        return Err("请先完成当前合并或变基操作".into());
    }
    let oid = git2::Oid::from_str(commit_id).map_err(|e| e.to_string())?;
    let head = repo.head().map_err(|e| e.to_string())?;
    if head.target() != Some(oid) {
        return Err("只能撤销当前分支最新的提交".into());
    }
    for reference in repo.references().map_err(|e| e.to_string())? {
        let reference = reference.map_err(|e| e.to_string())?;
        if reference.name().unwrap_or("").starts_with("refs/remotes/")
            && let Ok(remote_commit) = reference.peel_to_commit()
            && (remote_commit.id() == oid
                || repo
                    .graph_descendant_of(remote_commit.id(), oid)
                    .map_err(|e| e.to_string())?)
        {
            return Err("此提交已推送到远程，不能撤销".into());
        }
    }
    let commit = repo.find_commit(oid).map_err(|e| e.to_string())?;
    let branch = head.name().ok_or("无法读取当前分支名称")?.to_string();
    if let Ok(parent) = commit.parent(0) {
        repo.reset(parent.as_object(), git2::ResetType::Soft, None)
            .map_err(|e| e.to_string())?;
    } else {
        repo.find_reference(&branch)
            .map_err(|e| e.to_string())?
            .delete()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn patch_path(repo: &Repository, base_id: git2::Oid) -> Result<std::path::PathBuf, String> {
    let root = repo.workdir().ok_or("裸仓库不支持补丁撤销")?;
    Ok(root.join(format!("patch-{}.md", &base_id.to_string()[..8])))
}

pub fn undo_pushed_commit(repo_path: &str, commit_id: &str) -> Result<(), String> {
    let repo = open(repo_path)?;
    if repo.state() != git2::RepositoryState::Clean || !get_status(repo_path)?.is_empty() {
        return Err("请先提交或清理工作区中的所有更改".into());
    }
    let head = repo.head().map_err(|e| e.to_string())?;
    let oid = git2::Oid::from_str(commit_id).map_err(|e| e.to_string())?;
    if head.target() != Some(oid) {
        return Err("只能撤销当前分支最新的提交".into());
    }
    if !head.is_branch() {
        return Err("请先切换到本地分支".into());
    }
    let commit = repo.find_commit(oid).map_err(|e| e.to_string())?;
    if commit.parent_count() != 1 {
        return Err("根提交或合并提交不能使用此操作".into());
    }
    let parent = commit.parent(0).map_err(|e| e.to_string())?;
    let branch = head.shorthand().ok_or("无法读取当前分支")?;
    let config = repo.config().map_err(|e| e.to_string())?;
    let remote_name = config
        .get_string(&format!("branch.{branch}.remote"))
        .unwrap_or_else(|_| "origin".into());
    let remote_ref = config
        .get_string(&format!("branch.{branch}.merge"))
        .unwrap_or_else(|_| head.name().unwrap_or("").to_owned());
    let tracking_ref = remote_ref
        .strip_prefix("refs/heads/")
        .map(|name| format!("refs/remotes/{remote_name}/{name}"))
        .ok_or("当前分支未配置远程跟踪分支")?;
    if repo
        .find_reference(&tracking_ref)
        .ok()
        .and_then(|reference| reference.target())
        != Some(oid)
    {
        return Err("本地远程跟踪信息未确认远程分支正好位于该提交，请先刷新远程状态".into());
    }
    validate_pushed_commit(&repo, branch, &remote_ref, oid)?;
    let path = patch_path(&repo, parent.id())?;
    if path.exists() {
        return Err("该提交已有待恢复补丁".into());
    }
    let root = repo.workdir().ok_or("裸仓库不支持补丁撤销")?;
    let diff = git_output_bytes(
        root,
        &[
            "diff",
            "--binary",
            "--full-index",
            &format!("{}..{}", parent.id(), oid),
        ],
    )?;
    let metadata = serde_json::json!({ "commit": oid.to_string(), "parent": parent.id().to_string(), "message": commit.message().unwrap_or("") });
    let contents = format!(
        "# NexusDesk recovery patch\n\n```json\n{}\n```\n\n```base64\n{}\n```\n",
        serde_json::to_string_pretty(&metadata).map_err(|e| e.to_string())?,
        base64::engine::general_purpose::STANDARD.encode(&diff)
    );
    std::fs::write(&path, contents).map_err(|e| e.to_string())?;
    repo.reset(parent.as_object(), git2::ResetType::Hard, None)
        .map_err(|e| e.to_string())?;
    let result = push_ref(repo_path, true);
    if let Err(error) = result {
        return Err(format!(
            "本地提交已撤销，补丁保存在 {}；推送失败：{error}",
            path.display()
        ));
    }
    let patch_temp = repo.path().join("nexusdesk-recovery-apply.patch");
    std::fs::write(&patch_temp, &diff).map_err(|e| e.to_string())?;
    let apply = git_output(root, &["apply", "--binary", &patch_temp.to_string_lossy()]);
    let _ = std::fs::remove_file(&patch_temp);
    apply?;
    std::fs::remove_file(&path).map_err(|e| e.to_string())?;
    Ok(())
}

fn git_output(root: &Path, args: &[&str]) -> Result<String, String> {
    let output = git_output_bytes(root, args)?;
    String::from_utf8(output).map_err(|e| e.to_string())
}

fn git_output_bytes(root: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let mut command = std::process::Command::new("git");
    command.arg("-C").arg(root).args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let output = command.output().map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).into_owned());
    }
    Ok(output.stdout)
}

pub fn restore_pushed_commit(repo_path: &str, base_id: &str) -> Result<(), String> {
    let repo = open(repo_path)?;
    let base = git2::Oid::from_str(base_id).map_err(|e| e.to_string())?;
    let head = repo.head().map_err(|e| e.to_string())?;
    if head.target() != Some(base) {
        return Err("补丁只适用于当前最新提交".into());
    }
    let path = patch_path(&repo, base)?;
    let contents = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let diff = if let Some(encoded) = contents.split("```base64\n").nth(1) {
        let encoded = encoded.strip_suffix("```\n").unwrap_or(encoded);
        base64::engine::general_purpose::STANDARD
            .decode(encoded.trim())
            .map_err(|e| format!("恢复补丁数据无效：{e}"))?
    } else {
        let parts: Vec<_> = contents.split("```diff\n").collect();
        if parts.len() != 2 {
            return Err("补丁文件格式无效".into());
        }
        parts[1]
            .strip_suffix("```\n")
            .unwrap_or(parts[1])
            .as_bytes()
            .to_vec()
    };
    let metadata_section = contents
        .split("```json\n")
        .nth(1)
        .and_then(|s| s.split("\n```").next())
        .ok_or("补丁元数据无效")?;
    let metadata: serde_json::Value =
        serde_json::from_str(metadata_section).map_err(|e| e.to_string())?;
    if metadata["parent"].as_str() != Some(base_id) {
        return Err("补丁父提交与当前提交不匹配".into());
    }
    let commit_id = metadata["commit"].as_str().ok_or("补丁提交编号无效")?;
    let message = metadata["message"].as_str().ok_or("补丁提交说明无效")?;
    if !get_status(repo_path)?
        .iter()
        .all(|s| s.path == path.file_name().unwrap().to_string_lossy())
    {
        return Err("请先清理其他工作区更改".into());
    }
    let root = repo.workdir().ok_or("裸仓库不支持补丁恢复")?;
    let patch_temp = repo.path().join("nexusdesk-recovery.patch");
    std::fs::write(&patch_temp, &diff).map_err(|e| e.to_string())?;
    let apply = git_output(
        root,
        &[
            "apply",
            "--index",
            "--binary",
            &patch_temp.to_string_lossy(),
        ],
    );
    let _ = std::fs::remove_file(&patch_temp);
    apply?;
    let mut index = repo.index().map_err(|e| e.to_string())?;
    let tree_id = index.write_tree().map_err(|e| e.to_string())?;
    let tree = repo.find_tree(tree_id).map_err(|e| e.to_string())?;
    let signature = repo
        .signature()
        .map_err(|_| "请先配置 Git user.name 和 user.email".to_string())?;
    let new_id = repo
        .commit(
            Some("HEAD"),
            &signature,
            &signature,
            message,
            &tree,
            &[&repo.find_commit(base).map_err(|e| e.to_string())?],
        )
        .map_err(|e| e.to_string())?;
    let remote = repo
        .find_commit(git2::Oid::from_str(commit_id).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let _ = remote;
    push(repo_path)?;
    std::fs::remove_file(path).map_err(|e| e.to_string())?;
    if new_id == base {
        return Err("补丁没有产生文件更改".into());
    }
    Ok(())
}

pub fn log(repo_path: &str, limit: usize) -> Result<Vec<LogEntry>, String> {
    let repo = match Repository::discover(repo_path) {
        Ok(repo) => repo,
        Err(error) if error.code() == ErrorCode::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.to_string()),
    };
    if head_tree(&repo)?.is_none() {
        return Ok(vec![]);
    }
    let mut refs = std::collections::HashMap::<String, Vec<String>>::new();
    let mut pushed = std::collections::HashSet::new();
    let head_id = repo.head().ok().and_then(|head| head.target());
    let mut walk = repo.revwalk().map_err(|e| e.to_string())?;
    walk.set_sorting(Sort::TOPOLOGICAL | Sort::TIME)
        .map_err(|e| e.to_string())?;
    walk.push_head().map_err(|e| e.to_string())?;
    for reference in repo.references().map_err(|e| e.to_string())? {
        let reference = reference.map_err(|e| e.to_string())?;
        if let Ok(commit) = reference.peel_to_commit() {
            walk.push(commit.id()).map_err(|e| e.to_string())?;
            let name = reference.name().unwrap_or("");
            if name.starts_with("refs/remotes/") {
                let mut remote_walk = repo.revwalk().map_err(|e| e.to_string())?;
                remote_walk.push(commit.id()).map_err(|e| e.to_string())?;
                for id in remote_walk {
                    pushed.insert(id.map_err(|e| e.to_string())?);
                }
            }
            refs.entry(commit.id().to_string())
                .or_default()
                .push(reference.shorthand().unwrap_or("").into());
        }
    }
    walk.take(limit.clamp(1, 2000))
        .map(|id| {
            let c = repo
                .find_commit(id.map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
            let recovery_patch = patch_path(&repo, c.id()).is_ok_and(|path| path.is_file());
            Ok(LogEntry {
                id: c.id().to_string(),
                parents: c.parent_ids().map(|id| id.to_string()).collect(),
                message: c.message().unwrap_or("").into(),
                author: c.author().name().unwrap_or("").into(),
                time: c.time().seconds(),
                refs: refs.remove(&c.id().to_string()).unwrap_or_default(),
                pushed: pushed.contains(&c.id()),
                recovery_patch,
                is_head: head_id == Some(c.id()),
            })
        })
        .collect()
}
#[derive(Serialize)]
pub struct PathHistory {
    pub root: String,
    pub entries: Vec<PathHistoryEntry>,
}
#[derive(Serialize)]
pub struct PathHistoryEntry {
    pub commit: LogEntry,
    pub changes: Vec<RevisionChange>,
}

pub fn path_history(path: &str, limit: usize) -> Result<PathHistory, String> {
    let target = std::fs::canonicalize(path).map_err(|e| e.to_string())?;
    let repo = Repository::discover(&target).map_err(|_| "所选路径不在 Git 仓库中".to_string())?;
    let root =
        std::fs::canonicalize(repo.workdir().ok_or("不支持裸仓库")?).map_err(|e| e.to_string())?;
    let scope = target.strip_prefix(&root).map_err(|e| e.to_string())?;
    let mut result = PathHistory {
        root: root.to_string_lossy().into_owned(),
        entries: Vec::new(),
    };
    if head_tree(&repo)?.is_none() {
        return Ok(result);
    }
    let mut walk = repo.revwalk().map_err(|e| e.to_string())?;
    walk.set_sorting(Sort::TOPOLOGICAL | Sort::TIME)
        .map_err(|e| e.to_string())?;
    walk.push_head().map_err(|e| e.to_string())?;
    for id in walk {
        let commit = repo
            .find_commit(id.map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        let changes: Vec<_> = revision_changes(&result.root, &commit.id().to_string())?
            .into_iter()
            .filter(|change| Path::new(&change.path).starts_with(scope))
            .collect();
        if changes.is_empty() {
            continue;
        }
        result.entries.push(PathHistoryEntry {
            commit: LogEntry {
                id: commit.id().to_string(),
                parents: commit.parent_ids().map(|id| id.to_string()).collect(),
                message: commit.message().unwrap_or("").into(),
                author: commit.author().name().unwrap_or("").into(),
                time: commit.time().seconds(),
                refs: vec![],
                pushed: false,
                recovery_patch: patch_path(&repo, commit.id()).is_ok_and(|path| path.is_file()),
                is_head: false,
            },
            changes,
        });
        if result.entries.len() >= limit.clamp(1, 2000) {
            break;
        }
    }
    Ok(result)
}

pub fn index_text(repo_path: &str, path: &str) -> Result<(String, String), String> {
    valid_path(path)?;
    let repo = open(repo_path)?;
    let index = repo.index().map_err(|e| e.to_string())?;
    if index.has_conflicts() {
        return Err("请先解决暂存区冲突".into());
    }
    let entry = index.get_path(Path::new(path), 0).ok_or("暂存文件不存在")?;
    let blob = repo.find_blob(entry.id).map_err(|e| e.to_string())?;
    let text = std::str::from_utf8(blob.content()).map_err(|_| "暂存文件不是 UTF-8 文本")?;
    Ok((text.replace("\r\n", "\n"), entry.id.to_string()))
}

pub fn save_index_text(
    repo_path: &str,
    path: &str,
    content: &str,
    expected: &str,
) -> Result<String, String> {
    valid_path(path)?;
    let repo = open(repo_path)?;
    let mut index = repo.index().map_err(|e| e.to_string())?;
    let entry = index.get_path(Path::new(path), 0).ok_or("暂存文件不存在")?;
    if index.has_conflicts() || entry.id.to_string() != expected {
        return Err("FILE_CONFLICT: 暂存区已发生变化，请重新打开对比".into());
    }
    index
        .add_frombuffer(&entry, content.as_bytes())
        .map_err(|e| e.to_string())?;
    index.write().map_err(|e| e.to_string())?;
    Ok(
        git2::Oid::hash_object(git2::ObjectType::Blob, content.as_bytes())
            .map_err(|e| e.to_string())?
            .to_string(),
    )
}

pub fn diff(repo_path: &str, path: &str, staged: bool) -> Result<String, String> {
    valid_path(path)?;
    let repo = open(repo_path)?;
    let mut opts = DiffOptions::new();
    opts.pathspec(path)
        .disable_pathspec_match(true)
        .include_untracked(true)
        .recurse_untracked_dirs(true)
        .show_untracked_content(true)
        .context_lines(3);
    opts.ignore_whitespace_eol(true);
    opts.ignore_whitespace_change(true);
    let tree = head_tree(&repo)?;
    let diff = if staged {
        repo.diff_tree_to_index(tree.as_ref(), None, Some(&mut opts))
    } else {
        repo.diff_index_to_workdir(None, Some(&mut opts))
    }
    .map_err(|e| e.to_string())?;
    let mut output = Vec::new();
    diff.print(git2::DiffFormat::Patch, |_, _, line| {
        if matches!(line.origin(), '+' | '-' | ' ') {
            output.push(line.origin() as u8);
        }
        output.extend_from_slice(line.content());
        true
    })
    .map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&output).into_owned())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionFile {
    pub path: String,
}

pub fn revision_files(repo_path: &str, commit_id: &str) -> Result<Vec<RevisionFile>, String> {
    let repo = open(repo_path)?;
    let commit = repo
        .find_commit(git2::Oid::from_str(commit_id).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let tree = commit.tree().map_err(|e| e.to_string())?;
    let mut files = Vec::new();
    tree.walk(git2::TreeWalkMode::PreOrder, |dir, entry| {
        if entry.kind() == Some(git2::ObjectType::Blob)
            && let Some(name) = entry.name()
        {
            files.push(RevisionFile {
                path: format!("{}{}", dir, name),
            });
        }
        git2::TreeWalkResult::Ok
    })
    .map_err(|e| e.to_string())?;
    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

pub fn revision_content(repo_path: &str, commit_id: &str, path: &str) -> Result<String, String> {
    valid_path(path)?;
    let repo = open(repo_path)?;
    let commit = repo
        .find_commit(git2::Oid::from_str(commit_id).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let tree = commit.tree().map_err(|e| e.to_string())?;
    let entry = tree.get_path(Path::new(path)).map_err(|e| e.to_string())?;
    let blob = repo.find_blob(entry.id()).map_err(|e| e.to_string())?;
    if blob.is_binary() {
        return Err("二进制文件暂不支持文本预览".into());
    }
    if blob.size() > 5 * 1024 * 1024 {
        return Err("文件超过 5 MB，暂不支持预览".into());
    }
    String::from_utf8(blob.content().to_vec()).map_err(|_| "文件不是 UTF-8 文本，无法预览".into())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionChange {
    pub path: String,
    pub status: String,
}

pub type ImageDiffContents = (Option<Vec<u8>>, Option<Vec<u8>>);

pub fn image_diff(
    repo_path: &str,
    path: &str,
    staged: bool,
    commit_id: Option<&str>,
) -> Result<ImageDiffContents, String> {
    valid_path(path)?;
    let repo = open(repo_path)?;
    let from_tree = |tree: Option<&git2::Tree<'_>>| -> Result<Option<Vec<u8>>, String> {
        let Some(tree) = tree else {
            return Ok(None);
        };
        let entry = match tree.get_path(Path::new(path)) {
            Ok(entry) => entry,
            Err(e) if e.code() == git2::ErrorCode::NotFound => return Ok(None),
            Err(e) => return Err(e.to_string()),
        };
        repo.find_blob(entry.id())
            .map(|blob| Some(blob.content().to_vec()))
            .map_err(|e| e.to_string())
    };
    if let Some(id) = commit_id {
        let commit = repo
            .find_commit(git2::Oid::from_str(id).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        let tree = commit.tree().map_err(|e| e.to_string())?;
        let parent = parent_tree(&commit)?;
        return Ok((from_tree(parent.as_ref())?, from_tree(Some(&tree))?));
    }
    let index = repo.index().map_err(|e| e.to_string())?;
    let indexed = match index.get_path(Path::new(path), 0) {
        Some(entry) => Some(
            repo.find_blob(entry.id)
                .map_err(|e| e.to_string())?
                .content()
                .to_vec(),
        ),
        None => None,
    };
    if staged {
        return Ok((from_tree(head_tree(&repo)?.as_ref())?, indexed));
    }
    let target = safe_work_path(&repo, path)?;
    if target
        .symlink_metadata()
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err("不能预览符号链接图片".into());
    }
    let working = match std::fs::read(target) {
        Ok(bytes) => Some(bytes),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.to_string()),
    };
    Ok((indexed, working))
}

fn parent_tree<'repo>(commit: &git2::Commit<'repo>) -> Result<Option<git2::Tree<'repo>>, String> {
    if commit.parent_count() == 0 {
        Ok(None)
    } else {
        commit
            .parent(0)
            .and_then(|p| p.tree())
            .map(Some)
            .map_err(|e| e.to_string())
    }
}

pub fn snapshot_file_revision(repo_path: &Path, id: &str, path: &str) -> Result<String, String> {
    valid_path(path)?;
    let repo = Repository::discover(repo_path).map_err(|e| e.to_string())?;
    let id = git2::Oid::from_str(id).map_err(|e| e.to_string())?;
    let commit = repo.find_commit(id).map_err(|e| e.to_string())?;
    let has_file = |tree: git2::Tree<'_>| -> Result<bool, String> {
        match tree.get_path(Path::new(path)) {
            Ok(entry) => Ok(entry.kind() != Some(git2::ObjectType::Tree)),
            Err(error) if error.code() == ErrorCode::NotFound => Ok(false),
            Err(error) => Err(error.to_string()),
        }
    };
    if has_file(commit.tree().map_err(|e| e.to_string())?)? {
        return Ok(id.to_string());
    }
    if let Some(tree) = parent_tree(&commit)?
        && has_file(tree)?
    {
        return commit
            .parent_id(0)
            .map(|parent| parent.to_string())
            .map_err(|e| e.to_string());
    }
    Err("对比的两个版本均没有此文件".into())
}

// 合并提交与第一个父提交比较，与 Git 日志默认的差异行为一致。
pub fn revision_changes(repo_path: &str, commit_id: &str) -> Result<Vec<RevisionChange>, String> {
    let repo = open(repo_path)?;
    let commit = repo
        .find_commit(git2::Oid::from_str(commit_id).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let tree = commit.tree().map_err(|e| e.to_string())?;
    let parent = parent_tree(&commit)?;
    let diff = repo
        .diff_tree_to_tree(parent.as_ref(), Some(&tree), None)
        .map_err(|e| e.to_string())?;
    let mut changes = Vec::new();
    for delta in diff.deltas() {
        let path = if delta.status() == git2::Delta::Deleted {
            delta.old_file().path()
        } else {
            delta.new_file().path()
        };
        if let Some(path) = path {
            changes.push(RevisionChange {
                path: path.to_string_lossy().replace('\\', "/"),
                status: match delta.status() {
                    git2::Delta::Added => "新增",
                    git2::Delta::Deleted => "删除",
                    _ => "修改",
                }
                .into(),
            });
        }
    }
    Ok(changes)
}

pub fn revision_diff(repo_path: &str, commit_id: &str, path: &str) -> Result<String, String> {
    valid_path(path)?;
    let repo = open(repo_path)?;
    let commit = repo
        .find_commit(git2::Oid::from_str(commit_id).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let tree = commit.tree().map_err(|e| e.to_string())?;
    let parent = parent_tree(&commit)?;
    let mut opts = DiffOptions::new();
    opts.pathspec(path)
        .disable_pathspec_match(true)
        .context_lines(3);
    opts.ignore_whitespace_eol(true);
    opts.ignore_whitespace_change(true);
    let diff = repo
        .diff_tree_to_tree(parent.as_ref(), Some(&tree), Some(&mut opts))
        .map_err(|e| e.to_string())?;
    let mut output = Vec::new();
    diff.print(git2::DiffFormat::Patch, |_, _, line| {
        if matches!(line.origin(), '+' | '-' | ' ') {
            output.push(line.origin() as u8);
        }
        output.extend_from_slice(line.content());
        true
    })
    .map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&output).into_owned())
}

fn safe_work_path(repo: &Repository, path: &str) -> Result<std::path::PathBuf, String> {
    valid_path(path)?;
    let root = repo.workdir().ok_or("Bare repository")?;
    let mut parent = root.to_path_buf();
    let parts: Vec<_> = path.split('/').collect();
    for part in &parts[..parts.len() - 1] {
        parent.push(part);
        if parent
            .symlink_metadata()
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false)
        {
            return Err("不能操作符号链接目录中的文件".into());
        }
    }
    Ok(root.join(path))
}
pub fn revert_file(repo_path: &str, path: &str) -> Result<(), String> {
    let repo = open(repo_path)?;
    let target = safe_work_path(&repo, path)?;
    if repo.state() != git2::RepositoryState::Clean {
        return Err("请先完成当前合并或变基操作".into());
    }
    let tree = head_tree(&repo)?;
    if let Some(tree) = tree
        .as_ref()
        .filter(|tree| tree.get_path(Path::new(path)).is_ok())
    {
        // git2 在 Windows 上会把转义反斜杠转换成路径分隔符，改用字面路径检出。
        git_output_bytes(
            repo.workdir().ok_or("Bare repository")?,
            &[
                "--literal-pathspecs",
                "checkout",
                &tree.id().to_string(),
                "--",
                path,
            ],
        )?;
    } else if target.symlink_metadata().is_ok() {
        std::fs::remove_file(&target).map_err(|e| e.to_string())?;
    }
    stage(repo_path, path, false)
}
pub fn ignore_file(repo_path: &str, path: &str) -> Result<(), String> {
    let directory = path.ends_with('/');
    let path = if directory {
        &path[..path.len() - 1]
    } else {
        path
    };
    let repo = open(repo_path)?;
    safe_work_path(&repo, path)?;
    if path == ".gitignore" || path.contains(['\n', '\r']) {
        return Err("不能忽略此文件路径".into());
    }
    // 新暂存的文件已位于索引中，仅靠忽略规则
    // 无法隐藏它们；取消这些文件的暂存，但保留磁盘内容。
    // HEAD 中已有的文件必须保持跟踪，避免将删除操作暂存。
    let tracked_in_head = head_tree(&repo)?
        .as_ref()
        .map(|tree| tree.get_path(Path::new(path)).is_ok())
        .unwrap_or(false);
    let target = safe_work_path(&repo, ".gitignore")?;
    if target
        .symlink_metadata()
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err(".gitignore 不能是符号链接".into());
    }
    let mut content = match std::fs::read_to_string(&target) {
        Ok(content) => content,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.to_string()),
    };
    let mut pattern = String::from("/");
    for ch in path.chars() {
        if matches!(ch, '*' | '?' | '[' | ']' | '!' | '#' | ' ') {
            pattern.push('\\');
        }
        pattern.push(ch);
    }
    if directory {
        pattern.push('/');
    }
    if !content.lines().any(|line| line == pattern) {
        let newline = if content.contains("\r\n") {
            "\r\n"
        } else {
            "\n"
        };
        if !content.is_empty() && !content.ends_with('\n') {
            content.push_str(newline);
        }
        content.push_str(&pattern);
        content.push_str(newline);
        std::fs::write(target, content).map_err(|e| e.to_string())?;
    }
    if directory {
        let tree = head_tree(&repo)?;
        for file in get_status(repo_path)? {
            if file.path.starts_with(&format!("{path}/"))
                && file.staged
                && !tree
                    .as_ref()
                    .map(|tree| tree.get_path(Path::new(&file.path)).is_ok())
                    .unwrap_or(false)
            {
                stage(repo_path, &file.path, false)?;
            }
        }
    } else if !tracked_in_head {
        stage(repo_path, path, false)?;
    }
    Ok(())
}
