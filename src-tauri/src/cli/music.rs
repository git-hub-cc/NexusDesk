use super::{
    protocol::{Error, Request, Result},
    runtime::{Job, Runtime, page},
};
use crate::commands::{
    media::media_import::import_music_path,
    music::music_cmds::{self, MusicPlaylist, MusicPlaylistTrack, MusicTrack},
};
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    time::Duration,
};
use tauri::Emitter;
use uuid::Uuid;

impl From<String> for Error {
    fn from(value: String) -> Self {
        Self::new(1, "EXECUTION_FAILED", value)
    }
}

fn track_json(track: &MusicTrack) -> Value {
    json!({"id":track.id,"title":track.title,"artist":track.artist,"album":track.album,
        "durationMs":track.duration,"path":track.path,"coverPath":track.cover_path,"downloaded":track.path.is_some()})
}

fn find_track<'a>(tracks: &'a [MusicTrack], id: &str) -> Result<&'a MusicTrack> {
    tracks
        .iter()
        .find(|track| track.id == id)
        .ok_or_else(|| Error::missing("本地曲目不存在"))
}

fn playlist_json(playlist: &MusicPlaylist, tracks: &[MusicTrack]) -> Value {
    let items = playlist
        .track_ids
        .iter()
        .map(|id| {
            let track = tracks.iter().find(|track| &track.id == id);
            let title = track
                .map(|v| &v.title)
                .or_else(|| playlist.track_metadata.get(id).map(|value| &value.title));
            json!({"trackId":id,"title":title,"missing":track.is_none()})
        })
        .collect::<Vec<_>>();
    json!({"id":playlist.id,"name":playlist.name,"tracks":items})
}

fn ids(args: &Map<String, Value>, key: &str) -> Vec<String> {
    args.get(key)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

fn append(playlist: &mut MusicPlaylist, tracks: &[MusicTrack], ids: &[String]) -> Result<()> {
    for id in ids {
        if playlist.track_ids.contains(id) {
            continue;
        }
        let track = find_track(tracks, id)?;
        playlist.track_ids.push(id.clone());
        playlist.track_metadata.insert(
            id.clone(),
            MusicPlaylistTrack {
                title: track.title.clone(),
                artist: track.artist.clone(),
                album: track.album.clone(),
                duration: track.duration,
            },
        );
    }
    Ok(())
}

fn create_playlist(name: &str, tracks: &[MusicTrack], ids: &[String]) -> Result<Value> {
    let mut playlist = MusicPlaylist {
        id: Uuid::new_v4().to_string(),
        name: name.trim().into(),
        track_ids: Vec::new(),
        track_metadata: HashMap::new(),
    };
    append(&mut playlist, tracks, ids)?;
    let data = playlist_json(&playlist, tracks);
    music_cmds::update_music_playlists(|playlists| {
        playlists.push(playlist);
        Ok(data)
    })
}

async fn blocking<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(operation)
        .await
        .map_err(|e| Error::from(e.to_string()))?
}

fn local_operation(action: &str, args: &Map<String, Value>) -> Result<Value> {
    let tracks = music_cmds::local_music_tracks()?;
    let arg = |key: &str| args.get(key).and_then(Value::as_str).unwrap_or_default();
    let applied = json!({"applied":true});
    match action {
        "library" => {
            let query = arg("query").to_lowercase();
            let matches = tracks.iter().filter(|track| {
                [&track.title, &track.artist, &track.album]
                    .into_iter()
                    .any(|text| text.to_lowercase().contains(&query))
            });
            page(matches.map(track_json).collect(), args, "library")
        }
        "delete" | "reveal" => {
            let track = find_track(&tracks, arg("trackId"))?;
            if action == "delete" {
                music_cmds::delete_local_music(track.id.clone())?;
            } else if let Some(path) = &track.path {
                tauri_plugin_opener::reveal_item_in_dir(path)
                    .map_err(|e| Error::from(e.to_string()))?;
            }
            Ok(applied)
        }
        "playlist-create" => create_playlist(arg("name"), &tracks, &ids(args, "trackIds")),
        "playlist-list" | "playlist-get" => {
            let playlists = music_cmds::list_music_playlists()?;
            if action == "playlist-list" {
                return Ok(json!(
                    playlists
                        .iter()
                        .map(|item| playlist_json(item, &tracks))
                        .collect::<Vec<_>>()
                ));
            }
            let item = playlists
                .iter()
                .find(|item| item.id == arg("playlistId"))
                .ok_or_else(|| Error::missing("歌单不存在"))?;
            Ok(playlist_json(item, &tracks))
        }
        "playlist-update" | "playlist-delete" => music_cmds::update_music_playlists(|playlists| {
            let index = playlists
                .iter()
                .position(|item| item.id == arg("playlistId"))
                .ok_or_else(|| Error::missing("歌单不存在"))?;
            if action == "playlist-delete" {
                playlists.remove(index);
                return Ok(applied);
            }
            let item = &mut playlists[index];
            let removed = ids(args, "removeTrackIds");
            item.track_ids.retain(|id| !removed.contains(id));
            item.track_metadata.retain(|id, _| !removed.contains(id));
            append(item, &tracks, &ids(args, "addTrackIds"))?;
            Ok(playlist_json(item, &tracks))
        }),
        _ => Err(Error::invalid("未知本地音乐操作")),
    }
}

fn online_error(error: String) -> Error {
    Error::new(1, "UPSTREAM_ERROR", error)
}

pub(super) fn validate_name(args: &Map<String, Value>, _: &dyn Fn(&str) -> bool) -> Result<()> {
    if let Some(name) = args.get("name").and_then(Value::as_str)
        && name.trim().chars().count() > 60
    {
        return Err(Error::invalid("歌单名称最长为 60 字符"));
    }
    Ok(())
}

pub(super) fn validate_player(
    args: &Map<String, Value>,
    bound: &dyn Fn(&str) -> bool,
) -> Result<()> {
    let has = |key| args.contains_key(key) || bound(key);
    if (has("step") && ["trackId", "playlistId", "source"].into_iter().any(has))
        || (args.get("source").and_then(Value::as_str) == Some("playlist") && !has("playlistId"))
        || (matches!(
            args.get("source").and_then(Value::as_str),
            Some("local" | "online")
        ) && (!has("trackId") || has("playlistId")))
    {
        return Err(Error::invalid("播放器选曲参数冲突或缺失"));
    }
    Ok(())
}

pub(super) fn validate_playlist_update(
    args: &Map<String, Value>,
    bound: &dyn Fn(&str) -> bool,
) -> Result<()> {
    let ids = |key| {
        args.get(key)
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    };
    if (ids("addTrackIds").is_empty()
        && ids("removeTrackIds").is_empty()
        && !bound("addTrackIds")
        && !bound("removeTrackIds"))
        || ids("addTrackIds")
            .iter()
            .any(|id| ids("removeTrackIds").contains(id))
    {
        return Err(Error::invalid(
            "至少提交一项增删操作，同一 ID 不可同时新增和移除",
        ));
    }
    Ok(())
}

pub async fn run(runtime: &Runtime, request: &Request) -> Result<Value> {
    let args = &request.args;
    let action = request.action.as_str();
    let result = match action {
        "lyrics" => {
            let id = args["trackId"].as_str().unwrap();
            let value = music_cmds::music_lyric(id.into())
                .await
                .map_err(online_error)?;
            let lines = value.as_deref().map(parse_lyrics).unwrap_or_default();
            Ok(json!({"available":value.is_some(),"text":value,"lines":lines}))
        }
        "chorus" => {
            let id = args["trackId"].as_str().unwrap();
            Ok(
                match music_cmds::music_chorus(id.into())
                    .await
                    .map_err(online_error)?
                {
                    Some(range) => {
                        json!({"available":true,"startMs":range.start_time,"endMs":range.end_time})
                    }
                    None => json!({"available":false}),
                },
            )
        }
        "cover" => {
            let id = args["trackId"].as_str().unwrap().to_owned();
            let local_id = id.clone();
            let path = blocking(move || {
                Ok(music_cmds::local_music_tracks()?
                    .into_iter()
                    .find(|track| track.id == local_id)
                    .and_then(|track| track.cover_path))
            })
            .await?;
            if let Some(path) = path {
                let size = std::fs::metadata(&path).ok().map(|file| file.len());
                return Ok(json!({"id":id,"path":path,"sizeBytes":size}));
            }
            let url = music_cmds::music_cover_url(id.clone())
                .await
                .map_err(online_error)?
                .ok_or_else(|| Error::missing("曲目没有可用封面"))?;
            Ok(json!({"id":id,"url":url}))
        }
        _ => {
            let request = request.clone();
            blocking(move || local_operation(&request.action, &request.args)).await
        }
    };
    if result.is_ok()
        && matches!(
            action,
            "delete" | "playlist-create" | "playlist-update" | "playlist-delete"
        )
    {
        runtime.music_changed();
    }
    result
}

fn parse_lyrics(text: &str) -> Vec<Value> {
    static RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"\[(\d+):([0-5]\d)(?:[.:](\d{1,3}))?\]").unwrap()
    });
    static TAG: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"\[[^\]]*\]").unwrap());
    static OFFSET: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"(?i)\[offset:([+-]?\d+)\]").unwrap());
    let offset = OFFSET
        .captures(text)
        .and_then(|capture| capture[1].parse::<i64>().ok())
        .unwrap_or(0);
    let mut lines = Vec::new();
    for line in text.lines() {
        let content = TAG.replace_all(line, "");
        for stamp in RE.captures_iter(line) {
            if let Ok(minutes) = stamp[1].parse::<i64>() {
                let seconds = stamp[2].parse::<i64>().unwrap_or_default();
                let millis = stamp
                    .get(3)
                    .map(|fraction| {
                        let fraction = fraction.as_str();
                        fraction.parse::<i64>().unwrap_or_default()
                            * 10_i64.pow((3 - fraction.len()) as u32)
                    })
                    .unwrap_or_default();
                let position = minutes
                    .saturating_mul(60_000)
                    .saturating_add(seconds * 1000 + millis)
                    .saturating_add(offset)
                    .max(0);
                lines.push((
                    position,
                    json!({"positionMs":position,"text":content.trim()}),
                ));
            }
        }
    }
    lines.sort_by_key(|line| line.0);
    lines.into_iter().map(|(_, line)| line).collect()
}

fn restricted_download() -> Error {
    Error::new(
        4,
        "FORBIDDEN",
        "当前在线来源无法验证录音下载授权，请将有权使用的文件导入曲库",
    )
}

fn canceled() -> Error {
    Error::new(1, "CANCELED", "任务已取消")
}

fn collection_jitter(max: u64) -> u64 {
    if max == 0 {
        return 0;
    }
    let range = max + 1;
    let threshold = range.wrapping_neg() % range;
    loop {
        let uuid = Uuid::new_v4();
        let bytes = uuid.as_bytes();
        // 跳过 UUID 的固定版本位和变体位，拒绝取模会产生偏差的样本。
        let sample = u64::from_be_bytes([
            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[14], bytes[15],
        ]);
        if sample >= threshold {
            return sample % range;
        }
    }
}

pub async fn task(runtime: &Runtime, request: &Request, job: &Job) -> Result<Value> {
    if job.canceled() {
        return Err(canceled());
    }
    match request.action.as_str() {
        "import" => {
            let paths = ids(&request.args, "paths");
            let mut items = Vec::new();
            let mut seen = HashSet::new();
            let total = paths.len();
            for (index, path) in paths.into_iter().enumerate() {
                if job.canceled() {
                    break;
                }
                let source_path = path.clone();
                let unique = seen.insert(
                    std::fs::canonicalize(&path)
                        .ok()
                        .unwrap_or_else(|| path.clone().into()),
                );
                let result = if unique {
                    blocking(move || Ok(import_music_path(Path::new(&source_path))?)).await
                } else {
                    Ok(None)
                };
                items.push(match result {
                    Ok(Some(destination)) => {
                        json!({"path":path,"destination":destination,"ok":true})
                    }
                    Ok(None) => json!({"path":path,"ok":true,"skipped":true}),
                    Err(error) => json!({"path":path,"ok":false,"error":error}),
                });
                job.progress("import", json!({"percent": (index + 1) * 100 / total}));
            }
            runtime.music_changed();
            let result = json!({"items":items});
            if job.canceled() {
                return Err(canceled().detail(json!({"result":result})));
            }
            Ok(result)
        }
        "download" => {
            let id = request.args["trackId"].as_str().unwrap().to_owned();
            blocking(move || {
                let tracks = music_cmds::local_music_tracks()?;
                find_track(&tracks, &id)
                    .map(track_json)
                    .map_err(|_| restricted_download())
            })
            .await
        }
        "playlist-collect" => collect(runtime, request, job).await,
        _ => Err(Error::invalid("未知任务操作")),
    }
}

async fn collect(runtime: &Runtime, request: &Request, job: &Job) -> Result<Value> {
    let args = &request.args;
    let interval = args
        .get("intervalMs")
        .and_then(Value::as_u64)
        .unwrap_or_default();
    let random = args
        .get("randomMs")
        .and_then(Value::as_u64)
        .unwrap_or_default();
    let index = args
        .get("resultNumber")
        .and_then(Value::as_u64)
        .unwrap_or(1)
        - 1;
    let mut items = Vec::new();
    let mut selected = Vec::new();
    let tracks = blocking(|| Ok(music_cmds::local_music_tracks()?)).await?;
    let mut cancel = job.subscribe_cancel();
    let songs = ids(args, "songs");
    let total = songs.len();
    for (i, query) in songs.into_iter().enumerate() {
        let operation = async {
            if i > 0 {
                tokio::time::sleep(Duration::from_millis(interval + collection_jitter(random)))
                    .await;
            }
            let page = index / 30 + 1;
            let result = tokio::time::timeout(
                Duration::from_secs(30),
                runtime.desktop(
                    request.window.as_deref(),
                    &request.module,
                    "search-online",
                    json!({"query":query,"page":page}),
                ),
            )
            .await
            .map_err(|_| Error::timed_out())??;
            let match_ = result["items"]
                .get((index % 30) as usize)
                .ok_or_else(|| Error::missing("在线搜索结果不足"))?;
            let online_id = match_["id"].as_str().unwrap_or_default();
            let track = find_track(&tracks, online_id).or_else(|_| {
                tracks
                    .iter()
                    .find(|track| {
                        match_["title"].as_str() == Some(&track.title)
                            && match_["artist"].as_str() == Some(&track.artist)
                    })
                    .ok_or_else(restricted_download)
            })?;
            Ok::<_, Error>((online_id.to_owned(), track))
        };
        let result = if job.canceled() {
            Err(canceled())
        } else {
            tokio::select! { biased; _ = cancel.changed() => Err(canceled()), result = operation => result }
        };
        let (online_id, track) = result.map_err(|error| {
            error.detail(json!({
                "items":items,"failedIndex":i+1,"query":query
            }))
        })?;
        selected.push(track.id.clone());
        items.push(json!({"query":query,"onlineTrackId":online_id,"localTrackId":track.id,"title":track.title,"artist":track.artist,"reused":true}));
        job.progress(
            "playlist-collect",
            json!({"percent": (i + 1) * 100 / total}),
        );
    }
    if job.canceled() {
        return Err(canceled().detail(json!({"items":items})));
    }
    let name = args["name"].as_str().unwrap().to_owned();
    let playlist = blocking(move || create_playlist(&name, &tracks, &selected)).await?;
    runtime.music_changed();
    Ok(json!({"jobId":job.snapshot()["id"],"playlist":playlist,"items":items}))
}

impl Runtime {
    fn music_changed(&self) {
        if let Some(app) = self.desktop_app() {
            let _ = app.emit("nexusdesk-cli-music-changed", ());
        }
    }
}
