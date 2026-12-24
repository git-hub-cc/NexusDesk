use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager};

const MENU_LABEL: &str = "nexusdesk-native-menu";

#[derive(Clone)]
struct MenuSession {
    owner: String,
    request: String,
    width: f64,
    scale: f64,
    passive: bool,
    #[cfg(windows)]
    opened_at: u32,
}

type MenuSessionState = Arc<Mutex<Option<MenuSession>>>;

fn dismiss_owner_menu(app: &tauri::AppHandle, owner: &str, request: Option<&str>) {
    let state = app.state::<MenuSessionState>();
    let current = {
        let Ok(mut session) = state.lock() else {
            return;
        };
        if session.as_ref().is_some_and(|session| {
            session.owner == owner && request.is_none_or(|request| session.request == request)
        }) {
            session.take()
        } else {
            None
        }
    };
    if let Some(current) = current {
        if let Some(popup) = app.get_webview_window(MENU_LABEL) {
            let _ = hide_menu_window(&popup);
        }
        let _ = app.emit_to(&current.owner, "native-menu-closed", &current.request);
    }
}

#[tauri::command]
pub fn native_menu_close(window: tauri::Window, request: Option<String>) {
    dismiss_owner_menu(window.app_handle(), window.label(), request.as_deref());
}

#[cfg(target_os = "windows")]
fn disable_window_transitions(window: &tauri::WebviewWindow) {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    #[link(name = "dwmapi")]
    unsafe extern "system" {
        fn DwmSetWindowAttribute(
            hwnd: *mut std::ffi::c_void,
            attribute: u32,
            value: *const std::ffi::c_void,
            size: u32,
        ) -> i32;
    }
    if let Ok(handle) = window.window_handle()
        && let RawWindowHandle::Win32(handle) = handle.as_raw()
    {
        const DWMWA_TRANSITIONS_FORCEDISABLED: u32 = 3;
        let disabled: i32 = 1;
        unsafe {
            DwmSetWindowAttribute(
                handle.hwnd.get() as *mut std::ffi::c_void,
                DWMWA_TRANSITIONS_FORCEDISABLED,
                &disabled as *const i32 as *const std::ffi::c_void,
                std::mem::size_of_val(&disabled) as u32,
            );
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn disable_window_transitions(_: &tauri::WebviewWindow) {}

// Tauri/tao 的常规 show() 在窗口创建后使用 SW_SHOW，
// 即使构建时设置了 focused(false)，也会激活建议弹窗，
// 导致地址框失焦、弹窗关闭，并可能再次聚焦并打开弹窗。
#[cfg(target_os = "windows")]
fn set_passive_menu_visible(popup: &tauri::WebviewWindow, visible: bool) -> Result<(), String> {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    #[link(name = "user32")]
    unsafe extern "system" {
        fn ShowWindowAsync(hwnd: *mut std::ffi::c_void, command: i32) -> i32;
    }
    let handle = popup.window_handle().map_err(|error| error.to_string())?;
    let RawWindowHandle::Win32(handle) = handle.as_raw() else {
        return Err("Expected a Win32 popup".into());
    };
    const SW_SHOWNOACTIVATE: i32 = 4;
    const SW_HIDE: i32 = 0;
    let command = if visible { SW_SHOWNOACTIVATE } else { SW_HIDE };
    // 返回值表示此前是否可见，而非操作是否成功；
    // 打开此前隐藏的建议窗口时，返回零符合预期。
    unsafe {
        ShowWindowAsync(handle.hwnd.get() as *mut std::ffi::c_void, command);
    }
    Ok(())
}

#[cfg(not(target_os = "windows"))]
fn set_passive_menu_visible(popup: &tauri::WebviewWindow, visible: bool) -> Result<(), String> {
    (if visible { popup.show() } else { popup.hide() }).map_err(|error| error.to_string())
}

fn hide_menu_window(popup: &tauri::WebviewWindow) -> Result<(), String> {
    // 对普通菜单同步 tao 的可见状态，同时隐藏
    // 直接显示且未激活的被动窗口。
    popup.hide().map_err(|error| error.to_string())?;
    set_passive_menu_visible(popup, false)
}

#[cfg(target_os = "windows")]
fn watch_application_focus(app: &tauri::AppHandle) {
    use windows_sys::Win32::{
        Foundation::HWND,
        UI::{
            Accessibility::{HWINEVENTHOOK, SetWinEventHook},
            WindowsAndMessaging::{
                EVENT_SYSTEM_FOREGROUND, GetForegroundWindow, GetWindowThreadProcessId,
                WINEVENT_OUTOFCONTEXT, WINEVENT_SKIPOWNPROCESS,
            },
        },
    };
    static APP: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();
    unsafe extern "system" fn foreground_changed(
        _: HWINEVENTHOOK,
        _: u32,
        hwnd: HWND,
        _: i32,
        _: i32,
        _: u32,
        event_time: u32,
    ) {
        let Some(app) = APP.get() else { return };
        // 延迟派发的 WinEvent 可能已被另一次窗口切换取代。
        if hwnd.is_null() || unsafe { GetForegroundWindow() } != hwnd {
            return;
        }
        let mut process = 0;
        unsafe { GetWindowThreadProcessId(hwnd, &mut process) };
        if process == 0 || process == std::process::id() {
            return;
        }
        let state = app.state::<MenuSessionState>();
        let current = state.lock().ok().and_then(|session| session.clone());
        if let Some(current) = current
            && event_time.wrapping_sub(current.opened_at) < i32::MAX as u32
        {
            dismiss_owner_menu(app, &current.owner, Some(&current.request));
        }
    }
    if APP.set(app.clone()).is_err() {
        return;
    }
    // 由应用主线程的消息循环分发，随进程退出解除。
    let hook = unsafe {
        SetWinEventHook(
            EVENT_SYSTEM_FOREGROUND,
            EVENT_SYSTEM_FOREGROUND,
            std::ptr::null_mut(),
            Some(foreground_changed),
            0,
            0,
            WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
        )
    };
    if hook.is_null() {
        log::warn!(
            "Cannot watch native menu foreground: {}",
            std::io::Error::last_os_error()
        );
    }
}

fn create_menu_window(app: &tauri::AppHandle, session: MenuSessionState) -> tauri::Result<()> {
    let events = session.clone();
    let navigation_app = app.clone();
    let popup = tauri::WebviewWindowBuilder::new(
        app,
        MENU_LABEL,
        tauri::WebviewUrl::App("src/native-menu.html".into()),
    )
    .title("NexusDesk menu")
    .data_directory(crate::profiles::app_webview_directory(
        &crate::profiles::data_directory(app),
    ))
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .shadow(false)
    .visible(false)
    .focused(false)
    .initialization_script("window.__setMenu = (...args) => { window.__pendingMenu = args; };")
    .on_navigation(move |url| {
        let app = &navigation_app;
        if url.scheme() != "nexusdesk-menu" {
            return url.scheme() == "tauri" || url.scheme() == "http" || url.scheme() == "https";
        }
        let current = events.lock().ok().and_then(|state| state.clone());
        if let Some(current) = current {
            let request = url
                .query_pairs()
                .find(|(key, _)| key == "request")
                .map(|(_, value)| value.into_owned());
            if request.as_deref() != Some(current.request.as_str()) {
                return false;
            }
            if matches!(url.host_str(), Some("resize" | "ready")) {
                // 地址建议在打开前由所属窗口测量。
                // 根据此 WebView 的内容调整尺寸会形成视口与观察器之间的
                // 反馈循环，尤其在非整数显示缩放比例下。
                if current.passive {
                    if url.host_str() == Some("ready")
                        && let Some(popup) = app.get_webview_window(MENU_LABEL)
                        && !popup.is_visible().unwrap_or(false)
                        && let Err(error) = set_passive_menu_visible(&popup, true)
                    {
                        log::error!("Cannot show browser suggestions: {error}");
                    }
                    return false;
                }
                if let Ok(height) = url.path().trim_start_matches('/').parse::<f64>()
                    && let Some(popup) = app.get_webview_window(MENU_LABEL)
                {
                    let mut height = height.clamp(10.0, 600.0) * current.scale;
                    if let (Ok(position), Ok(Some(monitor))) =
                        (popup.outer_position(), popup.current_monitor())
                    {
                        let area = monitor.work_area();
                        height = height.min(area.size.height as f64);
                        let y = (position.y as f64)
                            .min(area.position.y as f64 + area.size.height as f64 - height)
                            .max(area.position.y as f64);
                        if position.y != y as i32 {
                            let _ = popup
                                .set_position(tauri::PhysicalPosition::new(position.x, y as i32));
                        }
                    }
                    let size = tauri::PhysicalSize::new(current.width as u32, height.ceil() as u32);
                    if popup.inner_size().ok() != Some(size) {
                        let _ = popup.set_size(size);
                    }
                    if url.host_str() == Some("ready") {
                        if !popup.is_visible().unwrap_or(false) {
                            let _ = popup.show();
                        }
                        if !current.passive {
                            let _ = popup.set_focus();
                        }
                    }
                }
                return false;
            }
            let id = url.path().trim_start_matches('/');
            let value = url
                .query_pairs()
                .find(|(key, _)| key == "value")
                .map(|(_, value)| value.into_owned());
            let _ = app.emit_to(
                &current.owner,
                "native-menu-action",
                serde_json::json!({"request": current.request, "id": id, "value": value}),
            );
            // 删除操作更新现有建议会话，不隐藏
            // 其窗口，也不移除所属窗口的操作监听器。
            if current.passive && id == "browser-history-remove" {
                return false;
            }
            if let Ok(mut state) = events.lock() {
                *state = None;
            }
            if let Some(popup) = app.get_webview_window(MENU_LABEL) {
                let _ = hide_menu_window(&popup);
            }
            let _ = app.emit_to(&current.owner, "native-menu-closed", &current.request);
        }
        false
    })
    .build()?;
    disable_window_transitions(&popup);
    let focus_session = session;
    let dismiss = popup.clone();
    popup.on_window_event(move |event| {
        let popup = &dismiss;
        if matches!(event, tauri::WindowEvent::Focused(false)) {
            let current = focus_session.lock().ok().and_then(|state| state.clone());
            if let Some(current) = current.filter(|session| !session.passive) {
                if let Ok(mut state) = focus_session.lock() {
                    *state = None;
                }
                let _ = hide_menu_window(popup);
                let _ = popup.emit_to(&current.owner, "native-menu-closed", &current.request);
            }
        }
    });
    Ok(())
}

pub fn warmup(app: &tauri::AppHandle) -> tauri::Result<()> {
    let session: MenuSessionState = Arc::new(Mutex::new(None));
    app.manage(session.clone());
    create_menu_window(app, session.clone())?;
    #[cfg(target_os = "windows")]
    watch_application_focus(app);
    // 最后一个所属窗口关闭后，隐藏的工具窗口不应阻止进程退出。
    for (label, window) in app.webview_windows() {
        if label == MENU_LABEL {
            continue;
        }
        let app = app.clone();
        window.on_window_event(move |event| {
            if matches!(
                event,
                tauri::WindowEvent::Moved(_)
                    | tauri::WindowEvent::Resized(_)
                    | tauri::WindowEvent::Destroyed
            ) {
                dismiss_owner_menu(&app, &label, None);
            }
        });
    }
    Ok(())
}

#[tauri::command]
#[expect(
    clippy::too_many_arguments,
    reason = "保留 Tauri 命令参数协议，避免改变前端菜单调用"
)]
pub async fn native_menu_open(
    window: tauri::Window,
    request: String,
    html: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    passive: Option<bool>,
) -> Result<(), String> {
    let app = window.app_handle();
    let popup = app
        .get_webview_window(MENU_LABEL)
        .ok_or("Menu window is not initialized")?;
    let session = app.state::<MenuSessionState>().inner().clone();
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let passive = passive.unwrap_or(false);
    let updating = session
        .lock()
        .map_err(|e| e.to_string())?
        .as_ref()
        .is_some_and(|current| current.request == request);
    if !updating {
        hide_menu_window(&popup)?;
        popup.set_focusable(!passive).map_err(|e| e.to_string())?;
    }
    if let Some(previous) = session.lock().map_err(|e| e.to_string())?.take()
        && previous.request != request
    {
        let _ = app.emit_to(&previous.owner, "native-menu-closed", &previous.request);
    }
    *session.lock().map_err(|e| e.to_string())? = Some(MenuSession {
        owner: window.label().into(),
        request: request.clone(),
        width,
        scale,
        passive,
        #[cfg(windows)]
        opened_at: unsafe { windows_sys::Win32::System::SystemInformation::GetTickCount() },
    });
    let monitor = app.monitor_from_point(x, y).map_err(|e| e.to_string())?;
    let mut px = x;
    let mut py = y;
    let mut physical_height = height.clamp(10.0, 600.0) * scale;
    if let Some(monitor) = monitor {
        let area = monitor.work_area();
        physical_height = physical_height.min(area.size.height as f64);
        px = px
            .min(area.position.x as f64 + area.size.width as f64 - width)
            .max(area.position.x as f64);
        py = py
            .min(area.position.y as f64 + area.size.height as f64 - physical_height)
            .max(area.position.y as f64);
    }
    let payload = serde_json::to_string(&html).map_err(|e| e.to_string())?;
    let size = tauri::PhysicalSize::new(width as u32, physical_height.ceil() as u32);
    if popup.inner_size().ok() != Some(size) {
        popup.set_size(size).map_err(|e| e.to_string())?;
    }
    let position = tauri::PhysicalPosition::new(px as i32, py as i32);
    if popup.outer_position().ok() != Some(position) {
        popup.set_position(position).map_err(|e| e.to_string())?;
    }
    popup
        .eval(format!(
            "window.__setMenu({payload},{},{passive})",
            serde_json::to_string(&request).map_err(|e| e.to_string())?
        ))
        .map_err(|e| e.to_string())?;
    Ok(())
}
