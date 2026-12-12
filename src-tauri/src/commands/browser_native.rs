use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
};
use tauri::{Webview, Window};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2_3, ICoreWebView2_8, ICoreWebView2Controller,
};
use windows::core::Interface;
use windows_sys::Win32::{
    Foundation::{HWND, POINT, RECT},
    UI::WindowsAndMessaging::{
        DestroyWindow, GW_CHILD, GW_HWNDNEXT, GWL_STYLE, GetClassNameW, GetWindow, GetWindowLongW,
        GetWindowRect, HWND_TOP, IsChild, IsWindow, IsWindowVisible, SW_HIDE, SW_SHOWNOACTIVATE,
        SWP_NOACTIVATE, SWP_NOZORDER, SetWindowPos, ShowWindow, WS_VISIBLE, WindowFromPoint,
    },
};

const PARKED_X: i32 = -32;
const PARKED_Y: i32 = -32;

thread_local! {
    static HOME_AUDIO: RefCell<HashMap<String, bool>> = RefCell::default();
}

pub(super) fn forget_home_audio(label: &str) {
    HOME_AUDIO.with_borrow_mut(|states| states.remove(label));
}

pub(super) fn audio_muted(label: &str, audio: &ICoreWebView2_8) -> windows::core::Result<bool> {
    if let Some(muted) = HOME_AUDIO.with_borrow(|states| states.get(label).copied()) {
        return Ok(muted);
    }
    let mut muted = Default::default();
    unsafe { audio.IsMuted(&mut muted)? };
    Ok(muted.as_bool())
}

pub(super) fn set_audio_muted(
    label: &str,
    audio: &ICoreWebView2_8,
    muted: bool,
) -> windows::core::Result<()> {
    let on_home = HOME_AUDIO.with_borrow_mut(|states| {
        if let Some(previous) = states.get_mut(label) {
            *previous = muted;
            true
        } else {
            false
        }
    });
    unsafe { audio.SetIsMuted(on_home || muted) }
}

pub(super) fn set_home_audio_hidden(view: &Webview, hidden: bool) -> Result<(), String> {
    let label = view.label().to_owned();
    if HOME_AUDIO.with_borrow(|states| states.contains_key(&label)) == hidden {
        return Ok(());
    }
    with_controller(view, move |controller, _| {
        let update = || unsafe {
            let audio = controller.CoreWebView2()?.cast::<ICoreWebView2_8>()?;
            if hidden {
                let muted = audio_muted(&label, &audio)?;
                audio.SetIsMuted(true)?;
                HOME_AUDIO.with_borrow_mut(|states| states.insert(label, muted));
            } else if let Some(muted) = HOME_AUDIO.with_borrow(|states| states.get(&label).copied())
            {
                audio.SetIsMuted(muted)?;
                forget_home_audio(&label);
            }
            Ok::<(), windows::core::Error>(())
        };
        update().map_err(|error| error.to_string())
    })
}

fn child_containers(parent: HWND) -> HashSet<HWND> {
    let mut result = HashSet::new();
    unsafe {
        let mut child = GetWindow(parent, GW_CHILD);
        let mut class_name = [0; 32];
        while !child.is_null() {
            let length = GetClassNameW(child, class_name.as_mut_ptr(), class_name.len() as i32);
            if length > 0
                && String::from_utf16_lossy(&class_name[..length as usize]) == "WRY_WEBVIEW"
            {
                result.insert(child);
            }
            child = GetWindow(child, GW_HWNDNEXT);
        }
    }
    result
}

pub(super) fn add_child(
    window: &Window,
    label: &str,
    builder: tauri::webview::WebviewBuilder<tauri::Wry>,
) -> Result<Webview, String> {
    let parent = window.hwnd().map_err(|error| error.to_string())?.0 as HWND;
    let before = child_containers(parent);
    // Wry 创建容器后才初始化 WebView2。初始化期间先把容器放到客户区外。
    let result = window.add_child(
        builder,
        tauri::PhysicalPosition::new(PARKED_X, PARKED_Y),
        tauri::PhysicalSize::new(1, 1),
    );
    match result {
        Ok(view) => Ok(view),
        Err(error) => {
            // 调用方串行创建子视图。只清理本次失败时新增的直接子容器。
            for &hwnd in child_containers(parent).difference(&before) {
                let removed = unsafe {
                    ShowWindow(hwnd, SW_HIDE);
                    DestroyWindow(hwnd) != 0 && IsWindow(hwnd) == 0
                };
                if removed {
                    log::info!(target: "browser", "label={label} rolled back native container hwnd={hwnd:p}");
                } else {
                    log::error!(target: "browser", "label={label} could not destroy native container hwnd={hwnd:p}: {}", std::io::Error::last_os_error());
                }
            }
            Err(error.to_string())
        }
    }
}

fn with_controller(
    view: &Webview,
    apply: impl FnOnce(ICoreWebView2Controller, HWND) -> Result<(), String> + Send + 'static,
) -> Result<(), String> {
    // 调用方已在窗口线程，Tauri 会在当前线程内执行回调。
    let (send, receive) = std::sync::mpsc::channel();
    view.with_webview(move |platform| {
        let controller = platform.controller();
        let mut hwnd = Default::default();
        let result = unsafe { controller.ParentWindow(&mut hwnd) }
            .map_err(|error| error.to_string())
            .and_then(|_| apply(controller, hwnd.0 as HWND));
        let _ = send.send(result);
    })
    .map_err(|error| error.to_string())?;
    receive.try_recv().map_err(|error| error.to_string())?
}

// Wry 仅销毁 WebView 容器；网页请求关闭时还需关闭外层弹窗。
pub(super) fn observe_popup_close(view: &Webview, window: Window) -> Result<(), String> {
    with_controller(view, move |controller, _| unsafe {
        let core = controller
            .CoreWebView2()
            .map_err(|error| error.to_string())?;
        let mut token = 0;
        core.add_WindowCloseRequested(
            &webview2_com::WindowCloseRequestedEventHandler::create(Box::new(move |_, _| {
                if let Err(error) = window.close() {
                    log::warn!(target: "browser", "label={} popup close failed: {error}", window.label());
                }
                Ok(())
            })),
            &mut token,
        )
        .map_err(|error| error.to_string())
    })
}

pub(super) fn hide(view: &Webview) -> Result<(), String> {
    let label = view.label().to_owned();
    with_controller(view, move |controller, hwnd| unsafe {
        let mut before = std::mem::zeroed::<RECT>();
        let was_visible = IsWindowVisible(hwnd) != 0 && GetWindowRect(hwnd, &mut before) != 0;
        ShowWindow(hwnd, SW_HIDE);
        let controller_result = controller.SetIsVisible(false);
        let parked = SetWindowPos(
            hwnd,
            std::ptr::null_mut(),
            PARKED_X,
            PARKED_Y,
            1,
            1,
            SWP_NOACTIVATE | SWP_NOZORDER,
        );
        if parked == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        if GetWindowLongW(hwnd, GWL_STYLE) as u32 & WS_VISIBLE != 0 {
            return Err("原生浏览器子窗口仍处于可见状态".into());
        }
        controller_result.map_err(|error| error.to_string())?;
        if was_visible {
            let point = POINT {
                x: (before.left + before.right) / 2,
                y: (before.top + before.bottom) / 2,
            };
            let hit = WindowFromPoint(point);
            let still_hits = hit == hwnd || IsChild(hwnd, hit) != 0;
            log::debug!(target: "browser", "label={label} hidden hwnd={hwnd:p} previous_rect=({},{},{},{}) hit_hwnd={hit:p} still_hits={still_hits}", before.left, before.top, before.right, before.bottom);
            if still_hits {
                return Err("鼠标仍命中已隐藏的浏览器子窗口".into());
            }
        }
        Ok(())
    })
}

pub(super) fn resume(view: &Webview) -> Result<(), String> {
    with_controller(view, move |controller, _| unsafe {
        if let Ok(core) = controller.CoreWebView2()
            && let Ok(suspend) = core.cast::<ICoreWebView2_3>()
        {
            suspend.Resume().map_err(|error| error.to_string())?;
        }
        Ok(())
    })
}

pub(super) fn try_suspend(view: &Webview) -> Result<(), String> {
    let label = view.label().to_owned();
    with_controller(view, move |controller, _| unsafe {
        // 延时请求到达时页面可能已重新显示，必须在窗口线程再次确认。
        let mut visible = Default::default();
        controller
            .IsVisible(&mut visible)
            .map_err(|error| error.to_string())?;
        if visible.as_bool() {
            return Ok(());
        }
        let core = controller
            .CoreWebView2()
            .map_err(|error| error.to_string())?;
        if let Ok(audio) = core.cast::<ICoreWebView2_8>() {
            let mut playing = Default::default();
            audio
                .IsDocumentPlayingAudio(&mut playing)
                .map_err(|error| error.to_string())?;
            if playing.as_bool() {
                return Ok(());
            }
        }
        let suspend = core
            .cast::<ICoreWebView2_3>()
            .map_err(|error| error.to_string())?;
        suspend.TrySuspend(&webview2_com::TrySuspendCompletedHandler::create(Box::new(
            move |error, success| {
                log::debug!(target: "browser", "label={label} suspend success={} result={error:?}", success);
                Ok(())
            },
        ))).map_err(|error| error.to_string())
    })
}

pub(super) fn show_with_audio_restore(
    view: &Webview,
    bounds: tauri::Rect,
    scale: f64,
    fullscreen: bool,
    restore_audio: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    show(view, bounds, scale, fullscreen)?;
    if let Err(error) = restore_audio() {
        log::warn!(target: "browser", "label={} restore-audio failed: {error}", view.label());
    }
    Ok(())
}

fn show(view: &Webview, bounds: tauri::Rect, scale: f64, fullscreen: bool) -> Result<(), String> {
    let position = bounds.position.to_physical::<i32>(scale);
    let size = bounds.size.to_physical::<i32>(scale);
    with_controller(view, move |controller, hwnd| unsafe {
        if let Ok(core) = controller.CoreWebView2()
            && let Ok(suspend) = core.cast::<ICoreWebView2_3>()
        {
            suspend.Resume().map_err(|error| error.to_string())?;
        }
        controller
            .SetBounds(windows::Win32::Foundation::RECT {
                left: 0,
                top: 0,
                right: size.width,
                bottom: size.height,
            })
            .map_err(|error| error.to_string())?;
        let flags = SWP_NOACTIVATE | if fullscreen { 0 } else { SWP_NOZORDER };
        if SetWindowPos(
            hwnd,
            HWND_TOP,
            position.x,
            position.y,
            size.width,
            size.height,
            flags,
        ) == 0
        {
            return Err(std::io::Error::last_os_error().to_string());
        }
        controller
            .SetIsVisible(true)
            .map_err(|error| error.to_string())?;
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        Ok(())
    })
}
