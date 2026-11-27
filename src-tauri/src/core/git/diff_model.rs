use super::*;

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
    staged: bool,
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
        .map(|e| {
            repo.find_blob(e.id)
                .map_err(|e| e.to_string())
                .and_then(|b| String::from_utf8(b.content().to_vec()).map_err(|e| e.to_string()))
        })
        .transpose()?
        .unwrap_or_default();
    let left = if staged {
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
    if staged && content.replace("\r\n", "\n") != index_text.replace("\r\n", "\n") {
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
    let mut entry = index.get_path(Path::new(path), 0).ok_or("暂存文件不存在")?;
    if index.has_conflicts() || entry.id.to_string() != expected_index {
        return Err("FILE_CONFLICT: 暂存区已发生变化，请重新打开对比".into());
    }
    index
        .add_frombuffer(&mut entry, content.as_bytes())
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

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn compares_insertions_deletions_and_missing_newlines() {
        let model = compare("a\nb\n", "a\nx").unwrap();
        assert_eq!(model.changes.len(), 1);
        assert_eq!(model.changes[0].left_line, 2);
        assert_eq!(model.changes[0].right_line, 2);
        assert!(
            model
                .rows
                .last()
                .unwrap()
                .right
                .as_ref()
                .unwrap()
                .no_newline
        );
        let insertion = compare("", "a\n").unwrap();
        assert_eq!(insertion.changes[0].left_line, 1);
        assert_eq!(insertion.changes[0].right_line, 1);
        assert!(compare("a  b\n", "a b\n").unwrap().changes.is_empty());
    }
    fn fixture() -> (tempfile::TempDir, String) {
        let dir = tempfile::tempdir().unwrap();
        let repo = Repository::init(dir.path()).unwrap();
        std::fs::write(dir.path().join("a.txt"), "base\n").unwrap();
        std::fs::write(dir.path().join("b.txt"), "keep\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("a.txt")).unwrap();
        index.add_path(Path::new("b.txt")).unwrap();
        index.write().unwrap();
        let version = index
            .get_path(Path::new("a.txt"), 0)
            .unwrap()
            .id
            .to_string();
        (dir, version)
    }
    #[test]
    fn snapshot_reads_real_index_including_ignored_whitespace() {
        let (dir, _) = fixture();
        std::fs::write(dir.path().join("a.txt"), "base  \n").unwrap();
        let snapshot = comparison_snapshot(dir.path().to_str().unwrap(), "a.txt", false).unwrap();
        assert_eq!(snapshot.left, "base\n");
        assert_eq!(snapshot.content, "base  \n");
        assert!(comparison_snapshot(dir.path().to_str().unwrap(), "a.txt", true).is_err());
    }
    #[test]
    fn saves_both_versions_and_preserves_other_index_entries() {
        let (dir, version) = fixture();
        let root = dir.path().to_str().unwrap();
        let result =
            save_worktree_and_index(root, "a.txt", "edited\n", &version, |path, text, _| {
                std::fs::write(path, text).map_err(|e| e.to_string())?;
                Ok(false)
            })
            .unwrap();
        assert_eq!(
            index_text(root, "a.txt").unwrap(),
            ("edited\n".into(), result.0)
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("a.txt")).unwrap(),
            "edited\n"
        );
        assert!(!dir.path().join(".git/index.lock").exists());
        assert_eq!(index_text(root, "b.txt").unwrap().0, "keep\n");
        let mut called = false;
        assert!(
            save_worktree_and_index(root, "a.txt", "stale", &version, |_, _, _| {
                called = true;
                Ok(false)
            })
            .is_err()
        );
        assert!(!called);
    }
    #[test]
    fn write_failure_keeps_index_and_recovers_worktree() {
        let (dir, version) = fixture();
        let root = dir.path().to_str().unwrap();
        let result =
            save_worktree_and_index(root, "a.txt", "edited", &version, |path, text, rollback| {
                std::fs::write(path, text).map_err(|e| e.to_string())?;
                if rollback.is_none() {
                    Err("injected failure".into())
                } else {
                    Ok(false)
                }
            });
        assert!(result.is_err());
        assert_eq!(index_text(root, "a.txt").unwrap().1, version);
        assert_eq!(
            std::fs::read_to_string(dir.path().join("a.txt")).unwrap(),
            "base\n"
        );
        assert!(!dir.path().join(".git/index.lock").exists());
    }
    #[test]
    fn existing_index_lock_prevents_worktree_changes() {
        let (dir, version) = fixture();
        let lock = dir.path().join(".git/index.lock");
        std::fs::write(&lock, "external lock").unwrap();
        assert!(
            save_worktree_and_index(
                dir.path().to_str().unwrap(),
                "a.txt",
                "edited",
                &version,
                |_, _, _| panic!("must not write")
            )
            .is_err()
        );
        assert_eq!(std::fs::read_to_string(lock).unwrap(), "external lock");
    }
    #[test]
    fn sparse_hunks_preserve_anchors_and_bound_response_size() {
        let model = analyze("@@ -1 +1 @@\n-a\n+b\n@@ -20,0 +21,2 @@\n+x\n+y\n");
        assert_eq!(model.changes.len(), 2);
        assert_eq!(model.changes[1].left_line, 21);
        assert_eq!(model.changes[1].right_count, 2);
        let left = "same\n".repeat(30000);
        let right = format!("changed\n{}", "same\n".repeat(29999));
        assert!(compare(&left, &right).unwrap().rows.len() < 12);
        assert!(analyze("Binary files a/f and b/f differ\n").binary);
        assert!(
            analyze("old mode 100644\nnew mode 100755\n")
                .changes
                .is_empty()
        );
    }
}
