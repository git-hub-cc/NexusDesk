#[tauri::command]
pub async fn start_native_file_drag(
    window: tauri::Window,
    paths: Vec<String>,
    formats: Vec<(String, String)>,
    image: Option<String>,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        let (paths, preview) = tauri::async_runtime::spawn_blocking(move || {
            let paths = paths
                .into_iter()
                .filter_map(|path| {
                    let local = std::path::Path::new(&path);
                    (local.is_absolute() && local.symlink_metadata().is_ok())
                        .then(|| path.replace('/', "\\"))
                })
                .collect::<Vec<_>>();
            let preview = image.and_then(|png| match native::decode_preview(&png) {
                Ok(bitmap) => Some(bitmap),
                Err(error) => {
                    log::warn!("无法解码拖放预览：{error}");
                    None
                }
            });
            (paths, preview)
        })
        .await
        .map_err(|error| error.to_string())?;
        if paths.is_empty() {
            return Err("没有可拖出的本地文件或目录。".into());
        }
        let files = super::clipboard_cmds::encode_file_drop(&paths)?;
        let (send, receive) = tokio::sync::oneshot::channel();
        let source = window.clone();
        window
            .run_on_main_thread(move || {
                let result = source
                    .hwnd()
                    .map_err(|error| error.to_string())
                    .and_then(|hwnd| {
                        native::drag(hwnd.0, &files, &formats, preview)
                            .map_err(|error| error.to_string())
                    });
                let _ = send.send(result);
            })
            .map_err(|error| error.to_string())?;
        receive.await.map_err(|error| error.to_string())?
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
    use std::{cell::Cell, ffi::c_void, io::Cursor, mem::size_of};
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
        core::{Error, Result, w},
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

    fn set_data(object: &IDataObject, format: u16, bytes: &[u8]) -> Result<()> {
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

    pub fn decode_preview(png: &str) -> std::result::Result<RgbaImage, String> {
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
        for pixel in pixels.chunks_exact_mut(4) {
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

    pub fn drag(
        hwnd: *mut c_void,
        files: &[u8],
        formats: &[(String, String)],
        preview: Option<RgbaImage>,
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
            let object: IDataObject = SHCreateDataObject(None, None, None::<&IDataObject>)?;
            set_data(&object, CF_HDROP.0, files)?;
            let custom_format =
                RegisterClipboardFormatW(w!("Chromium Web Custom MIME Data Format"));
            if custom_format == 0 {
                return Err(Error::from_thread());
            }
            set_data(
                &object,
                custom_format as u16,
                &chromium_custom_data(formats),
            )?;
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
