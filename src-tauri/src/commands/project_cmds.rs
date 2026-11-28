use std::{ffi::OsString, path::PathBuf, process::Command};

pub struct StartupProject(pub Option<PathBuf>);
pub struct StartupUrl(pub Option<String>);
pub struct StartupFile(pub Option<PathBuf>);

pub fn project_argument(args: impl IntoIterator<Item = OsString>) -> Option<PathBuf> {
    let mut args = args.into_iter();
    args.next(); // 可执行文件
    while let Some(arg) = args.next() {
        if arg == "--project" {
            return args
                .next()
                .filter(|path| !path.is_empty())
                .map(PathBuf::from);
        }
    }
    None
}

pub fn startup_url_argument(args: impl IntoIterator<Item = OsString>) -> Option<String> {
    let mut args = args.into_iter();
    args.next();
    while let Some(arg) = args.next() {
        if arg == "--project" {
            let _ = args.next();
            continue;
        }
        let value = arg.to_string_lossy();
        let Ok(url) = tauri::Url::parse(&value) else {
            continue;
        };
        if matches!(url.scheme(), "http" | "https") && url.host_str().is_some() {
            return Some(url.to_string());
        }
    }
    None
}

pub fn startup_file_argument(args: impl IntoIterator<Item = OsString>) -> Option<PathBuf> {
    let mut args = args.into_iter();
    args.next();
    while let Some(arg) = args.next() {
        if arg == "--project" {
            let _ = args.next();
            continue;
        }
        let value = arg.to_string_lossy();
        if value.starts_with('-') || value.starts_with("http://") || value.starts_with("https://") {
            continue;
        }
        let path = PathBuf::from(arg);
        if path.is_file() {
            return Some(path);
        }
    }
    None
}

#[tauri::command]
pub fn startup_project(state: tauri::State<'_, StartupProject>) -> Option<String> {
    state
        .0
        .as_ref()
        .map(|path| path.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn startup_url(state: tauri::State<'_, StartupUrl>) -> Option<String> {
    state.0.clone()
}

#[tauri::command]
pub fn startup_file(state: tauri::State<'_, StartupFile>) -> Option<String> {
    state
        .0
        .as_ref()
        .map(|path| path.to_string_lossy().into_owned())
}

fn project_command(executable: PathBuf, project: PathBuf) -> Command {
    let mut command = independent_command(executable);
    // 以单个字面参数传递，完整保留空格、Unicode 和 shell 语法字符。
    command.arg("--project").arg(project);
    command
}

pub(crate) fn independent_command(executable: PathBuf) -> Command {
    let mut command = Command::new(executable);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // 项目必须在启动器退出后继续运行；宿主的终端清理作业
        // 允许显式脱离，普通终端子进程仍留在其中。
        command.creation_flags(0x08000000 | 0x01000000); // CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB：无控制台窗口且脱离作业。
    }
    command
}

#[tauri::command]
pub fn open_project_instance(path: String) -> Result<u32, String> {
    // 保留前端路径比较所用的普通 Windows 路径格式，
    // canonicalize 会引入逐字路径前缀 \\?\。
    let project = std::path::absolute(&path).map_err(|error| error.to_string())?;
    if !project.is_dir() {
        return Err("Project path is not a directory".into());
    }
    let executable = std::env::current_exe().map_err(|error| error.to_string())?;
    // 独立宿主进程拥有自己的 UI 线程和 TSF 线程管理器。
    // 不将其加入终端作业，也不在启动窗口退出时终止它。
    let mut child = project_command(executable, project)
        .spawn()
        .map_err(|error| error.to_string())?;
    let pid = child.id();
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(pid)
}

#[tauri::command]
pub fn switch_project_instance(app: tauri::AppHandle, path: String) -> Result<u32, String> {
    let pid = open_project_instance(path)?;
    app.exit(0);
    Ok(pid)
}

#[tauri::command]
pub fn close_project_instance(
    app: tauri::AppHandle,
    window: tauri::Window,
    startup: tauri::State<'_, StartupProject>,
) -> Result<(), String> {
    if startup.0.is_some() {
        let executable = std::env::current_exe().map_err(|error| error.to_string())?;
        let mut child = independent_command(executable)
            .spawn()
            .map_err(|error| error.to_string())?;
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        app.exit(0);
        return Ok(());
    }
    crate::profiles::register_launcher_instance(&window)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn project_survives_launcher_exit() {
        const MARKER_ENV: &str = "NEXUSDESK_PROJECT_BREAKAWAY_TEST_MARKER";
        if let Some(marker) = std::env::var_os(MARKER_ENV) {
            // 在隔离的测试进程中复现实际宿主作业，避免其
            // 退出时终止测试运行器或其他并行测试。
            let _terminals = crate::commands::terminal_cmds::TerminalState::default();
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
                "commands::project_cmds::tests::project_survives_launcher_exit",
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
        let command = project_command(PathBuf::from("NexusDesk.exe"), path.clone());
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
}
