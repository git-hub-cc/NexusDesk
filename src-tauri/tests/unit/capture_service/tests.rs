use super::*;
fn pair() -> (TcpStream, TcpStream) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    (client, listener.accept().unwrap().0)
}
#[test]
fn accepted_connection_waits_for_delayed_heartbeat_and_preserves_buffered_packets() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    let mut client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let deadline = Instant::now() + Duration::from_secs(2);
    let server = loop {
        match listener.accept() {
            Ok((stream, _)) => break stream,
            Err(error)
                if error.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < deadline =>
            {
                std::thread::sleep(Duration::from_millis(1));
            }
            Err(error) => panic!("accept failed: {error}"),
        }
    };
    configure_stream(&server).unwrap();
    let writer = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(100));
        client
            .write_all(b"{\"kind\":\"hello\"}\n{\"kind\":\"ping\"}\n")
            .unwrap();
        std::thread::sleep(Duration::from_millis(100));
        client.write_all(b"{\"kind\":\"ping\"}\n").unwrap();
    });
    let mut reader = BufReader::new(server);
    assert_eq!(read(&mut reader).unwrap().kind, "hello");
    assert_eq!(read(&mut reader).unwrap().kind, "ping");
    assert_eq!(read(&mut reader).unwrap().kind, "ping");
    writer.join().unwrap();
    assert!(read(&mut reader).is_err());
}
#[test]
fn repeated_disconnects_back_off_with_a_bounded_delay() {
    assert!(reconnect_delay(1) >= Duration::from_millis(500));
    assert!(reconnect_delay(2) >= Duration::from_secs(1));
    assert!(reconnect_delay(1000) <= Duration::from_millis(8250));
}
#[test]
fn closing_project_a_keeps_project_b_connected() {
    let (a, a_server) = pair();
    let (b, b_server) = pair();
    let mut peers = Peers::default();
    peers.clients.insert(
        1,
        Peer {
            stream: a_server,
            focus: 2,
        },
    );
    peers.clients.insert(
        2,
        Peer {
            stream: b_server,
            focus: 1,
        },
    );
    assert_eq!(selected(&peers), Some(1));
    drop(a);
    let mut a_reader = BufReader::new(peers.clients.get(&1).unwrap().stream.try_clone().unwrap());
    assert!(read(&mut a_reader).is_err());
    peers.clients.remove(&1);
    assert_eq!(selected(&peers), Some(2));
    send(
        &mut peers.clients.get_mut(&2).unwrap().stream,
        &Packet {
            kind: "capture-complete".into(),
            payload: serde_json::json!({"text":"识别结果"}),
            ..Default::default()
        },
    )
    .unwrap();
    let packet = read(&mut BufReader::new(b)).unwrap();
    assert_eq!(packet.kind, "capture-complete");
    assert_eq!(packet.payload["text"], "识别结果");
}
#[test]
fn service_lease_prevents_duplicate_hosts_and_recovers_after_exit() {
    let path = std::env::temp_dir().join(format!(
        "nexusdesk-capture-lease-{}.lock",
        std::process::id()
    ));
    let open = || {
        OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&path)
            .unwrap()
    };
    let first = open();
    first.try_lock().unwrap();
    let second = open();
    assert!(second.try_lock().is_err());
    drop(first);
    second.try_lock().unwrap();
    drop(second);
    std::fs::remove_file(path).unwrap();
}
#[test]
fn protocol_rejects_incomplete_or_oversized_messages() {
    let (mut client, server) = pair();
    client.write_all(b"{\"kind\":\"start\"}").unwrap();
    drop(client);
    assert!(read(&mut BufReader::new(server)).is_err());
    let (mut client, server) = pair();
    let writer = std::thread::spawn(move || {
        let _ = client.write_all(&vec![b'x'; 1024 * 1024 + 1]);
    });
    assert!(read(&mut BufReader::new(server)).is_err());
    writer.join().unwrap();
}
