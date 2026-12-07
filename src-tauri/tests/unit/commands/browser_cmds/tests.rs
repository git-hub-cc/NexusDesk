use super::*;

#[test]
fn browser_session_cleanup_only_blocks_views_that_remain_unsafe() {
    let mut cleanup = BrowserSessionCleanup::default();
    cleanup.record("closed".into(), false, true);
    cleanup.record("hidden".into(), true, false);
    cleanup.record("visible".into(), false, false);
    assert_eq!(cleanup.pending, ["hidden"]);
    assert_eq!(cleanup.blocked, ["visible"]);
}

#[test]
fn browser_session_rejects_previous_document_and_other_windows() {
    let owner = "session-test";
    BROWSER_SESSIONS.with_borrow_mut(|sessions| {
        sessions.insert(owner.into(), "first".into());
        sessions.insert("session-test-snapshot".into(), "snapshot".into());
    });
    let old_label = "session-test-browser-first-view";
    assert!(validate_browser_session(owner, old_label).is_ok());
    BROWSER_SESSIONS.with_borrow_mut(|sessions| {
        sessions.insert(owner.into(), "second".into());
    });
    assert!(validate_browser_session(owner, old_label).is_err());
    assert!(validate_browser_session(owner, "session-test-browser-second-view").is_ok());
    assert!(validate_browser_session(owner, "session-test-browser-secondish-view").is_err());
    assert!(validate_browser_session("missing", old_label).is_err());
    assert!(validate_browser_session("session-test-snapshot", old_label).is_err());
    assert!(
        validate_browser_session(
            "session-test-snapshot",
            "session-test-snapshot-browser-snapshot-view"
        )
        .is_ok()
    );
    BROWSER_SESSIONS.with_borrow_mut(|sessions| {
        sessions.remove(owner);
        sessions.remove("session-test-snapshot");
    });
}

#[test]
fn navigation_failures_distinguish_cancellation_unknown_and_network_errors() {
    assert_eq!(navigation_message(false, 14), None);
    assert_eq!(navigation_message(true, 0), Some(String::new()));
    for status in [0, 6, 7, 9] {
        assert!(!navigation_message(false, status).unwrap().is_empty());
        assert_ne!(navigation_status(status), "OTHER");
    }
    assert!(!navigation_message(false, 0).unwrap().contains("代码 0"));
}

#[test]
fn diagnostic_urls_remove_credentials_and_authentication_parameters() {
    assert_eq!(
        diagnostic_url(
            &tauri::Url::parse("https://user:secret@example.com/login?token=secret#code").unwrap()
        ),
        "https://example.com/login"
    );
    assert!(validate_label("main", "main-browser-123").is_ok());
    assert!(validate_label("main", "other-browser-123").is_err());
}

#[test]
fn extension_pages_use_tabs_and_allow_navigation() {
    let id = "a".repeat(32);
    let value = format!("chrome-extension://{id}/pages/options.html#general");
    let url = browser_url(&value).unwrap();
    assert!(allowed_browser_url(&url));
    assert!(!needs_native_popup(&url, false));
    assert!(!needs_native_popup(&url, true));
    for value in [
        "chrome-extension://invalid/options.html",
        "file:///options.html",
        "javascript:alert(1)",
        "chrome://extensions/",
    ] {
        assert!(browser_url(value).is_err());
    }
}

#[test]
fn distinguishes_links_from_authentication_popups() {
    for value in [
        "https://example.com/docs",
        "https://example.com/blog/login-guide",
    ] {
        assert!(!needs_native_popup(
            &tauri::Url::parse(value).unwrap(),
            false
        ));
    }
    for value in [
        "https://example.com/oauth2/authorize",
        "https://example.com/login",
        "https://example.com/connect?client_id=app",
        "about:blank",
    ] {
        assert!(needs_native_popup(
            &tauri::Url::parse(value).unwrap(),
            false
        ));
    }
    assert!(needs_native_popup(
        &tauri::Url::parse("https://example.com/").unwrap(),
        true
    ));
}
