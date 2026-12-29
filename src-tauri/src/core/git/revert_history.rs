use super::{git_output_bytes, head_tree, open, safe_work_path};
use git2::{ErrorCode, Repository};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{self, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

// 磁盘记录保存在工作树的 Git 目录中，应用重启后仍然存在。
// 串行执行修改，防止重复快捷键两次消耗同一记录。
static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(Serialize, Deserialize)]
struct BackupRange {
    offset: u64,
    length: u64,
    hash: String,
}

impl BackupRange {
    fn read(&self, data: &mut Option<fs::File>) -> Result<Vec<u8>, String> {
        let file = data.as_mut().ok_or("找不到回退备份")?;
        file.seek(SeekFrom::Start(self.offset))
            .map_err(|e| e.to_string())?;
        let mut bytes = Vec::new();
        file.take(self.length)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        if bytes.len() as u64 != self.length || digest(&bytes) != self.hash {
            return Err("回退备份损坏".into());
        }
        Ok(bytes)
    }
}

#[derive(Serialize, Deserialize)]
struct Snapshot {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    work_range: Option<BackupRange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    index_range: Option<BackupRange>,
    path: String,
    content: Option<Vec<u8>>,
    #[serde(default)]
    content_file: Option<String>,
    mode: Option<u32>,
    // 保留旧版 JSON 字段，避免应用升级后无法撤销已有记录。
    staged: Option<(Vec<u8>, u32, u16, u16)>,
    #[serde(default)]
    staged_meta: Option<(u32, u16, u16)>,
    #[serde(default)]
    staged_content: Option<Vec<u8>>,
    #[serde(default)]
    staged_file: Option<String>,
    #[serde(default)]
    record_version: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reverted: Option<RevertedState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    head: Option<HeadState>,
}

type IndexMetadata = (u32, u16, u16);

#[derive(Clone, Serialize, Deserialize, PartialEq)]
struct RevertedState {
    content: Option<String>,
    mode: Option<u32>,
    staged_meta: Option<(u32, u16, u16)>,
    staged_content: Option<String>,
}

impl RevertedState {
    fn work_matches(&self, other: &Self) -> bool {
        self.content == other.content && self.mode == other.mode
    }

    fn index_matches(&self, other: &Self) -> bool {
        self.staged_meta == other.staged_meta && self.staged_content == other.staged_content
    }
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
struct HeadState {
    reference: Option<String>,
    commit: Option<String>,
}

fn head_state(repo: &Repository) -> Result<HeadState, String> {
    let head = repo.find_reference("HEAD").map_err(|e| e.to_string())?;
    let commit = match head.resolve() {
        Ok(reference) => reference.target().map(|id| id.to_string()),
        Err(e) if matches!(e.code(), ErrorCode::UnbornBranch | ErrorCode::NotFound) => None,
        Err(e) => return Err(e.to_string()),
    };
    Ok(HeadState {
        reference: head
            .symbolic_target()
            .map_err(|e| e.to_string())?
            .map(str::to_owned),
        commit,
    })
}

#[derive(Serialize, Deserialize)]
pub struct RevertRedo {
    head: HeadState,
    targets: Vec<(String, RevertedState)>,
}

fn digest(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

fn capture_index(
    repo: &Repository,
    index: &git2::Index,
    path: &str,
) -> Result<Option<(IndexMetadata, Vec<u8>)>, String> {
    if index.has_conflicts() {
        return Err("请先解决暂存区冲突".into());
    }
    index
        .get_path(Path::new(path), 0)
        .map(|entry| {
            let blob = repo.find_blob(entry.id).map_err(|e| e.to_string())?;
            Ok((
                (entry.mode, entry.flags, entry.flags_extended),
                blob.content().to_vec(),
            ))
        })
        .transpose()
}

fn capture(repo: &Repository, index: &git2::Index, path: &str) -> Result<Snapshot, String> {
    let target = safe_work_path(repo, path)?;
    let metadata = match fs::symlink_metadata(&target) {
        Ok(metadata) => Some(metadata),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.to_string()),
    };
    if metadata.as_ref().is_some_and(|m| !m.is_file()) {
        return Err(format!("无法备份非普通文件：{path}"));
    }
    #[cfg(unix)]
    let mode = {
        use std::os::unix::fs::PermissionsExt;
        metadata.as_ref().map(|m| m.permissions().mode())
    };
    #[cfg(not(unix))]
    let mode = None;
    let staged = capture_index(repo, index, path)?;
    let (staged_meta, staged_content) = staged
        .map(|(metadata, content)| (Some(metadata), Some(content)))
        .unwrap_or((None, None));
    Ok(Snapshot {
        work_range: None,
        index_range: None,
        path: path.into(),
        content: metadata
            .map(|_| fs::read(target))
            .transpose()
            .map_err(|e| e.to_string())?,
        content_file: None,
        mode,
        staged: None,
        staged_meta,
        staged_content,
        staged_file: None,
        record_version: 1,
        reverted: None,
        head: None,
    })
}

impl Snapshot {
    fn backup_state(
        &mut self,
        directory: &Path,
        data: &mut Option<fs::File>,
    ) -> Result<RevertedState, String> {
        if let Some((content, mode, flags, extended)) = self.staged.take() {
            self.staged_meta.get_or_insert((mode, flags, extended));
            self.staged_content.get_or_insert(content);
        }
        let mut state = self.state();
        if let Some(range) = &self.work_range {
            range.read(data)?;
            state.content = Some(range.hash.clone());
        }
        if let Some(range) = &self.index_range {
            range.read(data)?;
            state.staged_content = Some(range.hash.clone());
        }
        let digest_backup = |name: &str| -> Result<String, String> {
            let file = fs::File::open(directory.join(name)).map_err(|e| e.to_string())?;
            let mut hasher = blake3::Hasher::new();
            hasher.update_reader(file).map_err(|e| e.to_string())?;
            Ok(hasher.finalize().to_hex().to_string())
        };
        if let Some(name) = &self.content_file {
            state.content = Some(digest_backup(name)?);
        }
        if let Some(name) = &self.staged_file {
            state.staged_content = Some(digest_backup(name)?);
        }
        if self.staged_meta.is_some() && state.staged_content.is_none() {
            return Err(format!("回退备份内容缺失：{}", self.path));
        }
        Ok(state)
    }

    fn state(&self) -> RevertedState {
        RevertedState {
            content: self.content.as_deref().map(digest),
            mode: self.mode,
            staged_meta: self.staged_meta,
            staged_content: self.staged_content.as_deref().map(digest),
        }
    }
}

struct RestoreEntry<'a> {
    snapshot: &'a Snapshot,
    expected: &'a RevertedState,
    original: RevertedState,
    work: bool,
    index: bool,
}

impl<'a> RestoreEntry<'a> {
    fn check(
        snapshot: &'a Snapshot,
        expected: &'a RevertedState,
        current: &RevertedState,
        original: RevertedState,
        retry: bool,
    ) -> Result<Self, String> {
        let work = !current.work_matches(&original);
        let index = !current.index_matches(&original);
        if !(current.work_matches(expected) || retry && !work)
            || !(current.index_matches(expected) || retry && !index)
        {
            return Err(format!(
                "撤销 Git 回退失败，文件在回退后又有更改：{}",
                snapshot.path
            ));
        }
        Ok(Self {
            snapshot,
            expected,
            original,
            work,
            index,
        })
    }
}

fn restore(
    repo: &Repository,
    directory: &Path,
    entries: &[RestoreEntry<'_>],
    data: &mut Option<fs::File>,
) -> Result<(), String> {
    let mut index = repo.index().map_err(|e| e.to_string())?;
    for entry in entries.iter().filter(|entry| entry.work) {
        let snapshot = entry.snapshot;
        let current = capture(repo, &index, &snapshot.path)?.state();
        if current.work_matches(&entry.original) {
            continue;
        }
        if !current.work_matches(entry.expected) {
            return Err(format!("工作区文件已更改：{}", snapshot.path));
        }
        let target = safe_work_path(repo, &snapshot.path)?;
        if entry.original.content.is_some() {
            let parent = target.parent().ok_or("找不到恢复目录")?;
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            // 原子替换文件内容和权限，避免重试时把半写入的文件识别成外部编辑。
            let metadata = fs::symlink_metadata(&target).ok();
            if metadata
                .as_ref()
                .is_some_and(|meta| meta.permissions().readonly())
            {
                return Err(format!("文件为只读，无法恢复：{}", snapshot.path));
            }
            #[cfg(unix)]
            if metadata.is_some() {
                fs::OpenOptions::new()
                    .write(true)
                    .open(&target)
                    .map_err(|e| e.to_string())?;
            }
            let mut file = tempfile::Builder::new()
                .prefix(".nexusdesk-save-")
                .tempfile_in(parent)
                .map_err(|e| e.to_string())?;
            if let Some(range) = &snapshot.work_range {
                file.write_all(&range.read(data)?)
                    .map_err(|e| e.to_string())?;
            } else if let Some(name) = &snapshot.content_file {
                let mut backup = fs::File::open(directory.join(name)).map_err(|e| e.to_string())?;
                io::copy(&mut backup, &mut file).map_err(|e| e.to_string())?;
            } else if let Some(content) = &snapshot.content {
                file.write_all(content).map_err(|e| e.to_string())?;
            }
            #[cfg(unix)]
            if let Some(mode) = snapshot.mode {
                use std::os::unix::fs::PermissionsExt;
                file.as_file()
                    .set_permissions(fs::Permissions::from_mode(mode))
                    .map_err(|e| e.to_string())?;
            }
            file.as_file().sync_all().map_err(|e| e.to_string())?;
            file.persist(&target).map_err(|e| e.to_string())?;
        } else {
            remove_if_present(&target)?;
        }
    }
    if !entries.iter().any(|entry| entry.index) {
        return Ok(());
    }
    index.read(true).map_err(|e| e.to_string())?;
    let mut changed = false;
    for entry in entries.iter().filter(|entry| entry.index) {
        let snapshot = entry.snapshot;
        let (meta, content) = capture_index(repo, &index, &snapshot.path)?
            .map(|(meta, content)| (Some(meta), Some(digest(&content))))
            .unwrap_or_default();
        let current = RevertedState {
            content: None,
            mode: None,
            staged_meta: meta,
            staged_content: content,
        };
        if current.index_matches(&entry.original) {
            continue;
        }
        if !current.index_matches(entry.expected) {
            return Err(format!("暂存区文件已更改：{}", snapshot.path));
        }
        changed = true;
        if let Some((mode, flags, flags_extended)) = snapshot.staged_meta {
            let external = if let Some(range) = &snapshot.index_range {
                Some(range.read(data)?)
            } else {
                snapshot
                    .staged_file
                    .as_ref()
                    .map(|name| fs::read(directory.join(name)))
                    .transpose()
                    .map_err(|e| e.to_string())?
            };
            let content = external
                .as_ref()
                .or(snapshot.staged_content.as_ref())
                .ok_or("回退备份内容缺失")?;
            index
                .add(&git2::IndexEntry {
                    ctime: git2::IndexTime::new(0, 0),
                    mtime: git2::IndexTime::new(0, 0),
                    dev: 0,
                    ino: 0,
                    mode,
                    uid: 0,
                    gid: 0,
                    file_size: 0,
                    id: repo.blob(content).map_err(|e| e.to_string())?,
                    flags,
                    flags_extended,
                    path: snapshot.path.as_bytes().to_vec(),
                })
                .map_err(|e| e.to_string())?;
        } else {
            match index.remove_path(Path::new(&snapshot.path)) {
                Ok(()) => (),
                Err(e) if e.code() == ErrorCode::NotFound => (),
                Err(e) => return Err(e.to_string()),
            }
        }
    }
    if changed {
        index.write().map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn write_record(path: &Path, value: &impl Serialize) -> Result<(), String> {
    let directory = path.parent().ok_or("找不到回退备份目录")?;
    let mut file = tempfile::NamedTempFile::new_in(directory).map_err(|e| e.to_string())?;
    {
        let mut writer = BufWriter::new(&mut file);
        serde_json::to_writer(&mut writer, value).map_err(|e| e.to_string())?;
        writer.flush().map_err(|e| e.to_string())?;
    }
    file.as_file().sync_all().map_err(|e| e.to_string())?;
    file.persist(path).map_err(|e| e.to_string())?;
    Ok(())
}

fn read_record<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Option<T>, String> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|e| e.to_string()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

fn remove_if_present(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

fn open_clean(repo_path: &str) -> Result<Repository, String> {
    let repo = open(repo_path)?;
    if repo.state() != git2::RepositoryState::Clean {
        return Err("请先完成当前合并或变基操作".into());
    }
    Ok(repo)
}

fn record_paths(directory: &Path) -> Result<Vec<PathBuf>, String> {
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.to_string()),
    };
    let mut records = Vec::new();
    for entry in entries {
        let path = entry.map_err(|e| e.to_string())?.path();
        if path.extension().is_some_and(|ext| ext == "json") {
            records.push(path);
        }
    }
    records.sort_unstable_by(|a, b| b.cmp(a));
    Ok(records)
}

fn is_incomplete(snapshots: &[Snapshot]) -> bool {
    snapshots
        .iter()
        .any(|snapshot| snapshot.record_version > 0 && snapshot.reverted.is_none())
}

fn remove_record(record: &Path, snapshots: &[Snapshot]) -> Result<(), String> {
    fs::remove_file(record).map_err(|e| e.to_string())?;
    let _ = remove_if_present(&record.with_extension("undo"));
    let _ = remove_if_present(&record.with_extension("bin"));
    if let Some(directory) = record.parent() {
        for snapshot in snapshots {
            for name in [
                snapshot.content_file.as_ref(),
                snapshot.staged_file.as_ref(),
            ]
            .into_iter()
            .flatten()
            {
                let _ = remove_if_present(&directory.join(name));
            }
        }
    }
    Ok(())
}

pub fn revert_files(repo_path: &str, paths: &[String]) -> Result<String, String> {
    let mut seen = std::collections::HashSet::new();
    let paths: Vec<_> = paths
        .iter()
        .filter(|path| seen.insert(path.as_str()))
        .cloned()
        .collect();
    revert_files_inner(repo_path, &paths, None)
}

pub fn redo_revert(repo_path: &str, redo: &RevertRedo) -> Result<String, String> {
    let paths: Vec<_> = redo.targets.iter().map(|(path, _)| path.clone()).collect();
    revert_files_inner(repo_path, &paths, Some(redo))
}

fn revert_files_inner(
    repo_path: &str,
    paths: &[String],
    redo: Option<&RevertRedo>,
) -> Result<String, String> {
    let _lock = LOCK.lock().map_err(|e| e.to_string())?;
    if paths.is_empty() {
        return Ok(String::new());
    }
    let repo = open_clean(repo_path)?;
    let head = head_state(&repo)?;
    if redo.is_some_and(|redo| redo.head != head) {
        return Err("重做 Git 回退失败，HEAD 已变更".into());
    }
    let directory = repo.path().join("nexusdesk-revert-history");
    fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
    let id = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_nanos();
    let record_id = format!("{id:039}");
    let record = directory.join(format!("{record_id}.json"));
    let mut index = repo.index().map_err(|e| e.to_string())?;
    let mut snapshots = Vec::with_capacity(paths.len());
    let mut originals = Vec::with_capacity(paths.len());
    let mut data = tempfile::NamedTempFile::new_in(&directory).map_err(|e| e.to_string())?;
    let mut offset = 0;
    {
        let mut writer = BufWriter::new(&mut data);
        // 小记录仍可内联，整批共用上限，避免内存随文件内容总量增长。
        let mut budget = 4096;
        let mut append = |bytes: &mut Option<Vec<u8>>,
                          hash: &Option<String>|
         -> Result<Option<BackupRange>, String> {
            let Some(content) = bytes else {
                return Ok(None);
            };
            if content.len() <= budget {
                budget -= content.len();
                return Ok(None);
            }
            let length = content.len() as u64;
            writer.write_all(content).map_err(|e| e.to_string())?;
            *bytes = None;
            let range = BackupRange {
                offset,
                length,
                hash: hash.clone().ok_or("缺少备份摘要")?,
            };
            offset += length;
            Ok(Some(range))
        };
        for path in paths {
            let mut snapshot = capture(&repo, &index, path)?;
            let state = snapshot.state();
            snapshot.work_range = append(&mut snapshot.content, &state.content)?;
            snapshot.index_range = append(&mut snapshot.staged_content, &state.staged_content)?;
            if snapshot.work_range.is_some() || snapshot.index_range.is_some() {
                snapshot.record_version = 2;
            }
            originals.push(state);
            snapshots.push(snapshot);
        }
        writer.flush().map_err(|e| e.to_string())?;
    }
    if let Some(redo) = redo {
        for ((path, expected), current) in redo.targets.iter().zip(&originals) {
            if expected != current {
                return Err(format!("重做 Git 回退失败，文件在撤销后又有更改：{path}"));
            }
        }
    }
    snapshots[0].head = Some(head.clone());
    if offset > 0 {
        data.as_file().sync_all().map_err(|e| e.to_string())?;
        data.persist_noclobber(record.with_extension("bin"))
            .map_err(|e| e.to_string())?;
    }
    if let Err(error) = write_record(&record, &snapshots) {
        if offset > 0 {
            let _ = remove_if_present(&record.with_extension("bin"));
        }
        return Err(error);
    }
    let mut apply = || -> Result<(), String> {
        let tree = head_tree(&repo)?;
        // 限制校验与写入之间的时间窗口，外部 Git 命令执行后强制重读索引。
        for (batch, states) in snapshots.chunks_mut(256).zip(originals.chunks(256)) {
            index.read(true).map_err(|e| e.to_string())?;
            let mut tracked = Vec::new();
            let mut added = Vec::new();
            for (snapshot, original) in batch.iter().zip(states) {
                let path = &snapshot.path;
                if capture(&repo, &index, path)?.state() != *original {
                    return Err(format!("回退过程中目标文件已变更：{path}"));
                }
                match tree.as_ref().map(|t| t.get_path(Path::new(path))) {
                    Some(Ok(entry)) if entry.kind() == Some(git2::ObjectType::Blob) => {
                        tracked.extend_from_slice(path.as_bytes());
                        tracked.push(0);
                    }
                    Some(Ok(_)) => return Err(format!("无法回退非普通文件：{path}")),
                    Some(Err(e)) if e.code() != ErrorCode::NotFound => return Err(e.to_string()),
                    _ => added.push((path, original)),
                }
            }
            if repo.state() != git2::RepositoryState::Clean || head_state(&repo)? != head {
                return Err("回退过程中 HEAD 或仓库状态已变更".into());
            }
            if !tracked.is_empty() {
                let mut list =
                    tempfile::NamedTempFile::new_in(&directory).map_err(|e| e.to_string())?;
                list.write_all(&tracked).map_err(|e| e.to_string())?;
                let spec = format!(
                    "--pathspec-from-file={}",
                    list.path().to_str().ok_or("路径编码无效")?
                );
                git_output_bytes(
                    repo.workdir().ok_or("Bare repository")?,
                    &[
                        "--literal-pathspecs",
                        "checkout",
                        &tree.as_ref().ok_or("缺少 HEAD")?.id().to_string(),
                        &spec,
                        "--pathspec-file-nul",
                    ],
                )?;
                index.read(true).map_err(|e| e.to_string())?;
            }
            let mut changed = false;
            for (path, original) in added {
                if capture(&repo, &index, path)?.state() != *original || head_state(&repo)? != head
                {
                    return Err(format!("回退过程中 HEAD 或目标文件已变更：{path}"));
                }
                if original.content.is_some() {
                    remove_if_present(&safe_work_path(&repo, path)?)?;
                }
                if original.staged_meta.is_some() {
                    index
                        .remove_path(Path::new(path))
                        .map_err(|e| e.to_string())?;
                    changed = true;
                }
            }
            if changed {
                index.write().map_err(|e| e.to_string())?;
            }
            for snapshot in batch {
                snapshot.reverted = Some(capture(&repo, &index, &snapshot.path)?.state());
            }
        }
        write_record(&record, &snapshots)
    };
    apply()
        .map_err(|error| format!("{error}\n请检查文件状态后，对仍需回退的文件重新执行回退。"))?;
    Ok(record_id)
}

pub fn undo_revert(repo_path: &str) -> Result<Vec<String>, String> {
    Ok(undo_revert_record_inner(repo_path, None)?.0)
}

pub fn undo_revert_record(repo_path: &str, record_id: &str) -> Result<Vec<String>, String> {
    Ok(undo_revert_record_inner(repo_path, Some(record_id))?.0)
}

pub fn undo_revert_record_with_redo(
    repo_path: &str,
    record_id: &str,
) -> Result<RevertRedo, String> {
    undo_revert_record_inner(repo_path, Some(record_id))?
        .1
        .ok_or_else(|| "找不到可重做的 Git 回退".into())
}

fn undo_revert_record_inner(
    repo_path: &str,
    record_id: Option<&str>,
) -> Result<(Vec<String>, Option<RevertRedo>), String> {
    let _lock = LOCK.lock().map_err(|e| e.to_string())?;
    let repo = open_clean(repo_path)?;
    let directory = repo.path().join("nexusdesk-revert-history");
    for record in record_paths(&directory)? {
        if record_id.is_some_and(|id| record.file_stem().and_then(|stem| stem.to_str()) != Some(id))
        {
            continue;
        }
        let Some(mut snapshots) = read_record::<Vec<Snapshot>>(&record)? else {
            continue;
        };
        if is_incomplete(&snapshots) {
            if record_id.is_some() {
                return Err("回退尚未完成，无法撤销此记录".into());
            }
            continue;
        }
        let mut data = if snapshots
            .iter()
            .any(|s| s.work_range.is_some() || s.index_range.is_some())
        {
            Some(fs::File::open(record.with_extension("bin")).map_err(|e| e.to_string())?)
        } else {
            None
        };
        let originals = snapshots
            .iter_mut()
            .map(|snapshot| snapshot.backup_state(&directory, &mut data))
            .collect::<Result<Vec<_>, _>>()?;
        let redo_head = if record_id.is_some() {
            Some(
                match snapshots
                    .first_mut()
                    .and_then(|snapshot| snapshot.head.take())
                {
                    Some(head) => head,
                    None => head_state(&repo)?,
                },
            )
        } else {
            None
        };
        let undo_marker = record.with_extension("undo");
        let retry = undo_marker.try_exists().map_err(|e| e.to_string())?;
        let index = repo.index().map_err(|e| e.to_string())?;
        let current = snapshots
            .iter()
            .map(|snapshot| capture(&repo, &index, &snapshot.path).map(|s| s.state()))
            .collect::<Result<Vec<_>, _>>()?;
        let plan = snapshots
            .iter()
            .zip(&current)
            .zip(originals)
            .map(|((snapshot, current), original)| {
                // 旧版记录没有回退后的状态，沿用已有记录的恢复行为。
                RestoreEntry::check(
                    snapshot,
                    snapshot.reverted.as_ref().unwrap_or(current),
                    current,
                    original,
                    retry,
                )
            })
            .collect::<Result<Vec<_>, _>>()?;
        if !retry {
            write_record(&undo_marker, &())?;
        }
        restore(&repo, &directory, &plan, &mut data)?;
        drop(data);
        let redo = redo_head.map(|head| RevertRedo {
            head,
            targets: plan
                .into_iter()
                .map(|entry| (entry.snapshot.path.clone(), entry.original))
                .collect(),
        });
        remove_record(&record, &snapshots)?;
        return Ok((
            snapshots
                .into_iter()
                .map(|snapshot| snapshot.path)
                .collect(),
            redo,
        ));
    }
    if record_id.is_some() {
        return Err("撤销 Git 回退失败，找不到对应的回退记录".into());
    }
    Ok((Vec::new(), None))
}
