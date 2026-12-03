use std::sync::Mutex;

use tauri::{Manager, Window, ipc::Channel};
use tokio::sync::oneshot;

struct Session {
    id: String,
    owner: String,
    label: String,
    stop: Option<oneshot::Sender<()>>,
    finished: tokio::sync::watch::Receiver<bool>,
}

#[derive(Default)]
pub struct TabAudioState(Mutex<Option<Session>>);

impl TabAudioState {
    pub fn close_window(&self, owner: &str) {
        let mut session = self.0.lock().unwrap();
        if let Some(entry) = session.as_mut().filter(|entry| entry.owner == owner) {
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
) -> Result<(), String> {
    #[cfg(not(windows))]
    {
        let _ = (window, id, serial, label, local_source, events);
        Err("标签页声音目前支持 Windows。".into())
    }
    #[cfg(windows)]
    windows_audio::start(window, id, serial, label, local_source, events)
}

#[cfg(windows)]
mod windows_audio {
    use super::*;
    use std::{process::Stdio, time::Duration};
    use tauri::Webview;
    use tokio::{
        io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
        process::{Child, Command},
        sync::mpsc,
        time::timeout,
    };
    use webview2_com::{
        CallDevToolsProtocolMethodCompletedHandler, DevToolsProtocolEventReceivedEventHandler,
        Microsoft::Web::WebView2::Win32::{ICoreWebView2, ICoreWebView2_8},
        NavigationStartingEventHandler, take_pwstr,
    };
    use windows::core::{Interface, PCWSTR, PWSTR};

    const ENCODED_PACKET_BYTES: usize = (4096_usize * 4).div_ceil(3) * 4;

    pub(super) fn start(
        window: Window,
        id: String,
        serial: String,
        label: Option<String>,
        local_source: Option<String>,
        events: Channel<String>,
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
        let state = window.state::<TabAudioState>();
        let mut session = state.0.lock().unwrap();
        if session.is_some() {
            return Err("请先停止正在转发的标签页声音。".into());
        }
        *session = Some(Session {
            id,
            owner: window.label().into(),
            label: label.clone(),
            stop: Some(stop),
            finished,
        });
        drop(session);
        tauri::async_runtime::spawn(async move {
            let result = run(
                window.clone(),
                &label,
                local_source,
                serial,
                key,
                &events,
                cancelled,
            )
            .await;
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

    async fn player(serial: &str, remote: &str) -> Result<Child, String> {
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
        BufReader::new(child.stdout.take().ok_or("无法读取安卓播放器状态。")?)
            .read_line(&mut ready)
            .await
            .map_err(|error| error.to_string())?;
        if ready.trim() != "ready" {
            return Err("手机无法启动媒体播放，请确认设备运行 Android 7.0 或更高版本。".into());
        }
        Ok(child)
    }

    async fn run(
        window: Window,
        label: &str,
        local_source: Option<String>,
        serial: String,
        key: String,
        events: &Channel<String>,
        mut cancelled: oneshot::Receiver<()>,
    ) -> Result<(), String> {
        let remote = format!("/data/local/tmp/{key}.dex");
        let opened = tokio::select! {
            _ = &mut cancelled => Ok(None),
            result = timeout(Duration::from_secs(12), player(&serial, &remote)) => match result {
                Ok(result) => result.map(Some),
                Err(_) => Err("连接安卓播放器超时。".into()),
            },
        };
        let result = match opened {
            Ok(Some(child)) => {
                stream(window, label, local_source, key, events, cancelled, child).await
            }
            Ok(None) => Ok(()),
            Err(reason) => Err(reason),
        };
        let _ = timeout(
            Duration::from_secs(3),
            adb(&serial).args(["shell", "rm", "-f", &remote]).output(),
        )
        .await;
        result
    }

    async fn stream(
        window: Window,
        label: &str,
        local_source: Option<String>,
        key: String,
        events: &Channel<String>,
        mut cancelled: oneshot::Receiver<()>,
        mut player: Child,
    ) -> Result<(), String> {
        let view = window.get_webview(label).ok_or("网页标签页已关闭。")?;
        let mut stdin = player.stdin.take().ok_or("无法写入安卓播放器。")?;
        let (packets, mut audio) = mpsc::channel(4);
        let (ended, mut navigation) = mpsc::channel(1);
        let registration = attach(
            &view,
            key.clone(),
            local_source,
            packets,
            ended,
            events.clone(),
        )
        .await?;
        let result = loop {
            tokio::select! {
                _ = &mut cancelled => break Ok(()),
                _ = navigation.recv() => break Ok(()),
                _ = player.wait() => {
                    let mut detail = String::new();
                    if let Some(stderr) = player.stderr.take() {
                        let _ = timeout(
                            Duration::from_secs(1),
                            stderr.take(4096).read_to_string(&mut detail),
                        ).await;
                    }
                    let detail = detail.trim();
                    break Err(if detail.is_empty() {
                        "安卓设备已断开或停止播放。".into()
                    } else {
                        format!("安卓播放器已停止：{detail}")
                    });
                }
                packet = audio.recv() => {
                    let Some(packet) = packet else { break Ok(()); };
                    if !matches!(timeout(Duration::from_secs(1), stdin.write_all(&packet)).await, Ok(Ok(()))) {
                        break Err("发送声音到手机失败。".into());
                    }
                }
            }
        };
        drop(stdin);
        let _ = view.with_webview(move |platform| unsafe {
            if let Ok(core) = platform.controller().CoreWebView2() {
                registration.detach(&core, &key);
            }
        });
        result
    }

    struct Registration {
        message: i64,
        navigation: i64,
        was_muted: Option<bool>,
    }

    impl Registration {
        fn detach(&self, core: &ICoreWebView2, key: &str) {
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
                    let _ = audio.SetIsMuted(muted);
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
        pcm: String,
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
        ended: mpsc::Sender<()>,
        events: Channel<String>,
    ) -> Result<Registration, String> {
        let (send, receive) = oneshot::channel();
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
                    let mut muted = Default::default();
                    audio.IsMuted(&mut muted)?;
                    registration.was_muted = Some(muted.as_bool());
                }
                let original_mute = registration.was_muted;
                let event_key = key.clone();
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
                                        let _ = packets.try_send(bytes);
                                    }
                                }
                                "playing" | "waiting" | "unsupported" => {
                                    if let Some(muted) = original_mute {
                                        core.cast::<ICoreWebView2_8>()?
                                            .SetIsMuted(muted || message.kind == "playing")?;
                                    }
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
                    Ok(()) => Ok(registration),
                    Err(error) => {
                        registration.detach(&core, &key);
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
