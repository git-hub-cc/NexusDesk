use super::*;
use std::fs;
use windows::Win32::System::{
    Com::TYMED_HGLOBAL,
    Ole::{OleInitialize, OleUninitialize, ReleaseStgMedium},
};
use windows::core::Interface;
use windows::Win32::{
    Foundation::{HWND, POINTL},
    System::{
        Com::IBindCtx,
        Ole::{DROPEFFECT_COPY, IDropTarget},
        SystemServices::{MK_LBUTTON, MODIFIERKEYS_FLAGS},
    },
    UI::{
        Shell::{IShellFolder, SHBindToParent, SHParseDisplayName},
        WindowsAndMessaging::{DispatchMessageW, MSG, PM_REMOVE, PeekMessageW},
    },
};

#[test]
fn virtual_drag_advertises_windows_formats_and_keeps_the_download_while_reading() {
    let files = file_descriptors(vec![
        "/Download/中文.txt".into(),
        "/Pictures/中文.TXT".into(),
    ])
    .unwrap();
    let renamed = files[1].descriptor.cFileName;
    let end = renamed.iter().position(|&unit| unit == 0).unwrap();
    assert_eq!(String::from_utf16(&renamed[..end]).unwrap(), "中文 (2).TXT");
    assert!(files.iter().all(|file| file.download.get().is_none()));

    let directory = tempfile::tempdir().unwrap();
    let source = directory.path().join("content");
    fs::write(&source, b"android drag fixture").unwrap();
    files[0].download.set(Ok(Arc::new(directory))).unwrap();

    unsafe {
        OleInitialize(None).unwrap();
        let descriptor_format = clipboard_format(CFSTR_FILEDESCRIPTORW).unwrap();
        let contents_format = clipboard_format(CFSTR_FILECONTENTS).unwrap();
        let error = Arc::new(Mutex::new(None));
        let (state, _) = watch::channel(TransferState::Ready);
        let object = data_object("test".into(), files, &[], error.clone(), state).unwrap();
        let enumeration = object.EnumFormatEtc(DATADIR_GET.0 as u32).unwrap();
        let mut advertised = HashSet::new();
        let mut entry = [FORMATETC::default()];
        while enumeration.Next(&mut entry, None) == S_OK {
            advertised.insert(entry[0].cfFormat);
            CoTaskMemFree(Some(entry[0].ptd.cast()));
        }
        assert!(advertised.contains(&descriptor_format));
        assert!(advertised.contains(&contents_format));

        let mut request = FORMATETC {
            cfFormat: contents_format,
            dwAspect: DVASPECT_CONTENT.0,
            lindex: 1,
            tymed: TYMED_ISTREAM.0 as u32,
            ..Default::default()
        };
        assert_eq!(object.QueryGetData(&request), S_OK);
        assert!(error.lock().unwrap().is_none());
        request.lindex = 2;
        assert_eq!(object.QueryGetData(&request), DV_E_LINDEX);
        request.lindex = 0;
        request.tymed = TYMED_HGLOBAL.0 as u32;
        assert_eq!(object.QueryGetData(&request), DV_E_TYMED);
        request.tymed = TYMED_ISTREAM.0 as u32;

        let mut medium = object.GetData(&request).unwrap();
        drop(enumeration);
        drop(object);
        assert!(source.is_file());
        let mut buffer = [0u8; 20];
        let mut read = 0;
        medium
            .u
            .pstm
            .as_ref()
            .unwrap()
            .Read(
                buffer.as_mut_ptr().cast(),
                buffer.len() as u32,
                Some(&mut read),
            )
            .ok()
            .unwrap();
        assert_eq!(&buffer[..read as usize], b"android drag fixture");
        ReleaseStgMedium(&mut medium);
        assert!(!source.exists());
        OleUninitialize();
    }
}

#[test]
fn virtual_drag_copies_through_the_windows_shell_folder_drop_target() {
    let destination = tempfile::tempdir().unwrap();
    let names = ["中文.txt", "example.txt"];
    let files = file_descriptors(names.map(|name| format!("/Download/{name}")).to_vec()).unwrap();
    for (file, name) in files.iter().zip(names) {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("content"), name).unwrap();
        file.download.set(Ok(Arc::new(directory))).unwrap();
    }
    let folder: Vec<u16> = destination
        .path()
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect();
    let (state, status) = watch::channel(TransferState::Ready);
    let (object, _apartment) = tauri::async_runtime::block_on(prepare(
        "test".into(),
        files,
        Vec::new(),
        Arc::new(Mutex::new(None)),
        state,
    ))
    .unwrap();
    unsafe {
        OleInitialize(None).unwrap();
        let mut id = std::ptr::null_mut();
        SHParseDisplayName(PCWSTR(folder.as_ptr()), None::<&IBindCtx>, &mut id, 0, None).unwrap();
        let mut child = std::ptr::null_mut();
        let parent: IShellFolder = SHBindToParent(id, Some(&mut child)).unwrap();
        let target: IDropTarget = parent
            .GetUIObjectOf(HWND::default(), &[child], None)
            .unwrap();
        CoTaskMemFree(Some(id.cast()));
        let object = object.resolve().unwrap();
        let asynchronous = object.cast::<IDataObjectAsyncCapability>().unwrap();
        assert!(asynchronous.GetAsyncMode().unwrap().as_bool());
        let mut effect = DROPEFFECT_COPY;
        let point = POINTL::default();
        target
            .DragEnter(&object, MK_LBUTTON, point, &mut effect)
            .unwrap();
        assert_eq!(effect, DROPEFFECT_COPY);
        target
            .Drop(&object, MODIFIERKEYS_FLAGS(0), point, &mut effect)
            .unwrap();
        assert_eq!(effect, DROPEFFECT_COPY);

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while *status.borrow() != TransferState::Finished(S_OK)
            || !names.iter().all(|name| {
                fs::read(destination.path().join(name)).is_ok_and(|data| data == name.as_bytes())
            })
        {
            assert!(
                std::time::Instant::now() < deadline,
                "Windows Shell 未复制全部拖放文件"
            );
            let mut message = MSG::default();
            while PeekMessageW(&mut message, None, 0, 0, PM_REMOVE).as_bool() {
                DispatchMessageW(&message);
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        drop((asynchronous, object, target, parent));
        OleUninitialize();
    }
}

#[test]
fn local_drag_can_enable_async_shell_copy() {
    let files = crate::commands::clipboard::clipboard_cmds::encode_file_drop(&["C:\\example.txt".into()])
        .unwrap();
    unsafe {
        OleInitialize(None).unwrap();
        let object = super::super::native::local_data_object(&files, &[], true).unwrap();
        let asynchronous = object.cast::<IDataObjectAsyncCapability>().unwrap();
        assert!(asynchronous.GetAsyncMode().unwrap().as_bool());
        drop((asynchronous, object));
        OleUninitialize();
    }
}
