use super::*;

#[test]
fn switches_existing_endpoints() {
    for suffix in [
        "",
        "/",
        "/responses",
        "/chat/completions",
        "/images/generations",
        "/images/edits",
    ] {
        let base = format!("https://example.com/v1{suffix}");
        assert_eq!(
            image_endpoint(&base, true).unwrap().as_str(),
            "https://example.com/v1/images/edits"
        );
        assert_eq!(
            image_endpoint(&base, false).unwrap().as_str(),
            "https://example.com/v1/images/generations"
        );
    }
    assert!(image_endpoint("file:///image.png", false).is_err());
}

#[test]
fn accepts_url_and_base64_results() {
    let images = parse_images(serde_json::json!({"data": [
        {"url": "https://example.com/image.png"},
        {"b64_json": "aGVsbG8="},
        {"url": "data:image/png;base64,aGVsbG8="}
    ]}))
    .unwrap();
    assert_eq!(images.len(), 3);
    assert!(images[1].url.starts_with("data:image/png;base64,"));
    assert_eq!(images[2].url, "data:image/png;base64,aGVsbG8=");
    assert!(parse_images(serde_json::json!({"data": []})).is_err());
    assert!(parse_images(serde_json::json!({"data": [{"url": "javascript:alert(1)"}]})).is_err());
    assert!(
        parse_images(serde_json::json!({"data": [
            {"url": "data:text/plain;base64,aGVsbG8="},
            {"url": "data:image/png;base64,not base64"}
        ]}))
        .is_err()
    );
}

#[tokio::test]
async fn sends_generation_json_and_multiple_edit_parts() {
    use axum::{Json, Router, body::Bytes, http::HeaderMap, routing::post};
    use std::sync::{Arc, Mutex};

    let requests = Arc::new(Mutex::new(Vec::new()));
    let captured = requests.clone();
    let router = Router::new().route(
        "/v1/images/{operation}",
        post(move |headers: HeaderMap, body: Bytes| {
            let captured = captured.clone();
            async move {
                captured.lock().unwrap().push((headers, body));
                Json(serde_json::json!({"data": [{"url": "https://example.com/result.png"}]}))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let overrides = || ImageOverrides {
        api: Some(format!("http://{address}/v1/images/generations")),
        key: Some("test-key".into()),
        model: Some("test-image-model".into()),
    };
    let generated = chat_images("生成测试".into(), vec![], overrides(), "1024x1024".into())
        .await
        .unwrap();
    assert_eq!(generated.len(), 1);
    let references = (0..2)
        .map(|index| ChatImage {
            name: format!("reference-{index}.png"),
            url: "data:image/png;base64,aGVsbG8=".into(),
        })
        .collect();
    chat_images(
        "修改测试".into(),
        references,
        overrides(),
        "1024x1024".into(),
    )
    .await
    .unwrap();
    server.abort();

    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].0["authorization"], "Bearer test-key");
    let payload: serde_json::Value = serde_json::from_slice(&requests[0].1).unwrap();
    assert_eq!(payload["model"], "test-image-model");
    assert_eq!(payload["prompt"], "生成测试");
    assert_eq!(payload["response_format"], "url");
    assert!(
        requests[1].0["content-type"]
            .to_str()
            .unwrap()
            .starts_with("multipart/form-data; boundary=")
    );
    let body = String::from_utf8_lossy(&requests[1].1);
    assert_eq!(body.matches("name=\"image\";").count(), 2);
    assert!(body.contains("修改测试"));
    assert!(body.contains("reference-1.png"));
}
