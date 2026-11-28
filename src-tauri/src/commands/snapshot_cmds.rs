use std::path::{Path, PathBuf};

fn git(root: &Path, args: &[&str]) -> Result<String, String> {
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
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

// 允许列表也覆盖不明显的写入路径，例如图片、Git 和终端。
pub fn allowed_command(command: &str) -> bool {
    matches!(
        command,
        "read_file"
            | "read_binary_file"
            | "read_directory"
            | "is_directory"
            | "read_global_settings"
            | "project_directory_exists"
            | "search_everywhere"
            | "cancel_search"
            | "get_git_status"
            | "get_git_tree_status"
            | "is_git_repository"
            | "is_git_installed"
            | "get_git_log"
            | "get_git_diff"
            | "get_git_image_diff"
            | "get_git_revision_files"
            | "get_git_revision_content"
            | "get_git_revision_changes"
            | "get_git_revision_diff"
            | "get_git_worktree_file_path"
            | "native_menu_open"
            | "native_menu_close"
            | "write_file_clipboard"
            | "write_text_clipboard"
            | "copy_chat_image"
            | "write_console_logs"
            | "start_html_preview"
            | "stop_html_preview"
    )
}

fn remove(root: &Path, path: &Path) {
    if let Err(error) = git(
        root,
        &["worktree", "remove", "--force", &path.to_string_lossy()],
    ) {
        log::error!("Snapshot cleanup {}: {error}", path.display());
        return;
    }
    // 快照目录按提交 ID 分组，最后一个窗口关闭时移除该组，
    // 同时保留其他已打开快照对应的组。
    if let Some(commit_dir) = path.parent() {
        if std::fs::read_dir(commit_dir)
            .map(|mut entries| entries.next().is_none())
            .unwrap_or(false)
        {
            if let Err(error) = std::fs::remove_dir(commit_dir) {
                log::error!(
                    "Snapshot directory cleanup {}: {error}",
                    commit_dir.display()
                );
            }
        }
        if let Some(worktrees_dir) = commit_dir.parent() {
            if std::fs::read_dir(worktrees_dir)
                .map(|mut entries| entries.next().is_none())
                .unwrap_or(false)
            {
                if let Err(error) = std::fs::remove_dir(worktrees_dir) {
                    log::error!(
                        "Snapshot directory cleanup {}: {error}",
                        worktrees_dir.display()
                    );
                }
            }
        }
    }
}

#[tauri::command]
pub async fn open_git_snapshot(
    app: tauri::AppHandle,
    repo_path: String,
    commit_id: String,
    focus_path: Option<String>,
) -> Result<(), String> {
    let file = focus_path.clone();
    let (root, path, oid, label) = tauri::async_runtime::spawn_blocking(move || {
        // 仅接受完整对象 ID，防止修订标识被解释为 Git 选项。
        if commit_id.len() != 40 || !commit_id.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err("Invalid commit ID".to_string());
        }
        let root = PathBuf::from(repo_path);
        let commit_id = match file {
            Some(file) => crate::core::git::snapshot_file_revision(&root, &commit_id, &file)?,
            None => commit_id,
        };
        let oid = git(
            &root,
            &["rev-parse", "--verify", &format!("{commit_id}^{{commit}}")],
        )?;
        let token = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_nanos();
        let label = format!("window-snapshot-{}-{token}", std::process::id());
        // 每个窗口使用独立目录，以处理重复提交和不同仓库。
        let base = dirs::home_dir()
            .ok_or("Missing home directory")?
            .join(".nexus/worktrees")
            .join(&oid);
        std::fs::create_dir_all(&base).map_err(|e| e.to_string())?;
        let path = base.join(&label);
        git(
            &root,
            &["worktree", "add", "--detach", &path.to_string_lossy(), &oid],
        )?;
        Ok::<_, String>((root, path, oid, label))
    })
    .await
    .map_err(|e| e.to_string())??;
    let mut url = tauri::Url::parse("http://localhost/").map_err(|e| e.to_string())?;
    url.query_pairs_mut()
        .append_pair("project", &path.to_string_lossy())
        .append_pair("snapshot", &oid);
    if let Some(file) = focus_path {
        url.query_pairs_mut().append_pair("focusFile", &file);
    }
    let window = tauri::WebviewWindowBuilder::new(
        &app,
        &label,
        tauri::WebviewUrl::App(format!("index.html?{}", url.query().unwrap_or_default()).into()),
    )
    .title(format!("NexusDesk @{} (read-only)", &oid[..8]))
    .data_directory(crate::profiles::data_directory(&app))
    .visible(false)
    .inner_size(1100.0, 760.0)
    .decorations(false)
    .disable_drag_drop_handler()
    .build();
    match window {
        Ok(window) => {
            window.on_window_event(move |event| {
                if matches!(event, tauri::WindowEvent::Destroyed) {
                    remove(&root, &path);
                }
            });
            Ok(())
        }
        Err(error) => {
            tauri::async_runtime::spawn_blocking(move || remove(&root, &path))
                .await
                .map_err(|e| e.to_string())?;
            Err(error.to_string())
        }
    }
}

#[cfg(test)]
mod permission_tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/unit/commands/snapshot_cmds/permission_tests.rs"
    ));
}

#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/unit/commands/snapshot_cmds/tests.rs"
    ));
}
