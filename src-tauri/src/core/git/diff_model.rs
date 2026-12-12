use super::{DiffMode, head_tree, open, safe_work_path};
use git2::DiffOptions;
use serde::Serialize;
use std::path::Path;

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Cell {
    pub number: usize,
    pub text: String,
    pub changed: bool,
    pub no_newline: bool,
}
#[derive(Default, Serialize)]
pub struct Row {
    pub left: Option<Cell>,
    pub right: Option<Cell>,
    pub heading: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub start: usize,
    pub end: usize,
    pub left_line: usize,
    pub right_line: usize,
    pub left_count: usize,
    pub right_count: usize,
    pub kind: &'static str,
}
#[derive(Default, Serialize)]
pub struct Model {
    pub rows: Vec<Row>,
    pub changes: Vec<Change>,
    pub binary: bool,
}

pub fn analyze(patch: &str) -> Model {
    let mut model = Model {
        binary: patch
            .lines()
            .any(|s| s.starts_with("Binary files ") || s.starts_with("GIT binary patch")),
        ..Model::default()
    };
    let (mut old, mut new) = (0, 0);
    let mut active = false;
    let (mut removed, mut added) = (Vec::new(), Vec::new());
    fn flush(rows: &mut Vec<Row>, removed: &mut Vec<Cell>, added: &mut Vec<Cell>) {
        let mut left = std::mem::take(removed).into_iter();
        let mut right = std::mem::take(added).into_iter();
        loop {
            let (l, r) = (left.next(), right.next());
            if l.is_none() && r.is_none() {
                break;
            }
            rows.push(Row {
                left: l,
                right: r,
                heading: None,
            });
        }
    }
    let mut previous = ' ';
    for line in patch.split('\n') {
        if line.starts_with("@@ -") {
            flush(&mut model.rows, &mut removed, &mut added);
            let fields: Vec<_> = line.split_whitespace().collect();
            let start = |s: &str| {
                s[1..]
                    .split(',')
                    .next()
                    .and_then(|s| s.parse::<usize>().ok())
                    .unwrap_or(0)
            };
            if fields.len() < 4 {
                continue;
            }
            old = start(fields[1]);
            new = start(fields[2]);
            active = true;
            model.rows.push(Row {
                heading: Some(line.into()),
                ..Row::default()
            });
        } else if line.starts_with("diff --git") {
            flush(&mut model.rows, &mut removed, &mut added);
            active = false;
        } else if active {
            let text = line.get(1..).unwrap_or("").to_owned();
            match line.chars().next() {
                Some('-') => {
                    removed.push(Cell {
                        number: old,
                        text,
                        changed: true,
                        ..Cell::default()
                    });
                    old += 1;
                    previous = '-';
                }
                Some('+') => {
                    added.push(Cell {
                        number: new,
                        text,
                        changed: true,
                        ..Cell::default()
                    });
                    new += 1;
                    previous = '+';
                }
                Some(' ') => {
                    flush(&mut model.rows, &mut removed, &mut added);
                    model.rows.push(Row {
                        left: Some(Cell {
                            number: old,
                            text: text.clone(),
                            ..Cell::default()
                        }),
                        right: Some(Cell {
                            number: new,
                            text,
                            ..Cell::default()
                        }),
                        heading: None,
                    });
                    old += 1;
                    new += 1;
                    previous = ' ';
                }
                Some('\\') => {
                    if previous == '-' {
                        if let Some(c) = removed.last_mut() {
                            c.no_newline = true;
                        }
                    } else if previous == '+' {
                        if let Some(c) = added.last_mut() {
                            c.no_newline = true;
                        }
                    } else if let Some(r) = model.rows.last_mut() {
                        if let Some(c) = r.left.as_mut() {
                            c.no_newline = true;
                        }
                        if let Some(c) = r.right.as_mut() {
                            c.no_newline = true;
                        }
                    }
                }
                _ => {}
            }
        }
    }
    flush(&mut model.rows, &mut removed, &mut added);
    let changed = |r: &Row| {
        r.left.as_ref().is_some_and(|c| c.changed) || r.right.as_ref().is_some_and(|c| c.changed)
    };
    let (mut i, mut left_next, mut right_next) = (0, 1, 1);
    while i < model.rows.len() {
        let row = &model.rows[i];
        if let Some(h) = &row.heading {
            let fields: Vec<_> = h.split_whitespace().collect();
            let anchor = |s: &str| {
                let mut parts = s[1..].split(',');
                let n = parts
                    .next()
                    .and_then(|s| s.parse::<usize>().ok())
                    .unwrap_or(0);
                n + usize::from(parts.next() == Some("0"))
            };
            left_next = anchor(fields[1]);
            right_next = anchor(fields[2]);
        }
        if !changed(row) {
            if let Some(c) = &row.left {
                left_next = c.number + 1;
            }
            if let Some(c) = &row.right {
                right_next = c.number + 1;
            }
            i += 1;
            continue;
        }
        let (start, left_line, right_line) = (i, left_next, right_next);
        let (mut lc, mut rc) = (0, 0);
        while i < model.rows.len() && changed(&model.rows[i]) {
            if let Some(c) = &model.rows[i].left {
                lc += 1;
                left_next = c.number + 1;
            }
            if let Some(c) = &model.rows[i].right {
                rc += 1;
                right_next = c.number + 1;
            }
            i += 1;
        }
        model.changes.push(Change {
            start,
            end: i - 1,
            left_line,
            right_line,
            left_count: lc,
            right_count: rc,
            kind: if lc == 0 {
                "added"
            } else if rc == 0 {
                "removed"
            } else {
                "modified"
            },
        });
    }
    model
}

pub fn compare(left: &str, right: &str) -> Result<Model, String> {
    let mut options = DiffOptions::new();
    options
        .context_lines(3)
        .force_text(true)
        .ignore_whitespace_eol(true)
        .ignore_whitespace_change(true);
    let mut patch = git2::Patch::from_buffers(
        left.as_bytes(),
        None,
        right.as_bytes(),
        None,
        Some(&mut options),
    )
    .map_err(|e| e.to_string())?;
    let buf = patch.to_buf().map_err(|e| e.to_string())?;
    Ok(analyze(&String::from_utf8_lossy(buf.as_ref())))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComparisonSnapshot {
    pub left: String,
    pub content: String,
    pub version: String,
    pub index_version: Option<String>,
    pub path: String,
}

pub fn comparison_snapshot(
    root: &str,
    path: &str,
    mode: DiffMode,
) -> Result<ComparisonSnapshot, String> {
    let repo = open(root)?;
    let disk = safe_work_path(&repo, path)?;
    let index = repo.index().map_err(|e| e.to_string())?;
    if index.has_conflicts() {
        return Err(
            "\u{8bf7}\u{5148}\u{89e3}\u{51b3}\u{6682}\u{5b58}\u{533a}\u{51b2}\u{7a81}".into(),
        );
    }
    let entry = index.get_path(Path::new(path), 0);
    let index_text = entry
        .as_ref()
        .filter(|_| mode != DiffMode::Local)
        .map(|e| {
            repo.find_blob(e.id)
                .map_err(|e| e.to_string())
                .and_then(|b| String::from_utf8(b.content().to_vec()).map_err(|e| e.to_string()))
        })
        .transpose()?
        .unwrap_or_default();
    let left = if mode != DiffMode::Unstaged {
        match head_tree(&repo)?.and_then(|t| t.get_path(Path::new(path)).ok()) {
            Some(e) => String::from_utf8(
                repo.find_blob(e.id())
                    .map_err(|e| e.to_string())?
                    .content()
                    .to_vec(),
            )
            .map_err(|e| e.to_string())?,
            None => String::new(),
        }
    } else {
        index_text.clone()
    };
    let before = crate::core::text_file::metadata(&disk)?;
    if before
        .as_ref()
        .is_some_and(|meta| meta.len() > 100 * 1024 * 1024)
    {
        return Err("超过 100 MB 的文件不支持文本编辑".into());
    }
    let content = match std::fs::read_to_string(&disk) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.to_string()),
    };
    if content.contains('\0') || left.contains('\0') {
        return Err("二进制文件不支持文本编辑".into());
    }
    let mut latest = repo.index().map_err(|e| e.to_string())?;
    latest.read(true).map_err(|e| e.to_string())?;
    if latest.get_path(Path::new(path), 0).map(|e| e.id) != entry.as_ref().map(|e| e.id)
        || !crate::core::text_file::unchanged(&before, &crate::core::text_file::metadata(&disk)?)
    {
        return Err(crate::core::text_file::CONFLICT.into());
    }
    if mode == DiffMode::Staged && content.replace("\r\n", "\n") != index_text.replace("\r\n", "\n")
    {
        return Err("暂存区与本地文件不一致，请先在工作区编辑并暂存后重新打开对比。".into());
    }
    let version = if before.is_some() {
        crate::core::text_file::version(&content)
    } else {
        "missing".into()
    };
    Ok(ComparisonSnapshot {
        left,
        content,
        version,
        index_version: entry.map(|e| e.id.to_string()),
        path: disk.to_string_lossy().replace('\\', "/"),
    })
}

pub fn save_worktree_and_index(
    root: &str,
    path: &str,
    content: &str,
    expected_index: &str,
    mut write: impl FnMut(&str, &str, Option<&str>) -> Result<bool, String>,
) -> Result<(String, bool), String> {
    let repo = open(root)?;
    let disk = safe_work_path(&repo, path)?;
    let disk = disk.to_str().ok_or("文件路径不是 UTF-8")?;
    let index_path = repo.path().join("index");
    let lock_path = repo.path().join("index.lock");
    let lock = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&lock_path)
        .map_err(|e| format!("无法锁定暂存区：{e}"))?;
    struct Guard(Option<std::path::PathBuf>);
    impl Drop for Guard {
        fn drop(&mut self) {
            if let Some(path) = &self.0 {
                let _ = std::fs::remove_file(path);
            }
        }
    }
    let mut guard = Guard(Some(lock_path.clone()));
    drop(lock);
    std::fs::copy(&index_path, &lock_path).map_err(|e| e.to_string())?;
    let mut index = git2::Index::open(&lock_path).map_err(|e| e.to_string())?;
    repo.set_index(&mut index).map_err(|e| e.to_string())?;
    let entry = index.get_path(Path::new(path), 0).ok_or("暂存文件不存在")?;
    if index.has_conflicts() || entry.id.to_string() != expected_index {
        return Err("FILE_CONFLICT: 暂存区已发生变化，请重新打开对比".into());
    }
    index
        .add_frombuffer(&entry, content.as_bytes())
        .map_err(|e| e.to_string())?;
    index.write().map_err(|e| e.to_string())?;
    drop(index);
    let old = std::fs::read_to_string(disk).map_err(|e| e.to_string())?;
    let new_version = crate::core::text_file::version(content);
    let changed = match write(disk, content, None) {
        Ok(value) => value,
        Err(error) => {
            if let Err(rollback) = write(disk, &old, Some(&new_version)) {
                return Err(format!("{error}；恢复工作区失败：{rollback}"));
            }
            return Err(error);
        }
    };
    if let Err(error) = std::fs::rename(&lock_path, &index_path) {
        if let Err(rollback) = write(disk, &old, Some(&new_version)) {
            return Err(format!(
                "暂存区保存失败：{error}；恢复工作区失败：{rollback}"
            ));
        }
        return Err(format!("暂存区保存失败，已恢复工作区：{error}"));
    }
    // 发布成功后不再删除锁路径，避免清理掉其他进程随后创建的锁。
    guard.0 = None;
    Ok((
        git2::Oid::hash_object(git2::ObjectType::Blob, content.as_bytes())
            .map_err(|e| e.to_string())?
            .to_string(),
        changed,
    ))
}
