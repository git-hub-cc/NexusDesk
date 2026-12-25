use super::{
    adb, output_with_timeout, require_supported_android, resolve_adb, tool_directories,
    valid_package,
};
use crate::core::process::hidden_command;
use serde::Serialize;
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

#[derive(Clone, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize)]
pub struct AppKey {
    user_id: u32,
    package: String,
}

impl AppKey {
    pub(super) fn audio_uid(&self, serial: &str) -> Result<u32, String> {
        let mut command = adb();
        command.args([
            "-s",
            serial,
            "shell",
            "cmd",
            "package",
            "list",
            "packages",
            "-U",
            "--user",
            &self.user_id.to_string(),
            &self.package,
        ]);
        let packages = output_with_timeout(command, Duration::from_secs(3))?;
        let prefix = format!("package:{} uid:", self.package);
        packages
            .lines()
            .find_map(|line| line.strip_prefix(&prefix)?.trim().parse().ok())
            .ok_or_else(|| format!("无法查询 {} 的音频 UID。", self.package))
    }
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

pub(crate) const WINDOW_PREFIX: &str = "android-app-";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecondaryTarget {
    pub(super) serial: String,
    pub(super) max_size: u32,
    #[serde(skip)]
    key: AppKey,
    #[serde(skip)]
    cancelled: Arc<AtomicBool>,
}

struct AppWindow {
    owner: String,
    label: String,
    target: SecondaryTarget,
    ready: Option<tokio::sync::oneshot::Sender<Result<OpenAppResult, String>>>,
    running: bool,
}

#[derive(Default)]
struct WindowRegistry {
    entries: HashMap<(String, AppKey), AppWindow>,
    shutting_down: bool,
}

#[derive(Default)]
pub struct AppWindows {
    labels: Mutex<HashMap<String, CachedLabels>>,
    blocked_on_start: Mutex<HashMap<String, HashSet<AppKey>>>,
    windows: Mutex<WindowRegistry>,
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

    pub fn close_window(&self, app: &tauri::AppHandle, label: &str) {
        let mut children = Vec::new();
        self.windows.lock().unwrap().entries.retain(|_, entry| {
            if entry.owner != label && entry.label != label {
                return true;
            }
            entry.target.cancelled.store(true, Ordering::Release);
            if entry.owner == label {
                children.push(entry.label.clone());
            }
            false
        });
        for label in children {
            if let Some(window) = app.get_webview_window(&label) {
                let _ = window.destroy();
            }
        }
    }

    pub fn shutdown(&self) {
        let mut windows = self.windows.lock().unwrap();
        windows.shutting_down = true;
        for (_, entry) in windows.entries.drain() {
            entry.target.cancelled.store(true, Ordering::Release);
        }
    }

    pub(super) fn target(&self, label: &str) -> Result<SecondaryTarget, String> {
        self.windows
            .lock()
            .unwrap()
            .entries
            .values()
            .find(|entry| entry.label == label && entry.ready.is_some())
            .map(|entry| entry.target.clone())
            .ok_or_else(|| "安卓副屏已关闭或已启动。".into())
    }

    pub(super) fn has_starting_window(&self, serial: &str) -> bool {
        self.windows
            .lock()
            .unwrap()
            .entries
            .values()
            .any(|entry| entry.target.serial == serial && entry.ready.is_some())
    }

    pub(super) fn audio_apps(&self, serial: &str, active: impl Fn(&str) -> bool) -> Vec<AppKey> {
        let mut apps = self
            .windows
            .lock()
            .unwrap()
            .entries
            .values()
            .filter(|entry| entry.target.serial == serial && entry.running && active(&entry.label))
            .map(|entry| entry.target.key.clone())
            .collect::<Vec<_>>();
        apps.sort_unstable();
        apps
    }

    pub(super) fn finish_start(&self, label: &str, result: Result<OpenAppResult, String>) {
        let mut windows = self.windows.lock().unwrap();
        let Some(entry) = windows
            .entries
            .values_mut()
            .find(|entry| entry.label == label)
        else {
            return;
        };
        if let Some(ready) = entry.ready.take() {
            entry.running = matches!(result, Ok(OpenAppResult::AppWindow));
            let _ = ready.send(result);
        }
    }

    fn labels(&self, serial: &str) -> HashMap<String, String> {
        let mut cache = self.labels.lock().unwrap();
        cache.retain(|_, entry| entry.loaded.elapsed() < Duration::from_secs(60));
        if let Some(entry) = cache.get(serial) {
            return entry.names.clone();
        }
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
    component: &'a str,
    window_id: Option<&'a str>,
    window_title: Option<&'a str>,
}

#[derive(Clone)]
pub(super) struct SecondaryPage {
    activity: String,
    window: Option<String>,
}

impl From<FocusedApp<'_>> for SecondaryPage {
    fn from(focus: FocusedApp<'_>) -> Self {
        Self {
            activity: focus.component.to_owned(),
            window: focus.window_title.map(str::to_owned),
        }
    }
}

impl SecondaryPage {
    pub(super) fn differs_from(&self, initial: &Self) -> bool {
        self.activity != initial.activity
            || self
                .window
                .as_ref()
                .zip(initial.window.as_ref())
                .is_some_and(|(window, initial_window)| window != initial_window)
    }
}

fn display_sections(text: &str) -> impl Iterator<Item = (u32, &str)> {
    text.split("Display: mDisplayId=")
        .skip(1)
        .filter_map(|display| {
            let display_id = display.split_whitespace().next()?.parse().ok()?;
            Some((display_id, display))
        })
}

fn focused_app_displays<'a>(text: &'a str, key: &AppKey) -> impl Iterator<Item = FocusedApp<'a>> {
    display_sections(text).filter_map(|(display_id, display)| {
        let focus = display.lines().find_map(|line| {
            line.trim_start()
                .strip_prefix("mFocusedApp=ActivityRecord{")
        })?;
        let mut fields = focus.split_whitespace();
        let activity_id = fields.next()?;
        let user = fields.next()?.strip_prefix('u')?.parse::<u32>().ok()?;
        let component = fields.next()?;
        let (package, _) = component.split_once('/')?;
        if user != key.user_id || package != key.package {
            return None;
        }
        let window = display.lines().find_map(|line| {
            line.trim()
                .strip_prefix("mCurrentFocus=Window{")?
                .split_once(' ')
        });
        let window_title = window.and_then(|(_, desc)| {
            let (owner, title) = desc.strip_suffix('}')?.split_once(' ')?;
            (owner.strip_prefix('u')?.parse::<u32>().ok()? == user).then_some(title)
        });
        Some(FocusedApp {
            display_id,
            activity_id,
            component,
            window_id: window.map(|(id, _)| id),
            window_title,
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

fn check_start_cancelled(cancelled: &AtomicBool) -> Result<(), String> {
    if cancelled.load(Ordering::Relaxed) {
        return Err("安卓连接窗口已关闭。".into());
    }
    Ok(())
}

fn launch_app(
    serial: &str,
    key: &AppKey,
    display: u32,
    check_cancelled: impl Fn() -> Result<(), String>,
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
    check_cancelled()?;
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
pub fn android_app_windows(app: tauri::AppHandle, serial: String) -> Vec<AppKey> {
    let state = app.state::<AppWindows>();
    let windows = state.windows.lock().unwrap();
    windows
        .entries
        .iter()
        .filter(|((device, _), entry)| device == &serial && entry.running)
        .map(|((_, key), _)| key.clone())
        .collect()
}

#[tauri::command]
pub fn android_app_window_target(
    window: tauri::Window,
    state: tauri::State<'_, AppWindows>,
) -> Result<SecondaryTarget, String> {
    state.target(window.label())
}

#[tauri::command]
pub fn android_app_window_start_failed(
    window: tauri::Window,
    state: tauri::State<'_, AppWindows>,
    reason: String,
) {
    state.finish_start(window.label(), Err(reason));
}

#[tauri::command]
pub async fn android_open_recent_app(
    window: tauri::Window,
    serial: String,
    user_id: u32,
    package: String,
    max_size: u32,
) -> Result<OpenAppResult, String> {
    if !cfg!(windows) {
        return Err("副屏窗口目前仅支持 Windows。".into());
    }
    if !valid_package(&package) {
        return Err("无效的应用包名。".into());
    }
    if !super::MIRROR_MAX_SIZES.contains(&max_size) {
        return Err("无效的投屏最长边像素。".into());
    }

    let app = window.app_handle().clone();
    let state = app.state::<AppWindows>();
    let key = AppKey { user_id, package };
    let entry_key = (serial.clone(), key.clone());
    let label = format!("{WINDOW_PREFIX}{}", uuid::Uuid::new_v4());
    let (ready, result) = tokio::sync::oneshot::channel();
    let target = SecondaryTarget {
        serial,
        max_size,
        key,
        cancelled: Arc::new(AtomicBool::new(false)),
    };
    let existing = {
        let mut windows = state.windows.lock().unwrap();
        if windows.shutting_down {
            return Err("NexusDesk 正在退出。".into());
        }
        if let Some(entry) = windows.entries.get(&entry_key) {
            if !entry.running {
                return Err("该应用的副屏正在启动，请稍后重试。".into());
            }
            Some(entry.label.clone())
        } else {
            windows.entries.insert(
                entry_key,
                AppWindow {
                    owner: window.label().into(),
                    label: label.clone(),
                    target: target.clone(),
                    ready: Some(ready),
                    running: false,
                },
            );
            None
        }
    };
    if let Some(existing) = existing {
        let child = app
            .get_webview_window(&existing)
            .ok_or("副屏窗口已关闭。")?;
        child.unminimize().map_err(|error| error.to_string())?;
        child.set_focus().map_err(|error| error.to_string())?;
        return Ok(OpenAppResult::AppWindow);
    }

    let started = async {
        let _adb = tauri::async_runtime::spawn_blocking(super::adb_runtime::acquire)
            .await
            .map_err(|error| error.to_string())??;
        let prepared = tauri::async_runtime::spawn_blocking({
            let app = app.clone();
            let target = target.clone();
            move || {
                require_supported_android(&target.serial)?;
                let state = app.state::<AppWindows>();
                if state
                    .blocked_apps(&target.serial, std::slice::from_ref(&target.key))
                    .contains(&target.key)
                {
                    return Ok::<_, String>(None);
                }
                if !read_recents(&target.serial)?.contains(&target.key) {
                    return Err("该应用已从最近任务移除，请刷新列表。".into());
                }
                let name = state
                    .labels(&target.serial)
                    .remove(&target.key.package)
                    .unwrap_or_else(|| target.key.package.clone());
                Ok(Some(name))
            }
        })
        .await
        .map_err(|error| error.to_string())??;
        let Some(name) = prepared else {
            return Ok(OpenAppResult::Blocked);
        };
        check_start_cancelled(&target.cancelled)?;
        let child = tauri::WebviewWindowBuilder::new(
            &app,
            &label,
            tauri::WebviewUrl::App("index.html?android-app-window".into()),
        )
        .title(format!("NexusDesk · {name} ({user_id})"))
        .inner_size(540.0, 800.0)
        .visible(false)
        .build()
        .map_err(|error| error.to_string())?;
        check_start_cancelled(&target.cancelled)?;
        let outcome = tokio::time::timeout(Duration::from_secs(35), result)
            .await
            .map_err(|_| "安卓副屏启动超时。")?
            .map_err(|_| "安卓副屏已关闭。")??;
        if matches!(outcome, OpenAppResult::AppWindow) {
            check_start_cancelled(&target.cancelled)?;
            child.show().map_err(|error| error.to_string())?;
            child.set_focus().map_err(|error| error.to_string())?;
        }
        Ok(outcome)
    }
    .await;
    if !matches!(started, Ok(OpenAppResult::AppWindow)) {
        if matches!(started, Ok(OpenAppResult::Blocked)) {
            state
                .blocked_on_start
                .lock()
                .unwrap()
                .entry(target.serial.clone())
                .or_default()
                .insert(target.key.clone());
        }
        state.close_window(&app, &label);
        if let Some(child) = app.get_webview_window(&label) {
            let _ = child.destroy();
        }
    }
    started
}

#[tauri::command]
pub async fn android_close_app_window(
    app: tauri::AppHandle,
    serial: String,
    user_id: u32,
    package: String,
) -> Result<(), String> {
    let state = app.state::<AppWindows>();
    let label = state
        .windows
        .lock()
        .unwrap()
        .entries
        .get(&(serial, AppKey { user_id, package }))
        .map(|entry| entry.label.clone());
    if let Some(label) = label {
        if let Some(child) = app.get_webview_window(&label) {
            child.destroy().map_err(|error| error.to_string())?;
        } else {
            state.close_window(&app, &label);
        }
    }
    Ok(())
}

impl SecondaryTarget {
    pub(super) fn cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    pub(super) fn page(&self, display: u32) -> Result<Option<SecondaryPage>, String> {
        check_start_cancelled(&self.cancelled)?;
        let mut command = adb();
        command.args(["-s", &self.serial, "shell", "dumpsys", "window", "displays"]);
        let dump = output_with_timeout(command, Duration::from_secs(1))?;
        let (_, section) = display_sections(&dump)
            .find(|(id, _)| *id == display)
            .ok_or("未找到投屏会话的安卓副屏。")?;
        if !section
            .lines()
            .any(|line| line.trim_start().starts_with("mFocusedApp="))
        {
            return Err("无法读取安卓副屏的前台应用。".into());
        }
        Ok(focused_app_displays(&dump, &self.key)
            .find(|focus| focus.display_id == display)
            .map(SecondaryPage::from))
    }

    pub(super) fn launch(
        &self,
        display: u32,
        stopped: &AtomicBool,
    ) -> Result<(OpenAppResult, Option<SecondaryPage>), String> {
        let serial = &self.serial;
        let key = &self.key;
        let check_cancelled = || {
            check_start_cancelled(stopped)?;
            check_start_cancelled(&self.cancelled)
        };
        check_cancelled()?;
        launch_app(serial, key, display, check_cancelled)?;
        let deadline = Instant::now() + Duration::from_secs(4);
        let mut on_phone = false;
        while Instant::now() < deadline {
            check_cancelled()?;
            let mut command = adb();
            command.args(["-s", serial, "shell", "dumpsys", "window", "displays"]);
            if let Ok(response) = output_with_timeout(command, Duration::from_secs(1)) {
                on_phone = false;
                for focus in focused_app_displays(&response, key) {
                    if focus.display_id == display {
                        if focus.window_id.is_some_and(|id| {
                            read_windows(serial)
                                .is_ok_and(|windows| is_secure_window(&windows, id, &focus))
                        }) {
                            return Ok((OpenAppResult::Blocked, None));
                        }
                        return Ok((OpenAppResult::AppWindow, Some(focus.into())));
                    }
                    on_phone |= focus.display_id == 0;
                }
            }
            std::thread::sleep(Duration::from_millis(150));
        }
        check_cancelled()?;
        if on_phone {
            return Ok((OpenAppResult::PhoneScreen, None));
        }
        Err("未能确认应用已在副屏打开。".into())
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
                component: "com.example.video/.Main",
                window_id: Some("ab"),
                window_title: Some("com.example.video/.Main")
            }]
        );
        let work_profile = AppKey { user_id: 10, ..key };
        assert_eq!(
            focused_app_displays(dump, &work_profile).collect::<Vec<_>>(),
            vec![FocusedApp {
                display_id: 25,
                activity_id: "34",
                component: "com.example.video/.Other",
                window_id: None,
                window_title: None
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
            component: "com.example.video/.Other",
            window_id: Some("cd"),
            window_title: Some("com.example.video/.Other"),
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
