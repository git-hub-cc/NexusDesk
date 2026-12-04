use super::*;
fn native_item(path: &std::path::Path) -> Download {
    Download {
        id: "native".into(),
        label: "browser".into(),
        name: "small.bin".into(),
        path: path.to_string_lossy().into(),
        received: 0,
        total: Some(1_594_848),
        speed: 0.,
        connections: 1,
        state: "downloading".into(),
        message: "正在准备下载".into(),
        revision: 1,
    }
}

#[test]
fn native_snapshot_recovers_zero_progress_and_finalized_file_without_completion_event() {
    let root = std::env::temp_dir().join(format!(
        "nexusdesk-native-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let path = root.join("small.bin");
    let mut item = native_item(&path);
    let full = item.total.unwrap();
    // 所有 BytesReceived 回调都发生在 150 毫秒节流间隔内后，
    // 原生状态仍保持为 IN_PROGRESS。
    std::fs::write(&path, vec![42; full as usize]).unwrap();
    sync_native_progress(
        &mut item,
        full,
        Some(full),
        path.to_string_lossy().into(),
        false,
        None,
    );
    assert_eq!(item.received, full);
    assert_eq!(item.state, "completed");
    assert_eq!(std::fs::metadata(&path).unwrap().len(), full);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn native_snapshot_does_not_complete_missing_partial_unknown_or_interrupted_files() {
    let root = std::env::temp_dir().join(format!(
        "nexusdesk-native-partial-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let path = root.join("small.bin");
    let mut item = native_item(&path);
    let full = item.total.unwrap();
    for length in [None, Some(100), Some(full)] {
        if let Some(length) = length {
            std::fs::write(&path, vec![42; length as usize]).unwrap();
        }
        for (received, total) in [(100, Some(full)), (full, None), (0, Some(full))] {
            sync_native_progress(
                &mut item,
                received,
                total,
                path.to_string_lossy().into(),
                false,
                None,
            );
            assert_eq!(item.state, "downloading");
            assert_eq!(item.received, received);
        }
    }
    sync_native_progress(
        &mut item,
        full,
        Some(full),
        path.to_string_lossy().into(),
        false,
        Some(7),
    );
    assert_eq!(item.state, "failed");
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(windows)]
#[test]
fn fully_received_file_still_open_by_writer_is_protected_from_cancel_until_finalized() {
    use std::os::windows::fs::OpenOptionsExt;
    let path = std::env::temp_dir().join(format!(
        "nexusdesk-native-writer-{}-{}.bin",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let writer = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .share_mode(3)
        .open(&path)
        .unwrap();
    let mut item = native_item(&path);
    let full = item.total.unwrap();
    writer.set_len(full).unwrap();
    sync_native_progress(
        &mut item,
        full,
        Some(full),
        path.to_string_lossy().into(),
        false,
        None,
    );
    assert_eq!(item.state, "downloading");
    assert_eq!(item.message, "文件已接收，正在确认保存");
    assert!(received_all(item.received, item.total)); // 取消只能关闭记录。
    drop(writer);
    sync_native_progress(
        &mut item,
        full,
        Some(full),
        path.to_string_lossy().into(),
        false,
        None,
    );
    assert_eq!(item.state, "completed");
    std::fs::remove_file(path).unwrap();
}

#[test]
fn ranges_cover_each_byte_once() {
    for total in [1, 3, 4, 5, 4_194_305, u32::MAX as u64] {
        for threads in 1..=16 {
            let parts = ranges(total, threads);
            assert!(parts.len() <= threads as usize);
            assert_eq!(parts.first().unwrap().0, 0);
            assert_eq!(parts.last().unwrap().1, total - 1);
            assert_eq!(parts.iter().map(|(a, b)| b - a + 1).sum::<u64>(), total);
            for pair in parts.windows(2) {
                assert_eq!(pair[0].1 + 1, pair[1].0);
            }
        }
    }
}
#[test]
fn rejects_wrong_or_unknown_content_ranges() {
    assert!(valid_range("bytes 4-7/10", 4, 7, 10));
    for value in [
        "bytes 0-7/10",
        "bytes 4-8/10",
        "bytes 4-7/*",
        "bytes 4-7/11",
        "",
    ] {
        assert!(!valid_range(value, 4, 7, 10));
    }
}

// 本地 HTTP 测试服务验证实际的 Range 请求、并发写入、
// Cookie 转发，以及对返回无效范围的服务器的拒绝处理。
async fn fixture(mode: &'static str, connections: usize) -> (String, tokio::task::JoinHandle<()>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let barrier = Arc::new(tokio::sync::Barrier::new(connections));
    let task = tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let barrier = barrier.clone();
            tokio::spawn(async move {
                let mut request = Vec::new();
                while !request.ends_with(b"\r\n\r\n") {
                    let mut byte = [0];
                    if socket.read_exact(&mut byte).await.is_err() {
                        return;
                    }
                    request.push(byte[0]);
                }
                let request = String::from_utf8(request).unwrap().to_ascii_lowercase();
                assert!(request.contains("cookie: session=test"));
                let range = request
                    .lines()
                    .find_map(|l| l.strip_prefix("range: bytes="))
                    .unwrap();
                let (start, end) = range.split_once('-').unwrap();
                let start: usize = start.parse().unwrap();
                let end: usize = end.parse().unwrap();
                let probe = start == 0 && end == 0;
                if mode == "valid" && !probe {
                    barrier.wait().await;
                }
                let status = if mode == "ignore" {
                    "200 OK"
                } else {
                    "206 Partial Content"
                };
                let etag = if mode == "changed" && !probe {
                    "other"
                } else {
                    "fixture"
                };
                let actual_start = if mode == "wrong" && !probe {
                    start + 1
                } else {
                    start
                };
                let length = end - start + 1;
                let validator = match mode {
                    "missing" => String::new(),
                    "weak" => "ETag: W/\"fixture\"\r\n".into(),
                    _ => format!("ETag: \"{etag}\"\r\n"),
                };
                let header = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {length}\r\nContent-Range: bytes {actual_start}-{end}/8193\r\n{validator}Connection: close\r\n\r\n"
                );
                if socket.write_all(header.as_bytes()).await.is_err() {
                    return;
                }
                let mut body: Vec<_> = (start..=end).map(|n| (n % 251) as u8).collect();
                if mode == "truncated" && !probe {
                    body.pop();
                }
                let _ = socket.write_all(&body).await;
            });
        }
    });
    (format!("http://{address}/download"), task)
}

#[tokio::test]
async fn downloads_ranges_without_corruption_or_overwriting() {
    for threads in 1..=16 {
        let (url, server) = fixture("valid", threads as usize).await;
        let root = std::env::temp_dir().join(format!(
            "nexusdesk-download-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        tokio::fs::create_dir_all(&root).await.unwrap();
        let destination = root.join("file.bin");
        tokio::fs::write(&destination, b"existing file")
            .await
            .unwrap();
        let count = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let received = count.clone();
        let report = Arc::new(move |bytes, connections| {
            assert_eq!(connections, threads as usize);
            received.fetch_add(bytes, std::sync::atomic::Ordering::Relaxed);
        });
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            parallel_download(
                DownloadRequest {
                    url: &url,
                    cookies: "session=test".into(),
                    total: 8193,
                },
                threads,
                &destination,
                "success",
                report,
                Arc::new(tokio::sync::Notify::new()),
            ),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(
            tokio::fs::read(&destination).await.unwrap(),
            b"existing file"
        );
        assert_eq!(result.file_name().unwrap(), "file (1).bin");
        assert_eq!(
            tokio::fs::read(result).await.unwrap(),
            (0..8193).map(|n| (n % 251) as u8).collect::<Vec<_>>()
        );
        assert_eq!(count.load(std::sync::atomic::Ordering::Relaxed), 8193);
        assert!(!root.join(".nexusdesk-success.part").exists());
        server.abort();
        tokio::fs::remove_dir_all(root).await.unwrap();
    }
}

#[tokio::test]
async fn invalid_responses_never_publish_a_partial_file() {
    for mode in ["ignore", "changed", "wrong", "truncated", "missing", "weak"] {
        let (url, server) = fixture(mode, 4).await;
        let root = std::env::temp_dir().join(format!(
            "nexusdesk-download-test-{mode}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        tokio::fs::create_dir_all(&root).await.unwrap();
        let result = parallel_download(
            DownloadRequest {
                url: &url,
                cookies: "session=test".into(),
                total: 8193,
            },
            4,
            &root.join("file.bin"),
            mode,
            Arc::new(|_, _| {}),
            Arc::new(tokio::sync::Notify::new()),
        )
        .await;
        assert!(result.is_err(), "{mode}");
        assert!(
            tokio::fs::read_dir(&root)
                .await
                .unwrap()
                .next_entry()
                .await
                .unwrap()
                .is_none(),
            "{mode}"
        );
        server.abort();
        tokio::fs::remove_dir_all(root).await.unwrap();
    }
}

#[tokio::test]
async fn cancellation_stops_ranges_and_removes_temporary_file() {
    let (url, server) = fixture("valid", 4).await;
    let root = std::env::temp_dir().join(format!(
        "nexusdesk-download-cancel-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    tokio::fs::create_dir_all(&root).await.unwrap();
    let signal = Arc::new(tokio::sync::Notify::new());
    let cancel = signal.clone();
    // 分片文件创建后、任何范围下载完成前取消。
    let report = Arc::new(move |bytes, _| {
        if bytes == 0 {
            cancel.notify_one();
        }
    });
    let result = tokio::time::timeout(
        Duration::from_secs(5),
        parallel_download(
            DownloadRequest {
                url: &url,
                cookies: "session=test".into(),
                total: 8193,
            },
            4,
            &root.join("file.bin"),
            "cancel",
            report,
            signal,
        ),
    )
    .await
    .unwrap();
    assert_eq!(result.unwrap_err(), "下载已取消");
    assert!(tokio::fs::read_dir(&root)
        .await
        .unwrap()
        .next_entry()
        .await
        .unwrap()
        .is_none());
    server.abort();
    tokio::fs::remove_dir_all(root).await.unwrap();
}
