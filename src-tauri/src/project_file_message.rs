use std::path::Path;
use tauri::{Emitter, Manager};
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, WPARAM},
    System::DataExchange::{
        AddClipboardFormatListener, COPYDATASTRUCT, RemoveClipboardFormatListener,
    },
    UI::{
        Shell::{DefSubclassProc, GetWindowSubclass, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{
            MB_ICONERROR, MessageBoxW, SMTO_ABORTIFHUNG, SMTO_BLOCK, SMTO_ERRORONEXIT,
            SendMessageTimeoutW, WM_CLIPBOARDUPDATE, WM_COPYDATA, WM_NCDESTROY,
        },
    },
};

use crate::commands::projects::project_cmds::OpenFiles;

const OPEN_FILE_MESSAGE: usize = 0x4e44_4f46;
const MAX_PATH_BYTES: usize = 128 * 1024;

pub fn watch_clipboard(window: &tauri::Window) -> Result<(), String> {
    install(window)?;
    let hwnd = window.hwnd().map_err(|error| error.to_string())?;
    // 窗口销毁时由已有的子类回调解除注册。
    if unsafe { AddClipboardFormatListener(hwnd.0 as _) } == 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    Ok(())
}

pub fn send(hwnd: HWND, path: &Path) -> Result<(), String> {
    let path = path.to_string_lossy();
    let data = COPYDATASTRUCT {
        dwData: OPEN_FILE_MESSAGE,
        cbData: path.len() as u32,
        lpData: path.as_ptr() as _,
    };
    let mut accepted = 0;
    // SAFETY: 消息结构、路径字节和结果槽在同步发送期间保持有效。
    let delivered = unsafe {
        SendMessageTimeoutW(
            hwnd,
            WM_COPYDATA,
            0,
            &data as *const COPYDATASTRUCT as LPARAM,
            SMTO_ABORTIFHUNG | SMTO_BLOCK | SMTO_ERRORONEXIT,
            3000,
            &mut accepted,
        )
    };
    if delivered == 0 {
        return Err(format!(
            "Project window did not answer: {}",
            std::io::Error::last_os_error()
        ));
    }
    if accepted != 1 {
        return Err("Project window did not accept the file request".into());
    }
    Ok(())
}

pub fn install(window: &tauri::Window) -> Result<(), String> {
    let hwnd = window.hwnd().map_err(|error| error.to_string())?;
    let mut existing_context = 0;
    // SAFETY: 此函数在窗口所属线程的初始化回调中调用，结果槽可写。
    if unsafe {
        GetWindowSubclass(
            hwnd.0 as _,
            Some(receive),
            OPEN_FILE_MESSAGE,
            &mut existing_context,
        )
    } != 0
    {
        return Ok(());
    }
    let context = Box::into_raw(Box::new(window.clone()));
    // SAFETY: 回调签名匹配，注册成功后由销毁回调回收 context。
    if unsafe { SetWindowSubclass(hwnd.0 as _, Some(receive), OPEN_FILE_MESSAGE, context as _) }
        == 0
    {
        let error = std::io::Error::last_os_error();
        // SAFETY: 注册失败后，来自 Box::into_raw 的指针仍由此函数独占。
        unsafe { drop(Box::from_raw(context)) };
        return Err(error.to_string());
    }
    Ok(())
}

/// # Safety
///
/// 此函数由 Win32 在窗口所属线程调用。context 必须来自 install 的注册，
/// WM_COPYDATA 的消息结构和缓冲区必须在本次回调期间有效。
unsafe extern "system" fn receive(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    id: usize,
    context: usize,
) -> LRESULT {
    let window = context as *mut tauri::Window;
    if message == WM_NCDESTROY {
        unsafe { RemoveClipboardFormatListener(hwnd) };
        // SAFETY: hwnd、回调地址和 id 对应当前线程上正在执行的注册。
        if unsafe { RemoveWindowSubclass(hwnd, Some(receive), id) } != 0 {
            // SAFETY: 注册已移除，可以回收原始 Box。
            unsafe { drop(Box::from_raw(window)) };
        } else {
            log::warn!("Cannot remove project file message subclass");
        }
    } else if message == WM_CLIPBOARDUPDATE {
        let window = unsafe { &*window };
        let _ = window.emit_to(window.label(), "desktop-clipboard-changed", ());
    } else if message == WM_COPYDATA && lparam != 0 {
        // SAFETY: Win32 在本次 WM_COPYDATA 回调内提供有效的 COPYDATASTRUCT。
        let data = unsafe { &*(lparam as *const COPYDATASTRUCT) };
        if data.dwData == OPEN_FILE_MESSAGE {
            let count = data.cbData as usize;
            if count == 0 || count > MAX_PATH_BYTES || data.lpData.is_null() {
                return 0;
            }
            // SAFETY: lpData 指向回调期间有效的 cbData 个字节，路径在入队时复制。
            let bytes = unsafe { std::slice::from_raw_parts(data.lpData.cast::<u8>(), count) };
            let Ok(path) = std::str::from_utf8(bytes) else {
                return 0;
            };
            if path.contains('\0') || !Path::new(path).is_absolute() {
                return 0;
            }
            // SAFETY: 当前注册仍持有该 Box，回调在窗口所属线程上读取它。
            let window = unsafe { &*window }.clone();
            let state = window.state::<OpenFiles>();
            {
                let Ok(mut files) = state.0.lock() else {
                    return 0;
                };
                files.push(path.to_owned());
            }
            if let Err(error) = window.emit_to(window.label(), "project-open-files", ()) {
                log::warn!("Cannot notify workspace of pending files: {error}");
            }
            return 1;
        }
    }
    // SAFETY: 在子类回调内原样转发 Win32 传入的参数。
    unsafe { DefSubclassProc(hwnd, message, wparam, lparam) }
}

pub fn show_delivery_error() {
    let caption: Vec<u16> = "NexusDesk\0".encode_utf16().collect();
    let message: Vec<u16> = "无法将文件交给已打开的项目。请稍后重试，或将文件拖入项目窗口。\0"
        .encode_utf16()
        .collect();
    // SAFETY: 两个 UTF-16 缓冲区以 NUL 结尾，在 MessageBoxW 返回前保持有效。
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            message.as_ptr(),
            caption.as_ptr(),
            MB_ICONERROR,
        )
    };
}
