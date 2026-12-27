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
async fn rejects_invalid_image_count_and_quality() {
    for (count, quality, expected) in [
        (Some(0), None, "每次可生成 1 至 4 张图片"),
        (Some(5), None, "每次可生成 1 至 4 张图片"),
        (None, Some("invalid"), "图片质量无效"),
    ] {
        let overrides = ImageOverrides {
            count,
            quality: quality.map(String::from),
            ..Default::default()
        };
        let result = chat_images("测试".into(), vec![], overrides, "auto".into()).await;
        assert_eq!(result.err().as_deref(), Some(expected));
    }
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
    let resolve = |id: &str| {
        assert_eq!(id, "image-id");
        Ok(crate::commands::codex::codex_settings::ApiConfig {
            base_url: format!("http://{address}/v1/images/generations"),
            api_key: Some("test-key".into()),
            model: String::new(),
            account_id: None,
            wire_api: String::new(),
        })
    };
    let overrides = || ImageOverrides {
        profile_id: "image-id".into(),
        model: Some("test-image-model".into()),
        ..Default::default()
    };
    let generated = request_images(
        "生成测试".into(),
        vec![],
        overrides(),
        "1024x1024".into(),
        resolve,
    )
    .await
    .unwrap();
    assert_eq!(generated.len(), 1);
    let custom = || ImageOverrides {
        count: Some(4),
        quality: Some("high".into()),
        ..overrides()
    };
    request_images(
        "自定义生成".into(),
        vec![],
        custom(),
        "1280x720".into(),
        resolve,
    )
    .await
    .unwrap();
    let reference_files = [
        ("参考 图.png", &b"\x89PNG\r\n\x1a\n\0\xff"[..]),
        ("reference-1.png", &b"second image"[..]),
    ];
    let references = reference_files
        .iter()
        .map(|(name, bytes)| ChatImage {
            name: (*name).into(),
            url: format!("data:image/png;base64,{}", BASE64_STANDARD.encode(bytes)),
        })
        .collect();
    request_images(
        "修改测试".into(),
        references,
        custom(),
        "1024x1024".into(),
        resolve,
    )
    .await
    .unwrap();
    server.abort();

    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[0].0["authorization"], "Bearer test-key");
    let payload: serde_json::Value = serde_json::from_slice(&requests[0].1).unwrap();
    assert_eq!(payload["model"], "test-image-model");
    assert_eq!(payload["prompt"], "生成测试");
    assert_eq!(payload["response_format"], "url");
    assert_eq!(payload["n"], 1);
    assert!(payload.get("quality").is_none());
    let custom_payload: serde_json::Value = serde_json::from_slice(&requests[1].1).unwrap();
    assert_eq!(custom_payload["size"], "1280x720");
    assert_eq!(custom_payload["n"], 4);
    assert_eq!(custom_payload["quality"], "high");
    let boundary = requests[2].0["content-type"]
        .to_str()
        .unwrap()
        .strip_prefix("multipart/form-data; boundary=")
        .unwrap();
    let body = String::from_utf8_lossy(&requests[2].1);
    assert!(body.contains("name=\"n\"\r\n\r\n4\r\n"));
    assert!(body.contains("name=\"quality\"\r\n\r\nhigh\r\n"));
    assert_eq!(body.matches("name=\"image\";").count(), 2);
    assert!(body.contains("修改测试"));
    for (name, bytes) in reference_files {
        let mut part = format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"image\"; filename=\"{name}\"\r\nContent-Type: image/png\r\n\r\n"
        )
        .into_bytes();
        part.extend_from_slice(bytes);
        part.extend_from_slice(format!("\r\n--{boundary}").as_bytes());
        assert!(
            requests[2]
                .1
                .windows(part.len())
                .any(|window| window == part)
        );
    }
}
