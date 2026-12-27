use sha2::{Digest, Sha256};
use std::{path::PathBuf, time::Duration};
use tauri::Manager;
use tokio::io::AsyncWriteExt;

const REVISION: &str = "a4fdde3cee3c39fa6ccb9b7a98f344fa55ffff6a";
const FILES: [(&str, usize, &str); 4] = [
    (
        "ch_PP-OCRv4_det_infer.onnx",
        4_745_517,
        "d2a7720d45a54257208b1e13e36a8479894cb74155a5efe29462512d42f49da9",
    ),
    (
        "ch_PP-OCRv4_rec_infer.onnx",
        10_857_958,
        "48fc40f24f6d2a207a2b1091d3437eb3cc3eb6b676dc3ef9c37384005483683b",
    ),
    (
        "cls.onnx",
        585_532,
        "e47acedf663230f8863ff1ab0e64dd2d82b838fceb5957146dab185a89d6215c",
    ),
    (
        "keys.txt",
        26_249,
        "28b2362ad4ab2dc38769aa72feb535e3a9ddb3fd2a7585a05920e6393b1dc7f7",
    ),
];

pub(super) async fn prepare(
    app: &tauri::AppHandle,
    progress: impl Fn(u8),
) -> Result<PathBuf, String> {
    let bundled = app
        .path()
        .resource_dir()
        .map_err(|error| error.to_string())?
        .join("resources/ocr");
    if FILES
        .iter()
        .all(|(name, _, _)| bundled.join(name).is_file())
    {
        return Ok(bundled);
    }

    let directory = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("models")
        .join("pp-ocrv4")
        .join(REVISION);
    tokio::fs::create_dir_all(&directory)
        .await
        .map_err(|error| error.to_string())?;
    let total: usize = FILES.iter().map(|(_, size, _)| size).sum();
    let mut prepared = 0;
    let mut missing = Vec::new();
    for (name, size, checksum) in FILES {
        let path = directory.join(name);
        let valid = match tokio::fs::metadata(&path).await {
            Ok(metadata) if metadata.len() == size as u64 && metadata.is_file() => {
                tokio::fs::read(&path).await.is_ok_and(|bytes| {
                    bytes.len() == size && format!("{:x}", Sha256::digest(&bytes)) == checksum
                })
            }
            _ => false,
        };
        if valid {
            prepared += size;
        } else {
            missing.push((path, name, size, checksum));
        }
    }
    if missing.is_empty() {
        return Ok(directory);
    }

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|error| error.to_string())?;
    let mut percent = (prepared * 100 / total) as u8;
    progress(percent);
    for (path, name, size, checksum) in missing {
        let download = async {
            let url = format!(
                "https://raw.githubusercontent.com/git-hub-cc/NexusDesk/{REVISION}/src-tauri/resources/ocr/{name}"
            );
            let mut response = client.get(url).send().await?.error_for_status()?;
            let (file, temporary) = tempfile::NamedTempFile::new_in(&directory)?.into_parts();
            let mut file = tokio::fs::File::from_std(file);
            let mut hash = Sha256::new();
            let mut received = 0;
            while let Some(chunk) = response.chunk().await? {
                received += chunk.len();
                if received > size {
                    return Err("文件大小不符".into());
                }
                hash.update(&chunk);
                file.write_all(&chunk).await?;
                let next = ((prepared + received) * 100 / total).min(99) as u8;
                if next > percent {
                    percent = next;
                    progress(percent);
                }
            }
            if received != size || format!("{:x}", hash.finalize()) != checksum {
                return Err("文件校验失败".into());
            }
            file.flush().await?;
            file.sync_all().await?;
            drop(file);
            temporary.persist(&path)?;
            Ok::<(), Box<dyn std::error::Error + Send + Sync>>(())
        };
        download.await.map_err(|error| {
            format!("下载 OCR 模型文件 {name} 失败：{error}。请检查网络后重试。")
        })?;
        prepared += size;
    }
    progress(100);
    Ok(directory)
}
