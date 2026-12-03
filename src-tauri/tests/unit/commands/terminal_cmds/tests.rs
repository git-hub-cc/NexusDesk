use super::validate_terminal_command;

#[test]
fn closed_window_rejects_an_already_pending_startup() {
    let state = super::TerminalState(Default::default(), Default::default());
    let startup = state.1.start("project").unwrap();
    state.close_window("project");
    let session = super::Session {
        termination: Some(state.1.cleanup()),
        id: "pending".into(),
        owner: "project".into(),
        pid: None,
        resources: None,
    };
    assert!(state.register(session).is_err());
    assert!(state.0.lock().unwrap().is_empty());
    assert!(state.1.start("project").is_err());
    assert!(state.1.start("another-project").is_ok());
    drop(startup);
    state.shutdown();
}

#[test]
fn shutdown_waits_for_pending_startup_and_detached_termination() {
    use std::{sync::mpsc, time::Duration};
    let state = super::TerminalState(Default::default(), Default::default());
    let startup = state.1.start("project").unwrap();
    let termination = state.1.cleanup();
    let (finished, completion) = mpsc::channel();
    let shutdown_state = state.clone();
    let worker = std::thread::spawn(move || {
        shutdown_state.shutdown();
        finished.send(()).unwrap();
    });
    assert!(completion.recv_timeout(Duration::from_millis(50)).is_err());
    drop(startup);
    assert!(completion.recv_timeout(Duration::from_millis(50)).is_err());
    drop(termination);
    completion.recv_timeout(Duration::from_secs(5)).unwrap();
    worker.join().unwrap();
    assert!(state.1.start("project").is_err());
}

#[test]
fn closed_frontend_keeps_draining_pty_until_eof() {
    let bytes = vec![42; super::READ_SIZE * 40];
    let mut reader = std::io::Cursor::new(bytes);
    let (output, receiver) = tokio::sync::mpsc::channel(1);
    drop(receiver);
    let mut disconnected = false;
    super::pump_terminal_output(
        &mut reader,
        output,
        "drain-test",
        std::time::Instant::now(),
        || disconnected = true,
    );
    assert!(disconnected);
    assert_eq!(reader.position(), reader.get_ref().len() as u64);
}

#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn closing_live_conpty_detaches_promptly_and_drains_to_eof() {
    use super::*;
    let pair = native_pty_system().openpty(PtySize::default()).unwrap();
    let mut command = CommandBuilder::new("powershell.exe");
    command.args([
        "-NoLogo",
        "-NoProfile",
        "-Command",
        "[Console]::Write(('x' * 1048576)); Start-Sleep -Seconds 30",
    ]);
    let child = pair.slave.spawn_command(command).unwrap();
    drop(pair.slave);
    if let Some(pid) = child.process_id() {
        windows_job::assign(pid);
    }
    let mut reader = pair.master.try_clone_reader().unwrap();
    let writer = pair.master.take_writer().unwrap();
    let session = Session {
        termination: Some(Arc::new(TerminalLifecycle::default()).cleanup()),
        id: "live-conpty-test".into(),
        owner: "test".into(),
        pid: child.process_id(),
        resources: Some(SessionResources {
            master: Arc::new(Mutex::new(pair.master)),
            writer: Arc::new(Mutex::new(writer)),
            child,
        }),
    };
    let (output, mut receiver) = tokio::sync::mpsc::channel(1);
    let (finished, completion) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        pump_terminal_output(
            &mut *reader,
            output,
            "live-conpty-test",
            Instant::now(),
            || {},
        );
        let _ = finished.send(());
    });
    let first = tokio::time::timeout(std::time::Duration::from_secs(10), receiver.recv()).await;
    // 模拟终端完成 ConPTY 启动时的光标查询，再验证运行期间关闭。
    session
        .resources
        .as_ref()
        .unwrap()
        .writer
        .lock()
        .unwrap()
        .write_all(b"\x1b[1;1R")
        .unwrap();
    let running = tokio::time::timeout(std::time::Duration::from_secs(10), receiver.recv()).await;
    drop(receiver);
    let began = Instant::now();
    drop(session);
    assert!(began.elapsed() < std::time::Duration::from_secs(1));
    assert!(first.unwrap().is_some());
    assert!(running.unwrap().is_some());
    tokio::time::timeout(std::time::Duration::from_secs(10), completion)
        .await
        .unwrap()
        .unwrap();
}

#[cfg(windows)]
#[test]
fn launcher_resolves_directory_junction_before_traversing() {
    let root = std::env::temp_dir().join(format!("nexusdesk-junction-{}", std::process::id()));
    let version = root.join("1.0");
    std::fs::create_dir_all(version.join("bin")).unwrap();
    std::fs::write(version.join("bin/tool.exe"), []).unwrap();
    let junction = root.join("current");
    let result = std::process::Command::new("cmd.exe")
        .args(["/D", "/C", "mklink", "/J"])
        .arg(&junction)
        .arg(&version)
        .output()
        .unwrap();
    assert!(result.status.success(), "{result:?}");
    let resolved = super::canonicalize_launcher(&junction.join("bin/tool.exe")).unwrap();
    assert_eq!(
        resolved,
        std::fs::canonicalize(version.join("bin/tool.exe")).unwrap()
    );
    assert!(super::canonicalize_launcher(&junction.join("bin/missing.exe")).is_err());
    // 仅移除目录联接本身，绝不递归删除其目标。
    std::fs::remove_dir(&junction).unwrap();
    std::fs::remove_dir_all(&root).unwrap();
}

#[cfg(windows)]
#[test]
fn launcher_shim_resolves_target_and_preserves_arguments() {
    let root = std::env::temp_dir().join(format!("nexusdesk-shim-{}", std::process::id()));
    std::fs::create_dir_all(&root).unwrap();
    let shim = root.join("tool.exe");
    std::fs::write(&shim, []).unwrap();
    let target = std::env::current_exe().unwrap();
    std::fs::write(
        shim.with_extension("shim"),
        format!("path = \"{}\"\n", target.display()),
    )
    .unwrap();
    let command = format!("& '{}' --message '中文 参数'", shim.display());
    let resolved = super::resolve_terminal_command(&command, None).unwrap();
    assert!(resolved.starts_with("& '"), "{resolved}");
    assert!(
        resolved.contains(target.file_name().unwrap().to_str().unwrap()),
        "{resolved}"
    );
    assert!(resolved.ends_with(" --message '中文 参数'"), "{resolved}");
    std::fs::write(shim.with_extension("shim"), "path = \"missing.exe\"\n").unwrap();
    assert!(
        super::resolve_terminal_command(&command, None)
            .unwrap_err()
            .contains("missing.exe")
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(windows)]
#[test]
fn native_launch_preserves_literal_arguments_and_rejects_shell_expressions() {
    let cmd = super::direct_terminal_command("cmd.exe /D /C 'exit 73'", None, &[])
        .unwrap()
        .unwrap();
    let argv = cmd.get_argv();
    assert_eq!(argv[1], "/D");
    assert_eq!(argv[3], "exit 73");
    assert!(
        super::direct_terminal_command("powershell.exe; Write-Output dirty", None, &[])
            .unwrap()
            .is_none()
    );
    assert!(
        super::direct_terminal_command("powershell.exe $env:PATH", None, &[])
            .unwrap()
            .is_none()
    );
}

#[test]
fn default_shell_needs_no_custom_command() {
    assert!(validate_terminal_command("  ", None).is_ok());
}

#[test]
fn missing_tool_returns_installation_guidance() {
    let error =
        validate_terminal_command("nexusdesk_missing_tool_9f3c71 --version", None).unwrap_err();
    assert!(error.contains("PATH"), "{error}");
}

#[test]
fn detection_does_not_execute_startup_arguments() {
    #[cfg(windows)]
    let command = "& 'powershell.exe' -Command 'exit 73'";
    #[cfg(not(windows))]
    let command = "'/bin/sh' -c 'exit 73'";
    assert!(validate_terminal_command(command, None).is_ok());
}

#[test]
fn identifies_only_codex_executables() {
    for command in ["codex", "codex resume", "& 'C:/Program Files/codex.exe' --no-alt-screen", "codex-x86_64-pc-windows-msvc.exe"] {
        assert!(super::is_codex_command(command), "{command}");
    }
    for command in ["echo codex", "mycodex", "codex-helper", ""] {
        assert!(!super::is_codex_command(command), "{command}");
    }
}

#[cfg(windows)]
#[test]
fn structured_overrides_precede_literal_prompt() {
    let args = vec!["-c".into(), "openai_base_url=\"http://127.0.0.1:1234\"".into()];
    let cmd = super::direct_terminal_command("cmd.exe -- 'a b; $literal'", None, &args).unwrap().unwrap();
    assert_eq!(cmd.get_argv()[1], "-c");
    assert_eq!(cmd.get_argv()[2], args[1].as_str());
    assert_eq!(cmd.get_argv()[3], "--");
    assert_eq!(cmd.get_argv()[4], "a b; $literal");
}
