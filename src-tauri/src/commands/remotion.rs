use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{LazyLock, Mutex, mpsc};
use std::time::Duration;
use tauri::ipc::Channel;

static SERVICES: LazyLock<Mutex<HashMap<String, Child>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn close(mut child: Child) {
    drop(child.stdin.take());
    std::thread::spawn(move || {
        for _ in 0..50 {
            if matches!(child.try_wait(), Ok(Some(_))) {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let _ = child.kill();
        let _ = child.wait();
    });
}

fn project_root(path: &Path) -> Result<&Path, String> {
    if !matches!(
        path.file_name().and_then(|v| v.to_str()),
        Some("nexus.remotion.json" | "package.json")
    ) {
        return Err("时间轴路径无效".into());
    }
    let root = path
        .parent()
        .filter(|root| root.is_absolute())
        .ok_or("找不到项目目录")?;
    if !root.join("package.json").is_file() {
        return Err("找不到项目 package.json".into());
    }
    Ok(root)
}

fn project_command(root: &Path, program: &str) -> Command {
    let mut command = Command::new(program);
    command.current_dir(root);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command
}

#[tauri::command]
pub async fn remotion_install(path: PathBuf) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = project_root(&path)?;
        let npm = if cfg!(windows) { "npm.cmd" } else { "npm" };
        let output = project_command(root, npm)
            .args(["i", "--include=dev"])
            .output()
            .map_err(|e| format!("无法启动 npm：{e}"))?;
        if output.status.success() {
            return Ok(());
        }
        let detail = String::from_utf8_lossy(&output.stderr);
        Err(format!(
            "npm i 失败（{}）\n{}",
            output.status,
            detail.trim()
        ))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn launch(
    path: PathBuf,
    entry: Option<String>,
    events: Channel<Value>,
) -> Result<(String, Value), String> {
    let root = project_root(&path)?;
    let native = path.file_name().and_then(|v| v.to_str()) == Some("package.json");
    let mut child = project_command(root, "node")
        .args([
            "--input-type=module",
            "-e",
            include_str!("remotion/server.mjs"),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|e| format!("无法启动 Node.js：{e}"))?;
    let scripts = json!({
        "entry": entry,
        "nativeProject": native,
        "project": include_str!("remotion/project.mjs"),
        "native": include_str!("remotion/native.mjs"),
        "preview": include_str!("remotion/preview.jsx"),
        "media": include_str!("remotion/media.mjs"),
        "render": include_str!("remotion/render.mjs"),
        "encoder": include_str!("remotion/encode.jsx"),
    });
    writeln!(child.stdin.as_mut().unwrap(), "{scripts}").map_err(|e| e.to_string())?;
    let output = child.stdout.take().unwrap();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut lines = BufReader::new(output).lines();
        let message = lines.next().and_then(Result::ok).unwrap_or_default();
        let ready = preview_ready(&message).ok_or(message);
        let started = ready.is_ok();
        if tx.send(ready).is_err() || !started {
            return;
        }
        for line in lines.map_while(Result::ok) {
            if let Ok(data) = serde_json::from_str(&line) {
                let _ = events.send(data);
            }
        }
        let _ = events.send(json!({"closed":true}));
    });
    let ready = match rx.recv_timeout(Duration::from_secs(20)) {
        Ok(Ok(ready)) => ready,
        result => {
            close(child);
            let detail = match result {
                Ok(Err(message)) if !message.is_empty() => message,
                Err(mpsc::RecvTimeoutError::Timeout) => "等待预览服务启动超时".into(),
                _ => "预览进程退出，未返回启动信息".into(),
            };
            return Err(format!("启动 Remotion 失败。{detail}"));
        }
    };
    let id = uuid::Uuid::new_v4().to_string();
    SERVICES.lock().unwrap().insert(id.clone(), child);
    Ok((id, ready))
}

fn preview_ready(message: &str) -> Option<Value> {
    if message.starts_with("http://127.0.0.1:") {
        return Some(json!({"url": message}));
    }
    serde_json::from_str::<Value>(message).ok().filter(|value| {
        value["url"]
            .as_str()
            .is_some_and(|url| url.starts_with("http://127.0.0.1:"))
    })
}

#[tauri::command]
pub async fn remotion_start(
    path: PathBuf,
    entry: Option<String>,
    events: Channel<Value>,
) -> Result<(String, Value), String> {
    tauri::async_runtime::spawn_blocking(move || launch(path, entry, events))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn remotion_request(id: String, request: Value) -> Result<(), String> {
    let mut services = SERVICES.lock().unwrap();
    let input = services
        .get_mut(&id)
        .and_then(|child| child.stdin.as_mut())
        .ok_or("预览服务已停止")?;
    writeln!(input, "{request}").map_err(|e| e.to_string())
}

#[tauri::command]
pub fn remotion_stop(id: String) {
    if let Some(child) = SERVICES.lock().unwrap().remove(&id) {
        close(child);
    }
}
