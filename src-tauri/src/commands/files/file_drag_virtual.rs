use std::{
    collections::HashSet,
    mem::{ManuallyDrop, size_of},
    os::windows::ffi::OsStrExt,
    path::Path,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
};
use tempfile::TempDir;
use tokio::sync::{oneshot, watch};
use windows::{
    Win32::{
        Foundation::{DV_E_DVASPECT, DV_E_LINDEX, DV_E_TYMED, E_POINTER, S_OK, STG_E_READFAULT},
        System::Com::{
            COINIT_MULTITHREADED, CoInitializeEx, CoTaskMemFree, CoUninitialize, DATADIR_GET,
            DVASPECT_CONTENT, FORMATETC, IAdviseSink, IBindCtx, IDataObject, IDataObject_Impl,
            IEnumFORMATETC, IEnumSTATDATA, IStream, STGM_READ, STGM_SHARE_DENY_WRITE, STGMEDIUM,
            STGMEDIUM_0, TYMED_ISTREAM,
        },
        UI::Shell::{
            CFSTR_FILECONTENTS, CFSTR_FILEDESCRIPTORW, FD_PROGRESSUI, FD_UNICODE, FILEDESCRIPTORW,
            IDataObjectAsyncCapability, IDataObjectAsyncCapability_Impl, SHCreateStdEnumFmtEtc,
            SHCreateStreamOnFileEx,
        },
    },
    core::{AgileReference, BOOL, Error, HRESULT, IUnknown, PCWSTR, Ref, Result, implement, w},
};

use super::native::{clipboard_format, custom_data_object, set_data};
use crate::commands::android::android_mirror::{pull_android_drag_file, remote_path};

pub(super) struct RemoteFile {
    path: String,
    descriptor: FILEDESCRIPTORW,
    download: OnceLock<std::result::Result<Arc<TempDir>, String>>,
}

pub(super) fn file_descriptors(paths: Vec<String>) -> std::result::Result<Vec<RemoteFile>, String> {
    if paths.is_empty() {
        return Err("没有可拖出的手机文件".into());
    }
    let mut used_names = HashSet::new();
    paths
        .into_iter()
        .map(|path| {
            let name = remote_path(&path)?.rsplit('/').next().unwrap_or("");
            let name = name.trim_end_matches(['.', ' ']).replace(
                |character: char| character.is_control() || "\\:<>\"|?*".contains(character),
                "_",
            );
            let name = if name.is_empty() {
                "文件".into()
            } else {
                name
            };
            let base = name
                .split('.')
                .next()
                .unwrap_or(&name)
                .trim_end()
                .to_uppercase();
            let device = matches!(
                base.as_str(),
                "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
            ) || ["COM", "LPT"].iter().any(|prefix| {
                base.strip_prefix(prefix).is_some_and(|suffix| {
                    matches!(
                        suffix,
                        "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                    )
                })
            });
            let name = if device { format!("_{name}") } else { name };
            let (stem, extension) = name
                .rsplit_once('.')
                .filter(|(stem, _)| !stem.is_empty())
                .map_or((name.as_str(), ""), |(stem, _)| (stem, &name[stem.len()..]));
            let candidate = (1..)
                .find_map(|sequence| {
                    let suffix = if sequence == 1 {
                        String::new()
                    } else {
                        format!(" ({sequence})")
                    };
                    let extension = utf16_prefix(extension, 255 - suffix.len() - 1);
                    let stem =
                        utf16_prefix(stem, 255 - suffix.len() - extension.encode_utf16().count());
                    let candidate = format!("{stem}{suffix}{extension}");
                    used_names
                        .insert(candidate.to_uppercase())
                        .then_some(candidate)
                })
                .unwrap();
            let mut file_name = [0; 260];
            for (slot, unit) in file_name.iter_mut().zip(candidate.encode_utf16()) {
                *slot = unit;
            }
            let descriptor = FILEDESCRIPTORW {
                dwFlags: (FD_UNICODE.0 | FD_PROGRESSUI.0) as u32,
                cFileName: file_name,
                ..Default::default()
            };
            Ok(RemoteFile {
                path,
                descriptor,
                download: OnceLock::new(),
            })
        })
        .collect()
}

fn utf16_prefix(value: &str, limit: usize) -> &str {
    let mut units = 0;
    for (index, character) in value.char_indices() {
        units += character.len_utf16();
        if units > limit {
            return &value[..index];
        }
    }
    value
}

#[implement()]
struct DownloadLease {
    _directory: Arc<TempDir>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum TransferState {
    Ready,
    Active,
    Finished(HRESULT),
}

#[implement(IDataObject, IDataObjectAsyncCapability, Agile = false)]
struct DragDataObject {
    base: IDataObject,
    virtual_files: Option<VirtualFiles>,
    async_mode: AtomicBool,
    transfer_state: watch::Sender<TransferState>,
}

struct VirtualFiles {
    contents_format: u16,
    serial: String,
    files: Vec<RemoteFile>,
    transfer_error: Arc<Mutex<Option<String>>>,
}

pub(super) fn async_local_data_object(base: IDataObject) -> IDataObject {
    let (transfer_state, _) = watch::channel(TransferState::Ready);
    DragDataObject {
        base,
        virtual_files: None,
        async_mode: AtomicBool::new(true),
        transfer_state,
    }
    .into()
}

pub(super) async fn prepare(
    serial: String,
    files: Vec<RemoteFile>,
    formats: Vec<(String, String)>,
    transfer_error: Arc<Mutex<Option<String>>>,
    transfer_state: watch::Sender<TransferState>,
) -> std::result::Result<(AgileReference<IDataObject>, oneshot::Sender<()>), String> {
    let (send_object, receive_object) = oneshot::channel();
    let (keep_apartment, close_apartment) = oneshot::channel::<()>();
    std::thread::Builder::new()
        .name("android-file-drag".into())
        .spawn(move || {
            // 让 COM 在后台处理内容请求，包括同步读取虚拟文件的落点。
            if let Err(error) = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok() } {
                let _ = send_object.send(Err(error));
                return;
            }
            let object = data_object(serial, files, &formats, transfer_error, transfer_state)
                .and_then(|object| AgileReference::new(&object));
            let ready = object.is_ok();
            if send_object.send(object).is_ok() && ready {
                let _ = close_apartment.blocking_recv();
            }
            unsafe { CoUninitialize() };
        })
        .map_err(|error| error.to_string())?;
    let object = receive_object
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
    Ok((object, keep_apartment))
}

fn data_object(
    serial: String,
    files: Vec<RemoteFile>,
    formats: &[(String, String)],
    transfer_error: Arc<Mutex<Option<String>>>,
    transfer_state: watch::Sender<TransferState>,
) -> Result<IDataObject> {
    let base = custom_data_object(formats)?;
    let descriptor_format = clipboard_format(CFSTR_FILEDESCRIPTORW)?;
    let contents_format = clipboard_format(CFSTR_FILECONTENTS)?;
    let mut descriptors =
        Vec::with_capacity(size_of::<u32>() + size_of::<FILEDESCRIPTORW>() * files.len());
    descriptors.extend_from_slice(&(files.len() as u32).to_le_bytes());
    for file in &files {
        // FILEDESCRIPTORW 是 Shell 的紧凑布局，名称数组以空字符结尾。
        let bytes = unsafe {
            std::slice::from_raw_parts(
                (&raw const file.descriptor).cast::<u8>(),
                size_of::<FILEDESCRIPTORW>(),
            )
        };
        descriptors.extend_from_slice(bytes);
    }
    set_data(&base, descriptor_format, &descriptors)?;
    // WebView2 读取应用内拖拽的 MIME 数据，跳过 Chromium 对虚拟文件的预下载。
    let renderer_format = clipboard_format(w!("chromium/x-renderer-taint"))?;
    set_data(&base, renderer_format, &[0])?;
    Ok(DragDataObject {
        base,
        virtual_files: Some(VirtualFiles {
            contents_format,
            serial,
            files,
            transfer_error,
        }),
        async_mode: AtomicBool::new(true),
        transfer_state,
    }
    .into())
}

impl IDataObjectAsyncCapability_Impl for DragDataObject_Impl {
    fn SetAsyncMode(&self, enabled: BOOL) -> Result<()> {
        self.async_mode.store(enabled.as_bool(), Ordering::Relaxed);
        Ok(())
    }

    fn GetAsyncMode(&self) -> Result<BOOL> {
        Ok(self.async_mode.load(Ordering::Relaxed).into())
    }

    fn StartOperation(&self, _context: Ref<IBindCtx>) -> Result<()> {
        self.transfer_state.send_replace(TransferState::Active);
        Ok(())
    }

    fn InOperation(&self) -> Result<BOOL> {
        Ok((*self.transfer_state.borrow() == TransferState::Active).into())
    }

    fn EndOperation(&self, result: HRESULT, _context: Ref<IBindCtx>, _effects: u32) -> Result<()> {
        self.transfer_state
            .send_replace(TransferState::Finished(result));
        Ok(())
    }
}

impl VirtualFiles {
    fn accepts_contents(&self, format: &FORMATETC) -> HRESULT {
        if format.dwAspect != DVASPECT_CONTENT.0 {
            return DV_E_DVASPECT;
        }
        if format.tymed & TYMED_ISTREAM.0 as u32 == 0 {
            return DV_E_TYMED;
        }
        if format.lindex < -1 || format.lindex >= self.files.len() as i32 {
            return DV_E_LINDEX;
        }
        S_OK
    }

    fn stream(&self, index: usize) -> Result<STGMEDIUM> {
        let file = &self.files[index];
        let download = file.download.get_or_init(|| {
            let directory = tempfile::Builder::new()
                .prefix("nexusdesk-android-drag-")
                .tempdir()
                .map_err(|error| error.to_string())?;
            let destination = directory.path().join("content");
            pull_android_drag_file(&self.serial, &file.path, &destination)?;
            if !destination.is_file() {
                return Err(format!("手机项目已不是文件：{}", file.path));
            }
            Ok(Arc::new(directory))
        });
        let result = download
            .as_ref()
            .map_err(Clone::clone)
            .and_then(|directory| {
                open_stream(&directory.path().join("content"))
                    .map(|stream| (directory, stream))
                    .map_err(|error| error.to_string())
            });
        let (directory, stream) = result.map_err(|error| {
            let detail = format!("{}：{error}", file.path);
            log::warn!("无法读取拖出的手机文件：{detail}");
            self.transfer_error.lock().unwrap().get_or_insert(detail);
            Error::from_hresult(STG_E_READFAULT)
        })?;
        let lease: IUnknown = DownloadLease {
            _directory: Arc::clone(directory),
        }
        .into();
        Ok(STGMEDIUM {
            tymed: TYMED_ISTREAM.0 as u32,
            u: STGMEDIUM_0 {
                pstm: ManuallyDrop::new(Some(stream)),
            },
            pUnkForRelease: ManuallyDrop::new(Some(lease)),
        })
    }
}

fn open_stream(path: &Path) -> Result<IStream> {
    let name: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    unsafe {
        SHCreateStreamOnFileEx(
            PCWSTR(name.as_ptr()),
            (STGM_READ | STGM_SHARE_DENY_WRITE).0,
            0,
            false,
            None::<&IStream>,
        )
    }
}

impl IDataObject_Impl for DragDataObject_Impl {
    fn GetData(&self, format: *const FORMATETC) -> Result<STGMEDIUM> {
        let request = unsafe { format.as_ref() }.ok_or(Error::from_hresult(E_POINTER))?;
        match &self.virtual_files {
            Some(files) if request.cfFormat == files.contents_format => {
                files.accepts_contents(request).ok()?;
                files.stream(request.lindex.max(0) as usize)
            }
            _ => unsafe { self.base.GetData(format) },
        }
    }

    fn QueryGetData(&self, format: *const FORMATETC) -> HRESULT {
        match (unsafe { format.as_ref() }, &self.virtual_files) {
            (Some(request), Some(files)) if request.cfFormat == files.contents_format => {
                files.accepts_contents(request)
            }
            (Some(_), _) => unsafe { self.base.QueryGetData(format) },
            (None, _) => E_POINTER,
        }
    }

    fn EnumFormatEtc(&self, direction: u32) -> Result<IEnumFORMATETC> {
        let formats = unsafe { self.base.EnumFormatEtc(direction) }?;
        let Some(files) = &self.virtual_files else {
            return Ok(formats);
        };
        if direction != DATADIR_GET.0 as u32 {
            return Ok(formats);
        }
        let mut entries = vec![FORMATETC {
            cfFormat: files.contents_format,
            dwAspect: DVASPECT_CONTENT.0,
            lindex: -1,
            tymed: TYMED_ISTREAM.0 as u32,
            ..Default::default()
        }];
        let mut entry = [FORMATETC::default()];
        while unsafe { formats.Next(&mut entry, None) } == S_OK {
            entries.push(entry[0]);
        }
        let result = unsafe { SHCreateStdEnumFmtEtc(&entries) };
        for format in entries {
            unsafe { CoTaskMemFree(Some(format.ptd.cast())) };
        }
        result
    }

    fn GetDataHere(&self, format: *const FORMATETC, medium: *mut STGMEDIUM) -> Result<()> {
        unsafe { self.base.GetDataHere(format, medium) }
    }

    fn GetCanonicalFormatEtc(&self, input: *const FORMATETC, output: *mut FORMATETC) -> HRESULT {
        unsafe { self.base.GetCanonicalFormatEtc(input, output) }
    }

    fn SetData(
        &self,
        format: *const FORMATETC,
        medium: *const STGMEDIUM,
        release: BOOL,
    ) -> Result<()> {
        let medium = unsafe { medium.as_ref() }.ok_or(Error::from_hresult(E_POINTER))?;
        unsafe { self.base.SetData(format, medium, release.as_bool()) }
    }

    fn DAdvise(&self, format: *const FORMATETC, flags: u32, sink: Ref<IAdviseSink>) -> Result<u32> {
        unsafe { self.base.DAdvise(format, flags, sink.as_ref()) }
    }

    fn DUnadvise(&self, connection: u32) -> Result<()> {
        unsafe { self.base.DUnadvise(connection) }
    }

    fn EnumDAdvise(&self) -> Result<IEnumSTATDATA> {
        unsafe { self.base.EnumDAdvise() }
    }
}
