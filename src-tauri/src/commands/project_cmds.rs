use std::{
    ffi::OsString,
    path::PathBuf,
    process::{Command, Stdio},
    sync::Mutex,
};

const LAST_CLOSED_PROJECT_KEY: &str = "nexusdesk.lastClosedProject";

#[derive(Default)]
pub struct StartupProject {
    pub local: Option<PathBuf>,
    pub remote: Option<String>,
}

impl StartupProject {
    pub fn resolve(local: Option<PathBuf>, restore: bool) -> Self {
        if local.is_some() || !restore {
            return Self {
                local,
                remote: None,
            };
        }
        match crate::core::db::read_global_value(LAST_CLOSED_PROJECT_KEY) {
            Ok(Some(path)) => Self::from_saved(path),
            Ok(None) => Self::default(),
            Err(error) => {
                log::warn!("Cannot read last closed project: {error}");
                Self::default()
            }
        }
    }

    pub fn from_argument(value: String) -> Self {
        if value.starts_with("sftp://") {
            Self {
                local: None,
                remote: Some(value),
            }
        } else {
            Self {
                local: Some(PathBuf::from(value)),
                remote: None,
            }
        }
    }

    fn from_saved(path: String) -> Self {
        if path.starts_with("sftp://") {
            return Self {
                local: None,
                remote: Some(path),
            };
        }
        let local = PathBuf::from(path);
        Self {
            local: (local.is_absolute() && local.is_dir()).then_some(local),
            remote: None,
        }
    }
}

pub struct StartupUrl(pub Option<String>);
pub struct OpenFiles(pub Mutex<Vec<String>>);

#[derive(Clone, Default, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectHandoff {
    browser_urls: Vec<String>,
    files: Vec<PathBuf>,
}

impl ProjectHandoff {
    pub fn from_startup() -> Self {
        if !std::env::args_os().any(|arg| arg == "--project-handoff") {
            return Self::default();
        }
        match serde_json::from_reader(std::io::stdin().lock()) {
            Ok(handoff) => handoff,
            Err(error) => {
                log::warn!("Cannot read project handoff: {error}");
                Self::default()
            }
        }
    }
}

#[tauri::command]
pub fn startup_project_handoff(state: tauri::State<'_, ProjectHandoff>) -> ProjectHandoff {
    state.inner().clone()
}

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

pub fn project_value_argument(args: impl IntoIterator<Item = OsString>) -> Option<String> {
    let mut args = args.into_iter();
    args.next();
    while let Some(arg) = args.next() {
        if arg == "--project" {
            return args.next().map(|v| v.to_string_lossy().into_owned());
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
            return std::path::absolute(path).ok();
        }
    }
    None
}

#[tauri::command]
pub fn startup_project(state: tauri::State<'_, StartupProject>) -> Option<String> {
    state
        .local
        .as_ref()
        .map(|path| path.to_string_lossy().into_owned())
        .or_else(|| state.remote.clone())
}

#[tauri::command]
pub fn remember_closed_project(window: tauri::Window, path: String) {
    if window.label() != "main" || path.is_empty() {
        return;
    }
    let path = if path.starts_with("sftp://") {
        path
    } else {
        match std::path::absolute(path) {
            Ok(path) => path.to_string_lossy().into_owned(),
            Err(error) => {
                log::warn!("Cannot resolve last closed project path: {error}");
                return;
            }
        }
    };
    if let Err(error) = crate::core::db::write_global_value(LAST_CLOSED_PROJECT_KEY, &path) {
        log::warn!("Cannot save last closed project: {error}");
    }
}

#[tauri::command]
pub fn startup_url(state: tauri::State<'_, StartupUrl>) -> Option<String> {
    state.0.clone()
}

#[tauri::command]
pub fn take_open_files(window: tauri::Window, state: tauri::State<'_, OpenFiles>) -> Vec<String> {
    if window.label() != "main" {
        return Vec::new();
    }
    std::mem::take(&mut *state.0.lock().unwrap())
}

fn project_command(executable: PathBuf, project: String) -> Command {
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
    spawn_project(path, ProjectHandoff::default())
}

fn spawn_project(path: String, handoff: ProjectHandoff) -> Result<u32, String> {
    // 保留前端路径比较所用的普通 Windows 路径格式，
    // canonicalize 会引入逐字路径前缀 \\?\。
    let project = if path.starts_with("sftp://") {
        path.clone()
    } else {
        std::path::absolute(&path)
            .map_err(|error| error.to_string())?
            .to_string_lossy()
            .into_owned()
    };
    if !project.starts_with("sftp://") && !PathBuf::from(&project).is_dir() {
        return Err("Project path is not a directory".into());
    }
    let executable = std::env::current_exe().map_err(|error| error.to_string())?;
    // 独立宿主进程拥有自己的 UI 线程和 TSF 线程管理器。
    // 不将其加入终端作业，也不在启动窗口退出时终止它。
    let project_for_log = project.clone();
    let mut command = project_command(executable, project);
    let has_handoff = !handoff.browser_urls.is_empty() || !handoff.files.is_empty();
    if has_handoff {
        command.arg("--project-handoff").stdin(Stdio::piped());
    }
    let mut child = command.spawn().map_err(|error| error.to_string())?;
    log::info!("Starting project process for {}", project_for_log);
    if let Some(stdin) = child.stdin.take()
        && let Err(error) = serde_json::to_writer(stdin, &handoff)
    {
        let _ = child.kill();
        let _ = child.wait();
        return Err(format!("Cannot send project handoff: {error}"));
    }
    let pid = child.id();
    std::thread::spawn(move || match child.wait() {
        Ok(status) if !status.success() => {
            log::error!(
                "Project process {} exited unsuccessfully: {}",
                project_for_log,
                status
            );
        }
        Ok(status) => log::info!("Project process {} exited: {}", project_for_log, status),
        Err(error) => log::error!(
            "Failed waiting for project process {}: {}",
            project_for_log,
            error
        ),
    });
    Ok(pid)
}

#[tauri::command]
pub fn switch_project_instance(
    app: tauri::AppHandle,
    window: tauri::Window,
    startup: tauri::State<'_, StartupProject>,
    path: String,
    handoff: Option<ProjectHandoff>,
    previous_path: Option<String>,
) -> Result<Option<u32>, String> {
    if let Some(current) = startup.local.as_deref()
        && crate::profiles::profile_key(Some(current)).ok()
            == Some(crate::profiles::profile_key(Some(std::path::Path::new(
                &path,
            )))?)
    {
        return Ok(None);
    }
    let pid = spawn_project(path.clone(), handoff.unwrap_or_default())?;
    log::info!("Project switch started for {} with pid {}", path, pid);
    if let Some(path) = previous_path {
        remember_closed_project(window, path);
    }
    app.exit(0);
    Ok(Some(pid))
}

#[tauri::command]
pub fn close_project_instance(
    app: tauri::AppHandle,
    window: tauri::Window,
    startup: tauri::State<'_, StartupProject>,
    path: String,
) -> Result<(), String> {
    if startup.local.is_some() {
        let executable = std::env::current_exe().map_err(|error| error.to_string())?;
        let mut child = independent_command(executable)
            .arg("--empty-workspace")
            .spawn()
            .map_err(|error| error.to_string())?;
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        remember_closed_project(window, path);
        app.exit(0);
        return Ok(());
    }
    crate::profiles::register_launcher_instance(&window)?;
    remember_closed_project(window, path);
    Ok(())
}
