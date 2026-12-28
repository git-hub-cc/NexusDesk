use super::browser_layout_state::{BrowserPane, BrowserWindow, LayoutChange};
use crate::commands::theme_palette;
use std::collections::HashSet;
use std::time::Duration;
use tauri::{Emitter, Manager};

thread_local! {
    static BROWSER_WINDOWS: std::cell::RefCell<std::collections::HashMap<String, BrowserWindow>> =
        std::cell::RefCell::default();
    static CLOSING_BROWSERS: std::cell::RefCell<HashSet<String>> = std::cell::RefCell::default();
    static BROWSER_SESSIONS: std::cell::RefCell<std::collections::HashMap<String, String>> =
        std::cell::RefCell::default();
}

static CREATION: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn validate_browser_session(owner: &str, label: &str) -> Result<(), String> {
    BROWSER_SESSIONS.with_borrow(|sessions| {
        if sessions
            .get(owner)
            .is_some_and(|session| label.starts_with(&format!("{owner}-browser-{session}-")))
        {
            Ok(())
        } else {
            Err("网页所属的界面会话已失效".into())
        }
    })
}

#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserSessionCleanup {
    pending: Vec<String>,
    blocked: Vec<String>,
}

impl BrowserSessionCleanup {
    fn record(&mut self, label: String, hidden: bool, closed: bool) {
        if !closed {
            if hidden {
                self.pending.push(label);
            } else {
                self.blocked.push(label);
            }
        }
    }
}

#[tauri::command]
pub fn browser_restart_application(app: tauri::AppHandle) {
    app.restart();
}

#[tauri::command]
pub async fn browser_begin_session(
    window: tauri::Window,
    session: String,
) -> Result<BrowserSessionCleanup, String> {
    if uuid::Uuid::parse_str(&session).is_err() {
        return Err("无效的浏览器会话".into());
    }
    // 与创建共用锁，等待正在初始化的 WebView2 注册完成后再清理。
    let _creation = CREATION.lock().await;
    on_window_thread(window, move |window| {
        BROWSER_SESSIONS.with_borrow_mut(|sessions| {
            sessions.insert(window.label().into(), session.clone());
        });
        let prefix = format!("{}-browser-", window.label());
        let mut cleanup = BrowserSessionCleanup::default();
        for (label, popup) in window.app_handle().webview_windows() {
            if label.starts_with(&prefix) {
                let hidden = popup.hide().is_ok();
                let closed = popup.destroy().is_ok();
                cleanup.record(label.clone(), hidden, closed);
                if !closed {
                    log::warn!(target: "browser", "label={label} popup cleanup pending hidden={hidden}");
                    let owner = window.clone();
                    tauri::async_runtime::spawn(async move {
                        let mut delay = Duration::from_secs(1);
                        loop {
                            tokio::time::sleep(delay).await;
                            let retry = popup.clone();
                            if on_window_thread(owner.clone(), move |_| {
                                let _ = retry.hide();
                                retry.destroy().map_err(|error| error.to_string())
                            }).await.is_ok() {
                                break;
                            }
                            if popup.app_handle().get_webview_window(&label).is_none() {
                                break;
                            }
                            delay = (delay * 2).min(Duration::from_secs(30));
                        }
                    });
                }
            }
        }
        for (label, view) in window.app_handle().webviews() {
            if label.starts_with(&prefix) && view.window().label() == window.label() {
                let hidden = hide_browser(&window, &view).is_ok();
                let closed = close_browser(&window, &label).is_ok()
                    && window.get_webview(&label).is_none();
                if !closed {
                    log::warn!(target: "browser", "label={label} cleanup pending hidden={hidden}");
                }
                cleanup.record(label, hidden, closed);
            }
        }
        if cleanup.blocked.is_empty() {
            BROWSER_WINDOWS.with_borrow_mut(|windows| windows.remove(window.label()));
        }
        log::info!(target: "browser", "window={} session={session} previous-session-cleanup pending={} blocked={}", window.label(), cleanup.pending.len(), cleanup.blocked.len());
        Ok(cleanup)
    }).await
}

fn browser_window<T>(window: &tauri::Window, apply: impl FnOnce(&mut BrowserWindow) -> T) -> T {
    BROWSER_WINDOWS
        .with_borrow_mut(|windows| apply(windows.entry(window.label().into()).or_default()))
}

fn browser_background(window: &tauri::Window) -> tauri::webview::Color {
    browser_window(window, |state| state.background).unwrap_or_else(|| {
        let [_, red, green, blue] = theme_palette::BACKGROUND.to_be_bytes();
        tauri::webview::Color(red, green, blue, 255)
    })
}

#[tauri::command]
pub async fn browser_set_theme(
    window: tauri::Window,
    background: [u8; 3],
    light: bool,
) -> Result<(), String> {
    let _creation = CREATION.lock().await;
    on_window_thread(window, move |window| {
        let [red, green, blue] = background;
        let color = tauri::webview::Color(red, green, blue, 255);
        browser_window(&window, |state| state.background = Some(color));
        let theme = Some(if light {
            tauri::Theme::Light
        } else {
            tauri::Theme::Dark
        });
        // Windows 上 Tauri 通过窗口主题设置 WebView2 配置的网页配色偏好。
        let theme_result = if cfg!(windows) {
            window.set_theme(theme)
        } else {
            Ok(())
        };
        let prefix = format!("{}-browser-", window.label());
        for view in window.webviews() {
            if view.label().starts_with(&prefix) {
                let _ = trace_browser_result(
                    view.label(),
                    "set-background",
                    view.set_background_color(Some(color)),
                );
            }
        }
        for (label, popup) in window.app_handle().webview_windows() {
            if label.starts_with(&prefix) {
                let _ = trace_browser_result(
                    &label,
                    "set-background",
                    popup.set_background_color(Some(color)),
                );
                if cfg!(windows) {
                    let _ = trace_browser_result(&label, "set-theme", popup.set_theme(theme));
                }
            }
        }
        theme_result.map_err(|error| error.to_string())
    })
    .await
}

async fn on_window_thread<T: Send + 'static>(
    window: tauri::Window,
    apply: impl FnOnce(tauri::Window) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let (send, receive) = tokio::sync::oneshot::channel();
    let owner = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = send.send(apply(owner));
        })
        .map_err(|error| error.to_string())?;
    receive.await.map_err(|error| error.to_string())?
}

#[derive(Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct BrowserLoadResult {
    error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    loaded_url: Option<String>,
}

fn load_results() -> &'static std::sync::Mutex<std::collections::HashMap<String, BrowserLoadResult>>
{
    static RESULTS: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, BrowserLoadResult>>,
    > = std::sync::OnceLock::new();
    RESULTS.get_or_init(Default::default)
}

// 为尚未绑定编辑器监听器的预加载或保留视图保存标题。
fn document_titles() -> &'static std::sync::Mutex<std::collections::HashMap<String, String>> {
    static TITLES: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, String>>,
    > = std::sync::OnceLock::new();
    TITLES.get_or_init(Default::default)
}

fn emit_browser_title(window: &tauri::Window, label: &str, url: &str, title: String) {
    if let Ok(mut titles) = document_titles().lock() {
        titles.insert(label.into(), title.clone());
    }
    let _ = trace_browser_result(
        label,
        "emit-title",
        window.emit_to(
            window.label(),
            &format!("browser-title-{label}"),
            serde_json::json!({ "url": url, "title": title }),
        ),
    );
}

fn emit_browser_load_result(window: &tauri::Window, label: &str, result: BrowserLoadResult) {
    if let Ok(mut results) = load_results().lock() {
        results.insert(label.into(), result.clone());
    }
    let _ = window.emit_to(
        window.label(),
        &format!("browser-load-result-{label}"),
        result,
    );
}

pub(super) fn clear_download_error(window: &tauri::Window, label: &str) {
    emit_browser_load_result(window, label, BrowserLoadResult::default());
}

// OAuth 查询参数和片段可能包含凭据，仅记录路由。
fn diagnostic_url(url: &tauri::Url) -> String {
    format!(
        "{}://{}{}",
        url.scheme(),
        url.host_str().unwrap_or(""),
        url.path()
    )
}

fn navigation_status(status: i32) -> &'static str {
    match status {
        0 => "UNKNOWN",
        6 => "SERVER_UNREACHABLE",
        7 => "TIMEOUT",
        9 => "REDIRECT_FAILED",
        14 => "OPERATION_CANCELED",
        _ => "OTHER",
    }
}

fn navigation_message(success: bool, status: i32) -> Option<String> {
    if status == 14 {
        return None;
    }
    if success {
        return Some(String::new());
    }
    Some(match status {
        6 => "无法连接服务器，请检查网络或代理后重试。".into(),
        7 => "网页连接超时，请重试。".into(),
        9 => "网页重定向失败，请重新加载；若登录仍失败，请在系统浏览器中打开。".into(),
        0 => "网页未能完成加载，请重新加载或在系统浏览器中打开。".into(),
        _ => format!("网页加载失败（错误代码 {status}），请刷新重试。"),
    })
}

fn trace_browser_result<T, E: std::fmt::Display>(
    label: &str,
    operation: &str,
    result: Result<T, E>,
) -> Result<T, String> {
    result.map_err(|error| {
        log::error!(target: "browser", "label={label} operation={operation} failed: {error}");
        error.to_string()
    })
}

// 同一浏览器环境内的所有标签页必须使用相同的目录及环境选项。
// 否则 WebView2 会在最后一个浏览器进程退出时丢弃会话 Cookie。
// 覆盖浏览器参数时保留 Wry 的默认参数。
#[cfg(target_os = "windows")]
const BROWSER_BASE_ARGS: &str = concat!(
    // 所有网站均允许有声自动播放，无需媒体参与度或用户手势。
    "--autoplay-policy=no-user-gesture-required ",
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection ",
    // Tauri 会自行恢复标签页，不再恢复 Chromium 上一次的
    // 浏览器会话，该会话可能在身份验证跳转中结束。
    "--persist-session-cookies ",
    "--disable-quic ",
);

#[cfg(target_os = "windows")]
fn browser_proxy_mode() -> &'static str {
    use winreg::{
        RegKey,
        enums::{HKEY_CURRENT_USER, KEY_READ},
    };

    let Ok(internet_settings) = RegKey::predef(HKEY_CURRENT_USER).open_subkey_with_flags(
        "Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
        KEY_READ,
    ) else {
        return "unknown";
    };
    let proxy_enabled = internet_settings
        .get_value::<u32, _>("ProxyEnable")
        .unwrap_or_default()
        != 0
        && internet_settings
            .get_value::<String, _>("ProxyServer")
            .is_ok_and(|value| !value.trim().is_empty());
    let pac_enabled = internet_settings
        .get_value::<String, _>("AutoConfigURL")
        .is_ok_and(|value| !value.trim().is_empty());
    let auto_detect = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey_with_flags(
            "Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\\Connections",
            KEY_READ,
        )
        .and_then(|connections| connections.get_raw_value("DefaultConnectionSettings"))
        .ok()
        .and_then(|value| {
            value
                .bytes
                .get(4..8)
                .map(|bytes| u32::from_le_bytes(bytes.try_into().unwrap()))
        })
        .is_some_and(|flags| flags & 8 != 0);

    match (proxy_enabled, pac_enabled, auto_detect) {
        (true, true, _) => "static+pac",
        (true, false, true) => "static+wpad",
        (true, false, false) => "static",
        (false, true, true) => "pac+wpad",
        (false, true, false) => "pac",
        (false, false, true) => "wpad",
        (false, false, false) => "direct",
    }
}

#[cfg(not(target_os = "windows"))]
fn browser_proxy_mode() -> &'static str {
    "platform-default"
}

#[cfg(target_os = "windows")]
fn browser_args(proxy_mode: &str) -> String {
    let mut args = BROWSER_BASE_ARGS.to_string();
    if proxy_mode == "direct" {
        args.push_str("--proxy-auto-detect=false ");
    }
    args
}

#[cfg(windows)]
fn browser_environment_options(automation: bool) -> (&'static str, String) {
    // 固定代理选项；仅为启用自动化的 Codex 网页及弹窗开启调试端口。
    static OPTIONS: std::sync::OnceLock<(&'static str, String)> = std::sync::OnceLock::new();
    let (mode, args) = OPTIONS.get_or_init(|| {
        let mode = browser_proxy_mode();
        (mode, browser_args(mode))
    });
    let mut args = args.clone();
    if automation {
        // Chrome DevTools MCP 仅连接自动化环境的 DevToolsActivePort。
        args.push_str(" --remote-debugging-port=0");
    }
    (mode, args)
}

#[derive(Clone, Copy, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BrowserProfile {
    #[default]
    Web,
    #[serde(skip_deserializing)]
    Codex,
    #[cfg(windows)]
    GdMusic,
}

fn browser_directory(
    app: &tauri::AppHandle,
    profile: BrowserProfile,
) -> Result<std::path::PathBuf, String> {
    let root = crate::profiles::data_directory(app);
    let directory = match profile {
        BrowserProfile::Web => crate::profiles::browser_webview_directory(&root),
        BrowserProfile::Codex => crate::profiles::codex_browser_webview_directory(&root),
        #[cfg(windows)]
        BrowserProfile::GdMusic => crate::profiles::gd_music_webview_directory(app),
    };
    std::fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
    Ok(directory)
}

#[cfg(windows)]
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::commands) struct GdMusicResourceResponse {
    #[serde(default)]
    pub status: u16,
    pub mitigation: Option<String>,
    pub ray: Option<String>,
    pub content_type: Option<String>,
    #[serde(default)]
    pub body: String,
    pub error: Option<String>,
}

#[cfg(windows)]
pub(in crate::commands) async fn gd_music_resource(
    window: tauri::Window,
    url: tauri::Url,
) -> Result<GdMusicResourceResponse, String> {
    let view = {
        let _creation = CREATION.lock().await;
        on_window_thread(window, |window| {
            let label = format!("{}-gd-music-session", window.label());
            if let Some(view) = window.get_webview(&label) {
                return Ok(view);
            }
            let directory = browser_directory(window.app_handle(), BrowserProfile::GdMusic)?;
            let (_, browser_args) = browser_environment_options(false);
            let builder = tauri::webview::WebviewBuilder::new(
                &label,
                tauri::WebviewUrl::External(browser_url("https://music.gdstudio.org/")?),
            )
            .on_navigation(|url| {
                url.as_str() == "about:blank"
                    || url.origin().ascii_serialization() == "https://music.gdstudio.org"
            })
            .focused(false)
            .data_directory(directory)
            .incognito(false)
            .additional_browser_args(&browser_args)
            .browser_extensions_enabled(true);
            let view = super::browser_native::add_child(&window, &label, builder)?;
            if let Err(error) = super::browser_native::hide(&view) {
                let _ = view.close();
                return Err(error);
            }
            Ok(view)
        })
        .await?
    };
    let cookies = view
        .cookies_for_url(url.clone())
        .map_err(|error| error.to_string())?;
    log::info!(
        target: "browser",
        "GDStudio session path={} cf_clearance_present={}",
        url.path(),
        cookies.iter().any(|cookie| cookie.name() == "cf_clearance")
    );
    let key = format!("__nexusGdMusic{}", uuid::Uuid::new_v4().simple());
    let script = format!(
        "{}pollGdMusicResource({}, {})",
        include_str!("gd_music_resource.js"),
        serde_json::to_string(&key).map_err(|error| error.to_string())?,
        serde_json::to_string(url.as_str()).map_err(|error| error.to_string())?
    );
    tokio::time::timeout(std::time::Duration::from_secs(25), async {
        loop {
            let value = gd_music_execute_script(&view, script.clone()).await?;
            if value != "null" {
                let response: GdMusicResourceResponse =
                    serde_json::from_str(&value).map_err(|error| error.to_string())?;
                if let Some(error) = response.error.as_deref() {
                    return Err(format!("音乐网站请求失败：{error}"));
                }
                return Ok(response);
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    })
    .await
    .map_err(|_| "等待音乐网站响应超时")?
}

#[cfg(windows)]
async fn gd_music_execute_script(view: &tauri::Webview, script: String) -> Result<String, String> {
    let (send, receive) = tokio::sync::oneshot::channel();
    view.with_webview(move |platform| {
        let send = std::sync::Arc::new(std::sync::Mutex::new(Some(send)));
        let completed = send.clone();
        let result = (|| unsafe {
            let core = platform.controller().CoreWebView2()?;
            let script = windows::core::HSTRING::from(script);
            let handler = webview2_com::ExecuteScriptCompletedHandler::create(Box::new(
                move |error, value| {
                    if let Some(send) = completed.lock().unwrap().take() {
                        let _ = send.send(error.map(|_| value).map_err(|error| error.to_string()));
                    }
                    Ok(())
                },
            ));
            core.ExecuteScript(&script, &handler)
        })();
        if let Err(error) = result
            && let Some(send) = send.lock().unwrap().take()
        {
            let _ = send.send(Err(error.to_string()));
        }
    })
    .map_err(|error| error.to_string())?;
    receive.await.map_err(|error| error.to_string())?
}

fn close_browser_children(window: &tauri::Window, parent_label: &str) {
    let prefix = format!("{parent_label}-popup-");
    for (label, popup) in window.app_handle().webview_windows() {
        if label.starts_with(&prefix)
            && let Err(error) = popup.destroy()
        {
            log::warn!(target: "browser", "label={label} cascade-close failed: {error}");
        }
    }
}

pub fn close_window_popups(window: &tauri::Window) {
    BROWSER_WINDOWS.with_borrow_mut(|windows| windows.remove(window.label()));
    close_browser_children(window, &format!("{}-browser", window.label()));
    let prefix = format!("{}-browser-", window.label());
    for (label, popup) in window.app_handle().webview_windows() {
        if label.starts_with(&prefix) {
            let _ = popup.destroy();
        }
    }
}

fn browser_url(value: &str) -> Result<tauri::Url, String> {
    let url = tauri::Url::parse(value).map_err(|e| e.to_string())?;
    if !allowed_browser_url(&url) {
        return Err("不支持的网页地址".into());
    }
    Ok(url)
}

fn is_extension_url(url: &tauri::Url) -> bool {
    url.scheme() == "chrome-extension"
        && url.host_str().is_some_and(|id| {
            id.len() == 32 && id.bytes().all(|byte| (b'a'..=b'p').contains(&byte))
        })
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
}

fn allowed_browser_url(url: &tauri::Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        || (url.scheme() == "about" && url.path() == "blank" && url.query().is_none())
        || is_extension_url(url)
}

// 为身份验证流程和显式指定尺寸的弹窗保留打开者。
// 打开者可能在异步请求完成后让空白窗口导航。
fn needs_native_popup(url: &tauri::Url, explicit_window: bool) -> bool {
    !is_extension_url(url)
        && (explicit_window
            || url.as_str() == "about:blank"
            || url.path().to_ascii_lowercase().split('/').any(|part| {
                matches!(
                    part,
                    "oauth"
                        | "oauth2"
                        | "authorize"
                        | "authorization"
                        | "login"
                        | "signin"
                        | "sso"
                        | "saml"
                )
            })
            || url.query_pairs().any(|(key, _)| {
                matches!(
                    key.as_ref(),
                    "client_id" | "redirect_uri" | "response_type" | "SAMLRequest"
                )
            }))
}

fn child(window: &tauri::Window, label: &str) -> Result<tauri::Webview, String> {
    validate_label(window.label(), label)?;
    window
        .get_webview(label)
        .ok_or_else(|| "网页标签已关闭".into())
}

pub(in crate::commands) fn validate_label(owner: &str, label: &str) -> Result<(), String> {
    if !label.starts_with(&format!("{owner}-browser-")) {
        return Err("无效的网页标签".into());
    }
    Ok(())
}

fn clear_browser_state(window: &tauri::Window, label: &str) {
    browser_window(window, |state| state.forget(label));
    if let Ok(mut titles) = document_titles().lock() {
        titles.remove(label);
    }
    if let Ok(mut results) = load_results().lock() {
        results.remove(label);
    }
    #[cfg(windows)]
    super::browser_native::forget_home_audio(label);
}

#[cfg(windows)]
fn observe_editor_fullscreen_shortcut(
    view: &tauri::Webview,
    window: tauri::Window,
) -> Result<(), String> {
    use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetKeyState, VK_CONTROL, VK_F11, VK_F12, VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT,
    };

    view.with_webview(move |platform| unsafe {
        let core = match platform.controller().CoreWebView2() {
            Ok(core) => core,
            Err(error) => {
                log::warn!(target: "browser", "get shortcut webview failed: {error}");
                return;
            }
        };
        let mut token = 0;
        let handler =
            webview2_com::AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut key = 0;
                args.VirtualKey(&mut key)?;
                if key != u32::from(VK_F11) && key != u32::from(VK_F12) {
                    return Ok(());
                }
                let mut kind = Default::default();
                args.KeyEventKind(&mut kind)?;
                if kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN
                    || [VK_CONTROL, VK_MENU, VK_SHIFT, VK_LWIN, VK_RWIN]
                        .into_iter()
                        .any(|modifier| GetKeyState(i32::from(modifier)) < 0)
                {
                    return Ok(());
                }

                let mut status = Default::default();
                args.PhysicalKeyStatus(&mut status)?;
                args.SetHandled(true)?;
                if key == u32::from(VK_F12) {
                    if !status.WasKeyDown.as_bool() {
                        match crate::core::db::read_global_value("nexusdesk.browser.developerTools") {
                            Ok(Some(value)) if value == "true" => {
                                core.Settings()?.SetAreDevToolsEnabled(true)?;
                                core.OpenDevToolsWindow()?;
                            }
                            Err(error) => log::warn!(target: "browser", "read developer tools setting failed: {error}"),
                            _ => {}
                        }
                    }
                    return Ok(());
                }
                if !status.WasKeyDown.as_bool()
                    && let Err(error) =
                        window.emit_to(window.label(), "editor-fullscreen-shortcut", "F11")
                {
                    log::warn!(target: "browser", "forward fullscreen shortcut failed: {error}");
                }
                Ok(())
            }));
        if let Err(error) = platform
            .controller()
            .add_AcceleratorKeyPressed(&handler, &mut token)
        {
            log::warn!(target: "browser", "register fullscreen shortcut failed: {error}");
        }
    })
    .map_err(|error| error.to_string())
}

// WebView2 会报告 DOM 全屏，但将宿主全屏交由应用处理。
// 显式切换所属窗口并转发状态，让子视图覆盖其界面，
// 同时支持跨域视频框架发起的全屏请求。
#[cfg(target_os = "windows")]
fn observe_browser_fullscreen(view: &tauri::Webview, window: tauri::Window) -> Result<(), String> {
    let label = view.label().to_string();
    view.with_webview(move |platform| unsafe {
        let result = (|| {
            let core = platform.controller().CoreWebView2()?;
            let mut token = 0;
            core.add_ContainsFullScreenElementChanged(
                &webview2_com::ContainsFullScreenElementChangedEventHandler::create(Box::new(
                    move |sender, _| {
                        if let Some(sender) = sender {
                            let mut fullscreen = Default::default();
                            sender.ContainsFullScreenElement(&mut fullscreen)?;
                            if fullscreen.as_bool() {
                                let can_enter = browser_window(&window, |state| {
                                    state.fullscreen.is_none() && state.owns_pane(&label)
                                });
                                if !can_enter {
                                    return Ok(());
                                }
                                let Ok(previous) = trace_browser_result(
                                    &label, "read-host-fullscreen", window.is_fullscreen(),
                                ) else {
                                    return Ok(());
                                };
                                if trace_browser_result(
                                    &label, "enter-host-fullscreen", window.set_fullscreen(true),
                                ).is_err() {
                                    return Ok(());
                                }
                                browser_window(&window, |state| state.fullscreen = Some((label.clone(), previous)));
                            } else if let Err(error) = leave_fullscreen(&window, &label) {
                                log::warn!(target: "browser", "label={label} restore fullscreen failed: {error}");
                            }
                            let _ = trace_browser_result(
                                &label,
                                "emit-fullscreen",
                                window.emit_to(
                                    window.label(),
                                    &format!("browser-fullscreen-{label}"),
                                    fullscreen.as_bool(),
                                ),
                            );
                        }
                        Ok(())
                    },
                )),
                &mut token,
            )
        })();
        if let Err(error) = result {
            log::error!(target: "browser", "register fullscreen observer failed: {error}");
        }
    })
    .map_err(|error| error.to_string())
}

#[cfg(windows)]
fn leave_fullscreen(window: &tauri::Window, label: &str) -> Result<bool, String> {
    let previous = browser_window(window, |state| {
        if state
            .fullscreen
            .as_ref()
            .is_some_and(|(owner, _)| owner == label)
        {
            state.fullscreen.take().map(|(_, previous)| previous)
        } else {
            None
        }
    });
    if let Some(previous) = previous {
        trace_browser_result(
            label,
            "restore-host-fullscreen",
            window.set_fullscreen(previous),
        )?;
    }
    Ok(previous.is_some())
}

#[tauri::command]
pub async fn browser_exit_fullscreen(window: tauri::Window) -> Result<bool, String> {
    #[cfg(windows)]
    {
        on_window_thread(window, |window| {
            let owner = browser_window(&window, |state| {
                state.fullscreen.as_ref().map(|entry| entry.0.clone())
            });
            let Some(label) = owner else { return Ok(false) };
            if let Some(view) = window.get_webview(&label) {
                trace_browser_result(
                    &label,
                    "exit-page-fullscreen",
                    view.eval("if (document.fullscreenElement) void document.exitFullscreen()"),
                )?;
            } else {
                leave_fullscreen(&window, &label)?;
            }
            Ok(true)
        })
        .await
    }
    #[cfg(not(windows))]
    {
        let _ = window;
        Ok(false)
    }
}

// 导航失败时 Wry 也会报告 Finished；应呈现原生结果，
// 避免浏览器仅以深色背景作为反馈。
#[cfg(target_os = "windows")]
fn observe_browser_navigation(view: &tauri::Webview, window: tauri::Window) -> Result<(), String> {
    let label = view.label().to_string();
    view.with_webview(move |platform| unsafe {
        let result = (|| {
            let core = platform.controller().CoreWebView2()?;
            let mut token = 0;
            let latest_navigation = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
            let navigation_trace = std::sync::Arc::new(std::sync::Mutex::new(None::<(u64, std::time::Instant, String)>));
            let latest = latest_navigation.clone();
            let trace = navigation_trace.clone();
            let start_label = label.clone();
            let start_window = window.clone();
            core.add_NavigationStarting(
                &webview2_com::NavigationStartingEventHandler::create(Box::new(move |_, args| {
                    if let Some(args) = args {
                        let mut id = 0; args.NavigationId(&mut id)?;
                        latest.store(id, std::sync::atomic::Ordering::Relaxed);
                        let mut uri = windows::core::PWSTR::null();
                        args.Uri(&mut uri)?;
                        let uri = webview2_com::take_pwstr(uri);
                        let route = tauri::Url::parse(&uri).ok().map(|url| diagnostic_url(&url)).unwrap_or_default();
                        if let Ok(mut trace) = trace.lock() {
                            let started = trace.as_ref().filter(|entry| entry.0 == id).map(|entry| entry.1)
                                .unwrap_or_else(std::time::Instant::now);
                            *trace = Some((id, started, route));
                        }
                        clear_download_error(&start_window, &start_label);
                    }
                    Ok(())
                })), &mut token,
            )?;
            // 同文档路由变化（pushState、replaceState、片段和历史记录）
            // 不会触发导航或页面加载回调。
            let source_window = window.clone();
            let source_label = label.clone();
            core.add_SourceChanged(
                &webview2_com::SourceChangedEventHandler::create(Box::new(move |sender, args| {
                    if let (Some(sender), Some(args)) = (sender, args) {
                        let mut new_document = Default::default();
                        args.IsNewDocument(&mut new_document)?;
                        let new_document = new_document.as_bool();
                        let mut source = windows::core::PWSTR::null();
                        sender.Source(&mut source)?;
                        let url = webview2_com::take_pwstr(source);
                        if new_document && let Ok(mut titles) = document_titles().lock() {
                            titles.remove(&source_label);
                        }
                        let _ = trace_browser_result(&source_label, "emit-source", source_window.emit_to(
                            source_window.label(), &format!("browser-url-{source_label}"),
                            serde_json::json!({ "url": url, "newDocument": new_document }),
                        ));
                    }
                    Ok(())
                })),
                &mut token,
            )?;
            core.add_NavigationCompleted(
                &webview2_com::NavigationCompletedEventHandler::create(Box::new(move |sender, args| {
                    if let Some(args) = args {
                        let mut success = Default::default();
                        args.IsSuccess(&mut success)?;
                        let mut status = Default::default();
                        args.WebErrorStatus(&mut status)?;
                        let mut navigation = 0;
                        args.NavigationId(&mut navigation)?;
                        let detail = navigation_trace.lock().ok().and_then(|trace| trace.as_ref()
                            .filter(|entry| entry.0 == navigation).map(|entry| (entry.1.elapsed().as_millis(), entry.2.clone())))
                            .unwrap_or_default();
                        let Some(message) = navigation_message(success.as_bool(), status.0) else {
                            log::debug!(target: "browser", "label={label} navigation={navigation} canceled elapsed_ms={} url={}", detail.0, detail.1);
                            return Ok(());
                        };
                        let success = success.as_bool();
                        let status = status.0;
                        // 两个文档标题相同时，WebView2 可能不会发出标题变化事件。
                        if success
                            && latest_navigation.load(std::sync::atomic::Ordering::Relaxed) == navigation
                            && let Some(sender) = sender
                        {
                            let mut source = windows::core::PWSTR::null();
                            if sender.Source(&mut source).is_ok() {
                                let url = webview2_com::take_pwstr(source);
                                let mut title = windows::core::PWSTR::null();
                                if sender.DocumentTitle(&mut title).is_ok() {
                                    emit_browser_title(&window, &label, &url, webview2_com::take_pwstr(title));
                                }
                            }
                        }
                        let label = label.clone(); let window = window.clone();
                        let latest = latest_navigation.clone();
                        // DownloadStarting 可能紧接着 NavigationCompleted 到达。
                        // 匹配导航 ID，确保真正的重定向错误仍能显示。
                        tauri::async_runtime::spawn(async move {
                            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                            if let Err(error) = on_window_thread(window, move |window| {
                                let download = super::browser_downloads::is_download(&label, navigation);
                                let Some(view) = window.get_webview(&label).filter(|_| {
                                    !download && latest.load(std::sync::atomic::Ordering::Relaxed) == navigation
                                }) else {
                                    log::debug!(target: "browser", "label={label} navigation={navigation} ignored download={download}");
                                    return Ok(());
                                };
                                let loaded_url = if success {
                                    log::info!(target: "browser", "label={label} navigation={navigation} navigation-completed success=true status={status} elapsed_ms={} url={}", detail.0, detail.1);
                                    // 等待下载事件期间，同文档路由可能已更新。
                                    view.url().ok().map(|url| url.into())
                                } else {
                                    log::warn!(target: "browser", "label={label} navigation={navigation} navigation-completed success=false status={status} reason={} elapsed_ms={} url={}", navigation_status(status), detail.0, detail.1);
                                    None
                                };
                                emit_browser_load_result(&window, &label, BrowserLoadResult { error: message, loaded_url });
                                Ok(())
                            }).await {
                                log::debug!(target: "browser", "navigation={navigation} unable to report load result: {error}");
                            }
                        });
                    }
                    Ok(())
                })),
                &mut token,
            )
        })();
        if let Err(error) = result {
            log::error!(target: "browser", "register navigation observer failed: {error}");
        }
    }).map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn create_browser(
    window: tauri::Window,
    label: String,
    url: String,
    suppress_initial_downloads: bool,
    profile: Option<BrowserProfile>,
    automation: Option<bool>,
    focus_on_create: Option<bool>,
) -> Result<(), String> {
    let create_started = std::time::Instant::now();
    let create_label = label.clone();
    if !label.starts_with(&format!("{}-browser-", window.label())) {
        return Err("无效的网页标签".into());
    }
    let automation = automation.unwrap_or(false);
    let profile = if automation {
        BrowserProfile::Codex
    } else {
        profile.unwrap_or_default()
    };
    let directory = browser_directory(window.app_handle(), profile)?;
    #[cfg(windows)]
    let probe_directory = directory.clone();
    let owner = window.clone();
    let event = format!("browser-url-{label}");
    let app_handle = window.app_handle().clone();
    let popup_directory = directory.clone();
    let popup_owner = window.clone();
    #[cfg(target_os = "windows")]
    let (proxy_mode, browser_args) = browser_environment_options(automation);
    #[cfg(not(windows))]
    let proxy_mode = browser_proxy_mode();
    #[cfg(target_os = "windows")]
    let popup_browser_args = browser_args.clone();
    log::info!(target: "browser", "label={label} create url={} profile={} proxy_mode={proxy_mode} automation={automation} args={}", diagnostic_url(&browser_url(&url)?), directory.display(), if cfg!(windows) { "persistent-session/default-feature-overrides" } else { "default" });
    let navigation_label = label.clone();
    let load_label = label.clone();
    let title_label = label.clone();
    let target_url = browser_url(&url)?;
    // 先启动启用扩展的 WebView2，再发起 YouTube 的首次网络导航。
    let prewarm = cfg!(windows)
        && matches!(target_url.scheme(), "http" | "https")
        && target_url.host_str().is_some_and(|host| {
            matches!(host, "youtube.com" | "youtu.be") || host.ends_with(".youtube.com")
        });
    let initial_url = if prewarm {
        browser_url("about:blank")?
    } else {
        target_url.clone()
    };
    let page_load_started = std::sync::Arc::new(std::sync::Mutex::new(None::<std::time::Instant>));
    let load_clock = page_load_started.clone();
    let popup_parent_label = label.clone();
    let builder = tauri::webview::WebviewBuilder::new(&label, tauri::WebviewUrl::External(initial_url))
        .focused(focus_on_create.unwrap_or(true))
        // 让 WebView2 将文件拖拽事件交给网页，保留原生上传行为。
        .disable_drag_drop_handler()
        .initialization_script(include_str!("browser_links.js"))
        .initialization_script(include_str!("browser_gemini.js"))
        .initialization_script(include_str!("browser_video_progress.js"))
        .initialization_script(include_str!("browser_extensions.js"))
        // 在标签页和应用重启之间复用磁盘配置目录，让浏览器
        // 按照常规缓存响应头缓存 HTTP 资源。
        .data_directory(directory)
        .incognito(false)
        .on_document_title_changed(move |view, title| {
            if let Ok(url) = view.url() {
                emit_browser_title(&view.window(), &title_label, url.as_str(), title);
            }
        })
        .on_navigation(move |url| {
            if url.scheme() == "nexusdesk-tab" {
                if let Some((_, target)) = url.query_pairs().find(|(key, _)| key == "url")
                    && let Ok(target) = tauri::Url::parse(&target)
                        && matches!(target.scheme(), "http" | "https") {
                            let _ = trace_browser_result(&navigation_label, "emit-background-tab", owner.emit_to(
                                owner.label(), &format!("browser-new-tab-{navigation_label}"),
                                serde_json::json!({ "url": target.as_str(), "background": true }),
                            ));
                        }
                return false;
            }
            if url.scheme() == "nexusdesk-extension" {
                if owner.get_webview(&navigation_label)
                    .and_then(|view| view.url().ok()).is_some_and(|current| current.scheme() == "https" && matches!(current.host_str(), Some("chromewebstore.google.com" | "microsoftedge.microsoft.com")))
                    && let Some((_, source)) = url.query_pairs().find(|(key, _)| key == "source") {
                        // 仅允许商店详情链接通过此页面桥接。
                        if tauri::Url::parse(&source).is_ok_and(|source| source.scheme() == "https" && match source.host_str() {
                            Some("chromewebstore.google.com") => source.path().starts_with("/detail/"),
                            Some("microsoftedge.microsoft.com") => source.path().starts_with("/addons/detail/"),
                            _ => false,
                        }) {
                            let window = owner.clone(); let label = navigation_label.clone(); let source = source.into_owned();
                            tauri::async_runtime::spawn(async move {
                                let _ = super::browser_extensions::browser_install_extension(window, label, source).await;
                            });
                        }
                    }
                return false;
            }
            if super::browser_passwords::password_navigation(owner.get_webview(&navigation_label), url) { return false; }
            log::debug!(target: "browser", "label={navigation_label} navigation url={} allowed={}", diagnostic_url(url), allowed_browser_url(url));
            if !allowed_browser_url(url) { return false; }
            let _ = trace_browser_result(&navigation_label, "emit-navigation", owner.emit_to(owner.label(), &event, url.as_str()));
            true
        })
        .on_page_load(move |view, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                if let Ok(mut started) = load_clock.lock() { *started = Some(std::time::Instant::now()); }
                clear_download_error(&view.window(), &load_label);
            }
            let load_elapsed_ms = if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                page_load_started.lock().ok().and_then(|mut started| started.take()).map(|started| started.elapsed().as_millis())
            } else { None };
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                // Google 可能替换路由，而不再触发导航回调。
                let _ = view.emit_to(view.window().label(), &format!("browser-url-{load_label}"), payload.url().as_str());
                let _ = view.emit_to(view.window().label(), &format!("browser-document-ready-{load_label}"), ());
                #[cfg(not(windows))]
                emit_browser_load_result(&view.window(), &load_label, BrowserLoadResult {
                    error: String::new(), loaded_url: Some(payload.url().as_str().into()),
                });
                super::browser_passwords::fill(&view, payload.url());
            }
                log::debug!(target: "browser", "label={load_label} page-load event={:?} elapsed_ms={load_elapsed_ms:?} url={}", payload.event(), diagnostic_url(payload.url()));
        })
        .on_new_window(move |url, features| {
            if validate_browser_session(popup_owner.label(), &popup_parent_label).is_err()
                || CLOSING_BROWSERS.with_borrow(|pending| pending.contains(&popup_parent_label))
            {
                return tauri::webview::NewWindowResponse::Deny;
            }
            log::debug!(target: "browser", "label={popup_parent_label} popup-request url={} allowed={}", diagnostic_url(&url), allowed_browser_url(&url));
            if !allowed_browser_url(&url) {
                return tauri::webview::NewWindowResponse::Deny;
            }
            if !needs_native_popup(&url, features.size().is_some() || features.position().is_some()) {
                let _ = trace_browser_result(&label, "emit-new-tab", popup_owner.emit_to(
                    popup_owner.label(), &format!("browser-new-tab-{popup_parent_label}"), url.as_str(),
                ));
                return tauri::webview::NewWindowResponse::Deny;
            }
            let popup_label = format!(
                "{}-popup-{}",
                popup_parent_label,
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|value| value.as_nanos())
                    .unwrap_or_default()
            );
            let builder = tauri::WebviewWindowBuilder::new(
                &app_handle,
                popup_label.clone(),
                // 返回 NewWindowResponse 时，WebView2 会提供请求的 URL。
                // 此处导航会在观察器建立之前触发竞争下载，
                // 对于小文件或可缓存文件尤其如此。
                tauri::WebviewUrl::External(tauri::Url::parse("about:blank").unwrap()),
            )
            .window_features(features)
            .background_color(browser_background(&popup_owner))
            .disable_drag_drop_handler()
            .data_directory(popup_directory.clone())
            .incognito(false)
            .on_navigation({
                let label = popup_label.clone();
                let app = app_handle.clone();
                move |url| {
                    if super::browser_passwords::password_navigation(app.get_webview(&label), url) { return false; }
                    log::debug!(target: "browser", "label={label} popup-navigation url={}", diagnostic_url(url));
                    true
                }
            })
            .on_page_load({
                let label = popup_label.clone();
                move |view, payload| {
                    if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished)
                        && let Some(webview) = view.app_handle().get_webview(view.label()) {
                            super::browser_passwords::fill(&webview, payload.url());
                        }
                    log::debug!(target: "browser", "label={label} popup-page-load event={:?} url={}", payload.event(), diagnostic_url(payload.url()));
                }
            })
            .title("网页授权");
            #[cfg(target_os = "windows")]
            let builder = builder.theme(popup_owner.theme().ok()).additional_browser_args(&popup_browser_args).browser_extensions_enabled(true);
            match builder.build() {
                Ok(window) => {
                    #[cfg(windows)]
                    if let Some(view) = app_handle.get_webview(&popup_label)
                        && let Err(error) = super::browser_native::observe_popup_close(&view, view.window())
                    {
                        log::error!(target: "browser", "label={popup_label} popup-close observer failed: {error}");
                        let _ = window.destroy();
                        return tauri::webview::NewWindowResponse::Deny;
                    }
                    #[cfg(windows)]
                    if let Some(view) = app_handle.get_webview(&popup_label) {
                        let _ = super::browser_downloads::observe(&view, popup_owner.clone(), popup_parent_label.clone(), suppress_initial_downloads);
                    }
                    log::info!(target: "browser", "label={popup_label} popup-created parent={label}");
                    let event_label = popup_label;
                    let parent_window = popup_owner.clone();
                    window.on_window_event(move |event| {
                        if matches!(event, tauri::WindowEvent::Destroyed) {
                            close_browser_children(&parent_window, &event_label);
                        }
                        log::debug!(target: "browser", "label={event_label} popup-window event={event:?}");
                    });
                    tauri::webview::NewWindowResponse::Create { window }
                },
                Err(error) => {
                    log::error!(target: "browser", "label={popup_label} popup-create failed: {error}");
                    tauri::webview::NewWindowResponse::Deny
                },
            }
        });
    #[cfg(target_os = "windows")]
    let builder = builder
        .additional_browser_args(&browser_args)
        .browser_extensions_enabled(true);
    // COM 创建期间可能处理窗口消息。第二次创建必须等第一次注册或回滚完成。
    let _creation = CREATION.lock().await;
    let created_view = on_window_thread(window.clone(), move |window| {
        validate_browser_session(window.label(), &create_label)?;
        let builder = builder.background_color(browser_background(&window));
        #[cfg(windows)]
        let view = trace_browser_result(
            &create_label,
            "add-child",
            super::browser_native::add_child(&window, &create_label, builder),
        )?;
        #[cfg(not(windows))]
        let view = trace_browser_result(&create_label, "add-child", window.add_child(
            builder, tauri::PhysicalPosition::new(-32, -32), tauri::PhysicalSize::new(1, 1),
        ))?;
        let setup = (|| {
            #[cfg(windows)]
            {
                trace_browser_result(view.label(), "initial-hide", super::browser_native::hide(&view))?;
                observe_editor_fullscreen_shortcut(&view, window.clone())?;
                observe_browser_fullscreen(&view, window.clone())?;
                observe_browser_navigation(&view, window.clone())?;
                super::browser_downloads::observe(
                    &view, window.clone(), view.label().into(), suppress_initial_downloads,
                )?;
                if let Err(error) = install_browser_blackhole(&view) {
                    log::warn!(target: "browser", "optional resource filter failed: {error}");
                }
            }
            #[cfg(not(windows))]
            trace_browser_result(view.label(), "initial-hide", view.hide())?;
            Ok::<_, String>(())
        })();
        if let Err(error) = setup {
            let _ = close_browser(&window, &create_label);
            return Err(error);
        }
        log::info!(target: "browser", "label={} child-created elapsed_ms={} visible=false", view.label(), create_started.elapsed().as_millis());
        Ok(view)
    }).await?;
    drop(_creation);
    if prewarm {
        #[cfg(windows)]
        wait_for_adguard(&window, &created_view, probe_directory, browser_args).await;
        let navigation_label = created_view.label().to_owned();
        on_window_thread(window, move |window| {
            validate_browser_session(window.label(), &navigation_label)?;
            let view = child(&window, &navigation_label)?;
            if let Err(error) =
                trace_browser_result(view.label(), "initial-navigate", view.navigate(target_url))
            {
                let _ = close_browser(&window, &navigation_label);
                return Err(error);
            }
            Ok(())
        })
        .await?;
    }
    Ok(())
}

#[cfg(windows)]
async fn wait_for_adguard(
    window: &tauri::Window,
    view: &tauri::Webview,
    directory: std::path::PathBuf,
    browser_args: String,
) {
    let started = std::time::Instant::now();
    let probe_label = format!("{}-adguard-{}", view.label(), uuid::Uuid::new_v4());
    let label = probe_label.clone();
    let owner = window.clone();
    let source_label = view.label().to_owned();
    let result = tokio::time::timeout(Duration::from_secs(10), async {
        let Some(page) =
            super::browser_extensions::adguard_probe_page(owner.clone(), source_label.clone())
                .await?
        else {
            return Ok::<_, String>("not-enabled");
        };
        let page_url = browser_url(&page)?;
        let expected_page = page_url.clone();
        let (sender, receiver) = tokio::sync::oneshot::channel();
        let sender = std::sync::Mutex::new(Some(sender));
        let signal = format!("nexusdesk-adguard://ready/{}", uuid::Uuid::new_v4());
        let script = include_str!("browser_adguard_probe.js").replace(
            "'__READY_URL__'",
            &serde_json::to_string(&signal).map_err(|e| e.to_string())?,
        );
        let builder = tauri::webview::WebviewBuilder::new(
            &label,
            tauri::WebviewUrl::External(browser_url("about:blank")?),
        )
        .focused(false)
        .disable_drag_drop_handler()
        .data_directory(directory)
        .incognito(false)
        .additional_browser_args(&browser_args)
        .browser_extensions_enabled(true)
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .on_navigation(move |url| {
            if url.as_str() == signal {
                if let Some(sender) = sender.lock().unwrap().take() {
                    let _ = sender.send(());
                }
                return false;
            }
            url == &expected_page || url.as_str() == "about:blank"
        })
        .on_page_load(move |view, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished)
                && payload.url() == &page_url
                && let Err(error) = view.eval(&script)
            {
                log::warn!(target: "browser", "AdGuard probe script failed: {error}");
            }
        });
        // 创建操作由 UI 线程串行处理，等待消息期间不持有创建锁。
        let _creation = CREATION.lock().await;
        on_window_thread(owner.clone(), move |window| {
            validate_browser_session(window.label(), &source_label)?;
            child(&window, &source_label)?;
            let probe = super::browser_native::add_child(&window, &label, builder)?;
            if let Err(error) = super::browser_native::hide(&probe).and_then(|()| {
                probe
                    .navigate(browser_url(&page)?)
                    .map_err(|e| e.to_string())
            }) {
                let _ = probe.close();
                return Err(error);
            }
            Ok(())
        })
        .await?;
        drop(_creation);
        receiver
            .await
            .map_err(|_| "AdGuard 探测回调已关闭".to_string())?;
        Ok("ready")
    })
    .await;
    // 包括超时及导航失败在内，所有退出路径都关闭临时视图。
    let cleanup = on_window_thread(window.clone(), move |window| {
        if let Some(probe) = window.get_webview(&probe_label) {
            probe.close().map_err(|e| e.to_string())?;
        }
        Ok(())
    })
    .await;
    log::info!(target: "browser", "label={} adguard-probe result={result:?} cleanup={cleanup:?} elapsed_ms={}", view.label(), started.elapsed().as_millis());
}

// 缩小原生过滤范围，避免每张图片或脚本都触发 COM 往返调用；不要
// 阻止文档、身份验证、通用 CDN 主机或应用 API。
#[cfg(target_os = "windows")]
fn install_browser_blackhole(view: &tauri::Webview) -> Result<(), String> {
    view.with_webview(|platform| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::*;
        let result: windows::core::Result<()> = (|| {
            let core = platform.controller().CoreWebView2()?;
            let environment = platform.environment();
            let mut token = 0;
            core.add_WebResourceRequested(
                &webview2_com::WebResourceRequestedEventHandler::create(Box::new(
                    move |_, args| {
                        if let Some(args) = args {
                            let mut context = COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL;
                            args.ResourceContext(&mut context)?;
                            if context == COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT {
                                return Ok(());
                            }
                            let request = args.Request()?;
                            let mut uri = windows::core::PWSTR::null();
                            request.Uri(&mut uri)?;
                            let uri = webview2_com::take_pwstr(uri);
                            if let Ok(url) = tauri::Url::parse(&uri)
                                && matches!(
                                    url.host_str(),
                                    Some(
                                        "www.google-analytics.com"
                                            | "www.googletagmanager.com"
                                            | "hm.baidu.com"
                                    )
                                )
                            {
                                let response = environment.CreateWebResourceResponse(
                                    None::<&windows::Win32::System::Com::IStream>,
                                    204,
                                    windows::core::w!("No Content"),
                                    windows::core::w!("Cache-Control: no-store\r\n"),
                                )?;
                                args.SetResponse(&response)?;
                            }
                        }
                        Ok(())
                    },
                )),
                &mut token,
            )?;
            for pattern in [
                "https://www.google-analytics.com/*",
                "https://www.googletagmanager.com/*",
                "https://hm.baidu.com/*",
            ] {
                let pattern = windows::core::HSTRING::from(pattern);
                core.AddWebResourceRequestedFilter(
                    &pattern,
                    COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                )?;
            }
            Ok(())
        })();
        if let Err(error) = result {
            log::warn!(target: "browser", "resource filter unavailable: {error}");
        }
    })
    .map_err(|error| error.to_string())
}

fn hide_browser(window: &tauri::Window, view: &tauri::Webview) -> Result<(), String> {
    let label = view.label();
    #[cfg(windows)]
    {
        let hidden = trace_browser_result(label, "hide", super::browser_native::hide(view));
        let restored = leave_fullscreen(window, label);
        if matches!(restored, Ok(true)) {
            let _ = view.eval(
                "if (document.fullscreenElement) void document.exitFullscreen().catch(() => {})",
            );
            let _ = window.emit_to(
                window.label(),
                &format!("browser-fullscreen-{label}"),
                false,
            );
        }
        hidden.and(restored.map(|_| ()))
    }
    #[cfg(not(windows))]
    {
        let _ = window;
        trace_browser_result(label, "hide", view.hide())
    }
}

fn try_close_browser(window: &tauri::Window, label: &str) -> Result<(), String> {
    let started = std::time::Instant::now();
    let result = if let Some(view) = window.get_webview(label) {
        let _ = hide_browser(window, &view);
        trace_browser_result(label, "close", view.close())
    } else {
        Ok(())
    };
    close_browser_children(window, label);
    let still_registered = window.get_webview(label).is_some();
    log::info!(target: "memory", "label={label} close-completed success={} elapsed_ms={} still_registered={still_registered}", result.is_ok(), started.elapsed().as_millis());
    if still_registered {
        return result.and(Err("浏览器视图尚未注销".into()));
    }
    clear_browser_state(window, label);
    CLOSING_BROWSERS.with_borrow_mut(|pending| pending.remove(label));
    Ok(())
}

fn close_browser(window: &tauri::Window, label: &str) -> Result<(), String> {
    if !CLOSING_BROWSERS.with_borrow_mut(|pending| pending.insert(label.to_owned())) {
        return Ok(());
    }
    log::info!(target: "memory", "label={label} close-request");
    let result = try_close_browser(window, label);
    if result.is_err() {
        let window = window.clone();
        let label = label.to_owned();
        tauri::async_runtime::spawn(async move {
            let mut delay = Duration::from_secs(1);
            loop {
                tokio::time::sleep(delay).await;
                let retry_label = label.clone();
                match on_window_thread(window.clone(), move |window| {
                    Ok(try_close_browser(&window, &retry_label))
                })
                .await
                {
                    Ok(Ok(())) => break,
                    Ok(Err(error)) => {
                        log::warn!(target: "memory", "label={label} close-retry failed: {error}");
                    }
                    Err(error) => {
                        log::debug!(target: "memory", "label={label} close-retry dispatch failed: {error}");
                        break;
                    }
                }
                delay = (delay * 2).min(Duration::from_secs(30));
            }
        });
    }
    result
}

#[tauri::command]
#[expect(
    clippy::too_many_arguments,
    reason = "保留 Tauri 命令参数协议，避免改变前端布局调用"
)]
pub async fn browser_layout(
    window: tauri::Window,
    label: String,
    pane: BrowserPane,
    revision: u64,
    active: bool,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
    reason: Option<String>,
    document_hidden: Option<bool>,
) -> Result<(), String> {
    validate_label(window.label(), &label)?;
    on_window_thread(window, move |window| {
        validate_browser_session(window.label(), &label)?;
        if CLOSING_BROWSERS.with_borrow(|pending| pending.contains(&label)) {
            return Ok(());
        }
        let Some(view) = window.get_webview(&label) else {
            return Ok(());
        };
        let visible = visible && active && width > 0. && height > 0.
            && [x, y, width, height].into_iter().all(f64::is_finite);
        let LayoutChange::Apply { hide_previous } = browser_window(&window, |state| {
            state.layout(pane, &label, revision, active, visible)
        }) else {
            return Ok(());
        };
        if let Some(previous) = hide_previous
            && let Some(old) = window.get_webview(&previous)
            && let Err(error) = hide_browser(&window, &old) {
                // 原生隐藏失败时销毁旧视图，避免它继续截获鼠标。
                close_browser(&window, &previous)?;
                log::warn!(target: "browser", "label={previous} closed after failed hide: {error}");
            }
        log::debug!(target: "browser", "label={label} layout revision={revision} x={x} y={y} width={width} height={height} visible={visible} reason={} document-hidden={document_hidden:?}", reason.as_deref().unwrap_or("unspecified"));
        #[cfg(windows)]
        if !visible && reason.as_deref() == Some("navigation-home") {
            trace_browser_result(&label, "mute-on-home", super::browser_native::set_home_audio_hidden(&view, true))?;
        }
        if visible {
            let bounds = tauri::Rect {
                position: tauri::LogicalPosition::new(x, y).into(),
                size: tauri::LogicalSize::new(width, height).into(),
            };
            #[cfg(windows)]
            let result = (|| {
                let fullscreen = browser_window(&window, |state| state.fullscreen.as_ref().is_some_and(|(owner, _)| owner == &label));
                let bounds = if fullscreen {
                    tauri::Rect {
                        position: tauri::PhysicalPosition::new(0, 0).into(),
                        size: window.inner_size().map_err(|error| error.to_string())?.into(),
                    }
                } else {
                    bounds
                };
                let scale = window.scale_factor().map_err(|error| error.to_string())?;
                trace_browser_result(&label, "show", super::browser_native::show_with_audio_restore(
                    &view, bounds, scale, fullscreen,
                    || super::browser_native::set_home_audio_hidden(&view, false),
                ))
            })();
            #[cfg(not(windows))]
            let result = trace_browser_result(&label, "set-bounds", view.set_bounds(bounds))
                .and_then(|()| trace_browser_result(&label, "show", view.show()));
            if result.is_err() {
                let _ = hide_browser(&window, &view);
            }
            result
        } else if let Err(error) = hide_browser(&window, &view) {
            close_browser(&window, &label)?;
            Err(error)
        } else {
            Ok(())
        }
    }).await
}

#[tauri::command]
pub async fn browser_action(
    window: tauri::Window,
    label: String,
    action: String,
    url: Option<String>,
) -> Result<(), String> {
    validate_label(window.label(), &label)?;
    if matches!(action.as_str(), "suspend" | "resume") {
        return on_window_thread(window, move |window| {
            #[cfg(windows)]
            {
                let view = window.get_webview(&label);
                if action == "resume" {
                    let view = view.ok_or("浏览器视图已关闭")?;
                    super::browser_native::resume(&view)?;
                } else if let Some(view) = view
                    && !window
                        .state::<crate::commands::android::android_tab_audio::TabAudioState>()
                        .is_source(&label)
                {
                    super::browser_native::try_suspend(&view)?;
                }
            }
            Ok(())
        })
        .await;
    }
    if action == "close" {
        return on_window_thread(window, move |window| close_browser(&window, &label)).await;
    }
    log::debug!(target: "browser", "label={label} action={action} url={}", url.as_deref().and_then(|value| tauri::Url::parse(value).ok()).map(|url| diagnostic_url(&url)).unwrap_or_default());
    let view = trace_browser_result(&label, "action-lookup", child(&window, &label))?;
    #[cfg(target_os = "windows")]
    if matches!(action.as_str(), "navigate" | "reload") {
        // 开始另一次加载前，停止待处理的退出登录或重定向请求。
        view.with_webview(|platform| unsafe {
            if let Ok(core) = platform.controller().CoreWebView2() {
                let _ = core.Stop();
            }
        })
        .map_err(|error| error.to_string())?;
    }
    let result = match action.as_str() {
        "navigate" => view.navigate(browser_url(url.as_deref().unwrap_or(""))?),
        "sync" => {
            let url = view.url().map_err(|e| e.to_string())?;
            super::browser_passwords::fill(&view, &url);
            window
                .emit_to(
                    window.label(),
                    &format!("browser-url-{label}"),
                    url.as_str(),
                )
                .map_err(|e| e.to_string())?;
            let cached_title = document_titles()
                .lock()
                .ok()
                .and_then(|titles| titles.get(&label).cloned());
            if let Some(title) = cached_title {
                window
                    .emit_to(
                        window.label(),
                        &format!("browser-title-{label}"),
                        serde_json::json!({ "url": url.as_str(), "title": title }),
                    )
                    .map_err(|e| e.to_string())?;
            }
            let cached_result = load_results()
                .lock()
                .ok()
                .and_then(|results| results.get(&label).cloned());
            if let Some(mut result) = cached_result {
                if result.loaded_url.is_some() {
                    result.loaded_url = Some(url.as_str().into());
                }
                window
                    .emit_to(
                        window.label(),
                        &format!("browser-load-result-{label}"),
                        result,
                    )
                    .map_err(|e| e.to_string())?;
            }
            Ok(())
        }
        "focus-host" => window
            .get_webview(window.label())
            .ok_or_else(|| "Host webview unavailable".to_string())?
            .set_focus(),
        "back" => view.eval("history.back()"),
        "forward" => view.eval("history.forward()"),
        "reload" => view.reload(),
        "autofill" => {
            super::browser_passwords::fill(&view, &view.url().map_err(|e| e.to_string())?);
            Ok(())
        }
        _ => return Err("未知浏览器操作".into()),
    };
    trace_browser_result(&label, &action, result)
}

#[tauri::command]
pub async fn browser_history(
    window: tauri::Window,
    label: String,
) -> Result<BrowserHistory, String> {
    let view = child(&window, &label)?;
    #[cfg(target_os = "windows")]
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        view.with_webview(move |platform| unsafe {
            let result = (|| {
                let core = platform.controller().CoreWebView2()?;
                let mut back = Default::default();
                let mut forward = Default::default();
                core.CanGoBack(&mut back)?;
                core.CanGoForward(&mut forward)?;
                Ok::<BrowserHistory, windows::core::Error>(BrowserHistory {
                    back: back.as_bool(),
                    forward: forward.as_bool(),
                })
            })();
            let _ = tx.send(result.map_err(|error| error.to_string()));
        })
        .map_err(|error| error.to_string())?;
        rx.await.map_err(|error| error.to_string())?
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = view;
        Ok(BrowserHistory::default())
    }
}

#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserHistory {
    back: bool,
    forward: bool,
}
