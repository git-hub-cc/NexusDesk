use super::{
    adb, output_with_timeout, require_supported_android, resolve_adb, tool_directories,
    valid_package,
};
use crate::core::process::hidden_command;
use serde::Serialize;
#[cfg(windows)]
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::{
    collections::{HashMap, HashSet},
    process::Command,
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::Manager;

#[derive(Clone, Debug, Eq, Hash, PartialEq, Serialize)]
pub struct AppKey {
    user_id: u32,
    package: String,
}

#[derive(Serialize)]
pub struct RecentApp {
    #[serde(flatten)]
    key: AppKey,
    name: String,
    secondary_display_blocked: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(not(windows), allow(dead_code))]
pub enum OpenAppResult {
    AppWindow,
    PhoneScreen,
    Blocked,
}

#[cfg(windows)]
type WindowKey = (String, AppKey);

#[cfg(windows)]
#[derive(Default)]
struct WindowRegistry {
    entries: HashMap<WindowKey, WindowEntry>,
    shutting_down: bool,
}

#[cfg(windows)]
enum WindowEntry {
    Starting {
        owner: String,
        cancelled: Arc<AtomicBool>,
    },
    Running(desktop::AppWindow),
    Closing,
}

#[derive(Default)]
pub struct AppWindows {
    labels: Mutex<HashMap<String, CachedLabels>>,
    scrcpy_start: Mutex<()>,
    blocked_on_start: Mutex<HashMap<String, HashSet<AppKey>>>,
    #[cfg(windows)]
    windows: Arc<Mutex<WindowRegistry>>,
}

struct CachedLabels {
    loaded: Instant,
    names: HashMap<String, String>,
}

impl AppWindows {
    fn blocked_apps(&self, serial: &str, keys: &[AppKey]) -> HashSet<AppKey> {
        let mut blocked = self
            .blocked_on_start
            .lock()
            .unwrap()
            .get(serial)
            .cloned()
            .unwrap_or_default();
        blocked.extend(
            keys.iter()
                .filter(|key| key.package == "com.tencent.mm")
                .cloned(),
        );
        if keys.iter().all(|key| blocked.contains(key)) {
            return blocked;
        }

        let mut displays = adb();
        displays.args(["-s", serial, "shell", "dumpsys", "window", "displays"]);
        let Ok(displays) = output_with_timeout(displays, Duration::from_secs(1)) else {
            return blocked;
        };
        let focused = keys
            .iter()
            .filter(|key| !blocked.contains(*key))
            .flat_map(|key| {
                focused_app_displays(&displays, key)
                    .filter_map(move |focus| focus.window_id.map(|id| (key, focus, id)))
            })
            .collect::<Vec<_>>();
        if focused.is_empty() {
            return blocked;
        }
        if let Ok(windows) = read_windows(serial) {
            blocked.extend(
                focused
                    .into_iter()
                    .filter(|(_, focus, id)| is_secure_window(&windows, id, focus))
                    .map(|(key, _, _)| key.clone()),
            );
        }
        blocked
    }

    pub fn close_window(&self, owner: &str) {
        #[cfg(windows)]
        {
            let mut closing = Vec::new();
            for (key, entry) in &mut self.windows.lock().unwrap().entries {
                match entry {
                    WindowEntry::Starting {
                        owner: label,
                        cancelled,
                    } if label == owner => {
                        cancelled.store(true, Ordering::Relaxed);
                    }
                    WindowEntry::Running(window) if window.owner == owner => {
                        if let WindowEntry::Running(window) =
                            std::mem::replace(entry, WindowEntry::Closing)
                        {
                            closing.push((key.clone(), window));
                        }
                    }
                    _ => {}
                }
            }
            if !closing.is_empty() {
                let windows = Arc::clone(&self.windows);
                tauri::async_runtime::spawn_blocking(move || {
                    for (key, mut window) in closing {
                        window.close();
                        windows.lock().unwrap().entries.remove(&key);
                    }
                });
            }
        }
        #[cfg(not(windows))]
        let _ = owner;
    }

    pub fn shutdown(&self) {
        #[cfg(windows)]
        {
            let entries = {
                let mut windows = self.windows.lock().unwrap();
                windows.shutting_down = true;
                std::mem::take(&mut windows.entries)
            };
            for entry in entries.into_values() {
                if let WindowEntry::Starting { cancelled, .. } = entry {
                    cancelled.store(true, Ordering::Relaxed);
                }
            }
        }
    }

    fn labels(&self, serial: &str) -> HashMap<String, String> {
        let mut cache = self.labels.lock().unwrap();
        cache.retain(|_, entry| entry.loaded.elapsed() < Duration::from_secs(60));
        if let Some(entry) = cache.get(serial) {
            return entry.names.clone();
        }
        let _startup = self.scrcpy_start.lock().unwrap();
        // 可以先通过包名展示最近任务，名称读取失败时下次刷新再试。
        let Ok(text) = scrcpy_command().and_then(|mut command| {
            command.args(["-s", serial, "--list-apps", "--force-adb-forward"]);
            output_with_timeout(command, Duration::from_secs(5))
        }) else {
            return HashMap::new();
        };
        let names = app_labels(&text);
        if !names.is_empty() {
            cache.insert(
                serial.into(),
                CachedLabels {
                    loaded: Instant::now(),
                    names: names.clone(),
                },
            );
        }
        names
    }
}

fn scrcpy_command() -> Result<Command, String> {
    let file = if cfg!(windows) {
        "scrcpy.exe"
    } else {
        "scrcpy"
    };
    let executable = std::env::var_os("NEXUSDESK_SCRCPY_SERVER")
        .map(std::path::PathBuf::from)
        .map(|path| path.with_file_name(file))
        .into_iter()
        .chain(
            tool_directories()
                .into_iter()
                .map(|directory| directory.join(file)),
        )
        .find(|path| path.is_file())
        .ok_or("未找到 scrcpy 客户端，请安装 scrcpy 5.0.0 或更高版本。")?;
    let mut command = hidden_command(executable);
    command.env("ADB", resolve_adb());
    Ok(command)
}

fn app_labels(text: &str) -> HashMap<String, String> {
    text.lines()
        .filter_map(|line| {
            let line = line
                .trim()
                .strip_prefix("- ")
                .or_else(|| line.trim().strip_prefix("* "))?;
            let (name, package) = line.rsplit_once(char::is_whitespace)?;
            valid_package(package).then(|| (package.to_owned(), name.trim().to_owned()))
        })
        .collect()
}

fn parse_recents(text: &str) -> Result<Vec<AppKey>, String> {
    let Some((_, visible)) = text.split_once("Visible recent tasks") else {
        if text
            .trim_start()
            .starts_with("ACTIVITY MANAGER RECENT TASKS")
        {
            return Ok(Vec::new());
        }
        return Err("无法读取该设备的可见最近任务。".into());
    };
    let mut seen = HashSet::new();
    Ok(visible
        .split("RecentTaskInfo #")
        .skip(1)
        .filter_map(|entry| {
            let body = entry
                .lines()
                .skip(1)
                .take_while(|line| line.starts_with(' '));
            let mut user_id = None;
            let mut real_activity = None;
            let mut base_activity = None;
            let mut standard = false;
            for line in body.map(str::trim) {
                if line.starts_with("id=") {
                    user_id = line
                        .split_whitespace()
                        .find_map(|field| field.strip_prefix("userId="))?
                        .parse()
                        .ok();
                }
                if let Some(activity) = line.strip_prefix("realActivity={") {
                    real_activity = activity.split_once('/').map(|(package, _)| package);
                }
                if let Some(activity) = line.strip_prefix("baseActivity={") {
                    base_activity = activity.split_once('/').map(|(package, _)| package);
                }
                if line.contains("activityType=") {
                    standard = line
                        .split_whitespace()
                        .any(|field| field == "activityType=standard");
                }
            }
            let package = real_activity.or(base_activity)?;
            if !standard || !valid_package(package) {
                return None;
            }
            let key = AppKey {
                user_id: user_id?,
                package: package.into(),
            };
            seen.insert(key.clone()).then_some(key)
        })
        .collect())
}

fn read_recents(serial: &str) -> Result<Vec<AppKey>, String> {
    let mut command = adb();
    command.args(["-s", serial, "shell", "dumpsys", "activity", "recents"]);
    parse_recents(&output_with_timeout(command, Duration::from_secs(4))?)
}

#[cfg(any(windows, test))]
fn launcher_component(response: &str, package: &str) -> Option<String> {
    let (resolved_package, activity) = response.lines().last()?.trim().split_once('/')?;
    (resolved_package == package
        && !activity.is_empty()
        && activity
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._$".contains(&byte)))
    .then(|| format!("{resolved_package}/{activity}"))
}

#[derive(Debug, PartialEq, Eq)]
struct FocusedApp<'a> {
    display_id: u32,
    activity_id: &'a str,
    window_id: Option<&'a str>,
}

fn focused_app_displays<'a>(text: &'a str, key: &AppKey) -> impl Iterator<Item = FocusedApp<'a>> {
    text.split("Display: mDisplayId=")
        .skip(1)
        .filter_map(|display| {
            let display_id = display.split_whitespace().next()?.parse().ok()?;
            let focus = display.lines().find_map(|line| {
                line.trim_start()
                    .strip_prefix("mFocusedApp=ActivityRecord{")
            })?;
            let mut fields = focus.split_whitespace();
            let activity_id = fields.next()?;
            let user = fields.next()?.strip_prefix('u')?.parse::<u32>().ok()?;
            let (package, _) = fields.next()?.split_once('/')?;
            if user != key.user_id || package != key.package {
                return None;
            }
            let window_id = display.lines().find_map(|line| {
                line.trim_start()
                    .strip_prefix("mCurrentFocus=Window{")?
                    .split_whitespace()
                    .next()
            });
            Some(FocusedApp {
                display_id,
                activity_id,
                window_id,
            })
        })
}

fn is_secure_window(text: &str, window_id: &str, focus: &FocusedApp<'_>) -> bool {
    let mut target = false;
    let mut correct_display = false;
    let mut correct_activity = false;
    let mut secure = false;
    let mut visible = false;
    for line in text.lines().map(str::trim_start) {
        if let Some(header) = line.strip_prefix("Window #") {
            if target {
                break;
            }
            target = header
                .split_once(" Window{")
                .and_then(|(_, window)| window.split_whitespace().next())
                == Some(window_id);
        }
        if target {
            if let Some(display) = line.strip_prefix("mDisplayId=") {
                correct_display = display
                    .split_whitespace()
                    .next()
                    .and_then(|id| id.parse().ok())
                    == Some(focus.display_id);
            }
            if let Some(activity) = line.strip_prefix("mActivityRecord=ActivityRecord{") {
                correct_activity = activity.split_whitespace().next() == Some(focus.activity_id);
            }
            if let Some(flags) = line.strip_prefix("fl=") {
                secure |= flags.split_whitespace().any(|flag| flag == "SECURE");
            }
            visible |= line.trim() == "isVisible=true";
        }
    }
    correct_display && correct_activity && secure && visible
}

fn read_windows(serial: &str) -> Result<String, String> {
    let mut command = adb();
    command.args(["-s", serial, "shell", "dumpsys", "window", "windows"]);
    output_with_timeout(command, Duration::from_secs(1))
}

#[cfg(windows)]
fn check_start_cancelled(cancelled: &AtomicBool) -> Result<(), String> {
    if cancelled.load(Ordering::Relaxed) {
        return Err("安卓连接窗口已关闭。".into());
    }
    Ok(())
}

#[cfg(windows)]
fn launch_app(
    serial: &str,
    key: &AppKey,
    display: u32,
    cancelled: &AtomicBool,
) -> Result<(), String> {
    let user = key.user_id.to_string();
    let mut resolve = adb();
    resolve.args([
        "-s",
        serial,
        "shell",
        "cmd",
        "package",
        "resolve-activity",
        "--brief",
        "--user",
        &user,
        "-a",
        "android.intent.action.MAIN",
        "-c",
        "android.intent.category.LAUNCHER",
        "-p",
        &key.package,
    ]);
    let response = output_with_timeout(resolve, Duration::from_secs(4))?;
    let component = launcher_component(&response, &key.package)
        .ok_or_else(|| format!("无法找到 {} 的启动入口。", key.package))?;
    check_start_cancelled(cancelled)?;
    let mut command = adb();
    command.args([
        "-s",
        serial,
        "shell",
        "am",
        "start",
        "-W",
        "--display",
        &display.to_string(),
        "--user",
        &user,
        "-a",
        "android.intent.action.MAIN",
        "-c",
        "android.intent.category.LAUNCHER",
        "-n",
        &super::shell_quote(&component),
    ]);
    let response = output_with_timeout(command, Duration::from_secs(8)).map_err(|reason| {
        if reason.is_empty() {
            format!("Android 无法在显示屏 {display} 上启动 {}。", key.package)
        } else {
            format!("无法打开应用：{reason}")
        }
    })?;
    if let Some(error) = response
        .lines()
        .find(|line| line.trim_start().starts_with("Error") || line.trim() == "Status: timeout")
    {
        return Err(format!("无法打开应用：{}", error.trim()));
    }
    Ok(())
}

#[tauri::command]
pub async fn android_recent_apps(
    app: tauri::AppHandle,
    serial: String,
) -> Result<Vec<RecentApp>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        require_supported_android(&serial)?;
        let keys = read_recents(&serial)?;
        if keys.is_empty() {
            return Ok(Vec::new());
        }
        let state = app.state::<AppWindows>();
        let blocked = state.blocked_apps(&serial, &keys);
        let names = state.labels(&serial);
        Ok(keys
            .into_iter()
            .map(|key| {
                let name = names
                    .get(&key.package)
                    .cloned()
                    .unwrap_or_else(|| key.package.clone());
                let secondary_display_blocked = blocked.contains(&key);
                RecentApp {
                    key,
                    name,
                    secondary_display_blocked,
                }
            })
            .collect())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn android_app_windows(
    app: tauri::AppHandle,
    serial: String,
) -> Result<Vec<AppKey>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(windows)]
        {
            let state = app.state::<AppWindows>();
            let mut windows = state.windows.lock().unwrap();
            windows.entries.retain(|_, entry| match entry {
                WindowEntry::Running(window) => window.running(),
                _ => true,
            });
            windows
                .entries
                .iter()
                .filter(|((device, _), entry)| {
                    device == &serial && matches!(entry, WindowEntry::Running(_))
                })
                .map(|((_, key), _)| key.clone())
                .collect()
        }
        #[cfg(not(windows))]
        {
            let _ = (app, serial);
            Vec::new()
        }
    })
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn android_open_recent_app(
    window: tauri::Window,
    serial: String,
    user_id: u32,
    package: String,
    max_size: u32,
) -> Result<OpenAppResult, String> {
    if !valid_package(&package) {
        return Err("无效的应用包名。".into());
    }
    if !super::MIRROR_MAX_SIZES.contains(&max_size) {
        return Err("无效的投屏最长边像素。".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(windows)]
        {
            let state = window.state::<AppWindows>();
            require_supported_android(&serial)?;
            let key = AppKey { user_id, package };
            if state
                .blocked_apps(&serial, std::slice::from_ref(&key))
                .contains(&key)
            {
                return Ok(OpenAppResult::Blocked);
            }
            let entry = (serial, key);
            let cancelled = Arc::new(AtomicBool::new(false));
            {
                let mut windows = state.windows.lock().unwrap();
                if windows.shutting_down {
                    return Err("NexusDesk 正在退出。".into());
                }
                if let Some(existing) = windows.entries.get_mut(&entry) {
                    let WindowEntry::Running(existing) = existing else {
                        return Err("该应用的副屏正在启动或关闭，请稍后重试。".into());
                    };
                    if existing.running() {
                        existing.activate()?;
                        return Ok(OpenAppResult::AppWindow);
                    }
                }
                windows.entries.insert(
                    entry.clone(),
                    WindowEntry::Starting {
                        owner: window.label().into(),
                        cancelled: Arc::clone(&cancelled),
                    },
                );
            }
            let (serial, key) = &entry;
            let started = (|| {
                if window.app_handle().get_window(window.label()).is_none() {
                    return Err("安卓连接窗口已关闭。".into());
                }
                check_start_cancelled(&cancelled)?;
                if !read_recents(serial)?.contains(key) {
                    return Err("该应用已从最近任务移除，请刷新列表。".into());
                }
                let names = state.labels(serial);
                let name = names
                    .get(&key.package)
                    .map(String::as_str)
                    .filter(|name| !name.is_empty())
                    .unwrap_or(&key.package);
                // scrcpy 客户端启动和读取应用名称时都会上传同一个设备端文件。
                let _startup = state.scrcpy_start.lock().unwrap();
                check_start_cancelled(&cancelled)?;
                desktop::AppWindow::start(window.label(), serial, key, name, max_size, &cancelled)
            })();
            if matches!(&started, Ok((None, OpenAppResult::Blocked))) {
                // 副屏关闭后无法再读取该窗口，记录这次启动检测结果。
                state
                    .blocked_on_start
                    .lock()
                    .unwrap()
                    .entry(serial.clone())
                    .or_default()
                    .insert(key.clone());
            }
            let mut windows = state.windows.lock().unwrap();
            if let Ok((Some(mut child), result)) = started {
                let activation = if windows.shutting_down {
                    Err("NexusDesk 正在退出。".into())
                } else {
                    check_start_cancelled(&cancelled).and_then(|()| child.activate())
                };
                if activation.is_ok() {
                    windows.entries.insert(entry, WindowEntry::Running(child));
                    return Ok(result);
                }
                drop(windows);
                child.close();
                state.windows.lock().unwrap().entries.remove(&entry);
                return activation.map(|()| result);
            }
            windows.entries.remove(&entry);
            check_start_cancelled(&cancelled)?;
            started.map(|(_, result)| result)
        }
        #[cfg(not(windows))]
        {
            let _ = (window, serial, user_id, package);
            Err("副屏窗口目前仅支持 Windows。".into())
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn android_close_app_window(
    app: tauri::AppHandle,
    serial: String,
    user_id: u32,
    package: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(windows)]
        {
            let state = app.state::<AppWindows>();
            let key = (serial, AppKey { user_id, package });
            let entry = {
                let mut windows = state.windows.lock().unwrap();
                match windows.entries.get_mut(&key) {
                    Some(entry @ WindowEntry::Running(_)) => {
                        Some(std::mem::replace(entry, WindowEntry::Closing))
                    }
                    _ => None,
                }
            };
            if let Some(WindowEntry::Running(mut window)) = entry {
                window.close();
                state.windows.lock().unwrap().entries.remove(&key);
            }
        }
        #[cfg(not(windows))]
        let _ = (app, serial, user_id, package);
    })
    .await
    .map_err(|error| error.to_string())
}

#[cfg(windows)]
mod desktop {
    use super::super::app_fullscreen::AppFullscreen;
    use super::super::parse_version;
    use super::{
        AppKey, Duration, Instant, OpenAppResult, adb, check_start_cancelled, focused_app_displays,
        is_secure_window, launch_app, output_with_timeout, read_windows, scrcpy_command,
    };
    use std::{
        io::{self, BufRead, BufReader, Read},
        mem::size_of_val,
        os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
        process::{Child, Stdio},
        ptr,
        sync::{atomic::AtomicBool, mpsc},
        thread,
    };
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM},
        System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JobObjectExtendedLimitInformation, SetInformationJobObject,
        },
        UI::WindowsAndMessaging::{
            EnumWindows, GetWindowThreadProcessId, HWND_TOP, IsIconic, IsWindowVisible,
            PostMessageW, SW_RESTORE, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SetForegroundWindow,
            SetWindowPos, ShowWindowAsync, WM_CLOSE,
        },
    };

    pub(super) struct AppWindow {
        pub(super) owner: String,
        fullscreen: Option<AppFullscreen>,
        child: Child,
        _job: OwnedHandle,
    }

    impl AppWindow {
        pub(super) fn start(
            owner: &str,
            serial: &str,
            key: &AppKey,
            name: &str,
            max_size: u32,
            cancelled: &AtomicBool,
        ) -> Result<(Option<Self>, OpenAppResult), String> {
            let mut version = scrcpy_command()?;
            version.arg("--version");
            parse_version(&output_with_timeout(version, Duration::from_secs(3))?)?;
            check_start_cancelled(cancelled)?;
            let mut command = scrcpy_command()?;
            let title = format!("NexusDesk · {name} ({})", key.user_id);
            let job =
                app_window_job().map_err(|error| format!("无法创建副屏进程的清理任务：{error}"))?;
            let mut child = command
                .args([
                    "-s",
                    serial,
                    "--force-adb-forward",
                    "--new-display",
                    "--max-size",
                    &max_size.to_string(),
                    "--no-audio",
                    "--max-fps=30",
                    "--no-vd-destroy-content",
                    "--pause-on-exit=false",
                    "--window-title",
                    &title,
                ])
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|error| format!("无法启动 scrcpy 副屏：{error}"))?;
            if unsafe { AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) } == 0
            {
                let error = io::Error::last_os_error();
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("无法管理 scrcpy 副屏进程：{error}"));
            }
            let mut window = Self {
                owner: owner.into(),
                fullscreen: None,
                child,
                _job: job,
            };
            match window.open(serial, key, cancelled) {
                Ok(result @ OpenAppResult::AppWindow) => Ok((Some(window), result)),
                Ok(result @ (OpenAppResult::PhoneScreen | OpenAppResult::Blocked)) => {
                    window.close();
                    Ok((None, result))
                }
                Err(error) => {
                    window.close();
                    Err(error)
                }
            }
        }

        fn open(
            &mut self,
            serial: &str,
            key: &AppKey,
            cancelled: &AtomicBool,
        ) -> Result<OpenAppResult, String> {
            let (sender, messages) = mpsc::channel();
            if let Some(stdout) = self.child.stdout.take() {
                read_logs(stdout, sender.clone());
            }
            if let Some(stderr) = self.child.stderr.take() {
                read_logs(stderr, sender);
            }
            let deadline = Instant::now() + Duration::from_secs(8);
            let mut last_error = None;
            let display = loop {
                check_start_cancelled(cancelled)?;
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    break None;
                }
                let line = match messages.recv_timeout(left.min(Duration::from_millis(100))) {
                    Ok(line) => line,
                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(mpsc::RecvTimeoutError::Disconnected) => break None,
                };
                if let Some(display) = line
                    .split_once("New display:")
                    .and_then(|(_, line)| {
                        let (_, id) = line.split_once("(id=")?;
                        id.split(')').next()?.parse::<u32>().ok()
                    })
                    .filter(|id| *id != 0)
                {
                    break Some(display);
                }
                if line.contains("ERROR") {
                    last_error = Some(format!("scrcpy 副屏启动失败：{line}"));
                }
            }
            .ok_or_else(|| {
                last_error
                    .unwrap_or_else(|| "scrcpy 未能建立副屏，请确认设备支持在副屏启动应用。".into())
            })?;
            check_start_cancelled(cancelled)?;
            launch_app(serial, key, display, cancelled)?;
            let deadline = Instant::now() + Duration::from_secs(4);
            let mut on_phone = false;
            while self.running() && Instant::now() < deadline {
                check_start_cancelled(cancelled)?;
                let mut command = adb();
                command.args(["-s", serial, "shell", "dumpsys", "window", "displays"]);
                let left = deadline.saturating_duration_since(Instant::now());
                if let Ok(response) = output_with_timeout(command, left.min(Duration::from_secs(1)))
                {
                    let mut on_requested_display = false;
                    on_phone = false;
                    for focus in focused_app_displays(&response, key) {
                        if focus.display_id == display {
                            on_requested_display = true;
                            if focus.window_id.is_some_and(|id| {
                                read_windows(serial)
                                    .is_ok_and(|windows| is_secure_window(&windows, id, &focus))
                            }) {
                                return Ok(OpenAppResult::Blocked);
                            }
                            let hwnd = window_handle(self.child.id());
                            if hwnd.is_null() {
                                continue;
                            }
                            self.fullscreen =
                                AppFullscreen::start(hwnd, self.child.id(), serial, display);
                            return Ok(OpenAppResult::AppWindow);
                        }
                        on_phone |= focus.display_id == 0;
                    }
                    on_phone &= !on_requested_display;
                }
                thread::sleep(Duration::from_millis(150));
            }
            check_start_cancelled(cancelled)?;
            if on_phone {
                return Ok(OpenAppResult::PhoneScreen);
            }
            let detail = messages.try_iter().find(|line| line.contains("ERROR"));
            Err(detail.map_or_else(
                || "未能确认应用已在副屏打开。".into(),
                |line| format!("scrcpy 副屏启动失败：{line}"),
            ))
        }

        pub(super) fn running(&mut self) -> bool {
            matches!(self.child.try_wait(), Ok(None))
        }

        pub(super) fn activate(&self) -> Result<(), String> {
            let hwnd = window_handle(self.child.id());
            if hwnd.is_null() {
                return Err("未找到 scrcpy 窗口，请刷新后重试。".into());
            }
            // Windows 可能保留当前前台应用的焦点，恢复最小化的窗口仍可正常完成。
            unsafe {
                if IsIconic(hwnd) != 0 {
                    ShowWindowAsync(hwnd, SW_RESTORE);
                }
                if SetForegroundWindow(hwnd) == 0 {
                    SetWindowPos(
                        hwnd,
                        HWND_TOP,
                        0,
                        0,
                        0,
                        0,
                        SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE,
                    );
                }
            }
            Ok(())
        }

        pub(super) fn close(&mut self) {
            self.fullscreen.take();
            if !self.running() {
                return;
            }
            let hwnd = window_handle(self.child.id());
            if !hwnd.is_null() && unsafe { PostMessageW(hwnd, WM_CLOSE, 0, 0) } != 0 {
                let deadline = Instant::now() + Duration::from_secs(2);
                while self.running() && Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(30));
                }
            }
            if self.running() {
                let _ = self.child.kill();
                let _ = self.child.wait();
            }
        }
    }

    fn app_window_job() -> io::Result<OwnedHandle> {
        let handle = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = unsafe { OwnedHandle::from_raw_handle(handle) };
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        // NexusDesk 退出时由 Windows 清理副屏进程，ADB 服务可以继续运行。
        limits.BasicLimitInformation.LimitFlags =
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
        if unsafe {
            SetInformationJobObject(
                job.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of_val(&limits) as u32,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(job)
    }

    fn read_logs(reader: impl Read + Send + 'static, sender: mpsc::Sender<String>) {
        thread::spawn(move || {
            for line in BufReader::new(reader).split(b'\n').map_while(Result::ok) {
                let line = String::from_utf8_lossy(&line);
                let _ = sender.send(line.trim().to_owned());
                log::debug!(target: "android_mirror", "scrcpy app window: {}", line.trim());
            }
        });
    }

    fn window_handle(pid: u32) -> HWND {
        struct Search {
            pid: u32,
            found: HWND,
        }
        unsafe extern "system" fn find(hwnd: HWND, param: LPARAM) -> i32 {
            let search = unsafe { &mut *(param as *mut Search) };
            let mut pid = 0;
            unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
            if pid == search.pid && unsafe { IsWindowVisible(hwnd) } != 0 {
                search.found = hwnd;
                return 0;
            }
            1
        }

        let mut search = Search {
            pid,
            found: ptr::null_mut(),
        };
        unsafe { EnumWindows(Some(find), &mut search as *mut Search as LPARAM) };
        search.found
    }
}

#[cfg(test)]
mod tests {
    use super::{
        AppKey, FocusedApp, app_labels, focused_app_displays, is_secure_window, launcher_component,
        parse_recents,
    };

    #[test]
    fn launcher_resolution_uses_the_explicit_activity_for_the_requested_package() {
        let response = "priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=false\ncom.example.video/.Main";
        assert_eq!(
            launcher_component(response, "com.example.video").as_deref(),
            Some("com.example.video/.Main")
        );
        assert!(launcher_component(response, "com.example.other").is_none());
        assert!(launcher_component("No activity found", "com.example.video").is_none());
        assert!(
            launcher_component("com.example.video/.Main;echo fail", "com.example.video").is_none()
        );
    }

    #[test]
    fn recents_keep_visible_apps_in_order_and_preserve_android_users() {
        let dump = r#"ACTIVITY MANAGER RECENT TASKS (dumpsys activity recents)
  * Recent #0: Task{hidden only}
  Visible recent tasks (most recent first):
    * RecentTaskInfo #0:
      id=40 userId=10 hasTask=true
      realActivity={com.example.video/.Main}
      activityType=standard
    * RecentTaskInfo #1:
      id=41 userId=0 hasTask=true
      realActivity={com.miui.home/.Home}
      activityType=home
    * RecentTaskInfo #2:
      id=42 userId=0 hasTask=true
      baseActivity={com.example.video/.Main}
      activityType=standard
    * RecentTaskInfo #3:
      id=43 userId=10 hasTask=true
      realActivity={com.example.video/.Other}
      activityType=standard
"#;
        let apps = parse_recents(dump).unwrap();
        assert_eq!(
            apps,
            vec![
                AppKey {
                    user_id: 10,
                    package: "com.example.video".into()
                },
                AppKey {
                    user_id: 0,
                    package: "com.example.video".into()
                }
            ]
        );
        assert!(parse_recents("Permission Denial").is_err());
        assert!(parse_recents("ACTIVITY MANAGER RECENT TASKS (dumpsys activity recents)\n  Recent tasks:\n  * Recent #0: Task{hidden only}").unwrap().is_empty());
    }

    #[test]
    fn display_confirmation_checks_the_focused_package_and_android_user() {
        let dump = "Display: mDisplayId=0 (organized)\n\
            mCurrentFocus=Window{ab u0 com.example.video/.Main}\n\
            mFocusedApp=ActivityRecord{12 u0 com.example.video/.Main t48}\n\
            mImeWindow=null Display: mDisplayId=25\n\
            mFocusedApp=ActivityRecord{34 u10 com.example.video/.Other t49}\n\
            Display: mDisplayId=26\n\
            mFocusedApp=ActivityRecord{56 u0 com.example.video.other/.Main t50}";
        let key = AppKey {
            user_id: 0,
            package: "com.example.video".into(),
        };
        assert_eq!(
            focused_app_displays(dump, &key).collect::<Vec<_>>(),
            vec![FocusedApp {
                display_id: 0,
                activity_id: "12",
                window_id: Some("ab")
            }]
        );
        let work_profile = AppKey { user_id: 10, ..key };
        assert_eq!(
            focused_app_displays(dump, &work_profile).collect::<Vec<_>>(),
            vec![FocusedApp {
                display_id: 25,
                activity_id: "34",
                window_id: None
            }]
        );
    }

    #[test]
    fn protected_page_requires_a_visible_secure_window_on_the_requested_display() {
        let dump = "Window #0 Window{ab u0 com.example.video/.Main}:\n\
            mDisplayId=0 taskId=48\n\
            fl=HARDWARE_ACCELERATED\n\
            isVisible=true\n\
            Window #1 Window{cd u0 com.example.video/.Other}:\n\
            mDisplayId=25 taskId=49\n\
            mActivityRecord=ActivityRecord{34 u0 com.example.video/.Other t49}\n\
            fl=SECURE HARDWARE_ACCELERATED\n\
            isVisible=true\n\
            Window #2 Window{ef u0 com.example.video/.Dialog}:\n\
            mDisplayId=25 taskId=49\n\
            mActivityRecord=ActivityRecord{34 u0 com.example.video/.Other t49}\n\
            fl=SECURE\n\
            isVisible=false\n\
            Window #3 Window{aa u0 NotificationShade}:\n\
            mDisplayId=25 taskId=49\n\
            fl=SECURE\n\
            isVisible=true";
        let focus = FocusedApp {
            display_id: 25,
            activity_id: "34",
            window_id: Some("cd"),
        };
        assert!(is_secure_window(dump, "cd", &focus));
        assert!(!is_secure_window(
            dump,
            "cd",
            &FocusedApp {
                display_id: 0,
                ..focus
            }
        ));
        assert!(!is_secure_window(dump, "ab", &focus));
        assert!(!is_secure_window(dump, "ef", &focus));
        assert!(!is_secure_window(dump, "aa", &focus));
    }

    #[test]
    fn labels_keep_spaces_and_unicode() {
        let names = app_labels(
            "[server] INFO: List of apps:\n - 红果 免费短剧    com.phoenix.read\n * 设置   com.android.settings\n",
        );
        assert_eq!(names["com.phoenix.read"], "红果 免费短剧");
        assert_eq!(names["com.android.settings"], "设置");
    }
}
