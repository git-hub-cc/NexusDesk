use super::*;

#[test]
fn restores_independent_profiles_without_exposing_keys() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("settings.bin");
    let mut settings = read_settings(&path).unwrap();
    assert_eq!(settings.text.active_id, "codex");
    assert_eq!(settings.image.active_id, "codex");
    settings.text.active_id = "text".into();
    settings.text.profiles.push(Profile {
        id: "text".into(),
        api: "https://text.example/v1".into(),
        model: "text-model".into(),
        format: "chat".into(),
        key: Some("text-secret".into()),
        ..Default::default()
    });
    settings.image.active_id = "image".into();
    settings.image.profiles.push(Profile {
        id: "image".into(),
        api: "https://image.example/v1".into(),
        image_model: Some("custom".into()),
        model: "image-model".into(),
        count: Some(3),
        key: Some("image-secret".into()),
        ..Default::default()
    });
    save_settings(&path, settings).unwrap();
    let mut restored = read_settings(&path).unwrap();
    restored.redact();
    assert!(!serde_json::to_string(&restored).unwrap().contains("secret"));
    assert!(restored.image.profiles[0].key_configured);
    restored.text.profiles[0].name = "新名称".into();
    save_settings(&path, restored).unwrap();
    let restored = read_settings(&path).unwrap();
    assert_eq!(restored.text.active_id, "text");
    assert_eq!(restored.image.active_id, "image");
    assert_eq!(restored.image.profiles[0].count, Some(3));
    let text = restored.text.resolve("text", false).unwrap();
    let image = restored.image.resolve("image", true).unwrap();
    assert_eq!(text.api_key.as_deref(), Some("text-secret"));
    assert_eq!(text.wire_api, "chat");
    assert_eq!(image.api_key.as_deref(), Some("image-secret"));
    assert_eq!(image.model, "image-model");
    assert!(image.account_id.is_none());
}
