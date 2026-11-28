use super::*;

#[test]
fn sensitive_query_values_and_headers_are_redacted() {
    assert!(redact_url("https://example.com/video?token=secret&part=2").contains("token=REDACTED"));
    let headers = safe_headers(Some(&json!({"Cookie":"secret", "Accept":"video/*"})));
    for (name, expected) in [("Cookie", "REDACTED"), ("Accept", "video/*")] {
        let header = headers.iter().find(|header| header.name == name).unwrap();
        assert_eq!(header.value, expected, "{name}");
    }
}

#[test]
fn cdp_events_build_har_entries() {
    clear("test-browser").unwrap();
    sessions()
        .lock()
        .unwrap()
        .insert("test-browser".into(), Session::default());
    handle_event(
        None,
        "test-browser",
        "Network.requestWillBeSent",
        json!({
            "requestId":"r1", "timestamp":10.0, "wallTime":1700000000.0, "type":"Media",
            "request":{"url":"https://example.com/a.mp4?sig=secret", "method":"GET", "headers":{"Cookie":"secret"}}
        }),
    );
    handle_event(
        None,
        "test-browser",
        "Network.responseReceived",
        json!({
            "requestId":"r1", "response":{"status":200,"statusText":"OK","mimeType":"video/mp4","headers":{"Content-Type":"video/mp4"}}
        }),
    );
    handle_event(
        None,
        "test-browser",
        "Network.loadingFinished",
        json!({"requestId":"r1","timestamp":10.5,"encodedDataLength":1234}),
    );
    let values = requests("test-browser").unwrap();
    assert_eq!(values.len(), 1);
    assert_eq!(values[0].status, Some(200));
    assert_eq!(values[0].response_bytes, 1234);
    assert!(values[0].url.contains("sig=REDACTED"));
    let har: Value = serde_json::from_str(&export_har("test-browser").unwrap()).unwrap();
    assert_eq!(har["log"]["entries"][0]["response"]["status"], 200);
}

#[test]
fn ordinary_and_closed_views_do_not_create_capture_sessions() {
    let label = "test-unmonitored-browser";
    let request = json!({"requestId":"late", "request":{"url":"https://example.com"}});
    handle_event(None, label, "Network.requestWillBeSent", request.clone());
    assert!(!sessions().lock().unwrap().contains_key(label));
    sessions()
        .lock()
        .unwrap()
        .insert(label.into(), Session::default());
    handle_event(None, label, "Network.requestWillBeSent", request.clone());
    assert_eq!(requests(label).unwrap().len(), 1);
    forget(label);
    handle_event(None, label, "Network.requestWillBeSent", request);
    assert!(!sessions().lock().unwrap().contains_key(label));
}
