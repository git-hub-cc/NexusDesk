use super::DisplayWakeLock;
use std::{
    cell::Cell,
    io,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    ptr,
    sync::Arc,
    thread::{self, JoinHandle},
};
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, RECT, WAIT_OBJECT_0, WAIT_TIMEOUT, WPARAM},
    Graphics::Gdi::{GetMonitorInfoW, MONITOR_DEFAULTTONULL, MONITORINFO, MonitorFromWindow},
    System::{
        LibraryLoader::GetModuleHandleW,
        Threading::{CreateEventW, SetEvent},
    },
    UI::{
        Input::KeyboardAndMouse::{
            GetAsyncKeyState, MAPVK_VK_TO_VSC, MapVirtualKeyW, VK_CONTROL, VK_ESCAPE, VK_F11,
            VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT,
        },
        WindowsAndMessaging::{
            CallNextHookEx, GWL_STYLE, GetForegroundWindow, GetWindowLongW, GetWindowRect,
            GetWindowThreadProcessId, HC_ACTION, IsIconic, IsWindowVisible, KBDLLHOOKSTRUCT, MSG,
            MsgWaitForMultipleObjects, PM_REMOVE, PeekMessageW, PostMessageW, QS_ALLINPUT,
            SetWindowsHookExW, UnhookWindowsHookEx, WH_KEYBOARD_LL, WM_KEYDOWN, WM_KEYUP,
            WM_SYSKEYDOWN, WM_SYSKEYUP, WS_CAPTION, WS_POPUP, WS_THICKFRAME,
        },
    },
};

#[derive(Clone, Copy)]
struct AppWindowTarget {
    hwnd: usize,
    pid: u32,
}

impl AppWindowTarget {
    fn hwnd(self) -> HWND {
        self.hwnd as HWND
    }

    fn exists(self) -> bool {
        let mut pid = 0;
        unsafe { GetWindowThreadProcessId(self.hwnd(), &mut pid) };
        pid == self.pid
    }

    fn is_fullscreen(self) -> bool {
        let hwnd = self.hwnd();
        let style = unsafe { GetWindowLongW(hwnd, GWL_STYLE) } as u32;
        if !self.exists()
            || unsafe { IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 }
            || style & WS_POPUP == 0
            || style & (WS_CAPTION | WS_THICKFRAME) != 0
        {
            return false;
        }

        // SDL 全屏使用覆盖整个显示器的弹出窗口，普通最大化仍保留窗口边框。
        let monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONULL) };
        let mut info = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        let mut rect = RECT::default();
        if monitor.is_null()
            || unsafe {
                GetMonitorInfoW(monitor, &mut info) == 0 || GetWindowRect(hwnd, &mut rect) == 0
            }
        {
            return false;
        }
        rect.left == info.rcMonitor.left
            && rect.top == info.rcMonitor.top
            && rect.right == info.rcMonitor.right
            && rect.bottom == info.rcMonitor.bottom
    }
}

thread_local! {
    static TARGET: Cell<Option<AppWindowTarget>> = const { Cell::new(None) };
    static HANDLED_ESCAPE: Cell<bool> = const { Cell::new(false) };
}

pub(super) struct AppFullscreen {
    stop: Arc<OwnedHandle>,
    worker: Option<JoinHandle<()>>,
}

impl AppFullscreen {
    pub(super) fn start(hwnd: HWND, pid: u32) -> Option<Self> {
        let stop = unsafe { CreateEventW(ptr::null(), 1, 0, ptr::null()) };
        if stop.is_null() {
            report_failure("创建副屏全屏退出事件", &io::Error::last_os_error());
            return None;
        }
        let stop = Arc::new(unsafe { OwnedHandle::from_raw_handle(stop) });
        let worker_stop = Arc::clone(&stop);
        let target = AppWindowTarget {
            hwnd: hwnd as usize,
            pid,
        };
        match thread::Builder::new()
            .name("android-app-fullscreen".into())
            .spawn(move || watch_fullscreen(target, &worker_stop))
        {
            Ok(worker) => Some(Self {
                stop,
                worker: Some(worker),
            }),
            Err(error) => {
                report_failure("启动副屏全屏监听", &error);
                None
            }
        }
    }
}

impl Drop for AppFullscreen {
    fn drop(&mut self) {
        unsafe { SetEvent(self.stop.as_raw_handle()) };
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

fn watch_fullscreen(target: AppWindowTarget, stop: &OwnedHandle) {
    TARGET.set(Some(target));
    let hook = unsafe {
        SetWindowsHookExW(
            WH_KEYBOARD_LL,
            Some(on_keyboard),
            GetModuleHandleW(ptr::null()),
            0,
        )
    };
    if hook.is_null() {
        report_failure("监听副屏退出全屏快捷键", &io::Error::last_os_error());
    }

    let mut wake = None;
    while target.exists() {
        if !target.is_fullscreen() {
            wake = None;
        } else if wake.is_none() {
            wake = Some(DisplayWakeLock::acquire().inspect_err(|error| {
                report_failure("保持副屏全屏显示器常亮", error);
            }));
        }

        let stop_handle = stop.as_raw_handle();
        match unsafe { MsgWaitForMultipleObjects(1, &stop_handle, 0, 250, QS_ALLINPUT) } {
            WAIT_TIMEOUT => {}
            result if result == WAIT_OBJECT_0 + 1 => {
                // 低级键盘钩子通过安装它的线程接收消息。
                let mut message = MSG::default();
                while unsafe { PeekMessageW(&mut message, ptr::null_mut(), 0, 0, PM_REMOVE) } != 0 {
                }
            }
            _ => break,
        }
    }

    if !hook.is_null() {
        unsafe { UnhookWindowsHookEx(hook) };
    }
}

unsafe extern "system" fn on_keyboard(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32
        && unsafe { (*(lparam as *const KBDLLHOOKSTRUCT)).vkCode } == u32::from(VK_ESCAPE)
    {
        match wparam as u32 {
            WM_KEYUP | WM_SYSKEYUP if HANDLED_ESCAPE.replace(false) => return 1,
            WM_KEYDOWN | WM_SYSKEYDOWN if HANDLED_ESCAPE.get() => return 1,
            WM_KEYDOWN if TARGET.get().is_some_and(exit_fullscreen) => {
                HANDLED_ESCAPE.set(true);
                return 1;
            }
            _ => {}
        }
    }
    unsafe { CallNextHookEx(ptr::null_mut(), code, wparam, lparam) }
}

fn exit_fullscreen(target: AppWindowTarget) -> bool {
    let hwnd = target.hwnd();
    if unsafe { GetForegroundWindow() } != hwnd || !target.is_fullscreen() {
        return false;
    }
    if [VK_CONTROL, VK_MENU, VK_SHIFT, VK_LWIN, VK_RWIN]
        .into_iter()
        .any(|key| unsafe { GetAsyncKeyState(i32::from(key)) } < 0)
    {
        return false;
    }

    // 将 F11 直接发送给副屏窗口，让 scrcpy 恢复进入全屏前的窗口状态。
    let f11 = WPARAM::from(VK_F11);
    let scan_code = unsafe { MapVirtualKeyW(u32::from(VK_F11), MAPVK_VK_TO_VSC) };
    let key_down = 1 | ((scan_code as LPARAM) << 16);
    let key_up = key_down | (0xc000_0000u32 as LPARAM);
    unsafe {
        if PostMessageW(hwnd, WM_KEYDOWN, f11, key_down) == 0 {
            return false;
        }
        PostMessageW(hwnd, WM_KEYUP, f11, key_up);
    }
    true
}

fn report_failure(action: &str, error: &dyn std::fmt::Display) {
    log::warn!(target: "android_mirror", "{action}失败：{error}");
}
