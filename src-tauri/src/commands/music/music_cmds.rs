use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[path = "music_lyrics.rs"]
mod lyrics_cache;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MusicTrack {
    pub(crate) id: String,
    pub(crate) title: String,
    pub(crate) artist: String,
    pub(crate) album: String,
    pub(crate) duration: u64,
    pub(crate) path: Option<String>,
    #[serde(default)]
    pub(crate) cover_path: Option<String>,
}

fn music_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client);
    }
    let client = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36")
        .connect_timeout(std::time::Duration::from_secs(5))
        .timeout(std::time::Duration::from_secs(20)).build().map_err(|e| e.to_string())?;
    Ok(CLIENT.get_or_init(|| client))
}

#[tauri::command]
pub async fn music_cover_url(id: String) -> Result<Option<String>, String> {
    if id.is_empty() || !id.bytes().all(|byte| byte.is_ascii_digit()) {
        return Ok(None);
    }
    let data: serde_json::Value = music_client()?
        .get("https://music.163.com/api/song/detail/")
        .query(&[("id", id.clone()), ("ids", format!("[{id}]"))])
        .header("Referer", "https://music.163.com/")
        .send()
        .await
        .map_err(|e| e.to_string())?
        .error_for_status()
        .map_err(|e| e.to_string())?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    Ok(data
        .pointer("/songs/0/album/picUrl")
        .and_then(serde_json::Value::as_str)
        .and_then(|url| reqwest::Url::parse(url).ok())
        .and_then(|mut url| {
            if url.scheme() == "http" {
                url.set_scheme("https").ok()?;
            }
            if url.scheme() != "https" || url.host_str().is_none() {
                return None;
            }
            url.query_pairs_mut().append_pair("param", "300y300");
            Some(url.to_string())
        }))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MusicChorus {
    pub(crate) start_time: u64,
    pub(crate) end_time: u64,
}

#[tauri::command]
pub async fn music_chorus(id: String) -> Result<Option<MusicChorus>, String> {
    if id.is_empty() || !id.bytes().all(|byte| byte.is_ascii_digit()) {
        return Ok(None);
    }
    let data: serde_json::Value = music_client()?
        .get("https://music.163.com/api/song/chorus")
        .query(&[("ids", format!("[{id}]"))])
        .header("Referer", "https://music.163.com/")
        .timeout(std::time::Duration::from_secs(5))
        .send()
        .await
        .map_err(|e| e.to_string())?
        .error_for_status()
        .map_err(|e| e.to_string())?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    if data["code"].as_u64() != Some(200) {
        return Err("获取副歌时间失败".into());
    }
    Ok(data
        .get("chorus")
        .or_else(|| data.get("data"))
        .and_then(serde_json::Value::as_array)
        .and_then(|items| {
            items.iter().find(|item| {
                item["id"]
                    .as_u64()
                    .map(|value| value.to_string())
                    .as_deref()
                    == Some(id.as_str())
            })
        })
        .and_then(|item| {
            let start_time = item["startTime"].as_u64()?;
            let end_time = item["endTime"].as_u64()?;
            (end_time > start_time).then_some(MusicChorus {
                start_time,
                end_time,
            })
        }))
}

#[tauri::command]
pub async fn music_lyric(id: String) -> Result<Option<String>, String> {
    lyrics_cache::get_lyrics(&music_dir()?, &id).await
}

pub(in crate::commands) fn music_dir() -> Result<PathBuf, String> {
    let directory = dirs::home_dir()
        .ok_or("Cannot find home directory")?
        .join(".nexus")
        .join("music");
    std::fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
    Ok(directory)
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MusicPlaylist {
    pub id: String,
    pub name: String,
    pub track_ids: Vec<String>,
    #[serde(default)]
    pub track_metadata: std::collections::HashMap<String, MusicPlaylistTrack>,
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
pub struct MusicPlaylistTrack {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration: u64,
}

fn playlist_file() -> Result<PathBuf, String> {
    let path = music_dir()?.join("playlists.json");
    Ok(path)
}

#[tauri::command]
pub fn list_music_playlists() -> Result<Vec<MusicPlaylist>, String> {
    let path = playlist_file()?;
    if !path.is_file() {
        return Ok(Vec::new());
    }
    serde_json::from_slice(&std::fs::read(path).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_music_playlists(
    playlists: Vec<MusicPlaylist>,
    expected: Option<Vec<MusicPlaylist>>,
) -> Result<(), String> {
    with_playlist_lock(|| {
        if let Some(expected) = expected
            && list_music_playlists()? != expected
        {
            return Err("CONFLICT: 歌单已更新，请在刷新后重新操作".into());
        }
        write_playlists(&playlists)
    })
}

fn write_playlists(playlists: &[MusicPlaylist]) -> Result<(), String> {
    use std::io::Write;
    let path = playlist_file()?;
    let mut file =
        tempfile::NamedTempFile::new_in(path.parent().unwrap()).map_err(|e| e.to_string())?;
    serde_json::to_writer_pretty(&mut file, playlists).map_err(|e| e.to_string())?;
    file.flush().map_err(|e| e.to_string())?;
    file.as_file().sync_all().map_err(|e| e.to_string())?;
    file.persist(path).map_err(|e| e.to_string())?;
    Ok(())
}

fn with_playlist_lock<T, E: From<String>>(
    operation: impl FnOnce() -> Result<T, E>,
) -> Result<T, E> {
    let path = playlist_file().map_err(E::from)?.with_extension("lock");
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
        .map_err(|e| E::from(e.to_string()))?;
    lock.lock().map_err(|e| E::from(e.to_string()))?;
    operation()
}

pub(crate) fn update_music_playlists<T, E: From<String>>(
    edit: impl FnOnce(&mut Vec<MusicPlaylist>) -> Result<T, E>,
) -> Result<T, E> {
    with_playlist_lock(|| {
        let mut playlists = list_music_playlists().map_err(E::from)?;
        let result = edit(&mut playlists)?;
        write_playlists(&playlists).map_err(E::from)?;
        Ok(result)
    })
}

#[tauri::command]
pub fn delete_local_music(id: String) -> Result<(), String> {
    let directory = music_dir()?;
    // 导入曲目使用其媒体库路径作为 ID。
    let imported = PathBuf::from(&id);
    if imported.is_absolute() {
        let path = imported.canonicalize().map_err(|e| e.to_string())?;
        let root = directory.canonicalize().map_err(|e| e.to_string())?;
        if path.parent() != Some(root.as_path())
            || !path.is_file()
            || !path.extension().and_then(|v| v.to_str()).is_some_and(|v| {
                crate::commands::media::media_import::AUDIO_EXTENSIONS
                    .contains(&v.to_ascii_lowercase().as_str())
            })
        {
            return Err("只能删除本地曲库中的歌曲".into());
        }
        let cover = crate::commands::media::media_import::matching_cover(&path);
        std::fs::remove_file(&path).map_err(|e| e.to_string())?;
        if let Some(cover) = cover {
            std::fs::remove_file(cover).map_err(|e| e.to_string())?;
        }
        let sidecar = path.with_extension("json");
        if sidecar.is_file() {
            std::fs::remove_file(sidecar).map_err(|e| e.to_string())?;
        }
        return Ok(());
    }
    let prefix = format!("{id} - ");
    let mut deleted = false;
    for entry in std::fs::read_dir(&directory).map_err(|e| e.to_string())? {
        let path = entry.map_err(|e| e.to_string())?.path();
        if path
            .extension()
            .and_then(|v| v.to_str())
            .is_some_and(|ext| {
                ["mp3", "flac", "m4a", "ogg", "wav", "aac"]
                    .contains(&ext.to_ascii_lowercase().as_str())
            })
            && path
                .file_stem()
                .and_then(|v| v.to_str())
                .is_some_and(|stem| stem.starts_with(&prefix))
        {
            if std::fs::read(path.with_extension("json"))
                .ok()
                .and_then(|bytes| serde_json::from_slice::<MusicTrack>(&bytes).ok())
                .is_some_and(|saved| PathBuf::from(saved.id).is_absolute())
            {
                continue;
            }
            std::fs::remove_file(&path).map_err(|e| e.to_string())?;
            if let Some(cover) = crate::commands::media::media_import::matching_cover(&path) {
                std::fs::remove_file(cover).map_err(|e| e.to_string())?;
            }
            let sidecar = path.with_extension("json");
            if sidecar.is_file() {
                std::fs::remove_file(sidecar).map_err(|e| e.to_string())?;
            }
            deleted = true;
        }
    }
    if deleted {
        Ok(())
    } else {
        Err("本地歌曲文件不存在".into())
    }
}

fn safe_filename(value: &str) -> String {
    let cleaned: String = value
        .chars()
        .map(|ch| {
            if ch.is_control() || "<>:\"/\\|?*".contains(ch) {
                '_'
            } else {
                ch
            }
        })
        .collect();
    cleaned
        .trim_matches([' ', '.'])
        .chars()
        .take(100)
        .collect::<String>()
}

fn audio_extension(
    url: &reqwest::Url,
    content_type: Option<&reqwest::header::HeaderValue>,
) -> &'static str {
    if let Some(extension) = url
        .path_segments()
        .and_then(Iterator::last)
        .and_then(|name| {
            name.rsplit_once('.')
                .map(|(_, ext)| ext.to_ascii_lowercase())
        })
    {
        match extension.as_str() {
            "mp3" => return "mp3",
            "flac" => return "flac",
            "m4a" => return "m4a",
            "ogg" => return "ogg",
            "wav" => return "wav",
            "aac" => return "aac",
            _ => {}
        }
    }
    match content_type
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
    {
        "audio/flac" => "flac",
        "audio/mp4" | "audio/x-m4a" => "m4a",
        "audio/ogg" => "ogg",
        "audio/wav" | "audio/x-wav" => "wav",
        "audio/aac" => "aac",
        _ => "mp3",
    }
}

fn existing_track(
    directory: &std::path::Path,
    id: &str,
    title: &str,
    artist: &str,
) -> Result<Option<MusicTrack>, String> {
    let prefix = format!("{id} - ");
    for entry in std::fs::read_dir(directory).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path();
        let extension = path
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !["mp3", "flac", "m4a", "ogg", "wav", "aac"].contains(&extension.as_str()) {
            continue;
        }
        let Some(file_name) = path.file_stem().and_then(|value| value.to_str()) else {
            continue;
        };
        if file_name.starts_with(&prefix) {
            let track = restore_metadata(MusicTrack {
                id: id.to_string(),
                title: title.to_string(),
                artist: artist.to_string(),
                album: String::new(),
                duration: 0,
                path: Some(path.to_string_lossy().into_owned()),
                cover_path: None,
            });
            if track.id == id {
                return Ok(Some(track));
            }
        }
    }
    Ok(None)
}

fn restore_metadata(mut track: MusicTrack) -> MusicTrack {
    if let Some(path) = &track.path {
        let path = PathBuf::from(path);
        if let Ok(bytes) = std::fs::read(path.with_extension("json"))
            && let Ok(saved) = serde_json::from_slice::<MusicTrack>(&bytes)
        {
            let saved_path = PathBuf::from(&saved.id);
            let is_import = saved.id == path.to_string_lossy()
                || (saved_path.is_absolute()
                    && saved_path
                        .canonicalize()
                        .ok()
                        .zip(path.canonicalize().ok())
                        .is_some_and(|(left, right)| left == right));
            if is_import {
                track.id = saved.id.clone();
                track.title = saved.title.clone();
                track.artist = saved.artist.clone();
            }
            if saved.id == track.id {
                track.album = saved.album;
                track.duration = saved.duration;
            }
        }
        track.cover_path = crate::commands::media::media_import::matching_cover(&path)
            .map(|cover| cover.to_string_lossy().into_owned());
    }
    track
}

async fn save_artwork(client: &reqwest::Client, track: MusicTrack) -> MusicTrack {
    let mut track = restore_metadata(track);
    if track.cover_path.is_some() {
        return track;
    }
    // 旧下载也可从歌曲详情中恢复封面。
    let result = async {
        let details: serde_json::Value = client
            .get("https://music.163.com/api/song/detail/")
            .query(&[("id", track.id.clone()), ("ids", format!("[{}]", track.id))])
            .timeout(std::time::Duration::from_secs(10))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        let song = &details["songs"][0];
        if let Some(album) = song
            .pointer("/album/name")
            .and_then(serde_json::Value::as_str)
        {
            track.album = album.to_string();
        }
        if let Some(duration) = song.get("duration").and_then(serde_json::Value::as_u64) {
            track.duration = duration;
        }
        if let Some(url) = song
            .pointer("/album/picUrl")
            .and_then(serde_json::Value::as_str)
        {
            let url = url.replacen("http://", "https://", 1);
            let response = client
                .get(url)
                .timeout(std::time::Duration::from_secs(15))
                .send()
                .await?
                .error_for_status()?;
            if response
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|v| v.starts_with("image/"))
            {
                let bytes = response.bytes().await?;
                if !bytes.is_empty()
                    && let Some(path) = &track.path
                {
                    let cover = PathBuf::from(path).with_extension("jpg");
                    if std::fs::write(&cover, bytes).is_ok() {
                        track.cover_path = Some(cover.to_string_lossy().into_owned());
                    }
                }
            }
        }
        Ok::<(), reqwest::Error>(())
    }
    .await;
    // 封面获取失败不应丢弃已成功下载的歌曲。
    if let Err(error) = result {
        log::warn!("Music artwork download failed: {error}");
    }
    if let Some(path) = &track.path
        && let Ok(bytes) = serde_json::to_vec(&track)
    {
        let _ = std::fs::write(PathBuf::from(path).with_extension("json"), bytes);
    }
    track
}

#[tauri::command]
pub async fn music_service_resource(
    window: tauri::Window,
    path: String,
    use_browser_session: Option<bool>,
) -> Result<String, String> {
    let url = reqwest::Url::parse(&format!("https://music.gdstudio.org{path}"))
        .map_err(|e| e.to_string())?;
    if url.scheme() != "https"
        || url.host_str() != Some("music.gdstudio.org")
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || !matches!(
            url.path(),
            "/" | "/time" | "/js/player.js" | "/js/crc32.min.js" | "/api.php"
        )
    {
        return Err("无效的音乐服务资源地址".into());
    }
    #[cfg(windows)]
    if use_browser_session.unwrap_or(false) {
        return gd_music_session_resource(window, url).await;
    }
    #[cfg(not(windows))]
    let _ = (window, use_browser_session);
    let response = music_client()?
        .get(url)
        .header("Cache-Control", "no-cache")
        .header("Referer", "https://music.gdstudio.org/")
        .send()
        .await
        .map_err(|e| format!("无法连接音乐服务：{}", e.without_url()))?;
    let response = response
        .error_for_status()
        .map_err(|e| format!("音乐服务请求失败：{}", e.without_url()))?;
    if response.url().host_str() != Some("music.gdstudio.org") || response.url().scheme() != "https"
    {
        return Err("音乐服务资源重定向无效".into());
    }
    response
        .text()
        .await
        .map_err(|e| e.without_url().to_string())
}

#[cfg(windows)]
async fn gd_music_session_resource(
    window: tauri::Window,
    url: reqwest::Url,
) -> Result<String, String> {
    if url.path() == "/api.php" {
        let types = url
            .query_pairs()
            .filter_map(|(key, value)| (key == "types").then_some(value))
            .collect::<Vec<_>>();
        if types.len() != 1 || !matches!(types[0].as_ref(), "search" | "url") {
            return Err("无效的音乐服务请求地址".into());
        }
    }
    let path = url.path().to_owned();
    let response = crate::commands::browser::browser_cmds::gd_music_resource(window, url).await?;
    let status =
        reqwest::StatusCode::from_u16(response.status).map_err(|_| "音乐服务返回了无效的状态码")?;
    let mitigation = response.mitigation.as_deref();
    let ray = response.ray.as_deref();
    let content_type = response.content_type.as_deref();
    let challenge = mitigation.is_some_and(|value| value.eq_ignore_ascii_case("challenge"));
    let level = if challenge || status.is_client_error() || status.is_server_error() {
        log::Level::Warn
    } else {
        log::Level::Info
    };
    log::log!(
        level,
        "GDStudio resource path={path} status={} cf-mitigated={} cf-ray={} content-type={}",
        status.as_u16(),
        mitigation.unwrap_or("-"),
        ray.unwrap_or("-"),
        content_type.unwrap_or("-")
    );
    if challenge || status == reqwest::StatusCode::FORBIDDEN {
        let ray = ray.map_or_else(String::new, |value| format!("，CF-Ray {value}"));
        let status = status.as_u16();
        return Err(if challenge {
            format!(
                "GD_MUSIC_VERIFICATION_REQUIRED:音乐网站要求验证 {path}（HTTP {status}{ray}）。"
            )
        } else {
            format!("GD_MUSIC_FORBIDDEN:音乐服务拒绝访问 {path}（HTTP {status}{ray}）。")
        });
    }
    if status.is_redirection() {
        return Err("音乐服务资源重定向无效".into());
    }
    if !status.is_success() {
        return Err(format!("音乐服务请求失败 {path}（HTTP {status}）"));
    }
    Ok(response.body)
}

async fn save_download_assets(client: &reqwest::Client, track: MusicTrack) -> MusicTrack {
    let id = track.id.clone();
    let (track, lyrics) = tokio::join!(save_artwork(client, track), music_lyric(id));
    // 歌词失败会写入独立记录，不影响已下载歌曲和封面的保存。
    if let Err(error) = lyrics {
        log::warn!("Music lyrics unavailable: {error}");
    }
    track
}

#[tauri::command]
pub async fn download_music(
    id: String,
    title: String,
    artist: String,
    url: String,
) -> Result<MusicTrack, String> {
    if id.is_empty() || !id.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err("无效的歌曲编号".into());
    }
    let directory = music_dir()?;
    let client = reqwest::Client::builder().user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36").timeout(std::time::Duration::from_secs(90)).build().map_err(|e| e.to_string())?;
    if let Some(track) = existing_track(&directory, &id, &title, &artist)? {
        return Ok(save_download_assets(&client, track).await);
    }
    let parsed = reqwest::Url::parse(&url).map_err(|e| e.to_string())?;
    if parsed.scheme() != "https" || parsed.host_str().is_none() {
        return Err("无效的歌曲下载地址".into());
    }
    let audio = client
        .get(parsed)
        .send()
        .await
        .map_err(|_| "下载歌曲失败，请稍后重试".to_string())?
        .error_for_status()
        .map_err(|_| "歌曲文件当前不可下载".to_string())?;
    if audio.url().scheme() != "https" || audio.url().host_str().is_none() {
        return Err("歌曲服务跳转到了不安全的地址".into());
    }
    let extension = audio_extension(
        audio.url(),
        audio.headers().get(reqwest::header::CONTENT_TYPE),
    );
    let bytes = audio
        .bytes()
        .await
        .map_err(|_| "歌曲下载不完整".to_string())?;
    if bytes.is_empty() {
        return Err("歌曲文件为空".into());
    }
    let stem = safe_filename(&format!("{id} - {} - {}", artist, title));
    let stem = if stem.is_empty() {
        format!("track-{id}")
    } else {
        stem
    };
    for index in 0..10000 {
        let name = if index == 0 {
            format!("{stem}.{extension}")
        } else {
            format!("{stem} ({index}).{extension}")
        };
        let path = directory.join(name);
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(mut file) => {
                use std::io::Write;
                if let Err(error) = file.write_all(&bytes) {
                    let _ = std::fs::remove_file(&path);
                    return Err(error.to_string());
                }
                return Ok(save_download_assets(
                    &client,
                    MusicTrack {
                        id,
                        title,
                        artist,
                        album: String::new(),
                        duration: 0,
                        path: Some(path.to_string_lossy().into_owned()),
                        cover_path: None,
                    },
                )
                .await);
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.to_string()),
        }
    }
    Err("同名歌曲过多，无法保存".into())
}

#[tauri::command]
pub async fn list_local_music() -> Result<Vec<MusicTrack>, String> {
    let tracks = local_music_tracks()?;
    let ids = tracks
        .iter()
        .filter(|track| !track.id.is_empty() && track.id.bytes().all(|byte| byte.is_ascii_digit()))
        .map(|track| track.id.clone())
        .collect();
    lyrics_cache::backfill(music_dir()?, ids);
    Ok(tracks)
}

pub(crate) fn local_music_tracks() -> Result<Vec<MusicTrack>, String> {
    let directory = music_dir()?;
    let mut tracks = Vec::new();
    for entry in std::fs::read_dir(&directory).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        let extension = path
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !path.is_file() {
            continue;
        }
        if !crate::commands::media::media_import::AUDIO_EXTENSIONS.contains(&extension.as_str()) {
            continue;
        }
        let Some(file_name) = path.file_stem().and_then(|value| value.to_str()) else {
            continue;
        };
        let (id, artist, title) = match file_name.split_once(" - ") {
            Some((id, rest)) if id.bytes().all(|byte| byte.is_ascii_digit()) => {
                let (artist, title) = rest.split_once(" - ").unwrap_or(("未知歌手", rest));
                (id.to_string(), artist.to_string(), title.to_string())
            }
            Some((artist, title)) => (
                path.to_string_lossy().into_owned(),
                artist.to_string(),
                title.to_string(),
            ),
            None => (
                path.to_string_lossy().into_owned(),
                "本地音乐".to_string(),
                file_name.to_string(),
            ),
        };
        tracks.push(restore_metadata(MusicTrack {
            id,
            title,
            artist,
            album: "已下载".into(),
            duration: 0,
            path: Some(path.to_string_lossy().into_owned()),
            cover_path: None,
        }));
    }
    tracks.sort_by_cached_key(|track| (track.title.to_lowercase(), track.id.clone()));
    Ok(tracks)
}
