use super::*;

async fn send_routed(
    runtime: &ProxyRuntime,
    method: &axum::http::Method,
    target: &Url,
    uri: &axum::http::Uri,
    headers: &HeaderMap,
    body: bytes::Bytes,
    routing: &crate::commands::codex::codex_settings::ApiRouting,
) -> Result<ForwardedResponse, String> {
    let request = RoutedRequest {
        method,
        target,
        uri,
        headers,
        body,
    };
    send_routed_traced(runtime, request, routing, None, &mut 0).await
}

#[tokio::test]
async fn stopping_session_releases_listener_and_preserves_other_sessions() {
    let state = CodexProxyState::default();
    let first = ensure_proxy(&state, None, None, "first".into(), false, false)
        .await
        .unwrap();
    let second = ensure_proxy(&state, None, None, "second".into(), false, false)
        .await
        .unwrap();
    assert_ne!(first, second);
    let task = state
        .proxies
        .lock()
        .await
        .get(&(None, "first".into()))
        .unwrap()
        .task
        .abort_handle();
    stop_session(&state, "first").await;
    stop_session(&state, "first").await;
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        while !task.is_finished() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let address = first.strip_prefix("http://").unwrap();
    let listener = tokio::net::TcpListener::bind(address).await.unwrap();
    assert_eq!(state.proxies.lock().await.len(), 1);
    assert_eq!(
        ensure_proxy(&state, None, None, "second".into(), false, false)
            .await
            .unwrap(),
        second
    );
    drop(listener);
    stop_session(&state, "second").await;
    assert!(state.proxies.lock().await.is_empty());
}

async fn mock_upstream(
    delay: bool,
    calls: Arc<Mutex<Vec<(HeaderMap, Vec<u8>)>>>,
) -> (Url, tokio::task::JoinHandle<()>) {
    let app = Router::new().fallback(any(move |request: Request<Body>| {
        let calls = calls.clone();
        async move {
            let (parts, body) = request.into_parts();
            let bytes = to_bytes(body, MAX_REQUEST_BYTES).await.unwrap();
            calls.lock().unwrap().push((parts.headers, bytes.to_vec()));
            if delay {
                tokio::time::sleep(std::time::Duration::from_secs(3)).await;
            }
            Response::new(Body::from("success"))
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
    let task = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (url, task)
}

#[tokio::test]
async fn timeout_fallback_replaces_model_and_credentials_only_when_enabled() {
    use super::super::codex_settings::{ApiProfile, ApiRouting};
    let primary_calls = Arc::new(Mutex::new(Vec::new()));
    let backup_calls = Arc::new(Mutex::new(Vec::new()));
    let (primary, primary_task) = mock_upstream(true, primary_calls.clone()).await;
    let (backup, backup_task) = mock_upstream(false, backup_calls.clone()).await;
    let runtime = ProxyRuntime {
        browser_automation: false,
        imagegen_trust: false,
        app: None,
        session_id: String::new(),
        submissions: Default::default(),
        upstream: Some(primary.clone()),
        client: reqwest::Client::builder().no_proxy().build().unwrap(),
        captures: Arc::default(),
    };
    let mut routing = ApiRouting {
        profiles: vec![
            ApiProfile {
                id: "legacy".into(),
                proxy_url: primary.as_str().trim_end_matches('/').into(),
                ..Default::default()
            },
            ApiProfile {
                id: "backup".into(),
                proxy_url: backup.to_string(),
                model: "backup-model".into(),
                api_key: Some("backup-key".into()),
                ..Default::default()
            },
        ],
        active_profile_id: "legacy".into(),
        timeout_fallback: true,
        timeout_seconds: 1,
        ..Default::default()
    };
    let mut headers = HeaderMap::new();
    headers.insert(
        "authorization",
        HeaderValue::from_static("Bearer primary-key"),
    );
    headers.insert(
        "chatgpt-account-id",
        HeaderValue::from_static("primary-account"),
    );
    headers.insert("x-api-key", HeaderValue::from_static("primary-secret"));
    let uri = "/responses".parse().unwrap();
    let target = upstream_target(&primary, &uri);
    let body = bytes::Bytes::from_static(br#"{"model":"primary-model","input":"hello"}"#);
    let result = send_routed(
        &runtime,
        &axum::http::Method::POST,
        &target,
        &uri,
        &headers,
        body.clone(),
        &routing,
    )
    .await
    .unwrap();
    assert_eq!(result.first_chunk.unwrap(), "success");
    assert!(result.attempts.contains("超时"));
    {
        let calls = backup_calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0["authorization"], "Bearer backup-key");
        assert!(!calls[0].0.contains_key("chatgpt-account-id"));
        assert!(!calls[0].0.contains_key("x-api-key"));
        let value: serde_json::Value = serde_json::from_slice(&calls[0].1).unwrap();
        assert_eq!(value["model"], "backup-model");
        assert_eq!(value["input"], "hello");
    }
    routing.timeout_fallback = false;
    routing.error_limit = 1;
    for error_fallback in [false, true] {
        routing.error_fallback = error_fallback;
        let result = send_routed(
            &runtime,
            &axum::http::Method::POST,
            &target,
            &uri,
            &headers,
            body.clone(),
            &routing,
        )
        .await
        .unwrap();
        assert_eq!(result.target, target);
        assert_eq!(result.first_chunk.is_some(), error_fallback);
        if let Some(chunk) = result.first_chunk {
            assert_eq!(chunk, "success");
        } else {
            assert_eq!(result.response.text().await.unwrap(), "success");
        }
    }
    assert_eq!(backup_calls.lock().unwrap().len(), 1);
    assert_eq!(primary_calls.lock().unwrap().len(), 3);
    primary_task.abort();
    backup_task.abort();
}

#[test]
fn sse_ping_count_uses_complete_frames_and_resets_on_events() {
    let mut watch = SseWatch::default();
    assert!(!watch.inspect(b": ping\r\n\r", 2, false).unwrap());
    assert!(!watch.inspect(b"\nevent: response.in_progress\n\n", 2, false).unwrap());
    assert!(!watch.inspect(b"event: ping\n\ndata: {\"type\":\"pi", 2, false).unwrap());
    assert!(watch.inspect(b"ng\"}\n\n", 2, false).is_err());

    let mut watch = SseWatch::default();
    assert!(watch
        .inspect(b"data: {\"type\":\"response.output_text.delta\",\"delta\":\"ping\"}\n\n", 1, true)
        .unwrap());
}

#[tokio::test]
async fn stalled_responses_retry_once_in_the_same_group() {
    use super::super::codex_settings::ApiRouting;
    use std::sync::atomic::AtomicUsize;

    for prelude in [
        "event: response.created\n\n: ping\n\nevent: ping\n\n",
        "event: response.in_progress\n\n",
    ] {
        let calls = Arc::new(AtomicUsize::new(0));
        let upstream_calls = calls.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let task = tokio::spawn(async move {
            let app = Router::new().fallback(any(move || {
                let first = upstream_calls.fetch_add(1, Ordering::Relaxed) == 0;
                async move {
                    let body = if first {
                        Body::from_stream(
                            stream::iter([Ok::<_, std::io::Error>(prelude)])
                                .chain(stream::pending()),
                        )
                    } else {
                        Body::from("data: {\"type\":\"response.completed\"}\n\n")
                    };
                    Response::builder()
                        .header(header::CONTENT_TYPE, "text/event-stream")
                        .body(body)
                        .unwrap()
                }
            }));
            axum::serve(listener, app).await.unwrap();
        });
        let runtime = ProxyRuntime {
            browser_automation: false,
            imagegen_trust: false,
            app: None,
            session_id: String::new(),
            submissions: Default::default(),
            upstream: Some(upstream.clone()),
            client: reqwest::Client::builder().no_proxy().build().unwrap(),
            captures: Arc::default(),
        };
        let uri = "/responses".parse().unwrap();
        let target = upstream_target(&upstream, &uri);
        let request = RoutedRequest {
            method: &axum::http::Method::POST,
            target: &target,
            uri: &uri,
            headers: &HeaderMap::new(),
            body: bytes::Bytes::from_static(b"{}"),
        };
        let routing = ApiRouting {
            ping_retry_enabled: prelude.contains("ping"),
            ping_retry_limit: 2,
            idle_retry_enabled: !prelude.contains("ping"),
            idle_retry_seconds: 1,
            ..Default::default()
        };
        let mut attempt_number = 0;
        let result = send_routed_traced(&runtime, request, &routing, None, &mut attempt_number)
            .await
            .unwrap();
        assert_eq!(attempt_number, 2);
        assert_eq!(calls.load(Ordering::Relaxed), 2);
        assert_eq!(result.target, target);
        assert_eq!(result.first_chunk.unwrap(), "data: {\"type\":\"response.completed\"}\n\n");
        let reason = if prelude.contains("ping") { "2 次 Ping" } else { "1 秒无输出" };
        assert!(result.attempts.contains(reason));
        task.abort();
    }
}

#[test]
fn fallback_rewrites_compressed_json_and_rejects_server_context() {
    let original = br#"{"model":"primary","input":"hello"}"#;
    let compressed = zstd::stream::encode_all(&original[..], 1).unwrap();
    let rewritten = fallback_body(&compressed, Some("zstd"), "backup").unwrap();
    let value: serde_json::Value = serde_json::from_slice(&rewritten).unwrap();
    assert_eq!(value["model"], "backup");
    assert_eq!(value["input"], "hello");
    assert!(fallback_body(br#"{"previous_response_id":"resp_123"}"#, None, "backup").is_err());
}

#[tokio::test]
async fn error_limit_retries_then_falls_back_and_preserves_disabled_behavior() {
    use super::super::codex_settings::{ApiProfile, ApiRouting};
    use std::sync::atomic::AtomicUsize;
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let app = Router::new().fallback(any(move || {
        let counter = counter.clone();
        async move {
            let attempt = counter.fetch_add(1, Ordering::Relaxed);
            let mut response = Response::new(Body::from("primary"));
            if attempt < 2 {
                *response.status_mut() = StatusCode::BAD_GATEWAY;
            }
            response
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let primary = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
    let task = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let backup_calls = Arc::new(Mutex::new(Vec::new()));
    let (backup, backup_task) = mock_upstream(false, backup_calls.clone()).await;
    let runtime = ProxyRuntime {
        browser_automation: false,
        imagegen_trust: false,
        app: None,
        session_id: String::new(),
        submissions: Default::default(),
        upstream: Some(primary.clone()),
        client: reqwest::Client::builder().no_proxy().build().unwrap(),
        captures: Arc::default(),
    };
    let mut routing = ApiRouting {
        profiles: vec![
            ApiProfile {
                id: "legacy".into(),
                proxy_url: primary.to_string(),
                ..Default::default()
            },
            ApiProfile {
                id: "backup".into(),
                proxy_url: backup.to_string(),
                model: "backup".into(),
                api_key: Some("key".into()),
                ..Default::default()
            },
        ],
        active_profile_id: "legacy".into(),
        error_fallback: true,
        error_limit: 2,
        ..Default::default()
    };
    let uri = "/responses".parse().unwrap();
    let target = upstream_target(&primary, &uri);
    let body = bytes::Bytes::from_static(br#"{"model":"primary","input":"hello"}"#);
    let headers = HeaderMap::new();
    let result = send_routed(
        &runtime,
        &axum::http::Method::POST,
        &target,
        &uri,
        &headers,
        body.clone(),
        &routing,
    )
    .await
    .unwrap();
    assert_eq!(calls.load(Ordering::Relaxed), 2);
    assert_eq!(backup_calls.lock().unwrap().len(), 1);
    assert!(result.attempts.contains("错误 2/2"));
    assert_eq!(result.first_chunk.unwrap(), "success");

    calls.store(0, Ordering::Relaxed);
    routing.error_limit = 3;
    let result = send_routed(
        &runtime,
        &axum::http::Method::POST,
        &target,
        &uri,
        &headers,
        body.clone(),
        &routing,
    )
    .await
    .unwrap();
    assert_eq!(result.first_chunk.unwrap(), "primary");
    assert_eq!(calls.load(Ordering::Relaxed), 3);
    assert_eq!(backup_calls.lock().unwrap().len(), 1);

    calls.store(0, Ordering::Relaxed);
    routing.error_fallback = false;
    let result = send_routed(
        &runtime,
        &axum::http::Method::POST,
        &target,
        &uri,
        &headers,
        body,
        &routing,
    )
    .await
    .unwrap();
    assert_eq!(result.response.status(), StatusCode::BAD_GATEWAY);
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    assert_eq!(backup_calls.lock().unwrap().len(), 1);
    task.abort();
    backup_task.abort();
}

#[test]
fn proxy_url_keeps_provider_prefix_and_query_for_forwarding() {
    let upstream = Url::parse("https://api.example.test/v1").unwrap();
    let uri = "/responses?stream=true".parse().unwrap();
    assert_eq!(
        upstream_target(&upstream, &uri).as_str(),
        "https://api.example.test/v1/responses?stream=true"
    );
}

#[test]
fn display_redacts_credentials_and_limits_large_body_capture() {
    let mut headers = HeaderMap::new();
    headers.insert("authorization", HeaderValue::from_static("Bearer hidden"));
    headers.insert("content-type", HeaderValue::from_static("application/json"));
    let shown = display_headers(&headers);
    assert!(shown.contains("[REDACTED]"));
    assert!(!shown.contains("hidden"));
    let (body, truncated) = body_text(b"shown", 100);
    assert!(truncated);
    assert!(body.contains("5 / 100"));
}

#[test]
fn rejects_upstream_urls_that_can_hide_credentials() {
    assert!(validate_upstream("https://user:pass@example.test/v1").is_err());
    assert!(validate_upstream("https://example.test/v1?api_key=hidden").is_err());
    assert!(validate_upstream("file:///etc/passwd").is_err());
}

#[test]
fn decodes_compressed_diagnostic_copies() {
    use std::io::Write;
    let original = br#"{"input":"test","stream":true}"#;
    let zstd = zstd::stream::encode_all(&original[..], 1).unwrap();
    let (text, truncated) = captured_body(&zstd, zstd.len() as u64, Some("zstd"));
    assert!(text.ends_with(std::str::from_utf8(original).unwrap()));
    assert!(!truncated);
    let mut gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    gzip.write_all(original).unwrap();
    let gzip = gzip.finish().unwrap();
    let (text, truncated) = captured_body(&gzip, gzip.len() as u64, Some("gzip"));
    assert!(text.ends_with(std::str::from_utf8(original).unwrap()));
    assert!(!truncated);
}

#[test]
fn dropping_capture_preserves_completion_and_reports_unconfirmed_close() {
    for (body, expected) in [
        ("data: {\"type\":\"response.completed\"}\n\n", "completed"),
        (
            "data: {\"type\":\"response.output_text.delta\"}\n\n",
            "closed",
        ),
        ("data: {\"type\":\"response.failed\"}\n\n", "error"),
    ] {
        let store = Arc::new(CaptureStore::default());
        let capture = ResponseCapture {
            id: 0,
            stream: Box::pin(stream::empty()),
            store: store.clone(),
            method: "POST".into(),
            url: "https://example.test/responses".into(),
            status: 200,
            attempt_number: 1,
            started_at: 0,
            started: Instant::now(),
            request_bytes: 0,
            response_bytes: body.len() as u64,
            request_message: Arc::new(String::new()),
            response_headers: "content-type: text/event-stream".into(),
            response_encoding: None,
            response_body: body.as_bytes().to_vec(),
            ping_count: 0,
            truncated: false,
            finished: false,
            published_at: Instant::now(),
        };
        drop(capture);
        let records = store.requests.lock().unwrap();
        assert_eq!(records.len(), 1);
        let record = records.values().next().unwrap();
        assert_eq!(record.status, Some(200));
        assert_eq!(record.stream_state, expected);
        assert_eq!(record.failed, expected == "error");
        assert!(!record.in_flight);
        assert!(record.response_message.contains("客户端已断开连接"));
    }
}

#[test]
fn distinguishes_business_completion_and_transport_shutdown() {
    let completed = "data: {\"type\":\"response.completed\"}\n\n";
    let partial = "data: {\"type\":\"response.completed\"}\n";
    let failed = "data: {\"type\":\"response.failed\"}\n\n";
    assert_eq!(
        response_state(200, true, true, completed, Some("reset")),
        "completed"
    );
    assert_eq!(
        response_state(200, true, true, partial, Some("reset")),
        "error"
    );
    assert_eq!(response_state(200, true, true, failed, None), "error");
    assert_eq!(
        response_state(
            200,
            true,
            true,
            "",
            Some("\u{5ba2}\u{6237}\u{7aef}\u{5df2}\u{65ad}\u{5f00}\u{8fde}\u{63a5}")
        ),
        "closed"
    );
    assert_eq!(response_state(200, true, true, "", None), "unconfirmed");
    assert_eq!(
        response_state(200, true, false, completed, Some("reset")),
        "error"
    );
    assert_eq!(response_state(500, true, true, completed, None), "error");
    assert_eq!(
        sse_outcome("data: {\"text\":\"response.completed\"}\n\n"),
        None
    );
    assert_eq!(sse_outcome(&format!("{completed}{failed}")), Some(false));
}

#[tokio::test]
async fn forwards_exact_request_and_streams_before_completion() {
    use tokio::{
        net::TcpListener,
        sync::oneshot,
        time::{Duration, timeout},
    };

    let (release, receive) = oneshot::channel::<()>();
    let (sent, received) = oneshot::channel();
    let release_receive = Arc::new(Mutex::new(Some(receive)));
    let sent = Arc::new(Mutex::new(Some(sent)));
    let upstream = Router::new().fallback(any(move |request: Request<Body>| {
        let release_receive = release_receive.clone();
        let sent = sent.clone();
        async move {
            let headers = request.headers().clone();
            let uri = request.uri().to_string();
            let body = to_bytes(request.into_body(), MAX_REQUEST_BYTES)
                .await
                .unwrap();
            sent.lock()
                .unwrap()
                .take()
                .unwrap()
                .send((uri, headers, body))
                .unwrap();
            let receive = release_receive.lock().unwrap().take().unwrap();
            let first = stream::once(async {
                Ok::<_, std::io::Error>(bytes::Bytes::from_static(b"data: first\n\n"))
            });
            let last = stream::once(async move {
                let _ = receive.await;
                Ok::<_, std::io::Error>(bytes::Bytes::from_static(b"data: last\n\n"))
            });
            Response::builder()
                .status(201)
                .header("content-type", "text/event-stream")
                .header("set-cookie", "hidden-response-cookie")
                .body(Body::from_stream(first.chain(last)))
                .unwrap()
        }
    }));
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_url = format!("http://{}/v1", upstream_listener.local_addr().unwrap());
    let upstream_task = tokio::spawn(async move {
        axum::serve(upstream_listener, upstream).await.unwrap();
    });
    let state = CodexProxyState::default();
    let upstream = Some(Url::parse(&upstream_url).unwrap());
    let (first, second) = tokio::join!(
        ensure_proxy(&state, upstream.clone(), None, "session".into(), false, false),
        ensure_proxy(&state, upstream, None, "session".into(), false, false),
    );
    let proxy_base_url = first.unwrap();
    assert_eq!(proxy_base_url, second.unwrap());
    let proxy_url = format!("{proxy_base_url}/responses?trace=private");
    let original = r#"{ "input": [{"role":"user","content":"你好"}], "encrypted_content":"opaque", "stream":true }"#;
    let response = timeout(
        Duration::from_secs(3),
        reqwest::Client::new()
            .post(proxy_url)
            .header("authorization", "Bearer hidden-request-token")
            .header("content-type", "application/json")
            .body(original)
            .send(),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(response.status(), 201);
    assert_eq!(response.headers()["set-cookie"], "hidden-response-cookie");
    let (uri, headers, body) = received.await.unwrap();
    assert_eq!(uri, "/v1/responses?trace=private");
    assert_eq!(body.as_ref(), original.as_bytes());
    assert_eq!(headers["authorization"], "Bearer hidden-request-token");
    let mut chunks = response.bytes_stream();
    let first = timeout(Duration::from_secs(2), chunks.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(first.as_ref(), b"data: first\n\n");
    let id = {
        let records = state.captures.requests.lock().unwrap();
        assert_eq!(records.len(), 1);
        let record = records.values().next().unwrap();
        assert!(record.in_flight);
        assert!(record.request_message.ends_with(original));
        assert!(!record.request_message.contains("hidden-request-token"));
        assert!(!record.url.contains("private"));
        record.id
    };
    release.send(()).unwrap();
    let mut result = first.to_vec();
    while let Some(chunk) = timeout(Duration::from_secs(2), chunks.next())
        .await
        .unwrap()
    {
        result.extend_from_slice(&chunk.unwrap());
    }
    assert_eq!(result, b"data: first\n\ndata: last\n\n");
    let records = state.captures.requests.lock().unwrap();
    assert_eq!(records.len(), 1, "stream snapshots update the same record");
    let record = records.get(&id).unwrap();
    assert_eq!(record.id, id);
    assert!(!record.in_flight);
    assert!(!record.failed);
    assert_eq!(record.request_bytes, original.len() as u64);
    assert_eq!(record.response_bytes, result.len() as u64);
    assert!(
        record
            .response_message
            .ends_with("data: first\n\ndata: last\n\n")
    );
    assert!(!record.response_message.contains("hidden-response-cookie"));
    upstream_task.abort();
}

#[test]
fn image_request_is_shared_and_only_sent_when_changed_or_cursor_resets() {
    let store = Arc::new(CaptureStore::default());
    let message = Arc::new("A".repeat(1024 * 1024));
    let record = CodexProxyRequest {
        id: 0,
        revision: 0,
        request_revision: 0,
        url: "/responses".into(),
        method: "POST".into(),
        status: None,
        started_at: 0,
        time_ms: 0,
        failed: false,
        stream_state: "receiving".into(),
        attempt_number: 1,
        request_bytes: message.len() as u64,
        response_bytes: 0,
        request_message: message.clone(),
        response_message: String::new(),
        ping_count: 0,
        truncated: false,
        in_flight: true,
        archived: false,
        archive_pending: false,
        archive_error: None,
    };
    let id = push_capture(&store, record);
    let first = capture_batch(&store, None);
    assert_eq!(first.requests.len(), 1);
    assert!(Arc::ptr_eq(
        first.requests[0].request_message.as_ref().unwrap(),
        &message
    ));
    let mut next = first.requests[0].record.clone();
    next.response_message = "data: update".into();
    push_capture(&store, next.clone());
    let update = capture_batch(&store, Some(first.cursor));
    let json = serde_json::to_value(&update).unwrap();
    assert!(json["requests"][0].get("requestMessage").is_none());
    assert_eq!(json["requests"][0]["responseMessage"], "data: update");
    Arc::make_mut(&mut next.request_message).push_str("[fallback]");
    push_capture(&store, next);
    let changed = capture_batch(&store, Some(update.cursor));
    assert!(
        serde_json::to_value(&changed).unwrap()["requests"][0]["requestMessage"]
            .as_str()
            .unwrap()
            .ends_with("[fallback]")
    );
    let snapshot = capture_batch(&store, None);
    assert_eq!(snapshot.requests[0].record.id, id);
    assert!(snapshot.requests[0].request_message.is_some());
    assert!(
        capture_batch(&store, Some(i64::MAX)).requests[0]
            .request_message
            .is_some()
    );
    assert!(
        capture_batch(&store, Some(changed.cursor))
            .requests
            .is_empty()
    );
}

#[test]
fn launch_configuration_is_structured() {
    assert_eq!(launch_overrides("openai", "http://127.0.0.1:1234"), vec!["-c", "openai_base_url=\"http://127.0.0.1:1234\""]);
    let custom = launch_overrides("custom", "http://127.0.0.1:1234");
    assert_eq!(custom[1], "model_providers.custom.base_url=\"http://127.0.0.1:1234\"");
    assert_eq!(custom[3], "model_providers.custom.supports_websockets=false");
}

#[test]
fn backend_drafts_append_manual_edits_and_isolate_nested_repositories() {
    let temp = tempfile::tempdir().unwrap();
    git2::Repository::init(temp.path()).unwrap();
    let root = temp.path().to_str().unwrap();
    let subdir = temp.path().join("sub");
    std::fs::create_dir(&subdir).unwrap();
    codex_commit_draft_save(root.into(), "manual".into()).unwrap();
    let result = append_commit_draft(subdir.to_str().unwrap(), Some(root), "first").unwrap().unwrap();
    assert_eq!(result, (root.into(), "manual\nfirst".into()));
    append_commit_draft(root, None, "second").unwrap();
    assert_eq!(std::fs::read_to_string(draft_path(root).unwrap()).unwrap(), "manual\nfirst\nsecond");
    assert!(append_commit_draft(root, None, "/help").unwrap().is_none());
    assert!(append_commit_draft(root, None, "  ").unwrap().is_none());
    git2::Repository::init(&subdir).unwrap();
    let result = append_commit_draft(subdir.to_str().unwrap(), Some(root), "nested").unwrap().unwrap();
    assert_eq!(result.0, subdir.to_str().unwrap());
    assert_eq!(result.1, "nested");
}

#[test]
fn backend_drafts_skip_matching_trailing_lines() {
    let temp = tempfile::tempdir().unwrap();
    git2::Repository::init(temp.path()).unwrap();
    let root = temp.path().to_str().unwrap();
    let current = "first\r\nsummary\r\ndetail\r\n";
    codex_commit_draft_save(root.into(), current.into()).unwrap();

    assert!(
        append_commit_draft(root, None, "summary\ndetail")
            .unwrap()
            .is_none()
    );
    assert_eq!(
        std::fs::read_to_string(draft_path(root).unwrap()).unwrap(),
        current
    );

    for message in ["tail", "first"] {
        assert!(append_commit_draft(root, None, message).unwrap().is_some());
    }
    assert_eq!(
        std::fs::read_to_string(draft_path(root).unwrap()).unwrap(),
        format!("{current}\ntail\nfirst")
    );
}

#[test]
fn retained_archive_budget_discards_oldest_failed_body_and_preserves_pending_write() {
    let store = Arc::new(CaptureStore::default());
    let ids = (0..3)
        .map(|_| {
            push_capture(
                &store,
                CodexProxyRequest {
                    id: 0,
                    revision: 0,
                    request_revision: 0,
                    url: "/responses".into(),
                    method: "POST".into(),
                    status: Some(200),
                    started_at: 1,
                    time_ms: 2,
                    failed: false,
                    stream_state: "completed".into(),
                    ping_count: 0,
                    attempt_number: 1,
                    request_bytes: 1,
                    response_bytes: 0,
                    request_message: Arc::new("x".into()),
                    response_message: String::new(),
                    truncated: false,
                    in_flight: false,
                    archived: false,
                    archive_pending: false,
                    archive_error: None,
                },
            )
        })
        .collect::<Vec<_>>();
    let mut items = store.requests.lock().unwrap();
    let mut latest = items.remove(&ids[2]).unwrap();
    let mut retained = store.retained_archives.lock().unwrap();
    retained.remove(latest.revision);
    items.get_mut(&ids[0]).unwrap().archive_pending = true;
    retained.retain(&mut latest, &mut items, &store.next_id, 2);
    assert_eq!(retained.bytes, 2);
    assert_eq!(items[&ids[0]].request_message.as_str(), "x");
    assert!(items[&ids[1]].archive_error.is_some());
    assert!(items[&ids[1]].request_message.is_empty());
    assert!(latest.archive_error.is_none());
}

#[test]
fn archive_acknowledgement_releases_bodies_without_removing_rows() {
    let store = Arc::new(CaptureStore::default());
    let mut ids = Vec::new();
    for _ in 0..13 {
        ids.push(push_capture(
            &store,
            CodexProxyRequest {
                id: 0,
                revision: 0,
                request_revision: 0,
                url: "https://example.test/responses".into(),
                method: "POST".into(),
                status: Some(200),
                started_at: 1,
                time_ms: 2,
                failed: false,
                stream_state: "completed".into(),
                ping_count: 0,
                attempt_number: 1,
                request_bytes: 7,
                response_bytes: 8,
                request_message: Arc::new("request".into()),
                response_message: "response".into(),
                truncated: false,
                in_flight: false,
                archived: false,
                archive_pending: false,
                archive_error: None,
            },
        ));
    }
    let before = capture_batch(&store, None);
    for update in &before.requests {
        let item = &update.record;
        store.finish_archive(item.id, item.revision, false);
    }
    for update in &capture_batch(&store, None).requests {
        assert_eq!(update.record.response_message, "response");
        assert_eq!(update.request_message.as_deref().unwrap(), "request");
    }
    for update in &before.requests {
        let item = &update.record;
        store.finish_archive(item.id, item.revision, true);
    }
    let archived = capture_batch(&store, Some(before.cursor));
    assert_eq!(archived.requests.len(), ids.len());
    for (update, id) in archived.requests.iter().zip(ids) {
        assert_eq!(update.record.id, id);
        assert_eq!(update.record.status, Some(200));
        assert_eq!(update.record.response_bytes, 8);
        assert!(update.record.archived);
        assert!(update.record.request_message.is_empty());
        assert!(update.record.response_message.is_empty());
        assert!(update.request_message.is_none());
    }
    assert_eq!(capture_batch(&store, None).requests.len(), 13);
}

#[test]
fn cli_rules_include_imagegen_authorization_only_for_trusted_sessions() {
    let original = json!({
        "instructions": "existing rules",
        "input": [
            {"role": "user", "content": "Generate an image"},
            {"type": "function_call_output", "call_id": "call", "output": "Skill instructions"}
        ],
    });
    let body = serde_json::to_vec(&original).unwrap();
    for imagegen_trust in [false, true] {
        let updated = cli_request_body(&body, None, imagegen_trust).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&updated).unwrap();
        let instructions = value["instructions"].as_str().unwrap();
        assert_eq!(value["input"], original["input"]);
        assert!(instructions.starts_with("existing rules"));
        assert!(instructions.contains(CLI_PROMPT_MARKER));
        assert_eq!(instructions.contains(IMAGEGEN_TRUST_PROMPT), imagegen_trust);
        assert!(cli_request_body(&updated, None, imagegen_trust).is_none());
    }
}

#[test]
fn browser_rules_preserve_user_input_and_survive_new_conversations() {
    for input in ["first request", "new conversation"] {
        let original = json!({"instructions":"existing rules", "input":[{"role":"user", "content":input}], "stream":true});
        let body = browser_request_body(&serde_json::to_vec(&original).unwrap(), None).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["input"], original["input"]);
        assert_eq!(value["stream"], true);
        let instructions = value["instructions"].as_str().unwrap();
        assert!(instructions.starts_with("existing rules"));
        assert!(instructions.contains(BROWSER_PROMPT));
        assert_eq!(user_submission(&value), user_submission(&original));
        assert_eq!(browser_request_body(&body, None).unwrap(), body);
    }
}

#[test]
fn browser_rules_support_compressed_requests_and_tool_continuations() {
    use std::io::Write;
    let original =
        json!({"input":[{"type":"function_call_output", "call_id":"call", "output":"done"}]});
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    encoder
        .write_all(&serde_json::to_vec(&original).unwrap())
        .unwrap();
    let body = browser_request_body(&encoder.finish().unwrap(), Some("gzip")).unwrap();
    let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(value["input"], original["input"]);
    assert!(
        value["instructions"]
            .as_str()
            .unwrap()
            .contains(BROWSER_PROMPT)
    );
}

#[test]
fn excludes_internal_title_requests_without_losing_user_text() {
    let prompt = "Generate a concise, single-line task title of at most 36 characters and under five words where possible. Start with an imperative verb. Capitalize only the first word unless the user's language, proper nouns, acronyms, or code terms require otherwise. Preserve ticket references exactly. Write in the user's language. Do not use quotes, markdown, or trailing punctuation. Do not answer the request.\n\nUser prompt:\nwho are you";
    let user = json!({"role":"user", "content":"who are you"});
    assert_eq!(
        user_submission(&json!({"input":[user]})).unwrap().1,
        "who are you"
    );
    assert!(user_submission(&json!({"input":[{"role":"user", "content":prompt}]})).is_none());
    assert!(user_submission(&json!({"input":[{"role":"user", "content":[{"type":"input_text", "text":prompt}]}]})).is_none());
    assert!(user_submission(&json!({"instructions":prompt, "input":[user]})).is_none());
    assert!(
        user_submission(&json!({"messages":[{"role":"system", "content":prompt}, user]}))
            .is_none()
    );
    let next = json!({"input":[{"role":"user", "content":prompt}, user]});
    assert_eq!(user_submission(&next).unwrap().1, "who are you");
    let ordinary = "Please explain this text:\nUser prompt:\nwho are you";
    assert_eq!(
        user_submission(&json!({"input":[{"role":"user", "content":ordinary}]}))
            .unwrap()
            .1,
        ordinary
    );
}

#[test]
fn captures_user_text_and_ignores_tool_retries() {
    let first = json!({"input": [{"role":"user", "content":[{"type":"input_text", "text":"first\nsecond"}]}]});
    let captured = user_submission(&first).unwrap();
    assert_eq!(captured.1, "first\nsecond");
    let retry = json!({"input": [first["input"][0].clone(), {"role":"assistant", "content":"working"}, {"type":"function_call_output", "output":"done"}]});
    assert_eq!(user_submission(&retry), Some(captured.clone()));
    let repeated = json!({"input": [first["input"][0].clone(), {"role":"assistant", "content":"done"}, first["input"][0].clone()]});
    assert_ne!(user_submission(&repeated).unwrap().0, captured.0);
    assert!(
        user_submission(&json!({"input":[{"role":"developer","content":"instructions"}]}))
            .is_none()
    );
    assert!(user_submission(&json!({"input":[{"role":"user","content":[{"type":"input_image","image_url":"image"}]}]})).is_none());
}
