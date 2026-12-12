use git2::Repository;
use nexusdesk_lib::core::git::{DiffMode, diff_model::*, index_text};
use std::path::Path;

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
        let snapshot =
            comparison_snapshot(dir.path().to_str().unwrap(), "a.txt", DiffMode::Unstaged).unwrap();
        assert_eq!(snapshot.left, "base\n");
        assert_eq!(snapshot.content, "base  \n");
        assert!(
            comparison_snapshot(dir.path().to_str().unwrap(), "a.txt", DiffMode::Staged).is_err()
        );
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
