use std::sync::Mutex;

use tauri::{
    Manager, Window,
    ipc::{Channel, Response},
};
use tokio::sync::oneshot;

struct Session {
    id: String,
    owner: String,
    label: String,
    stop: Option<oneshot::Sender<()>>,
    finished: tokio::sync::watch::Receiver<bool>,
    music: Option<tokio::sync::watch::Sender<MusicUpdate>>,
    preload: tokio::sync::watch::Sender<Option<std::path::PathBuf>>,
    markers: tokio::sync::mpsc::Sender<()>,
}

#[derive(Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MusicUpdate {
    revision: u32,
    track: Option<MusicPlayback>,
}

#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct MusicPlayback {
    path: std::path::PathBuf,
    generation: u32,
    seek: u32,
    position_ms: i32,
    playing: bool,
    looping: bool,
    volume: f32,
}

#[tauri::command]
pub fn android_tab_music_preload(
    window: Window,
    id: String,
    path: Option<std::path::PathBuf>,
) -> Result<(), String> {
    let state = window.state::<TabAudioState>();
    let session = state.0.lock().unwrap();
    let entry = session
        .as_ref()
        .filter(|entry| {
            entry.owner == window.label()
                && entry.id == id
                && entry.stop.is_some()
                && entry.music.is_some()
        })
        .ok_or("手机音乐播放会话已结束。")?;
    entry.preload.send_if_modified(|current| {
        if *current == path {
            return false;
        }
        *current = path;
        true
    });
    Ok(())
}

#[tauri::command]
pub fn android_tab_audio_mark(window: Window, id: String) -> Result<(), String> {
    let state = window.state::<TabAudioState>();
    let session = state.0.lock().unwrap();
    let entry = session
        .as_ref()
        .filter(|entry| entry.owner == window.label() && entry.id == id && entry.stop.is_some())
        .ok_or("手机音频播放会话已结束。")?;
    log::info!(target: "android_tab_audio", "stutter_mark id={id}");
    entry
        .markers
        .try_send(())
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn android_tab_music_update(
    window: Window,
    id: String,
    update: MusicUpdate,
) -> Result<(), String> {
    let state = window.state::<TabAudioState>();
    let session = state.0.lock().unwrap();
    let music = session
        .as_ref()
        .filter(|entry| entry.owner == window.label() && entry.id == id && entry.stop.is_some())
        .and_then(|entry| entry.music.as_ref())
        .ok_or("手机音乐播放会话已结束。")?;
    if let Some(track) = &update.track
        && (track.position_ms < 0 || !(0.0..=1.0).contains(&track.volume))
    {
        return Err("无效的手机音乐播放参数。".into());
    }
    music.send_if_modified(|current| {
        if update.revision <= current.revision {
            return false;
        }
        *current = update;
        true
    });
    Ok(())
}

#[derive(Default)]
pub struct TabAudioState(Mutex<Option<Session>>);

impl TabAudioState {
    pub fn close_window(&self, owner: &str) {
        let mut session = self.0.lock().unwrap();
        if let Some(entry) = session.as_mut().filter(|entry| entry.owner == owner) {
            log::info!(target: "android_tab_audio", "window_closed id={}", entry.id);
            entry.stop.take();
        }
    }

    #[cfg(windows)]
    pub(super) fn is_source(&self, label: &str) -> bool {
        self.0
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|entry| entry.label == label)
    }
}

#[tauri::command]
pub async fn android_tab_audio_stop(window: Window, id: String) {
    let state = window.state::<TabAudioState>();
    let finished = state
        .0
        .lock()
        .unwrap()
        .as_mut()
        .filter(|entry| entry.owner == window.label() && entry.id == id)
        .map(|entry| {
            log::info!(target: "android_tab_audio", "stop_requested id={id}");
            entry.stop.take();
            entry.finished.clone()
        });
    if let Some(mut finished) = finished {
        let _ = finished.wait_for(|done| *done).await;
    }
}

#[tauri::command]
pub fn android_tab_audio_start(
    window: Window,
    id: String,
    serial: String,
    label: Option<String>,
    local_source: Option<String>,
    events: Channel<String>,
    phone_audio: Channel<Response>,
    audio_return: Option<bool>,
) -> Result<(), String> {
    #[cfg(not(windows))]
    {
        let _ = (
            window,
            id,
            serial,
            label,
            local_source,
            events,
            phone_audio,
            audio_return,
        );
        Err("标签页声音目前支持 Windows。".into())
    }
    #[cfg(windows)]
    windows_audio::start(
        window,
        id,
        serial,
        label,
        local_source,
        events,
        phone_audio,
        audio_return,
    )
}

#[cfg(windows)]
mod windows_audio {
    use super::*;
    use crate::commands::browser_native;
    use std::{
        path::PathBuf,
        process::Stdio,
        sync::{
            Arc,
            atomic::{AtomicBool, AtomicU64, Ordering},
        },
        time::{Duration, Instant},
    };
    use tauri::Webview;
    use tokio::{
        io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
        process::{Child, ChildStdin, Command},
        sync::{mpsc, watch},
        time::{MissedTickBehavior, interval, timeout},
    };
    use webview2_com::{
        CallDevToolsProtocolMethodCompletedHandler, DevToolsProtocolEventReceivedEventHandler,
        Microsoft::Web::WebView2::Win32::{ICoreWebView2, ICoreWebView2_8},
        NavigationStartingEventHandler, take_pwstr,
    };
    use windows::core::{Interface, PCWSTR, PWSTR};

    const ENCODED_PACKET_BYTES: usize = (4096_usize * 4).div_ceil(3) * 4;
    const REPORT_INTERVAL: Duration = Duration::from_secs(5);

    pub(super) fn start(
        window: Window,
        id: String,
        serial: String,
        label: Option<String>,
        local_source: Option<String>,
        events: Channel<String>,
        phone_audio: Channel<Response>,
        audio_return: Option<bool>,
    ) -> Result<(), String> {
        let key = format!("nexusTabAudio_{}", uuid::Uuid::new_v4().simple());
        let (label, local_source) = if let Some(label) = label {
            super::super::browser_cmds::validate_label(window.label(), &label)?;
            (label, None)
        } else {
            let source = local_source.ok_or("缺少标签页音频源。")?;
            (window.label().to_owned(), Some(source))
        };
        let (stop, cancelled) = oneshot::channel();
        let (done, finished) = tokio::sync::watch::channel(false);
        let (music, music_updates) = watch::channel(MusicUpdate::default());
        let (preload, preload_updates) = watch::channel(None);
        let (markers, marks) = mpsc::channel(4);
        let audio_return =
            local_source.as_deref() != Some("music") || audio_return.unwrap_or(false);
        let state = window.state::<TabAudioState>();
        let mut session = state.0.lock().unwrap();
        if session.is_some() {
            return Err("请先停止正在转发的标签页声音。".into());
        }
        *session = Some(Session {
            id: id.clone(),
            owner: window.label().into(),
            label: label.clone(),
            stop: Some(stop),
            finished,
            music: (local_source.as_deref() == Some("music")).then_some(music),
            preload,
            markers,
        });
        drop(session);
        tauri::async_runtime::spawn(async move {
            let started = Instant::now();
            let wireless = serial
                .rsplit_once(':')
                .is_some_and(|(_, port)| port.parse::<u16>().is_ok())
                || serial.contains("._adb-tls-connect._tcp");
            log::info!(target: "android_tab_audio", "session_start id={id} session={key} adb_network={wireless} audio_return={audio_return} source={}",
                local_source.as_deref().unwrap_or("web"));
            let result = run(
                window.clone(),
                &label,
                local_source,
                serial,
                &key,
                &events,
                phone_audio,
                cancelled,
                music_updates,
                preload_updates,
                marks,
                audio_return,
            )
            .await;
            if let Err(reason) = &result {
                log::warn!(target: "android_tab_audio", "session_error session={key} reason={reason}");
            }
            log::info!(target: "android_tab_audio", "session_end session={key} ok={} elapsed_ms={}",
                result.is_ok(), started.elapsed().as_millis());
            window.state::<TabAudioState>().0.lock().unwrap().take();
            let _ = done.send(true);
            let _ = events.send(match result {
                Ok(()) => "ended".into(),
                Err(reason) => format!("error:{reason}"),
            });
        });
        Ok(())
    }

    fn adb(serial: &str) -> Command {
        let mut command =
            crate::core::process::hidden_async_command(super::super::android_mirror::resolve_adb());
        command.args(["-s", serial]).kill_on_drop(true);
        command
    }

    async fn player(
        serial: &str,
        remote: &str,
        key: &str,
    ) -> Result<(Child, BufReader<tokio::process::ChildStdout>), String> {
        let started = Instant::now();
        let temp = tempfile::NamedTempFile::new().map_err(|error| error.to_string())?;
        std::fs::write(temp.path(), include_bytes!("../../android/tab-audio.dex"))
            .map_err(|error| error.to_string())?;
        let result = adb(serial)
            .arg("push")
            .arg(temp.path())
            .arg(remote)
            .output()
            .await
            .map_err(|error| error.to_string())?;
        if !result.status.success() {
            return Err(format!(
                "无法连接手机：{}",
                String::from_utf8_lossy(&result.stderr).trim()
            ));
        }
        log::info!(target: "android_tab_audio", "dex_pushed session={key} elapsed_ms={}", started.elapsed().as_millis());
        let started = Instant::now();
        let mut child = adb(serial)
            .args([
                "shell",
                "-e",
                "none",
                "-T",
                &format!("chmod 444 {remote} && CLASSPATH={remote} app_process / TabAudio"),
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| error.to_string())?;
        let mut ready = String::new();
        let mut stdout = BufReader::new(child.stdout.take().ok_or("无法读取安卓播放器状态。")?);
        stdout
            .read_line(&mut ready)
            .await
            .map_err(|error| error.to_string())?;
        if ready.trim() != "ready" {
            let mut detail = String::new();
            if let Some(stderr) = child.stderr.take() {
                let _ = timeout(
                    Duration::from_secs(1),
                    stderr.take(4096).read_to_string(&mut detail),
                )
                .await;
            }
            return Err(format!(
                "手机无法将标签页声音单独输出到扬声器。{}",
                detail.trim()
            ));
        }
        log::info!(target: "android_tab_audio", "player_ready session={key} elapsed_ms={}", started.elapsed().as_millis());
        Ok((child, stdout))
    }

    async fn run(
        window: Window,
        label: &str,
        local_source: Option<String>,
        serial: String,
        key: &str,
        events: &Channel<String>,
        phone_audio: Channel<Response>,
        mut cancelled: oneshot::Receiver<()>,
        music: watch::Receiver<MusicUpdate>,
        preload: watch::Receiver<Option<PathBuf>>,
        marks: mpsc::Receiver<()>,
        audio_return: bool,
    ) -> Result<(), String> {
        let mut route = if audio_return {
            let route_serial = serial.clone();
            let stopped = Arc::new(AtomicBool::new(false));
            let stop_startup = stopped.clone();
            let route_key = key.to_owned();
            let started = Instant::now();
            let mut opening_route = tauri::async_runtime::spawn_blocking(move || {
                super::super::android_mirror::start_audio(
                    &route_serial,
                    false,
                    phone_audio,
                    &stopped,
                    Some(route_key),
                )
            });
            let route = tokio::select! {
                result = &mut opening_route => result.map_err(|error| error.to_string())??,
                _ = &mut cancelled => {
                    stop_startup.store(true, Ordering::Release);
                    let _ = opening_route.await;
                    return Ok(());
                }
            };
            log::info!(target: "android_tab_audio", "route_ready session={key} elapsed_ms={}", started.elapsed().as_millis());
            Some(route)
        } else {
            None
        };
        let mut route_ended = Box::pin(async {
            if let Some(route) = &mut route {
                let _ = (&mut route.ended).await;
            } else {
                std::future::pending::<()>().await;
            }
        });
        let remote = format!("/data/local/tmp/{key}.dex");
        let opened = tokio::select! {
            _ = &mut cancelled => Ok(None),
            _ = &mut route_ended => Err("手机原生音频路由已断开。".into()),
            result = timeout(Duration::from_secs(12), player(&serial, &remote, key)) => match result {
                Ok(result) => result.map(Some),
                Err(_) => Err("连接安卓播放器超时。".into()),
            },
        };
        let result = match opened {
            Ok(Some((mut child, stdout))) => {
                let stream = stream(
                    window,
                    label,
                    local_source,
                    key,
                    events,
                    &mut child,
                    stdout,
                    music,
                    &serial,
                    preload,
                    marks,
                );
                let result = tokio::select! {
                    _ = &mut cancelled => Ok(()),
                    _ = &mut route_ended => {
                        log::warn!(target: "android_tab_audio", "route_ended session={key}");
                        Err("手机原生音频路由已断开。".into())
                    }
                    result = stream => result,
                };
                // 等待手机播放器收到标准输入结束信号，避免切换时仍有旧音源在播放。
                if !matches!(
                    timeout(Duration::from_secs(2), child.wait()).await,
                    Ok(Ok(_))
                ) {
                    let _ = child.kill().await;
                }
                result
            }
            Ok(None) => Ok(()),
            Err(reason) => Err(reason),
        };
        drop(route_ended);
        let _ = timeout(
            Duration::from_secs(3),
            adb(&serial)
                .args([
                    "shell",
                    &format!("rm -f {remote} /data/local/tmp/{key}_music_*"),
                ])
                .output(),
        )
        .await;
        let _ = tauri::async_runtime::spawn_blocking(move || drop(route)).await;
        result
    }

    async fn stream(
        window: Window,
        label: &str,
        local_source: Option<String>,
        key: &str,
        events: &Channel<String>,
        player: &mut Child,
        stdout: BufReader<tokio::process::ChildStdout>,
        mut music: watch::Receiver<MusicUpdate>,
        serial: &str,
        mut preload: watch::Receiver<Option<PathBuf>>,
        mut marks: mpsc::Receiver<()>,
    ) -> Result<(), String> {
        let view = window.get_webview(label).ok_or("网页标签页已关闭。")?;
        let mut stdin = player.stdin.take().ok_or("无法写入安卓播放器。")?;
        let (packets, mut audio) = mpsc::channel(4);
        let (ended, mut navigation) = mpsc::channel(1);
        let dropped = Arc::new(AtomicU64::new(0));
        let is_music = local_source.as_deref() == Some("music");
        let _registration = attach(
            &view,
            key.to_owned(),
            local_source,
            packets,
            dropped.clone(),
            ended,
            events.clone(),
        )
        .await?;
        log::info!(target: "android_tab_audio", "capture_attached session={key}");
        let _ = events.send("ready".into());
        let mut lines = stdout.lines();
        let mut read_player_output = true;
        let mut cached = None;
        let mut active_track = None;
        let mut music_pending = is_music;
        let mut reports = interval(REPORT_INTERVAL);
        reports.set_missed_tick_behavior(MissedTickBehavior::Skip);
        reports.tick().await;
        let mut window_start = Instant::now();
        let mut pcm_sent = 0;
        let mut pcm_skipped = 0;
        let mut max_write = Duration::ZERO;
        let mut last_music_event = None;
        let mut max_music_gap = Duration::ZERO;
        let mut preparing = None;
        let mut preloaded: Option<CachedTrack> = None;
        loop {
            tokio::select! {
                Some(()) = marks.recv() => {
                    write_player(&mut stdin, b"mark\n", key, "mark").await?;
                }
                changed = preload.changed(), if is_music => {
                    if changed.is_ok() {
                        let path = preload.borrow_and_update().clone();
                        drop(preparing.take());
                        preloaded = None;
                        write_player(&mut stdin, b"preload-clear\n", key, "preload_clear").await?;
                        let slot = if cached.as_ref().is_some_and(|track: &CachedTrack| track.remote.ends_with("_next_a.mp3")) {
                            "next_b"
                        } else {
                            "next_a"
                        };
                        preparing = path.map(|path| Box::pin(async move {
                            let mut cache = None;
                            cache_track(serial, key, &path, slot, &mut cache, None).await?;
                            cache.ok_or_else(|| "未找到预传音乐的缓存记录。".to_owned())
                        }));
                    }
                }
                result = async { preparing.as_mut().unwrap().await }, if preparing.is_some() => {
                    preparing = None;
                    match result {
                        Ok(track) => {
                            let command = format!("preload {}\n", track.remote);
                            write_player(&mut stdin, command.as_bytes(), key, "preload").await?;
                            preloaded = Some(track);
                        }
                        Err(_) => log::warn!(target: "android_tab_audio", "music_preload_failed session={key}"),
                    }
                }
                _ = navigation.recv() => {
                    log::info!(target: "android_tab_audio", "capture_navigation session={key}");
                    break Ok(());
                }
                status = player.wait() => {
                    let mut detail = String::new();
                    if let Some(stderr) = player.stderr.take() {
                        let _ = timeout(
                            Duration::from_secs(1),
                            stderr.take(4096).read_to_string(&mut detail),
                        ).await;
                    }
                    let detail = detail.trim();
                    log::warn!(target: "android_tab_audio", "player_exit session={key} status={status:?} stderr={detail}");
                    break Err(if detail.is_empty() {
                        "安卓设备已断开或停止播放。".into()
                    } else {
                        format!("安卓播放器已停止：{detail}")
                    });
                }
                packet = audio.recv() => {
                    let Some(packet) = packet else { break Ok(()); };
                    if active_track.is_none() {
                        max_write = max_write.max(write_player(&mut stdin, &packet, key, "pcm").await?);
                        pcm_sent += 1;
                    } else {
                        pcm_skipped += 1;
                    }
                }
                _ = reports.tick() => {
                    let dropped = dropped.swap(0, Ordering::Relaxed);
                    let music_event_age = last_music_event.map(|at: Instant| at.elapsed().as_millis());
                    log::info!(target: "android_tab_audio",
                        "adb_output session={key} window_ms={} pcm_sent={pcm_sent} pcm_skipped={pcm_skipped} queue_dropped={dropped} queued={} max_write_ms={} music_event_age_ms={music_event_age:?} max_music_event_gap_ms={}",
                        window_start.elapsed().as_millis(), audio.len(), max_write.as_millis(),
                        max_music_gap.as_millis());
                    window_start = Instant::now();
                    pcm_sent = 0;
                    pcm_skipped = 0;
                    max_write = Duration::ZERO;
                    max_music_gap = Duration::ZERO;
                }
                line = lines.next_line(), if read_player_output => {
                    match line.map_err(|error| error.to_string())? {
                        Some(line) if is_music && line.starts_with("music:") => {
                            let now = Instant::now();
                            if let Some(last) = last_music_event.replace(now) {
                                max_music_gap = max_music_gap.max(now.duration_since(last));
                            }
                            let _ = events.send(line);
                        }
                        Some(line) if line.starts_with("diag:") => {
                            log::info!(target: "android_tab_audio", "device session={key} {}", &line[5..]);
                        }
                        None => {
                            read_player_output = false;
                            log::info!(target: "android_tab_audio", "player_stdout_eof session={key}");
                        }
                        _ => {}
                    }
                }
                changed = music.changed(), if is_music && !music_pending => {
                    music_pending = changed.is_ok();
                }
                _ = std::future::ready(()), if music_pending => {
                    music_pending = false;
                    let update = music.borrow_and_update().clone();
                    let Some(track) = update.track else {
                        if active_track.take().is_some() {
                            write_player(&mut stdin, b"music-clear\n", key, "music_clear").await?;
                        }
                        continue;
                    };
                    if active_track != Some(track.generation) {
                        write_player(&mut stdin, b"music-clear\n", key, "music_clear").await?;
                        active_track = None;
                        let _ = events.send("waiting".into());
                    }
                    let revision = update.revision.to_string();
                    let remote = {
                        let upload = cache_track(serial, key, &track.path, &revision, &mut cached, preloaded.as_ref());
                        tokio::pin!(upload);
                        tokio::select! {
                            result = &mut upload => result?,
                            _ = music.wait_for(|next| {
                                next.track.as_ref().map(|item| item.generation) != Some(track.generation)
                            }) => {
                                music_pending = true;
                                continue;
                            }
                        }
                    };
                    if preloaded.as_ref().is_some_and(|track| track.remote == remote) {
                        preloaded = None;
                    }
                    let latest = music.borrow_and_update().clone();
                    let Some(track) = latest.track.filter(|item| item.generation == track.generation) else {
                        music_pending = true;
                        continue;
                    };
                    let command = format!(
                        "music {} {} {} {} {} {} {}\n",
                        track.generation, track.seek, track.position_ms,
                        u8::from(track.playing), u8::from(track.looping), track.volume, remote,
                    );
                    let elapsed = write_player(&mut stdin, command.as_bytes(), key, "music").await?;
                    log::info!(target: "android_tab_audio", "music_sent session={key} revision={} generation={} seek={} playing={} position_ms={} elapsed_ms={}",
                        latest.revision, track.generation, track.seek, track.playing, track.position_ms, elapsed.as_millis());
                    active_track = Some(track.generation);
                }
            }
        }
    }

    async fn write_player(
        stdin: &mut ChildStdin,
        bytes: &[u8],
        key: &str,
        kind: &str,
    ) -> Result<Duration, String> {
        let started = Instant::now();
        match timeout(Duration::from_secs(1), stdin.write_all(bytes)).await {
            Ok(Ok(())) => return Ok(started.elapsed()),
            Ok(Err(error)) => {
                log::warn!(target: "android_tab_audio", "adb_write_failed session={key} kind={kind} error={error}")
            }
            Err(_) => {
                log::warn!(target: "android_tab_audio", "adb_write_timeout session={key} kind={kind}")
            }
        }
        Err("发送声音到手机失败。".into())
    }

    struct CachedTrack {
        path: PathBuf,
        modified: std::time::SystemTime,
        size: u64,
        remote: String,
    }

    async fn cache_track(
        serial: &str,
        key: &str,
        path: &std::path::Path,
        revision: &str,
        cached: &mut Option<CachedTrack>,
        preloaded: Option<&CachedTrack>,
    ) -> Result<String, String> {
        let root = super::super::music_cmds::music_dir()
            .and_then(|root| root.canonicalize().map_err(|error| error.to_string()))?;
        let path = path.canonicalize().map_err(|_| "找不到本地音乐文件。")?;
        if !path.starts_with(root)
            || !path
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("mp3"))
            || !path.is_file()
        {
            return Err("请选择本地曲库中的 MP3 文件。".into());
        }
        let metadata = path.metadata().map_err(|error| error.to_string())?;
        let modified = metadata.modified().map_err(|error| error.to_string())?;
        if let Some(entry) = cached.as_ref().filter(|entry| {
            entry.path == path && entry.modified == modified && entry.size == metadata.len()
        }) {
            return Ok(entry.remote.clone());
        }
        let remote = if let Some(entry) = preloaded.filter(|entry| {
            entry.path == path && entry.modified == modified && entry.size == metadata.len()
        }) {
            log::info!(target: "android_tab_audio", "music_preload_hit session={key} revision={revision}");
            entry.remote.clone()
        } else {
            let remote = format!("/data/local/tmp/{key}_music_{revision}.mp3");
            let started = Instant::now();
            log::info!(target: "android_tab_audio", "music_push_start session={key} revision={revision} bytes={}", metadata.len());
            let result = timeout(
                Duration::from_secs(60),
                adb(serial).arg("push").arg(&path).arg(&remote).output(),
            )
            .await
            .map_err(|_| "传送本地音乐到手机超时。")?
            .map_err(|error| error.to_string())?;
            if !result.status.success() {
                return Err(format!(
                    "无法传送音乐到手机：{}",
                    String::from_utf8_lossy(&result.stderr).trim()
                ));
            }
            log::info!(target: "android_tab_audio", "music_push_complete session={key} revision={revision} elapsed_ms={}", started.elapsed().as_millis());
            remote
        };
        let previous = cached.replace(CachedTrack {
            path,
            modified,
            size: metadata.len(),
            remote: remote.clone(),
        });
        if let Some(previous) = previous {
            let _ = timeout(
                Duration::from_secs(3),
                adb(serial)
                    .args(["shell", "rm", "-f", &previous.remote])
                    .output(),
            )
            .await;
        }
        Ok(remote)
    }

    struct AttachedView {
        view: Webview,
        key: String,
        registration: Option<Registration>,
    }

    impl Drop for AttachedView {
        fn drop(&mut self) {
            let key = std::mem::take(&mut self.key);
            let Some(registration) = self.registration.take() else {
                return;
            };
            let label = self.view.label().to_owned();
            let _ = self.view.with_webview(move |platform| unsafe {
                if let Ok(core) = platform.controller().CoreWebView2() {
                    registration.detach(&core, &key, &label);
                }
            });
        }
    }

    struct Registration {
        message: i64,
        navigation: i64,
        was_muted: Option<bool>,
    }

    impl Registration {
        fn detach(&self, core: &ICoreWebView2, key: &str, label: &str) {
            unsafe {
                if let Ok(receiver) = core.GetDevToolsProtocolEventReceiver(PCWSTR(
                    wide("Runtime.bindingCalled").as_ptr(),
                )) {
                    let _ = receiver.remove_DevToolsProtocolEventReceived(self.message);
                }
                let _ = core.remove_NavigationStarting(self.navigation);
                if let Some(muted) = self.was_muted
                    && let Ok(audio) = core.cast::<ICoreWebView2_8>()
                {
                    let _ = browser_native::set_audio_muted(label, &audio, muted);
                }
                let script = wide(&format!("window.{key}_stop?.(); delete window.{key};"));
                let _ = core.ExecuteScript(PCWSTR(script.as_ptr()), None);
                let _ = devtools(
                    core,
                    "Runtime.removeBinding",
                    serde_json::json!({ "name": key }),
                );
            }
        }
    }

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain([0]).collect()
    }

    #[derive(serde::Deserialize)]
    struct BindingCall {
        name: String,
        payload: String,
    }

    #[derive(serde::Deserialize)]
    struct Message {
        kind: String,
        #[serde(default)]
        pcm: String,
    }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct CaptureReport {
        window_ms: u64,
        packets: u64,
        max_gap_ms: u64,
        sources: usize,
        running: bool,
        visible: bool,
    }

    unsafe fn devtools(
        core: &ICoreWebView2,
        method: &str,
        params: serde_json::Value,
    ) -> windows::core::Result<()> {
        unsafe {
            core.CallDevToolsProtocolMethod(
                PCWSTR(wide(method).as_ptr()),
                PCWSTR(wide(&params.to_string()).as_ptr()),
                &CallDevToolsProtocolMethodCompletedHandler::create(Box::new(|_, _| Ok(()))),
            )
        }
    }

    async fn attach(
        view: &Webview,
        key: String,
        local_source: Option<String>,
        packets: mpsc::Sender<Vec<u8>>,
        dropped: Arc<AtomicU64>,
        ended: mpsc::Sender<()>,
        events: Channel<String>,
    ) -> Result<AttachedView, String> {
        let (send, receive) = oneshot::channel();
        let attached_view = view.clone();
        let label = view.label().to_owned();
        view.with_webview(move |platform| unsafe {
            let result = (|| {
                let controller = platform.controller();
                let core = controller.CoreWebView2()?;
                if let Ok(suspend) =
                    core.cast::<webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_3>()
                {
                    suspend.Resume()?;
                }
                let mut registration = Registration {
                    message: 0,
                    navigation: 0,
                    was_muted: None,
                };
                if local_source.is_none() {
                    let audio = core.cast::<ICoreWebView2_8>()?;
                    registration.was_muted = Some(browser_native::audio_muted(&label, &audio)?);
                }
                let original_mute = registration.was_muted;
                let event_key = key.clone();
                let event_label = label.clone();
                let mut last_report = Instant::now();
                let receiver = core.GetDevToolsProtocolEventReceiver(PCWSTR(
                    wide("Runtime.bindingCalled").as_ptr(),
                ))?;
                receiver.add_DevToolsProtocolEventReceived(
                    &DevToolsProtocolEventReceivedEventHandler::create(Box::new(
                        move |sender, args| {
                            let (Some(core), Some(args)) = (sender, args) else {
                                return Ok(());
                            };
                            let mut raw = PWSTR::null();
                            args.ParameterObjectAsJson(&mut raw)?;
                            let raw = take_pwstr(raw);
                            if raw.len() > 24_000 || !raw.starts_with('{') {
                                return Ok(());
                            }
                            let Ok(call) = serde_json::from_str::<BindingCall>(&raw) else {
                                return Ok(());
                            };
                            if call.name != event_key {
                                return Ok(());
                            }
                            let Ok(message) = serde_json::from_str::<Message>(&call.payload) else {
                                return Ok(());
                            };
                            match message.kind.as_str() {
                                "pcm" => {
                                    if message.pcm.len() == ENCODED_PACKET_BYTES
                                        && message.pcm.bytes().all(|byte| {
                                            byte.is_ascii_alphanumeric()
                                                || matches!(byte, b'+' | b'/' | b'=')
                                        })
                                    {
                                        // Windows 上的 adb shell 可能把 PCM 中的 Ctrl+Z 当成文件结束。
                                        let mut bytes = message.pcm.into_bytes();
                                        bytes.push(b'\n');
                                        if matches!(packets.try_send(bytes), Err(mpsc::error::TrySendError::Full(_))) {
                                            dropped.fetch_add(1, Ordering::Relaxed);
                                        }
                                    }
                                }
                                "capture" if last_report.elapsed() >= Duration::from_secs(4) => {
                                    if let Ok(report) = serde_json::from_str::<CaptureReport>(&call.payload) {
                                        last_report = Instant::now();
                                        log::info!(target: "android_tab_audio",
                                            "capture session={event_key} window_ms={} packets={} max_gap_ms={} sources={} running={} visible={}",
                                            report.window_ms, report.packets, report.max_gap_ms,
                                            report.sources, report.running, report.visible);
                                    }
                                }
                                "playing" | "waiting" | "unsupported" => {
                                    if let Some(muted) = original_mute {
                                        let audio = core.cast::<ICoreWebView2_8>()?;
                                        browser_native::set_audio_muted(
                                            &event_label, &audio, muted || message.kind == "playing",
                                        )?;
                                    }
                                    log::info!(target: "android_tab_audio", "capture_state session={event_key} state={}", message.kind);
                                    let _ = events.send(message.kind);
                                }
                                _ => {}
                            }
                            Ok(())
                        },
                    )),
                    &mut registration.message,
                )?;
                let result = (|| {
                    core.add_NavigationStarting(
                        &NavigationStartingEventHandler::create(Box::new(move |_, _| {
                            let _ = ended.try_send(());
                            Ok(())
                        })),
                        &mut registration.navigation,
                    )?;
                    let script = include_str!("browser_tab_audio.js");
                    devtools(
                        &core,
                        "Runtime.addBinding",
                        serde_json::json!({ "name": key }),
                    )?;
                    devtools(
                        &core,
                        "Runtime.evaluate",
                        serde_json::json!({
                            "expression": format!("({script})({key:?}, {})", serde_json::json!(local_source)),
                            "userGesture": true,
                        }),
                    )
                })();
                match result {
                    Ok(()) => Ok(AttachedView { view: attached_view, key, registration: Some(registration) }),
                    Err(error) => {
                        registration.detach(&core, &key, &label);
                        Err(error)
                    }
                }
            })();
            let _ = send.send(result.map_err(|error: windows::core::Error| error.to_string()));
        })
        .map_err(|error| error.to_string())?;
        receive.await.map_err(|error| error.to_string())?
    }
}
