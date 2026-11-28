use std::path::Path;

/// 暂存或删除任何条目前，先检查整棵目录树。
/// 不沿链接进入删除目标之外的目录。
pub fn check_directory(path: &Path) -> Result<(), String> {
    let metadata = std::fs::symlink_metadata(path).map_err(|e| check_error(path, e))?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Ok(());
    }
    check_tree(path)
}

fn check_error(path: &Path, error: std::io::Error) -> String {
    format!(
        "无法删除目录：{} 可能被占用或无法访问，请关闭相关文件、终端或程序并解除占用后重试。未执行删除操作。\n{}",
        path.display(),
        error
    )
}

fn check_tree(path: &Path) -> Result<(), String> {
    let metadata = std::fs::symlink_metadata(path).map_err(|e| check_error(path, e))?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // 请求 DELETE 权限，以检测拒绝删除的句柄，
        // 包括目录句柄；OPEN_REPARSE_POINT 检查链接本身。
        let _handle = std::fs::OpenOptions::new()
            .access_mode(0x0001_0000)
            .share_mode(0x0000_0007)
            .custom_flags(0x0200_0000 | 0x0020_0000)
            .open(path)
            .map_err(|e| check_error(path, e))?;
    }
    if metadata.is_dir() && !metadata.file_type().is_symlink() {
        for entry in std::fs::read_dir(path).map_err(|e| check_error(path, e))? {
            let entry = entry.map_err(|e| check_error(path, e))?;
            check_tree(&entry.path())?;
        }
    }
    Ok(())
}
