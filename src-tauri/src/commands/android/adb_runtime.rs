use super::resolve_adb;
use crate::core::process::hidden_command;
use std::{
    env,
    io::{Read, Write},
    net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream},
    process::{Child, Stdio},
    sync::Mutex,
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
        // Windows ????????? USB ???????????????
        let standard_address = SocketAddr::from((Ipv4Addr::LOCALHOST, 5037));
        if accepts_adb(standard_address) {
            return Ok(Self {
                child: None,
                socket: format!("tcp:{standard_address}"),
            });
        }
        Self::start_owned(wifi_endpoints)
    }

    fn start_owned(wifi_endpoints: &[String]) -> Result<Self, String> {
        let address = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .and_then(|listener| listener.local_addr())
            .map_err(|error| format!("无法分配 NexusDesk ADB 端口：{error}"))?;
        let socket = format!("tcp:{address}");
        let child = hidden_command(resolve_adb())
            .args(["-P", &address.port().to_string(), "nodaemon", "server"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| {
                format!("无法启动 NexusDesk ADB 服务，请检查 Platform-Tools 安装：{error}")
            })?;
        let mut server = Self {
            child: Some(child),
            socket,
        };
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let child = server.child.as_mut().unwrap();
            if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
                return Err(format!("NexusDesk ADB 服务启动后退出：{status}"));
            }
            if accepts_adb(address) {
                log::info!(target: "android_mirror", "ADB service started socket={} pid={}", server.socket, child.id());
                for endpoint in wifi_endpoints {
                    let mut connect = hidden_command(resolve_adb());
                    connect
                        .env("ADB_SERVER_SOCKET", &server.socket)
                        .args(["connect", endpoint]);
                    if let Err(error) = super::run_output_bytes(connect, Duration::from_secs(2)) {
                        log::warn!(target: "android_mirror", "ADB Wi-Fi reconnect failed: {error}");
                    }
                }
                return Ok(server);
            }
            if Instant::now() >= deadline {
                return Err("等待 NexusDesk ADB 服务启动超时。".into());
            }
            thread::sleep(Duration::from_millis(25));
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let Some(mut child) = self.child.take() else {
            return;
        };
        let _ = child.kill();
        if let Err(error) = child.wait() {
            log::warn!(target: "android_mirror", "ADB service exit socket={} error={error}", self.socket);
        } else {
            log::info!(target: "android_mirror", "ADB service stopped socket={}", self.socket);
        }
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
        if runtime.users == 0 {
            runtime.server.take();
        }
    }
}

pub(in crate::commands::android) fn acquire() -> Result<Lease, String> {
    let mut runtime = SERVER.lock().unwrap();
    if runtime.shutting_down {
        return Err("NexusDesk 正在退出。".into());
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
