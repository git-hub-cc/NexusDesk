use std::{ffi::c_void, time::Duration};
use windows_sys::Win32::{
    Foundation::HWND,
    UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, HWND_MESSAGE},
};

#[link(name = "user32")]
unsafe extern "system" {
    fn OpenClipboard(owner: HWND) -> i32;
    fn CloseClipboard() -> i32;
    fn EmptyClipboard() -> i32;
    fn SetClipboardData(format: u32, data: *mut c_void) -> *mut c_void;
    fn RegisterClipboardFormatW(name: *const u16) -> u32;
    fn GetClipboardSequenceNumber() -> u32;
    fn EnumClipboardFormats(format: u32) -> u32;
}
#[link(name = "kernel32")]
unsafe extern "system" {
    fn GlobalAlloc(flags: u32, size: usize) -> *mut c_void;
    fn GlobalLock(memory: *mut c_void) -> *mut c_void;
    fn GlobalUnlock(memory: *mut c_void) -> i32;
    fn GlobalFree(memory: *mut c_void) -> *mut c_void;
}

struct Memory(*mut c_void);
impl Drop for Memory {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                GlobalFree(self.0);
            }
        }
    }
}
impl Memory {
    fn new(bytes: &[u8]) -> Result<Self, String> {
        unsafe {
            let memory = Self(GlobalAlloc(0x42, bytes.len()));
            if memory.0.is_null() {
                return Err("Cannot allocate clipboard memory".into());
            }
            let data = GlobalLock(memory.0);
            if data.is_null() {
                return Err("Cannot lock clipboard memory".into());
            }
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), data.cast::<u8>(), bytes.len());
            GlobalUnlock(memory.0);
            Ok(memory)
        }
    }
}
struct OwnerWindow(HWND);
impl Drop for OwnerWindow {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                DestroyWindow(self.0);
            }
        }
    }
}
struct Guard;
impl Drop for Guard {
    fn drop(&mut self) {
        unsafe {
            CloseClipboard();
        }
    }
}

pub(super) fn register_format(name: &str) -> Result<u32, String> {
    let name: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    let format = unsafe { RegisterClipboardFormatW(name.as_ptr()) };
    if format == 0 {
        return Err("Cannot register clipboard format".into());
    }
    Ok(format)
}

// 预先分配内存，在同一次打开期间清空并写入，避免旧图片格式与新路径混用。
pub(super) fn write_formats(
    owner: HWND,
    formats: Vec<(u32, Vec<u8>)>,
    expected_sequence: Option<u32>,
) -> Result<(u32, bool), String> {
    let mut formats = formats
        .into_iter()
        .map(|(format, bytes)| Ok((format, Memory::new(&bytes)?)))
        .collect::<Result<Vec<_>, String>>()?;
    // 截图后台线程没有 Tauri 窗口，创建隐藏消息窗口作为有效的剪贴板所有者。
    let temporary_owner = OwnerWindow(if owner.is_null() {
        let window = unsafe {
            CreateWindowExW(
                0,
                windows_sys::w!("STATIC"),
                std::ptr::null(),
                0,
                0,
                0,
                0,
                0,
                HWND_MESSAGE,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null(),
            )
        };
        if window.is_null() {
            return Err("Cannot create clipboard owner".into());
        }
        window
    } else {
        std::ptr::null_mut()
    });
    let owner = if owner.is_null() {
        temporary_owner.0
    } else {
        owner
    };
    let started = std::time::Instant::now();
    loop {
        if unsafe { OpenClipboard(owner) } != 0 {
            break;
        }
        if started.elapsed() >= Duration::from_millis(500) {
            return Err("系统剪贴板持续被占用，请重新复制".into());
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    let _guard = Guard;
    let sequence = unsafe { GetClipboardSequenceNumber() };
    if expected_sequence.is_some_and(|expected| expected != sequence) {
        return Ok((sequence, false));
    }
    let mut previous_formats = Vec::new();
    let mut format = unsafe { EnumClipboardFormats(0) };
    while format != 0 {
        previous_formats.push(format);
        format = unsafe { EnumClipboardFormats(format) };
    }
    if unsafe { EmptyClipboard() } == 0 {
        return Err("Cannot empty clipboard".into());
    }
    for (format, memory) in &mut formats {
        if unsafe { SetClipboardData(*format, memory.0) }.is_null() {
            let error = std::io::Error::last_os_error();
            // 写入部分失败时清除本轮数据，避免把不完整内容当作成功。
            unsafe {
                EmptyClipboard();
            }
            return Err(format!("Cannot write clipboard format {format}: {error}"));
        }
        memory.0 = std::ptr::null_mut(); // 成功后内存所有权转移给 Windows。
    }
    let updated = unsafe { GetClipboardSequenceNumber() };
    log::info!(target: "clipboard", "write sequence={sequence}->{updated} previous_formats={previous_formats:?} formats={:?} elapsed_ms={}",
        formats.iter().map(|(format, _)| *format).collect::<Vec<_>>(), started.elapsed().as_millis());
    Ok((updated, true))
}

pub(in crate::commands) fn sequence_number() -> u32 {
    unsafe { GetClipboardSequenceNumber() }
}

pub(in crate::commands) fn copy_ocr_text(text: &str, sequence: u32) -> Result<bool, String> {
    let bytes = text
        .encode_utf16()
        .chain(Some(0))
        .flat_map(u16::to_le_bytes)
        .collect();
    write_formats(std::ptr::null_mut(), vec![(13, bytes)], Some(sequence))
        .map(|(_, written)| written)
}

pub(in crate::commands) fn copy_capture(
    image: &image::RgbaImage,
    path: &std::path::Path,
) -> Result<u32, String> {
    use image::ImageEncoder;
    let mut png = Vec::new();
    image::codecs::png::PngEncoder::new(&mut png)
        .write_image(
            image.as_raw(),
            image.width(),
            image.height(),
            image::ExtendedColorType::Rgba8,
        )
        .map_err(|e| e.to_string())?;
    write_formats(
        std::ptr::null_mut(),
        vec![
            (register_format("PNG")?, png),
            (17, encode_dibv5(image)?),
            (
                15,
                super::clipboard_cmds::encode_file_drop(&[path.to_string_lossy().into_owned()])?,
            ),
            (
                register_format("Preferred DropEffect")?,
                1u32.to_le_bytes().to_vec(),
            ),
        ],
        None,
    )
    .map(|(sequence, _)| sequence)
}

fn encode_dibv5(image: &image::RgbaImage) -> Result<Vec<u8>, String> {
    let width = i32::try_from(image.width()).map_err(|e| e.to_string())?;
    let height = i32::try_from(image.height()).map_err(|e| e.to_string())?;
    let length = u32::try_from(image.as_raw().len()).map_err(|e| e.to_string())?;
    if width == 0 || height == 0 {
        return Err("Empty clipboard image".into());
    }
    let mut bytes = vec![0; 124];
    for (offset, value) in [
        (0, 124u32),
        (4, width as u32),
        (8, height as u32),
        (16, 3),
        (20, length),
        (40, 0x00ff0000),
        (44, 0x0000ff00),
        (48, 0x000000ff),
        (52, 0xff000000),
        (56, 0x73524742),
        (108, 4),
    ] {
        bytes[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
    }
    bytes[12..14].copy_from_slice(&1u16.to_le_bytes());
    bytes[14..16].copy_from_slice(&32u16.to_le_bytes());
    // 使用正高度、从底部开始的 BGRA 行，兼容 Word 等不支持负高度的粘贴目标。
    for y in (0..image.height()).rev() {
        for x in 0..image.width() {
            let [r, g, b, a] = image.get_pixel(x, y).0;
            bytes.extend_from_slice(&[b, g, r, a]);
        }
    }
    Ok(bytes)
}
