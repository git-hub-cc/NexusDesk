#[cfg(windows)]
#[path = "file_drag_virtual.rs"]
mod virtual_files;

#[tauri::command]
pub async fn start_android_file_drag(
    window: tauri::Window,
    serial: String,
    paths: Vec<String>,
    formats: Vec<(String, String)>,
    image: Option<String>,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        let (files, preview) = tauri::async_runtime::spawn_blocking(move || {
            let files = virtual_files::file_descriptors(paths)?;
            let preview = native::optional_preview(image.as_deref());
            Ok::<_, String>((files, preview))
        })
        .await
        .map_err(|error| error.to_string())??;
        let transfer_error = std::sync::Arc::new(std::sync::Mutex::new(None));
        let (state_sender, mut state) =
            tokio::sync::watch::channel(virtual_files::TransferState::Ready);
        let (object, _apartment) =
            virtual_files::prepare(serial, files, formats, transfer_error.clone(), state_sender)
                .await?;
        native::drag_in_window(window, preview, move || object.resolve()).await?;
        let completed = *state
            .wait_for(|state| *state != virtual_files::TransferState::Active)
            .await
            .map_err(|error| error.to_string())?;
        match transfer_error.lock().unwrap().take() {
            Some(error) => Err(error),
            None => match completed {
                virtual_files::TransferState::Finished(result) => {
                    result.ok().map_err(|error| error.to_string())
                }
                _ => Ok(()),
            },
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (window, serial, paths, formats, image);
        Err("当前系统暂不支持原生文件拖出。".into())
    }
}

#[tauri::command]
pub async fn start_native_file_drag(
    window: tauri::Window,
    paths: Vec<String>,
    formats: Vec<(String, String)>,
    image: Option<String>,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        let (paths, preview, asynchronous) = tauri::async_runtime::spawn_blocking(move || {
            let mut asynchronous = false;
            let paths = paths
                .into_iter()
                .filter_map(|path| {
                    let local = std::path::Path::new(&path);
                    if !local.is_absolute() {
                        return None;
                    }
                    let metadata = local.symlink_metadata().ok()?;
                    asynchronous = asynchronous
                        || metadata.len() > 100_000_000
                        || !metadata.is_file()
                        || native::is_network_path(local);
                    Some(path.replace('/', "\\"))
                })
                .collect::<Vec<_>>();
            let preview = native::optional_preview(image.as_deref());
            (paths, preview, asynchronous)
        })
        .await
        .map_err(|error| error.to_string())?;
        if paths.is_empty() {
            return Err("没有可拖出的本地文件或目录。".into());
        }
        let files = crate::commands::clipboard::clipboard_cmds::encode_file_drop(&paths)?;
        native::drag_in_window(window, preview, move || {
            native::local_data_object(&files, &formats, asynchronous)
        })
        .await
    }
    #[cfg(not(windows))]
    {
        let _ = (window, paths, formats, image);
        Err("当前系统暂不支持原生文件拖出。".into())
    }
}

#[cfg(windows)]
mod native {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use image::{ImageFormat, ImageReader, Limits, RgbaImage};
    use std::{
        cell::Cell, ffi::c_void, io::Cursor, mem::size_of, os::windows::ffi::OsStrExt, path::Path,
    };
    use windows::{
        Win32::{
            Foundation::{COLORREF, GlobalFree, HWND, SIZE},
            Graphics::Gdi::{
                BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CreateDIBSection, DIB_RGB_COLORS,
            },
            System::{
                Com::{
                    CLSCTX_INPROC_SERVER, CoCreateInstance, DVASPECT_CONTENT, FORMATETC,
                    IDataObject, STGMEDIUM, STGMEDIUM_0, TYMED_HGLOBAL,
                },
                DataExchange::RegisterClipboardFormatW,
                Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock},
                Ole::{CF_HDROP, DROPEFFECT_COPY, IDropSource, OleInitialize, OleUninitialize},
            },
            UI::{
                Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON},
                Shell::{
                    CLSID_DragDropHelper, IDragSourceHelper, SHCreateDataObject, SHDRAGIMAGE,
                    SHDoDragDrop,
                },
                WindowsAndMessaging::{GetSystemMetrics, SM_SWAPBUTTON},
            },
        },
        core::{Error, PCWSTR, Result, w},
    };
    use windows_sys::Win32::{
        Storage::FileSystem::GetDriveTypeW, System::WindowsProgramming::DRIVE_REMOTE,
    };

    thread_local! {
        static DRAGGING: Cell<bool> = const { Cell::new(false) };
    }

    struct DragGuard;

    impl Drop for DragGuard {
        fn drop(&mut self) {
            unsafe { OleUninitialize() };
            DRAGGING.set(false);
        }
    }

    pub(super) fn set_data(object: &IDataObject, format: u16, bytes: &[u8]) -> Result<()> {
        unsafe {
            let memory = GlobalAlloc(GMEM_MOVEABLE, bytes.len())?;
            let address = GlobalLock(memory);
            if address.is_null() {
                let error = Error::from_thread();
                let _ = GlobalFree(Some(memory));
                return Err(error);
            }
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), address.cast(), bytes.len());
            let _ = GlobalUnlock(memory);
            let format = FORMATETC {
                cfFormat: format,
                dwAspect: DVASPECT_CONTENT.0,
                lindex: -1,
                tymed: TYMED_HGLOBAL.0 as u32,
                ..Default::default()
            };
            let medium = STGMEDIUM {
                tymed: format.tymed,
                u: STGMEDIUM_0 { hGlobal: memory },
                ..Default::default()
            };
            let result = object.SetData(&format, &medium, true);
            if result.is_err() {
                let _ = GlobalFree(Some(memory));
            }
            result
        }
    }

    fn chromium_custom_data(formats: &[(String, String)]) -> Vec<u8> {
        // Chromium Pickle 的字符串长度以 UTF-16 码元计，每段数据按 4 字节对齐。
        let mut bytes = vec![0; 4];
        bytes.extend_from_slice(&(formats.len() as u32).to_le_bytes());
        for (format, value) in formats {
            for text in [format, value] {
                let length = text.encode_utf16().count() as u32;
                bytes.extend_from_slice(&length.to_le_bytes());
                for unit in text.encode_utf16() {
                    bytes.extend_from_slice(&unit.to_le_bytes());
                }
                bytes.resize(bytes.len().next_multiple_of(4), 0);
            }
        }
        let length = (bytes.len() - 4) as u32;
        bytes[..4].copy_from_slice(&length.to_le_bytes());
        bytes
    }

    fn decode_preview(png: &str) -> std::result::Result<RgbaImage, String> {
        if png.len() > 2 * 1024 * 1024 {
            return Err("预览图片过大".into());
        }
        let bytes = STANDARD.decode(png).map_err(|error| error.to_string())?;
        let mut reader = ImageReader::with_format(Cursor::new(bytes), ImageFormat::Png);
        let mut limits = Limits::default();
        limits.max_image_width = Some(1024);
        limits.max_image_height = Some(1024);
        reader.limits(limits);
        reader
            .decode()
            .map(|image| image.into_rgba8())
            .map_err(|error| error.to_string())
    }

    pub(super) fn optional_preview(image: Option<&str>) -> Option<RgbaImage> {
        image.and_then(|png| match decode_preview(png) {
            Ok(bitmap) => Some(bitmap),
            Err(error) => {
                log::warn!("无法解码拖放预览：{error}");
                None
            }
        })
    }

    fn set_preview(object: &IDataObject, preview: RgbaImage) -> Result<()> {
        let (width, height) = (preview.width() as i32, preview.height() as i32);
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut pixels = preview.into_raw();
        // Shell 接收未经预乘的 BGRA，并自行处理透明度。
        let (rgba_pixels, _) = pixels.as_chunks_mut::<4>();
        for pixel in rgba_pixels {
            pixel.swap(0, 2);
        }
        unsafe {
            let helper: IDragSourceHelper =
                CoCreateInstance(&CLSID_DragDropHelper, None, CLSCTX_INPROC_SERVER)?;
            let mut bits = std::ptr::null_mut();
            let bitmap = CreateDIBSection(None, &info, DIB_RGB_COLORS, &mut bits, None, 0)?;
            std::ptr::copy_nonoverlapping(pixels.as_ptr(), bits.cast(), pixels.len());
            // InitializeFromBitmap 接管位图句柄。
            helper.InitializeFromBitmap(
                &SHDRAGIMAGE {
                    sizeDragImage: SIZE {
                        cx: width,
                        cy: height,
                    },
                    hbmpDragImage: bitmap,
                    crColorKey: COLORREF(u32::MAX),
                    ..Default::default()
                },
                object,
            )
        }
    }

    pub(super) fn clipboard_format(name: PCWSTR) -> Result<u16> {
        let format = unsafe { RegisterClipboardFormatW(name) };
        if format == 0 {
            return Err(Error::from_thread());
        }
        Ok(format as u16)
    }

    pub(super) fn custom_data_object(formats: &[(String, String)]) -> Result<IDataObject> {
        let object = unsafe { SHCreateDataObject(None, None, None::<&IDataObject>) }?;
        let format = clipboard_format(w!("Chromium Web Custom MIME Data Format"))?;
        set_data(&object, format, &chromium_custom_data(formats))?;
        Ok(object)
    }

    pub(super) fn is_network_path(path: &Path) -> bool {
        use std::path::{Component, Prefix};
        if matches!(
            path.components().next(),
            Some(Component::Prefix(prefix))
                if matches!(prefix.kind(), Prefix::UNC(..) | Prefix::VerbatimUNC(..))
        ) {
            return true;
        }
        path.ancestors().last().is_some_and(|root| {
            let root: Vec<u16> = root.as_os_str().encode_wide().chain([0]).collect();
            unsafe { GetDriveTypeW(root.as_ptr()) == DRIVE_REMOTE }
        })
    }

    pub(super) fn local_data_object(
        files: &[u8],
        formats: &[(String, String)],
        asynchronous: bool,
    ) -> Result<IDataObject> {
        let object = custom_data_object(formats)?;
        set_data(&object, CF_HDROP.0, files)?;
        Ok(if asynchronous {
            super::virtual_files::async_local_data_object(object)
        } else {
            object
        })
    }

    pub(super) async fn drag_in_window(
        window: tauri::Window,
        preview: Option<RgbaImage>,
        create_object: impl FnOnce() -> Result<IDataObject> + Send + 'static,
    ) -> std::result::Result<(), String> {
        let (send, receive) = tokio::sync::oneshot::channel();
        let source = window.clone();
        window
            .run_on_main_thread(move || {
                let result = source
                    .hwnd()
                    .map_err(|error| error.to_string())
                    .and_then(|hwnd| {
                        drag(hwnd.0, preview, create_object).map_err(|error| error.to_string())
                    });
                let _ = send.send(result);
            })
            .map_err(|error| error.to_string())?;
        receive.await.map_err(|error| error.to_string())?
    }

    fn drag(
        hwnd: *mut c_void,
        preview: Option<RgbaImage>,
        create_object: impl FnOnce() -> Result<IDataObject>,
    ) -> Result<()> {
        unsafe {
            let primary_button = if GetSystemMetrics(SM_SWAPBUTTON) == 0 {
                VK_LBUTTON
            } else {
                VK_RBUTTON
            };
            if DRAGGING.get() || GetAsyncKeyState(i32::from(primary_button.0)) >= 0 {
                return Ok(());
            }
            OleInitialize(None)?;
            DRAGGING.set(true);
            let _guard = DragGuard;
            let object = create_object()?;
            if let Some(preview) = preview
                && let Err(error) = set_preview(&object, preview)
            {
                log::warn!("无法设置 Windows 拖放预览：{error}");
            }
            SHDoDragDrop(
                Some(HWND(hwnd)),
                &object,
                None::<&IDropSource>,
                DROPEFFECT_COPY,
            )?;
            Ok(())
        }
    }
}
