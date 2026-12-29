use super::resolve_adb;
use crate::core::process::hidden_command;
use std::{
    env,
    io::{Read, Write, sink},
    net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream},
    process::{Child, Command, ExitStatus, Stdio},
    sync::{Mutex, mpsc},
    thread,
    time::{Duration, Instant},
};

static SERVER: Mutex<Runtime> = Mutex::new(Runtime {
    server: None,
    users: 0,
    wifi_endpoints: Vec::new(),
    shutting_down: false,
});

struct Runtime {
    server: Option<Server>,
    users: usize,
    wifi_endpoints: Vec<String>,
    shutting_down: bool,
}

struct Server {
    child: Option<Child>,
    socket: String,
}

impl Server {
    fn start(wifi_endpoints: &[String]) -> Result<Self, String> {
        if let Some(socket) = configured_socket() {
            return Ok(Self {
                child: None,
                socket,
            });
        }
        let address = SocketAddr::from((Ipv4Addr::LOCALHOST, 5037));
        let server = Self::start_local(address, Self::start_owned)?;
        if server.child.is_none() {
            return Ok(server);
        }
        for endpoint in wifi_endpoints {
            let mut connect = hidden_command(resolve_adb());
            connect
                .env("ADB_SERVER_SOCKET", &server.socket)
                .args(["connect", endpoint]);
            if let Err(error) = super::run_output_bytes(connect, Duration::from_secs(2)) {
                log::warn!(target: "android_mirror", "ADB Wi-Fi reconnect failed: {error}");
            }
        }
        Ok(server)
    }

    fn start_local(
        address: SocketAddr,
        launch: impl Fn(SocketAddr) -> Result<Self, String>,
    ) -> Result<Self, String> {
        let external = || Self {
            child: None,
            socket: format!("tcp:{address}"),
        };
        if accepts_adb(address) {
            return Ok(external());
        }
        let reason = match launch(address) {
            Ok(server) => return Ok(server),
            // 其他客户端可能在检查后抢先启动了服务。
            Err(_) if accepts_adb(address) => return Ok(external()),
            Err(error) => error,
        };
        log::warn!(target: "android_mirror", "标准 ADB 服务不可用（{address}）：{reason}，尝试独立端口");
        let fallback = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .and_then(|listener| listener.local_addr())
            .map_err(|error| format!("无法分配 NexusDesk ADB 端口：{error}"))?;
        launch(fallback)
            .map_err(|error| format!("标准 ADB 服务不可用（{address}）：{reason}；{error}"))
    }

    fn start_owned(address: SocketAddr) -> Result<Self, String> {
        // 保留实际服务进程句柄，退出时不会误关其他客户端启动的服务。
        let mut command = hidden_command(resolve_adb());
        command.args(["-P", &address.port().to_string(), "nodaemon", "server"]);
        Self::start_process(command, address, Duration::from_secs(3))
            .inspect_err(|error| log::warn!(target: "android_mirror", "{error}"))
    }

    fn start_process(
        mut command: Command,
        address: SocketAddr,
        startup_timeout: Duration,
    ) -> Result<Self, String> {
        let mut child = command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| {
                format!("无法启动 NexusDesk ADB 服务，请检查 Platform-Tools 安装：{error}")
            })?;
        let mut stderr = child.stderr.take().unwrap();
        let mut server = Self {
            child: Some(child),
            socket: format!("tcp:{address}"),
        };
        let (send, receive) = mpsc::channel();
        thread::Builder::new()
            .name("adb-stderr".into())
            .spawn(move || {
                // 仅保留有限的启动错误输出，继续排空管道以免阻塞服务。
                let mut output = Vec::new();
                let _ = stderr.by_ref().take(4096).read_to_end(&mut output);
                let _ = send.send(output);
                let _ = std::io::copy(&mut stderr, &mut sink());
            })
            .map_err(|error| format!("无法读取 NexusDesk ADB 服务的错误输出：{error}"))?;
        let deadline = Instant::now() + startup_timeout;
        let error = loop {
            let socket = &server.socket;
            let child = server.child.as_mut().unwrap();
            if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
                break format!("NexusDesk ADB 服务启动后退出（{socket}）：{status}");
            }
            if accepts_adb(address) {
                log::info!(target: "android_mirror", "ADB service started socket={} pid={}", server.socket, child.id());
                return Ok(server);
            }
            if Instant::now() >= deadline {
                let mut error = format!("等待 NexusDesk ADB 服务启动超时（{socket}）");
                if let Some(status) = server.stop_child() {
                    error.push_str(&format!("，子进程退出状态：{status}"));
                }
                break error;
            }
            thread::sleep(Duration::from_millis(25));
        };
        if let Ok(output) = receive.recv_timeout(Duration::from_millis(100)) {
            let output = String::from_utf8_lossy(&output);
            if !output.trim().is_empty() {
                return Err(format!("{error}；标准错误：{}", output.trim()));
            }
        }
        Err(error)
    }

    fn stop_child(&mut self) -> Option<ExitStatus> {
        let mut child = self.child.take()?;
        let _ = child.kill();
        match child.wait() {
            Ok(status) => {
                log::info!(target: "android_mirror", "ADB service stopped socket={} status={status}", self.socket);
                Some(status)
            }
            Err(error) => {
                log::warn!(target: "android_mirror", "ADB service exit socket={} error={error}", self.socket);
                None
            }
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.stop_child();
    }
}

fn configured_socket() -> Option<String> {
    if let Ok(socket) = env::var("ADB_SERVER_SOCKET")
        && !socket.is_empty()
    {
        return Some(socket);
    }
    let host = env::var("ANDROID_ADB_SERVER_ADDRESS").ok();
    let port = env::var("ANDROID_ADB_SERVER_PORT").ok();
    if host.is_none() && port.is_none() {
        return None;
    }
    let host = host.as_deref().unwrap_or("127.0.0.1");
    let port = port.as_deref().unwrap_or("5037");
    Some(format!("tcp:{host}:{port}"))
}

fn accepts_adb(address: SocketAddr) -> bool {
    let probe = || -> std::io::Result<bool> {
        let timeout = Duration::from_millis(100);
        let mut stream = TcpStream::connect_timeout(&address, timeout)?;
        stream.set_read_timeout(Some(timeout))?;
        stream.set_write_timeout(Some(timeout))?;
        stream.write_all(b"000chost:version")?;
        let mut response = [0; 12];
        stream.read_exact(&mut response)?;
        Ok(&response[..8] == b"OKAY0004" && response[8..].iter().all(u8::is_ascii_hexdigit))
    };
    probe().unwrap_or(false)
}

pub(in crate::commands::android) struct Lease {
    socket: String,
    #[cfg(test)]
    detached: bool,
}

impl Lease {
    pub(in crate::commands::android) fn socket(&self) -> &str {
        &self.socket
    }

    #[cfg(test)]
    #[allow(dead_code, reason = "由独立 Rust 测试宿主注入的夹具调用")]
    pub(in crate::commands::android) fn detached_for_test() -> Self {
        Self {
            socket: String::new(),
            detached: true,
        }
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        #[cfg(test)]
        if self.detached {
            return;
        }
        let mut runtime = SERVER.lock().unwrap();
        runtime.users -= 1;
        if runtime.users == 0
            && runtime
                .server
                .as_ref()
                .is_some_and(|server| server.child.is_none())
        {
            runtime.server.take();
        }
    }
}

pub(in crate::commands::android) fn acquire() -> Result<Lease, String> {
    let mut runtime = SERVER.lock().unwrap();
    if runtime.shutting_down {
        return Err("NexusDesk 正在退出。".into());
    }
    if let Some(child) = runtime
        .server
        .as_mut()
        .and_then(|server| server.child.as_mut())
        && child
            .try_wait()
            .map_err(|error| error.to_string())?
            .is_some()
    {
        runtime.server.take();
    }
    let socket = match &runtime.server {
        Some(server) => server.socket.clone(),
        None => {
            let server = Server::start(&runtime.wifi_endpoints)?;
            let socket = server.socket.clone();
            runtime.server = Some(server);
            socket
        }
    };
    runtime.users += 1;
    Ok(Lease {
        socket,
        #[cfg(test)]
        detached: false,
    })
}

pub(super) fn remember_wifi_endpoint(endpoint: &str) {
    let mut runtime = SERVER.lock().unwrap();
    if !runtime.wifi_endpoints.iter().any(|saved| saved == endpoint) {
        runtime.wifi_endpoints.push(endpoint.into());
    }
}

pub(crate) fn shutdown() {
    let mut runtime = SERVER.lock().unwrap();
    runtime.shutting_down = true;
    runtime.server.take();
}
