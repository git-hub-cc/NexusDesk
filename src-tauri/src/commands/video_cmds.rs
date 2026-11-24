use serde::Serialize;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::OnceLock,
};
use tauri::{Emitter, WebviewUrl, WebviewWindowBuilder};
use tokio::sync::oneshot;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
};

type ConversionTasks = tokio::sync::Mutex<
    HashMap<String, std::sync::Arc<tokio::sync::Mutex<Option<oneshot::Sender<()>>>>>,
>;
static CONVERSION_TASKS: OnceLock<ConversionTasks> = OnceLock::new();
type VideoDownloadTasks = tokio::sync::Mutex<HashMap<String, oneshot::Sender<()>>>;
static VIDEO_DOWNLOAD_TASKS: OnceLock<VideoDownloadTasks> = OnceLock::new();

fn conversion_tasks() -> &'static ConversionTasks {
    CONVERSION_TASKS.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()))
}

fn video_download_tasks() -> &'static VideoDownloadTasks {
    VIDEO_DOWNLOAD_TASKS.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()))
}

async fn run_ffmpeg(
    mut command: Command,
    cancel: &mut oneshot::Receiver<()>,
) -> Result<std::process::Output, String> {
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = command
        .spawn()
        .map_err(|error| format!("无法启动 FFmpeg：{error}"))?;
    let mut stdout = child.stdout.take().ok_or("无法读取 FFmpeg 输出")?;
    let mut stderr = child.stderr.take().ok_or("无法读取 FFmpeg 错误输出")?;
    let stdout_reader = tokio::spawn(async move {
        let mut output = Vec::new();
        let mut buffer = [0; 4096];
        loop {
            let count = stdout.read(&mut buffer).await?;
            if count == 0 {
                break;
            }
            output.extend_from_slice(&buffer[..count]);
            if output.len() > 65536 {
                output.drain(..output.len() - 65536);
            }
        }
        std::io::Result::Ok(output)
    });
    let stderr_reader = tokio::spawn(async move {
        let mut output = Vec::new();
        let mut buffer = [0; 4096];
        loop {
            let count = stderr.read(&mut buffer).await?;
            if count == 0 {
                break;
            }
            output.extend_from_slice(&buffer[..count]);
            if output.len() > 65536 {
                output.drain(..output.len() - 65536);
            }
        }
        std::io::Result::Ok(output)
    });
    let status = loop {
        tokio::select! {
            _ = &mut *cancel => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                let _ = stdout_reader.await;
                let _ = stderr_reader.await;
                return Err("转码已取消".into());
            }
            _ = tokio::time::sleep(std::time::Duration::from_millis(100)) => {
                match child.try_wait() {
                    Ok(Some(status)) => break status,
                    Ok(None) => {}
                    Err(error) => {
                        let _ = child.kill().await;
                        let _ = child.wait().await;
                        let _ = stdout_reader.await;
                        let _ = stderr_reader.await;
                        return Err(format!("FFmpeg 运行失败：{error}"));
                    }
                }
            }
        }
    };
    let stdout = stdout_reader
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
    let stderr = stderr_reader
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoToolStatus {
    pub yt_dlp_available: bool,
    pub path: Option<String>,
    pub ffmpeg_available: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalVideo {
    pub path: String,
    pub cover_path: Option<String>,
    pub name: String,
    pub size: u64,
    pub modified: u64,
}

#[tauri::command]
pub fn list_local_videos() -> Result<Vec<LocalVideo>, String> {
    let root = dirs::home_dir()
        .ok_or("无法获取用户目录")?
        .join(".nexus")
        .join("video");
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let mut videos = Vec::new();
    for entry in std::fs::read_dir(&root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        if !path.is_file()
            || !path.extension().and_then(|v| v.to_str()).is_some_and(|v| {
                matches!(
                    v.to_ascii_lowercase().as_str(),
                    "mp4" | "m4v" | "webm" | "mov" | "mkv" | "avi" | "ogv"
                )
            })
        {
            continue;
        }
        let meta = entry.metadata().map_err(|e| e.to_string())?;
        let modified = meta
            .modified()
            .ok()
            .and_then(|v| v.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |v| v.as_secs());
        let filename = entry.file_name().to_string_lossy().into_owned();
        let name = video_title(&path).unwrap_or(filename);
        videos.push(LocalVideo {
            cover_path: existing_video_cover(&path).map(|path| path.to_string_lossy().into_owned()),
            path: path.to_string_lossy().into_owned(),
            name,
            size: meta.len(),
            modified,
        });
    }
    videos.sort_by(|a, b| {
        b.modified
            .cmp(&a.modified)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(videos)
}

#[tauri::command]
pub async fn delete_local_video(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let video = PathBuf::from(path);
        let metadata = std::fs::symlink_metadata(&video).map_err(|error| error.to_string())?;
        if !metadata.is_file() {
            return Err("视频文件不存在或无法访问".into());
        }
        let stem = video.file_stem().ok_or("无效的视频文件路径")?;
        let info = video.with_file_name(format!("{}.info.json", stem.to_string_lossy()));
        match std::fs::remove_file(&info) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
        std::fs::remove_file(&video).map_err(|error| error.to_string())?;
        match std::fs::remove_file(video_cover_path(&video)) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

fn video_cover_path(video: &Path) -> PathBuf {
    let mut path = video.as_os_str().to_os_string();
    path.push(".cover.jpg");
    PathBuf::from(path)
}

fn existing_video_cover(video: &Path) -> Option<PathBuf> {
    let path = video_cover_path(video);
    std::fs::metadata(&path)
        .ok()
        .filter(|meta| meta.is_file() && meta.len() > 0)
        .map(|_| path)
}

fn downloaded_video_path(output: &[u8]) -> Option<PathBuf> {
    String::from_utf8_lossy(output)
        .lines()
        .rev()
        .find_map(|line| {
            let value = line.strip_prefix("nexus-file:")?;
            serde_json::from_str::<String>(value)
                .ok()
                .map(PathBuf::from)
        })
}

async fn generate_video_cover(
    app: &tauri::AppHandle,
    video: &Path,
    ffmpeg: &Path,
    request_id: &str,
    cancel: &mut oneshot::Receiver<()>,
) {
    if existing_video_cover(video).is_some() || !video.is_file() {
        return;
    }
    let _ = app.emit(
        &format!("video-download-progress-{request_id}"),
        serde_json::json!({"stage": "cover", "percent": null, "detail": "正在生成封面…"}),
    );
    let cover = video_cover_path(video);
    let temporary = cover.with_extension(format!("{request_id}.tmp.jpg"));
    for seek in ["1", "0"] {
        let mut command = video_tool_command(ffmpeg);
        command
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-nostdin",
                "-y",
                "-ss",
                seek,
                "-i",
            ])
            .arg(video)
            .args([
                "-map",
                "0:v:0",
                "-frames:v",
                "1",
                "-vf",
                "scale=480:-2,format=yuvj420p",
                "-q:v",
                "3",
            ])
            .arg(&temporary)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let Ok(mut child) = command.spawn() else {
            break;
        };
        let status = tokio::select! {
            _ = &mut *cancel => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                break;
            }
            result = tokio::time::timeout(std::time::Duration::from_secs(15), child.wait()) => result,
        };
        let succeeded = matches!(status, Ok(Ok(status)) if status.success());
        if !succeeded {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
        if succeeded && std::fs::metadata(&temporary).is_ok_and(|meta| meta.len() > 0) {
            let _ = tokio::fs::rename(&temporary, &cover).await;
            break;
        }
        let _ = tokio::fs::remove_file(&temporary).await;
    }
    let _ = tokio::fs::remove_file(&temporary).await;
}

fn video_title(path: &Path) -> Option<String> {
    let stem = path.file_stem()?.to_str()?;
    let info_path = path.with_file_name(format!("{stem}.info.json"));
    let info: serde_json::Value = serde_json::from_slice(&std::fs::read(info_path).ok()?).ok()?;
    let title = info.get("title")?.as_str()?.trim();
    if title.is_empty() {
        return None;
    }
    let extension = path.extension()?.to_str()?;
    Some(format!("{title}.{extension}"))
}

fn candidates() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            for name in if cfg!(windows) {
                vec!["yt-dlp.exe", "yt-dlp"]
            } else {
                vec!["yt-dlp"]
            } {
                paths.push(dir.join(name));
            }
        }
    }
    if let Some(home) = dirs::home_dir() {
        paths.push(home.join(".local").join("bin").join(if cfg!(windows) {
            "yt-dlp.exe"
        } else {
            "yt-dlp"
        }));
        #[cfg(windows)]
        {
            paths.push(home.join("scoop/shims/yt-dlp.exe"));
            paths.push(home.join("AppData/Local/Microsoft/WinGet/Links/yt-dlp.exe"));
            paths.push(home.join("pipx/venvs/yt-dlp/Scripts/yt-dlp.exe"));
            paths.push(home.join(".local/pipx/venvs/yt-dlp/Scripts/yt-dlp.exe"));
            for root in [
                home.join("AppData/Roaming/Python"),
                home.join("AppData/Local/Programs/Python"),
            ] {
                if let Ok(entries) = std::fs::read_dir(root) {
                    for entry in entries.flatten() {
                        if entry.file_name().to_string_lossy().starts_with("Python") {
                            paths.push(entry.path().join("Scripts/yt-dlp.exe"));
                        }
                    }
                }
            }
        }
    }
    paths
}
fn video_tool_command(program: &Path) -> Command {
    let mut command = Command::new(program);
    command.stdin(Stdio::null()).kill_on_drop(true);
    command
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8");
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    command
}

async fn find_working_tool(paths: Vec<PathBuf>, version_flag: &str) -> Option<PathBuf> {
    let mut checked = std::collections::HashSet::new();
    for path in paths.into_iter().filter(|path| path.is_file()) {
        if !checked.insert(path.clone()) {
            continue;
        }
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            video_tool_command(&path)
                .arg(version_flag)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status(),
        )
        .await;
        if matches!(result, Ok(Ok(status)) if status.success()) {
            return Some(path);
        }
    }
    None
}

async fn find_ytdlp() -> Option<PathBuf> {
    find_working_tool(candidates(), "--version").await
}

async fn find_ffmpeg(ytdlp: Option<&Path>) -> Option<PathBuf> {
    let name = if cfg!(windows) {
        "ffmpeg.exe"
    } else {
        "ffmpeg"
    };
    let mut paths = Vec::new();
    if let Some(dir) = ytdlp.and_then(Path::parent) {
        paths.push(dir.join(name));
    }
    if let Some(path) = std::env::var_os("PATH") {
        paths.extend(std::env::split_paths(&path).map(|dir| dir.join(name)));
    }
    if let Some(home) = dirs::home_dir() {
        paths.push(home.join(".local/bin").join(name));
        #[cfg(windows)]
        for dir in [
            "scoop/shims",
            "scoop/apps/ffmpeg/current/bin",
            "AppData/Local/Microsoft/WinGet/Links",
        ] {
            paths.push(home.join(dir).join(name));
        }
    }
    find_working_tool(paths, "-version").await
}

async fn find_ffprobe(ffmpeg: &Path) -> Option<PathBuf> {
    let name = if cfg!(windows) {
        "ffprobe.exe"
    } else {
        "ffprobe"
    };
    let adjacent = ffmpeg.with_file_name(name);
    if adjacent.is_file() {
        return Some(adjacent);
    }
    let paths = std::env::var_os("PATH")
        .into_iter()
        .flat_map(|path| {
            std::env::split_paths(&path)
                .map(|dir| dir.join(name))
                .collect::<Vec<_>>()
        })
        .collect();
    find_working_tool(paths, "-version").await
}

async fn ffmpeg_gpu_args(ffmpeg: &Path) -> (Vec<&'static str>, Option<&'static str>) {
    let probe = |argument: &'static str| async move {
        video_tool_command(ffmpeg)
            .args(["-hide_banner", argument])
            .output()
            .await
            .map(|output| {
                String::from_utf8_lossy(&output.stdout).to_string()
                    + &String::from_utf8_lossy(&output.stderr)
            })
            .unwrap_or_default()
    };
    let (encoders, hwaccels) = tokio::join!(probe("-encoders"), probe("-hwaccels"));
    let can_encode = |encoder: &'static str| async move {
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            video_tool_command(ffmpeg)
                .args([
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "color=size=128x128:rate=30",
                    "-t",
                    "1",
                    "-an",
                    "-pix_fmt",
                    "nv12",
                    "-c:v",
                    encoder,
                    "-f",
                    "null",
                    "-",
                ])
                .status(),
        )
        .await
        .map(|result| result.is_ok_and(|status| status.success()))
        .unwrap_or(false)
    };
    if encoders.lines().any(|line| line.contains("h264_nvenc"))
        && hwaccels.lines().any(|line| line.trim() == "cuda")
        && can_encode("h264_nvenc").await
    {
        return (
            vec!["-hwaccel", "cuda", "-hwaccel_output_format", "cuda"],
            Some("h264_nvenc"),
        );
    }
    // AMF 编码器可以接收软件解码后的帧，不强制要求 FFmpeg 暴露 d3d11va。
    if cfg!(windows)
        && encoders.lines().any(|line| line.contains("h264_amf"))
        && can_encode("h264_amf").await
    {
        return (Vec::new(), Some("h264_amf"));
    }
    (Vec::new(), None)
}

#[cfg(test)]
fn ytdlp_download_command(
    program: &Path,
    destination: &Path,
    url: &reqwest::Url,
    ffmpeg: Option<&Path>,
    cookies: Option<&str>,
) -> Command {
    ytdlp_download_command_with_format(program, destination, url, ffmpeg, cookies, None, None)
}

fn ytdlp_download_command_with_format(
    program: &Path,
    destination: &Path,
    url: &reqwest::Url,
    ffmpeg: Option<&Path>,
    cookies: Option<&str>,
    format: Option<&str>,
    cookie_file: Option<&Path>,
) -> Command {
    let mut command = video_tool_command(program);
    command.args([
        "--progress",
        "--progress-template",
        r#"download:nexus-progress:{"progress":%(progress)j,"format_id":%(info.format_id)j,"vcodec":%(info.vcodec)j,"acodec":%(info.acodec)j}"#,
        "--progress-template",
        r#"postprocess:nexus-postprocess:%(progress)j"#,
    ]);
    command.args(["--ignore-config", "--no-playlist", "--newline", "--write-info-json", "--windows-filenames", "--hls-prefer-native", "--no-simulate", "--print", "after_move:nexus-file:%(filepath)j"])
        // 与内置 WebView2 的浏览器标识保持一致，避免 Cookie 与客户端不匹配。
        .args(["--user-agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36"])
        .arg("-P").arg(destination).arg("-o").arg("%(id)s.%(ext)s");
    if let Some(format) = format {
        command.arg("-f").arg(format);
    } else if let Some(ffmpeg) = ffmpeg {
        // yt-dlp invokes this FFmpeg to merge separate tracks; fall back to a
        // combined format for sites that do not offer separate tracks.
        command
            .arg("--ffmpeg-location")
            .arg(ffmpeg)
            .args(["-f", "bestvideo+bestaudio/best[vcodec!=none][acodec!=none]"]);
    } else {
        // Never fall back to a silent video when merging is unavailable.
        command.args(["-f", "best[vcodec!=none][acodec!=none]"]);
    }
    if let Some(cookie_file) = cookie_file {
        command.arg("--cookies").arg(cookie_file);
    } else if let Some(cookies) = cookies.filter(|value| !value.is_empty()) {
        command
            .arg("--add-header")
            .arg(format!("Cookie: {cookies}"));
    }
    command
        .arg("--")
        .arg(url.as_str())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    command
}

async fn run_ytdlp_with_progress(
    app: &tauri::AppHandle,
    mut command: Command,
    request_id: &str,
    cancel: &mut oneshot::Receiver<()>,
) -> Result<std::process::Output, String> {
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("无法启动 yt-dlp：{error}"))?;
    let stdout = child.stdout.take().ok_or("无法读取 yt-dlp 输出")?;
    let stderr = child.stderr.take().ok_or("无法读取 yt-dlp 错误输出")?;
    let event = format!("video-download-progress-{request_id}");
    let mut stdout_reader = BufReader::new(stdout).lines();
    let mut stderr_reader = BufReader::new(stderr).lines();
    let mut stdout_done = false;
    let mut stderr_done = false;
    let mut stdout_output = Vec::new();
    let mut stderr_output = Vec::new();
    while !stdout_done || !stderr_done {
        tokio::select! {
            _ = &mut *cancel => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                return Err("下载已取消".into());
            }
            result = stdout_reader.next_line(), if !stdout_done => match result {
                Ok(Some(line)) => {
                    emit_ytdlp_progress(app, &event, &line);
                    stdout_output.extend_from_slice(line.as_bytes());
                    stdout_output.push(b'\n');
                }
                Ok(None) => stdout_done = true,
                Err(error) => return Err(format!("无法读取 yt-dlp 输出：{error}")),
            },
            result = stderr_reader.next_line(), if !stderr_done => match result {
                Ok(Some(line)) => {
                    emit_ytdlp_progress(app, &event, &line);
                    stderr_output.extend_from_slice(line.as_bytes());
                    stderr_output.push(b'\n');
                }
                Ok(None) => stderr_done = true,
                Err(error) => return Err(format!("无法读取 yt-dlp 错误输出：{error}")),
            },
        }
    }
    let status = child
        .wait()
        .await
        .map_err(|error| format!("等待 yt-dlp 结束失败：{error}"))?;
    Ok(std::process::Output {
        status,
        stdout: stdout_output,
        stderr: stderr_output,
    })
}

fn emit_ytdlp_progress(app: &tauri::AppHandle, event: &str, line: &str) {
    if let Some(progress) = parse_ytdlp_progress(line) {
        let _ = app.emit(event, progress);
    }
}

fn parse_ytdlp_progress(line: &str) -> Option<serde_json::Value> {
    if line.starts_with("nexus-postprocess:") {
        return Some(serde_json::json!({
            "stage": "processing", "percent": null, "detail": "正在合并或整理文件…"
        }));
    }
    let data: serde_json::Value =
        serde_json::from_str(line.strip_prefix("nexus-progress:")?).ok()?;
    let progress = &data["progress"];
    let received = progress["downloaded_bytes"].as_u64();
    let exact_total = progress["total_bytes"].as_u64().filter(|total| *total > 0);
    let total = exact_total.or_else(|| {
        progress["total_bytes_estimate"]
            .as_u64()
            .filter(|total| *total > 0)
    });
    let percent = received
        .zip(total)
        .map(|(bytes, total)| (bytes as f64 / total as f64 * 100.0).clamp(0.0, 100.0));
    let stage = match (data["vcodec"].as_str(), data["acodec"].as_str()) {
        (Some("none"), Some(codec)) if codec != "none" && codec != "NA" => "audio",
        (Some(codec), Some("none")) if codec != "none" && codec != "NA" => "video",
        _ => "media",
    };
    Some(serde_json::json!({
        "stage": stage,
        "formatId": data["format_id"],
        "percent": percent,
        "received": received,
        "total": total,
        "estimated": exact_total.is_none() && total.is_some(),
        "detail": if progress["status"] == "finished" {
            "当前轨道下载完成，等待后续处理…"
        } else { "" },
    }))
}

fn is_hls(url: &reqwest::Url, mime: &str) -> bool {
    url.path().to_ascii_lowercase().ends_with(".m3u8")
        || matches!(
            mime.split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase()
                .as_str(),
            "application/vnd.apple.mpegurl"
                | "application/x-mpegurl"
                | "audio/mpegurl"
                | "audio/x-mpegurl"
                | "video/mpegurl"
                | "video/x-mpegurl"
        )
}
fn safe_filename(value: &str) -> String {
    let name: String = value
        .chars()
        .map(|ch| {
            if ch.is_control() || r#"<>:"/\|?*"#.contains(ch) {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let name = name.trim().trim_matches('.');
    if name.is_empty() {
        "video".into()
    } else {
        name.chars().take(140).collect()
    }
}

fn parse_video_input(input: &str) -> Result<reqwest::Url, String> {
    // A copied share message contains text before and after the actual link.
    let links = regex::Regex::new(r#"(?i)https?://[^\s<>"'，。！？；、（）【】《》]+"#).unwrap();
    let candidate = links
        .find(input.trim())
        .ok_or("请输入有效的视频链接或包含链接的分享文案")?
        .as_str()
        .trim_end_matches(['.', ',', '!', '?', ';', ')', ']']);
    let url = reqwest::Url::parse(candidate).map_err(|_| "请输入有效的视频链接")?;
    if !matches!(url.scheme(), "https" | "http") || url.host_str().is_none() {
        return Err("仅支持 HTTP 或 HTTPS 视频链接".into());
    }
    Ok(url)
}

fn douyin_target(input: &reqwest::Url) -> Result<reqwest::Url, String> {
    let host = input.host_str().unwrap_or_default().to_ascii_lowercase();
    let douyin_host = host == "douyin.com" || host.ends_with(".douyin.com");
    let iesdouyin_host = host == "iesdouyin.com" || host.ends_with(".iesdouyin.com");
    if !douyin_host && !iesdouyin_host {
        return Err("无效的抖音链接".into());
    }
    if host == "v.douyin.com" {
        return Ok(input.clone());
    }
    let numeric = |value: &str| !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit());
    let id = input
        .query_pairs()
        .find(|(key, value)| {
            matches!(key.as_ref(), "modal_id" | "aweme_id" | "item_id") && numeric(value)
        })
        .map(|(_, value)| value.into_owned())
        .or_else(|| {
            let segments: Vec<_> = input.path_segments()?.collect();
            segments
                .windows(2)
                .find(|pair| matches!(pair[0], "video" | "note") && numeric(pair[1]))
                .map(|pair| pair[1].to_string())
        })
        .ok_or("无法从抖音链接中识别视频 ID，请使用视频详情链接或分享短链")?;
    reqwest::Url::parse(&format!("https://www.douyin.com/video/{id}/")).map_err(|e| e.to_string())
}

async fn resolve_douyin(
    app: &tauri::AppHandle,
    input: &reqwest::Url,
) -> Result<(String, String), String> {
    let target = douyin_target(input)?;
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let label = format!(
        "nexusdesk-douyin-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    );
    let (tx, rx) = oneshot::channel::<Result<(String, String), String>>();
    let tx = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));
    let callback_tx = tx.clone();
    let script = include_str!("douyin_resolver.js");
    let window = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(target))
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36")
        .initialization_script(script).inner_size(1.0, 1.0).visible(false).focused(false).skip_taskbar(true)
        .on_navigation(move |url| {
            if url.scheme() == "nexusdesk-douyin" {
                let result = (|| { let video = url.query_pairs().find(|(k, _)| k == "url").map(|(_, v)| v.into_owned()).ok_or("抖音没有返回视频地址".to_string())?;
                    let title = url.query_pairs().find(|(k, _)| k == "title").map(|(_, v)| v.into_owned()).unwrap_or_else(|| "抖音视频".into());
                    let video_url = reqwest::Url::parse(&video).map_err(|e| e.to_string())?;
                    if video_url.scheme() != "https" { return Err("抖音返回了无效的视频地址".into()); } Ok((video_url.to_string(), title)) })();
                if let Ok(mut slot) = callback_tx.lock() { if let Some(sender) = slot.take() { let _ = sender.send(result); } }
                return false;
            }
            matches!(url.scheme(), "http" | "https")
        }).build().map_err(|e| format!("无法启动抖音解析器：{e}"))?;
    let result = tokio::time::timeout(std::time::Duration::from_secs(60), rx)
        .await
        .map_err(|_| "抖音解析超时，请检查网络或分享链接".to_string())
        .and_then(|received| received.map_err(|_| "抖音解析已中断".to_string()));
    let _ = window.close();
    result?
}

#[tauri::command]
pub async fn video_tool_status() -> VideoToolStatus {
    let path = find_ytdlp().await;
    let ffmpeg = find_ffmpeg(path.as_deref()).await;
    VideoToolStatus {
        yt_dlp_available: path.is_some(),
        path: path.map(|p| p.to_string_lossy().into_owned()),
        ffmpeg_available: ffmpeg.is_some(),
    }
}

#[tauri::command]
pub async fn convert_mkv_to_mp4(path: String) -> Result<String, String> {
    let source = PathBuf::from(&path)
        .canonicalize()
        .map_err(|_| "MKV 文件不存在或无法访问")?;
    if !source.is_file() {
        return Err("MKV 文件不存在或无法访问".into());
    }
    if source
        .extension()
        .and_then(|value| value.to_str())
        .is_none_or(|value| !value.eq_ignore_ascii_case("mkv"))
    {
        return Err("仅支持将 MKV 文件转换为 MP4".into());
    }
    let task_key = source.to_string_lossy().to_ascii_lowercase();
    let (cancel_tx, mut cancel_rx) = oneshot::channel();
    {
        let mut tasks = conversion_tasks().lock().await;
        if tasks.contains_key(&task_key) {
            return Err("该 MKV 文件正在转码".into());
        }
        tasks.insert(
            task_key.clone(),
            std::sync::Arc::new(tokio::sync::Mutex::new(Some(cancel_tx))),
        );
    }
    let result = convert_mkv_to_mp4_inner(&source, &mut cancel_rx).await;
    conversion_tasks().lock().await.remove(&task_key);
    result
}

async fn convert_mkv_to_mp4_inner(
    source: &Path,
    cancel: &mut oneshot::Receiver<()>,
) -> Result<String, String> {
    let ffmpeg = find_ffmpeg(None)
        .await
        .ok_or("未检测到 FFmpeg，请先安装 FFmpeg 后重试")?;
    let stem = source
        .file_stem()
        .and_then(|value| value.to_str())
        .ok_or("无法确定输出文件名")?;
    let mut target = source.with_file_name(format!("{stem}.mp4"));
    let mut attachments = source.with_file_name(format!("{stem}.attachments"));
    let mut suffix = chrono::Utc::now()
        .timestamp_nanos_opt()
        .unwrap_or_else(|| chrono::Utc::now().timestamp());
    while target.exists() || attachments.exists() {
        target = source.with_file_name(format!("{stem}-{suffix}.mp4"));
        attachments = source.with_file_name(format!("{stem}-{suffix}.attachments"));
        suffix = suffix.saturating_add(1);
    }
    let (gpu_args, gpu_encoder) = ffmpeg_gpu_args(&ffmpeg).await;
    let run = |input_args: &[&str], encoder: &str| {
        let mut command = video_tool_command(&ffmpeg);
        command
            .args(["-n", "-hide_banner", "-loglevel", "error"])
            .args(input_args)
            .arg("-i")
            .arg(&source)
            .args(["-map", "0:v:0", "-map", "0:a?", "-map", "0:s?"]);
        if encoder == "h264_amf" {
            command.args(["-pix_fmt", "nv12"]);
        }
        command
            .args([
                "-c:v",
                encoder,
                "-c:a",
                "aac",
                "-c:s",
                "mov_text",
                "-movflags",
                "+faststart",
            ])
            .arg(&target);
        command
    };
    let mut output =
        match run_ffmpeg(run(&gpu_args, gpu_encoder.unwrap_or("libx264")), cancel).await {
            Ok(output) => output,
            Err(error) => {
                let _ = std::fs::remove_file(&target);
                return Err(error);
            }
        };
    // 驱动或硬件初始化失败时回退软件编码，确保转换仍可完成。
    if !output.status.success() && gpu_encoder.is_some() {
        let _ = std::fs::remove_file(&target);
        output = match run_ffmpeg(run(&[], "libx264"), cancel).await {
            Ok(output) => output,
            Err(error) => {
                let _ = std::fs::remove_file(&target);
                return Err(error);
            }
        };
    }
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr);
        let detail = detail
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty())
            .unwrap_or("转码失败");
        let _ = std::fs::remove_file(&target);
        return Err(format!(
            "MKV 转 MP4 失败：{}",
            detail.chars().take(240).collect::<String>()
        ));
    }
    let ffprobe = match find_ffprobe(&ffmpeg).await {
        Some(path) => path,
        None => {
            let _ = std::fs::remove_file(&target);
            return Err("未检测到 FFprobe，无法检查 MKV 附件".into());
        }
    };
    let probe = match video_tool_command(&ffprobe)
        .args([
            "-v",
            "error",
            "-show_entries",
            "stream=index,codec_type:stream_tags=filename",
            "-of",
            "json",
        ])
        .arg(source)
        .output()
        .await
    {
        Ok(output) => output,
        Err(error) => {
            let _ = std::fs::remove_file(&target);
            return Err(error.to_string());
        }
    };
    if !probe.status.success() {
        let _ = std::fs::remove_file(&target);
        return Err("无法读取 MKV 流信息".into());
    }
    let probe_json: serde_json::Value = match serde_json::from_slice(&probe.stdout) {
        Ok(value) => value,
        Err(error) => {
            let _ = std::fs::remove_file(&target);
            return Err(error.to_string());
        }
    };
    let attachment_streams: Vec<(usize, String)> = probe_json["streams"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|stream| stream["codec_type"] == "attachment")
        .enumerate()
        .map(|(ordinal, stream)| {
            let original = stream["tags"]["filename"]
                .as_str()
                .and_then(|name| Path::new(name).file_name())
                .and_then(|name| name.to_str())
                .unwrap_or("attachment.bin");
            let safe_name: String = original
                .chars()
                .map(|character| {
                    if character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-') {
                        character
                    } else {
                        '_'
                    }
                })
                .collect();
            (ordinal, format!("{ordinal}-{safe_name}"))
        })
        .collect();
    if !attachment_streams.is_empty() {
        let staging_attachments = attachments.with_extension("attachments.tmp");
        if staging_attachments.exists() {
            let _ = std::fs::remove_file(&target);
            return Err("附件临时目录已存在，请先移除后重试".into());
        }
        if let Err(error) = std::fs::create_dir(&staging_attachments) {
            let _ = std::fs::remove_file(&target);
            return Err(format!("无法创建附件临时目录：{error}"));
        }
        let mut attachment_command = video_tool_command(&ffmpeg);
        attachment_command.args(["-hide_banner", "-loglevel", "info"]);
        for (ordinal, name) in &attachment_streams {
            attachment_command
                .arg(format!("-dump_attachment:t:{ordinal}"))
                .arg(staging_attachments.join(name));
        }
        attachment_command.arg("-i").arg(source).args([
            "-map",
            "0:v:0?",
            "-frames:v",
            "1",
            "-f",
            "null",
            "-",
        ]);
        let attachment_output = match run_ffmpeg(attachment_command, cancel).await {
            Ok(output) => output,
            Err(error) => {
                let _ = std::fs::remove_file(&target);
                let _ = std::fs::remove_dir_all(&staging_attachments);
                return Err(error);
            }
        };
        if !attachment_output.status.success() {
            let _ = std::fs::remove_file(&target);
            let _ = std::fs::remove_dir_all(&staging_attachments);
            let detail = String::from_utf8_lossy(&attachment_output.stderr);
            let detail = detail
                .lines()
                .rev()
                .find(|line| !line.trim().is_empty())
                .unwrap_or("附件提取失败");
            return Err(format!(
                "MKV 附件提取失败：{}",
                detail.chars().take(240).collect::<String>()
            ));
        }
        if let Err(error) = std::fs::rename(&staging_attachments, &attachments) {
            let _ = std::fs::remove_file(&target);
            let _ = std::fs::remove_dir_all(&staging_attachments);
            return Err(format!("无法保存 MKV 附件：{error}"));
        }
    }
    Ok(target.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn cancel_mkv_to_mp4(path: String) -> Result<(), String> {
    let key = PathBuf::from(path)
        .canonicalize()
        .map_err(|_| "MKV 文件不存在或无法访问")?
        .to_string_lossy()
        .to_ascii_lowercase();
    let sender = conversion_tasks()
        .lock()
        .await
        .get(&key)
        .cloned()
        .ok_or("该 MKV 文件没有正在进行的转码")?;
    sender
        .lock()
        .await
        .take()
        .map(|sender| sender.send(()).map_err(|_| "转码已结束".into()))
        .unwrap_or_else(|| Err("转码已取消".into()))
}

#[tauri::command]
pub async fn download_video(
    app: tauri::AppHandle,
    url: String,
    destination: String,
    request_id: String,
) -> Result<String, String> {
    if request_id.is_empty()
        || request_id.len() > 80
        || !request_id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-')
    {
        return Err("下载请求标识无效".into());
    }
    let (cancel_tx, mut cancel_rx) = oneshot::channel();
    {
        let mut tasks = video_download_tasks().lock().await;
        if tasks.contains_key(&request_id) {
            return Err("该下载任务已存在".into());
        }
        tasks.insert(request_id.clone(), cancel_tx);
    }
    let result = download_video_inner(app, url, destination, &request_id, &mut cancel_rx).await;
    video_download_tasks().lock().await.remove(&request_id);
    result
}

#[tauri::command]
pub async fn cancel_video_download(request_id: String) -> Result<(), String> {
    let cancel = video_download_tasks()
        .lock()
        .await
        .remove(&request_id)
        .ok_or("当前没有正在进行的下载")?;
    cancel.send(()).map_err(|_| "下载任务已结束".into())
}

async fn download_video_inner(
    app: tauri::AppHandle,
    url: String,
    destination: String,
    request_id: &str,
    cancel: &mut oneshot::Receiver<()>,
) -> Result<String, String> {
    let parsed = parse_video_input(&url)?;
    let dest = Path::new(&destination);
    if !dest.is_dir() {
        return Err("请选择一个已存在的保存目录".into());
    }
    let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    let is_douyin = host == "douyin.com"
        || host.ends_with(".douyin.com")
        || host == "iesdouyin.com"
        || host.ends_with(".iesdouyin.com");
    let (download_url, suggested_title) = if is_douyin {
        resolve_douyin(&app, &parsed).await?
    } else {
        (parsed.to_string(), String::new())
    };
    if !is_douyin {
        if let Some(program) = find_ytdlp().await {
            let ffmpeg = find_ffmpeg(Some(&program)).await;
            let cookies = if host == "youtube.com"
                || host.ends_with(".youtube.com")
                || host == "youtu.be"
                || host.ends_with(".youtu.be")
            {
                crate::commands::browser_downloads::cookies_for_url(
                    &app,
                    "https://www.youtube.com/",
                )
                .ok()
            } else {
                None
            };
            let youtube = host == "youtube.com"
                || host.ends_with(".youtube.com")
                || host == "youtu.be"
                || host.ends_with(".youtu.be");
            let cookie_file = youtube
                .then(crate::commands::browser_downloads::youtube_cookie_file)
                .flatten()
                .filter(|path| path.is_file());
            let direct_hls = is_hls(&parsed, "");
            let output = run_ytdlp_with_progress(
                &app,
                ytdlp_download_command_with_format(
                    &program,
                    dest,
                    &parsed,
                    ffmpeg.as_deref(),
                    cookies.as_deref(),
                    direct_hls.then_some("0"),
                    cookie_file.as_deref(),
                ),
                request_id,
                cancel,
            )
            .await?;
            if output.status.success() {
                if let (Some(ffmpeg), Some(path)) =
                    (ffmpeg.as_deref(), downloaded_video_path(&output.stdout))
                {
                    generate_video_cover(&app, &path, ffmpeg, request_id, cancel).await;
                }
                return Ok("下载完成".into());
            }
            let stderr = String::from_utf8_lossy(&output.stderr);
            if stderr.contains("HTTP Error 403") {
                let _ = app.emit(
                    &format!("video-download-progress-{request_id}"),
                    serde_json::json!({
                        "stage": "retrying", "percent": null,
                        "detail": "访问受限，正在切换格式重试…"
                    }),
                );
                // 部分视频拒绝分离音视频地址，退回带音频的单文件格式继续下载。
                let retry = ytdlp_download_command_with_format(
                    &program,
                    dest,
                    &parsed,
                    ffmpeg.as_deref(),
                    cookies.as_deref(),
                    Some(if direct_hls {
                        "0"
                    } else {
                        "best[vcodec!=none][acodec!=none]"
                    }),
                    cookie_file.as_deref(),
                );
                let retry_output = run_ytdlp_with_progress(&app, retry, request_id, cancel).await?;
                if retry_output.status.success() {
                    if let (Some(ffmpeg), Some(path)) = (
                        ffmpeg.as_deref(),
                        downloaded_video_path(&retry_output.stdout),
                    ) {
                        generate_video_cover(&app, &path, ffmpeg, request_id, cancel).await;
                    }
                    return Ok("下载完成".into());
                }
                let retry_stderr = String::from_utf8_lossy(&retry_output.stderr);
                let detail = retry_stderr
                    .lines()
                    .rev()
                    .find(|line| !line.trim().is_empty())
                    .unwrap_or("下载失败");
                return Err(format!(
                    "yt-dlp 下载失败：{}",
                    detail.chars().take(240).collect::<String>()
                ));
            }
            if ffmpeg.is_none() && stderr.contains("Requested format is not available") {
                return Err("该链接未提供自带音频的视频格式，请安装 FFmpeg 后重试，以便分别下载音视频并合并。".into());
            }
            let detail = stderr
                .lines()
                .rev()
                .find(|line| !line.trim().is_empty())
                .unwrap_or("下载失败");
            return Err(format!(
                "yt-dlp 下载失败：{}",
                detail.chars().take(240).collect::<String>()
            ));
        }
    }
    if !is_douyin && is_hls(&parsed, "") {
        return Err("下载 m3u8 视频需要安装 yt-dlp，安装后可重新尝试下载。".into());
    }
    let video_url = reqwest::Url::parse(&download_url).map_err(|e| e.to_string())?;
    let mut request = reqwest::Client::builder()
        .user_agent("Mozilla/5.0")
        .timeout(std::time::Duration::from_secs(180))
        .build()
        .map_err(|e| e.to_string())?
        .get(video_url.clone());
    if is_douyin {
        request = request.header(reqwest::header::REFERER, "https://www.douyin.com/");
    }
    let mut response = tokio::select! {
        _ = &mut *cancel => return Err("下载已取消".into()),
        result = request.send() => result,
    }
    .map_err(|e| format!("无法获取视频：{e}"))?
    .error_for_status()
    .map_err(|e| format!("视频请求失败：{e}"))?;
    let mime = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if is_hls(response.url(), mime) {
        return Err("下载 m3u8 视频需要安装 yt-dlp，安装后可重新尝试下载。".into());
    }
    if !mime.starts_with("video/") && !mime.contains("octet-stream") {
        return Err(if is_douyin {
            "抖音未返回可下载的视频内容，请检查链接是否公开。"
        } else {
            "链接没有返回可下载的视频文件；此类网站请安装 yt-dlp。"
        }
        .into());
    }
    let ext = match mime.split(';').next().unwrap_or("").trim() {
        "video/webm" => "webm",
        "video/quicktime" => "mov",
        "video/x-matroska" => "mkv",
        _ => "mp4",
    };
    let name = if !suggested_title.trim().is_empty() {
        suggested_title
    } else {
        video_url
            .path_segments()
            .and_then(|mut segments| segments.next_back())
            .filter(|name| !name.is_empty() && name.len() < 160 && !name.contains(['/', '\\']))
            .unwrap_or("video")
            .to_string()
    };
    let name = safe_filename(&name);
    let name = if Path::new(&name).extension().is_some() {
        name
    } else {
        format!("{name}.{ext}")
    };
    let mut path = dest.join(&name);
    if path.exists() {
        let stem = Path::new(&name)
            .file_stem()
            .unwrap_or_default()
            .to_string_lossy();
        let suffix = Path::new(&name)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or(ext);
        path = dest.join(format!(
            "{stem}-{}.{}",
            chrono::Utc::now().timestamp(),
            suffix
        ));
    }
    let mut file = tokio::fs::File::create(&path)
        .await
        .map_err(|e| format!("无法创建文件：{e}"))?;
    loop {
        let chunk = tokio::select! {
            _ = &mut *cancel => {
                drop(file);
                let _ = tokio::fs::remove_file(&path).await;
                return Err("下载已取消".into());
            }
            result = response.chunk() => result.map_err(|e| format!("读取视频失败：{e}"))?,
        };
        let Some(chunk) = chunk else { break };
        file.write_all(&chunk)
            .await
            .map_err(|e| format!("保存失败：{e}"))?;
    }
    file.flush().await.map_err(|e| e.to_string())?;
    drop(file);
    if let Some(ffmpeg) = find_ffmpeg(None).await {
        generate_video_cover(&app, &path, &ffmpeg, request_id, cancel).await;
    }
    Ok(format!("已保存到 {}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cover_paths_keep_video_extension_and_parse_final_download_output() {
        let video = Path::new("目录 with spaces/clip.mp4");
        assert_eq!(
            video_cover_path(video),
            Path::new("目录 with spaces/clip.mp4.cover.jpg")
        );
        assert_ne!(
            video_cover_path(video),
            video_cover_path(Path::new("目录 with spaces/clip.webm"))
        );
        let path = "C:\\视频 with spaces\\clip.mp4";
        let output = format!(
            "download progress\nnexus-file:{}\nfinished\n",
            serde_json::to_string(path).unwrap()
        );
        assert_eq!(
            downloaded_video_path(output.as_bytes()),
            Some(PathBuf::from(path))
        );
        assert!(downloaded_video_path(b"nexus-file:invalid\n").is_none());
    }

    #[test]
    fn progress_distinguishes_tracks_and_estimated_totals() {
        let video = parse_ytdlp_progress(r#"nexus-progress:{"progress":{"downloaded_bytes":100,"total_bytes":100,"status":"finished"},"format_id":"137","vcodec":"avc1","acodec":"none"}"#).unwrap();
        let audio = parse_ytdlp_progress(r#"nexus-progress:{"progress":{"downloaded_bytes":10,"total_bytes_estimate":200},"format_id":"140","vcodec":"none","acodec":"aac"}"#).unwrap();
        assert_eq!(video["stage"], "video");
        assert_eq!(video["percent"], 100.0);
        assert_eq!(video["estimated"], false);
        assert_eq!(audio["stage"], "audio");
        assert_eq!(audio["percent"], 5.0);
        assert_eq!(audio["estimated"], true);
        assert_ne!(video["formatId"], audio["formatId"]);
        let processing = parse_ytdlp_progress("nexus-postprocess:{}").unwrap();
        assert_eq!(processing["stage"], "processing");
        assert!(processing["percent"].is_null());
    }

    #[test]
    fn progress_handles_unknown_size_and_ignores_regular_output() {
        let unknown = parse_ytdlp_progress(r#"nexus-progress:{"progress":{"downloaded_bytes":512,"total_bytes":0},"vcodec":"h264","acodec":"aac"}"#).unwrap();
        assert_eq!(unknown["stage"], "media");
        assert!(unknown["percent"].is_null());
        assert_eq!(unknown["received"], 512);
        assert!(parse_ytdlp_progress("[download] 100% of 1MiB").is_none());
        assert!(parse_ytdlp_progress("nexus-progress:invalid").is_none());
    }

    #[test]
    fn download_format_requires_audio_and_only_merges_with_ffmpeg() {
        let url = parse_video_input("https://www.youtube.com/watch?v=abc123").unwrap();
        let program = Path::new("yt-dlp");
        let destination = Path::new("videos");
        let args = |command: Command| {
            command
                .as_std()
                .get_args()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect::<Vec<_>>()
        };
        let without = args(ytdlp_download_command(
            program,
            destination,
            &url,
            None,
            None,
        ));
        assert!(
            without
                .windows(2)
                .any(|pair| pair == ["-o", "%(id)s.%(ext)s"])
        );
        assert!(
            without
                .windows(2)
                .any(|pair| pair == ["-f", "best[vcodec!=none][acodec!=none]"])
        );
        assert!(!without.iter().any(|arg| arg == "--ffmpeg-location"));

        let ffmpeg = Path::new("tools with spaces/ffmpeg.exe");
        let with = args(ytdlp_download_command(
            program,
            destination,
            &url,
            Some(ffmpeg),
            None,
        ));
        assert!(
            with.windows(2)
                .any(|pair| pair == ["--ffmpeg-location", "tools with spaces/ffmpeg.exe"])
        );
        assert!(
            with.windows(2)
                .any(|pair| pair == ["-f", "bestvideo+bestaudio/best[vcodec!=none][acodec!=none]"])
        );
    }

    #[test]
    fn extended_download_links_are_passed_as_a_single_url() {
        for value in [
            "https://www.youtube.com/watch?v=abc123&list=playlist",
            "https://cdn.example.com/live/index.m3u8?token=a%2Bb&expires=123",
        ] {
            let url = parse_video_input(value).unwrap();
            let command = ytdlp_download_command(
                Path::new("yt-dlp"),
                Path::new("videos with spaces"),
                &url,
                None,
                None,
            );
            let args: Vec<_> = command
                .as_std()
                .get_args()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect();
            assert_eq!(&args[args.len() - 2..], &["--", value]);
            assert!(args.iter().any(|arg| arg == "--no-playlist"));
            assert!(args.iter().any(|arg| arg == "--hls-prefer-native"));
            assert!(
                args.windows(2)
                    .any(|pair| pair == ["-P", "videos with spaces"])
            );
        }
    }

    #[test]
    fn hls_manifests_are_not_saved_as_video_files() {
        let stream = parse_video_input("https://example.com/INDEX.M3U8?token=123").unwrap();
        assert!(is_hls(&stream, "application/octet-stream"));
        let endpoint = parse_video_input("https://example.com/stream?id=123").unwrap();
        for mime in [
            "application/vnd.apple.mpegurl",
            "application/x-mpegURL; charset=utf-8",
            "video/x-mpegurl",
        ] {
            assert!(is_hls(&endpoint, mime));
        }
        assert!(!is_hls(&endpoint, "video/mp4"));
        assert!(!is_hls(&endpoint, "video/webm"));
    }

    #[test]
    fn douyin_supported_links() {
        let id = "7647476676246875035";
        for value in [
            format!("https://www.douyin.com/video/{id}"),
            format!("https://www.douyin.com/note/{id}/?from=share"),
            format!("https://www.iesdouyin.com/share/video/{id}/"),
            format!("https://www.douyin.com/user/abc?modal_id={id}"),
            format!("https://www.douyin.com/?aweme_id={id}"),
            format!("https://www.iesdouyin.com/share/?item_id={id}"),
        ] {
            assert_eq!(
                douyin_target(&parse_video_input(&value).unwrap())
                    .unwrap()
                    .as_str(),
                format!("https://www.douyin.com/video/{id}/")
            );
        }
        let share = "2.51 :9pm 01/29 zTy:/ h@b.nD 娶不到这样的我就不死了 # cos # 芙宁娜 # 私设 # 原神  https://v.douyin.com/ty73Ij6q1Bo/ 复制此链接，打开Dou音搜索，直接观看视频！";
        assert_eq!(
            douyin_target(&parse_video_input(share).unwrap())
                .unwrap()
                .as_str(),
            "https://v.douyin.com/ty73Ij6q1Bo/"
        );
        assert_eq!(
            parse_video_input("分享（https://v.douyin.com/ty73Ij6q1Bo/）。")
                .unwrap()
                .as_str(),
            "https://v.douyin.com/ty73Ij6q1Bo/"
        );
    }

    #[test]
    fn rejects_invalid_video_inputs() {
        for value in [
            "",
            "只有分享文案",
            "file:///tmp/video.mp4",
            "javascript:alert(1)",
        ] {
            assert!(parse_video_input(value).is_err());
        }
        for value in [
            "https://www.douyin.com/video/abc",
            "https://www.douyin.com/?modal_id=abc",
            "https://www.douyin.com/user/123",
            "https://douyin.com.example.com/video/123",
        ] {
            assert!(douyin_target(&parse_video_input(value).unwrap()).is_err());
        }
        assert_eq!(
            parse_video_input("https://example.com/video.mp4?token=a&x=2")
                .unwrap()
                .as_str(),
            "https://example.com/video.mp4?token=a&x=2"
        );
    }
}
