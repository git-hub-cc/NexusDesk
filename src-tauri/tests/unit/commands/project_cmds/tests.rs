use super::*;

#[cfg(windows)]
#[test]
fn project_survives_launcher_exit() {
    const MARKER_ENV: &str = "NEXUSDESK_PROJECT_BREAKAWAY_TEST_MARKER";
    if let Some(marker) = std::env::var_os(MARKER_ENV) {
        // 在隔离的测试进程中复现实际宿主作业，避免其
        // 退出时终止测试运行器或其他并行测试。
        let _terminals = crate::commands::terminal::terminal_cmds::TerminalState::default();
        let mut command = independent_command(PathBuf::from("powershell.exe"));
        command.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
                "Start-Sleep -Milliseconds 500; [IO.File]::WriteAllText($env:NEXUSDESK_PROJECT_BREAKAWAY_TEST_MARKER, 'alive')"])
            .env(MARKER_ENV, marker);
        command.spawn().unwrap();
        return;
    }
    let marker =
        std::env::temp_dir().join(format!("nexusdesk-breakaway-{}.txt", std::process::id()));
    let output = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "commands::projects::project_cmds::tests::project_survives_launcher_exit",
        ])
        .env(MARKER_ENV, &marker)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !marker.exists() && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    assert!(
        marker.exists(),
        "project child was terminated with its launcher"
    );
    std::fs::remove_file(marker).unwrap();
}

#[test]
fn startup_path_is_one_literal_argument() {
    let path = PathBuf::from("C:/项目 notes/a & $(test) #?%");
    let command = project_command(
        PathBuf::from("NexusDesk.exe"),
        path.to_string_lossy().into_owned(),
    );
    let args: Vec<_> = command.get_args().map(OsString::from).collect();
    assert_eq!(
        args,
        vec![OsString::from("--project"), path.clone().into_os_string()]
    );
    let mut launch = vec![OsString::from("NexusDesk.exe")];
    launch.extend(args);
    assert_eq!(project_argument(launch), Some(path));
}

#[test]
fn ordinary_launch_has_no_project_override() {
    for args in [
        vec!["NexusDesk.exe"],
        vec!["NexusDesk.exe", "--project"],
        vec!["NexusDesk.exe", "--project", ""],
    ] {
        assert_eq!(project_argument(args.into_iter().map(OsString::from)), None);
    }
}

#[test]
fn startup_restores_only_existing_local_directories() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().to_string_lossy().into_owned();
    let file = directory.path().join("notes.md");
    std::fs::write(&file, "notes").unwrap();
    assert_eq!(
        StartupProject::from_saved(path.clone()).local.as_deref(),
        Some(directory.path())
    );
    assert!(
        StartupProject::from_saved(file.to_string_lossy().into_owned())
            .local
            .is_none()
    );
    directory.close().unwrap();
    assert!(StartupProject::from_saved(path).local.is_none());
}

#[test]
fn explicit_project_or_empty_workspace_bypasses_restore() {
    let explicit = PathBuf::from("explicit-project");
    assert_eq!(
        StartupProject::resolve(Some(explicit.clone()), true).local,
        Some(explicit)
    );
    let empty = StartupProject::resolve(None, false);
    assert!(empty.local.is_none() && empty.remote.is_none());
}

#[test]
fn startup_url_accepts_only_http_urls() {
    assert_eq!(
        startup_url_argument(
            ["NexusDesk.exe", "https://example.com/a?q=1"]
                .into_iter()
                .map(OsString::from)
        ),
        Some("https://example.com/a?q=1".into())
    );
    assert_eq!(
        startup_url_argument(
            [
                "NexusDesk.exe",
                "--project",
                "C:/notes",
                "http://example.com"
            ]
            .into_iter()
            .map(OsString::from)
        ),
        Some("http://example.com/".into())
    );
    assert_eq!(
        startup_url_argument(
            ["NexusDesk.exe", "file:///tmp/a"]
                .into_iter()
                .map(OsString::from)
        ),
        None
    );
}

#[test]
fn file_cannot_be_launched_as_a_project() {
    let executable = std::env::current_exe().unwrap();
    assert!(open_project_instance(executable.to_string_lossy().into_owned()).is_err());
}
