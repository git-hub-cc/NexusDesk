use super::media_import::{
    VIDEO_EXTENSIONS, attached_video_covers, existing_video_cover, video_cover_path,
};
use crate::core::process::hidden_async_command;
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
static PREVIEW_CONVERSION_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static VIDEO_DOWNLOAD_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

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

pub(crate) fn video_directory() -> Result<PathBuf, String> {
    let root = dirs::home_dir()
        .ok_or("无法获取用户目录")?
        .join(".nexus")
        .join("video");
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    Ok(root)
}

#[tauri::command]
pub fn list_local_videos() -> Result<Vec<LocalVideo>, String> {
    list_local_videos_in(&video_directory()?)
}

pub(crate) fn list_local_videos_in(root: &Path) -> Result<Vec<LocalVideo>, String> {
    let mut videos = Vec::new();
    for entry in std::fs::read_dir(root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        if !path.is_file()
            || !path.extension().and_then(|v| v.to_str()).is_some_and(|v| {
                VIDEO_EXTENSIONS
                    .iter()
                    .any(|extension| v.eq_ignore_ascii_case(extension))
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
            .then_with(|| a.path.cmp(&b.path))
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
        for cover in attached_video_covers(&video) {
            match std::fs::remove_file(cover) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.to_string()),
            }
        }
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn rename_local_video(path: String, name: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let video = PathBuf::from(path);
        let metadata = std::fs::symlink_metadata(&video).map_err(|error| error.to_string())?;
        if !metadata.is_file() {
            return Err("视频文件不存在或无法访问".into());
        }
        if name.is_empty() || name.contains(['/', '\\']) || name.ends_with(['.', ' ']) {
            return Err("无效的视频文件名".into());
        }
        let target = video.with_file_name(&name);
        if target == video {
            return Ok(video.to_string_lossy().into_owned());
        }
        if target.exists() {
            return Err("目标文件已存在".into());
        }
        let old_stem = video
            .file_stem()
            .ok_or("无效的视频文件路径")?
            .to_string_lossy();
        let new_stem = target
            .file_stem()
            .ok_or("无效的视频文件名")?
            .to_string_lossy();
        let mut pairs = vec![(video.clone(), target.clone())];
        let info = video.with_file_name(format!("{old_stem}.info.json"));
        if info.exists() {
            pairs.push((info, video.with_file_name(format!("{new_stem}.info.json"))));
        }
        for cover in attached_video_covers(&video).chain(
            ["jpg", "jpeg", "png", "webp", "gif", "bmp", "avif"]
                .iter()
                .map(|extension| video.with_extension(extension)),
        ) {
            if cover.exists() {
                let extension = cover.extension().ok_or("无效的封面文件名")?;
                let destination = if cover
                    .to_string_lossy()
                    .starts_with(&format!("{}.", video.to_string_lossy()))
                {
                    PathBuf::from(format!(
                        "{}.cover.{}",
                        target.to_string_lossy(),
                        extension.to_string_lossy()
                    ))
                } else {
                    target.with_extension(extension)
                };
                if !pairs.iter().any(|(source, _)| source == &cover) {
                    pairs.push((cover, destination));
                }
            }
        }
        if pairs
            .iter()
            .any(|(source, destination)| destination.exists() && destination != source)
        {
            return Err("视频或配套文件的目标名称已存在".into());
        }
        let mut moved = Vec::new();
        for (source, destination) in &pairs {
            if let Err(error) = std::fs::rename(source, destination) {
                for (old, new) in moved.into_iter().rev() {
                    let _ = std::fs::rename(new, old);
                }
                return Err(error.to_string());
            }
            moved.push((source.clone(), destination.clone()));
        }
        Ok(target.to_string_lossy().into_owned())
    })
    .await
    .map_err(|error| error.to_string())?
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
    let cover = video_cover_path(video, "jpg");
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
    let mut command = hidden_async_command(program);
    command.stdin(Stdio::null()).kill_on_drop(true);
    command
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8");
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

pub(crate) async fn find_ffmpeg(ytdlp: Option<&Path>) -> Option<PathBuf> {
    let name = if cfg!(windows) {
        "ffmpeg.exe"
    } else {
        "ffmpeg"
    };
    let mut paths = Vec::new();
    if let Some(dir) = ytdlp.and_then(Path::parent) {
        paths.push(dir.join(name));
    }
    #[cfg(windows)]
    if let Some(dir) = crate::bundled_software_dir() {
        paths.push(dir.join("ffmpeg/bin").join(name));
    }
    if let Some(path) = std::env::var_os("PATH") {
        paths.extend(std::env::split_paths(&path).map(|dir| dir.join(name)));
    }
    if let Some(home) = dirs::home_dir() {
        paths.push(home.join(".local/bin").join(name));
        #[cfg(windows)]
        paths.push(home.join("AppData/Local/Microsoft/WinGet/Links").join(name));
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

#[allow(clippy::too_many_arguments)]
fn ytdlp_download_command_with_format(
    program: &Path,
    destination: &Path,
    url: &reqwest::Url,
    ffmpeg: Option<&Path>,
    cookies: Option<&str>,
    format: Option<&str>,
    cookie_file: Option<&Path>,
    mode: &str,
) -> Command {
    let mut command = video_tool_command(program);
    match mode {
        "probe" => {
            command.args(["--simulate", "--print", "nexus-file:%(filename)j"]);
        }
        "overwrite" => {
            command.args(["--force-overwrites", "--no-continue"]);
        }
        _ => {
            command.arg("--continue");
        }
    }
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
        // yt-dlp 调用此 FFmpeg 合并独立音视频轨道；对于不提供
        // 独立轨道的网站，回退到已合并的格式。
        command
            .arg("--ffmpeg-location")
            .arg(ffmpeg)
            .args(["-f", "bestvideo+bestaudio/best[vcodec!=none][acodec!=none]"]);
    } else {
        // 无法合并时，绝不回退到无声视频。
        command.args(["-f", "best[vcodec!=none][acodec!=none]"]);
    }
    if let Some(cookie_file) = cookie_file {
        command.arg("--cookies").arg(cookie_file);
    } else if let Some(cookies) = cookies.filter(|value| !value.is_empty()) {
        command
            .arg("--add-header")
            .arg(format!("Cookie: {cookies}"));
    }
    if mode == "probe" {
        command.arg("--simulate");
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
    let stdout = match child.stdout.take() {
        Some(stdout) => stdout,
        None => {
            terminate_ytdlp(&mut child).await;
            return Err("无法读取 yt-dlp 输出".into());
        }
    };
    let stderr = match child.stderr.take() {
        Some(stderr) => stderr,
        None => {
            terminate_ytdlp(&mut child).await;
            return Err("无法读取 yt-dlp 错误输出".into());
        }
    };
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
                terminate_ytdlp(&mut child).await;
                return Err("下载已取消".into());
            }
            result = stdout_reader.next_line(), if !stdout_done => match result {
                Ok(Some(line)) => {
                    emit_ytdlp_progress(app, &event, &line);
                    stdout_output.extend_from_slice(line.as_bytes());
                    stdout_output.push(b'\n');
                }
                Ok(None) => stdout_done = true,
                Err(error) => {
                    terminate_ytdlp(&mut child).await;
                    return Err(format!("无法读取 yt-dlp 输出：{error}"));
                },
            },
            result = stderr_reader.next_line(), if !stderr_done => match result {
                Ok(Some(line)) => {
                    emit_ytdlp_progress(app, &event, &line);
                    stderr_output.extend_from_slice(line.as_bytes());
                    stderr_output.push(b'\n');
                }
                Ok(None) => stderr_done = true,
                Err(error) => {
                    terminate_ytdlp(&mut child).await;
                    return Err(format!("无法读取 yt-dlp 错误输出：{error}"));
                },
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

async fn terminate_ytdlp(child: &mut tokio::process::Child) {
    if child.try_wait().ok().flatten().is_none() {
        let _ = child.kill().await;
    }
    let _ = child.wait().await;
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
    // 复制的分享消息在实际链接前后可能包含其他文本。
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
    cancel: &mut oneshot::Receiver<()>,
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
                if let Ok(mut slot) = callback_tx.lock() && let Some(sender) = slot.take() { let _ = sender.send(result); }
                return false;
            }
            matches!(url.scheme(), "http" | "https")
        }).build().map_err(|e| format!("无法启动抖音解析器：{e}"))?;
    let result = tokio::select! {
        _ = cancel => Err("下载已取消".into()),
        received = tokio::time::timeout(std::time::Duration::from_secs(60), rx) => {
            received.map_err(|_| "抖音解析超时，请检查网络或分享链接".to_string())
                .and_then(|received| received.map_err(|_| "抖音解析已中断".to_string()))
        }
    };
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
pub async fn prepare_video_for_preview(path: String) -> Result<String, String> {
    let Some(ffmpeg) = find_ffmpeg(None).await else {
        return Ok(path);
    };
    let Some(ffprobe) = find_ffprobe(&ffmpeg).await else {
        return transcode_video_for_preview(path).await;
    };
    let output = video_tool_command(&ffprobe)
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=codec_name",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
        ])
        .arg(&path)
        .output()
        .await
        .map_err(|error| format!("读取视频编码失败：{error}"))?;
    if !output.status.success() {
        return Err(format!(
            "读取视频编码失败：{}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    if String::from_utf8_lossy(&output.stdout).trim() == "hevc" {
        return transcode_video_for_preview(path).await;
    }
    Ok(path)
}

#[tauri::command]
pub async fn transcode_video_for_preview(path: String) -> Result<String, String> {
    // 防止 StrictMode 或多个窗口同时转换并读取未写完的缓存。
    let _guard = PREVIEW_CONVERSION_LOCK.lock().await;
    let source = PathBuf::from(&path)
        .canonicalize()
        .map_err(|_| "视频文件不存在或无法访问")?;
    if !source.is_file() {
        return Err("视频文件不存在或无法访问".into());
    }
    let ffmpeg = find_ffmpeg(None)
        .await
        .ok_or("未检测到 FFmpeg，无法播放此编码的视频")?;
    let metadata = std::fs::metadata(&source).map_err(|error| error.to_string())?;
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |duration| duration.as_nanos());
    let key = blake3::hash(
        format!(
            "h264-aac-normalized-v5:{}:{}:{}",
            source.display(),
            metadata.len(),
            modified
        )
        .as_bytes(),
    );
    let cache_dir = dirs::home_dir()
        .ok_or("无法确定用户缓存目录")?
        .join(".nexus/video");
    std::fs::create_dir_all(&cache_dir)
        .map_err(|error| format!("创建视频缓存目录失败：{error}"))?;
    let target = cache_dir.join(format!("nexusdesk-preview-{}.mp4", key.to_hex()));
    if target.is_file() {
        return Ok(target.to_string_lossy().into_owned());
    }
    let staging = target.with_extension("partial.mp4");
    let mut command = video_tool_command(&ffmpeg);
    command
        .args(["-y", "-hide_banner", "-loglevel", "error", "-i"])
        .arg(&source)
        .args([
            "-map",
            "0:v:0",
            "-map",
            "0:a:0?",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-ar",
            "48000",
            "-ac",
            "2",
            "-af",
            "aresample=async=1:first_pts=0",
            "-movflags",
            "+faststart",
        ])
        .arg(&staging);
    let output = command
        .output()
        .await
        .map_err(|error| format!("启动 FFmpeg 失败：{error}"))?;
    if !output.status.success() {
        let _ = std::fs::remove_file(&staging);
        let detail = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "视频兼容转换失败：{}",
            detail.lines().last().unwrap_or("未知错误")
        ));
    }
    std::fs::rename(&staging, &target).map_err(|error| format!("保存视频预览缓存失败：{error}"))?;
    Ok(target.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn convert_mkv_to_mp4(path: String) -> Result<String, String> {
    convert_mkv_with_cancel(path, std::future::pending()).await
}

pub(crate) async fn convert_mkv_with_cancel(
    path: String,
    cancel_request: impl Future<Output = ()>,
) -> Result<String, String> {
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
    let cancel = std::sync::Arc::new(tokio::sync::Mutex::new(Some(cancel_tx)));
    {
        let mut tasks = conversion_tasks().lock().await;
        if tasks.contains_key(&task_key) {
            return Err("该 MKV 文件正在转码".into());
        }
        tasks.insert(task_key.clone(), cancel.clone());
    }
    let operation = convert_mkv_to_mp4_inner(&source, &mut cancel_rx);
    tokio::pin!(operation);
    let result = tokio::select! {
        result = &mut operation => result,
        _ = cancel_request => {
            if let Some(sender) = cancel.lock().await.take() {
                let _ = sender.send(());
            }
            operation.await
        }
    };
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
            .arg(source)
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
    overwrite: Option<bool>,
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
    let result = download_video_inner(
        app,
        url,
        destination,
        &request_id,
        &mut cancel_rx,
        overwrite.unwrap_or(false),
    )
    .await;
    video_download_tasks().lock().await.remove(&request_id);
    result.map(|(_, message)| message)
}

#[tauri::command]
pub async fn cancel_video_download(request_id: String) -> Result<(), String> {
    if let Some(cancel) = video_download_tasks().lock().await.remove(&request_id) {
        let _ = cancel.send(());
    }
    Ok(())
}

pub(crate) async fn download_video_inner(
    app: tauri::AppHandle,
    url: String,
    destination: String,
    request_id: &str,
    cancel: &mut oneshot::Receiver<()>,
    overwrite: bool,
) -> Result<(PathBuf, String), String> {
    let _download_guard = tokio::select! {
        _ = &mut *cancel => return Err("下载已取消".into()),
        guard = VIDEO_DOWNLOAD_LOCK.lock() => guard,
    };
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
        resolve_douyin(&app, &parsed, cancel).await?
    } else {
        (parsed.to_string(), String::new())
    };
    let direct_file = Path::new(parsed.path())
        .extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| {
            VIDEO_EXTENSIONS
                .iter()
                .any(|ext| value.eq_ignore_ascii_case(ext))
        });
    if !is_douyin
        && !direct_file
        && let Some(program) = find_ytdlp().await
    {
        let ffmpeg = find_ffmpeg(Some(&program)).await;
        let cookies = if host == "youtube.com"
            || host.ends_with(".youtube.com")
            || host == "youtu.be"
            || host.ends_with(".youtu.be")
        {
            crate::commands::browser::browser_downloads::cookies_for_url(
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
            .then(crate::commands::browser::browser_downloads::youtube_cookie_file)
            .flatten()
            .filter(|path| path.is_file());
        let direct_hls = is_hls(&parsed, "");
        if !overwrite {
            let probe = run_ytdlp_with_progress(
                &app,
                ytdlp_download_command_with_format(
                    &program,
                    dest,
                    &parsed,
                    ffmpeg.as_deref(),
                    cookies.as_deref(),
                    direct_hls.then_some("0"),
                    cookie_file.as_deref(),
                    "probe",
                ),
                request_id,
                cancel,
            )
            .await?;
            if let Some(path) = downloaded_video_path(&probe.stdout)
                && path.is_file()
            {
                return Err("VIDEO_DOWNLOAD_EXISTS".into());
            }
        }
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
                if overwrite { "overwrite" } else { "resume" },
            ),
            request_id,
            cancel,
        )
        .await?;
        if output.status.success() {
            let path = downloaded_video_path(&output.stdout).ok_or("无法确定下载文件路径")?;
            if let Some(ffmpeg) = ffmpeg.as_deref() {
                generate_video_cover(&app, &path, ffmpeg, request_id, cancel).await;
            }
            return Ok((path, "下载完成".into()));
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
                if overwrite { "overwrite" } else { "resume" },
            );
            let retry_output = run_ytdlp_with_progress(&app, retry, request_id, cancel).await?;
            if retry_output.status.success() {
                let path =
                    downloaded_video_path(&retry_output.stdout).ok_or("无法确定下载文件路径")?;
                if let Some(ffmpeg) = ffmpeg.as_deref() {
                    generate_video_cover(&app, &path, ffmpeg, request_id, cancel).await;
                }
                return Ok((path, "下载完成".into()));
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
            return Err(
                "该链接未提供自带音频的视频格式，请安装 FFmpeg 后重试，以便分别下载音视频并合并。"
                    .into(),
            );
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
    let resume_request = request.try_clone().ok_or("无法创建续传请求")?;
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
    let name = if Path::new(&name)
        .extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| {
            VIDEO_EXTENSIONS
                .iter()
                .any(|ext| value.eq_ignore_ascii_case(ext))
        }) {
        name
    } else {
        format!("{name}.{ext}")
    };
    let path = dest.join(&name);
    if path.exists() && !overwrite {
        return Err("VIDEO_DOWNLOAD_EXISTS".into());
    }
    let partial = dest.join(format!("{name}.part"));
    let validator_path = dest.join(format!("{name}.part.validator"));
    let validator = response
        .headers()
        .get(reqwest::header::ETAG)
        .filter(|value| !value.as_bytes().starts_with(b"W/"))
        .or_else(|| response.headers().get(reqwest::header::LAST_MODIFIED))
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();
    let received = tokio::fs::metadata(&partial)
        .await
        .map(|meta| meta.len())
        .unwrap_or(0);
    let previous_validator = tokio::fs::read_to_string(&validator_path)
        .await
        .unwrap_or_default();
    let validator_record =
        serde_json::to_string(&(parsed.as_str(), &validator)).map_err(|error| error.to_string())?;
    let mut append = false;
    if !overwrite && received > 0 && !validator.is_empty() && validator_record == previous_validator
    {
        let resumed = tokio::select! {
            _ = &mut *cancel => return Err("下载已取消".into()),
            result = resume_request.header(reqwest::header::RANGE, format!("bytes={received}-"))
                .header(reqwest::header::IF_RANGE, &validator).send() => result,
        }
        .map_err(|error| format!("续传请求失败：{error}"))?;
        let expected = format!("bytes {received}-");
        append = resumed.status() == reqwest::StatusCode::PARTIAL_CONTENT
            && resumed
                .headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|value| value.to_str().ok())
                .is_some_and(|value| value.starts_with(&expected));
        if append {
            response = resumed;
        }
    }
    let mut file = tokio::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .append(append)
        .truncate(!append)
        .open(&partial)
        .await
        .map_err(|e| format!("无法创建文件：{e}"))?;
    tokio::fs::write(&validator_path, &validator_record)
        .await
        .map_err(|e| e.to_string())?;
    let mut received = if append { received } else { 0 };
    let total = response
        .content_length()
        .map(|remaining| remaining + received);
    let mut last_progress = std::time::Instant::now();
    loop {
        let chunk = tokio::select! {
            _ = &mut *cancel => {
                drop(file);
                return Err("下载已取消".into());
            }
            result = response.chunk() => result.map_err(|e| format!("读取视频失败：{e}"))?,
        };
        let Some(chunk) = chunk else { break };
        file.write_all(&chunk)
            .await
            .map_err(|e| format!("保存失败：{e}"))?;
        received += chunk.len() as u64;
        if last_progress.elapsed() >= std::time::Duration::from_millis(250)
            || total == Some(received)
        {
            let percent = total
                .filter(|total| *total != 0)
                .map(|total| (received as f64 * 100.0 / total as f64).min(100.0));
            let _ = app.emit(
                &format!("video-download-progress-{request_id}"),
                serde_json::json!({
                    "stage":"media","percent":percent,"detail":"","received":received,"total":total,
                }),
            );
            last_progress = std::time::Instant::now();
        }
    }
    file.flush().await.map_err(|e| e.to_string())?;
    drop(file);
    tokio::fs::rename(&partial, &path)
        .await
        .map_err(|e| format!("无法保存视频：{e}"))?;
    let _ = tokio::fs::remove_file(&validator_path).await;
    if let Some(ffmpeg) = find_ffmpeg(None).await {
        generate_video_cover(&app, &path, &ffmpeg, request_id, cancel).await;
    }
    let message = format!("已保存到 {}", path.display());
    Ok((path, message))
}
