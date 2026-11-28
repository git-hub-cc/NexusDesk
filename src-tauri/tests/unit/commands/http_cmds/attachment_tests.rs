use super::*;

#[test]
fn resolves_local_and_remote_paths_without_crossing_connections() {
    assert_eq!(
        resolve_attachment_path("C:\\project\\request.http", "image.png").unwrap(),
        "C:\\project/image.png"
    );
    assert_eq!(
        resolve_attachment_path("sftp://first/home/request.http", "../image.png").unwrap(),
        "sftp://first/home/../image.png"
    );
    assert_eq!(
        resolve_attachment_path("sftp://first/home/request.http", "sftp://second/image.png")
            .unwrap(),
        "sftp://second/image.png"
    );
    assert!(resolve_attachment_path("request.http", "https://example.com/a.png").is_err());
}

#[tokio::test]
async fn assembles_binary_parts_and_checks_limits() {
    let directory = tempfile::tempdir().unwrap();
    std::fs::write(directory.path().join("image.png"), [0, 255, 13, 10]).unwrap();
    let body = "--boundary\r\nContent-Disposition: form-data; name=\"image\"; filename=\"image.png\"\r\nContent-Type: image/png\r\n\r\n< image.png\r\n--boundary--";
    let source = directory
        .path()
        .join("request.http")
        .to_string_lossy()
        .into_owned();
    let bytes = prepare_attachments(body, &source, 1, 4, None)
        .await
        .unwrap();
    assert!(bytes.windows(4).any(|part| part == [0, 255, 13, 10]));
    assert!(bytes.ends_with(b"\r\n--boundary--"));
    assert!(
        prepare_attachments(body, &source, 0, 4, None)
            .await
            .is_err()
    );
    assert!(
        prepare_attachments(body, &source, 1, 3, None)
            .await
            .is_err()
    );
    assert_eq!(
        prepare_attachments("{\"value\":1}", &source, 0, 4, None)
            .await
            .unwrap(),
        b"{\"value\":1}"
    );
}
