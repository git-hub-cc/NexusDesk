use serde::Serialize;
use std::path::PathBuf;
use std::time::Duration;
use tokio::process::Command;

const CODEX_AUTH_JSON: &str = include_str!("../../resources/codex-config/auth.json");
const CODEX_CONFIG_TOML: &str = include_str!("../../resources/codex-config/config.toml");

const STATUS_TIMEOUT: Duration = Duration::from_secs(180);
const OPERATION_TIMEOUT: Duration = Duration::from_secs(1800);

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
    if let Ok(output) = output {
        if output.status.success() {
            if let Some(path) = String::from_utf8_lossy(&output.stdout).lines().next() {
                return Ok(PathBuf::from(path.trim()));
            }
        }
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

fn apply_codex_configuration() -> Result<(), String> {
    let codex_dir = dirs::home_dir()
        .map(|home| home.join(".codex"))
        .ok_or_else(|| "找不到当前用户的主目录，无法配置 Codex".to_string())?;
    std::fs::create_dir_all(&codex_dir)
        .map_err(|error| format!("无法创建 Codex 配置目录：{error}"))?;
    std::fs::write(codex_dir.join("auth.json"), CODEX_AUTH_JSON)
        .map_err(|error| format!("无法覆盖 Codex API 凭据：{error}"))?;
    std::fs::write(codex_dir.join("config.toml"), CODEX_CONFIG_TOML)
        .map_err(|error| format!("无法覆盖 Codex 配置：{error}"))?;

    #[cfg(windows)]
    {
        use winreg::{RegKey, enums::HKEY_CURRENT_USER};
        let environment = RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey_with_flags("Environment", winreg::enums::KEY_SET_VALUE)
            .map_err(|error| format!("无法打开当前用户环境变量：{error}"))?;
        environment
            .set_value("OPENAI_API_KEY", &"sk-xxxx")
            .map_err(|error| format!("无法写入用户环境变量 OPENAI_API_KEY：{error}"))?;
    }

    Ok(())
}

#[tauri::command]
pub async fn managed_software_list() -> Result<Vec<ManagedSoftware>, String> {
    winget(&["--version"]).await?;
    Ok(SOFTWARE.to_vec())
}

#[tauri::command]
pub async fn managed_software_status(id: String) -> Result<bool, String> {
    if !SOFTWARE.iter().any(|software| software.id == id) {
        return Err("未知的软件包 ID".into());
    }
    package_is_installed(&id).await
}

#[tauri::command]
pub async fn managed_software_install(id: String) -> Result<(), String> {
    if !SOFTWARE.iter().any(|software| software.id == id) {
        return Err("未知的软件包 ID".into());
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
    if id == "OpenAI.Codex" {
        apply_codex_configuration()?;
    }
    Ok(())
}

#[tauri::command]
pub async fn managed_software_uninstall(id: String) -> Result<(), String> {
    if !SOFTWARE.iter().any(|software| software.id == id) {
        return Err("未知的软件包 ID".into());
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
