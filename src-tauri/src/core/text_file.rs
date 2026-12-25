use std::borrow::Cow;
use std::fs::{self, Metadata};
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};

pub const CONFLICT: &str = "FILE_CONFLICT: 文件已被其他程序修改，自动保存已暂停";

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TextEncoding {
    Utf8,
    Utf8Bom,
    Utf16Le,
    Utf16Be,
    Utf16LeNoBom,
    Utf16BeNoBom,
    Gb18030,
}

impl TextEncoding {
    const UTF16_LE_BOM: [u8; 2] = [0xff, 0xfe];
    const UTF16_BE_BOM: [u8; 2] = [0xfe, 0xff];
    const UTF8_BOM: [u8; 3] = [0xef, 0xbb, 0xbf];

    fn write(self, destination: &mut impl Write, content: &str) -> io::Result<()> {
        let (bom, encode): (_, fn(u16) -> [u8; 2]) = match self {
            Self::Utf8 => return destination.write_all(content.as_bytes()),
            Self::Utf8Bom => {
                destination.write_all(&Self::UTF8_BOM)?;
                return destination.write_all(content.as_bytes());
            }
            Self::Gb18030 => {
                let (bytes, _, had_errors) = encoding_rs::GB18030.encode(content);
                if had_errors {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "目标编码无法表示文件中的字符",
                    ));
                }
                return destination.write_all(&bytes);
            }
            Self::Utf16Le => (Self::UTF16_LE_BOM.as_slice(), u16::to_le_bytes),
            Self::Utf16Be => (Self::UTF16_BE_BOM.as_slice(), u16::to_be_bytes),
            Self::Utf16LeNoBom => (&[][..], u16::to_le_bytes),
            Self::Utf16BeNoBom => (&[][..], u16::to_be_bytes),
        };
        let mut buffered = BufWriter::new(destination);
        buffered.write_all(bom)?;
        for unit in content.encode_utf16() {
            buffered.write_all(&encode(unit))?;
        }
        buffered.flush()
    }
}

pub(crate) const INVALID_ENCODING: &str = "TEXT_ENCODING: 无法按当前编码读取文件";

pub(crate) fn bom_encoding(bytes: &[u8]) -> Option<TextEncoding> {
    if bytes.starts_with(&TextEncoding::UTF16_LE_BOM) {
        Some(TextEncoding::Utf16Le)
    } else if bytes.starts_with(&TextEncoding::UTF16_BE_BOM) {
        Some(TextEncoding::Utf16Be)
    } else if bytes.starts_with(&TextEncoding::UTF8_BOM) {
        Some(TextEncoding::Utf8Bom)
    } else {
        None
    }
}

pub(crate) fn decode(
    bytes: Vec<u8>,
    selected: Option<TextEncoding>,
) -> Result<(String, TextEncoding), String> {
    if bytes.starts_with(&[0xff, 0xfe, 0, 0]) || bytes.starts_with(&[0, 0, 0xfe, 0xff]) {
        return Err("不支持 UTF-32 编码".into());
    }
    let encoding = selected
        .or_else(|| bom_encoding(&bytes))
        .unwrap_or(TextEncoding::Utf8);
    let (bom, decode_unit, no_bom): (_, fn([u8; 2]) -> u16, _) = match encoding {
        TextEncoding::Utf8 | TextEncoding::Utf8Bom => {
            let (content, detected) = if encoding == TextEncoding::Utf8Bom
                && bytes.starts_with(&TextEncoding::UTF8_BOM)
            {
                (
                    String::from_utf8(bytes[3..].to_vec()),
                    TextEncoding::Utf8Bom,
                )
            } else {
                (String::from_utf8(bytes), TextEncoding::Utf8)
            };
            return content
                .map(|content| (content, detected))
                .map_err(|_| INVALID_ENCODING.into());
        }
        TextEncoding::Gb18030 => {
            return encoding_rs::GB18030
                .decode_without_bom_handling_and_without_replacement(&bytes)
                .map(Cow::into_owned)
                .map(|content| (content, encoding))
                .ok_or_else(|| INVALID_ENCODING.into());
        }
        TextEncoding::Utf16Le | TextEncoding::Utf16LeNoBom => (
            TextEncoding::UTF16_LE_BOM,
            u16::from_le_bytes,
            TextEncoding::Utf16LeNoBom,
        ),
        TextEncoding::Utf16Be | TextEncoding::Utf16BeNoBom => (
            TextEncoding::UTF16_BE_BOM,
            u16::from_be_bytes,
            TextEncoding::Utf16BeNoBom,
        ),
    };
    let (bytes, encoding) = if encoding == no_bom {
        (bytes.as_slice(), no_bom)
    } else if let Some(without_bom) = bytes.strip_prefix(&bom) {
        (without_bom, encoding)
    } else {
        (bytes.as_slice(), no_bom)
    };
    let pairs = bytes.chunks_exact(2);
    if !pairs.remainder().is_empty() {
        return Err(INVALID_ENCODING.into());
    }
    char::decode_utf16(pairs.map(|pair| decode_unit([pair[0], pair[1]])))
        .collect::<Result<String, _>>()
        .map(|content| (content, encoding))
        .map_err(|_| INVALID_ENCODING.into())
}

pub fn version(content: &str) -> String {
    byte_version(content.as_bytes())
}

pub(crate) fn byte_version(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

pub fn metadata(path: &Path) -> Result<Option<Metadata>, String> {
    match fs::metadata(path) {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

pub fn unchanged(before: &Option<Metadata>, after: &Option<Metadata>) -> bool {
    match (before, after) {
        (None, None) => true,
        (Some(before), Some(after)) => {
            before.len() == after.len()
                && before.modified().ok() == after.modified().ok()
                && before.created().ok() == after.created().ok()
        }
        _ => false,
    }
}

#[cfg(unix)]
fn has_multiple_links(path: &Path) -> Result<bool, String> {
    use std::os::unix::fs::MetadataExt;
    Ok(fs::metadata(path)
        .map_err(|error| error.to_string())?
        .nlink()
        > 1)
}

#[cfg(windows)]
fn windows_file_info(
    file: &fs::File,
) -> Result<windows_sys::Win32::Storage::FileSystem::BY_HANDLE_FILE_INFORMATION, String> {
    use std::os::windows::io::AsRawHandle;
    let mut info = std::mem::MaybeUninit::<
        windows_sys::Win32::Storage::FileSystem::BY_HANDLE_FILE_INFORMATION,
    >::uninit();
    let result = unsafe {
        windows_sys::Win32::Storage::FileSystem::GetFileInformationByHandle(
            file.as_raw_handle() as _,
            info.as_mut_ptr(),
        )
    };
    if result == 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    Ok(unsafe { info.assume_init() })
}

#[cfg(windows)]
fn has_multiple_links(path: &Path) -> Result<bool, String> {
    let file = fs::File::open(path).map_err(|error| error.to_string())?;
    Ok(windows_file_info(&file)?.nNumberOfLinks > 1)
}

pub fn metadata_stamp(path: &Path) -> Option<String> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_READ_ATTRIBUTES;
        if let Ok(file) = fs::OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .open(path)
            && let Ok(info) = windows_file_info(&file)
        {
            return Some(format!(
                "{}:{}:{}:{}:{}:{}:{}:{}:{}",
                info.nFileSizeHigh,
                info.nFileSizeLow,
                info.ftLastWriteTime.dwHighDateTime,
                info.ftLastWriteTime.dwLowDateTime,
                info.ftCreationTime.dwHighDateTime,
                info.ftCreationTime.dwLowDateTime,
                info.dwVolumeSerialNumber,
                info.nFileIndexHigh,
                info.nFileIndexLow
            ));
        }
    }
    let meta = fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some(format!(
            "{}:{modified:?}:{}:{}:{}:{}",
            meta.len(),
            meta.dev(),
            meta.ino(),
            meta.ctime(),
            meta.ctime_nsec()
        ))
    }
    #[cfg(not(unix))]
    Some(format!(
        "{}:{modified:?}:{:?}",
        meta.len(),
        meta.created().ok()
    ))
}

pub struct PreparedWrite {
    original: PathBuf,
    target: PathBuf,
    temporary: tempfile::TempPath,
    before: Option<Metadata>,
}

pub(crate) fn prepare_write(
    path: &Path,
    content: &str,
    encoding: TextEncoding,
    before: &Option<Metadata>,
) -> Result<PreparedWrite, String> {
    // 跟随文件链接写入目标，避免原子替换意外将链接本身变成普通文件。
    let target = if before.is_some() {
        path.canonicalize().map_err(|error| error.to_string())?
    } else {
        path.to_path_buf()
    };
    let parent = target
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    if before
        .as_ref()
        .is_some_and(|meta| meta.permissions().readonly())
    {
        return Err("文件为只读，无法保存".into());
    }
    #[cfg(unix)]
    if before.is_some() {
        // 原子替换只要求目录可写，仍需校验原文件的写权限（包括 ACL）。
        fs::OpenOptions::new()
            .write(true)
            .open(&target)
            .map_err(|error| error.to_string())?;
    }
    let mut temporary = tempfile::Builder::new()
        .prefix(".nexusdesk-save-")
        .tempfile_in(parent)
        .map_err(|error| error.to_string())?;
    encoding
        .write(&mut temporary, content)
        .map_err(|error| error.to_string())?;
    temporary.flush().map_err(|error| error.to_string())?;
    if let Some(before) = before {
        #[cfg(unix)]
        {
            use std::os::unix::fs::{MetadataExt, PermissionsExt};
            let source = path.canonicalize().map_err(|error| error.to_string())?;
            let result = unsafe {
                libc::fchown(
                    std::os::fd::AsRawFd::as_raw_fd(temporary.as_file()),
                    before.uid(),
                    before.gid(),
                )
            };
            if result != 0 {
                let error = std::io::Error::last_os_error();
                if error.raw_os_error() != Some(libc::EPERM) {
                    return Err(error.to_string());
                }
            }
            // 共享文件可能无法保留所有者；变更所有者后不能继承特权位。
            let permissions = if result == 0 {
                before.permissions()
            } else {
                fs::Permissions::from_mode(before.mode() & !0o6000)
            };
            temporary
                .as_file()
                .set_permissions(permissions)
                .map_err(|error| error.to_string())?;
            for attribute in xattr::list(&source).map_err(|error| error.to_string())? {
                if let Some(value) =
                    xattr::get(&source, &attribute).map_err(|error| error.to_string())?
                {
                    xattr::set(temporary.path(), &attribute, &value)
                        .map_err(|error| error.to_string())?;
                }
            }
        }
        #[cfg(not(unix))]
        temporary
            .as_file()
            .set_permissions(before.permissions())
            .map_err(|error| error.to_string())?;
    }
    Ok(PreparedWrite {
        original: path.to_path_buf(),
        target,
        temporary: temporary.into_temp_path(),
        before: before.clone(),
    })
}

impl PreparedWrite {
    pub(crate) fn version(&self) -> Result<String, String> {
        let file = fs::File::open(&self.temporary).map_err(|error| error.to_string())?;
        let mut hash = blake3::Hasher::new();
        hash.update_reader(file)
            .map_err(|error| error.to_string())?;
        Ok(hash.finalize().to_hex().to_string())
    }

    pub fn commit(self) -> Result<(), String> {
        let Self {
            original,
            target,
            temporary,
            before,
        } = self;
        // 不强制每次刷盘；替换前再次检查，缩小外部写入的竞争窗口。
        if !unchanged(&before, &metadata(&original)?) {
            return Err(CONFLICT.into());
        }
        if before.is_some() && has_multiple_links(&target)? {
            // 硬链接共享 inode，必须原位更新，原子替换会让其他链接留在旧内容。
            let content = fs::read(&temporary).map_err(|error| error.to_string())?;
            let mut file = fs::OpenOptions::new()
                .write(true)
                .open(&target)
                .map_err(|error| error.to_string())?;
            file.set_len(0).map_err(|error| error.to_string())?;
            file.write_all(&content)
                .map_err(|error| error.to_string())?;
            file.flush().map_err(|error| error.to_string())?;
            return Ok(());
        }
        #[cfg(windows)]
        if before.is_some() {
            use std::os::windows::ffi::OsStrExt;
            let destination: Vec<u16> = target.as_os_str().encode_wide().chain(Some(0)).collect();
            let source: Vec<u16> = temporary.as_os_str().encode_wide().chain(Some(0)).collect();
            // ReplaceFileW 保留目标文件的 ACL 等元数据；失败时保留原文件。
            let result = unsafe {
                windows_sys::Win32::Storage::FileSystem::ReplaceFileW(
                    destination.as_ptr(),
                    source.as_ptr(),
                    std::ptr::null(),
                    0,
                    std::ptr::null(),
                    std::ptr::null(),
                )
            };
            return if result == 0 {
                Err(std::io::Error::last_os_error().to_string())
            } else {
                Ok(())
            };
        }
        if before.is_none() {
            temporary
                .persist_noclobber(&target)
                .map_err(|error| error.to_string())?;
        } else {
            temporary
                .persist(&target)
                .map_err(|error| error.to_string())?;
        }
        Ok(())
    }
}
