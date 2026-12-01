use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::future::Future;
use std::io::Write;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{SystemTime, UNIX_EPOCH};

type SongLock = tokio::sync::Mutex<()>;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum LyricStatus {
    Success,
    Missing,
    Failed,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct LyricRecord {
    version: u8,
    id: String,
    status: LyricStatus,
    lyric: Option<String>,
    tlyric: Option<String>,
    error: Option<String>,
    fetched_at: u64,
}

fn song_lock(directory: &Path, id: &str) -> Result<Arc<SongLock>, String> {
    static LOCKS: OnceLock<Mutex<HashMap<std::path::PathBuf, Weak<SongLock>>>> = OnceLock::new();
    let mut locks = LOCKS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .map_err(|e| e.to_string())?;
    locks.retain(|_, value| value.strong_count() > 0);
    let key = directory.join(format!("{id}.json"));
    if let Some(lock) = locks.get(&key).and_then(Weak::upgrade) {
        return Ok(lock);
    }
    let lock = Arc::new(SongLock::new(()));
    locks.insert(key, Arc::downgrade(&lock));
    Ok(lock)
}

async fn cached_lyrics<F, Fut>(
    directory: &Path,
    id: &str,
    fetch: F,
) -> Result<Option<String>, String>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<(Option<String>, Option<String>), String>>,
{
    if id.is_empty() || !id.bytes().all(|byte| byte.is_ascii_digit()) {
        return Ok(None);
    }
    // 下载、历史补齐和歌词面板可能同时访问同一首歌，只允许一次网络请求。
    let lock = song_lock(directory, id)?;
    let _guard = lock.lock().await;
    let path = directory.join(format!("{id}.json"));
    match std::fs::read(&path) {
        Ok(bytes) => {
            if let Ok(record) = serde_json::from_slice::<LyricRecord>(&bytes)
                && record.version == 1
                && record.id == id
            {
                return match record.status {
                    LyricStatus::Success => Ok(record.lyric),
                    LyricStatus::Missing => Ok(None),
                    LyricStatus::Failed => Err(record
                        .error
                        .unwrap_or_else(|| "歌词请求失败（已记录）".into())),
                };
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("读取歌词记录失败：{error}")),
    }
    let mut record = LyricRecord {
        version: 1,
        id: id.into(),
        status: LyricStatus::Missing,
        lyric: None,
        tlyric: None,
        error: None,
        fetched_at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs(),
    };
    match fetch().await {
        Ok((lyric, translation)) => {
            record.lyric = lyric.filter(|text| !text.trim().is_empty());
            record.tlyric = translation.filter(|text| !text.trim().is_empty());
            if record.lyric.is_some() {
                record.status = LyricStatus::Success;
            }
        }
        Err(error) => {
            record.status = LyricStatus::Failed;
            record.error = Some(error);
        }
    }
    std::fs::create_dir_all(directory).map_err(|e| format!("创建歌词目录失败：{e}"))?;
    // 先写临时文件再替换，避免退出或断电后留下半份 JSON。
    let mut file = tempfile::NamedTempFile::new_in(directory).map_err(|e| e.to_string())?;
    serde_json::to_writer_pretty(file.as_file_mut(), &record).map_err(|e| e.to_string())?;
    file.flush().map_err(|e| e.to_string())?;
    file.as_file().sync_all().map_err(|e| e.to_string())?;
    file.persist(path)
        .map_err(|e| format!("保存歌词记录失败：{e}"))?;
    match record.status {
        LyricStatus::Success => Ok(record.lyric),
        LyricStatus::Missing => Ok(None),
        LyricStatus::Failed => Err(record.error.unwrap_or_default()),
    }
}

fn parse_response(data: serde_json::Value) -> Result<(Option<String>, Option<String>), String> {
    if data["code"].as_u64() != Some(200) {
        return Err(format!("歌词服务返回异常：{}", data["code"]));
    }
    let text = |pointer| {
        data.pointer(pointer)
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned)
    };
    Ok((text("/lrc/lyric"), text("/tlyric/lyric")))
}

pub(super) async fn get_lyrics(directory: &Path, id: &str) -> Result<Option<String>, String> {
    cached_lyrics(&directory.join("lyrics"), id, || async {
        let data = super::music_client()?
            .get("https://music.163.com/api/song/lyric")
            .query(&[("id", id), ("lv", "-1"), ("tv", "-1")])
            .header("Referer", "https://music.163.com/")
            .timeout(std::time::Duration::from_secs(10))
            .send()
            .await
            .map_err(|e| e.to_string())?
            .error_for_status()
            .map_err(|e| e.to_string())?
            .json()
            .await
            .map_err(|e| e.to_string())?;
        parse_response(data)
    })
    .await
}

pub(super) fn backfill(directory: std::path::PathBuf, ids: Vec<String>) {
    use std::sync::atomic::{AtomicBool, Ordering};
    static RUNNING: AtomicBool = AtomicBool::new(false);
    if ids.is_empty()
        || RUNNING
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
    {
        return;
    }
    tauri::async_runtime::spawn(async move {
        struct Reset;
        impl Drop for Reset {
            fn drop(&mut self) {
                RUNNING.store(false, Ordering::Release);
            }
        }
        let _reset = Reset;
        // 后台逐首补齐，不阻塞曲库展示；成功、空歌词和失败记录都会复用。
        for id in ids {
            let _ = get_lyrics(&directory, &id).await;
        }
    });
}
