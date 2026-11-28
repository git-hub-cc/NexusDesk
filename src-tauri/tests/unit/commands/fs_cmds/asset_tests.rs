#[tokio::test]
async fn imports_binary_assets_beside_note_without_overwriting_or_moving_source() {
    let root = std::env::temp_dir().join(format!(
        "nexusdesk-assets-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(root.join("notes")).unwrap();
    let note = root.join("notes/note.md").to_string_lossy().to_string();
    let bytes = vec![0, 255, 128, 0, 10];
    let source = root.join("图片.png");
    std::fs::write(&source, &bytes).unwrap();
    let first = super::import_asset(
        note.clone(),
        None,
        Some(source.to_string_lossy().to_string()),
        None,
        None,
    )
    .await
    .unwrap();
    let second = super::import_asset(
        note.clone(),
        None,
        None,
        Some("图片.png".into()),
        Some(bytes.clone()),
    )
    .await
    .unwrap();
    assert_ne!(first, second);
    assert_eq!(
        std::path::Path::new(&first).parent().unwrap(),
        root.join("notes/.asset")
    );
    assert_eq!(std::fs::read(&first).unwrap(), bytes);
    assert_eq!(std::fs::read(&second).unwrap(), bytes);
    assert_eq!(std::fs::read(&source).unwrap(), bytes);
    assert!(
        super::import_asset(
            note.clone(),
            None,
            None,
            Some("../escape.png".into()),
            Some(bytes.clone())
        )
        .await
        .is_err()
    );
    assert!(
        super::import_asset(
            note,
            None,
            Some(root.to_string_lossy().to_string()),
            None,
            None
        )
        .await
        .is_err()
    );
    let target = super::import_asset(
        String::new(),
        Some(root.to_string_lossy().to_string()),
        None,
        Some("附件.bin".into()),
        Some(bytes.clone()),
    )
    .await
    .unwrap();
    assert_eq!(std::path::Path::new(&target).parent().unwrap(), root);
    assert_eq!(std::fs::read(target).unwrap(), bytes);
    std::fs::remove_dir_all(root).unwrap();
}
