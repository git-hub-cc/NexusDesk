use super::*;
use serde_json::json;

#[test]
fn concurrent_history_and_recent_updates_preserve_additions_and_deletions() {
    let before = json!({ "state": { "recentProjects": ["A", "B"] }, "version": 0 });
    let first = json!({ "state": { "recentProjects": ["C", "A", "B"] }, "version": 0 });
    let second = json!({ "state": { "recentProjects": ["D", "A"] }, "version": 0 });
    let merged = merge(&first, &before, &second, None);
    assert_eq!(merged["state"]["recentProjects"], json!(["D", "A", "C"]));
    let before = json!([{ "url": "a", "title": "old", "visitedAt": 1 }]);
    let first = json!([{ "url": "a", "title": "new", "visitedAt": 2 }, { "url": "b" }]);
    assert_eq!(merge(&first, &before, &json!([]), None), json!([{ "url": "b" }]));
    assert_eq!(merge(&json!([]), &before, &before, None), json!([]));
}

#[test]
fn recent_projects_use_forward_slashes_when_windows_write_concurrently() {
    let settings = |paths: &[&str]| json!({ "state": { "recentProjects": paths } }).to_string();
    let before = settings(&[r"C:\Old", "C:/OLD"]);
    let current = settings(&[r"C:\Work", "C:/other"]);
    let after = settings(&["c:/work", "C:/Old", r"sftp://host/Dir\Name"]);
    let updated = update(
        Some(&current),
        "nexusdesk-workspace-storage",
        Some(&before),
        &after,
    );
    let updated: Value = serde_json::from_str(&updated).unwrap();
    assert_eq!(
        updated.pointer(RECENT_PROJECTS_POINTER),
        Some(&json!(["c:/work", r"sftp://host/Dir\Name", "C:/other"]))
    );
}

#[test]
fn changing_runtime_sessions_does_not_overwrite_newer_terminal_configuration() {
    let before = json!({ "state": { "profiles": [{ "id": "shell", "command": "" }], "defaultProfileId": "shell" } });
    let remote = json!({ "state": { "profiles": [{ "id": "shell", "command": "pwsh" }], "defaultProfileId": "shell" } });
    assert_eq!(merge(&remote, &before, &before, None), remote);
    let local = json!({ "state": { "profiles": [{ "id": "shell", "command": "" }, { "id": "codex", "command": "codex" }], "defaultProfileId": "codex" } });
    let merged = merge(&remote, &before, &local, None);
    assert_eq!(merged["state"]["profiles"][0]["command"], "pwsh");
    assert_eq!(merged["state"]["defaultProfileId"], "codex");
}

#[test]
fn process_writer() {
    let Some(path) = std::env::var_os("NEXUSDESK_SETTINGS_TEST_PATH") else {
        return;
    };
    let prefix = std::env::var("NEXUSDESK_SETTINGS_TEST_PREFIX").unwrap();
    for number in 0..12 {
        transaction(
            Path::new(&path),
            |values| {
                values.insert(format!("{prefix}-{number}"), number.to_string());
                Ok(())
            },
            true,
        )
        .unwrap();
    }
}

#[test]
fn atomic_settings_writes_are_safe_across_processes() {
    let root = std::env::temp_dir().join(format!("nexusdesk-settings-test-{}", std::process::id()));
    std::fs::create_dir_all(&root).unwrap();
    let path = root.join("global_settings.json");
    let executable = std::env::current_exe().unwrap();
    let mut children = ["a", "b"].map(|prefix| {
        let mut command = std::process::Command::new(&executable);
        command
            .args(["--exact", "commands::settings::settings_cmds::tests::process_writer"])
            .env("NEXUSDESK_SETTINGS_TEST_PATH", &path)
            .env("NEXUSDESK_SETTINGS_TEST_PREFIX", prefix);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        command.spawn().unwrap()
    });
    for child in &mut children {
        assert!(child.wait().unwrap().success());
    }
    transaction(
        &path,
        |values| {
            assert_eq!(values.len(), 24);
            Ok(())
        },
        false,
    )
    .unwrap();
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn malformed_settings_are_preserved_instead_of_overwritten() {
    let root = std::env::temp_dir().join(format!(
        "nexusdesk-settings-corrupt-test-{}",
        std::process::id()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let path = root.join("global_settings.json");
    std::fs::write(&path, b"corrupted").unwrap();
    assert!(transaction(&path, |_| Ok(()), true).is_err());
    assert_eq!(std::fs::read(&path).unwrap(), b"corrupted");
    std::fs::remove_dir_all(root).unwrap();
}
