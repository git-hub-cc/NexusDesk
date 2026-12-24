use super::{
    DisplayWakeLock, adb,
    mirror_gesture::{Gesture, GesturePlanner, Phase},
    output_with_timeout,
};
use std::{
    cell::{Cell, RefCell},
    io,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    ptr,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU8, Ordering},
        mpsc::{self, Sender},
    },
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
            GetAsyncKeyState, MAPVK_VK_TO_VSC, MapVirtualKeyW, VK_CONTROL, VK_DOWN, VK_ESCAPE,
            VK_F11, VK_LEFT, VK_LWIN, VK_MENU, VK_RIGHT, VK_RWIN, VK_SHIFT, VK_SPACE, VK_UP,
        },
        WindowsAndMessaging::{
            CallNextHookEx, GWL_STYLE, GetClientRect, GetForegroundWindow, GetWindowLongW,
            GetWindowRect, GetWindowThreadProcessId, HC_ACTION, IsIconic, IsWindowVisible,
            KBDLLHOOKSTRUCT, MSG, MsgWaitForMultipleObjects, PM_REMOVE, PeekMessageW, PostMessageW,
            QS_ALLINPUT, SetWindowsHookExW, UnhookWindowsHookEx, WH_KEYBOARD_LL, WM_KEYDOWN,
            WM_KEYUP, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEMOVE, WM_RBUTTONDOWN, WM_RBUTTONUP,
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

    fn focused(self) -> bool {
        unsafe { GetForegroundWindow() == self.hwnd() }
    }

    fn client_size(self) -> Option<(i32, i32)> {
        let mut rect = RECT::default();
        if unsafe { GetClientRect(self.hwnd(), &mut rect) } == 0
            || rect.right <= 0
            || rect.bottom <= 0
        {
            return None;
        }
        Some((rect.right, rect.bottom))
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

const KEYBOARD_UNKNOWN: u8 = 0;
const KEYBOARD_HIDDEN: u8 = 1;
const KEYBOARD_VISIBLE: u8 = 2;

thread_local! {
    static TARGET: Cell<Option<AppWindowTarget>> = const { Cell::new(None) };
    static GESTURE_SENDER: RefCell<Option<Sender<Gesture>>> = const { RefCell::new(None) };
    static KEYBOARD_STATE: RefCell<Option<Arc<AtomicU8>>> = const { RefCell::new(None) };
    static HANDLED_KEYS: Cell<u8> = const { Cell::new(0) };
}

pub(super) struct AppFullscreen {
    stop: Arc<OwnedHandle>,
    stop_requested: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

impl AppFullscreen {
    pub(super) fn start(hwnd: HWND, pid: u32, serial: &str, display_id: u32) -> Option<Self> {
        let stop = unsafe { CreateEventW(ptr::null(), 1, 0, ptr::null()) };
        if stop.is_null() {
            report_failure("创建副屏全屏退出事件", &io::Error::last_os_error());
            return None;
        }
        let stop = Arc::new(unsafe { OwnedHandle::from_raw_handle(stop) });
        let stop_requested = Arc::new(AtomicBool::new(false));
        let worker_stop = Arc::clone(&stop);
        let worker_stop_requested = Arc::clone(&stop_requested);
        let serial = serial.to_owned();
        let target = AppWindowTarget {
            hwnd: hwnd as usize,
            pid,
        };
        match thread::Builder::new()
            .name("android-app-shortcuts".into())
            .spawn(move || {
                watch_fullscreen(
                    target,
                    &worker_stop,
                    &worker_stop_requested,
                    serial,
                    display_id,
                )
            }) {
            Ok(worker) => Some(Self {
                stop,
                stop_requested,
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
        self.stop_requested.store(true, Ordering::Relaxed);
        unsafe { SetEvent(self.stop.as_raw_handle()) };
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

fn watch_fullscreen(
    target: AppWindowTarget,
    stop: &OwnedHandle,
    stop_requested: &AtomicBool,
    serial: String,
    display_id: u32,
) {
    TARGET.set(Some(target));
    let (gesture_sender, gesture_receiver) = mpsc::channel();
    let gesture_worker = thread::Builder::new()
        .name("android-app-gestures".into())
        .spawn(move || run_gestures(target, gesture_receiver))
        .ok();
    if gesture_worker.is_some() {
        GESTURE_SENDER.with(|sender| *sender.borrow_mut() = Some(gesture_sender.clone()));
    }
    let keyboard_state = Arc::new(AtomicU8::new(KEYBOARD_UNKNOWN));
    let keyboard_worker_state = Arc::clone(&keyboard_state);
    let keyboard_worker_stop = Arc::new(AtomicBool::new(false));
    let keyboard_worker_stop_for_thread = Arc::clone(&keyboard_worker_stop);
    let keyboard_worker = thread::Builder::new()
        .name("android-app-keyboard-state".into())
        .spawn(move || {
            watch_keyboard_state(
                target,
                &serial,
                display_id,
                &keyboard_worker_state,
                &keyboard_worker_stop_for_thread,
            )
        })
        .ok();
    if keyboard_worker.is_some() {
        KEYBOARD_STATE.with(|state| *state.borrow_mut() = Some(keyboard_state));
    }
    let hook = unsafe {
        SetWindowsHookExW(
            WH_KEYBOARD_LL,
            Some(on_keyboard),
            GetModuleHandleW(ptr::null()),
            0,
        )
    };
    if hook.is_null() {
        report_failure("监听副屏快捷键", &io::Error::last_os_error());
    }

    let mut wake = None;
    while target.exists() && !stop_requested.load(Ordering::Relaxed) {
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

    keyboard_worker_stop.store(true, Ordering::Relaxed);

    if !hook.is_null() {
        unsafe { UnhookWindowsHookEx(hook) };
    }
    GESTURE_SENDER.with(|sender| sender.borrow_mut().take());
    KEYBOARD_STATE.with(|state| state.borrow_mut().take());
    drop(gesture_sender);
    if let Some(worker) = gesture_worker {
        let _ = worker.join();
    }
    if let Some(worker) = keyboard_worker {
        let _ = worker.join();
    }
}

unsafe extern "system" fn on_keyboard(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 {
        let vk = unsafe { (*(lparam as *const KBDLLHOOKSTRUCT)).vkCode };
        if handle_shortcut(vk, wparam as u32) {
            return 1;
        }
    }
    unsafe { CallNextHookEx(ptr::null_mut(), code, wparam, lparam) }
}

fn handle_shortcut(vk: u32, message: u32) -> bool {
    let Some(bit) = handled_key_bit(vk) else {
        return false;
    };
    let is_down = matches!(message, WM_KEYDOWN | WM_SYSKEYDOWN);
    let is_up = matches!(message, WM_KEYUP | WM_SYSKEYUP);
    if !is_down && !is_up {
        return false;
    }

    HANDLED_KEYS.with(|handled| {
        if is_up {
            if handled.get() & bit == 0 {
                return false;
            }
            handled.set(handled.get() & !bit);
            return true;
        }
        if handled.get() & bit != 0 {
            return true;
        }
        let Some(target) = TARGET.get() else {
            return false;
        };
        if !target.focused() || has_modifier() {
            return false;
        }
        let consumed = match vk {
            value if value == u32::from(VK_ESCAPE) => {
                if target.is_fullscreen() {
                    exit_fullscreen(target)
                } else {
                    send_back(target)
                }
            }
            value if value == u32::from(VK_UP) && keyboard_hidden() => queue_gesture(Gesture::Up),
            value if value == u32::from(VK_DOWN) && keyboard_hidden() => {
                queue_gesture(Gesture::Down)
            }
            value if value == u32::from(VK_LEFT) && keyboard_hidden() => {
                queue_gesture(Gesture::Left)
            }
            value if value == u32::from(VK_RIGHT) && keyboard_hidden() => {
                queue_gesture(Gesture::Right)
            }
            value if value == u32::from(VK_SPACE) && keyboard_hidden() => {
                queue_gesture(Gesture::Tap)
            }
            _ => false,
        };
        if consumed {
            handled.set(handled.get() | bit);
        }
        consumed
    })
}

fn handled_key_bit(vk: u32) -> Option<u8> {
    match vk {
        value if value == u32::from(VK_ESCAPE) => Some(1 << 0),
        value if value == u32::from(VK_UP) => Some(1 << 1),
        value if value == u32::from(VK_DOWN) => Some(1 << 2),
        value if value == u32::from(VK_LEFT) => Some(1 << 3),
        value if value == u32::from(VK_RIGHT) => Some(1 << 4),
        value if value == u32::from(VK_SPACE) => Some(1 << 5),
        _ => None,
    }
}

fn has_modifier() -> bool {
    [VK_CONTROL, VK_MENU, VK_SHIFT, VK_LWIN, VK_RWIN]
        .into_iter()
        .any(|key| unsafe { GetAsyncKeyState(i32::from(key)) } < 0)
}

fn queue_gesture(gesture: Gesture) -> bool {
    GESTURE_SENDER.with(|sender| {
        sender
            .borrow()
            .as_ref()
            .is_some_and(|sender| sender.send(gesture).is_ok())
    })
}

fn keyboard_hidden() -> bool {
    KEYBOARD_STATE.with(|state| {
        state
            .borrow()
            .as_ref()
            .is_some_and(|state| state.load(Ordering::Relaxed) == KEYBOARD_HIDDEN)
    })
}

fn watch_keyboard_state(
    target: AppWindowTarget,
    serial: &str,
    display_id: u32,
    state: &AtomicU8,
    stop: &AtomicBool,
) {
    while target.exists() && !stop.load(Ordering::Relaxed) {
        state.store(query_keyboard_state(serial, display_id), Ordering::Relaxed);
        for _ in 0..10 {
            if stop.load(Ordering::Relaxed) {
                return;
            }
            thread::sleep(std::time::Duration::from_millis(100));
        }
    }
}

fn query_keyboard_state(serial: &str, display_id: u32) -> u8 {
    let mut command = adb();
    command
        .arg("-s")
        .arg(serial)
        .args(["shell", "dumpsys", "input_method"]);
    let Ok(dump) = output_with_timeout(command, std::time::Duration::from_secs(2)) else {
        return KEYBOARD_UNKNOWN;
    };
    parse_keyboard_state(&dump, display_id)
}

fn parse_keyboard_state(dump: &str, display_id: u32) -> u8 {
    let current_display = dump.lines().find_map(|line| {
        line.split_ascii_whitespace().find_map(|field| {
            field
                .strip_prefix("mCurDisplayId=")
                .or_else(|| field.strip_prefix("mSelectedDisplayId="))
                .or_else(|| field.strip_prefix("mCurTokenDisplayId="))
                .or_else(|| field.strip_prefix("mInputMethodDisplayId="))
                .or_else(|| field.strip_prefix("mFocusedDisplayId="))
                .and_then(|value| value.parse::<u32>().ok())
        })
    });
    let Some(current_display) = current_display else {
        return KEYBOARD_UNKNOWN;
    };
    if current_display != display_id {
        return KEYBOARD_HIDDEN;
    }
    let input_shown = dump
        .lines()
        .flat_map(str::split_ascii_whitespace)
        .find_map(|field| match field {
            "mInputShown=true" => Some(true),
            "mInputShown=false" => Some(false),
            _ => None,
        });
    let view_shown =
        dump.lines()
            .flat_map(str::split_ascii_whitespace)
            .find_map(|field| match field {
                "mInputViewShown=true" | "mIsInputViewShown=true" => Some(true),
                "mInputViewShown=false" | "mIsInputViewShown=false" => Some(false),
                _ => None,
            });
    /*
     * mInputShown 反映输入法窗口是否实际显示，mIsInputViewShown 在部分系统中
     * 只表示输入视图已经创建，因此前者优先。
     */
    match input_shown.or(view_shown) {
        Some(true) => KEYBOARD_VISIBLE,
        Some(false) => KEYBOARD_HIDDEN,
        None => KEYBOARD_UNKNOWN,
    }
}

fn exit_fullscreen(target: AppWindowTarget) -> bool {
    if !target.focused() || !target.is_fullscreen() || has_modifier() {
        return false;
    }

    // 将 F11 直接发送给副屏窗口，让 scrcpy 恢复进入全屏前的窗口状态。
    let f11 = WPARAM::from(VK_F11);
    let scan_code = unsafe { MapVirtualKeyW(u32::from(VK_F11), MAPVK_VK_TO_VSC) };
    let key_down = 1 | ((scan_code as LPARAM) << 16);
    let key_up = key_down | (0xc000_0000u32 as LPARAM);
    unsafe {
        if PostMessageW(target.hwnd(), WM_KEYDOWN, f11, key_down) == 0 {
            return false;
        }
        PostMessageW(target.hwnd(), WM_KEYUP, f11, key_up);
    }
    true
}

fn send_back(target: AppWindowTarget) -> bool {
    let Some((width, height)) = target.client_size() else {
        return false;
    };
    let x = width / 2;
    let y = height / 2;
    post_mouse(target, WM_RBUTTONDOWN, 0, x, y) && post_mouse(target, WM_RBUTTONUP, 0, x, y)
}

fn run_gestures(target: AppWindowTarget, receiver: mpsc::Receiver<Gesture>) {
    let mut planner = GesturePlanner::default();
    while let Ok(gesture) = receiver.recv() {
        let Some((width, height)) = target.client_size() else {
            continue;
        };
        let steps = planner.plan(gesture, width as u32, height as u32);
        let mut pressed = None;
        let mut deadline = std::time::Instant::now();
        for step in steps {
            thread::sleep(deadline.saturating_duration_since(std::time::Instant::now()));
            if !target.exists() {
                return;
            }
            let sent = match step.phase {
                Phase::Press => press_left_button(target, step.x, step.y),
                Phase::Move => post_mouse(target, WM_MOUSEMOVE, 1, step.x, step.y),
                Phase::Release => post_mouse(target, WM_LBUTTONUP, 0, step.x, step.y),
            };
            if !sent {
                log::warn!(target: "android_mirror", "副屏手势消息投递失败 direction={gesture:?} phase={:?}", step.phase);
                break;
            }
            pressed = (step.phase != Phase::Release).then_some((step.x, step.y));
            deadline += std::time::Duration::from_millis(step.delay_ms);
        }
        if let Some((x, y)) = pressed {
            post_mouse(target, WM_LBUTTONUP, 0, x, y);
        }
    }
}

fn press_left_button(target: AppWindowTarget, x: i32, y: i32) -> bool {
    // SDL 使用最近一次移动的位置生成按下事件，因此先同步手势起点。
    post_mouse(target, WM_MOUSEMOVE, 0, x, y) && post_mouse(target, WM_LBUTTONDOWN, 1, x, y)
}

fn post_mouse(target: AppWindowTarget, message: u32, flags: u32, x: i32, y: i32) -> bool {
    let x = x.clamp(0, i32::from(u16::MAX));
    let y = y.clamp(0, i32::from(u16::MAX));
    let position = ((y as u32) << 16 | x as u32) as LPARAM;
    unsafe { PostMessageW(target.hwnd(), message, flags as WPARAM, position) != 0 }
}

fn report_failure(action: &str, error: &dyn std::fmt::Display) {
    log::warn!(target: "android_mirror", "{action}失败：{error}");
}

#[cfg(test)]
mod tests {
    use super::{KEYBOARD_HIDDEN, KEYBOARD_UNKNOWN, KEYBOARD_VISIBLE, parse_keyboard_state};

    #[test]
    fn keyboard_state_uses_the_current_android_display() {
        let visible = "mCurDisplayId=25\nmInputShown=true\nmIsInputViewShown=true";
        assert_eq!(parse_keyboard_state(visible, 25), KEYBOARD_VISIBLE);
        assert_eq!(parse_keyboard_state(visible, 0), KEYBOARD_HIDDEN);

        let hidden = "mCurDisplayId=25\nmInputShown=false\nmIsInputViewShown=true";
        assert_eq!(parse_keyboard_state(hidden, 25), KEYBOARD_HIDDEN);
    }

    #[test]
    fn keyboard_state_falls_back_when_android_does_not_report_a_display() {
        assert_eq!(
            parse_keyboard_state("mInputShown=false", 25),
            KEYBOARD_UNKNOWN
        );
    }
}
