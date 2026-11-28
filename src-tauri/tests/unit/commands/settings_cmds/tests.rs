use super::*;
use serde_json::json;

#[test]
fn sftp_migration_preserves_newer_database_credentials_and_skips_invalid_files() {
    let root = std::env::temp_dir().join(format!(
        "nexusdesk-sftp-migration-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let id = "00000000-0000-0000-0000-000000000001";
    let raw = json!({ "host": "server", "port": 22, "username": "alice", "password": "old-password", "fingerprint": null }).to_string();
    std::fs::write(root.join(id), &raw).unwrap();
    std::fs::write(root.join("00000000-0000-0000-0000-000000000002"), "invalid").unwrap();
    std::fs::write(root.join("unrelated"), &raw).unwrap();
    let database = root.join("settings.db");
    let conn = rusqlite::Connection::open(&database).unwrap();
    conn.execute_batch("CREATE TABLE global_settings(key TEXT PRIMARY KEY, value TEXT NOT NULL)")
        .unwrap();
    import_sftp_connections(&conn, &root).unwrap();
    let key = format!("sftp-connection:{id}");
    let imported: String = conn
        .query_row(
            "SELECT value FROM global_settings WHERE key=?1",
            [&key],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(imported, raw);
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM global_settings", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 1);
    conn.execute(
        "UPDATE global_settings SET value='new-password' WHERE key=?1",
        [&key],
    )
    .unwrap();
    drop(conn);
    let conn = rusqlite::Connection::open(database).unwrap();
    import_sftp_connections(&conn, &root).unwrap();
    let preserved: String = conn
        .query_row(
            "SELECT value FROM global_settings WHERE key=?1",
            [&key],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(preserved, "new-password");
    drop(conn);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn legacy_migration_preserves_existing_settings_and_only_imports_global_keys() {
    let mut values = Settings::from([("nexusdesk-terminal-profiles".into(), "new".into())]);
    import_entries(
        &mut values,
        Settings::from([
            ("nexusdesk-terminal-profiles".into(), "old".into()),
            ("nexusdesk-workspace-storage".into(), "recent".into()),
            ("sftp-label:server".into(), "user@server".into()),
            ("nexusdesk-snapshot-storage".into(), "snapshot".into()),
        ]),
    );
    assert_eq!(values.len(), 3);
    assert_eq!(values["nexusdesk-terminal-profiles"], "new");
    assert_eq!(values["nexusdesk-workspace-storage"], "recent");
}

#[test]
fn concurrent_history_and_recent_updates_preserve_additions_and_deletions() {
    let before = json!({ "state": { "recentProjects": ["A", "B"] }, "version": 0 });
    let first = json!({ "state": { "recentProjects": ["C", "A", "B"] }, "version": 0 });
    let second = json!({ "state": { "recentProjects": ["D", "A"] }, "version": 0 });
    let merged = merge(&first, &before, &second);
    assert_eq!(merged["state"]["recentProjects"], json!(["D", "A", "C"]));
    let before = json!([{ "url": "a", "title": "old", "visitedAt": 1 }]);
    let first = json!([{ "url": "a", "title": "new", "visitedAt": 2 }, { "url": "b" }]);
    assert_eq!(merge(&first, &before, &json!([])), json!([{ "url": "b" }]));
    assert_eq!(merge(&json!([]), &before, &before), json!([]));
}

#[test]
fn changing_runtime_sessions_does_not_overwrite_newer_terminal_configuration() {
    let before = json!({ "state": { "profiles": [{ "id": "shell", "command": "" }], "defaultProfileId": "shell" } });
    let remote = json!({ "state": { "profiles": [{ "id": "shell", "command": "pwsh" }], "defaultProfileId": "shell" } });
    assert_eq!(merge(&remote, &before, &before), remote);
    let local = json!({ "state": { "profiles": [{ "id": "shell", "command": "" }, { "id": "codex", "command": "codex" }], "defaultProfileId": "codex" } });
    let merged = merge(&remote, &before, &local);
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
            .args(["--exact", "commands::settings_cmds::tests::process_writer"])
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
