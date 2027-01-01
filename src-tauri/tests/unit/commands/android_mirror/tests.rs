use super::*;
use std::{io::Cursor, net::TcpListener};

#[test]
fn screen_timeout_override_requires_a_readable_primary_display() {
    let mut command = Command::new("adb");
    let mut secondary = session("secondary");
    Arc::get_mut(&mut secondary).unwrap().secondary = true;
    let primary = session("primary");
    assert_eq!(
        configure_screen_timeout(&mut command, &secondary, |_| panic!()),
        None
    );
    for result in [Err("offline".into()), Ok("invalid".into()), Ok("".into())] {
        assert_eq!(
            configure_screen_timeout(&mut command, &primary, |_| result),
            None
        );
    }
    assert_eq!(command.get_args().count(), 0);
    for original in ["30000", "null"] {
        let mut command = Command::new("adb");
        let saved = configure_screen_timeout(&mut command, &primary, |serial| {
            assert_eq!(serial, primary.serial);
            Ok(original.into())
        });
        assert_eq!(saved.as_deref(), Some(original));
        assert_eq!(
            command.get_args().collect::<Vec<_>>(),
            ["screen_off_timeout=2147483647"]
        );
    }
}

#[test]
fn screen_timeout_restore_preserves_user_changes_and_unset_values() {
    for (original, current, expected) in [
        ("30000", "2147483647", Some("put system screen_off_timeout 30000")),
        ("null", "2147483647", Some("delete system screen_off_timeout")),
        ("30000", "60000", None),
        ("30000", "30000", None),
        ("2147483647", "2147483647", None),
        ("30000", "invalid", None),
    ] {
        let mut calls = Vec::new();
        restore_timeout_setting(original, |operation| {
            calls.push(operation.join(" "));
            Ok(current.into())
        })
        .unwrap();
        assert_eq!(calls[0], "get system screen_off_timeout");
        assert_eq!(calls.get(1).map(String::as_str), expected);
        assert_eq!(calls.len(), 1 + usize::from(expected.is_some()));
    }
}

#[test]
fn screen_timeout_restore_reports_read_and_write_failures() {
    for failure in ["get", "put", "delete"] {
        let original = if failure == "delete" { "null" } else { "30000" };
        let result = restore_timeout_setting(original, |operation| {
            if operation[0] == failure {
                Err("offline".into())
            } else {
                Ok("2147483647".into())
            }
        });
        assert_eq!(result, Err("offline".into()));
    }
}

#[test]
fn secondary_mirrors_coexist_with_the_main_mirror_and_close_independently() {
    let state = MirrorState::default();
    let (main, _) = state.reserve("main", "primary", "phone".into(), false).unwrap();
    let (secondary, _) = state.reserve("android-app-one", "secondary", "phone".into(), true).unwrap();
    let (other, _) = state.reserve("android-app-two", "other", "phone".into(), true).unwrap();

    assert!(!Arc::ptr_eq(&main.lifecycle, &secondary.lifecycle));
    assert!(!Arc::ptr_eq(&secondary.lifecycle, &other.lifecycle));
    assert!(state.reserve("main", "duplicate-main", "phone".into(), false).is_err());
    assert!(state.reserve("android-app-one", "duplicate-app", "phone".into(), true).is_err());
    assert!(state.session("main", "secondary").is_err());

    state.close_window("android-app-one");
    assert!(state.session("android-app-one", "secondary").is_err());
    assert!(state.session("main", "primary").is_ok());
    assert!(state.session("android-app-two", "other").is_ok());
}

#[test]
fn secondary_display_id_and_keyboard_state_are_display_specific() {
    assert_eq!(new_display_id("[server] INFO: New display: 1080x1920/420 (id=25)"), Some(25));
    assert_eq!(new_display_id("New display: 1080x1920/420 (id=0)"), None);
    assert_eq!(new_display_id("New display: unknown"), None);

    let visible = "mCurDisplayId=25\nmInputShown=true\nmIsInputViewShown=true";
    assert!(secondary_keyboard_visible(visible, 25));
    assert!(!secondary_keyboard_visible(visible, 0));
    assert!(!secondary_keyboard_visible("mCurDisplayId=25\nmInputShown=false\nmIsInputViewShown=true", 25));
    assert!(!secondary_keyboard_visible("mInputShown=true", 25));
}

#[test]
fn physical_screen_power_ignores_virtual_and_external_displays() {
    assert_eq!(
        physical_screen_on(concat!(
            "Display 1\n    connectionType=Internal\n    powerMode=Off\n\n",
            "Display 2\n    connectionType=External\n    powerMode=On\n\n",
            "Virtual Display 3\n    powerMode=On",
        )),
        Some(false)
    );
    assert_eq!(
        physical_screen_on("Display 1 (internal, primary, \"Panel\")\n   powerMode=DOZE"),
        Some(true)
    );
    assert_eq!(
        physical_screen_on(
            "+ DisplayDevice{1, internal, primary, \"Panel\"}\n   powerMode=OFF (0),"
        ),
        Some(false)
    );
    assert_eq!(
        physical_screen_on("Virtual Display 1\n    powerMode=On"),
        None
    );
}

#[test]
fn startup_discovery_retries_adb_errors_and_empty_lists() {
    let mut attempts = [
        Err("ADB server failed to start".to_owned()),
        Ok(Vec::new()),
        Ok(parse_devices("phone device model:Phone transport_id:1")),
    ]
    .into_iter();
    let devices = list_devices_with_retry(true, || attempts.next().unwrap()).unwrap();
    assert_eq!(devices[0].serial, "phone");

    let mut attempts = [Ok(Vec::new())].into_iter();
    assert!(list_devices_with_retry(false, || attempts.next().unwrap())
        .unwrap()
        .is_empty());
}

#[test]
fn media_cache_evicts_old_entries_and_protects_open_previews() {
    let cache = tempfile::tempdir().unwrap();
    let entry = |name: &str, age: u64| {
        let directory = cache.path().join(name.repeat(64));
        fs::create_dir(&directory).unwrap();
        fs::write(directory.join("file.mp3"), [0; 4]).unwrap();
        open_cache_lock(&directory.join(".lease"))
            .unwrap()
            .set_modified(UNIX_EPOCH + Duration::from_secs(age))
            .unwrap();
        directory
    };
    let active = entry("a", 1_700_000_000);
    let old = entry("b", 1_700_000_100);
    let recent = entry("c", 1_700_000_200);
    let current = cache.path().join("d".repeat(64));
    let lease = open_cache_lock(&active.join(".lease")).unwrap();
    lease.lock_shared().unwrap();

    reserve_media_cache(cache.path(), &current, 4, 12).unwrap();
    assert!(active.exists());
    assert!(!old.exists());
    assert!(recent.exists());

    assert!(reserve_media_cache(cache.path(), &recent, 4, 8).is_err());
    drop(lease);
    reserve_media_cache(cache.path(), &recent, 4, 8).unwrap();
    assert!(!active.exists());
    assert!(recent.exists());
}

#[test]
fn clipboard_text_is_received_after_write_acknowledgements() {
    let mut stream = &b"\x01\x00\x00\x00\x00\x00\x00\x00\x01\
                        \x00\x00\x00\x00\x03one\
                        \x01\x00\x00\x00\x00\x00\x00\x00\x02\
                        \x00\x00\x00\x00\x03two"[..];

    assert_eq!(read_clipboard_text(&mut stream).unwrap(), "one");
    assert_eq!(read_clipboard_text(&mut stream).unwrap(), "two");
    assert!(stream.is_empty());
}

#[test]
fn display_power_control_accepts_normal_mode() {
    assert!(valid_display_power_mode(0));
    assert!(valid_display_power_mode(2));
    assert!(!valid_display_power_mode(5));
}

#[test]
fn input_method_visibility_tracks_the_shown_window() {
    assert!(input_method_visible("mInputShown=true"));
    assert!(input_method_visible("mInputViewShown=true"));
    assert!(!input_method_visible(
        "mInputShown=false\nmShowRequested=true"
    ));
    assert!(!input_method_visible("mLastInputShown=true"));
    assert!(!input_method_visible("no input method state"));
}

#[test]
fn deletion_rejects_root_and_traversal_and_quotes_special_names() {
    for path in [
        "/",
        "//",
        "/sdcard/..",
        "/sdcard/./a",
        "relative",
        "/sdcard/\0",
    ] {
        assert!(delete_script(&[path.into()]).is_err(), "{path:?}");
    }
    assert!(delete_script(&[]).is_err());
    assert_eq!(
        delete_script(&["/sdcard/中文 ' $(id).png".into(), "/sdcard/folder/".into()]).unwrap(),
        "rm -rf -- '/sdcard/中文 '\\'' $(id).png' '/sdcard/folder'"
    );
}

#[test]
#[cfg(windows)]
fn binary_command_output_preserves_non_utf8_and_whitespace() {
    let mut command = hidden_command("powershell.exe");
    command.args([
        "-NoProfile",
        "-Command",
        "[Console]::OpenStandardOutput().Write([byte[]](32,0,255,128,13,10,32),0,7)",
    ]);
    assert_eq!(
        run_output_bytes(command, Duration::from_secs(15)).unwrap(),
        vec![32, 0, 255, 128, 13, 10, 32]
    );
}

#[tokio::test]
#[ignore = "Requires an authorized Android device; set NEXUSDESK_MIRROR_TEST_SERIAL to opt in"]
async fn file_transfers_round_trip_binary_directories_and_special_names() {
    let serial =
        std::env::var("NEXUSDESK_MIRROR_TEST_SERIAL").expect("set NEXUSDESK_MIRROR_TEST_SERIAL");
    let id = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let local = std::env::temp_dir().join(format!("nexusdesk-transfer-test-{id}"));
    let remote = format!("/sdcard/Download/.nexusdesk-transfer-test-{id}");
    struct Cleanup {
        local: PathBuf,
        remote: String,
        serial: String,
    }
    impl Drop for Cleanup {
        fn drop(&mut self) {
            let mut command = adb();
            command.args([
                "-s",
                &self.serial,
                "shell",
                &format!("rm -rf -- {}", shell_quote(&self.remote)),
            ]);
            let _ = output(command);
            let _ = std::fs::remove_dir_all(&self.local);
        }
    }
    let _cleanup = Cleanup {
        local: local.clone(),
        remote: remote.clone(),
        serial: serial.clone(),
    };
    std::fs::create_dir_all(local.join("source/folder/nested")).unwrap();
    std::fs::create_dir_all(local.join("downloads")).unwrap();
    let name = "中文 ' $file.bin";
    let bytes = vec![0, 255, 1, 128, 10, 13, 0];
    std::fs::write(local.join("source").join(name), &bytes).unwrap();
    let text = "  hello 安卓\n\n";
    std::fs::write(local.join("source/folder/nested/note.txt"), text).unwrap();
    std::fs::write(local.join("source/folder/nested/中文.bin"), &bytes).unwrap();
    let mut mkdir = adb();
    mkdir.args([
        "-s",
        &serial,
        "shell",
        &format!("mkdir -p -- {}", shell_quote(&remote)),
    ]);
    output(mkdir).unwrap();
    for name in [name, "folder"] {
        mirror_push_file(
            serial.clone(),
            local
                .join("source")
                .join(name)
                .to_string_lossy()
                .into_owned(),
            remote.clone(),
        )
        .await
        .unwrap();
    }
    let entries = mirror_list_files(serial.clone(), remote.clone())
        .await
        .unwrap();
    assert!(
        entries.iter().any(|entry| entry.name == name),
        "Uploaded file name changed: {entries:?}"
    );
    // 再次上传同名文件时必须保留设备上的原有内容。
    assert!(
        mirror_push_file(
            serial.clone(),
            local
                .join("source")
                .join(name)
                .to_string_lossy()
                .into_owned(),
            remote.clone()
        )
        .await
        .is_err()
    );
    let directory = local.join("downloads").to_string_lossy().into_owned();
    let remote_file = format!("{remote}/{name}");
    let first = mirror_download_file(serial.clone(), remote_file.clone(), directory.clone())
        .await
        .unwrap();
    let second = mirror_download_file(serial.clone(), remote_file, directory.clone())
        .await
        .unwrap();
    assert_ne!(first, second);
    assert_eq!(std::fs::read(first).unwrap(), bytes);
    assert_eq!(std::fs::read(second).unwrap(), bytes);
    let folder = mirror_download_file(serial.clone(), format!("{remote}/folder"), directory)
        .await
        .unwrap();
    assert_eq!(
        std::fs::read_to_string(std::path::Path::new(&folder).join("nested/note.txt")).unwrap(),
        text
    );
    assert_eq!(
        std::fs::read(std::path::Path::new(&folder).join("nested/中文.bin")).unwrap(),
        bytes
    );
    assert_eq!(
        mirror_read_file(serial, format!("{remote}/folder/nested/note.txt"))
            .await
            .unwrap()
            .replace("\r\n", "\n"),
        text
    );
}

#[test]
fn file_listing_preserves_special_names_and_sorts_directories_first() {
    let entries =
        parse_file_entries("f\0中文 ' $x\n.txt\0d\0Download\0f\0.hidden \0", "/sdcard/").unwrap();
    assert_eq!(entries[0].path, "/sdcard/Download");
    assert!(entries[0].is_dir);
    assert_eq!(entries[1].name, ".hidden ");
    assert_eq!(entries[2].name, "中文 ' $x\n.txt");
    assert_eq!(
        parse_file_entries("f\0file\0", "/").unwrap()[0].path,
        "/file"
    );
    assert!(parse_file_entries("f\0../escape\0", "/sdcard").is_err());
    assert!(parse_file_entries("f\0", "/sdcard").is_err());
    assert!(parse_file_entries("", "/sdcard").unwrap().is_empty());
}

#[test]
fn move_files_rejects_invalid_destinations_and_prunes_nested_selections() {
    for (paths, target) in [
        (vec![], "/sdcard"),
        (vec!["/"], "/sdcard"),
        (vec!["relative"], "/sdcard"),
        (vec!["/sdcard/a"], "/sdcard/a"),
        (vec!["/sdcard/a"], "/sdcard/a/child"),
        (vec!["/sdcard/a"], "/sdcard/../other"),
        (vec!["/sdcard/a", "/sdcard/folder/a"], "/sdcard/Download"),
    ] {
        let paths = paths.into_iter().map(String::from).collect::<Vec<_>>();
        assert!(move_files_script(&paths, target).is_err());
    }
    let script = move_files_script(
        &[
            "/sdcard/中文 ' $x".into(),
            "/sdcard/folder".into(),
            "/sdcard/folder/child".into(),
        ],
        "/sdcard/Download",
    )
    .unwrap();
    assert!(script.contains("set -- '/sdcard/中文 '\\'' $x' '/sdcard/folder'"));
    assert!(!script.contains("'/sdcard/folder/child'"));
    assert!(script.contains("mv -nT --"));
    assert!(script.find("目标已存在同名项目").unwrap() < script.find("mv -nT").unwrap());
}

#[test]
fn remote_paths_are_absolute_and_shell_values_are_quoted() {
    assert!(remote_path("/sdcard/中文 ' $(id)").is_ok());
    assert!(remote_path("relative").is_err());
    assert!(remote_path("/sdcard/\0").is_err());
    assert_eq!(shell_quote("/sdcard/a'b;$(id)"), "'/sdcard/a'\\''b;$(id)'");
}

#[test]
fn device_discovery_preserves_unavailable_devices_and_ignores_daemon_messages() {
    let devices = parse_devices(
        "* daemon started successfully *\nList of devices attached\n\nphone device product:test model:Pixel_9 transport_id:1\nlocked unauthorized usb:1\nstale offline model:Old_Phone\nusb no permissions (check udev rules)\nadb server version (41) doesn't match\n",
    );
    assert_eq!(devices.len(), 4);
    assert_eq!(devices[0].serial, "phone");
    assert_eq!(devices[0].model, "Pixel 9");
    assert_eq!(devices[1].status, "unauthorized");
    assert_eq!(devices[1].model, "locked");
    assert_eq!(devices[2].status, "offline");
    assert_eq!(devices[3].status, "no permissions");
    assert!(parse_devices("List of devices attached\n\n").is_empty());
}

fn audio_session(socket: TcpStream) -> AudioSession {
    AudioSession {
        control: None,
        serial: "test".into(),
        port: None,
        child: None,
        socket: Some(socket),
        ended: tokio::sync::oneshot::channel().1,
        _adb: adb_runtime::Lease::detached_for_test(),
    }
}

#[test]
fn replacing_audio_keeps_video_control_and_screen_state() {
    let session = session("audio-switch");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let socket = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (mut peer, _) = listener.accept().unwrap();
    *session.video.lock().unwrap() = Some(socket.try_clone().unwrap());
    *session.control.lock().unwrap() = Some(socket);
    let audio_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let audio_socket = TcpStream::connect(audio_listener.local_addr().unwrap()).unwrap();
    let (mut audio_peer, _) = audio_listener.accept().unwrap();
    audio_peer
        .set_read_timeout(Some(Duration::from_secs(1)))
        .unwrap();
    *session.audio_session.lock().unwrap() = Some(audio_session(audio_socket));
    session.restore_screen.store(true, Ordering::Release);
    session.audio_session.lock().unwrap().take();
    assert_eq!(audio_peer.read(&mut [0]).unwrap(), 0);
    session
        .control
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .write_all(&[7])
        .unwrap();
    peer.read_exact(&mut [0]).unwrap();
    assert!(session.video.lock().unwrap().is_some());
    assert!(session.restore_screen.load(Ordering::Acquire));
    assert!(!session.stopped.load(Ordering::Acquire));
    session.restore_screen.store(false, Ordering::Release);
    session.stop();
}

fn session(owner: &str) -> Arc<Session> {
    Arc::new(Session {
        id: owner.into(),
        lifecycle: Arc::new(Mutex::new(())),
        owner: owner.into(),
        serial: "test".into(),
        secondary: false,
        display_id: AtomicU32::new(0),
        secondary_page: Mutex::new(None),
        port: Mutex::new(None),
        child: Mutex::new(None),
        video: Mutex::new(None),
        audio_session: Mutex::new(None),
        control: Mutex::new(None),
        screen_timeout_before_mirror: Mutex::new(None),
        stopped: AtomicBool::new(false),
        restore_screen: AtomicBool::new(false),
        visible: AtomicBool::new(true),
        display_wake: Mutex::new(DisplayWakeState::default()),
        gestures: Mutex::default(),
        cancelled_gesture: Default::default(),
        adb_lease: Mutex::new(None),
    })
}

#[test]
fn display_wake_requires_an_active_request_and_a_visible_window() {
    let mut wake = DisplayWakeState::default();
    assert!(!wake.should_hold(false, true, false));

    wake.requested = true;
    assert!(wake.should_hold(false, true, false));
    assert!(!wake.should_hold(true, true, false));
    assert!(wake.should_hold(false, true, false));
    assert!(!wake.should_hold(false, false, false));
    assert!(!wake.should_hold(false, true, true));

    wake.requested = false;
    assert!(!wake.should_hold(false, true, false));
}

#[test]
fn screen_restoration_precedes_socket_cleanup_and_is_idempotent() {
    let session = session("restore-screen");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let socket = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (mut peer, _) = listener.accept().unwrap();
    peer.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
    *session.control.lock().unwrap() = Some(socket);
    session.write_control(&[10, 0]).unwrap();
    assert!(session.restore_screen.load(Ordering::Acquire));
    let mut message = [0; 2];
    peer.read_exact(&mut message).unwrap();
    assert_eq!(message, [10, 0]);
    session.restore_screen_with(|| {
        peer.read_exact(&mut message).unwrap();
        assert_eq!(message, [10, 2]);
        assert!(session.control.lock().unwrap().is_some());
        Ok(())
    });
    assert!(!session.restore_screen.load(Ordering::Acquire));
    session.restore_screen_with(|| panic!("恢复成功后不应重复刷新亮度"));
    session.stop();
    assert!(session.control.lock().unwrap().is_none());
    assert_eq!(peer.read(&mut message).unwrap(), 0);
    assert!(session.write_control(&[10, 0]).is_err());
}

#[test]
fn failed_screen_refresh_retains_restoration_responsibility() {
    let session = session("retry-screen");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let socket = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (mut peer, _) = listener.accept().unwrap();
    peer.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
    *session.control.lock().unwrap() = Some(socket);
    session.write_control(&[10, 0]).unwrap();
    let mut message = [0; 2];
    peer.read_exact(&mut message).unwrap();
    session.restore_screen_with(|| Err("亮度刷新超时".into()));
    assert!(session.restore_screen.load(Ordering::Acquire));
    peer.read_exact(&mut message).unwrap();
    assert_eq!(message, [10, 2]);
    session.restore_screen_with(|| Ok(()));
    assert!(!session.restore_screen.load(Ordering::Acquire));
    session.stop();
}

#[test]
fn untouched_screen_does_not_trigger_restoration() {
    session("untouched-screen").restore_screen_with(|| panic!("未由本会话熄屏时不应唤醒手机"));
}

#[test]
fn versions_require_scrcpy_5_or_newer_and_server_discovery_honors_overrides() {
    assert_eq!(
        parse_version("scrcpy 5.0.0 <https://github.com/Genymobile/scrcpy>\nDependencies:")
            .unwrap(),
        "5.0.0"
    );
    assert!(parse_version("scrcpy 5.1.0").is_ok());
    assert!(parse_version("scrcpy 4.4.0").is_err());
    assert!(parse_version("scrcpy 99.0").is_err());
    assert!(parse_version("unrelated tool 5.0.0").is_err());
    let root = std::env::temp_dir().join(format!(
        "nexusdesk-mirror-discovery-{}-{}",
        std::process::id(),
        NEXT_ID.fetch_add(1, Ordering::Relaxed)
    ));
    let install = root.join("scrcpy");
    std::fs::create_dir_all(&install).unwrap();
    let server = install.join("scrcpy-server");
    std::fs::write(&server, []).unwrap();
    assert_eq!(
        find_server(None, &[root.join("bin"), install.clone()]).unwrap(),
        server
    );
    assert!(find_server(Some(root.join("missing-server")), &[install]).is_err());
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn v5_session_and_rotation_headers_are_skipped_and_flags_normalized() {
    fn session_header(width: u32, height: u32) -> Vec<u8> {
        [
            0x80000000u32.to_be_bytes(),
            width.to_be_bytes(),
            height.to_be_bytes(),
        ]
        .concat()
    }
    fn packet(flags: u8, data: &[u8]) -> Vec<u8> {
        let mut header = vec![0; 12];
        header[0] = flags;
        header[7] = 123;
        header[8..12].copy_from_slice(&(data.len() as u32).to_be_bytes());
        [header, data.to_vec()].concat()
    }
    let config = packet(0x40, &[0, 0, 0, 1, 0x67]);
    let key = packet(0x20, &[0, 0, 0, 1, 0x65]);
    let mut stream = Cursor::new(
        [
            session_header(720, 1280),
            config.clone(),
            key.clone(),
            session_header(1280, 720),
            config.clone(),
            key,
        ]
        .concat(),
    );
    for expected in [0x80, 0x40, 0x80, 0x40] {
        let frame = read_packet(&mut stream).unwrap();
        assert_eq!(frame[0], expected);
        assert_eq!(frame[7], 123);
        assert_eq!(frame.len(), 17);
    }
    assert!(read_packet(&mut stream).is_err());
    assert!(read_packet(&mut Cursor::new(session_header(0, 720))).is_err());
    assert!(read_packet(&mut Cursor::new(&config[..13])).is_err());
}

#[test]
#[ignore = "Requires an authorized Android device; set NEXUSDESK_MIRROR_TEST_SERIAL to opt in"]
fn installed_scrcpy_streams_h264_and_pcm_and_releases_its_forward() {
    let serial =
        std::env::var("NEXUSDESK_MIRROR_TEST_SERIAL").expect("set NEXUSDESK_MIRROR_TEST_SERIAL");
    let (_, version) = server_tools().unwrap();
    let session = Arc::new(Session {
        serial,
        ..Arc::try_unwrap(session("smoke-test")).ok().unwrap()
    });
    let original_timeout = read_screen_off_timeout(&session.serial).unwrap();
    let (sender, receiver) = std::sync::mpsc::channel();
    let saw_config = Arc::new(AtomicBool::new(false));
    let config = saw_config.clone();
    let channel = Channel::<Response>::new(move |message| {
        if let tauri::ipc::InvokeResponseBody::Raw(packet) = message {
            if packet.len() > 12 {
                if packet[0] & 0x80 != 0 {
                    config.store(true, Ordering::Release);
                }
                if packet[0] & 0x40 != 0 {
                    let _ = sender.send(packet.len());
                }
            }
        }
        Ok(())
    });
    let (audio_sender, audio_receiver) = std::sync::mpsc::sync_channel(1);
    let audio_channel = Channel::<Response>::new(move |message| {
        if let tauri::ipc::InvokeResponseBody::Raw(packet) = message {
            let _ = audio_sender.try_send(packet);
        }
        Ok(())
    });
    let clipboard_channel = Channel::<String>::new(|_| Ok(()));
    let started = start(&session, 720, channel, clipboard_channel, None, None);
    if started.is_ok() {
        *session.audio_session.lock().unwrap() = Some(
            start_audio(
                &session.serial,
                false,
                audio_channel,
                &session.stopped,
                None,
            )
            .unwrap(),
        );
    }
    let frame = if started.is_ok() {
        receiver.recv_timeout(Duration::from_secs(10)).ok()
    } else {
        None
    };
    let audio = if started.is_ok() {
        audio_receiver.recv_timeout(Duration::from_secs(10)).ok()
    } else {
        None
    };
    let active_timeout = read_screen_off_timeout(&session.serial);
    let port = session.port.lock().unwrap().clone();
    session.stop();
    started.unwrap();
    assert_eq!(
        active_timeout.unwrap(),
        MIRROR_SCREEN_OFF_TIMEOUT_MS.to_string()
    );
    assert_eq!(
        read_screen_off_timeout(&session.serial).unwrap(),
        original_timeout
    );
    assert!(
        saw_config.load(Ordering::Acquire),
        "No H.264 config received"
    );
    assert!(frame.is_some(), "No H.264 keyframe received");
    let audio = audio.expect("No PCM audio received");
    assert!(audio.len() > 12, "Audio capture disabled by device");
    assert_eq!((audio.len() - 12) % 4, 0);
    assert!(session.child.lock().unwrap().is_none());
    assert!(session.audio_session.lock().unwrap().is_none());
    if let Some(port) = port {
        let mut command = adb();
        command.args(["forward", "--list"]);
        let forwards = output(command).unwrap();
        assert!(
            !forwards
                .split_whitespace()
                .any(|entry| entry == format!("tcp:{port}"))
        );
    }
    println!(
        "scrcpy {version}: received H.264 keyframe ({} bytes) and PCM ({} bytes); sockets, child and forward released",
        frame.unwrap(),
        audio.len() - 12
    );
}

#[test]
fn packets_normalize_flags_and_reject_truncation() {
    let mut frame = vec![0; 12];
    frame[0] = 0x60;
    frame[11] = 3;
    frame.extend_from_slice(&[0, 1, 2]);
    let mut stream = Cursor::new([frame.clone(), frame.clone()].concat());
    assert_eq!(read_packet(&mut stream).unwrap()[0], 0xc0);
    assert_eq!(read_packet(&mut stream).unwrap()[0], 0xc0);
    assert!(read_packet(&mut stream).is_err());
    assert!(read_packet(&mut Cursor::new(&frame[..14])).is_err());
    frame[8..12].copy_from_slice(&u32::MAX.to_be_bytes());
    assert_eq!(
        read_packet(&mut Cursor::new(frame)).unwrap_err(),
        "scrcpy 视频包过大"
    );
}

#[test]
fn raw_audio_headers_and_packets_are_validated() {
    assert!(read_audio_header(&mut Cursor::new(b"\0raw")).is_ok());
    for header in [b"\0\0\0\0", b"\0\0\0\x01", b"opus", b"\0raw".split_at(3).0] {
        assert!(read_audio_header(&mut Cursor::new(header)).is_err());
    }
    let mut packet = vec![0; 12];
    packet[11] = 8;
    packet.extend_from_slice(&[0, 128, 255, 127, 0, 0, 255, 255]);
    let mut stream = Cursor::new([packet.clone(), packet.clone()].concat());
    assert_eq!(read_audio_packet(&mut stream).unwrap(), packet);
    assert_eq!(read_audio_packet(&mut stream).unwrap(), packet);
    assert!(read_audio_packet(&mut stream).is_err());
    assert!(read_audio_packet(&mut Cursor::new(&packet[..19])).is_err());
    for size in [0u32, 3, 4100] {
        let mut invalid = vec![0; 12 + size as usize];
        invalid[8..12].copy_from_slice(&size.to_be_bytes());
        assert!(read_audio_packet(&mut Cursor::new(invalid)).is_err());
    }
}

#[test]
fn device_reservations_reject_active_sessions_and_serialize_reconnect_cleanup() {
    let state = MirrorState::default();
    let (old, _) = state.reserve("main", "old", "phone".into(), false).unwrap();
    assert!(state.reserve("main", "duplicate", "phone".into(), false).is_err());
    assert!(
        state
            .reserve("other-window", "foreign", "phone".into(), false)
            .is_err()
    );
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut reader = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (_server, _) = listener.accept().unwrap();
    *old.audio_session.lock().unwrap() = Some(audio_session(reader.try_clone().unwrap()));
    old.stopped.store(true, Ordering::Release);
    let (next, previous) = state.reserve("main", "next", "phone".into(), false).unwrap();
    assert!(Arc::ptr_eq(&old.lifecycle, &next.lifecycle));
    let (other, _) = state
        .reserve("main", "other", "second-phone".into(), false)
        .unwrap();
    let guard = old.lifecycle.lock().unwrap();
    assert!(other.lifecycle.try_lock().is_ok());
    let (sender, receiver) = std::sync::mpsc::channel();
    let worker = thread::spawn(move || {
        next.initialize(&previous, || {
            reader
                .set_read_timeout(Some(Duration::from_secs(1)))
                .unwrap();
            let error = reader.read_exact(&mut [0]).unwrap_err();
            assert!(!matches!(
                error.kind(),
                std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
            ));
            sender.send(()).unwrap();
            Ok(())
        })
    });
    assert!(matches!(
        receiver.recv_timeout(Duration::from_millis(100)),
        Err(std::sync::mpsc::RecvTimeoutError::Timeout)
    ));
    drop(guard);
    receiver.recv_timeout(Duration::from_secs(2)).unwrap();
    worker.join().unwrap().unwrap();
    state.shutdown();
}

#[test]
fn late_cleanup_does_not_remove_a_replacement_with_the_same_id() {
    let state = MirrorState::default();
    let (old, _) = state.reserve("main", "reused", "phone".into(), false).unwrap();
    old.stop();
    remove_session(&state.0, "reused", &old);
    let (replacement, _) = state.reserve("main", "reused", "phone".into(), false).unwrap();
    assert!(Arc::ptr_eq(&old.lifecycle, &replacement.lifecycle));
    remove_session(&state.0, "reused", &old);
    assert!(state.session("main", "reused").is_ok());
    state.shutdown();
}

#[test]
fn cancelled_reservations_never_start_a_server() {
    let state = MirrorState::default();
    let (session, previous) = state.reserve("main", "cancelled", "phone".into(), false).unwrap();
    session.stopped.store(true, Ordering::Release);
    assert_eq!(
        session
            .initialize(&previous, || panic!("cancelled session started"))
            .unwrap_err(),
        "连接已取消"
    );
    state.shutdown();
}

#[test]
fn stopping_a_session_unblocks_media_reads_and_is_idempotent() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut reader = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (_server, _) = listener.accept().unwrap();
    reader
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    let session = session("main");
    *session.video.lock().unwrap() = Some(reader.try_clone().unwrap());
    *session.audio_session.lock().unwrap() = Some(audio_session(reader.try_clone().unwrap()));
    let worker = thread::spawn(move || reader.read_exact(&mut [0]));
    session.stop();
    session.stop();
    assert!(worker.join().unwrap().is_err());
    assert!(session.stopped.load(Ordering::Acquire));
}

#[test]
fn window_cleanup_preserves_other_windows_and_rejects_foreign_sessions() {
    let state = MirrorState::default();
    let main = session("main");
    let other = session("window-2");
    state
        .0
        .lock()
        .unwrap()
        .extend([("a".into(), main.clone()), ("b".into(), other.clone())]);
    assert!(state.session("main", "b").is_err());
    state.close_window("main");
    assert!(main.stopped.load(Ordering::Acquire));
    assert!(!other.stopped.load(Ordering::Acquire));
    assert_eq!(state.0.lock().unwrap().len(), 1);
    state.shutdown();
    assert!(other.stopped.load(Ordering::Acquire));
    assert!(state.0.lock().unwrap().is_empty());
}
