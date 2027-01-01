//! scrcpy 5.0.0+ 协议，统一转换为前端数据包格式。
use super::mirror_display_power::DisplayWakeLock;
use crate::core::process::hidden_command;
#[path = "adb_runtime.rs"]
pub(super) mod adb_runtime;
pub(crate) use adb_runtime::shutdown as shutdown_adb;
#[path = "android_app_windows.rs"]
pub mod app_windows;
#[path = "mirror_gesture.rs"]
pub mod mirror_gesture;
#[path = "mirror_video_socket.rs"]
mod video_socket;
use serde::Serialize;
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions, TryLockError},
    io::{self, BufRead, BufReader, Read, Write},
    net::{Shutdown, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        Arc, LazyLock, Mutex, Weak,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{
    Manager,
    ipc::{Channel, JavaScriptChannelId, Response},
};
use video_socket::VideoSocket;

fn validate_version(version: &str) -> Result<(), String> {
    let mut parts = version.split('.');
    let major = parts.next().and_then(|part| part.parse::<u32>().ok());
    let minor = parts.next().and_then(|part| part.parse::<u32>().ok());
    let patch = parts.next().and_then(|part| part.parse::<u32>().ok());
    if parts.next().is_none()
        && matches!((major, minor, patch), (Some(major), Some(minor), Some(patch)) if (major, minor, patch) >= (5, 0, 0))
    {
        Ok(())
    } else {
        Err(format!("暂不支持 scrcpy {version}，需要 5.0.0 或更高版本"))
    }
}
type Sessions = Arc<Mutex<HashMap<String, Arc<Session>>>>;

pub(super) struct AudioSession {
    serial: String,
    port: Option<String>,
    child: Option<Child>,
    socket: Option<TcpStream>,
    control: Option<TcpStream>,
    pub(super) ended: tokio::sync::oneshot::Receiver<()>,
    _adb: adb_runtime::Lease,
}

impl Drop for AudioSession {
    fn drop(&mut self) {
        if let Some(control) = self.control.take() {
            let _ = control.shutdown(Shutdown::Both);
        }
        if let Some(socket) = self.socket.take() {
            let _ = socket.shutdown(Shutdown::Both);
        }
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        if let Some(port) = self.port.take() {
            let mut command = adb();
            command.args([
                "-s",
                &self.serial,
                "forward",
                "--remove",
                &format!("tcp:{port}"),
            ]);
            let _ = output(command);
        }
    }
}

enum AppAudioSelection {
    All,
    Secondary(Vec<u32>),
}

impl AppAudioSelection {
    fn write_to(&self, control: &mut TcpStream) -> io::Result<()> {
        let count = match self {
            Self::All => -1,
            Self::Secondary(uids) => uids.len() as i32,
        };
        control.write_all(&count.to_be_bytes())?;
        if let Self::Secondary(uids) = self {
            for uid in uids {
                control.write_all(&uid.to_be_bytes())?;
            }
        }
        Ok(())
    }
}

pub(super) fn start_audio(
    serial: &str,
    phone_audio: bool,
    channel: Channel<Response>,
    stopped: &AtomicBool,
    tab_audio_session: Option<String>,
) -> Result<AudioSession, String> {
    start_audio_source(
        serial,
        phone_audio,
        channel,
        stopped,
        tab_audio_session,
        None,
        || {},
    )
}

fn start_audio_source(
    serial: &str,
    phone_audio: bool,
    channel: Channel<Response>,
    stopped: &AtomicBool,
    tab_audio_session: Option<String>,
    selection: Option<&AppAudioSelection>,
    activate: impl FnOnce(),
) -> Result<AudioSession, String> {
    require_supported_android(serial)?;
    let helper = selection
        .map(|_| tempfile::tempdir())
        .transpose()
        .map_err(|error| error.to_string())?;
    let (server, version) = if let Some(directory) = &helper {
        let path = directory.path().join("mirror-app-audio.dex");
        fs::write(
            &path,
            include_bytes!("../../../android/mirror-app-audio.dex"),
        )
        .map_err(|error| error.to_string())?;
        (path, String::new())
    } else {
        server_tools()?
    };
    let scid = std::process::id()
        .wrapping_mul(65537)
        .wrapping_add(NEXT_ID.fetch_add(1, Ordering::Relaxed))
        & 0x7fffffff;
    if let Some(session) = &tab_audio_session {
        log::info!(target: "android_tab_audio", "route_start session={session} scrcpy_id=audio-{scid:08x}");
    }
    let adb_lease = adb_runtime::acquire()?;
    let remote = format!("/data/local/tmp/nexusdesk-audio-{scid:08x}.jar");
    let mut push = adb();
    push.args(["-s", serial, "push"]).arg(server).arg(&remote);
    output(push)?;
    let result = (|| {
        let (finished, ended) = tokio::sync::oneshot::channel();
        let mut audio = AudioSession {
            serial: serial.into(),
            port: None,
            child: None,
            socket: None,
            control: None,
            ended,
            _adb: adb_runtime::acquire()?,
        };
        let mut forward = adb();
        forward.args([
            "-s",
            serial,
            "forward",
            "tcp:0",
            &format!("localabstract:scrcpy_{scid:08x}"),
        ]);
        let allocated = output(forward)?;
        audio.port = Some(allocated.clone());
        let port = allocated.parse::<u16>().map_err(|_| "ADB 返回了无效端口")?;
        let mut command = adb();
        command.args([
            "-s",
            serial,
            "shell",
            &format!("CLASSPATH={remote}"),
            "app_process",
            "/",
        ]);
        if let Some(selection) = selection {
            command.args(["MirrorAppAudio", &format!("scrcpy_{scid:08x}")]);
            match selection {
                AppAudioSelection::All => command.arg("all"),
                AppAudioSelection::Secondary(uids) => command
                    .arg("secondary")
                    .args(uids.iter().map(u32::to_string)),
            };
        } else {
            command.args([
                "com.genymobile.scrcpy.Server",
                &version,
                &format!("scid={scid:08x}"),
                "tunnel_forward=true",
                "video=false",
                "control=false",
                "audio=true",
                "audio_codec=raw",
                if phone_audio {
                    "audio_source=playback"
                } else {
                    "audio_source=output"
                },
                if phone_audio {
                    "audio_dup=true"
                } else {
                    "audio_dup=false"
                },
                "cleanup=false",
                "send_device_meta=false",
            ]);
        }
        activate();
        let mut child = command
            .env("ADB_SERVER_SOCKET", adb_lease.socket())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| e.to_string())?;
        if let Some(stdout) = child.stdout.take() {
            collect_server_logs(
                stdout,
                format!("audio-{scid:08x}"),
                serial.into(),
                "audio-stdout",
                None,
            );
        }
        if let Some(stderr) = child.stderr.take() {
            collect_server_logs(
                stderr,
                format!("audio-{scid:08x}"),
                serial.into(),
                "audio-stderr",
                None,
            );
        }
        audio.child = Some(child);
        let deadline = Instant::now() + Duration::from_secs(12);
        let mut socket = loop {
            if stopped.load(Ordering::Acquire) {
                return Err("连接已取消".into());
            }
            if let Ok(mut socket) = TcpStream::connect_timeout(
                &([127, 0, 0, 1], port).into(),
                Duration::from_millis(200),
            ) {
                let _ = socket.set_read_timeout(Some(Duration::from_millis(300)));
                if socket.read_exact(&mut [0]).is_ok() {
                    break socket;
                }
            }
            if Instant::now() >= deadline {
                return Err("手机音频会话启动超时".into());
            }
            thread::sleep(Duration::from_millis(100));
        };
        socket
            .set_read_timeout(Some(Duration::from_secs(10)))
            .map_err(|e| e.to_string())?;
        read_audio_header(&mut socket)?;
        if selection.is_some() {
            let mut flag = [0];
            socket
                .read_exact(&mut flag)
                .map_err(|error| error.to_string())?;
            if flag[0] == 1 {
                let timeout = Duration::from_secs(3);
                let mut control =
                    TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), timeout)
                        .map_err(|error| error.to_string())?;
                control
                    .set_read_timeout(Some(timeout))
                    .map_err(|error| error.to_string())?;
                control
                    .set_write_timeout(Some(timeout))
                    .map_err(|error| error.to_string())?;
                control
                    .read_exact(&mut flag)
                    .map_err(|error| error.to_string())?;
                if flag[0] != 0 {
                    return Err("副屏音频控制连接无效".into());
                }
                audio.control = Some(control);
            }
        }
        socket.set_read_timeout(None).map_err(|e| e.to_string())?;
        audio.socket = Some(socket.try_clone().map_err(|e| e.to_string())?);
        thread::spawn(move || {
            let reason = loop {
                let packet = match read_audio_packet(&mut socket) {
                    Ok(packet) => packet,
                    Err(error) => break error,
                };
                if channel.send(Response::new(packet)).is_err() {
                    break "desktop channel closed".into();
                }
            };
            if let Some(session) = &tab_audio_session {
                log::info!(target: "android_tab_audio", "route_return_ended session={session} reason={reason}");
            }
            let _ = channel.send(Response::new(Vec::<u8>::new()));
            let _ = finished.send(());
        });
        Ok(audio)
    })();
    let mut remove = adb();
    remove.args(["-s", serial, "shell", "rm", "-f", &remote]);
    let _ = output(remove);
    result
}

#[tauri::command]
pub async fn mirror_audio_start(
    window: tauri::Window,
    state: tauri::State<'_, MirrorState>,
    app_windows: tauri::State<'_, app_windows::AppWindows>,
    id: String,
    phone_audio: bool,
    secondary_only: Option<bool>,
    channel: Channel<Response>,
) -> Result<(), String> {
    let session = state.session(window.label(), &id)?;
    let apps = secondary_only
        .unwrap_or(false)
        .then(|| secondary_audio_state(&state, &app_windows, &session.serial).apps);
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = session.lifecycle.lock().unwrap();
        if session.stopped.load(Ordering::Acquire) {
            return Err("投屏已断开".into());
        }
        let selection = if phone_audio && apps.is_none() {
            None
        } else {
            Some(app_audio_selection(&session.serial, apps)?)
        };
        let mut slot = session.audio_session.lock().unwrap();
        *slot = Some(start_audio_source(
            &session.serial,
            phone_audio,
            channel,
            &session.stopped,
            None,
            selection.as_ref(),
            || {
                slot.take();
            },
        )?);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn app_audio_selection(
    serial: &str,
    apps: Option<Vec<app_windows::AppKey>>,
) -> Result<AppAudioSelection, String> {
    let Some(apps) = apps else {
        return Ok(AppAudioSelection::All);
    };
    let mut uids = apps
        .into_iter()
        .map(|app| app.audio_uid(serial))
        .collect::<Result<Vec<_>, _>>()?;
    uids.sort_unstable();
    uids.dedup();
    if uids.len() > 1024 {
        return Err("副屏应用过多".into());
    }
    Ok(AppAudioSelection::Secondary(uids))
}

#[tauri::command]
pub async fn mirror_audio_update_apps(
    window: tauri::Window,
    state: tauri::State<'_, MirrorState>,
    app_windows: tauri::State<'_, app_windows::AppWindows>,
    id: String,
    secondary_only: bool,
) -> Result<bool, String> {
    let session = state.session(window.label(), &id)?;
    let apps =
        secondary_only.then(|| secondary_audio_state(&state, &app_windows, &session.serial).apps);
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = session.lifecycle.lock().unwrap();
        let mut slot = session.audio_session.lock().unwrap();
        let Some(audio) = slot.as_mut() else {
            return Ok(false);
        };
        let Some(control) = audio.control.as_mut() else {
            return Ok(false);
        };
        let selection = app_audio_selection(&session.serial, apps)?;
        let mut status = [0; 4];
        if let Err(error) = selection
            .write_to(control)
            .and_then(|()| control.read_exact(&mut status))
        {
            // 读写超时后无法确定应答边界，结束会话以便前端重新连接。
            let _ = control.shutdown(Shutdown::Both);
            if let Some(socket) = &audio.socket {
                let _ = socket.shutdown(Shutdown::Both);
            }
            return Err(format!("无法更新副屏音频规则：{error}"));
        }
        let status = i32::from_be_bytes(status);
        if status != 0 {
            return Err(format!("Android 拒绝更新副屏音频规则（{status}）"));
        }
        Ok(true)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn mirror_audio_stop(
    window: tauri::Window,
    state: tauri::State<'_, MirrorState>,
    id: String,
) -> Result<(), String> {
    let session = state.session(window.label(), &id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = session.lifecycle.lock().unwrap();
        session.audio_session.lock().unwrap().take();
    })
    .await
    .map_err(|e| e.to_string())
}

fn remove_session(sessions: &Sessions, id: &str, session: &Arc<Session>) {
    let mut map = sessions.lock().unwrap();
    if map
        .get(id)
        .is_some_and(|current| Arc::ptr_eq(current, session))
    {
        map.remove(id);
    }
}

#[derive(Default)]
pub struct MirrorState(Sessions, Mutex<HashMap<String, Weak<Mutex<()>>>>);

#[derive(Default)]
struct DisplayWakeState {
    requested: bool,
    lock: Option<DisplayWakeLock>,
}

impl DisplayWakeState {
    fn should_hold(&self, minimized: bool, visible: bool, stopped: bool) -> bool {
        self.requested && !minimized && visible && !stopped
    }
}

struct Session {
    id: String,
    lifecycle: Arc<Mutex<()>>,
    owner: String,
    serial: String,
    secondary: bool,
    display_id: AtomicU32,
    secondary_page: Mutex<Option<(app_windows::SecondaryTarget, app_windows::SecondaryPage)>>,
    port: Mutex<Option<String>>,
    child: Mutex<Option<Child>>,
    video: Mutex<Option<TcpStream>>,
    audio_session: Mutex<Option<AudioSession>>,
    control: Mutex<Option<TcpStream>>,
    screen_timeout_before_mirror: Mutex<Option<String>>,
    stopped: AtomicBool,
    restore_screen: AtomicBool,
    visible: AtomicBool,
    display_wake: Mutex<DisplayWakeState>,
    adb_lease: Mutex<Option<adb_runtime::Lease>>,
    gestures: Mutex<mirror_gesture::GesturePlanner>,
    cancelled_gesture: AtomicU32,
}

fn adb() -> Command {
    let executable = resolve_adb();
    hidden_command(executable)
}

pub(super) fn resolve_adb() -> PathBuf {
    let executable_name = if cfg!(windows) { "adb.exe" } else { "adb" };
    if let Some(explicit) = std::env::var_os("NEXUSDESK_ADB").map(PathBuf::from) {
        return std::fs::canonicalize(&explicit).unwrap_or(explicit);
    }

    let mut directories = tool_directories();
    directories.extend(android_sdk_directories());
    if let Some(path) = directories
        .iter()
        .map(|dir| dir.join(executable_name))
        .filter_map(|path| std::fs::canonicalize(path).ok())
        .find(|path| adb_runtime_files_exist(path))
    {
        return path;
    }

    PathBuf::from(executable_name)
}

fn adb_runtime_files_exist(executable: &std::path::Path) -> bool {
    #[cfg(windows)]
    {
        let Some(directory) = executable.parent() else {
            return false;
        };
        directory.join("AdbWinApi.dll").is_file() && directory.join("AdbWinUsbApi.dll").is_file()
    }
    #[cfg(not(windows))]
    {
        let _ = executable;
        true
    }
}

fn android_sdk_directories() -> Vec<PathBuf> {
    let mut directories = Vec::new();
    for variable in ["ANDROID_SDK_ROOT", "ANDROID_HOME"] {
        if let Some(root) = std::env::var_os(variable).map(PathBuf::from) {
            directories.push(root.join("platform-tools"));
        }
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
        directories.push(local.join("Android/Sdk/platform-tools"));
    }
    for variable in ["ProgramFiles(x86)", "ProgramFiles"] {
        if let Some(program_files) = std::env::var_os(variable).map(PathBuf::from) {
            directories.push(program_files.join("Android/android-sdk/platform-tools"));
        }
    }
    directories
}

const MIN_ANDROID_SDK: u32 = 33;
const MIRROR_MAX_SIZES: [u32; 3] = [720, 1080, 1440];
const MIRROR_SCREEN_OFF_TIMEOUT_MS: i32 = i32::MAX;

fn screen_off_timeout_setting(serial: &str, operation: &[&str]) -> Result<String, String> {
    let mut command = adb();
    command.args(["-s", serial, "shell", "settings"]);
    command.args(operation);
    output_with_timeout(command, Duration::from_secs(2))
}

fn configure_screen_timeout(
    command: &mut Command,
    session: &Session,
    read: impl FnOnce(&str) -> Result<String, String>,
) -> Option<String> {
    if session.secondary {
        return None;
    }
    match read(&session.serial) {
        Ok(original) if original == "null" || original.parse::<i32>().is_ok() => {
            command.arg(format!("screen_off_timeout={MIRROR_SCREEN_OFF_TIMEOUT_MS}"));
            Some(original)
        }
        result => {
            log::warn!(target: "android_mirror", "skip screen timeout override id={} serial={} original={result:?}", session.id, session.serial);
            None
        }
    }
}

fn restore_timeout_setting(
    original: &str,
    mut settings: impl FnMut(&[&str]) -> Result<String, String>,
) -> Result<(), String> {
    let current = settings(&["get", "system", "screen_off_timeout"])?;
    if current == original || current.parse() != Ok(MIRROR_SCREEN_OFF_TIMEOUT_MS) {
        return Ok(());
    }
    // 只在会话设置的值仍生效时补写原值。
    if original == "null" {
        settings(&["delete", "system", "screen_off_timeout"])?;
    } else {
        settings(&["put", "system", "screen_off_timeout", original])?;
    }
    Ok(())
}

fn read_screen_off_timeout(serial: &str) -> Result<String, String> {
    screen_off_timeout_setting(serial, &["get", "system", "screen_off_timeout"])
}

fn android_sdk(serial: &str) -> Result<u32, String> {
    let mut command = adb();
    command.args(["-s", serial, "shell", "getprop", "ro.build.version.sdk"]);
    output_with_timeout(command, Duration::from_secs(2))?
        .parse::<u32>()
        .map_err(|_| "无法读取手机的 Android 版本。".into())
}

fn require_supported_android(serial: &str) -> Result<(), String> {
    if android_sdk(serial)? < MIN_ANDROID_SDK {
        return Err("安卓连接需要 Android 13 或更高版本。".into());
    }
    Ok(())
}

fn output(command: Command) -> Result<String, String> {
    output_with_timeout(command, Duration::from_secs(15))
}

fn output_with_timeout(command: Command, timeout: Duration) -> Result<String, String> {
    output_with_timeout_untrimmed(command, timeout).map(|text| text.trim().to_owned())
}

fn output_with_timeout_untrimmed(command: Command, timeout: Duration) -> Result<String, String> {
    output_bytes_with_timeout(command, timeout)
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

fn output_bytes_with_timeout(mut command: Command, timeout: Duration) -> Result<Vec<u8>, String> {
    let adb_lease = adb_runtime::acquire()?;
    command.env("ADB_SERVER_SOCKET", adb_lease.socket());
    run_output_bytes(command, timeout)
}

fn run_output_bytes(mut command: Command, timeout: Duration) -> Result<Vec<u8>, String> {
    // 为子进程轮询设置截止时间，避免设备拔出后永久阻塞关闭流程。
    let executable = command.get_program().to_string_lossy().into_owned();
    log::info!(target: "android_mirror", "adb command start executable={executable}");
    let started = Instant::now();
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| {
            if cfg!(windows) && e.raw_os_error() == Some(126) {
                format!("无法启动 {executable}：缺少 AdbWinApi.dll 或 AdbWinUsbApi.dll。请将完整的 Android SDK Platform-Tools 解压到 platform-tools 目录，或设置 NEXUSDESK_ADB 指向包含这些 DLL 的 adb.exe。")
            } else {
                format!("无法启动 {executable}，请检查工具安装路径或环境变量：{e}")
            }
        })?;
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let collect = |mut pipe: Box<dyn Read + Send>| {
        thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = pipe.read_to_end(&mut bytes);
            bytes
        })
    };
    let out = collect(Box::new(stdout));
    let err = collect(Box::new(stderr));
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(30)),
            other => {
                let _ = child.kill();
                let _ = child.wait();
                break Err(format!("{executable} 超时或退出失败：{other:?}"));
            }
        }
    };
    let out = out.join().unwrap_or_default();
    let err = err.join().unwrap_or_default();
    let status = status?;
    if !status.success() {
        let error = String::from_utf8_lossy(&err).trim().to_owned();
        log::error!(target: "android_mirror", "adb command failed executable={executable} elapsed_ms={} status={status} stderr={error}", started.elapsed().as_millis());
        return Err(error);
    }
    log::info!(target: "android_mirror", "adb command complete executable={executable} elapsed_ms={} stdout_bytes={}", started.elapsed().as_millis(), out.len());
    Ok(out)
}

#[derive(serde::Serialize, Debug, PartialEq)]
pub struct AndroidFileEntry {
    name: String,
    path: String,
    is_dir: bool,
}

pub(in crate::commands) fn remote_path(path: &str) -> Result<&str, String> {
    if !path.starts_with('/') || path.contains('\0') {
        return Err("手机路径必须是绝对路径且不能包含空字符".into());
    }
    Ok(path)
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn parse_file_entries(text: &str, path: &str) -> Result<Vec<AndroidFileEntry>, String> {
    let mut fields = text.split_terminator('\0');
    let mut entries = Vec::new();
    while let Some(kind) = fields.next() {
        let name = fields.next().ok_or("手机目录数据不完整")?;
        if !matches!(kind, "d" | "f")
            || name.is_empty()
            || name.contains('/')
            || matches!(name, "." | "..")
        {
            return Err("手机目录数据无效".into());
        }
        entries.push(AndroidFileEntry {
            name: name.into(),
            path: format!("{}/{}", path.trim_end_matches('/'), name),
            is_dir: kind == "d",
        });
    }
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.cmp(&b.name)));
    Ok(entries)
}

#[tauri::command]
pub async fn mirror_list_files(
    serial: String,
    path: String,
) -> Result<Vec<AndroidFileEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        require_supported_android(&serial)?;
        remote_path(&path)?;
        // 让 ls 报告目录缺失或权限错误；名称使用以 NUL 分隔的
        // shell 通配符结果，以完整保留空格、换行和符号链接。
        let script = format!(
            "dir={}; [ -d \"$dir\" ] || {{ echo '目录不存在或无法访问' >&2; exit 1; }}; ls -a \"$dir\" >/dev/null || exit; for entry in \"${{dir%/}}\"/* \"${{dir%/}}\"/.[!.]* \"${{dir%/}}\"/..?*; do [ -e \"$entry\" ] || [ -L \"$entry\" ] || continue; kind=f; [ ! -d \"$entry\" ] || kind=d; printf '%s\\000%s\\000' \"$kind\" \"${{entry##*/}}\"; done",
            shell_quote(&path)
        );
        let mut command = adb();
        command.args(["-s", &serial, "shell", &script]);
        parse_file_entries(&output(command)?, &path)
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mirror_push_file(
    serial: String,
    local_path: String,
    remote_dir: String,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        require_supported_android(&serial)?;
        remote_path(&remote_dir)?;
        let local =
            std::fs::canonicalize(&local_path).map_err(|e| format!("无法读取本地文件：{e}"))?;
        if !local.is_file() && !local.is_dir() {
            return Err("请选择本地文件或目录".into());
        }
        let name = local.file_name().ok_or("无法上传根目录")?.to_string_lossy();
        let directory = shell_quote(&remote_dir);
        let mut query = adb();
        let script = format!("[ -d {directory} ] || {{ echo '目标目录不存在' >&2; exit 1; }}; stat -f -c %l -- {directory}");
        query.args(["-s", &serial, "shell", &script]);
        let name_limit = output(query)?
            .parse::<usize>()
            .map_err(|_| "无法获取手机目标目录的文件名长度上限")?;
        let renamed = (name.len() > name_limit)
            .then(|| shorten_upload_name(&name, name_limit, local.is_file()))
            .transpose()?;
        let target_name = renamed.as_deref().unwrap_or(&name);
        let destination = format!("{}/{target_name}", remote_dir.trim_end_matches('/'));
        let mut check = adb();
        let script = format!("if [ -e {dst} ] || [ -L {dst} ]; then echo '手机目录中已有同名项目，请重命名后重试' >&2; exit 1; fi", dst = shell_quote(&destination));
        check.args(["-s", &serial, "shell", &script]);
        output(check)?;
        let mut command = adb();
        command
            .args(["-s", &serial, "push"])
            .arg(local)
            .arg(destination);
        output_with_timeout(command, Duration::from_secs(1800))?;
        Ok(renamed)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn shorten_upload_name(
    name: &str,
    limit: usize,
    preserve_extension: bool,
) -> Result<String, String> {
    let hash = blake3::hash(name.as_bytes()).to_hex();
    let suffix = &hash.as_str()[..12];
    let (stem, extension) = match name.rsplit_once('.') {
        Some((stem, extension)) if preserve_extension && !stem.is_empty() => {
            (stem, &name[name.len() - extension.len() - 1..])
        }
        _ => (name, ""),
    };
    let available = limit
        .checked_sub(1 + suffix.len() + extension.len())
        .ok_or("手机目录的文件名长度上限过小，请缩短文件名后重试")?;
    let prefix = &stem[..stem.floor_char_boundary(available)];
    Ok(format!("{prefix}-{suffix}{extension}"))
}

fn local_download_name(path: &str) -> Result<&str, String> {
    remote_path(path)?;
    let name = path.trim_end_matches('/').rsplit('/').next().unwrap_or("");
    if name.is_empty()
        || matches!(name, "." | "..")
        || name.contains(['\\', ':', '<', '>', '"', '|', '?', '*'])
        || name.ends_with(['.', ' '])
        || name.chars().any(|c| c.is_control())
    {
        return Err("手机文件名不适用于本地文件系统".into());
    }
    Ok(name)
}

fn pull_android_entry(
    serial: &str,
    remote_path: &str,
    destination: &std::path::Path,
) -> Result<(), String> {
    let mut command = adb();
    command
        .args(["-s", serial, "pull", remote_path])
        .arg(destination);
    output_with_timeout(command, Duration::from_secs(1800)).map(|_| ())
}

#[cfg(windows)]
pub(in crate::commands) fn pull_android_drag_file(
    serial: &str,
    path: &str,
    destination: &std::path::Path,
) -> Result<(), String> {
    require_supported_android(serial)?;
    remote_path(path)?;
    let mut command = adb();
    command.args([
        "-s",
        serial,
        "shell",
        &format!("test -f {}", shell_quote(path)),
    ]);
    output(command).map_err(|error| format!("手机文件不存在或无法读取：{path}（{error}）"))?;
    pull_android_entry(serial, path, destination)
}

#[tauri::command]
pub async fn mirror_download_file(
    serial: String,
    remote_path: String,
    local_dir: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        require_supported_android(&serial)?;
        let name = local_download_name(&remote_path)?;
        let directory = std::path::Path::new(&local_dir);
        if !directory.is_absolute() || !directory.is_dir() {
            return Err("请选择本地目标目录".into());
        }
        // 单独下载，再按现有复制策略处理重名，以保留两个文件。
        struct TemporaryDownload(PathBuf);
        impl Drop for TemporaryDownload {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        static NEXT_DOWNLOAD: AtomicU32 = AtomicU32::new(0);
        let temporary = loop {
            let id = NEXT_DOWNLOAD.fetch_add(1, Ordering::Relaxed);
            let path =
                std::env::temp_dir().join(format!("nexusdesk-android-{}-{id}", std::process::id()));
            match std::fs::create_dir(&path) {
                Ok(()) => break TemporaryDownload(path),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error.to_string()),
            }
        };
        let downloaded = temporary.0.join(name);
        pull_android_entry(&serial, &remote_path, &downloaded)?;
        crate::core::fs::transfer_entry(&downloaded, directory, true, &Default::default())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[derive(Default)]
pub struct MediaCacheLeases(Arc<Mutex<HashMap<(String, String), File>>>);

impl MediaCacheLeases {
    pub fn close_window(&self, label: &str) {
        self.0
            .lock()
            .unwrap()
            .retain(|(owner, _), _| owner != label);
    }
}

fn open_cache_lock(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
}

fn reserve_media_cache(cache: &Path, current: &Path, size: u64, limit: u64) -> Result<(), String> {
    let mut total = size;
    let mut candidates = Vec::new();
    for entry in fs::read_dir(cache).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.len() != 64
            || !name.bytes().all(|byte| byte.is_ascii_hexdigit())
            || !entry
                .file_type()
                .map_err(|error| error.to_string())?
                .is_dir()
        {
            continue;
        }
        let directory = entry.path();
        let mut bytes = 0_u64;
        for item in fs::read_dir(&directory).map_err(|error| error.to_string())? {
            let item = item.map_err(|error| error.to_string())?;
            if item
                .file_type()
                .map_err(|error| error.to_string())?
                .is_file()
            {
                bytes =
                    bytes.saturating_add(item.metadata().map_err(|error| error.to_string())?.len());
            }
        }
        total = total.saturating_add(bytes);
        if directory != current {
            let modified = fs::metadata(directory.join(".lease"))
                .or_else(|_| entry.metadata())
                .and_then(|metadata| metadata.modified())
                .unwrap_or(UNIX_EPOCH);
            candidates.push((modified, directory, bytes));
        }
    }
    candidates.sort_unstable();
    for (_, directory, bytes) in candidates {
        if total <= limit {
            break;
        }
        let lock = open_cache_lock(&directory.join(".lease")).map_err(|error| error.to_string())?;
        match lock.try_lock() {
            Ok(()) => {
                // 全局锁阻止其他实例在删除目录期间取得该条目的锁。
                drop(lock);
                if fs::remove_dir_all(&directory).is_ok() {
                    total -= bytes;
                }
            }
            Err(TryLockError::WouldBlock) => {}
            Err(TryLockError::Error(error)) => return Err(error.to_string()),
        }
    }
    if total > limit {
        return Err("安卓音视频预览缓存空间不足，请关闭部分预览后重试".into());
    }
    Ok(())
}

#[tauri::command]
pub fn mirror_release_media(
    window: tauri::Window,
    leases: tauri::State<'_, MediaCacheLeases>,
    request_id: String,
) {
    leases
        .0
        .lock()
        .unwrap()
        .remove(&(window.label().to_owned(), request_id));
}

#[tauri::command]
pub async fn mirror_cache_media(
    window: tauri::Window,
    leases: tauri::State<'_, MediaCacheLeases>,
    request_id: String,
    serial: String,
    path: String,
) -> Result<PathBuf, String> {
    const MAX_MEDIA_SIZE: u64 = 100 * 1024 * 1024;
    const MAX_CACHE_SIZE: u64 = 512 * 1024 * 1024;
    let cache = window
        .path()
        .app_cache_dir()
        .map_err(|error| error.to_string())?
        .join("android-media");
    let leases = leases.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        require_supported_android(&serial)?;
        remote_path(&path)?;
        let name = path.rsplit('/').next().unwrap_or_default();
        let extension = name
            .rsplit_once('.')
            .map(|(_, extension)| extension.to_ascii_lowercase())
            .unwrap_or_default();
        if !matches!(
            extension.as_str(),
            "mp3" | "wav" | "flac" | "m4a" | "aac" | "oga" | "opus"
                | "mp4" | "m4v" | "webm" | "ogg" | "mov" | "mkv" | "avi" | "ogv"
        ) {
            return Err("仅支持音频和视频文件预览".into());
        }
        let source = shell_quote(&path);
        let script = format!(
            "[ -f {source} ] || {{ echo '不是普通文件' >&2; exit 1; }}; stat -L -c %s:%y -- {source}"
        );
        let stat = || {
            let mut command = adb();
            command.args(["-s", &serial, "shell", &script]);
            output(command)
        };
        let metadata = stat()?;
        let (size, _) = metadata.split_once(':').ok_or("无法获取手机文件大小")?;
        let size: u64 = size.parse().map_err(|_| "无法获取手机文件大小")?;
        if size > MAX_MEDIA_SIZE {
            return Err("音视频预览仅支持 100 MiB 以内的文件".into());
        }

        let mut hash = blake3::Hasher::new();
        hash.update(serial.as_bytes());
        hash.update(b"\0");
        hash.update(path.as_bytes());
        hash.update(b"\0");
        hash.update(metadata.as_bytes());
        let directory = cache.join(hash.finalize().to_hex().as_str());
        let stem = name.rsplit_once('.').map_or("", |(stem, _)| stem);
        let device_name = stem.split('.').next().unwrap_or_default().trim_end();
        let device_name = device_name.to_ascii_uppercase();
        let reserved_name = matches!(device_name.as_str(), "CON" | "PRN" | "AUX" | "NUL")
            || (device_name.starts_with("COM") || device_name.starts_with("LPT"))
                && matches!(device_name.chars().nth(3), Some('0'..='9' | '¹' | '²' | '³'))
                && device_name.chars().count() == 4;
        let local_name = if reserved_name {
            format!("_{name}")
        } else {
            name.to_owned()
        };
        let local_name = local_name.replace(
            |character: char| character.is_control() || "\\:<>\"|?*%".contains(character),
            "_",
        );
        let cached = directory.join(local_name);
        fs::create_dir_all(&cache).map_err(|error| error.to_string())?;
        let cache_lock = open_cache_lock(&cache.join(".lock")).map_err(|error| error.to_string())?;
        cache_lock.lock().map_err(|error| error.to_string())?;
        let hit = fs::metadata(&cached).is_ok_and(|entry| entry.is_file() && entry.len() == size);
        reserve_media_cache(&cache, &directory, if hit { 0 } else { size }, MAX_CACHE_SIZE)?;

        if !hit {
            fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
            let temporary = tempfile::NamedTempFile::new_in(&directory)
                .map_err(|error| error.to_string())?
                .into_temp_path();
            let mut command = adb();
            command.args(["-s", &serial, "pull", &path]).arg(&temporary);
            output_with_timeout(command, Duration::from_secs(180))?;
            let copied_size = fs::metadata(&temporary).map_err(|error| error.to_string())?.len();
            if copied_size != size || stat()? != metadata {
                return Err("复制期间手机文件发生变化，请重新打开".into());
            }
            temporary.persist(&cached).map_err(|error| error.to_string())?;
        }
        let lease = open_cache_lock(&directory.join(".lease")).map_err(|error| error.to_string())?;
        lease.lock_shared().map_err(|error| error.to_string())?;
        lease.set_modified(SystemTime::now()).map_err(|error| error.to_string())?;
        let mut leases = leases.lock().unwrap();
        if window.get_webview_window(window.label()).is_none() {
            return Err("预览窗口已关闭".into());
        }
        leases.insert((window.label().to_owned(), request_id), lease);
        Ok(cached)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn read_remote_file_script(path: &str) -> Result<String, String> {
    remote_path(path)?;
    Ok(format!(
        "[ -f {0} ] || {{ echo '不是普通文件' >&2; exit 1; }}; cat -- {0}",
        shell_quote(path)
    ))
}

#[tauri::command]
pub async fn mirror_read_file(serial: String, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        require_supported_android(&serial)?;
        let script = read_remote_file_script(&path)?;
        let mut command = adb();
        command.args(["-s", &serial, "shell", &script]);
        output_with_timeout_untrimmed(command, Duration::from_secs(30))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mirror_read_image(serial: String, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        require_supported_android(&serial)?;
        use base64::Engine;
        let script = read_remote_file_script(&path)?;
        let mut command = adb();
        // exec-out 可避免终端处理二进制图片字节。
        command.args(["-s", &serial, "exec-out", &script]);
        let bytes = output_bytes_with_timeout(command, Duration::from_secs(30))?;
        let format = image::guess_format(&bytes).map_err(|e| format!("无法识别图片格式：{e}"))?;
        Ok(format!(
            "data:{};base64,{}",
            format.to_mime_type(),
            base64::engine::general_purpose::STANDARD.encode(bytes)
        ))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn delete_script(paths: &[String]) -> Result<String, String> {
    if paths.is_empty() {
        return Err("请选择要删除的项目".into());
    }
    let mut quoted = Vec::new();
    for path in paths {
        remote_path(path)?;
        if path
            .split('/')
            .filter(|part| !part.is_empty())
            .any(|part| matches!(part, "." | ".."))
            || path.trim_matches('/').is_empty()
        {
            return Err("不能删除根目录或包含相对路径的项目".into());
        }
        quoted.push(shell_quote(path.trim_end_matches('/')));
    }
    Ok(format!("rm -rf -- {}", quoted.join(" ")))
}

#[tauri::command]
pub async fn mirror_delete_files(serial: String, paths: Vec<String>) -> Result<(), String> {
    let script = delete_script(&paths)?;
    tauri::async_runtime::spawn_blocking(move || {
        require_supported_android(&serial)?;
        let mut command = adb();
        command.args(["-s", &serial, "shell", &script]);
        output_with_timeout(command, Duration::from_secs(1800)).map(|_| ())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mirror_create_folder(
    serial: String,
    parent: String,
    name: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        require_supported_android(&serial)?;
        remote_path(&parent)?;
        if name.is_empty() || matches!(name.as_str(), "." | "..") || name.contains(['/', '\\', '\0']) {
            return Err("文件夹名称不能包含路径分隔符".into());
        }
        let destination = format!("{}/{}", parent.trim_end_matches('/'), name);
        let script = format!(
            "[ -d {parent} ] || {{ echo '父目录不存在或无法访问' >&2; exit 1; }}; [ ! -e {destination} ] && [ ! -L {destination} ] || {{ echo '已存在同名项目' >&2; exit 1; }}; mkdir -- {destination}",
            parent = shell_quote(&parent),
            destination = shell_quote(&destination),
        );
        let mut command = adb();
        command.args(["-s", &serial, "shell", &script]);
        output(command).map(|_| ())
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn mirror_rename_file(serial: String, path: String, name: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        require_supported_android(&serial)?;
        remote_path(&path)?;
        if name.is_empty() || matches!(name.as_str(), "." | "..") || name.contains(['/', '\\', '\0']) {
            return Err("名称不能包含路径分隔符".into());
        }
        let parent = path
            .rsplit_once('/')
            .map(|(parent, _)| if parent.is_empty() { "/" } else { parent })
            .unwrap_or("/");
        let destination = format!("{}/{}", parent.trim_end_matches('/'), name);
        let script = format!(
            "[ -e {source} ] || [ -L {source} ] || {{ echo '源项目不存在' >&2; exit 1; }}; [ ! -e {destination} ] && [ ! -L {destination} ] || {{ echo '已存在同名项目' >&2; exit 1; }}; mv -- {source} {destination}",
            source = shell_quote(&path), destination = shell_quote(&destination),
        );
        let mut command = adb();
        command.args(["-s", &serial, "shell", &script]);
        output(command).map(|_| ())
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn mirror_copy_file(
    serial: String,
    source_path: String,
    remote_dir: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        require_supported_android(&serial)?;
        remote_path(&source_path)?;
        remote_path(&remote_dir)?;
        let name = source_path.rsplit('/').find(|part| !part.is_empty()).ok_or("无效的源文件路径")?;
        let destination = format!("{}/{}", remote_dir.trim_end_matches('/'), name);
        let script = format!("[ -e {src} ] || {{ echo '源文件不存在' >&2; exit 1; }}; [ -d {dst_dir} ] || {{ echo '目标目录不存在' >&2; exit 1; }}; cp -R -- {src} {dst}", src = shell_quote(&source_path), dst_dir = shell_quote(&remote_dir), dst = shell_quote(&destination));
        let mut command = adb();
        command.args(["-s", &serial, "shell", &script]);
        output_with_timeout(command, Duration::from_secs(1800)).map(|_| ())
    }).await.map_err(|e| e.to_string())?
}

fn move_files_script(paths: &[String], remote_dir: &str) -> Result<String, String> {
    let normalize = |path: &str| -> Result<String, String> {
        remote_path(path)?;
        let parts: Vec<_> = path.split('/').filter(|part| !part.is_empty()).collect();
        if parts.iter().any(|part| matches!(*part, "." | "..")) {
            return Err("移动路径不能包含相对路径分段".into());
        }
        Ok(format!("/{}", parts.join("/")))
    };
    let destination = normalize(remote_dir)?;
    if paths.is_empty() {
        return Err("请选择要移动的项目".into());
    }
    let mut sources = Vec::new();
    for path in paths {
        let source = normalize(path)?;
        if source == "/" {
            return Err("不能移动根目录".into());
        }
        if !sources.contains(&source) {
            sources.push(source);
        }
    }
    let sources: Vec<_> = sources
        .iter()
        .filter(|source| {
            !sources
                .iter()
                .any(|parent| *source != parent && source.starts_with(&format!("{parent}/")))
        })
        .collect();
    let mut names = std::collections::HashSet::new();
    for source in &sources {
        if destination == **source || destination.starts_with(&format!("{source}/")) {
            return Err("不能将目录移动到自身或子目录".into());
        }
        if !names.insert(source.rsplit('/').next().unwrap()) {
            return Err("选中的项目存在同名文件，请分别移动".into());
        }
    }
    // 先检查全部目标，再移动；解析真实父目录，防止路径别名绕过检查。
    Ok(format!(
        r#"destination=$(cd -- {destination} && pwd -P) || exit 1
set -- {sources}
for source do
  name=${{source##*/}}
  parent=$(cd -- "${{source%/*}}/" && pwd -P) || exit 1
  source="${{parent%/}}/$name"
  [ -e "$source" ] || [ -L "$source" ] || {{ echo "源项目不存在：$source" >&2; exit 1; }}
  case "$destination/" in "$source/"*) echo '不能将目录移动到自身或子目录' >&2; exit 1;; esac
  [ "$parent" = "$destination" ] && continue
  [ ! -e "$destination/$name" ] && [ ! -L "$destination/$name" ] || {{ echo "目标已存在同名项目：$name，请重命名后重试" >&2; exit 1; }}
done
count=0
for source do
  name=${{source##*/}}
  parent=$(cd -- "${{source%/*}}/" && pwd -P) || exit 1
  [ "$parent" = "$destination" ] && continue
  mv -nT -- "$source" "$destination/$name" || exit 1
  [ ! -e "$source" ] && [ ! -L "$source" ] || {{ echo "移动未完成：$name，目标可能已存在" >&2; exit 1; }}
  count=$((count + 1))
done
echo "$count""#,
        destination = shell_quote(&destination),
        sources = sources
            .iter()
            .map(|source| shell_quote(source))
            .collect::<Vec<_>>()
            .join(" "),
    ))
}

#[tauri::command]
pub async fn mirror_move_files(
    serial: String,
    paths: Vec<String>,
    remote_dir: String,
) -> Result<usize, String> {
    let script = move_files_script(&paths, &remote_dir)?;
    tauri::async_runtime::spawn_blocking(move || {
        require_supported_android(&serial)?;
        let mut command = adb();
        command.args(["-s", &serial, "shell", &script]);
        output_with_timeout(command, Duration::from_secs(1800))?
            .trim()
            .parse::<usize>()
            .map_err(|error| format!("无法读取移动结果：{error}"))
    })
    .await
    .map_err(|error| error.to_string())?
}

impl Session {
    fn initialize(
        &self,
        previous: &[Arc<Session>],
        start: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        let started = Instant::now();
        log::info!(target: "android_mirror", "connect waiting id={} serial={}", self.id, self.serial);
        let _guard = self.lifecycle.lock().unwrap();
        log::info!(target: "android_mirror", "connect lock acquired id={} serial={} waited_ms={}", self.id, self.serial, started.elapsed().as_millis());
        for old in previous {
            old.release_resources(true);
        }
        if self.stopped.load(Ordering::Acquire) {
            return Err("连接已取消".into());
        }
        start()
    }

    fn stop(&self) {
        self.stop_with_forward_cleanup(true);
    }

    fn stop_with_forward_cleanup(&self, cleanup_forward: bool) {
        self.stopped.store(true, Ordering::Release);
        let _guard = self.lifecycle.lock().unwrap();
        self.release_resources(cleanup_forward);
    }

    fn restore_screen(&self) {
        self.restore_screen_with(|| self.finish_screen_wake());
    }

    fn restore_screen_with(&self, refresh: impl FnOnce() -> Result<(), String>) {
        if !self.restore_screen.load(Ordering::Acquire) {
            return;
        }
        log::info!(target: "android_mirror", "screen restore begin id={} serial={}", self.id, self.serial);
        let result = (|| {
            let mut control = self.control.lock().unwrap();
            control
                .as_mut()
                .ok_or("控制连接已关闭")?
                .write_all(&[10, 2])
                .map_err(|error| error.to_string())?;
            drop(control);
            refresh()?;
            self.restore_screen.store(false, Ordering::Release);
            Ok::<(), String>(())
        })();
        match result {
            Ok(()) => {
                log::info!(target: "android_mirror", "screen restored id={} serial={}", self.id, self.serial)
            }
            Err(error) => {
                log::warn!(target: "android_mirror", "screen restore failed id={} serial={} error={error}", self.id, self.serial)
            }
        }
    }

    fn finish_screen_wake(&self) -> Result<(), String> {
        thread::sleep(Duration::from_millis(300));
        refresh_brightness(&self.serial)?;
        self.restore_screen.store(false, Ordering::Release);
        log::info!(target: "android_mirror", "screen wake complete id={} serial={}", self.id, self.serial);
        Ok(())
    }

    fn restore_screen_timeout(&self, original: &str) -> Result<(), String> {
        restore_timeout_setting(original, |operation| {
            screen_off_timeout_setting(&self.serial, operation)
        })
    }

    fn write_control(&self, data: &[u8]) -> Result<(), String> {
        let _guard = self.lifecycle.lock().unwrap();
        if self.stopped.load(Ordering::Acquire) {
            return Err("投屏已断开".into());
        }
        let mut control = self.control.lock().unwrap();
        let stream = control.as_mut().ok_or("设备尚未连接")?;
        // 写入失败也可能已发送部分数据，保留恢复责任直到完整亮屏成功。
        if data == [10, 0] {
            self.restore_screen.store(true, Ordering::Release);
        }
        stream.write_all(data).map_err(|error| error.to_string())?;
        drop(control);
        if data == [10, 2] {
            self.finish_screen_wake()?;
        }
        Ok(())
    }

    /// 检查 scrcpy 控制通道是否仍可写。重置视频是 scrcpy 支持的幂等请求，
    /// 也能在画面静止时促使设备重新发送关键帧。
    fn probe_control(&self) -> Result<(), String> {
        let _guard = self.lifecycle.lock().unwrap();
        if self.stopped.load(Ordering::Acquire) {
            return Err("投屏已断开".into());
        }
        let mut control = self.control.lock().unwrap();
        let stream = control.as_mut().ok_or("控制连接已关闭")?;
        stream
            .set_write_timeout(Some(Duration::from_secs(2)))
            .map_err(|error| error.to_string())?;
        stream.write_all(&[17]).map_err(|error| error.to_string())
    }

    fn refresh_display_wake(
        &self,
        wake: &mut DisplayWakeState,
        minimized: bool,
    ) -> Result<(), String> {
        if !wake.should_hold(
            minimized,
            self.visible.load(Ordering::Acquire),
            self.stopped.load(Ordering::Acquire),
        ) {
            wake.lock.take();
        } else if wake.lock.is_none() {
            wake.lock = Some(DisplayWakeLock::acquire(
                "android_mirror",
                "NexusDesk 安卓投屏全屏观看",
            )?);
        }
        Ok(())
    }

    // 调用方持有会话生命周期锁，确保旧会话资源释放后才启动新会话。
    fn release_resources(&self, cleanup_forward: bool) {
        *self.display_wake.lock().unwrap() = DisplayWakeState::default();
        let started = Instant::now();
        log::info!(target: "android_mirror", "stop begin id={} serial={} owner={} cleanup_forward={cleanup_forward}", self.id, self.serial, self.owner);
        self.restore_screen();
        self.audio_session.lock().unwrap().take();
        for socket in [&self.video, &self.control] {
            if let Some(stream) = socket.lock().unwrap().take() {
                let _ = stream.shutdown(Shutdown::Both);
            }
        }
        if let Some(mut child) = self.child.lock().unwrap().take() {
            // 先让 scrcpy 响应套接字关闭并清理设备设置，再强制结束无响应的进程。
            let deadline = Instant::now() + Duration::from_secs(2);
            loop {
                match child.try_wait() {
                    Ok(Some(_)) => break,
                    Ok(None) if !self.secondary && Instant::now() < deadline => {
                        thread::sleep(Duration::from_millis(25));
                    }
                    _ => {
                        if let Err(error) = child.kill() {
                            log::warn!(target: "android_mirror", "stop child kill id={} error={error}", self.id);
                        }
                        if let Err(error) = child.wait() {
                            log::warn!(target: "android_mirror", "stop child wait id={} error={error}", self.id);
                        }
                        break;
                    }
                }
            }
        }
        if let Some(original) = self.screen_timeout_before_mirror.lock().unwrap().take()
            && let Err(error) = self.restore_screen_timeout(&original)
        {
            log::warn!(target: "android_mirror", "restore screen timeout failed id={} serial={} error={error}", self.id, self.serial);
        }
        if let Some(port) = self.port.lock().unwrap().take().filter(|_| cleanup_forward) {
            let mut command = adb();
            command.args([
                "-s",
                &self.serial,
                "forward",
                "--remove",
                &format!("tcp:{port}"),
            ]);
            if let Err(error) = output(command) {
                log::warn!(target: "android_mirror", "stop forward cleanup id={} serial={} port={port} error={error}", self.id, self.serial);
            }
        }
        self.adb_lease.lock().unwrap().take();
        log::info!(target: "android_mirror", "stop complete id={} serial={} elapsed_ms={}", self.id, self.serial, started.elapsed().as_millis());
    }
}

impl MirrorState {
    fn reserve(
        &self,
        owner: &str,
        id: &str,
        serial: String,
        secondary: bool,
    ) -> Result<(Arc<Session>, Vec<Arc<Session>>), String> {
        let mut map = self.0.lock().unwrap();
        if map.contains_key(id) {
            return Err("投屏会话已存在".into());
        }
        let previous: Vec<_> = map
            .values()
            .filter(|session| {
                session.serial == serial
                    && if secondary {
                        session.owner == owner
                    } else {
                        !session.secondary
                    }
            })
            .cloned()
            .collect();
        if previous
            .iter()
            .any(|session| !session.stopped.load(Ordering::Acquire))
        {
            log::warn!(target: "android_mirror", "connect rejected id={id} serial={serial} owner={owner} reason=device_busy");
            return Err("该设备已有投屏会话，请先断开后再连接。".into());
        }
        let lifecycle = if secondary {
            previous
                .first()
                .map(|session| session.lifecycle.clone())
                .unwrap_or_else(|| Arc::new(Mutex::new(())))
        } else {
            let mut locks = self.1.lock().unwrap();
            locks.retain(|_, lock| lock.strong_count() > 0);
            let lock = locks
                .get(&serial)
                .and_then(Weak::upgrade)
                .unwrap_or_else(|| Arc::new(Mutex::new(())));
            locks.insert(serial.clone(), Arc::downgrade(&lock));
            lock
        };
        let session = Arc::new(Session {
            id: id.into(),
            lifecycle,
            owner: owner.into(),
            serial,
            secondary,
            display_id: AtomicU32::new(0),
            secondary_page: Mutex::new(None),
            port: Mutex::new(None),
            child: Mutex::new(None),
            video: Mutex::new(None),
            audio_session: Mutex::new(None),
            control: Mutex::new(None),
            screen_timeout_before_mirror: Mutex::new(None),
            stopped: AtomicBool::new(false),
            restore_screen: AtomicBool::new(false),
            visible: AtomicBool::new(true),
            display_wake: Mutex::new(DisplayWakeState::default()),
            adb_lease: Mutex::new(None),
            gestures: Mutex::default(),
            cancelled_gesture: AtomicU32::new(0),
        });
        map.insert(id.into(), session.clone());
        Ok((session, previous))
    }

    pub fn close_window(&self, owner: &str) {
        log::info!(target: "android_mirror", "window cleanup owner={owner}");
        self.close_matching(|s| s.owner == owner);
    }

    pub(crate) fn refresh_window_display_wake(&self, window: &tauri::Window) {
        let sessions: Vec<_> = self
            .0
            .lock()
            .unwrap()
            .values()
            .filter(|session| session.owner == window.label())
            .cloned()
            .collect();
        if sessions.is_empty() {
            return;
        }

        // WebView2 在原生窗口最小化时仍可能报告页面可见。
        let minimized = window.is_minimized().unwrap_or(true);
        for session in sessions {
            let mut wake = session.display_wake.lock().unwrap();
            if let Err(error) = session.refresh_display_wake(&mut wake, minimized) {
                log::warn!(target: "android_mirror", "display wake refresh failed id={} error={error}", session.id);
            }
        }
    }

    pub fn shutdown(&self) {
        log::info!(target: "android_mirror", "application shutdown");
        let sessions = {
            let mut map = self.0.lock().unwrap();
            map.drain().map(|(_, session)| session).collect::<Vec<_>>()
        };
        for session in sessions {
            session.stop_with_forward_cleanup(false);
        }
    }
    fn close_matching(&self, matches: impl Fn(&Session) -> bool) {
        let sessions = {
            let map = self.0.lock().unwrap();
            let keys: Vec<_> = map
                .iter()
                .filter(|(_, s)| matches(s))
                .map(|(k, _)| k.clone())
                .collect();
            keys.iter()
                .filter_map(|k| map.get(k).map(|session| (k.clone(), session.clone())))
                .inspect(|(_, session)| session.stopped.store(true, Ordering::Release))
                .collect::<Vec<_>>()
        };
        for (id, session) in sessions {
            session.stop();
            remove_session(&self.0, &id, &session);
        }
    }
    fn session(&self, owner: &str, id: &str) -> Result<Arc<Session>, String> {
        self.0
            .lock()
            .unwrap()
            .get(id)
            .filter(|s| s.owner == owner && !s.stopped.load(Ordering::Acquire))
            .cloned()
            .ok_or_else(|| "投屏已断开".into())
    }
}

#[derive(Clone, serde::Serialize)]
pub struct Device {
    serial: String,
    status: String,
    model: String,
    physical_serial: Option<String>,
    transport_id: Option<u64>,
}

static DEVICE_PROPERTIES: LazyLock<Mutex<HashMap<String, (Instant, Device)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static ADB_DISCOVERY_START: Mutex<()> = Mutex::new(());
const DEVICE_DISCOVERY_BACKOFF_MS: [u64; 3] = [250, 500, 1000];

fn adb_discovery_command(args: &[&str]) -> Result<String, String> {
    // 串行执行设备枚举与恢复，避免并发修改连接状态。
    let _startup = ADB_DISCOVERY_START
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let mut command = adb();
    command.args(args);
    output_with_timeout(command, Duration::from_secs(6))
}

fn list_devices_with_retry(
    startup: bool,
    mut list: impl FnMut() -> Result<Vec<Device>, String>,
) -> Result<Vec<Device>, String> {
    let mut result = list();
    if startup {
        for delay in DEVICE_DISCOVERY_BACKOFF_MS {
            if result.as_ref().is_ok_and(|devices| !devices.is_empty()) {
                break;
            }
            thread::sleep(Duration::from_millis(delay));
            result = list();
        }
    }
    result
}

fn parse_devices(output: &str) -> Vec<Device> {
    output
        .lines()
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            let serial = fields.next()?;
            let status = fields.next()?;
            if serial == "List"
                || serial.starts_with('*')
                || ![
                    "device",
                    "offline",
                    "unauthorized",
                    "recovery",
                    "sideload",
                    "bootloader",
                    "no",
                ]
                .contains(&status)
            {
                return None;
            }
            let model = fields
                .clone()
                .find_map(|s| s.strip_prefix("model:"))
                .unwrap_or(serial)
                .replace('_', " ");
            let transport_id = fields
                .find_map(|s| s.strip_prefix("transport_id:"))
                .and_then(|s| s.parse().ok());
            Some(Device {
                serial: serial.into(),
                status: if status == "no" {
                    "no permissions"
                } else {
                    status
                }
                .into(),
                model,
                physical_serial: None,
                transport_id,
            })
        })
        .collect()
}

#[derive(Default)]
pub(crate) struct DeviceTracker(Mutex<HashMap<String, tauri::async_runtime::JoinHandle<()>>>);

#[tauri::command]
pub(crate) fn mirror_track_devices(
    window: tauri::Window,
    webview: tauri::Webview,
    tracker: tauri::State<'_, DeviceTracker>,
    events: Option<JavaScriptChannelId>,
) -> Result<(), String> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
    let mut tasks = tracker.0.lock().map_err(|error| error.to_string())?;
    if let Some(task) = tasks.remove(window.label()) {
        task.abort();
    }
    let Some(events) = events else { return Ok(()) };
    let events: Channel<bool> = events.channel_on(webview);
    tasks.insert(
        window.label().into(),
        tauri::async_runtime::spawn(async move {
            let mut delay = Duration::from_secs(1);
            loop {
                let result = async {
                    let adb_lease = tauri::async_runtime::spawn_blocking(adb_runtime::acquire)
                        .await
                        .map_err(io::Error::other)?
                        .map_err(io::Error::other)?;
                    let mut child = crate::core::process::hidden_async_command(resolve_adb())
                        .env("ADB_SERVER_SOCKET", adb_lease.socket())
                        .args(["track-devices", "-l"])
                        .stdin(Stdio::null())
                        .stdout(Stdio::piped())
                        .stderr(Stdio::piped())
                        .kill_on_drop(true)
                        .spawn()?;
                    let mut stdout = child
                        .stdout
                        .take()
                        .ok_or_else(|| io::Error::other("ADB stdout unavailable"))?;
                    let mut stderr = BufReader::new(child.stderr.take().unwrap()).lines();
                    let mut stdout_open = true;
                    let mut stderr_open = true;
                    let mut bytes = [0; 4096];
                    while stdout_open || stderr_open {
                        tokio::select! {
                            read = stdout.read(&mut bytes), if stdout_open => {
                                stdout_open = read? != 0;
                                if stdout_open {
                                    delay = Duration::from_secs(1);
                                    if events.send(true).is_err() {
                                        return Ok::<_, io::Error>(());
                                    }
                                }
                            }
                            line = stderr.next_line(), if stderr_open => {
                                if let Some(line) = line? {
                                    log::warn!(target: "android_mirror", "ADB device tracker stderr: {line}");
                                } else {
                                    stderr_open = false;
                                }
                            }
                        }
                    }
                    let status = child.wait().await?;
                    Err(io::Error::other(format!("ADB device tracker exited: {status}")))
                }
                .await;
                match result {
                    Ok(()) => break,
                    Err(error) => log::warn!(target: "android_mirror", "ADB device tracker interrupted: {error}"),
                }
                if events.send(false).is_err() {
                    break;
                }
                tokio::time::sleep(delay).await;
                delay = (delay * 2).min(Duration::from_secs(15));
            }
        }),
    );
    Ok(())
}

impl DeviceTracker {
    pub(crate) fn close_window(&self, label: &str) {
        if let Ok(mut tasks) = self.0.lock()
            && let Some(task) = tasks.remove(label)
        {
            task.abort();
        }
    }
}

#[tauri::command]
pub async fn mirror_devices(
    recover: Option<bool>,
    startup: Option<bool>,
) -> Result<Vec<Device>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _adb = adb_runtime::acquire()?;
        let recover = recover.unwrap_or(false);
        if recover {
            DEVICE_PROPERTIES
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .clear();
        }
        let list = || {
            adb_discovery_command(&["devices", "-l"])
                .map(|text| parse_devices(&text))
                .map_err(|error| format!("无法通过 ADB 枚举设备：{error}"))
        };
        let mut devices = match list_devices_with_retry(startup.unwrap_or(false), list) {
            Ok(devices) => devices,
            Err(error) => {
                DEVICE_PROPERTIES
                    .lock()
                    .unwrap_or_else(|err| err.into_inner())
                    .clear();
                return Err(error);
            }
        };
        if recover
            && (devices.is_empty() || devices.iter().any(|device| device.status == "offline"))
        {
            // 恢复失效的传输连接，同时避免重启共享 ADB 服务
            // 或中断其他标签页及 Android 工具中的正常会话。
            adb_discovery_command(&["reconnect", "offline"])?;
            for delay in DEVICE_DISCOVERY_BACKOFF_MS {
                thread::sleep(Duration::from_millis(delay));
                devices = list()?;
                if !devices.is_empty() && devices.iter().all(|device| device.status != "offline") {
                    break;
                }
            }
        }
        // ADB 服务重启后可能复用传输 ID，限制设备属性的缓存时间。
        let cached_properties = {
            let mut cache = DEVICE_PROPERTIES
                .lock()
                .unwrap_or_else(|err| err.into_inner());
            cache.retain(|serial, (checked_at, cached)| {
                checked_at.elapsed() < Duration::from_secs(300)
                    && devices.iter().any(|device| {
                        device.status == "device"
                            && &device.serial == serial
                            && device.transport_id.is_some()
                            && device.transport_id == cached.transport_id
                    })
            });
            devices
                .iter()
                .filter_map(|device| {
                    device.transport_id.and_then(|_| {
                        cache
                            .get(&device.serial)
                            .map(|(_, cached)| (device.serial.clone(), cached.clone()))
                    })
                })
                .collect::<HashMap<_, _>>()
        };
        let checked = thread::scope(|scope| {
            let mut queries = Vec::new();
            for device in devices
                .iter_mut()
                .filter(|device| device.status == "device")
            {
                if let Some(cached) = cached_properties.get(&device.serial) {
                    device.status.clone_from(&cached.status);
                    device.physical_serial.clone_from(&cached.physical_serial);
                    continue;
                }
                queries.push(scope.spawn(move || {
                    let mut sdk = android_sdk(&device.serial);
                    for delay in [250, 500] {
                        if sdk.is_ok() {
                            break;
                        }
                        thread::sleep(Duration::from_millis(delay));
                        sdk = android_sdk(&device.serial);
                    }
                    device.status = match sdk {
                        Ok(sdk) if sdk >= MIN_ANDROID_SDK => "device",
                        Ok(_) => "unsupported",
                        Err(_) => "version_unknown",
                    }
                    .into();
                    if device.status == "version_unknown" {
                        return None;
                    }
                    if device.status == "device" {
                        let mut command = adb();
                        command.args(["-s", &device.serial, "shell", "getprop", "ro.serialno"]);
                        let serial = match output_with_timeout(command, Duration::from_secs(2)) {
                            Ok(serial) => serial,
                            Err(_) => return None,
                        };
                        let physical_serial = Some(serial).filter(|serial| {
                            !serial.is_empty()
                                && !serial.eq_ignore_ascii_case("unknown")
                                && !serial.chars().any(char::is_whitespace)
                        });
                        physical_serial.as_ref()?;
                        device.physical_serial = physical_serial;
                    }
                    device.transport_id.map(|_| device.clone())
                }));
            }
            queries
                .into_iter()
                .filter_map(|query| query.join().ok().flatten())
                .collect::<Vec<_>>()
        });
        {
            let mut cache = DEVICE_PROPERTIES
                .lock()
                .unwrap_or_else(|err| err.into_inner());
            for device in checked {
                cache.insert(device.serial.clone(), (Instant::now(), device));
            }
        }
        Ok(devices)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(serde::Serialize, Clone)]
pub struct AndroidApp {
    pub package_name: String,
    pub apk_path: Option<String>,
    pub system: bool,
    pub enabled: bool,
}

fn valid_package(package: &str) -> bool {
    !package.is_empty()
        && package.split('.').all(|part| {
            !part.is_empty()
                && part
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
        })
}

#[tauri::command]
pub async fn android_list_apps(serial: String) -> Result<Vec<AndroidApp>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        require_supported_android(&serial)?;
        let mut command = adb();
        command.args(["-s", &serial, "shell", "pm", "list", "packages", "-f"]);
        let text = output(command)?;
        let mut system_command = adb();
        system_command.args(["-s", &serial, "shell", "pm", "list", "packages", "-s"]);
        let system_text = output(system_command)?;
        let system_packages = system_text
            .lines()
            .filter_map(|line| line.trim().strip_prefix("package:"))
            .map(str::to_owned)
            .collect::<std::collections::HashSet<_>>();
        let mut apps = Vec::new();
        for line in text.lines() {
            let Some(value) = line.trim().strip_prefix("package:") else {
                continue;
            };
            let Some((apk, package)) = value.rsplit_once('=') else {
                continue;
            };
            if !valid_package(package) {
                continue;
            }
            let system = system_packages.contains(package)
                || apk.starts_with("/system/")
                || apk.starts_with("/product/")
                || apk.starts_with("/vendor/");
            apps.push(AndroidApp {
                package_name: package.to_string(),
                apk_path: Some(apk.to_string()),
                system,
                enabled: true,
            });
        }
        apps.sort_by(|a, b| a.package_name.cmp(&b.package_name));
        Ok(apps)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn app_command(serial: &str, package: &str, args: &[&str]) -> Result<String, String> {
    if !valid_package(package) {
        return Err("无效的应用包名".into());
    }
    let mut command = adb();
    command
        .args(["-s", serial, "shell"])
        .args(args)
        .arg(package);
    output(command)
}

#[tauri::command]
pub async fn android_launch_app(serial: String, package: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        require_supported_android(&serial)?;
        if !valid_package(&package) {
            return Err("无效的应用包名".into());
        }
        let mut command = adb();
        command.args(["-s", &serial, "shell", "monkey", "-p", &package, "1"]);
        output(command).map(|_| ())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn android_force_stop_app(serial: String, package: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        require_supported_android(&serial)?;
        app_command(&serial, &package, &["am", "force-stop"]).map(|_| ())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn android_uninstall_app(serial: String, package: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        require_supported_android(&serial)?;
        app_command(&serial, &package, &["pm", "uninstall", "--user", "0"]).map(|_| ())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn android_play_alert(serial: String, volume_percent: Option<f64>) -> Result<(), String> {
    let volume_percent = volume_percent.unwrap_or(1.0);
    if !(1.0..=100.0).contains(&volume_percent) {
        return Err("提醒音量必须在 1% 到 100% 之间。".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let _adb = adb_runtime::acquire()?;
        require_supported_android(&serial)?;

        let directory = tempfile::tempdir().map_err(|error| error.to_string())?;
        let local_player = directory.path().join("alert-sound.dex");
        let local_sound = directory.path().join("call.mp3");
        std::fs::write(&local_player, include_bytes!("../../../android/alert-sound.dex"))
            .map_err(|error| error.to_string())?;
        std::fs::write(&local_sound, include_bytes!("../../../../src/assets/music/call.mp3"))
            .map_err(|error| error.to_string())?;
        let remote = format!(
            "/data/local/tmp/nexusdesk-alert-{}",
            uuid::Uuid::new_v4()
        );
        let remote_player = format!("{remote}.dex");
        let remote_sound = format!("{remote}.mp3");
        let result = (|| {
            for (local, remote) in [(&local_player, &remote_player), (&local_sound, &remote_sound)] {
                let mut push = adb();
                push.args(["-s", &serial, "push"]).arg(local).arg(remote);
                output(push)?;
            }
            let mut play = adb();
            play.args([
                "-s",
                &serial,
                "shell",
                &format!(
                    "chmod 444 {remote_player} && CLASSPATH={remote_player} app_process / AlertSound {remote_sound} {volume_percent}"
                ),
            ]);
            output_with_timeout(play, Duration::from_secs(60))
        })();
        let mut cleanup = adb();
        cleanup.args(["-s", &serial, "shell", "rm", "-f", &remote_player, &remote_sound]);
        let _ = output(cleanup);
        result.map(|_| ())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn mirror_connect_wifi(serial: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _adb = adb_runtime::acquire()?;
        let mut devices = adb();
        devices.args(["devices", "-l"]);
        if !parse_devices(&output(devices)?).iter().any(|device| {
            device.serial == serial
                && device.status == "device"
                && !serial.contains(':')
                && !serial.contains("._adb-tls-connect._tcp")
                && !serial.starts_with("emulator-")
        }) {
            return Err("请先通过 USB 连接并授权手机，再切换 Wi-Fi 投屏。".into());
        }

        require_supported_android(&serial)?;
        let mut address = adb();
        address.args([
            "-s", &serial, "shell", "ip", "-f", "inet", "addr", "show", "wlan0",
        ]);
        let address = output(address).unwrap_or_default();
        let ip = address
            .lines()
            .find_map(|line| line.trim().strip_prefix("inet "))
            .and_then(|value| value.split('/').next())
            .filter(|value| value.parse::<std::net::Ipv4Addr>().is_ok())
            .map(str::to_owned)
            .or_else(|| {
                let mut property = adb();
                property.args(["-s", &serial, "shell", "getprop", "dhcp.wlan0.ipaddress"]);
                output(property)
                    .ok()
                    .filter(|value| value.parse::<std::net::Ipv4Addr>().is_ok())
            })
            .ok_or("手机尚未连接 Wi-Fi。请让手机和电脑接入同一局域网后重试。")?;

        let mut tcpip = adb();
        tcpip.args(["-s", &serial, "tcpip", "5555"]);
        output(tcpip)?;
        let endpoint = format!("{ip}:5555");
        let deadline = Instant::now() + Duration::from_secs(6);
        let mut connected = connect_wifi_endpoint(&endpoint, deadline);
        for delay in DEVICE_DISCOVERY_BACKOFF_MS.map(Duration::from_millis) {
            if connected.is_ok() || deadline.saturating_duration_since(Instant::now()) <= delay {
                break;
            }
            thread::sleep(delay);
            connected = connect_wifi_endpoint(&endpoint, deadline);
        }
        connected?;
        adb_runtime::remember_wifi_endpoint(&endpoint);
        Ok(endpoint)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn connect_wifi_endpoint(endpoint: &str, deadline: Instant) -> Result<bool, String> {
    let mut connect = adb();
    connect.args(["connect", endpoint]);
    let result = output_with_timeout(connect, deadline.saturating_duration_since(Instant::now()))?;
    if result == format!("connected to {endpoint}") {
        Ok(true)
    } else if result == format!("already connected to {endpoint}") {
        Ok(false)
    } else {
        Err(format!("无法连接到 {endpoint}：{result}"))
    }
}

#[tauri::command]
pub async fn mirror_restore_wifi(endpoint: String, physical_serial: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let endpoint = endpoint
            .parse::<std::net::SocketAddrV4>()
            .ok()
            .filter(|address| address.port() == 5555)
            .ok_or("Wi-Fi 手机地址无效。")?
            .to_string();
        if physical_serial.is_empty()
            || physical_serial.len() > 256
            || physical_serial.eq_ignore_ascii_case("unknown")
            || physical_serial.chars().any(char::is_whitespace)
        {
            return Err("已记住的手机序列号无效。".into());
        }
        let _adb = adb_runtime::acquire()?;
        let newly_connected =
            connect_wifi_endpoint(&endpoint, Instant::now() + Duration::from_secs(6))?;
        let verify = || {
            let mut command = adb();
            command.args(["-s", &endpoint, "shell", "getprop", "ro.serialno"]);
            output_with_timeout(command, Duration::from_secs(2))
        };
        let mut actual = verify();
        for delay in DEVICE_DISCOVERY_BACKOFF_MS {
            if actual.as_ref().is_ok_and(|serial| !serial.is_empty()) {
                break;
            }
            thread::sleep(Duration::from_millis(delay));
            actual = verify();
        }
        if actual.as_deref() == Ok(physical_serial.as_str()) {
            adb_runtime::remember_wifi_endpoint(&endpoint);
            return Ok(());
        }
        if newly_connected {
            let mut disconnect = adb();
            disconnect.args(["disconnect", &endpoint]);
            let _ = output_with_timeout(disconnect, Duration::from_secs(2));
        }
        match actual {
            Ok(serial) if !serial.is_empty() => Err("此 Wi-Fi 地址对应的手机已变更。".into()),
            _ => Err("无法确认 Wi-Fi 手机的身份，请检查手机上的 ADB 授权。".into()),
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

fn brightness_pulse_values(brightness: u8) -> [u8; 2] {
    if brightness == u8::MAX {
        [brightness - 1, brightness]
    } else {
        [brightness + 1, brightness]
    }
}

fn refresh_brightness(serial: &str) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut get = adb();
    get.args([
        "-s",
        serial,
        "shell",
        "settings",
        "get",
        "system",
        "screen_brightness",
    ]);
    let value = output_with_timeout(get, deadline.saturating_duration_since(Instant::now()))?
        .parse::<u8>()
        .map_err(|_| "无法读取手机当前亮度值".to_owned())?;
    for brightness in brightness_pulse_values(value) {
        let mut set = adb();
        set.args([
            "-s",
            serial,
            "shell",
            "settings",
            "put",
            "system",
            "screen_brightness",
            &brightness.to_string(),
        ]);
        output_with_timeout(set, deadline.saturating_duration_since(Instant::now()))?;
        thread::sleep(Duration::from_millis(100));
    }
    Ok(())
}

#[tauri::command]
pub async fn mirror_refresh_brightness(serial: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        require_supported_android(&serial)?;
        refresh_brightness(&serial)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn tool_directories() -> Vec<PathBuf> {
    let paths: Vec<_> =
        std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).collect();
    let mut directories = Vec::new();
    for path in paths {
        if let Ok(executable) = std::fs::canonicalize(path.join(if cfg!(windows) {
            "scrcpy.exe"
        } else {
            "scrcpy"
        })) && let Some(directory) = executable.parent()
        {
            directories.push(directory.to_owned());
        }
        directories.push(path);
    }
    directories
}

fn find_server(explicit: Option<PathBuf>, directories: &[PathBuf]) -> Result<PathBuf, String> {
    let path = explicit.or_else(|| {
        directories
            .iter()
            .map(|dir| dir.join("scrcpy-server"))
            .find(|path| path.is_file())
    });
    path.filter(|path| path.is_file()).ok_or_else(||
        "未找到 scrcpy-server，请安装 scrcpy 5.0.0 或更高版本，或将 NEXUSDESK_SCRCPY_SERVER 指向该文件".into())
}

fn parse_version(output: &str) -> Result<String, String> {
    let version = output
        .lines()
        .find_map(|line| line.trim().strip_prefix("scrcpy "))
        .and_then(|line| line.split_whitespace().next())
        .ok_or("无法读取 scrcpy 版本")?;
    validate_version(version)?;
    Ok(version.into())
}

fn server_tools() -> Result<(PathBuf, String), String> {
    let server = find_server(
        std::env::var_os("NEXUSDESK_SCRCPY_SERVER").map(PathBuf::from),
        &tool_directories(),
    )?;
    let version = if let Ok(version) = std::env::var("NEXUSDESK_SCRCPY_VERSION") {
        version.trim().to_owned()
    } else {
        let executable = server.with_file_name(if cfg!(windows) {
            "scrcpy.exe"
        } else {
            "scrcpy"
        });
        if !executable.is_file() {
            return Err("scrcpy-server 同目录下缺少 scrcpy 可执行文件；单独配置 server 时请同时设置 NEXUSDESK_SCRCPY_VERSION（5.0.0 或更高版本）".into());
        }
        let mut command = hidden_command(executable);
        command.arg("--version");
        let bytes = run_output_bytes(command, Duration::from_secs(15))?;
        parse_version(&String::from_utf8_lossy(&bytes))?
    };
    validate_version(&version)?;
    Ok((server, version))
}

static NEXT_ID: AtomicU32 = AtomicU32::new(1);

fn collect_server_logs(
    reader: impl Read + Send + 'static,
    id: String,
    serial: String,
    stream: &'static str,
    display: Option<std::sync::mpsc::SyncSender<u32>>,
) {
    thread::spawn(move || {
        for line in BufReader::new(reader).lines() {
            match line {
                Ok(line) => {
                    if let Some(sender) = &display
                        && let Some(id) = new_display_id(&line)
                    {
                        let _ = sender.try_send(id);
                    }
                    log::info!(target: "android_mirror", "server id={id} serial={serial} stream={stream} message={}", line.chars().take(2048).collect::<String>())
                }
                Err(error) => {
                    log::warn!(target: "android_mirror", "server log ended id={id} serial={serial} stream={stream} error={error}");
                    break;
                }
            }
        }
    });
}

fn new_display_id(line: &str) -> Option<u32> {
    let (_, display) = line.split_once("New display:")?;
    let (_, id) = display.split_once("(id=")?;
    let (id, _) = id.split_once(')')?;
    id.parse::<u32>().ok().filter(|id| *id != 0)
}

fn read_clipboard_text(reader: &mut impl Read) -> io::Result<String> {
    loop {
        let mut kind = [0; 1];
        reader.read_exact(&mut kind)?;
        match kind[0] {
            0 => {
                let mut size = [0; 4];
                reader.read_exact(&mut size)?;
                let size = u32::from_be_bytes(size) as usize;
                if size > (1 << 20) {
                    return Err(io::Error::new(io::ErrorKind::InvalidData, "剪贴板消息过长"));
                }
                let mut text = vec![0; size];
                reader.read_exact(&mut text)?;
                if let Ok(text) = String::from_utf8(text) {
                    return Ok(text);
                }
            }
            // 写入确认包包含 8 字节序列号，必须读完才能处理下一条消息。
            1 => reader.read_exact(&mut [0; 8])?,
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "未知投屏控制消息",
                ));
            }
        }
    }
}

fn start(
    session: &Arc<Session>,
    max_size: u32,
    channel: Channel<Response>,
    clipboard_channel: Channel<String>,
    mut direct: Option<VideoSocket>,
    mut secondary: Option<(
        &app_windows::SecondaryTarget,
        &mut app_windows::OpenAppResult,
    )>,
) -> Result<(), String> {
    let adb_lease = adb_runtime::acquire()?;
    let adb_socket = adb_lease.socket().to_owned();
    *session.adb_lease.lock().unwrap() = Some(adb_lease);
    require_supported_android(&session.serial)?;
    let (server, version) = server_tools()?;
    let adb_path = resolve_adb();
    log::info!(target: "android_mirror", "start serial={} max_size={} adb={} scrcpy={} server={}", session.serial, max_size, adb_path.display(), version, server.display());
    let scid = std::process::id()
        .wrapping_mul(65537)
        .wrapping_add(NEXT_ID.fetch_add(1, Ordering::Relaxed))
        & 0x7fffffff;
    let remote = format!("/data/local/tmp/nexusdesk-scrcpy-{scid:08x}.jar");
    let mut push = adb();
    push.args(["-s", &session.serial, "push"])
        .arg(server)
        .arg(&remote);
    log::info!(target: "android_mirror", "stage=push-server serial={}", session.serial);
    let result = output(push).and_then(|_| {
        let mut forward = adb();
        forward.args([
            "-s",
            &session.serial,
            "forward",
            "tcp:0",
            &format!("localabstract:scrcpy_{scid:08x}"),
        ]);
        // 分配期间持续持有资源锁，确保 stop() 能看到所有已获取的资源。
        let port = {
            let mut port = session.port.lock().unwrap();
            if session.stopped.load(Ordering::Acquire) {
                return Err("连接已取消".into());
            }
            log::info!(target: "android_mirror", "stage=allocate-forward serial={}", session.serial);
            let allocated = output(forward)?;
            *port = Some(allocated.clone());
            allocated.parse::<u16>().map_err(|_| "ADB 返回了无效端口")?
        };
        let mut command = adb();
        command.args([
            "-s",
            &session.serial,
            "shell",
            &format!("CLASSPATH={remote}"),
            "app_process",
            "/",
            "com.genymobile.scrcpy.Server",
            &version,
            &format!("scid={scid:08x}"),
            "tunnel_forward=true",
            "audio=false",
            "video_codec=h264",
            "control=true",
            "cleanup=true",
            "clipboard_autosync=true",
            if secondary.is_some() { "max_fps=30" } else { "max_fps=60" },
            "video_bit_rate=4000000",
            "video_codec_options=i-frame-interval=1",
            &format!("max_size={max_size}"),
        ]);
        let (display_sender, display_receiver) = std::sync::mpsc::sync_channel(1);
        if secondary.is_some() {
            command.args(["new_display=", "vd_destroy_content=false"]);
        }
        let original_screen_timeout =
            configure_screen_timeout(&mut command, session, read_screen_off_timeout);
        {
            log::info!(target: "android_mirror", "stage=launch-scrcpy serial={} port={port}", session.serial);
            let mut child = session.child.lock().unwrap();
            if session.stopped.load(Ordering::Acquire) {
                return Err("连接已取消".into());
            }
            let mut process = command
                .env("ADB_SERVER_SOCKET", &adb_socket)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|e| e.to_string())?;
            if let Some(stdout) = process.stdout.take() {
                collect_server_logs(stdout, session.id.clone(), session.serial.clone(), "stdout", secondary.is_some().then_some(display_sender.clone()));
            }
            if let Some(stderr) = process.stderr.take() {
                collect_server_logs(stderr, session.id.clone(), session.serial.clone(), "stderr", secondary.is_some().then_some(display_sender));
            }
            log::info!(target: "android_mirror", "server launched id={} serial={} child_pid={}", session.id, session.serial, process.id());
            *session.screen_timeout_before_mirror.lock().unwrap() = original_screen_timeout;
            *child = Some(process);
        }
        let deadline = Instant::now() + Duration::from_secs(12);
        log::info!(target: "android_mirror", "stage=wait-video-socket serial={} port={port}", session.serial);
        let mut video = loop {
            if session.stopped.load(Ordering::Acquire) {
                return Err("连接已取消".into());
            }
            if let Ok(mut socket) = TcpStream::connect_timeout(
                &([127, 0, 0, 1], port).into(),
                Duration::from_millis(200),
            ) {
                let _ = socket.set_read_timeout(Some(Duration::from_millis(300)));
                let mut dummy = [0];
                if socket.read_exact(&mut dummy).is_ok() {
                    break socket;
                }
            }
            if Instant::now() >= deadline {
                return Err(format!(
                    "scrcpy 启动失败：请检查 USB 调试授权和 server 版本（当前使用 {version}）"
                ));
            }
            thread::sleep(Duration::from_millis(100));
        };
        // 视频会话不启用音频，只接受视频和控制连接。
        let control =
            TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_secs(2))
                .map_err(|e| e.to_string())?;
        control
            .set_write_timeout(Some(Duration::from_secs(2)))
            .map_err(|e| e.to_string())?;
        control.set_nodelay(true).map_err(|e| e.to_string())?;
        video
            .set_read_timeout(Some(Duration::from_secs(10)))
            .map_err(|e| e.to_string())?;
        {
            let mut slot = session.video.lock().unwrap();
            if session.stopped.load(Ordering::Acquire) {
                return Err("连接已取消".into());
            }
            *slot = Some(video.try_clone().map_err(|e| e.to_string())?);
        }
        let mut clipboard_reader = control.try_clone().map_err(|e| e.to_string())?;
        {
            let mut slot = session.control.lock().unwrap();
            if session.stopped.load(Ordering::Acquire) {
                return Err("连接已取消".into());
            }
            *slot = Some(control);
        }
        thread::spawn(move || {
            while let Ok(text) = read_clipboard_text(&mut clipboard_reader) {
                let _ = clipboard_channel.send(text);
            }
        });
        // scrcpy 5 将尺寸从初始头移动到会话数据包中。
        let mut metadata = vec![0; 68];
        log::info!(target: "android_mirror", "stage=read-video-metadata serial={}", session.serial);
        video.read_exact(&mut metadata).map_err(|e| e.to_string())?;
        if &metadata[64..68] != b"h264" {
            return Err("设备未提供 H.264 视频".into());
        }
        // 静态画面可能长时间不产生任何帧。
        log::info!(target: "android_mirror", "video metadata serial={} header_bytes={}", session.serial, metadata.len());
        if let Some((target, outcome)) = secondary.take() {
            let deadline = Instant::now() + Duration::from_secs(5);
            let display = loop {
                if session.stopped.load(Ordering::Acquire) || target.cancelled() {
                    return Err("安卓副屏启动已取消。".into());
                }
                match display_receiver.recv_timeout(Duration::from_millis(100)) {
                    Ok(display) => break display,
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) if Instant::now() < deadline => {}
                    Err(_) => return Err("scrcpy 未返回安卓副屏编号。".into()),
                }
            };
            session.display_id.store(display, Ordering::Release);
            let (result, page) = target.launch(display, &session.stopped)?;
            *outcome = result;
            if let Some(page) = page {
                *session.secondary_page.lock().unwrap() = Some((target.clone(), page));
            }
            if !matches!(outcome, app_windows::OpenAppResult::AppWindow) {
                return Ok(());
            }
        }
        video.set_read_timeout(None).map_err(|e| e.to_string())?;
        let session = session.clone();
        thread::spawn(move || {
            let mut config = Vec::new();
            let mut was_visible = false;
            let mut stats_started = Instant::now();
            let mut packets = 0u64;
            let mut bytes = 0u64;
            let mut sent = 0u64;
            let mut hidden = 0u64;
            let mut read_time = Duration::ZERO;
            let mut max_read_time = Duration::ZERO;
            let mut max_send_time = Duration::ZERO;
            let mut last_pts = None;
            let mut pts_samples = 0u64;
            let mut pts_total_us = 0u64;
            let mut pts_min_us = u64::MAX;
            let mut pts_max_us = 0u64;
            let mut direct_dropped = 0;
            let result = (|| -> Result<(), String> {
                loop {
                    let read_started = Instant::now();
                    let mut packet = read_packet_with_spare(&mut video, 8)?;
                    let elapsed = read_started.elapsed();
                    read_time += elapsed;
                    max_read_time = max_read_time.max(elapsed);
                    packets += 1;
                    bytes += packet.len() as u64;
                    let is_config = packet[0] & 0x80 != 0;
                    if is_config {
                        config = packet.clone();
                        last_pts = None;
                    } else {
                        let pts = u64::from_be_bytes(packet[..8].try_into().unwrap()) & ((1 << 62) - 1);
                        if let Some(previous) = last_pts.filter(|&previous| previous < pts) {
                            let gap = pts - previous;
                            pts_samples += 1;
                            pts_total_us += gap;
                            pts_min_us = pts_min_us.min(gap);
                            pts_max_us = pts_max_us.max(gap);
                        }
                        last_pts = Some(pts);
                    }
                    let visible = session.visible.load(Ordering::Acquire);
                    if visible {
                        let mut ipc_packet = Some(packet);
                        if let Some(socket) = &direct {
                            packet = ipc_packet.take().unwrap();
                            if is_config {
                                socket.discard();
                            } else {
                                let started = Instant::now();
                                stamp_video_packet(&mut packet);
                                match socket.push(packet, &config) {
                                    Ok(queued) => sent += u64::from(queued),
                                    Err(mut returned) => {
                                        returned.truncate(returned.len() - 8);
                                        ipc_packet = Some(returned);
                                        was_visible = false;
                                        direct_dropped = socket.dropped();
                                        direct = None;
                                    }
                                }
                                max_send_time = max_send_time.max(started.elapsed());
                            }
                        }
                        if let Some(packet) = ipc_packet {
                            if !was_visible && !is_config && !config.is_empty() {
                                max_send_time =
                                    max_send_time.max(send_video_packet(&channel, config.clone())?);
                                sent += 1;
                            }
                            max_send_time = max_send_time.max(send_video_packet(&channel, packet)?);
                            sent += 1;
                        }
                    } else {
                        hidden += 1;
                        if was_visible
                            && let Some(socket) = &direct {
                                socket.discard();
                            }
                    }
                    if stats_started.elapsed() >= Duration::from_secs(1) {
                        let transport = if let Some(socket) = &direct {
                            direct_dropped = socket.dropped();
                            "socket"
                        } else {
                            "ipc"
                        };
                        log::info!(target: "android_mirror",
                            "video upstream id={} window_ms={} transport={transport} packets={packets} sent={sent} hidden={hidden} bytes={bytes} avg_read_ms={:.2} max_read_ms={:.2} max_send_ms={:.2} socket_dropped_total={direct_dropped} pts_samples={pts_samples} pts_avg_ms={:.2} pts_min_ms={:.2} pts_max_ms={:.2} visible={visible}",
                            session.id, stats_started.elapsed().as_millis(),
                            read_time.as_secs_f64() * 1000.0 / packets as f64,
                            max_read_time.as_secs_f64() * 1000.0,
                            max_send_time.as_secs_f64() * 1000.0,
                            pts_total_us as f64 / pts_samples.max(1) as f64 / 1000.0,
                            if pts_samples == 0 { 0.0 } else { pts_min_us as f64 / 1000.0 },
                            pts_max_us as f64 / 1000.0);
                        stats_started = Instant::now();
                        packets = 0;
                        bytes = 0;
                        sent = 0;
                        hidden = 0;
                        read_time = Duration::ZERO;
                        max_read_time = Duration::ZERO;
                        max_send_time = Duration::ZERO;
                        pts_samples = 0;
                        pts_total_us = 0;
                        pts_min_us = u64::MAX;
                        pts_max_us = 0;
                    }
                    was_visible = visible;
                }
            })();
            if !session.stopped.load(Ordering::Acquire) {
                log::info!("Android mirror ended: {result:?}");
            }
            session.stop();
            let _ = channel.send(Response::new(Vec::<u8>::new()));
        });
        Ok(())
    });
    // 此时服务端已加载 dex，无需保留部署文件。
    let mut remove = adb();
    remove.args(["-s", &session.serial, "shell", "rm", "-f", &remote]);
    let _ = output(remove);
    result
}

fn send_video_packet(channel: &Channel<Response>, mut packet: Vec<u8>) -> Result<Duration, String> {
    let started = Instant::now();
    stamp_video_packet(&mut packet);
    channel
        .send(Response::new(packet))
        .map_err(|e| e.to_string())?;
    Ok(started.elapsed())
}

fn stamp_video_packet(packet: &mut Vec<u8>) {
    // 在 scrcpy 负载之后附加发送时间，用于测量本机 IPC 延迟。
    let sent_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64);
    packet.extend_from_slice(&sent_at_ms.to_be_bytes());
}

fn read_audio_header(reader: &mut impl Read) -> Result<(), String> {
    let mut codec = [0; 4];
    reader.read_exact(&mut codec).map_err(|e| e.to_string())?;
    match &codec {
        b"\0raw" => Ok(()),
        [0, 0, 0, 0 | 1] => Err("设备无法转发音频".into()),
        _ => Err("设备未提供 PCM 音频".into()),
    }
}

fn read_audio_packet(reader: &mut impl Read) -> Result<Vec<u8>, String> {
    let packet = read_packet(reader)?;
    // scrcpy 原始音频为 48 kHz 双声道有符号 16 位 PCM，每次最多 1024 帧。
    let size = packet.len() - 12;
    if size == 0 || size > 4096 || size % 4 != 0 || packet[0] & 0x80 != 0 {
        return Err("无效的 PCM 音频数据".into());
    }
    Ok(packet)
}

fn read_packet(reader: &mut impl Read) -> Result<Vec<u8>, String> {
    read_packet_with_spare(reader, 0)
}

fn read_packet_with_spare(reader: &mut impl Read, spare: usize) -> Result<Vec<u8>, String> {
    let mut header = [0; 12];
    loop {
        reader.read_exact(&mut header).map_err(|e| e.to_string())?;
        if header[0] & 0x80 == 0 {
            // scrcpy 5 使用第 62 位表示配置帧、第 61 位表示关键帧，前端使用统一后的标志位。
            header[0] = (header[0] & 0x1f) | ((header[0] & 0x60) << 1);
            break;
        }
        // 会话元数据恰为 12 字节，后面没有负载。
        let width = u32::from_be_bytes(header[4..8].try_into().unwrap());
        let height = u32::from_be_bytes(header[8..12].try_into().unwrap());
        if width == 0 || height == 0 || width > u16::MAX.into() || height > u16::MAX.into() {
            return Err("无效的 scrcpy 画面尺寸".into());
        }
    }
    let size = u32::from_be_bytes(header[8..12].try_into().unwrap()) as usize;
    if size > 16 * 1024 * 1024 {
        return Err("scrcpy 视频包过大".into());
    }
    let mut packet = Vec::with_capacity(12 + size + spare);
    packet.extend_from_slice(&header);
    packet.resize(12 + size, 0);
    reader
        .read_exact(&mut packet[12..])
        .map_err(|e| e.to_string())?;
    Ok(packet)
}

#[tauri::command]
#[expect(
    clippy::too_many_arguments,
    reason = "保留 Tauri 命令参数协议，避免改变前端通道及注入状态"
)]
pub async fn mirror_start(
    window: tauri::Window,
    webview: tauri::Webview,
    state: tauri::State<'_, MirrorState>,
    id: String,
    serial: String,
    max_size: u32,
    channel: Channel<Response>,
    clipboard_channel: Channel<String>,
    video_endpoint: Option<JavaScriptChannelId>,
) -> Result<(), String> {
    log::info!(target: "android_mirror", "connect request id={id} window={} serial={} max_size={max_size}", window.label(), serial);
    if serial.is_empty()
        || serial.len() > 256
        || serial.starts_with('-')
        || !MIRROR_MAX_SIZES.contains(&max_size)
    {
        return Err("无效的设备或分辨率".into());
    }
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    let app_windows = app.state::<app_windows::AppWindows>();
    let target = label
        .starts_with(app_windows::WINDOW_PREFIX)
        .then(|| app_windows.target(&label))
        .transpose()?;
    if target
        .as_ref()
        .is_some_and(|target| target.serial != serial || target.max_size != max_size)
    {
        return Err("副屏连接参数不匹配。".into());
    }
    let sessions = state.0.clone();
    let (session, previous) = state.reserve(&label, &id, serial, target.is_some())?;
    let direct = if let (Some(endpoint), Ok(url)) = (video_endpoint, webview.url()) {
        match VideoSocket::bind(id.clone(), url.origin().ascii_serialization()).await {
            Ok((socket, address)) => endpoint
                .channel_on(webview)
                .send(address)
                .ok()
                .map(|()| socket),
            Err(error) => {
                log::warn!(target: "android_mirror", "video socket unavailable id={id}: {error}");
                None
            }
        }
    } else {
        None
    };
    tauri::async_runtime::spawn_blocking(move || {
        let started = Instant::now();
        let mut outcome = app_windows::OpenAppResult::AppWindow;
        let result = session.initialize(&previous, || {
            if target.as_ref().is_some_and(app_windows::SecondaryTarget::cancelled) {
                return Err("安卓副屏启动已取消。".into());
            }
            let secondary = target.as_ref().map(|target| (target, &mut outcome));
            start(&session, max_size, channel, clipboard_channel, direct, secondary)
        });
        match &result {
            Ok(()) => log::info!(target: "android_mirror", "connect worker initialized id={id} serial={} elapsed_ms={}", session.serial, started.elapsed().as_millis()),
            Err(error) => log::error!(target: "android_mirror", "connect worker failed id={id} serial={} error={error}", session.serial),
        }
        if result.is_err() || !matches!(outcome, app_windows::OpenAppResult::AppWindow) {
            session.stop();
            remove_session(&sessions, &id, &session);
        }
        if target.is_some() {
            app.state::<app_windows::AppWindows>().finish_start(&label, result.clone().map(|()| outcome));
        }
        result
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mirror_close_window(
    window: tauri::Window,
    state: tauri::State<'_, MirrorState>,
) -> Result<(), String> {
    let owner = window.label().to_owned();
    let sessions = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        MirrorState(sessions, Mutex::new(HashMap::new())).close_window(&owner);
    })
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn mirror_stop(
    window: tauri::Window,
    state: tauri::State<'_, MirrorState>,
    id: String,
) -> Result<(), String> {
    let session = {
        let map = state.0.lock().unwrap();
        map.get(&id)
            .filter(|s| s.owner == window.label())
            .cloned()
            .inspect(|session| session.stopped.store(true, Ordering::Release))
    };
    if let Some(session) = session {
        log::info!(target: "android_mirror", "stop requested id={id} serial={} owner={}", session.serial, session.owner);
        let stopping_session = session.clone();
        tauri::async_runtime::spawn_blocking(move || stopping_session.stop())
            .await
            .map_err(|e| e.to_string())?;
        remove_session(&state.0, &id, &session);
    }
    Ok(())
}

#[derive(Serialize)]
pub struct SecondaryAudioState {
    active: bool,
    apps: Vec<app_windows::AppKey>,
}

fn secondary_audio_state(
    state: &MirrorState,
    app_windows: &app_windows::AppWindows,
    serial: &str,
) -> SecondaryAudioState {
    let starting = app_windows.has_starting_window(serial);
    let owners: Vec<_> = state
        .0
        .lock()
        .unwrap()
        .values()
        .filter(|session| {
            session.secondary
                && session.serial == serial
                && !session.stopped.load(Ordering::Acquire)
        })
        .map(|session| session.owner.clone())
        .collect();
    SecondaryAudioState {
        active: starting || !owners.is_empty(),
        apps: app_windows.audio_apps(serial, |label| owners.iter().any(|owner| owner == label)),
    }
}

#[tauri::command]
pub fn mirror_secondary_audio_state(
    state: tauri::State<'_, MirrorState>,
    app_windows: tauri::State<'_, app_windows::AppWindows>,
    serial: String,
) -> SecondaryAudioState {
    secondary_audio_state(&state, &app_windows, &serial)
}

#[tauri::command]
pub fn mirror_visible(
    window: tauri::Window,
    state: tauri::State<'_, MirrorState>,
    id: String,
    visible: bool,
) -> Result<(), String> {
    let session = state.session(window.label(), &id)?;
    let minimized = window.is_minimized().unwrap_or(true);
    let mut wake = session.display_wake.lock().unwrap();
    session.visible.store(visible, Ordering::Release);
    session.refresh_display_wake(&mut wake, minimized)
}

#[tauri::command]
pub async fn mirror_probe(
    window: tauri::Window,
    state: tauri::State<'_, MirrorState>,
    id: String,
) -> Result<(), String> {
    let session = state.session(window.label(), &id)?;
    tauri::async_runtime::spawn_blocking(move || {
        {
            let mut child = session.child.lock().unwrap();
            let child = child.as_mut().ok_or("投屏已断开")?;
            if child
                .try_wait()
                .map_err(|error| error.to_string())?
                .is_some()
            {
                return Err("投屏服务已退出".into());
            }
        }
        let mut command = adb();
        command.args(["-s", &session.serial, "shell", "echo", "nexusdesk"]);
        if output_with_timeout(command, Duration::from_secs(2))? != "nexusdesk" {
            return Err("设备未返回探测响应".into());
        }
        session.probe_control()?;
        if session.stopped.load(Ordering::Acquire) {
            return Err("投屏已断开".into());
        }
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn mirror_main_back(
    window: tauri::Window,
    state: tauri::State<'_, MirrorState>,
    id: String,
) -> Result<(), String> {
    let session = state.session(window.label(), &id)?;
    if session.secondary {
        return Err("只有主投屏会话可以发送主屏返回。".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        if session.stopped.load(Ordering::Acquire) {
            return Err("投屏已断开".into());
        }
        // 显式指定主屏，避免未指定显示屏的按键被交给当前有焦点的副屏。
        let mut command = adb();
        command.args([
            "-s",
            &session.serial,
            "shell",
            "input",
            "-d",
            "0",
            "keyevent",
            "KEYCODE_BACK",
        ]);
        output_with_timeout(command, Duration::from_secs(2)).map(|_| ())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn mirror_secondary_page_changed(
    window: tauri::Window,
    state: tauri::State<'_, MirrorState>,
    id: String,
) -> Result<bool, String> {
    let session = state.session(window.label(), &id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let display = session.display_id.load(Ordering::Acquire);
        let (target, initial) = session
            .secondary_page
            .lock()
            .unwrap()
            .clone()
            .ok_or("安卓副屏尚未启动。")?;
        Ok(target
            .page(display)?
            .is_some_and(|page| page.differs_from(&initial)))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn android_restore_app_window(
    window: tauri::Window,
    state: tauri::State<'_, MirrorState>,
    id: String,
) -> Result<bool, String> {
    let session = state.session(window.label(), &id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let display = session.display_id.load(Ordering::Acquire);
        let (target, _) = session
            .secondary_page
            .lock()
            .unwrap()
            .clone()
            .ok_or("安卓副屏尚未启动。")?;
        let deadline = Instant::now() + Duration::from_millis(750);
        let mut missing = 0;
        loop {
            if session.stopped.load(Ordering::Acquire) || target.cancelled() {
                return Err("安卓副屏已关闭。".into());
            }
            if target.page(display)?.is_some() {
                missing = 0;
            } else {
                missing += 1;
            }
            if Instant::now() >= deadline {
                if missing < 2 {
                    return Ok(false);
                }
                break;
            }
            thread::sleep(Duration::from_millis(120));
        }
        let (outcome, page) = target.launch(display, &session.stopped)?;
        if !matches!(outcome, app_windows::OpenAppResult::AppWindow) {
            return Err("未能在原安卓副屏恢复应用。".into());
        }
        if let Some(page) = page {
            *session.secondary_page.lock().unwrap() = Some((target, page));
        }
        Ok(true)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn mirror_keyboard_visible(
    window: tauri::Window,
    state: tauri::State<'_, MirrorState>,
    id: String,
) -> Result<bool, String> {
    let session = state.session(window.label(), &id)?;
    let display = session.display_id.load(Ordering::Acquire);
    let serial = session.serial.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut command = adb();
        command
            .arg("-s")
            .arg(serial)
            .args(["shell", "dumpsys", "input_method"]);
        let dump = output_with_timeout(command, Duration::from_secs(2))?;
        Ok(if display == 0 {
            input_method_visible(&dump)
        } else {
            secondary_keyboard_visible(&dump, display)
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn mirror_toggle_screen_power(
    window: tauri::Window,
    state: tauri::State<'_, MirrorState>,
    id: String,
) -> Result<(), String> {
    let session = state.session(window.label(), &id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut command = adb();
        command.args([
            "-s",
            &session.serial,
            "shell",
            "dumpsys",
            "SurfaceFlinger",
            "--displays",
        ]);
        let dump = output_with_timeout(command, Duration::from_secs(2))?;
        let screen_on = physical_screen_on(&dump).ok_or("无法读取手机物理屏幕的电源状态")?;
        session.write_control(&[10, if screen_on { 0 } else { 2 }])
    })
    .await
    .map_err(|error| error.to_string())?
}

fn physical_screen_on(dump: &str) -> Option<bool> {
    let mut internal = false;
    let mut screen_on = None;
    for line in dump.lines().map(str::trim) {
        // 旧版在显示器标题中标记内屏，新版则单独列出连接类型。
        if line.starts_with("Display ") || line.starts_with("+ DisplayDevice{") {
            internal = line.contains("(internal,") || line.contains(", internal,");
        } else if line.starts_with("Virtual Display ") {
            internal = false;
        } else if let Some(connection_type) = line.strip_prefix("connectionType=") {
            internal = connection_type == "Internal";
        } else if let Some(mode) = line.strip_prefix("powerMode=").filter(|_| internal) {
            let mode = mode.split([' ', ',', '(']).next().unwrap_or("");
            match mode.to_ascii_uppercase().as_str() {
                "ON" | "DOZE" | "DOZE_SUSPEND" | "DOZESUSPEND" | "ON_SUSPEND" | "ONSUSPEND" => {
                    return Some(true);
                }
                "OFF" => screen_on = Some(false),
                _ => {}
            }
        }
    }
    screen_on
}

#[tauri::command]
pub fn mirror_keep_display_awake(
    window: tauri::Window,
    state: tauri::State<'_, MirrorState>,
    id: String,
    enabled: bool,
) -> Result<(), String> {
    let session = state.session(window.label(), &id)?;
    let minimized = window.is_minimized().unwrap_or(true);
    let mut wake = session.display_wake.lock().unwrap();
    wake.requested = enabled;
    session.refresh_display_wake(&mut wake, minimized)
}

fn valid_display_power_mode(mode: u8) -> bool {
    matches!(mode, 0..=4 | 6)
}

fn input_method_visible(dump: &str) -> bool {
    dump.lines().any(|line| {
        line.split_ascii_whitespace()
            .any(|field| matches!(field, "mInputShown=true" | "mInputViewShown=true"))
    })
}

fn secondary_keyboard_visible(dump: &str, display: u32) -> bool {
    let focused = dump.split_ascii_whitespace().find_map(|field| {
        field
            .strip_prefix("mCurDisplayId=")
            .or_else(|| field.strip_prefix("mSelectedDisplayId="))
            .or_else(|| field.strip_prefix("mCurTokenDisplayId="))
            .or_else(|| field.strip_prefix("mInputMethodDisplayId="))
            .or_else(|| field.strip_prefix("mFocusedDisplayId="))
            .and_then(|value| value.parse::<u32>().ok())
    });
    focused == Some(display)
        && dump
            .split_ascii_whitespace()
            .find_map(|field| match field {
                "mInputShown=true" => Some(true),
                "mInputShown=false" => Some(false),
                _ => None,
            })
            .unwrap_or_else(|| {
                input_method_visible(dump)
                    || dump
                        .split_ascii_whitespace()
                        .any(|field| field == "mIsInputViewShown=true")
            })
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum GestureRunOutcome {
    Completed,
    Cancelled,
    NoMovement,
}

#[tauri::command]
#[expect(
    clippy::too_many_arguments,
    reason = "投屏手势分别支持指定中心点和起点"
)]
pub async fn mirror_run_gesture(
    window: tauri::Window,
    state: tauri::State<'_, MirrorState>,
    id: String,
    gesture_id: u32,
    gesture: mirror_gesture::Gesture,
    width: u16,
    height: u16,
    center: Option<mirror_gesture::SwipePoint>,
    start: Option<mirror_gesture::SwipePoint>,
) -> Result<GestureRunOutcome, String> {
    if width == 0 || height == 0 || gesture_id == 0 {
        return Err("无效的投屏手势尺寸".into());
    }
    let session = state.session(window.label(), &id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut planner = session.gestures.lock().unwrap();
        let started = Instant::now();
        let mut deadline = started;
        let mut pressed = None;
        let mut moves = 0;
        log::debug!(target: "android_mirror", "gesture accepted id={id} gesture_id={gesture_id} direction={gesture:?}");
        let steps = planner.plan(gesture, width.into(), height.into(), center, start);
        if steps.is_empty() {
            log::debug!(target: "android_mirror", "gesture skipped id={id} gesture_id={gesture_id} width={width} height={height}: no movement");
            return Ok(GestureRunOutcome::NoMovement);
        }
        for step in steps {
            thread::sleep(deadline.saturating_duration_since(Instant::now()));
            if session.cancelled_gesture.load(Ordering::Acquire) >= gesture_id {
                if let Some((x, y)) = pressed {
                    session.write_control(&gesture_touch_message(x, y, width, height, 1))?;
                }
                log::debug!(target: "android_mirror", "gesture cancelled id={id} gesture_id={gesture_id} moves={moves} elapsed_ms={}", started.elapsed().as_millis());
                return Ok(GestureRunOutcome::Cancelled);
            }
            let action = match step.phase {
                mirror_gesture::Phase::Press => 0,
                mirror_gesture::Phase::Move => 2,
                mirror_gesture::Phase::Release => 1,
            };
            let result = session.write_control(&gesture_touch_message(step.x, step.y, width, height, action));
            if let Err(error) = result {
                log::warn!(target: "android_mirror", "gesture write failed id={id} gesture_id={gesture_id} action={action} moves={moves}: {error}");
                return Err(error);
            }
            pressed = (action != 1).then_some((step.x, step.y));
            if action != 2 || moves == 0 {
                log::debug!(target: "android_mirror", "gesture written id={id} gesture_id={gesture_id} action={action} moves={moves} elapsed_ms={}", started.elapsed().as_millis());
            }
            moves += u32::from(action == 2);
            deadline += Duration::from_millis(step.delay_ms);
        }
        Ok(GestureRunOutcome::Completed)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn mirror_cancel_gesture(
    window: tauri::Window,
    state: tauri::State<'_, MirrorState>,
    id: String,
    gesture_id: u32,
) -> Result<(), String> {
    let session = state.session(window.label(), &id)?;
    session
        .cancelled_gesture
        .fetch_max(gesture_id, Ordering::AcqRel);
    Ok(())
}

fn gesture_touch_message(x: i32, y: i32, width: u16, height: u16, action: u8) -> [u8; 32] {
    let mut bytes = [0; 32];
    bytes[0] = 2;
    bytes[1] = action;
    bytes[2..10].copy_from_slice(&u64::MAX.to_be_bytes());
    bytes[10..14].copy_from_slice(&(x.clamp(0, i32::from(width) - 1) as u32).to_be_bytes());
    bytes[14..18].copy_from_slice(&(y.clamp(0, i32::from(height) - 1) as u32).to_be_bytes());
    bytes[18..20].copy_from_slice(&width.to_be_bytes());
    bytes[20..22].copy_from_slice(&height.to_be_bytes());
    bytes[22..24].copy_from_slice(&(if action == 1 { 0 } else { u16::MAX }).to_be_bytes());
    bytes[27] = u8::from(action != 2);
    bytes[31] = u8::from(action != 1);
    bytes
}

#[cfg(test)]
#[test]
fn gesture_touch_message_matches_scrcpy_protocol() {
    let expected = [
        2, 0, 255, 255, 255, 255, 255, 255, 255, 255, 0, 0, 0, 0, 0, 0, 3, 231, 1, 244, 3, 232,
        255, 255, 0, 0, 0, 1, 0, 0, 0, 1,
    ];
    assert_eq!(gesture_touch_message(-1, 1000, 500, 1000, 0), expected);
    let moved = gesture_touch_message(-1, 1000, 500, 1000, 2);
    assert_eq!((moved[1], moved[27], moved[31]), (2, 0, 1));
    let released = gesture_touch_message(-1, 1000, 500, 1000, 1);
    assert_eq!(
        (released[1], released[22], released[23], released[31]),
        (1, 0, 0, 0)
    );
}

#[tauri::command]
pub async fn mirror_control(
    window: tauri::Window,
    state: tauri::State<'_, MirrorState>,
    id: String,
    data: Vec<u8>,
) -> Result<(), String> {
    // 仅允许投屏面板使用的 scrcpy 控制消息。
    let valid = match data.first() {
        Some(0) => data.len() == 14,
        Some(1) => {
            data.len() >= 5
                && data.len() <= 305
                && u32::from_be_bytes(data[1..5].try_into().unwrap()) as usize == data.len() - 5
        }
        Some(9) => {
            data.len() >= 14
                && data.len() <= (1 << 18)
                && u32::from_be_bytes(data[10..14].try_into().unwrap()) as usize == data.len() - 14
                && data[9] <= 1
        }
        Some(2) => data.len() == 32,
        Some(10) => data.len() == 2 && valid_display_power_mode(data[1]),
        Some(11 | 17) => data.len() == 1,
        _ => false,
    };
    if !valid {
        return Err("无效的投屏控制消息".into());
    }
    let text_message = matches!(data[0], 1 | 9);
    if text_message {
        let offset = if data[0] == 9 { 14 } else { 5 };
        let text = &data[offset..];
        let sequence = (data[0] == 9).then(|| u64::from_be_bytes(data[1..9].try_into().unwrap()));
        log::info!(target: "android_mirror", "clipboard stage=control-received id={} type={} sequence={:?} paste={} utf8_bytes={} cr={} lf={} crlf={} spaces={} tabs={}",
            id, data[0], sequence, data[0] == 9 && data[9] == 1, text.len(),
            text.iter().filter(|&&b| b == b'\r').count(),
            text.iter().filter(|&&b| b == b'\n').count(),
            text.windows(2).filter(|pair| *pair == b"\r\n").count(),
            text.iter().filter(|&&b| b == b' ').count(),
            text.iter().filter(|&&b| b == b'\t').count());
    }
    let session = state.session(window.label(), &id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let result = session.write_control(&data);
        if text_message {
            log::info!(target: "android_mirror", "clipboard stage=control-written id={} type={} success={} error={:?}", id, data[0], result.is_ok(), result.as_ref().err());
        }
        result
    })
    .await
    .map_err(|e| e.to_string())?
}
