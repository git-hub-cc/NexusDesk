use serde::{Deserialize, Serialize};
use std::{
    io::{BufRead, BufReader, Read, Seek, SeekFrom, Write},
    process::{Child, Command, ExitStatus, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};

pub(crate) const WORKER_ARGUMENT: &str = "--git-clone-worker";

#[derive(Deserialize, Serialize)]
pub(crate) struct CloneInput {
    pub url: String,
    pub target_path: String,
    pub token: String,
    pub host: Option<String>,
}

pub(crate) fn run_worker() {
    let mut stdin = BufReader::new(std::io::stdin());
    let mut line = String::new();
    let result = stdin
        .read_line(&mut line)
        .map_err(|error| format!("无法读取克隆参数：{error}"))
        .and_then(|_| serde_json::from_str::<CloneInput>(&line).map_err(|error| error.to_string()))
        .and_then(|input| {
            // 主进程退出会关闭管道，工作进程随之退出，避免后台遗留克隆任务。
            std::thread::spawn(move || {
                let _ = stdin.read(&mut [0]);
                std::process::exit(1);
            });
            clone_repository(input)
        });
    let success = result.is_ok();
    let mut stdout = std::io::stdout().lock();
    let written = serde_json::to_writer(&mut stdout, &result).is_ok() && stdout.flush().is_ok();
    drop(stdout);
    std::process::exit(if success && written { 0 } else { 1 });
}

fn clone_repository(input: CloneInput) -> Result<(), String> {
    let mut callbacks = git2::RemoteCallbacks::new();
    if let Some(host) = input.host.as_deref() {
        callbacks.credentials(|credential_url, _, allowed| {
            let trusted = reqwest::Url::parse(credential_url)
                .is_ok_and(|url| url.scheme() == "https" && url.host_str() == Some(host));
            if trusted && allowed.contains(git2::CredentialType::USER_PASS_PLAINTEXT) {
                git2::Cred::userpass_plaintext("oauth2", &input.token)
            } else {
                Err(git2::Error::from_str("无法为该地址提供凭据"))
            }
        });
    }
    let mut fetch = git2::FetchOptions::new();
    fetch.remote_callbacks(callbacks);
    git2::build::RepoBuilder::new()
        .fetch_options(fetch)
        .clone(&input.url, std::path::Path::new(&input.target_path))
        .map(drop)
        .map_err(|error| error.to_string())
}

pub(crate) fn run(input: &CloneInput, cancelled: &AtomicBool) -> Result<(), String> {
    if cancelled.load(Ordering::Relaxed) {
        return Err("克隆已取消".into());
    }
    let executable = std::env::current_exe().map_err(|error| error.to_string())?;
    // 使用文件接收结果，避免较长的错误信息填满管道后阻塞工作进程退出。
    let mut output = tempfile::tempfile().map_err(|error| error.to_string())?;
    let mut command = Command::new(executable);
    command
        .arg(WORKER_ARGUMENT)
        .stdin(Stdio::piped())
        .stdout(output.try_clone().map_err(|error| error.to_string())?)
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut child = CloneChild(
        command
            .spawn()
            .map_err(|error| format!("无法启动克隆进程：{error}"))?,
    );
    // Token 仅通过标准输入传递，不写入命令行或临时参数文件。
    let stdin = child.0.stdin.as_mut().ok_or("无法打开克隆进程输入")?;
    serde_json::to_writer(&mut *stdin, input)
        .map_err(|error| format!("无法传递克隆参数：{error}"))?;
    stdin
        .write_all(b"\n")
        .and_then(|_| stdin.flush())
        .map_err(|error| format!("无法传递克隆参数：{error}"))?;
    let status = wait_for_child(&mut child, cancelled)?;
    output
        .seek(SeekFrom::Start(0))
        .map_err(|error| error.to_string())?;
    let result: Result<(), String> =
        serde_json::from_reader(output).map_err(|_| format!("克隆进程异常退出（{status}）"))?;
    result?;
    if !status.success() {
        return Err(format!("克隆进程异常退出（{status}）"));
    }
    Ok(())
}

struct CloneChild(Child);

impl Drop for CloneChild {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn wait_for_child(child: &mut CloneChild, cancelled: &AtomicBool) -> Result<ExitStatus, String> {
    loop {
        if cancelled.load(Ordering::Relaxed) {
            child
                .0
                .kill()
                .or_else(|error| child.0.try_wait()?.map(|_| ()).ok_or(error))
                .map_err(|error| format!("无法终止克隆进程：{error}"))?;
            child
                .0
                .wait()
                .map_err(|error| format!("无法等待克隆进程退出：{error}"))?;
            return Err("克隆已取消".into());
        }
        if let Some(status) = child.0.try_wait().map_err(|error| error.to_string())? {
            return Ok(status);
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/unit/clone_service/tests.rs"
    ));
}
