use std::path::Path;
use tauri::{Emitter, Manager};
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, WPARAM},
    System::DataExchange::COPYDATASTRUCT,
    UI::{
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{
            MB_ICONERROR, MessageBoxW, SMTO_ABORTIFHUNG, SMTO_BLOCK, SMTO_ERRORONEXIT,
            SendMessageTimeoutW, WM_COPYDATA, WM_NCDESTROY,
        },
    },
};

use crate::commands::project_cmds::OpenFiles;

const OPEN_FILE_MESSAGE: usize = 0x4e44_4f46;
const MAX_PATH_BYTES: usize = 128 * 1024;

pub fn send(hwnd: HWND, path: &Path) -> Result<(), String> {
    let path = path.to_string_lossy();
    let data = COPYDATASTRUCT {
        dwData: OPEN_FILE_MESSAGE,
        cbData: path.len() as u32,
        lpData: path.as_ptr() as _,
    };
    let mut accepted = 0;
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
    let context = Box::into_raw(Box::new(window.clone()));
    if unsafe { SetWindowSubclass(hwnd.0 as _, Some(receive), OPEN_FILE_MESSAGE, context as _) }
        == 0
    {
        unsafe { drop(Box::from_raw(context)) };
        return Err(std::io::Error::last_os_error().to_string());
    }
    Ok(())
}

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
        unsafe {
            RemoveWindowSubclass(hwnd, Some(receive), id);
            drop(Box::from_raw(window));
        }
    } else if message == WM_COPYDATA && lparam != 0 {
        // WM_COPYDATA 的缓冲区只在本次回调内有效，确认之前先复制到队列。
        let data = unsafe { &*(lparam as *const COPYDATASTRUCT) };
        if data.dwData == OPEN_FILE_MESSAGE {
            let count = data.cbData as usize;
            if count == 0 || count > MAX_PATH_BYTES || data.lpData.is_null() {
                return 0;
            }
            let bytes = unsafe { std::slice::from_raw_parts(data.lpData.cast::<u8>(), count) };
            let Ok(path) = std::str::from_utf8(bytes) else {
                return 0;
            };
            if path.contains('\0') || !Path::new(path).is_absolute() {
                return 0;
            }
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
    unsafe { DefSubclassProc(hwnd, message, wparam, lparam) }
}

pub fn show_delivery_error() {
    let caption: Vec<u16> = "NexusDesk\0".encode_utf16().collect();
    let message: Vec<u16> = "无法将文件交给已打开的项目。请稍后重试，或将文件拖入项目窗口。\0"
        .encode_utf16()
        .collect();
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            message.as_ptr(),
            caption.as_ptr(),
            MB_ICONERROR,
        )
    };
}
