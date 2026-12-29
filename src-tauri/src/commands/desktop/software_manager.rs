use crate::core::db::with_global_db;
use crate::core::process::hidden_async_command;
use base64::Engine;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::time::Duration;
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SoftwarePackage {
    id: String,
    name: String,
    version: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledSoftware {
    #[serde(flatten)]
    package: SoftwarePackage,
    bundled: bool,
    managed: bool,
    built_in: bool,
}

// 除 Windows 自身的限制外，保护软件管理和桌面界面依赖的组件。
const WINDOWS_COMMON: &[&str] = &[
    "Microsoft.AppInstaller",
    "Microsoft.DesktopAppInstaller",
    "Microsoft.WindowsStore",
    "Microsoft.StorePurchaseApp",
    "Microsoft.Edge",
    "Microsoft.MicrosoftEdge.Stable",
    "Microsoft.EdgeWebView2Runtime",
    "Microsoft.Win32WebViewHost",
    "Microsoft.Windows.StartMenuExperienceHost",
    "Microsoft.Windows.ShellExperienceHost",
    "Microsoft.LockApp",
    "windows.immersivecontrolpanel",
    "MicrosoftWindows.Client.CBS",
];
const WINDOWS_10: &[&str] = &[
    "Microsoft.MicrosoftEdge",
    "Microsoft.Windows.Search",
    "Microsoft.Windows.Cortana",
    "Microsoft.Windows.SecHealthUI",
];
const WINDOWS_11: &[&str] = &[
    "Microsoft.SecHealthUI",
    "MicrosoftWindows.Client.Core",
    "MicrosoftWindows.Client.FileExp",
    "MicrosoftWindows.Client.WebExperience",
    "MicrosoftWindows.Client.StartMenu",
];

struct WindowsProtection {
    build: Option<u32>,
    non_removable: HashSet<String>,
}

impl WindowsProtection {
    async fn load() -> Self {
        #[cfg(windows)]
        let build = winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE)
            .open_subkey(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion")
            .and_then(|key| key.get_value::<String, _>("CurrentBuildNumber"))
            .ok()
            .and_then(|value| value.parse().ok());
        #[cfg(not(windows))]
        let build = None;
        let mut command = hidden_async_command("powershell.exe");
        command.kill_on_drop(true).args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Get-AppxPackage | Where-Object NonRemovable | Select-Object -ExpandProperty Name",
        ]);
        let non_removable = match tokio::time::timeout(Duration::from_secs(10), command.output())
            .await
        {
            Ok(Ok(output)) if output.status.success() => String::from_utf8_lossy(&output.stdout)
                .lines()
                .map(str::to_ascii_lowercase)
                .collect(),
            _ => HashSet::new(),
        };
        Self {
            build,
            non_removable,
        }
    }

    fn contains(&self, id: &str) -> bool {
        let id = id.to_ascii_lowercase();
        let name = if let Some(package) = id.strip_prefix("msix\\") {
            package.split('_').next().unwrap_or(package)
        } else if id.starts_with("arp\\") {
            match id.rsplit('\\').next() {
                Some("microsoft edge" | "microsoft edgewebview") => return true,
                _ => return false,
            }
        } else {
            &id
        };
        let matches = |list: &[&str]| list.iter().any(|entry| entry.eq_ignore_ascii_case(name));
        self.non_removable.contains(name)
            || matches(WINDOWS_COMMON)
            || (self.build.is_none_or(|build| build < 22000) && matches(WINDOWS_10))
            || (self.build.is_none_or(|build| build >= 22000) && matches(WINDOWS_11))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SoftwareInventory {
    installed: Vec<InstalledSoftware>,
    available: Vec<ManagedSoftware>,
    codex_launch: Option<CodexLaunch>,
    list_error: Option<String>,
}

async fn winget_path() -> Result<PathBuf, String> {
    let mut command = hidden_async_command("where.exe");
    command.arg("winget.exe");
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
    let mut command = hidden_async_command(&path);
    command.args(args).arg("--disable-interactivity");
    command.kill_on_drop(true);
    let is_status_query = matches!(
        args.first(),
        Some(&"list" | &"search" | &"source" | &"--version")
    );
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
            "winget 操作失败（退出码 {:#010x}，{}）：{}",
            output.status.code().unwrap_or_default() as u32,
            path.display(),
            details.chars().take(500).collect::<String>()
        ));
    }
    Ok(stdout.into_owned())
}

async fn set_user_execution_policy() -> Result<(), String> {
    let mut command = hidden_async_command("powershell.exe");
    command.args([
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned -Force",
    ]);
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
        Ok(output) => Ok(output.lines().any(|line| {
            line.split_whitespace()
                .any(|column| column.eq_ignore_ascii_case(id))
        })),
        Err(error) if error.contains("0x8a150014") => Ok(false),
        Err(error) => Err(error),
    }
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

fn search_installations() -> Result<HashSet<String>, String> {
    with_global_db(|conn| {
        let mut statement = conn
            .prepare("SELECT package_id FROM software_installations")
            .map_err(|error| error.to_string())?;
        statement
            .query_map([], |row| row.get::<_, String>(0))
            .and_then(|rows| rows.collect())
            .map_err(|error| error.to_string())
    })
}

#[cfg(windows)]
pub(in crate::commands) fn configure_codex_probe(
    command: &mut std::process::Command,
) -> Result<(), String> {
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
    use crate::commands::terminal::terminal_cmds::resolve_windows_invocation;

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
    let mut command = hidden_async_command(invocation.path);
    command
        .args(invocation.arguments)
        .arg("--version")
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

async fn run_elevated_powershell(script: &str) -> Result<bool, String> {
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    let script = format!(
        "$ErrorActionPreference = 'Stop'; try {{ $p = Start-Process -FilePath \"$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\" -Verb RunAs -WindowStyle Hidden -ArgumentList '-NoProfile -NonInteractive -EncodedCommand {encoded}' -Wait -PassThru; exit $p.ExitCode }} catch {{ exit 1 }}"
    );
    let mut command = hidden_async_command("powershell.exe");
    command.args(["-NoProfile", "-NonInteractive", "-Command", &script]);
    let status = command
        .status()
        .await
        .map_err(|error| format!("无法请求管理员权限：{error}"))?;
    Ok(status.success())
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
    if !run_elevated_powershell(&script).await? || directory.exists() {
        return Err("随包软件卸载未完成：请允许管理员权限，并关闭占用程序后重试。".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn managed_software_inventory() -> Result<SoftwareInventory, String> {
    let (listed, protection) = tokio::join!(
        query_packages(&["list", "--accept-source-agreements"]),
        WindowsProtection::load()
    );
    #[cfg(windows)]
    let codex_launch = codex_launch().await;
    #[cfg(not(windows))]
    let codex_launch = None;
    let (packages, list_error) = match listed {
        Ok(packages) => (packages, None),
        Err(error) => (Vec::new(), Some(error)),
    };
    let mut system: HashMap<_, _> = packages
        .into_iter()
        .map(|package| (package.id.to_ascii_lowercase(), package))
        .collect();
    let mut installed = Vec::new();
    let mut available = Vec::new();
    for software in SOFTWARE {
        let system_package = system.remove(&software.id.to_ascii_lowercase());
        let bundled = bundled_software(software.id).is_some_and(|(_, entry)| entry.is_file());
        if bundled || system_package.is_some() {
            installed.push(InstalledSoftware {
                package: SoftwarePackage {
                    id: software.id.to_owned(),
                    name: software.name.to_owned(),
                    version: system_package
                        .filter(|_| !bundled)
                        .map(|item| item.version)
                        .unwrap_or_default(),
                },
                bundled,
                managed: true,
                built_in: protection.contains(software.id),
            });
        } else if list_error.is_none() {
            available.push(software);
        }
    }
    installed.sort_by_key(|item| {
        !(item.package.id == "TheDocumentFoundation.LibreOffice"
            || bundled_software(&item.package.id).is_some())
    });
    let search_installed = search_installations()?;
    let mut remaining: Vec<_> = system
        .into_iter()
        .map(|(id, package)| InstalledSoftware {
            built_in: protection.contains(&id),
            package,
            bundled: false,
            managed: search_installed.contains(&id),
        })
        .collect();
    remaining.sort_by_cached_key(|item| {
        (
            !item.managed,
            item.package.name.to_lowercase(),
            item.package.id.to_ascii_lowercase(),
        )
    });
    installed.extend(remaining);
    Ok(SoftwareInventory {
        installed,
        available,
        codex_launch,
        list_error,
    })
}

fn parse_package_table(output: &str) -> Result<Vec<SoftwarePackage>, String> {
    let mut lines = output.lines().peekable();
    let header = loop {
        let Some(line) = lines.next() else {
            return Err("无法读取 WinGet 软件列表的表头。".into());
        };
        if lines
            .peek()
            .is_some_and(|line| line.len() > 2 && line.bytes().all(|byte| byte == b'-'))
        {
            lines.next();
            break line;
        }
    };
    let mut columns = header.split_ascii_whitespace().scan(0, |offset, name| {
        let start = *offset + header[*offset..].find(name)?;
        *offset = start + name.len();
        Some((name, header[..start].width()))
    });
    let Some((_, id_column)) = columns.find(|(name, _)| *name == "ID") else {
        return Err("无法读取 WinGet 软件列表的包 ID。".into());
    };
    let Some((_, version_column)) = columns.next() else {
        return Err("无法读取 WinGet 软件列表的版本列。".into());
    };
    let after_version = columns.next().map_or(usize::MAX, |(_, column)| column);
    Ok(lines
        .filter_map(|line| {
            // WinGet 按终端显示宽度对齐，中文字符可占两列。
            let at = |boundary| {
                let mut width = 0;
                for (index, character) in line.char_indices() {
                    if width >= boundary {
                        return index;
                    }
                    width += character.width().unwrap_or_default();
                }
                line.len()
            };
            let id_start = at(id_column);
            let version_start = at(version_column);
            let name = line[..id_start].trim();
            let id = line[id_start..version_start].trim();
            let version = line[version_start..at(after_version)].trim();
            if name.is_empty()
                || id.is_empty()
                || id.contains('…')
                || (id.chars().any(char::is_whitespace) && !id.starts_with("ARP\\"))
                || version.is_empty()
            {
                return None;
            }
            Some(SoftwarePackage {
                id: id.to_owned(),
                name: name.to_owned(),
                version: version.to_owned(),
            })
        })
        .collect())
}

async fn query_packages(args: &[&str]) -> Result<Vec<SoftwarePackage>, String> {
    match winget(args).await {
        Ok(output) => parse_package_table(&output),
        Err(error) if error.contains("0x8a150014") => Ok(Vec::new()),
        Err(error) => Err(error),
    }
}

fn valid_package_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_' | b'+'))
}

#[tauri::command]
pub async fn managed_software_search(query: String) -> Result<Vec<SoftwarePackage>, String> {
    let query = query.trim();
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let mut packages = query_packages(&[
        "search",
        "--query",
        query,
        "--source",
        "winget",
        "--count",
        "50",
        "--accept-source-agreements",
    ])
    .await?;
    let mut seen = HashSet::new();
    packages.retain(|package| {
        valid_package_id(&package.id) && seen.insert(package.id.to_ascii_lowercase())
    });
    Ok(packages)
}

async fn software_sources() -> Result<(bool, bool), String> {
    let output = winget(&["source", "list"]).await?;
    let mut names = output
        .lines()
        .filter_map(|line| line.split_whitespace().next());
    let mut has_winget = false;
    let mut has_store = false;
    for name in &mut names {
        has_winget |= name.eq_ignore_ascii_case("winget");
        has_store |= name.eq_ignore_ascii_case("msstore");
    }
    Ok((has_winget, has_store))
}

#[tauri::command]
pub async fn managed_software_has_store_source() -> Result<bool, String> {
    software_sources().await.map(|(_, has_store)| has_store)
}

#[tauri::command]
pub async fn managed_software_remove_store_source() -> Result<(), String> {
    let _operation = SOFTWARE_OPERATION.lock().await;
    let (has_winget, has_store) = software_sources().await?;
    if !has_winget {
        return Err("找不到 winget 软件源。".into());
    }
    if !has_store {
        return Ok(());
    }
    let script = r#"
$ErrorActionPreference = 'Stop'
$package = Get-AppxPackage -Name Microsoft.DesktopAppInstaller
if (-not $package) { exit 1 }
& (Join-Path $package.InstallLocation 'winget.exe') source remove --name msstore --disable-interactivity
exit $LASTEXITCODE
"#;
    if winget(&["source", "remove", "--name", "msstore"])
        .await
        .is_err()
        && !run_elevated_powershell(script).await?
    {
        return Err("未能移除 Microsoft Store 源，请允许管理员权限后重试。".into());
    }
    match software_sources().await? {
        (true, false) => Ok(()),
        _ => Err("WinGet 源复查失败，请刷新后重试。".into()),
    }
}

#[tauri::command]
pub async fn managed_software_install(id: String) -> Result<(), String> {
    let _operation = SOFTWARE_OPERATION.lock().await;
    if !valid_package_id(&id) {
        return Err("未知的软件包 ID".into());
    }
    let managed = SOFTWARE
        .iter()
        .find(|software| software.id.eq_ignore_ascii_case(&id));
    if managed.is_some_and(|software| {
        bundled_software(software.id).is_some_and(|(_, entry)| entry.is_file())
    }) || package_is_installed(&id).await?
    {
        return Ok(());
    }
    if managed.is_some() {
        set_user_execution_policy().await?;
    }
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
    if managed.is_none() {
        with_global_db(|conn| {
            conn.execute(
                "INSERT INTO software_installations (package_id) VALUES (?1) ON CONFLICT DO NOTHING",
                [id.to_ascii_lowercase()],
            )
            .map(|_| ())
            .map_err(|error| format!("WinGet 已完成安装，但无法保存安装记录：{error}"))
        })?;
    }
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
    let recommended = SOFTWARE
        .iter()
        .find(|software| software.id.eq_ignore_ascii_case(&id));
    let protection = WindowsProtection::load().await;
    if protection.contains(&id) {
        return Err("内置软件不支持卸载".into());
    }
    let id = recommended.map_or(id.as_str(), |software| software.id);
    if let Some((directory, entry)) = bundled_software(id)
        && entry.is_file()
    {
        remove_bundled_software(&directory).await?;
        return Ok(());
    }
    // 本地 ARP 和 MSIX 包可能没有对应的 WinGet 社区源条目。
    let packages = query_packages(&["list", "--accept-source-agreements"]).await?;
    let Some(package) = packages
        .iter()
        .find(|item| item.id.eq_ignore_ascii_case(id))
    else {
        return Err("未找到已安装的软件，请刷新软件状态后重试。".into());
    };
    let id = package.id.as_str();
    winget(&[
        "uninstall",
        "--id",
        id,
        "--exact",
        "--accept-source-agreements",
    ])
    .await?;
    if !query_packages(&["list", "--id", id, "--exact", "--accept-source-agreements"])
        .await?
        .is_empty()
    {
        return Err(format!(
            "winget 已返回成功，但 {id} 仍显示为已安装。请刷新软件状态后重试。"
        ));
    }
    if recommended.is_none() {
        with_global_db(|conn| {
            conn.execute(
                "DELETE FROM software_installations WHERE package_id = ?1",
                [id.to_ascii_lowercase()],
            )
            .map(|_| ())
            .map_err(|error| format!("软件已卸载，但无法清除安装记录：{error}"))
        })?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{WindowsProtection, parse_package_table};

    #[test]
    fn protects_windows_packages_by_build_and_identity() {
        let mut policy = WindowsProtection {
            build: Some(19045),
            non_removable: ["microsoft.locked".to_owned()].into(),
        };
        assert!(policy.contains(r"MSIX\Microsoft.Windows.Search_1.0_neutral__abc"));
        assert!(!policy.contains("MicrosoftWindows.Client.Core"));
        policy.build = Some(22000);
        assert!(policy.contains("MicrosoftWindows.Client.Core"));
        assert!(!policy.contains("Microsoft.Windows.Search"));
        assert!(policy.contains("MICROSOFT.APPINSTALLER"));
        assert!(policy.contains(r"MSIX\Microsoft.Locked_1.0_x64__abc"));
        assert!(policy.contains(r"ARP\Machine\X86\Microsoft Edge"));
        assert!(!policy.contains("Microsoft.Edge.Beta"));
        assert!(!policy.contains(r"MSIX\Microsoft.WindowsCalculator_1.0_x64__abc"));
        policy.build = None;
        assert!(policy.contains("Microsoft.Windows.Search"));
        assert!(policy.contains("MicrosoftWindows.Client.Core"));
    }

    #[test]
    fn parses_localized_package_columns() {
        let packages = parse_package_table(concat!(
            "正在读取软件包\r\n",
            "名称                 ID                      版本         匹配\r\n",
            "-------------------------------------------------------------------------\r\n",
            "源码智造编辑器       Codemao.SmartEditor     1.1.0        Moniker: editor\r\n",
            "OmaWrite for Windows AbrarZShahriar.OmaWrite 0.5.0.1      Tag: editor\r\n",
            "<由于结果限制而截断了其他条目>\r\n",
        ))
        .unwrap();
        assert_eq!(packages.len(), 2);
        assert_eq!(packages[0].name, "源码智造编辑器");
        assert_eq!(packages[0].id, "Codemao.SmartEditor");
        assert_eq!(packages[1].id, "AbrarZShahriar.OmaWrite");
        assert_eq!(packages[1].version, "0.5.0.1");
    }
}
