use git2::Repository;
use nexusdesk_lib::core::git::*;
use std::path::Path;

mod tests {
    use super::*;
    use nexusdesk_lib::core::text_file::TextEncoding;

    #[test]
    fn libgit2_supports_https_and_ssh_remotes() {
        let version = git2::Version::get();
        assert!(version.https(), "libgit2 未启用 HTTPS 支持");
        assert!(version.ssh(), "libgit2 未启用 SSH 支持");
    }

    #[test]
    fn revision_text_reads_the_selected_commit() {
        let f = Fixture::new();
        f.write("历史文本  \n无结尾换行");
        stage(f.path(), "note.md", true).unwrap();
        let original = commit(f.path(), "original").unwrap();
        f.write("");
        stage(f.path(), "note.md", true).unwrap();
        let empty = commit(f.path(), "empty").unwrap();
        std::fs::remove_file(f.0.join("note.md")).unwrap();
        stage(f.path(), "note.md", true).unwrap();
        let deleted = commit(f.path(), "deleted").unwrap();
        f.write("working");

        assert_eq!(
            revision_text(f.path(), &original, "note.md", None).unwrap(),
            "历史文本  \n无结尾换行"
        );
        assert_eq!(
            revision_text(f.path(), &empty, "note.md", None).unwrap(),
            ""
        );
        assert!(revision_text(f.path(), &deleted, "note.md", None).is_err());
        assert!(index_text(f.path(), "note.md").is_err());
        assert_eq!(
            std::fs::read_to_string(f.0.join("note.md")).unwrap(),
            "working"
        );
    }

    #[test]
    fn revision_text_uses_git_checkout_conversion_and_history_encoding() {
        let f = Fixture::new();
        std::fs::write(f.0.join(".gitattributes"), "note.md text eol=crlf\n").unwrap();
        let path = f.0.join("note.md");
        std::fs::write(&path, b"\xd6\xd0\xce\xc4\nnext\n").unwrap();
        stage_many(f.path(), &[".gitattributes".into(), "note.md".into()], true).unwrap();
        let gb18030 = commit(f.path(), "gb18030").unwrap();
        assert!(revision_text(f.path(), &gb18030, "note.md", None).is_err());
        assert_eq!(
            revision_text(f.path(), &gb18030, "note.md", Some(TextEncoding::Gb18030)).unwrap(),
            "中文\r\nnext\r\n"
        );

        // 含 BOM 的历史版本可以使用不同于当前文件的编码。
        f.write("\u{feff}另一版本\n");
        stage(f.path(), "note.md", true).unwrap();
        let bom = commit(f.path(), "bom").unwrap();
        assert_eq!(
            revision_text(f.path(), &bom, "note.md", Some(TextEncoding::Gb18030)).unwrap(),
            "另一版本\r\n"
        );
    }

    #[test]
    fn revision_text_preserves_worktree_when_a_filter_fails_or_lfs_returns_a_pointer() {
        let f = Fixture::new();
        std::fs::write(f.0.join(".gitattributes"), "note.md filter=test\n").unwrap();
        f.write(&format!(
            "version https://git-lfs.github.com/spec/v1\noid sha256:{}\nsize 7\n",
            "0".repeat(64)
        ));
        stage_many(f.path(), &[".gitattributes".into(), "note.md".into()], true).unwrap();
        let id = commit(f.path(), "pointer").unwrap();
        f.write("working");
        let repo = Repository::open(f.path()).unwrap();
        let mut config = repo.config().unwrap();
        config.set_str("filter.test.smudge", "cat").unwrap();
        let error =
            revision_text(f.path(), &id, "note.md", Some(TextEncoding::Utf16LeNoBom)).unwrap_err();
        assert!(error.contains("Git LFS 文件内容未展开"), "{error}");

        config.set_str("filter.test.smudge", "exit 1").unwrap();
        let error = revision_text(f.path(), &id, "note.md", None).unwrap_err();
        assert!(error.contains("无法读取 Git 工作区版本"), "{error}");
        assert_eq!(
            std::fs::read_to_string(f.0.join("note.md")).unwrap(),
            "working"
        );
    }

    #[test]
    fn selected_line_counts_follow_index_and_clear_on_unstage() {
        let f = Fixture::new();
        f.write("first\nsecond\n");
        stage(f.path(), "note.md", true).unwrap();
        let stats = staged_stats(f.path()).unwrap();
        assert_eq!((stats.additions, stats.deletions), (2, 0));
        commit(f.path(), "initial").unwrap();
        f.write("first\nreplacement\nextra");
        stage(f.path(), "note.md", true).unwrap();
        f.write("unstaged\n");
        let stats = staged_stats(f.path()).unwrap();
        let files = get_status(f.path()).unwrap();
        assert!(files[0].staged && files[0].unstaged);
        assert_eq!((stats.additions, stats.deletions), (2, 1));
        stage(f.path(), "note.md", false).unwrap();
        let stats = staged_stats(f.path()).unwrap();
        assert_eq!((stats.additions, stats.deletions), (0, 0));
        std::fs::remove_file(f.0.join("note.md")).unwrap();
        stage(f.path(), "note.md", true).unwrap();
        let stats = staged_stats(f.path()).unwrap();
        assert_eq!((stats.additions, stats.deletions), (0, 2));
    }

    #[test]
    fn selected_line_counts_exclude_binary_and_handle_literal_paths() {
        let f = Fixture::new();
        std::fs::write(f.0.join("[中文].txt"), "one\ntwo").unwrap();
        std::fs::write(f.0.join("binary.dat"), [0, 1, 2, 0, 10]).unwrap();
        stage_many(f.path(), &["[中文].txt".into(), "binary.dat".into()], true).unwrap();
        let stats = staged_stats(f.path()).unwrap();
        assert_eq!((stats.additions, stats.deletions, stats.binary), (2, 0, 1));
    }

    #[test]
    fn bracket_paths_revert_and_undo_without_changing_neighbors() {
        for path in ["[.id].astro", "[...id].astro", "[docs]/[id].astro"] {
            for staged in [false, true] {
                let f = Fixture::new();
                let target = f.0.join(path);
                std::fs::create_dir_all(target.parent().unwrap()).unwrap();
                std::fs::write(&target, "original\n").unwrap();
                f.write("neighbor\n");
                stage_many(f.path(), &[path.into(), "note.md".into()], true).unwrap();
                commit(f.path(), "initial").unwrap();
                std::fs::write(&target, "edited\n").unwrap();
                if staged {
                    stage(f.path(), path, true).unwrap();
                    std::fs::write(&target, "working\n").unwrap();
                }
                f.write("neighbor staged\n");
                stage(f.path(), "note.md", true).unwrap();
                revert_files(f.path(), &[path.into()]).unwrap();
                assert_eq!(std::fs::read_to_string(&target).unwrap(), "original\n");
                assert_eq!(index_text(f.path(), path).unwrap().0, "original\n");
                assert_eq!(
                    index_text(f.path(), "note.md").unwrap().0,
                    "neighbor staged\n"
                );
                undo_revert(f.path()).unwrap();
                assert_eq!(
                    std::fs::read_to_string(&target).unwrap(),
                    if staged { "working\n" } else { "edited\n" }
                );
                assert_eq!(
                    index_text(f.path(), path).unwrap().0,
                    if staged { "edited\n" } else { "original\n" }
                );
            }
        }
    }

    #[test]
    fn unstage_bracket_path_preserves_matching_neighbor_and_worktree() {
        let f = Fixture::new();
        let paths = ["[id].astro".to_owned(), "i.astro".to_owned()];
        for path in &paths {
            std::fs::write(f.0.join(path), "original\n").unwrap();
        }
        stage_many(f.path(), &paths, true).unwrap();
        commit(f.path(), "initial").unwrap();
        for path in &paths {
            std::fs::write(f.0.join(path), "edited\n").unwrap();
        }
        stage_many(f.path(), &paths, true).unwrap();
        stage(f.path(), &paths[0], false).unwrap();
        assert_eq!(index_text(f.path(), &paths[0]).unwrap().0, "original\n");
        assert_eq!(index_text(f.path(), &paths[1]).unwrap().0, "edited\n");
        assert_eq!(
            std::fs::read_to_string(f.0.join(&paths[0])).unwrap(),
            "edited\n"
        );
        std::fs::remove_file(f.0.join(&paths[0])).unwrap();
        revert_files(f.path(), &paths[..1]).unwrap();
        assert_eq!(
            std::fs::read_to_string(f.0.join(&paths[0])).unwrap(),
            "original\n"
        );
        assert_eq!(index_text(f.path(), &paths[1]).unwrap().0, "edited\n");
    }

    struct Fixture(std::path::PathBuf);
    impl Fixture {
        fn new() -> Self {
            static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let serial = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "nexusdesk-git-{}-{}-{serial}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            let repo = Repository::init(&path).unwrap();
            let mut config = repo.config().unwrap();
            config.set_str("user.name", "Test").unwrap();
            config.set_str("user.email", "test@example.com").unwrap();
            config.set_bool("core.autocrlf", false).unwrap();
            Self(path)
        }
        fn path(&self) -> &str {
            self.0.to_str().unwrap()
        }
        fn write(&self, content: &str) {
            std::fs::write(self.0.join("note.md"), content).unwrap();
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    #[test]
    fn batch_stage_handles_unborn_head_duplicates_deletions_and_partial_edits() {
        let f = Fixture::new();
        f.write("first");
        std::fs::write(f.0.join("other.md"), "other").unwrap();
        let paths = vec![
            "note.md".to_owned(),
            "other.md".to_owned(),
            "note.md".to_owned(),
        ];
        stage_many(f.path(), &paths, true).unwrap();
        assert!(get_status(f.path()).unwrap().iter().all(|file| file.staged));
        stage_many(f.path(), &paths, false).unwrap();
        assert!(
            get_status(f.path())
                .unwrap()
                .iter()
                .all(|file| !file.staged)
        );
        stage_many(f.path(), &paths, true).unwrap();
        commit(f.path(), "initial").unwrap();
        f.write("second");
        std::fs::remove_file(f.0.join("other.md")).unwrap();
        stage_many(f.path(), &paths, true).unwrap();
        f.write("third");
        let files = get_status(f.path()).unwrap();
        let note = files.iter().find(|file| file.path == "note.md").unwrap();
        assert!(note.staged && note.unstaged);
        assert!(
            files
                .iter()
                .find(|file| file.path == "other.md")
                .unwrap()
                .staged
        );
        stage_many(f.path(), &paths, false).unwrap();
        assert!(
            get_status(f.path())
                .unwrap()
                .iter()
                .all(|file| !file.staged)
        );
        assert_eq!(
            std::fs::read_to_string(f.0.join("note.md")).unwrap(),
            "third"
        );
        assert!(!f.0.join("other.md").exists());
    }

    #[test]
    fn batch_stage_validates_before_writing_and_preserves_other_staged_files() {
        let f = Fixture::new();
        f.write("note");
        std::fs::write(f.0.join("keep.md"), "keep").unwrap();
        std::fs::write(f.0.join(".gitignore"), "*.tmp\n").unwrap();
        std::fs::write(f.0.join("ignored.tmp"), "ignored").unwrap();
        stage(f.path(), "keep.md", true).unwrap();
        for invalid in ["ignored.tmp", "../outside", ".git/config"] {
            assert!(stage_many(f.path(), &["note.md".into(), invalid.into()], true).is_err());
            let repo = Repository::discover(f.path()).unwrap();
            let index = repo.index().unwrap();
            assert!(index.get_path(Path::new("note.md"), 0).is_none());
            assert!(index.get_path(Path::new("keep.md"), 0).is_some());
        }
        stage_many(f.path(), &["note.md".into()], true).unwrap();
        stage_many(f.path(), &["note.md".into()], false).unwrap();
        let repo = Repository::discover(f.path()).unwrap();
        assert!(
            repo.index()
                .unwrap()
                .get_path(Path::new("keep.md"), 0)
                .is_some()
        );
    }

    #[test]
    fn mixed_index_update_writes_once_and_preserves_selection_on_failure() {
        let f = Fixture::new();
        f.write("note");
        std::fs::write(f.0.join("other.md"), "other").unwrap();
        stage(f.path(), "note.md", true).unwrap();
        let note = ["note.md".into()];
        assert!(update_index(f.path(), &note, &note).is_err());
        assert!(update_index(f.path(), &["missing.md".into()], &note).is_err());
        let staged = || {
            get_status(f.path())
                .unwrap()
                .into_iter()
                .filter(|file| file.staged)
                .map(|file| file.path)
                .collect::<Vec<_>>()
        };
        assert_eq!(staged(), ["note.md"]);
        update_index(f.path(), &["other.md".into()], &note).unwrap();
        assert_eq!(staged(), ["other.md"]);
    }

    #[test]
    fn batch_stage_rejects_conflicts_without_staging_other_paths() {
        let f = Fixture::new();
        f.write("base");
        stage(f.path(), "note.md", true).unwrap();
        commit(f.path(), "initial").unwrap();
        let repo = Repository::discover(f.path()).unwrap();
        let mut index = repo.index().unwrap();
        let entries: Vec<_> = (1..=3)
            .map(|stage| {
                let mut entry = index.get_path(Path::new("note.md"), 0).unwrap();
                entry.flags = (entry.flags & !0x3000) | (stage << 12);
                entry
            })
            .collect();
        index.remove_path(Path::new("note.md")).unwrap();
        for entry in entries {
            index.add(&entry).unwrap();
        }
        index.write().unwrap();
        assert!(index.has_conflicts());
        std::fs::write(f.0.join("a.md"), "new").unwrap();
        for staged in [true, false] {
            assert!(stage_many(f.path(), &["a.md".into(), "note.md".into()], staged).is_err());
        }
        let index = repo.index().unwrap();
        assert!(index.has_conflicts());
        assert!(index.get_path(Path::new("a.md"), 0).is_none());
    }

    #[test]
    fn path_history_filters_before_limiting_and_respects_directory_boundaries() {
        let f = Fixture::new();
        std::fs::create_dir(f.0.join("notes")).unwrap();
        std::fs::create_dir(f.0.join("notes-other")).unwrap();
        std::fs::write(f.0.join("notes/a.md"), "first").unwrap();
        stage(f.path(), "notes/a.md", true).unwrap();
        let first = commit(f.path(), "scoped first").unwrap();
        std::fs::write(f.0.join("notes-other/b.md"), "outside").unwrap();
        stage(f.path(), "notes-other/b.md", true).unwrap();
        commit(f.path(), "unrelated latest").unwrap();
        for path in [f.0.join("notes"), f.0.join("notes/a.md")] {
            let history = path_history(path.to_str().unwrap(), 1).unwrap();
            assert_eq!(history.entries.len(), 1);
            assert_eq!(history.entries[0].commit.id, first);
            assert_eq!(history.entries[0].changes[0].path, "notes/a.md");
        }
        assert_eq!(path_history(f.path(), 100).unwrap().entries.len(), 2);
    }
    #[test]
    fn status_provides_real_worktree_paths_when_opened_from_a_subdirectory() {
        let f = Fixture::new();
        f.write("editable\n");
        let nested = f.0.join("nested");
        std::fs::create_dir(&nested).unwrap();
        let statuses = get_status(nested.to_str().unwrap()).unwrap();
        let file = statuses.iter().find(|file| file.path == "note.md").unwrap();
        assert!(Path::new(&file.worktree_path).is_absolute());
        assert_eq!(
            std::fs::read_to_string(&file.worktree_path).unwrap(),
            "editable\n"
        );
        std::fs::write(&file.worktree_path, "edited\n").unwrap();
        assert_eq!(
            std::fs::read_to_string(f.0.join("note.md")).unwrap(),
            "edited\n"
        );
    }
    #[test]
    fn status_clears_after_file_is_rewritten_to_head_content() {
        let f = Fixture::new();
        f.write("original\n");
        stage(f.path(), "note.md", true).unwrap();
        commit(f.path(), "initial").unwrap();
        std::fs::write(f.0.join("note.md"), "edited\n").unwrap();
        assert!(!get_status(f.path()).unwrap().is_empty());
        std::fs::write(f.0.join("note.md"), "original\n").unwrap();
        assert!(get_status(f.path()).unwrap().is_empty());
        assert!(
            status_snapshot(f.path())
                .unwrap()
                .tree
                .iter()
                .all(|entry| entry.status == "clean")
        );
    }
    #[test]
    fn ignore_directory_preserves_tracked_and_unstages_new_files() {
        let f = Fixture::new();
        std::fs::create_dir_all(f.0.join("docs/nested")).unwrap();
        std::fs::write(f.0.join("docs/tracked.md"), "original").unwrap();
        stage(f.path(), "docs/tracked.md", true).unwrap();
        commit(f.path(), "initial").unwrap();
        std::fs::write(f.0.join("docs/tracked.md"), "modified").unwrap();
        stage(f.path(), "docs/tracked.md", true).unwrap();
        std::fs::write(f.0.join("docs/nested/new.md"), "new").unwrap();
        stage(f.path(), "docs/nested/new.md", true).unwrap();
        std::fs::write(f.0.join("outside.md"), "outside").unwrap();
        ignore_file(f.path(), "docs/").unwrap();
        ignore_file(f.path(), "docs/").unwrap();
        assert_eq!(
            std::fs::read_to_string(f.0.join(".gitignore")).unwrap(),
            "/docs/\n"
        );
        let status = get_status(f.path()).unwrap();
        assert!(
            status
                .iter()
                .any(|f| f.path == "docs/tracked.md" && f.staged)
        );
        assert!(!status.iter().any(|f| f.path == "docs/nested/new.md"));
        assert!(status.iter().any(|f| f.path == "outside.md"));
        assert!(f.0.join("docs/nested/new.md").exists());
    }

    #[test]
    fn persistent_revert_undo_restores_multiple_operations_and_index() {
        let f = Fixture::new();
        f.write("original");
        stage(f.path(), "note.md", true).unwrap();
        commit(f.path(), "initial").unwrap();
        let staged = "staged\n".repeat(160_000);
        f.write(&staged);
        stage(f.path(), "note.md", true).unwrap();
        f.write("working");
        let binary = [0, 255, 128, 10].repeat(270_000);
        std::fs::write(f.0.join("new.bin"), &binary).unwrap();
        revert_files(f.path(), &["note.md".into(), "new.bin".into()]).unwrap();
        assert_eq!(
            std::fs::read_to_string(f.0.join("note.md")).unwrap(),
            "original"
        );
        assert!(!f.0.join("new.bin").exists());
        std::fs::remove_file(f.0.join("note.md")).unwrap();
        revert_files(f.path(), &["note.md".into()]).unwrap();
        // 重启后，仅凭新建的仓库句柄和磁盘记录即可重放。
        std::fs::write(f.0.join("other.md"), "unrelated").unwrap();
        stage(f.path(), "other.md", true).unwrap();
        assert_eq!(undo_revert(f.path()).unwrap(), vec!["note.md"]);
        assert!(!f.0.join("note.md").exists());
        assert!(undo_revert(f.path()).is_err());
        f.write("original");
        assert_eq!(undo_revert(f.path()).unwrap(), vec!["note.md", "new.bin"]);
        assert_eq!(std::fs::read(f.0.join("new.bin")).unwrap(), binary);
        assert_eq!(
            std::fs::read_to_string(f.0.join("note.md")).unwrap(),
            "working"
        );
        let repo = Repository::discover(f.path()).unwrap();
        let index = repo.index().unwrap();
        let entry = index.get_path(Path::new("note.md"), 0).unwrap();
        assert_eq!(
            repo.find_blob(entry.id).unwrap().content(),
            staged.as_bytes()
        );
        assert!(index.get_path(Path::new("other.md"), 0).is_some());
        assert!(index.get_path(Path::new("new.bin"), 0).is_none());
        assert!(undo_revert(f.path()).unwrap().is_empty());
    }

    #[test]
    fn revert_batches_preserve_unselected_files_and_binary_backups() {
        let f = Fixture::new();
        let mut paths: Vec<_> = (0..513).map(|i| format!("文件 [{i}].bin")).collect();
        for path in &paths {
            std::fs::write(f.0.join(path), b"base").unwrap();
        }
        stage_many(f.path(), &paths, true).unwrap();
        commit(f.path(), "initial").unwrap();
        for path in &paths {
            std::fs::write(f.0.join(path), [0, 1, 255, 2, 3, 4]).unwrap();
        }
        let last = paths.last().unwrap().clone();
        std::fs::write(f.0.join(&last), vec![7; 8192]).unwrap();
        std::fs::write(f.0.join("added.bin"), b"new").unwrap();
        f.write("keep");
        stage_many(
            f.path(),
            &[last.clone(), "added.bin".into(), "note.md".into()],
            true,
        )
        .unwrap();
        std::fs::write(f.0.join(&last), vec![8; 8192]).unwrap();
        std::fs::remove_file(f.0.join(&paths[0])).unwrap();
        paths.push("added.bin".into());
        let start = std::time::Instant::now();
        let id = revert_files(f.path(), &paths).unwrap();
        eprintln!("批量回退 {} 个文件耗时 {:?}", paths.len(), start.elapsed());
        for path in &paths[..paths.len() - 1] {
            assert_eq!(std::fs::read(f.0.join(path)).unwrap(), b"base");
        }
        assert!(!f.0.join("added.bin").exists());
        assert_eq!(index_text(f.path(), "note.md").unwrap().0, "keep");
        let data =
            f.0.join(".git/nexusdesk-revert-history")
                .join(format!("{id}.bin"));
        let bytes = std::fs::read(&data).unwrap();
        std::fs::write(&data, &bytes[..bytes.len() - 1]).unwrap();
        assert!(undo_revert_record(f.path(), &id).is_err());
        assert_eq!(std::fs::read(f.0.join(&paths[0])).unwrap(), b"base");
        std::fs::write(&data, bytes).unwrap();
        let redo = undo_revert_record_with_redo(f.path(), &id).unwrap();
        assert!(!data.exists());
        assert!(!f.0.join(&paths[0]).exists());
        assert_eq!(std::fs::read(f.0.join(&last)).unwrap(), vec![8; 8192]);
        assert_eq!(
            index_text(f.path(), &last).unwrap().0.as_bytes(),
            vec![7; 8192]
        );
        assert_eq!(index_text(f.path(), "added.bin").unwrap().0, "new");
        redo_revert(f.path(), &redo).unwrap();
        assert_eq!(std::fs::read(f.0.join(&last)).unwrap(), b"base");
    }

    #[test]
    fn revert_undo_reads_legacy_backup_fields() {
        let f = Fixture::new();
        f.write("base");
        stage(f.path(), "note.md", true).unwrap();
        commit(f.path(), "initial").unwrap();
        let directory = f.0.join(".git").join("nexusdesk-revert-history");
        std::fs::create_dir(&directory).unwrap();
        let record = serde_json::json!([{
            "path": "note.md",
            "content": b"legacy worktree",
            "mode": null,
            "staged": [b"legacy index", 0o100644, 7, 0]
        }]);
        std::fs::write(
            directory.join("legacy.json"),
            serde_json::to_vec(&record).unwrap(),
        )
        .unwrap();
        assert_eq!(undo_revert(f.path()).unwrap(), ["note.md"]);
        assert_eq!(
            std::fs::read(f.0.join("note.md")).unwrap(),
            b"legacy worktree"
        );
        assert_eq!(index_text(f.path(), "note.md").unwrap().0, "legacy index");
    }

    #[test]
    fn revert_backup_validation_preserves_files_and_failed_undo_can_retry() {
        let f = Fixture::new();
        f.write("original");
        stage(f.path(), "note.md", true).unwrap();
        commit(f.path(), "initial").unwrap();
        f.write("keep");
        assert!(revert_files(f.path(), &["note.md".into(), "../outside".into()]).is_err());
        assert_eq!(
            std::fs::read_to_string(f.0.join("note.md")).unwrap(),
            "keep"
        );
        revert_files(f.path(), &["note.md".into()]).unwrap();
        std::fs::remove_file(f.0.join("note.md")).unwrap();
        std::fs::create_dir(f.0.join("note.md")).unwrap();
        assert!(undo_revert(f.path()).is_err());
        std::fs::remove_dir(f.0.join("note.md")).unwrap();
        f.write("original");
        undo_revert(f.path()).unwrap();
        assert_eq!(
            std::fs::read_to_string(f.0.join("note.md")).unwrap(),
            "keep"
        );
    }

    #[test]
    fn revert_record_checks_worktree_and_index_and_reports_missing_records() {
        let f = Fixture::new();
        let paths = ["note.md".into()];
        assert!(undo_revert_record(f.path(), "missing").is_err());
        assert!(undo_revert(f.path()).unwrap().is_empty());
        f.write("original");
        stage(f.path(), "note.md", true).unwrap();
        commit(f.path(), "initial").unwrap();
        f.write("staged");
        stage(f.path(), "note.md", true).unwrap();
        f.write("working");
        let id = revert_files(f.path(), &paths).unwrap();

        f.write("later");
        assert!(undo_revert_record(f.path(), &id).is_err());
        assert_eq!(std::fs::read(f.0.join("note.md")).unwrap(), b"later");
        stage(f.path(), "note.md", true).unwrap();
        f.write("original");
        assert!(undo_revert(f.path()).is_err());
        stage(f.path(), "note.md", false).unwrap();

        assert_eq!(undo_revert_record(f.path(), &id).unwrap(), paths);
        assert_eq!(std::fs::read(f.0.join("note.md")).unwrap(), b"working");
        assert_eq!(index_text(f.path(), "note.md").unwrap().0, "staged");
        assert!(undo_revert_record(f.path(), &id).is_err());
    }

    #[test]
    fn revert_undo_resumes_after_index_lock() {
        let f = Fixture::new();
        f.write("base");
        stage(f.path(), "note.md", true).unwrap();
        commit(f.path(), "initial").unwrap();
        f.write("staged");
        stage(f.path(), "note.md", true).unwrap();
        f.write("working");
        let id = revert_files(f.path(), &["note.md".into()]).unwrap();
        let lock = f.0.join(".git").join("index.lock");
        std::fs::write(&lock, []).unwrap();
        assert!(undo_revert_record(f.path(), &id).is_err());
        assert_eq!(std::fs::read(f.0.join("note.md")).unwrap(), b"working");
        assert_eq!(index_text(f.path(), "note.md").unwrap().0, "base");
        std::fs::remove_file(lock).unwrap();
        f.write("external edit");
        assert!(undo_revert_record(f.path(), &id).is_err());
        assert_eq!(
            std::fs::read(f.0.join("note.md")).unwrap(),
            b"external edit"
        );
        f.write("working");
        assert_eq!(undo_revert_record(f.path(), &id).unwrap(), ["note.md"]);
        assert_eq!(index_text(f.path(), "note.md").unwrap().0, "staged");
    }

    #[test]
    fn revert_redo_checks_all_targets_and_head_before_writing() {
        let f = Fixture::new();
        let paths = ["note.md".into(), "second.md".into()];
        let second = f.0.join("second.md");
        f.write("base");
        std::fs::write(&second, "base").unwrap();
        stage_many(f.path(), &paths, true).unwrap();
        commit(f.path(), "initial").unwrap();
        f.write("working");
        std::fs::write(&second, "working").unwrap();
        let id = revert_files(f.path(), &paths).unwrap();
        let redo = undo_revert_record_with_redo(f.path(), &id).unwrap();
        std::fs::write(&second, "later").unwrap();
        assert!(redo_revert(f.path(), &redo).is_err());
        assert_eq!(std::fs::read(f.0.join("note.md")).unwrap(), b"working");
        assert_eq!(std::fs::read(&second).unwrap(), b"later");
        stage(f.path(), "second.md", true).unwrap();
        std::fs::write(&second, "working").unwrap();
        assert!(redo_revert(f.path(), &redo).is_err());
        stage(f.path(), "second.md", false).unwrap();

        let repo = Repository::open(&f.0).unwrap();
        let head = repo.head().unwrap();
        let original_ref = head.name().unwrap();
        let original_commit = head.peel_to_commit().unwrap();
        repo.branch("review-other", &original_commit, false)
            .unwrap();
        repo.set_head("refs/heads/review-other").unwrap();
        assert!(redo_revert(f.path(), &redo).unwrap_err().contains("HEAD"));
        repo.set_head(original_ref).unwrap();
        std::fs::write(f.0.join("unrelated.md"), "keep").unwrap();
        stage(f.path(), "unrelated.md", true).unwrap();
        let next = redo_revert(f.path(), &redo).unwrap();
        assert_ne!(next, id);
        assert_eq!(std::fs::read(f.0.join("note.md")).unwrap(), b"base");
        assert_eq!(std::fs::read(&second).unwrap(), b"base");
        assert_eq!(undo_revert_record(f.path(), &next).unwrap(), paths);
        assert_eq!(index_text(f.path(), "unrelated.md").unwrap().0, "keep");
    }

    #[test]
    fn failed_revert_can_be_retried_and_does_not_block_older_records() {
        let f = Fixture::new();
        let second = f.0.join("second.md");
        let older = f.0.join("older.md");
        f.write("base");
        std::fs::write(&second, "base").unwrap();
        std::fs::write(&older, "base").unwrap();
        std::fs::write(f.0.join(".gitattributes"), "second.md filter=blocked\n").unwrap();
        stage_many(
            f.path(),
            &[
                "note.md".into(),
                "second.md".into(),
                "older.md".into(),
                ".gitattributes".into(),
            ],
            true,
        )
        .unwrap();
        commit(f.path(), "initial").unwrap();
        std::fs::write(&older, "older edit").unwrap();
        revert_files(f.path(), &["older.md".into()]).unwrap();
        f.write("working");
        std::fs::write(&second, "working").unwrap();
        let repo = Repository::open(&f.0).unwrap();
        let mut config = repo.config().unwrap();
        config
            .set_str(
                "filter.blocked.smudge",
                "git nexusdesk-test-missing-command",
            )
            .unwrap();
        config.set_bool("filter.blocked.required", true).unwrap();
        let error = revert_files(f.path(), &["note.md".into(), "second.md".into()]).unwrap_err();
        assert!(error.contains("重新执行回退"), "{error}");
        assert_eq!(std::fs::read(f.0.join("note.md")).unwrap(), b"base");
        assert_eq!(undo_revert(f.path()).unwrap(), ["older.md"]);
        assert!(undo_revert(f.path()).unwrap().is_empty());
        let directory = repo.path().join("nexusdesk-revert-history");
        let backups = std::fs::read_dir(directory)
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(backups.len(), 1);
        let failed_record = std::fs::read(backups[0].path()).unwrap();
        let snapshots: serde_json::Value = serde_json::from_slice(&failed_record).unwrap();
        assert_eq!(snapshots[1]["content"], serde_json::json!(b"working"));

        config.remove("filter.blocked.required").unwrap();
        config.remove("filter.blocked.smudge").unwrap();
        let before_retry = std::fs::read(&second).ok();
        let id = revert_files(f.path(), &["second.md".into()]).unwrap();
        assert_eq!(std::fs::read(&second).unwrap(), b"base");
        assert_eq!(undo_revert_record(f.path(), &id).unwrap(), ["second.md"]);
        assert_eq!(std::fs::read(&second).ok(), before_retry);
    }

    #[cfg(unix)]
    #[test]
    fn revert_record_rejects_permission_changes() {
        use std::os::unix::fs::PermissionsExt;

        let f = Fixture::new();
        let path = f.0.join("note.md");
        f.write("original");
        stage(f.path(), "note.md", true).unwrap();
        commit(f.path(), "initial").unwrap();
        f.write("working");
        let id = revert_files(f.path(), &["note.md".into()]).unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode();
        let changed = std::fs::Permissions::from_mode(mode ^ 0o100);
        std::fs::set_permissions(&path, changed).unwrap();
        assert!(undo_revert_record(f.path(), &id).is_err());
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode)).unwrap();
        assert_eq!(undo_revert_record(f.path(), &id).unwrap(), ["note.md"]);
    }

    #[test]
    fn revert_and_ignore_individual_files() {
        let f = Fixture::new();
        f.write("original\n");
        stage(f.path(), "note.md", true).unwrap();
        commit(f.path(), "initial").unwrap();
        f.write("staged\n");
        stage(f.path(), "note.md", true).unwrap();
        f.write("working\n");
        std::fs::write(f.0.join("other.md"), "keep").unwrap();
        revert_file(f.path(), "note.md").unwrap();
        assert_eq!(
            std::fs::read_to_string(f.0.join("note.md")).unwrap(),
            "original\n"
        );
        assert!(
            !get_status(f.path())
                .unwrap()
                .iter()
                .any(|f| f.path == "note.md")
        );
        std::fs::remove_file(f.0.join("note.md")).unwrap();
        revert_file(f.path(), "note.md").unwrap();
        assert!(f.0.join("note.md").exists());
        ignore_file(f.path(), "other.md").unwrap();
        ignore_file(f.path(), "other.md").unwrap();
        assert_eq!(
            std::fs::read_to_string(f.0.join(".gitignore")).unwrap(),
            "/other.md\n"
        );
        assert!(f.0.join("other.md").exists());
        assert!(
            !get_status(f.path())
                .unwrap()
                .iter()
                .any(|f| f.path == "other.md")
        );
        std::fs::write(f.0.join("new.md"), "new").unwrap();
        stage(f.path(), "new.md", true).unwrap();
        revert_file(f.path(), "new.md").unwrap();
        assert!(!f.0.join("new.md").exists());
        assert!(revert_file(f.path(), "../outside").is_err());
        assert!(ignore_file(f.path(), "../outside").is_err());
    }
    #[test]
    fn ignoring_staged_new_file_removes_it_from_changes_without_deleting_content() {
        let f = Fixture::new();
        f.write("keep staged content\n");
        stage(f.path(), "note.md", true).unwrap();
        ignore_file(f.path(), "note.md").unwrap();
        assert_eq!(
            std::fs::read_to_string(f.0.join("note.md")).unwrap(),
            "keep staged content\n"
        );
        assert!(
            !get_status(f.path())
                .unwrap()
                .iter()
                .any(|s| s.path == "note.md")
        );
        assert!(
            Repository::discover(f.path())
                .unwrap()
                .index()
                .unwrap()
                .get_path(Path::new("note.md"), 0)
                .is_none()
        );
        ignore_file(f.path(), "note.md").unwrap();
        assert_eq!(
            std::fs::read_to_string(f.0.join(".gitignore")).unwrap(),
            "/note.md\n"
        );
    }
    #[test]
    fn ignore_rules_refresh_and_preserve_tracked_changes() {
        let f = Fixture::new();
        f.write("tracked\n");
        stage(f.path(), "note.md", true).unwrap();
        commit(f.path(), "initial").unwrap();
        std::fs::create_dir_all(f.0.join("cache")).unwrap();
        std::fs::create_dir_all(f.0.join("docs")).unwrap();
        std::fs::write(f.0.join("cache/output.txt"), "ignored").unwrap();
        std::fs::write(f.0.join("docs/.gitignore"), "*.tmp\n!keep.tmp\n").unwrap();
        std::fs::write(f.0.join("docs/drop.tmp"), "ignored").unwrap();
        std::fs::write(f.0.join("docs/keep.tmp"), "keep").unwrap();
        assert!(
            get_status(f.path())
                .unwrap()
                .iter()
                .any(|s| s.path == "cache/output.txt")
        );
        std::fs::write(f.0.join(".gitignore"), "cache/\nnote.md\n").unwrap();
        f.write("changed\n");
        let statuses = get_status(f.path()).unwrap();
        for path in [".gitignore", "docs/.gitignore", "docs/keep.tmp", "note.md"] {
            assert!(statuses.iter().any(|s| s.path == path), "missing {path}");
        }
        for path in ["cache/output.txt", "docs/drop.tmp"] {
            assert!(!statuses.iter().any(|s| s.path == path));
            assert!(stage(f.path(), path, true).is_err());
        }
        stage(f.path(), "note.md", true).unwrap();
        stage(f.path(), "docs/keep.tmp", true).unwrap();
        std::fs::write(f.0.join(".gitignore"), "").unwrap();
        assert!(
            get_status(f.path())
                .unwrap()
                .iter()
                .any(|s| s.path == "cache/output.txt")
        );
    }
    #[test]
    fn initial_commit_unstage_and_split_changes() {
        let f = Fixture::new();
        f.write("first\n");
        assert!(log(f.path(), 100).unwrap().is_empty());
        assert!(
            diff(f.path(), "note.md", DiffMode::Unstaged)
                .unwrap()
                .contains("+first")
        );
        let local = diff(f.path(), "note.md", DiffMode::Local).unwrap();
        assert!(local.contains("+first"));
        stage(f.path(), "note.md", true).unwrap();
        stage(f.path(), "note.md", false).unwrap();
        assert!(!get_status(f.path()).unwrap()[0].staged);
        stage(f.path(), "note.md", true).unwrap();
        let first = commit(f.path(), "initial").unwrap();
        f.write("second\n");
        stage(f.path(), "note.md", true).unwrap();
        f.write("third\n");
        let status = get_status(f.path()).unwrap();
        assert!(status[0].staged && status[0].unstaged);
        assert!(
            diff(f.path(), "note.md", DiffMode::Staged)
                .unwrap()
                .contains("+second")
        );
        assert!(
            diff(f.path(), "note.md", DiffMode::Unstaged)
                .unwrap()
                .contains("+third")
        );
        let local = diff(f.path(), "note.md", DiffMode::Local).unwrap();
        assert!(local.contains("-first") && local.contains("+third") && !local.contains("second"));
        let snapshot =
            diff_model::comparison_snapshot(f.path(), "note.md", DiffMode::Local).unwrap();
        assert_eq!(snapshot.left, "first\n");
        assert_eq!(snapshot.content, "third\n");
        commit(f.path(), "only staged").unwrap();
        let local = diff(f.path(), "note.md", DiffMode::Local).unwrap();
        assert!(local.contains("-second") && local.contains("+third"));
        assert!(!get_status(f.path()).unwrap()[0].staged);
        let history = log(f.path(), 100).unwrap();
        assert_eq!(history[0].parents, vec![first]);
        assert!(commit(f.path(), "empty").is_err());
        assert!(commit(f.path(), " ").is_err());
    }
    #[test]
    fn undo_latest_unpushed_commit_preserves_its_changes_staged() {
        let f = Fixture::new();
        f.write("first\n");
        stage(f.path(), "note.md", true).unwrap();
        let first = commit(f.path(), "first").unwrap();
        f.write("second\n");
        stage(f.path(), "note.md", true).unwrap();
        let second = commit(f.path(), "second").unwrap();

        assert!(undo_commit(f.path(), &first).is_err());
        undo_commit(f.path(), &second).unwrap();
        let history = log(f.path(), 100).unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].id, first);
        assert!(history[0].is_head);
        assert_eq!(
            std::fs::read_to_string(f.0.join("note.md")).unwrap(),
            "second\n"
        );
        assert!(
            get_status(f.path())
                .unwrap()
                .iter()
                .any(|file| file.path == "note.md" && file.staged)
        );
    }
    #[test]
    fn undoing_unpushed_root_commit_leaves_files_staged_on_unborn_branch() {
        let f = Fixture::new();
        f.write("root\n");
        stage(f.path(), "note.md", true).unwrap();
        let root_commit = commit(f.path(), "root").unwrap();

        undo_commit(f.path(), &root_commit).unwrap();
        assert!(log(f.path(), 100).unwrap().is_empty());
        assert!(
            get_status(f.path())
                .unwrap()
                .iter()
                .any(|file| file.path == "note.md" && file.staged)
        );
        assert_eq!(
            std::fs::read_to_string(f.0.join("note.md")).unwrap(),
            "root\n"
        );
    }
    #[test]
    fn push_marks_local_history_as_published() {
        let f = Fixture::new();
        let remote_path = f.0.with_extension("remote.git");
        let remote_repo = Repository::init_bare(&remote_path).unwrap();
        drop(remote_repo);
        f.write("first\n");
        stage(f.path(), "note.md", true).unwrap();
        let commit_id = commit(f.path(), "initial").unwrap();
        Repository::discover(f.path())
            .unwrap()
            .remote("origin", remote_path.to_str().unwrap())
            .unwrap();

        assert!(!log(f.path(), 100).unwrap()[0].pushed);
        push(f.path()).unwrap();
        let history = log(f.path(), 100).unwrap();
        assert_eq!(history[0].id, commit_id);
        assert!(history[0].pushed);
        assert!(undo_commit(f.path(), &commit_id).is_err());

        drop(Repository::open_bare(&remote_path).unwrap());
        std::fs::remove_dir_all(remote_path).unwrap();
    }
    #[test]
    fn pushed_commit_can_be_saved_as_patch_and_restored() {
        let f = Fixture::new();
        let remote_path = f.0.with_extension("recovery-remote.git");
        drop(Repository::init_bare(&remote_path).unwrap());
        Repository::discover(f.path())
            .unwrap()
            .remote("origin", remote_path.to_str().unwrap())
            .unwrap();
        f.write("base\n");
        stage(f.path(), "note.md", true).unwrap();
        let base = commit(f.path(), "base").unwrap();
        push(f.path()).unwrap();
        f.write("restored\n");
        std::fs::write(f.0.join("picture.bin"), [0, 255, 17, 128, 10]).unwrap();
        stage(f.path(), "note.md", true).unwrap();
        stage(f.path(), "picture.bin", true).unwrap();
        let changed = commit(f.path(), "recover this").unwrap();
        push(f.path()).unwrap();

        undo_pushed_commit(f.path(), &changed).unwrap();
        assert_eq!(
            Repository::discover(f.path())
                .unwrap()
                .head()
                .unwrap()
                .target(),
            Some(git2::Oid::from_str(&base).unwrap())
        );
        assert_eq!(
            std::fs::read_to_string(f.0.join("note.md"))
                .unwrap()
                .replace("\r\n", "\n"),
            "restored\n"
        );
        assert_eq!(
            std::fs::read(f.0.join("picture.bin")).unwrap(),
            [0, 255, 17, 128, 10]
        );
        assert!(!f.0.join(format!("patch-{}.md", &base[..8])).exists());
        assert!(!log(f.path(), 100).unwrap()[0].recovery_patch);
        assert!(!get_status(f.path()).unwrap().is_empty());
        drop(Repository::open_bare(&remote_path).unwrap());
        std::fs::remove_dir_all(remote_path).unwrap();
    }
    #[test]
    fn revision_changes_only_include_changed_files_and_support_deleted_paths() {
        let f = Fixture::new();
        f.write("before\n");
        std::fs::write(f.0.join("unchanged.md"), "keep\n").unwrap();
        std::fs::write(f.0.join("removed.md"), "deleted text\n").unwrap();
        for path in ["note.md", "unchanged.md", "removed.md"] {
            stage(f.path(), path, true).unwrap();
        }
        let first = commit(f.path(), "initial").unwrap();
        assert_eq!(revision_changes(f.path(), &first).unwrap().len(), 3);
        assert!(
            revision_diff(f.path(), &first, "note.md")
                .unwrap()
                .contains("+before")
        );
        f.write("after\n");
        std::fs::remove_file(f.0.join("removed.md")).unwrap();
        std::fs::write(f.0.join("added.md"), "new text\n").unwrap();
        for path in ["note.md", "removed.md", "added.md"] {
            stage(f.path(), path, true).unwrap();
        }
        let second = commit(f.path(), "changes").unwrap();
        let subdirectory = f.0.join("docs");
        std::fs::create_dir(&subdirectory).unwrap();
        assert_eq!(
            Path::new(&worktree_file_path(subdirectory.to_str().unwrap(), "removed.md").unwrap()),
            Repository::discover(f.path())
                .unwrap()
                .workdir()
                .unwrap()
                .join("removed.md")
        );
        let changes = revision_changes(f.path(), &second).unwrap();
        assert_eq!(changes.len(), 3);
        assert!(!changes.iter().any(|c| c.path == "unchanged.md"));
        assert!(
            changes
                .iter()
                .any(|c| c.path == "removed.md" && c.status == "删除")
        );
        assert!(
            changes
                .iter()
                .any(|c| c.path == "added.md" && c.status == "新增")
        );
        assert!(
            changes
                .iter()
                .any(|c| c.path == "note.md" && c.status == "修改")
        );
        let patch = revision_diff(f.path(), &second, "note.md").unwrap();
        assert!(patch.contains("-before") && patch.contains("+after"));
        assert!(
            revision_diff(f.path(), &second, "removed.md")
                .unwrap()
                .contains("-deleted text")
        );
        assert!(
            revision_diff(f.path(), &second, "unchanged.md")
                .unwrap()
                .is_empty()
        );
        // 显式验证合并差异使用第一个父提交。
        let repo = Repository::discover(f.path()).unwrap();
        let first_commit = repo
            .find_commit(git2::Oid::from_str(&first).unwrap())
            .unwrap();
        let second_commit = repo
            .find_commit(git2::Oid::from_str(&second).unwrap())
            .unwrap();
        let signature = repo.signature().unwrap();
        let merge = repo
            .commit(
                None,
                &signature,
                &signature,
                "merge",
                &second_commit.tree().unwrap(),
                &[&second_commit, &first_commit],
            )
            .unwrap();
        assert!(
            revision_changes(f.path(), &merge.to_string())
                .unwrap()
                .is_empty()
        );
        assert!(get_status(f.path()).unwrap().is_empty());
    }
    #[test]
    fn historical_snapshots_do_not_change_worktree_or_index() {
        let f = Fixture::new();
        f.write("old content\n");
        std::fs::create_dir(f.0.join("docs")).unwrap();
        std::fs::write(f.0.join("docs/nested.md"), "nested\n").unwrap();
        stage(f.path(), "note.md", true).unwrap();
        stage(f.path(), "docs/nested.md", true).unwrap();
        let first = commit(f.path(), "initial").unwrap();
        std::fs::remove_file(f.0.join("docs/nested.md")).unwrap();
        stage(f.path(), "docs/nested.md", true).unwrap();
        f.write("new content\n");
        stage(f.path(), "note.md", true).unwrap();
        let second = commit(f.path(), "update").unwrap();
        f.write("local edits\n");
        assert_eq!(revision_files(f.path(), &first).unwrap().len(), 2);
        assert_eq!(revision_files(f.path(), &second).unwrap().len(), 1);
        assert_eq!(
            std::fs::read_to_string(f.0.join("note.md")).unwrap(),
            "local edits\n"
        );
        assert!(!get_status(f.path()).unwrap()[0].staged);
        assert!(revision_files(f.path(), "invalid-id").is_err());
    }
    #[test]
    fn image_diff_binary_versions_and_missing_sides() {
        let f = Fixture::new();
        let path = "picture.png";
        let first = vec![0, 137, 80, 78, 71, 255];
        let second = vec![0, 137, 80, 78, 71, 254];
        let third = vec![0, 137, 80, 78, 71, 253];
        std::fs::write(f.0.join(path), &first).unwrap();
        assert_eq!(
            image_diff(f.path(), path, DiffMode::Unstaged, None).unwrap(),
            (None, Some(first.clone()))
        );
        stage(f.path(), path, true).unwrap();
        assert_eq!(
            image_diff(f.path(), path, DiffMode::Staged, None).unwrap(),
            (None, Some(first.clone()))
        );
        let initial = commit(f.path(), "initial image").unwrap();
        assert_eq!(
            image_diff(f.path(), path, DiffMode::Unstaged, Some(&initial)).unwrap(),
            (None, Some(first.clone()))
        );
        std::fs::write(f.0.join(path), &second).unwrap();
        stage(f.path(), path, true).unwrap();
        std::fs::write(f.0.join(path), &third).unwrap();
        assert_eq!(
            image_diff(f.path(), path, DiffMode::Staged, None).unwrap(),
            (Some(first.clone()), Some(second.clone()))
        );
        assert_eq!(
            image_diff(f.path(), path, DiffMode::Local, None).unwrap(),
            (Some(first.clone()), Some(third.clone()))
        );
        assert_eq!(
            image_diff(f.path(), path, DiffMode::Unstaged, None).unwrap(),
            (Some(second.clone()), Some(third))
        );
        let changed = commit(f.path(), "changed image").unwrap();
        assert_eq!(
            image_diff(f.path(), path, DiffMode::Unstaged, Some(&changed)).unwrap(),
            (Some(first), Some(second.clone()))
        );
        std::fs::remove_file(f.0.join(path)).unwrap();
        assert_eq!(
            image_diff(f.path(), path, DiffMode::Unstaged, None).unwrap(),
            (Some(second.clone()), None)
        );
        stage(f.path(), path, true).unwrap();
        assert_eq!(
            image_diff(f.path(), path, DiffMode::Staged, None).unwrap(),
            (Some(second.clone()), None)
        );
        let deleted = commit(f.path(), "delete image").unwrap();
        assert_eq!(
            image_diff(f.path(), path, DiffMode::Unstaged, Some(&deleted)).unwrap(),
            (Some(second), None)
        );
        assert!(image_diff(f.path(), "../outside.png", DiffMode::Unstaged, None).is_err());
    }
    #[test]
    fn deletion_and_path_validation() {
        let f = Fixture::new();
        f.write("content\n");
        stage(f.path(), "note.md", true).unwrap();
        commit(f.path(), "initial").unwrap();
        std::fs::remove_file(f.0.join("note.md")).unwrap();
        stage(f.path(), "note.md", true).unwrap();
        assert!(
            diff(f.path(), "note.md", DiffMode::Staged)
                .unwrap()
                .contains("-content")
        );
        stage(f.path(), "note.md", false).unwrap();
        assert!(get_status(f.path()).unwrap()[0].unstaged);
        stage(f.path(), "note.md", true).unwrap();
        commit(f.path(), "delete").unwrap();
        assert!(get_status(f.path()).unwrap().is_empty());
        for path in ["../outside", "/absolute", ".git/config", "C:\\outside", ""] {
            assert!(stage(f.path(), path, true).is_err());
        }
    }
}
