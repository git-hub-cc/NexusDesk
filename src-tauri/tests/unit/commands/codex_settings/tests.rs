use super::*;

#[test]
fn model_only_config_keeps_the_default_profile_key_on_first_save() {
    let config: toml::Value = "model = ' legacy '".parse().unwrap();
    let auth = serde_json::json!({"OPENAI_API_KEY": "test-key"});
    let model = non_empty_config_model(&config).unwrap();
    assert_eq!(model, "legacy");
    let mut profile = default_profile(model, "", &auth);
    profile.prepare_for_display();
    assert_eq!(profile.models, ["legacy"]);
    assert!(profile.api_key_configured);
    assert!(!serde_json::to_string(&profile).unwrap().contains("test-key"));

    let previous = ApiRouting {
        profiles: vec![default_profile("", "", &auth)],
        ..Default::default()
    };
    profile.model = "next".into();
    let mut input = ApiRouting {
        active_profile_id: profile.id.clone(),
        profiles: vec![profile],
        ..Default::default()
    };
    merge_routing(&mut input, &previous).unwrap();
    assert_eq!(input.profiles[0].api_key.as_deref(), Some("test-key"));
    assert_eq!(input.profiles[0].models, ["legacy", "next"]);
    assert_eq!(non_empty_config_model(&"model = ' '".parse().unwrap()), None);
}

#[test]
fn defaults_to_shift_enter_and_respects_existing_newline_bindings() {
    let empty = toml::Value::Table(Default::default());
    assert!(matches!(
        NewlineShortcut::from_config(&empty),
        Some(NewlineShortcut::ShiftEnter)
    ));
    let setting = default_newline_override(&empty).unwrap();
    let config = setting.parse::<toml::Value>().unwrap();
    assert_eq!(
        newline_binding(&config),
        Some(&NewlineShortcut::ShiftEnter.bindings())
    );

    for value in [r#""alt-enter""#, r#"["alt-enter", "ctrl-j"]"#] {
        let config = format!("tui.keymap.editor.insert_newline={value}")
            .parse::<toml::Value>()
            .unwrap();
        assert!(matches!(
            NewlineShortcut::from_config(&config),
            Some(NewlineShortcut::AltEnter)
        ));
        assert!(default_newline_override(&config).is_none());
    }

    let custom = r#"tui.keymap.editor.insert_newline = ["ctrl-n"]"#
        .parse::<toml::Value>()
        .unwrap();
    assert!(NewlineShortcut::from_config(&custom).is_none());
    assert!(default_newline_override(&custom).is_none());
}

#[test]
fn routing_migrates_old_settings_and_keeps_keys_by_id() {
    let old: CodexSettingsInput = serde_json::from_value(serde_json::json!({
        "model": "old", "proxyUrl": "", "trustMode": false,
        "showTooltips": true, "checkForUpdateOnStartup": true
    }))
    .unwrap();
    assert_eq!(old.routing.timeout_seconds, 60);
    assert_eq!(old.routing.ping_retry_limit, 5);
    assert_eq!(old.routing.idle_retry_seconds, 30);
    assert!(!old.routing.ping_retry_enabled);
    assert!(!old.routing.idle_retry_enabled);
    assert!(!old.routing.timeout_fallback);
    assert_eq!(old.routing.error_limit, 3);
    assert!(!old.routing.error_fallback);
    assert!(!old.routing.imagegen_trust);
    let previous = ApiRouting {
        profiles: vec![ApiProfile {
            id: "a".into(),
            api_key: Some("secret-a".into()),
            ..Default::default()
        }],
        ..Default::default()
    };
    let mut routing = ApiRouting {
        profiles: vec![
            ApiProfile {
                id: "b".into(),
                ..Default::default()
            },
            ApiProfile {
                id: "a".into(),
                api_key: Some(String::new()),
                ..Default::default()
            },
        ],
        active_profile_id: "b".into(),
        ..Default::default()
    };
    merge_routing(&mut routing, &previous).unwrap();
    assert!(routing.profiles[0].api_key.is_none());
    assert_eq!(routing.profiles[1].api_key.as_deref(), Some("secret-a"));
    routing.timeout_seconds = 0;
    assert!(merge_routing(&mut routing, &previous).is_err());
    routing.timeout_seconds = 60;
    routing.error_limit = 0;
    assert!(merge_routing(&mut routing, &previous).is_err());
    routing.error_limit = 21;
    assert!(merge_routing(&mut routing, &previous).is_err());
    routing.error_limit = 3;
    routing.ping_retry_limit = 101;
    assert!(merge_routing(&mut routing, &previous).is_err());
    routing.ping_retry_limit = 5;
    routing.idle_retry_seconds = 3601;
    assert!(merge_routing(&mut routing, &previous).is_err());
    routing.idle_retry_seconds = 30;
    routing.profiles[0].id = "a".into();
    assert!(merge_routing(&mut routing, &previous).is_err());
}

#[test]
fn routing_preserves_models_when_switching_and_round_tripping() {
    let mut routing: ApiRouting = serde_json::from_value(serde_json::json!({
        "activeProfileId": "legacy",
        "profiles": [
            { "id": "legacy", "name": "Legacy", "model": " model-a ", "proxyUrl": "" },
            { "id": "other", "name": "Other", "model": "", "models": ["model-c"], "proxyUrl": "" }
        ]
    }))
    .unwrap();
    merge_routing(&mut routing, &ApiRouting::default()).unwrap();
    assert_eq!(routing.profiles[0].models, ["model-a"]);
    assert_eq!(routing.profiles[1].model, "");

    routing.profiles[0].models.extend([" model-b ".into(), "".into(), "model-a".into()]);
    routing.profiles[0].model = "model-b".into();
    merge_routing(&mut routing, &ApiRouting::default()).unwrap();

    let saved = serde_json::to_value(&routing).unwrap();
    let restored: ApiRouting = serde_json::from_value(saved).unwrap();
    assert_eq!(restored.profiles[0].model, "model-b");
    assert_eq!(restored.profiles[0].models, ["model-a", "model-b"]);
    assert_eq!(restored.profiles[1].models, ["model-c"]);
}

#[test]
fn reads_oauth_access_token_and_account_id() {
    let auth = serde_json::json!({
        "tokens": { "access_token": "oauth-token", "account_id": "acct_123" }
    });
    let (key, account_id) = auth_credentials(&auth);
    assert_eq!(key.as_deref(), Some("oauth-token"));
    assert_eq!(account_id.as_deref(), Some("acct_123"));
}

#[test]
fn ignores_blank_credentials() {
    let auth = serde_json::json!({
        "OPENAI_API_KEY": " ",
        "tokens": { "access_token": " " }
    });
    let (key, account_id) = auth_credentials(&auth);
    assert!(key.is_none());
    assert!(account_id.is_none());
}

#[test]
fn updating_proxy_changes_only_existing_provider_base_url() {
    let mut config: toml::Value = r#"
model = "gpt-5-codex"
model_provider = "openai"

[model_providers.openai]
name = "OpenAI"
wire_api = "responses"
base_url = "https://old.example/v1"
"#
    .parse()
    .unwrap();

    update_base_url(&mut config, "https://new.example/v1").unwrap();
    assert_eq!(
        config["model_providers"]["openai"]["base_url"].as_str(),
        Some("https://new.example/v1")
    );
    assert_eq!(
        config["model_providers"]["openai"]["name"].as_str(),
        Some("OpenAI")
    );
    assert_eq!(
        config["model_providers"]["openai"]["wire_api"].as_str(),
        Some("responses")
    );
    assert!(
        config
            .get("model_providers")
            .unwrap()
            .get("nexusdesk")
            .is_none()
    );

    update_base_url(&mut config, "").unwrap();
    assert!(
        config["model_providers"]["openai"]
            .get("base_url")
            .is_none()
    );
}

#[test]
fn proxy_update_creates_provider_when_model_provider_is_missing() {
    let mut config: toml::Value = "model = \"gpt-5-codex\"".parse().unwrap();
    update_base_url(&mut config, "https://api.example/v1").unwrap();
    assert_eq!(config["model_provider"].as_str(), Some("nexusdesk"));
    assert_eq!(
        config["model_providers"]["nexusdesk"]["base_url"].as_str(),
        Some("https://api.example/v1")
    );
    assert_eq!(
        config["model_providers"]["nexusdesk"]["name"].as_str(),
        Some("NexusDesk")
    );
}

#[test]
fn proxy_update_repairs_empty_provider_name() {
    let mut config: toml::Value = r#"
model_provider = "custom"

[model_providers.custom]
name = ""
"#
    .parse()
    .unwrap();

    update_base_url(&mut config, "https://api.example/v1").unwrap();
    assert_eq!(
        config["model_providers"]["custom"]["name"].as_str(),
        Some("custom")
    );
}

#[test]
fn copied_profile_keeps_its_own_saved_api_key() {
    let mut previous = ApiRouting {
        profiles: vec![ApiProfile {
            id: "source".into(),
            api_key: Some("source-key".into()),
            ..Default::default()
        }],
        ..Default::default()
    };
    let mut routing = ApiRouting {
        active_profile_id: "copy".into(),
        profiles: vec![ApiProfile {
            id: "copy".into(),
            api_key_source_ids: vec!["unsaved-copy".into(), "source".into()],
            ..Default::default()
        }],
        ..Default::default()
    };
    let draft = routing.clone();

    merge_routing(&mut routing, &previous).unwrap();
    assert_eq!(routing.profiles[0].api_key.as_deref(), Some("source-key"));
    assert!(routing.profiles[0].api_key_configured);

    previous.profiles[0].api_key = Some("updated-source-key".into());
    previous.profiles.extend(routing.profiles);
    let mut routing = draft;
    merge_routing(&mut routing, &previous).unwrap();
    assert_eq!(routing.profiles[0].api_key.as_deref(), Some("source-key"));
}
