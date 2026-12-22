use super::*;

#[test]
fn staged_writes_preserve_original_until_commit_and_clean_up_on_abort() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("中文.txt");
    fs::write(&path, "original").unwrap();
    let prepared = prepare_write(
        &path,
        "replacement",
        TextEncoding::Utf8,
        &metadata(&path).unwrap(),
    )
    .unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), "original");
    drop(prepared);
    assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
    prepare_write(
        &path,
        "完整的新内容",
        TextEncoding::Utf8,
        &metadata(&path).unwrap(),
    )
    .unwrap()
    .commit()
    .unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), "完整的新内容");
    assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
}

#[test]
fn changes_during_staging_reject_replacement_and_keep_external_content() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("note.txt");
    fs::write(&path, "original").unwrap();
    let prepared = prepare_write(
        &path,
        "replacement",
        TextEncoding::Utf8,
        &metadata(&path).unwrap(),
    )
    .unwrap();
    fs::write(&path, "external change").unwrap();
    assert!(prepared.commit().unwrap_err().contains("FILE_CONFLICT:"));
    assert_eq!(fs::read_to_string(&path).unwrap(), "external change");
    assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
}

#[test]
fn creation_never_clobbers_a_file_created_during_staging() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("new.txt");
    let prepared = prepare_write(&path, "replacement", TextEncoding::Utf8, &None).unwrap();
    fs::write(&path, "external creation").unwrap();
    assert!(prepared.commit().is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), "external creation");
    fs::remove_file(&path).unwrap();
    prepare_write(&path, "new file", TextEncoding::Utf8, &None)
        .unwrap()
        .commit()
        .unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), "new file");
}

#[cfg(unix)]
#[test]
fn shared_file_saves_without_permission_to_preserve_ownership() {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    use std::os::unix::process::CommandExt;

    const CHILD_DIRECTORY: &str = "NEXUSDESK_SHARED_FILE_TEST_DIRECTORY";
    if let Some(directory) = std::env::var_os(CHILD_DIRECTORY) {
        let path = Path::new(&directory).join("shared.txt");
        prepare_write(
            &path,
            "replacement",
            TextEncoding::Utf8,
            &metadata(&path).unwrap(),
        )
        .unwrap()
        .commit()
        .unwrap();
        let saved = fs::metadata(&path).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "replacement");
        assert_eq!(saved.uid(), unsafe { libc::geteuid() });
        assert_eq!(saved.mode() & 0o6000, 0);

        let protected = Path::new(&directory).join("protected.txt");
        assert!(
            prepare_write(
                &protected,
                "replacement",
                TextEncoding::Utf8,
                &metadata(&protected).unwrap()
            )
            .is_err()
        );
        assert_eq!(fs::read_to_string(&protected).unwrap(), "original");
        return;
    }
    // 需要 root 创建其他用户拥有的文件，再由无特权子进程验证保存。
    if unsafe { libc::geteuid() } != 0 {
        return;
    }
    let directory = tempfile::tempdir_in("/tmp").unwrap();
    fs::set_permissions(directory.path(), fs::Permissions::from_mode(0o777)).unwrap();
    let path = directory.path().join("shared.txt");
    fs::write(&path, "original").unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o6666)).unwrap();
    let protected = directory.path().join("protected.txt");
    fs::write(&protected, "original").unwrap();
    fs::set_permissions(&protected, fs::Permissions::from_mode(0o644)).unwrap();
    let executable = directory.path().join("text-save-test");
    let current_executable = std::env::current_exe().unwrap();
    if fs::hard_link(&current_executable, &executable).is_err() {
        fs::copy(&current_executable, &executable).unwrap();
    }
    let output = std::process::Command::new(executable)
        .args([
            "--exact",
            "core::text_file::tests::shared_file_saves_without_permission_to_preserve_ownership",
            "--nocapture",
        ])
        .env(CHILD_DIRECTORY, directory.path())
        .uid(65534)
        .gid(65534)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(fs::read_to_string(&path).unwrap(), "replacement");
}

#[cfg(any(unix, windows))]
#[test]
fn hard_link_target_updates_all_aliases() {
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("note.txt");
    let alias = directory.path().join("alias.txt");
    fs::write(&path, "original").unwrap();
    fs::hard_link(&path, &alias).unwrap();
    #[cfg(unix)]
    xattr::set(&path, "user.nexusdesk-test", b"kept").unwrap();
    let before = metadata(&path).unwrap();
    prepare_write(&path, "replacement", TextEncoding::Utf8, &before)
        .unwrap()
        .commit()
        .unwrap();
    assert_eq!(fs::read_to_string(&alias).unwrap(), "replacement");
    #[cfg(unix)]
    assert_eq!(
        metadata(&path).unwrap().unwrap().ino(),
        before.as_ref().unwrap().ino()
    );
    #[cfg(unix)]
    assert_eq!(
        xattr::get(&path, "user.nexusdesk-test").unwrap().as_deref(),
        Some(&b"kept"[..])
    );
}

#[cfg(windows)]
#[test]
fn sharing_violations_leave_original_intact_and_remove_temporary_files() {
    use std::os::windows::fs::OpenOptionsExt;
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("locked.txt");
    fs::write(&path, "original").unwrap();
    let prepared = prepare_write(
        &path,
        "replacement",
        TextEncoding::Utf8,
        &metadata(&path).unwrap(),
    )
    .unwrap();
    let locked = fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(&path)
        .unwrap();
    assert!(prepared.commit().is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), "original");
    drop(locked);
    assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
}

#[test]
#[ignore = "手动测量开发构建的摘要与原子替换开销"]
fn save_cost_samples() {
    use std::time::Instant;
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("benchmark.txt");
    for size in [1024 * 1024, 10 * 1024 * 1024] {
        let text = "x".repeat(size);
        fs::write(&path, &text).unwrap();
        let mut hashing = Vec::new();
        let mut writing = Vec::new();
        for _ in 0..20 {
            let start = Instant::now();
            std::hint::black_box(version(&text));
            hashing.push(start.elapsed().as_secs_f64() * 1000.0);
            let before = metadata(&path).unwrap();
            let start = Instant::now();
            prepare_write(&path, &text, TextEncoding::Utf8, &before)
                .unwrap()
                .commit()
                .unwrap();
            writing.push(start.elapsed().as_secs_f64() * 1000.0);
        }
        hashing.sort_by(f64::total_cmp);
        writing.sort_by(f64::total_cmp);
        println!(
            "{} MiB: hash P50={:.2}ms P95={:.2}ms; atomic write P50={:.2}ms P95={:.2}ms",
            size / 1024 / 1024,
            hashing[9],
            hashing[18],
            writing[9],
            writing[18]
        );
    }
}
