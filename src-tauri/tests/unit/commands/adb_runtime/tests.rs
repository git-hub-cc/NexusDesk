use super::*;

fn fixture_command(mode: &str) -> Command {
    let mut command = hidden_command(env::current_exe().unwrap());
    let (_, test_module) = module_path!().split_once("::").unwrap();
    command
        .arg("--exact")
        .arg(format!("{test_module}::adb_server_fixture"))
        .args(["--ignored", "--nocapture"])
        .env("NEXUSDESK_TEST_ADB_MODE", mode);
    command
}

#[test]
#[ignore = "由 ADB 启动测试在独立进程中调用"]
fn adb_server_fixture() {
    match env::var("NEXUSDESK_TEST_ADB_MODE").as_deref() {
        Ok("exit") => {
            eprintln!("fixture bind failure");
            std::process::exit(23);
        }
        Ok("timeout") => thread::sleep(Duration::from_secs(30)),
        Ok("serve") => {
            let listener =
                TcpListener::bind(env::var("NEXUSDESK_TEST_ADB_ADDRESS").unwrap()).unwrap();
            for connection in listener.incoming() {
                let mut connection = connection.unwrap();
                let mut request = [0; 16];
                connection.read_exact(&mut request).unwrap();
                assert_eq!(&request, b"000chost:version");
                connection.write_all(b"OKAY00040029").unwrap();
            }
        }
        Ok("lifecycle") => {
            // 在独立进程验证应用退出，避免全局退出标记影响其他测试。
            let address = unused_address();
            let server = Server::start_local(address, fixture_server).unwrap();
            assert_eq!(server.socket, format!("tcp:{address}"));
            assert!(server.child.is_some());
            SERVER.lock().unwrap().server = Some(server);
            drop(acquire().unwrap());
            assert!(accepts_adb(address));
            let lease = acquire().unwrap();
            shutdown();
            assert!(!accepts_adb(address));
            assert!(acquire().is_err());
            drop(lease);
        }
        _ => {}
    }
}

#[test]
fn owned_server_stops_on_application_exit() {
    let result = fixture_command("lifecycle").output().unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
}

fn fixture_server(address: SocketAddr) -> Result<Server, String> {
    let mut command = fixture_command("serve");
    command.env("NEXUSDESK_TEST_ADB_ADDRESS", address.to_string());
    Server::start_process(command, address, Duration::from_secs(3))
}

fn unused_address() -> SocketAddr {
    TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .unwrap()
        .local_addr()
        .unwrap()
}

#[test]
fn existing_server_is_reused_and_left_running() {
    let address = unused_address();
    let owner = fixture_server(address).unwrap();
    let external = Server::start_local(address, |_| panic!("不应重复启动")).unwrap();
    assert!(external.child.is_none());
    assert_eq!(external.socket, owner.socket);
    drop(external);
    assert!(accepts_adb(address));
}

#[test]
fn occupied_non_adb_port_uses_owned_fallback() {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let server = Server::start_local(address, fixture_server).unwrap();
    let fallback = server.socket.strip_prefix("tcp:").unwrap().parse().unwrap();
    assert_ne!(address, fallback);
    assert!(server.child.is_some());
    assert!(accepts_adb(fallback));
    drop(server);
    assert!(!accepts_adb(fallback));
}

#[test]
fn failed_startup_preserves_both_errors() {
    let address = unused_address();
    let error = Server::start_local(address, |target| {
        Err(if address == target {
            "标准服务启动失败".into()
        } else {
            "独立服务启动失败".into()
        })
    })
    .err()
    .unwrap();
    assert!(error.contains("标准服务启动失败"), "{error}");
    assert!(error.contains("独立服务启动失败"), "{error}");
}

#[test]
fn startup_reports_child_exit_status_and_stderr() {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let error = Server::start_process(fixture_command("exit"), address, Duration::from_secs(3))
        .err()
        .unwrap();

    assert!(error.contains("启动后退出"), "{error}");
    assert!(error.contains(": 23"), "{error}");
    assert!(error.contains("fixture bind failure"), "{error}");
}

#[test]
fn startup_timeout_reports_the_stopped_child_status() {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let error = Server::start_process(
        fixture_command("timeout"),
        address,
        Duration::from_millis(200),
    )
    .err()
    .unwrap();

    assert!(error.contains("启动超时"), "{error}");
    assert!(error.contains(&address.to_string()), "{error}");
    assert!(error.contains("子进程退出状态"), "{error}");
}
