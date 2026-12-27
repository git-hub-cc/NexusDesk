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
        _ => {}
    }
}

#[test]
fn startup_recognizes_a_ready_adb_server() {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let responder = thread::spawn(move || {
        let (mut connection, _) = listener.accept().unwrap();
        connection
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut request = [0; 16];
        connection.read_exact(&mut request).unwrap();
        assert_eq!(&request, b"000chost:version");
        connection.write_all(b"OKAY00040029").unwrap();
    });

    let server =
        Server::start_process(fixture_command("timeout"), address, Duration::from_secs(3)).unwrap();

    responder.join().unwrap();
    assert_eq!(server.socket, format!("tcp:{address}"));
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
