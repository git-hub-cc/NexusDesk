use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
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

fn launch(
    path: PathBuf,
    entry: Option<String>,
    events: Channel<Value>,
) -> Result<(String, Value), String> {
    if !matches!(
        path.file_name().and_then(|v| v.to_str()),
        Some("nexus.remotion.json" | "package.json")
    ) {
        return Err("时间轴路径无效".into());
    }
    let root = path.parent().ok_or("找不到项目目录")?;
    if !root.join("package.json").is_file() {
        return Err("找不到项目 package.json".into());
    }
    let native = path.file_name().and_then(|v| v.to_str()) == Some("package.json");
    let mut command = Command::new("node");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut child = command
        .current_dir(root)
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
        let _ = tx.send(lines.next().and_then(Result::ok));
        for line in lines.map_while(Result::ok) {
            if let Ok(data) = serde_json::from_str(&line) {
                let _ = events.send(data);
            }
        }
        let _ = events.send(json!({"closed":true}));
    });
    let message = rx
        .recv_timeout(Duration::from_secs(20))
        .ok()
        .flatten()
        .unwrap_or_default();
    let ready = if message.starts_with("http://127.0.0.1:") {
        Some(json!({"url": message}))
    } else {
        serde_json::from_str::<Value>(&message)
            .ok()
            .filter(|value| {
                value["url"]
                    .as_str()
                    .is_some_and(|url| url.starts_with("http://127.0.0.1:"))
            })
    };
    let Some(ready) = ready else {
        close(child);
        return Err(format!(
            "启动 Remotion 失败，请检查 Node.js 和项目依赖。{message}"
        ));
    };
    let id = uuid::Uuid::new_v4().to_string();
    SERVICES.lock().unwrap().insert(id.clone(), child);
    Ok((id, ready))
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
