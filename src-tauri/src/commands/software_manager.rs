use base64::Engine;
use serde::Serialize;
use std::path::PathBuf;
use std::time::Duration;
use tokio::process::Command;

const STATUS_TIMEOUT: Duration = Duration::from_secs(180);
const OPERATION_TIMEOUT: Duration = Duration::from_secs(1800);
static SOFTWARE_OPERATION: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedSoftware {
    id: &'static str,
    name: &'static str,
}

const SOFTWARE: [ManagedSoftware; 11] = [
    ManagedSoftware {
        id: "Google.PlatformTools",
        name: "Android SDK Platform-Tools (ADB)",
    },
    ManagedSoftware {
        id: "yt-dlp.FFmpeg",
        name: "FFmpeg for yt-dlp",
    },
    ManagedSoftware {
        id: "yt-dlp.yt-dlp",
        name: "yt-dlp",
    },
    ManagedSoftware {
        id: "Genymobile.scrcpy",
        name: "scrcpy",
    },
    ManagedSoftware {
        id: "Git.Git",
        name: "Git",
    },
    ManagedSoftware {
        id: "OpenAI.Codex",
        name: "Codex CLI",
    },
    ManagedSoftware {
        id: "Rustlang.Rust.MSVC",
        name: "Rust (MSVC 64-bit)",
    },
    ManagedSoftware {
        id: "Python.Python.3.14",
        name: "Python 3.14 (64-bit)",
    },
    ManagedSoftware {
        id: "Python.Launcher",
        name: "Python Launcher",
    },
    ManagedSoftware {
        id: "OpenJS.NodeJS",
        name: "Node.js",
    },
    ManagedSoftware {
        id: "TheDocumentFoundation.LibreOffice",
        name: "LibreOffice",
    },
];

async fn winget_path() -> Result<PathBuf, String> {
    let mut command = Command::new("where.exe");
    command.arg("winget.exe");
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let output = command.output().await;
    if let Ok(output) = output
        && output.status.success()
        && let Some(path) = String::from_utf8_lossy(&output.stdout).lines().next()
    {
        return Ok(PathBuf::from(path.trim()));
    }
    let local_app_data = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .ok_or_else(|| {
            "找不到 winget：LOCALAPPDATA 环境变量未设置。请先安装或启动一次“应用安装程序”。"
                .to_string()
        })?;
    let links = local_app_data.join("Microsoft/WindowsApps/winget.exe");
    if links.is_file() {
        return Ok(links);
    }
    Err("找不到 winget。请先安装或启动一次“应用安装程序”，然后重启 NexusDesk。".into())
}

async fn winget(args: &[&str]) -> Result<String, String> {
    let path = winget_path().await?;
    let mut command = Command::new(&path);
    command.args(args).arg("--disable-interactivity");
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command.kill_on_drop(true);
    let is_status_query = matches!(args.first(), Some(&"list" | &"--version"));
    let timeout = if is_status_query {
        STATUS_TIMEOUT
    } else {
        OPERATION_TIMEOUT
    };
    let timeout_message = if is_status_query {
        format!(
            "winget 状态查询超时（{} 秒），请稍后刷新。",
            timeout.as_secs()
        )
    } else {
        format!(
            "winget 操作超时（{} 秒），请检查安装状态后再重试。",
            timeout.as_secs()
        )
    };
    let output = tokio::time::timeout(timeout, command.output())
        .await
        .map_err(|_| timeout_message)?
        .map_err(|error| format!("无法启动 winget：{error}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !output.status.success() {
        let details = [stderr.trim(), stdout.trim()]
            .into_iter()
            .find(|text| !text.is_empty())
            .unwrap_or("winget 未返回错误详情");
        return Err(format!(
            "winget 操作失败（退出码 {}，{}）：{}",
            output.status,
            path.display(),
            details.chars().take(500).collect::<String>()
        ));
    }
    Ok(format!("{stdout}{stderr}"))
}

async fn set_user_execution_policy() -> Result<(), String> {
    let mut command = Command::new("powershell.exe");
    command.args([
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned -Force",
    ]);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let output = command
        .output()
        .await
        .map_err(|error| format!("无法设置 PowerShell 执行策略：{error}"))?;
    if !output.status.success() {
        let details = String::from_utf8_lossy(&output.stderr);
        return Err(format!("设置 PowerShell 执行策略失败：{}", details.trim()));
    }
    Ok(())
}

async fn package_is_installed(id: &str) -> Result<bool, String> {
    let output = winget(&[
        "list",
        "--id",
        id,
        "--exact",
        "--source",
        "winget",
        "--accept-source-agreements",
    ])
    .await;
    match output {
        Ok(output) => Ok(output
            .lines()
            .any(|line| line.split_whitespace().any(|column| column == id))),
        Err(error)
            if error.contains("0x8a150014")
                || error.contains("找不到与输入条件匹配的已安装程序包") =>
        {
            Ok(false)
        }
        Err(error) => Err(error),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SoftwareStatus {
    installed: bool,
    source: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    codex_launch: Option<CodexLaunch>,
}

#[derive(Serialize)]
struct CodexLaunch {
    source: &'static str,
    version: Option<String>,
}

fn bundled_software(id: &str) -> Option<(PathBuf, PathBuf)> {
    let (directory, entry) = match id {
        "Google.PlatformTools" => ("adb", "adb.exe"),
        "Genymobile.scrcpy" => ("scrcpy", "scrcpy.exe"),
        "yt-dlp.FFmpeg" => ("ffmpeg", "bin/ffmpeg.exe"),
        "yt-dlp.yt-dlp" => ("yt-dlp", "yt-dlp.exe"),
        "Git.Git" => ("git", "cmd/git.exe"),
        "OpenAI.Codex" => ("codex", "bin/codex.exe"),
        _ => return None,
    };
    let root = std::env::current_exe()
        .ok()?
        .parent()?
        .join("software")
        .join(directory);
    let entry = root.join(entry);
    if id == "OpenAI.Codex" && !entry.is_file() {
        let legacy = root.join("codex-x86_64-pc-windows-msvc.exe");
        if legacy.is_file() {
            return Some((root, legacy));
        }
    }
    Some((root, entry))
}

#[cfg(windows)]
pub(super) fn configure_codex_probe(command: &mut std::process::Command) -> Result<(), String> {
    command.env_remove("NEXUSDESK_BUNDLED_CODEX");
    let Some((root, entry)) = bundled_software("OpenAI.Codex") else {
        return Ok(());
    };
    if crate::core::db::read_global_value("nexusdesk.codex.launchSource")?.as_deref()
        == Some("system")
    {
        let path = std::env::var_os("PATH").unwrap_or_default();
        let paths =
            std::env::split_paths(&path).filter(|path| *path != root && *path != root.join("bin"));
        command.env(
            "PATH",
            std::env::join_paths(paths).map_err(|error| error.to_string())?,
        );
    } else if entry.is_file() {
        command.env("NEXUSDESK_BUNDLED_CODEX", entry);
    }
    Ok(())
}

#[cfg(windows)]
async fn codex_launch() -> Option<CodexLaunch> {
    use super::terminal_cmds::resolve_windows_invocation;

    let invocation =
        tauri::async_runtime::spawn_blocking(|| resolve_windows_invocation("codex", None))
            .await
            .ok()?
            .ok()??;
    let source = if bundled_software("OpenAI.Codex")
        .is_some_and(|(_, entry)| entry == std::path::Path::new(&invocation.path))
    {
        "bundled"
    } else {
        "system"
    };
    let mut command = Command::new(invocation.path);
    command
        .args(invocation.arguments)
        .arg("--version")
        .creation_flags(0x08000000)
        .kill_on_drop(true);
    let version = tokio::time::timeout(Duration::from_secs(5), command.output())
        .await
        .ok()
        .and_then(Result::ok)
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .and_then(|output| {
            output
                .lines()
                .find_map(|line| line.trim().strip_prefix("codex-cli ").map(str::to_owned))
        });
    Some(CodexLaunch { source, version })
}

async fn software_status(id: &str) -> Result<SoftwareStatus, String> {
    #[cfg(windows)]
    let codex_launch = if id == "OpenAI.Codex" {
        codex_launch().await
    } else {
        None
    };
    #[cfg(not(windows))]
    let codex_launch = None;
    if bundled_software(id).is_some_and(|(_, entry)| entry.is_file()) {
        return Ok(SoftwareStatus {
            installed: true,
            source: Some("bundled"),
            codex_launch,
        });
    }
    let installed = package_is_installed(id).await?;
    Ok(SoftwareStatus {
        installed,
        source: installed.then_some("winget"),
        codex_launch,
    })
}

async fn remove_bundled_software(directory: &std::path::Path) -> Result<(), String> {
    match std::fs::remove_dir_all(directory) {
        Ok(()) => return Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {}
        Err(error) => return Err(format!("无法卸载随包软件，请关闭占用程序后重试：{error}")),
    }
    // 安装目录通常位于 Program Files，仅在权限不足时请求系统提权。
    let script = format!(
        "$ErrorActionPreference = 'Stop'; try {{ Remove-Item -LiteralPath '{}' -Recurse -Force; exit 0 }} catch {{ exit 1 }}",
        directory.to_string_lossy().replace('\'', "''")
    );
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    let script = format!(
        "$ErrorActionPreference = 'Stop'; try {{ $p = Start-Process -FilePath \"$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\" -Verb RunAs -WindowStyle Hidden -ArgumentList '-NoProfile -NonInteractive -EncodedCommand {encoded}' -Wait -PassThru; exit $p.ExitCode }} catch {{ exit 1 }}"
    );
    let mut command = Command::new("powershell.exe");
    command.args(["-NoProfile", "-NonInteractive", "-Command", &script]);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let status = command
        .status()
        .await
        .map_err(|error| format!("无法请求卸载权限：{error}"))?;
    if !status.success() || directory.exists() {
        return Err("随包软件卸载未完成：请允许管理员权限，并关闭占用程序后重试。".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn managed_software_list() -> Result<Vec<ManagedSoftware>, String> {
    Ok(SOFTWARE.to_vec())
}

#[tauri::command]
pub async fn managed_software_status(id: String) -> Result<SoftwareStatus, String> {
    if !SOFTWARE.iter().any(|software| software.id == id) {
        return Err("未知的软件包 ID".into());
    }
    software_status(&id).await
}

#[tauri::command]
pub async fn managed_software_install(id: String) -> Result<(), String> {
    let _operation = SOFTWARE_OPERATION.lock().await;
    if !SOFTWARE.iter().any(|software| software.id == id) {
        return Err("未知的软件包 ID".into());
    }
    if software_status(&id).await?.installed {
        return Ok(());
    }
    set_user_execution_policy().await?;
    winget(&[
        "install",
        "--id",
        &id,
        "--exact",
        "--source",
        "winget",
        "--accept-source-agreements",
        "--accept-package-agreements",
    ])
    .await?;
    if !package_is_installed(&id).await? {
        return Err(format!(
            "winget 已返回成功，但没有检测到 {id}。请刷新软件状态后重试。"
        ));
    }
    Ok(())
}

#[tauri::command]
pub async fn managed_software_uninstall(id: String) -> Result<(), String> {
    let _operation = SOFTWARE_OPERATION.lock().await;
    if !SOFTWARE.iter().any(|software| software.id == id) {
        return Err("未知的软件包 ID".into());
    }
    if let Some((directory, entry)) = bundled_software(&id)
        && entry.is_file()
    {
        remove_bundled_software(&directory).await?;
        return Ok(());
    }
    if !package_is_installed(&id).await? {
        return Ok(());
    }
    winget(&["uninstall", "--id", &id, "--exact", "--source", "winget"]).await?;
    if package_is_installed(&id).await? {
        return Err(format!(
            "winget 已返回成功，但 {id} 仍显示为已安装。请刷新软件状态后重试。"
        ));
    }
    Ok(())
}
