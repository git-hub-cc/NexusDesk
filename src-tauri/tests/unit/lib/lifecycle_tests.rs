use super::is_project_window;

#[test]
fn only_project_windows_keep_app_alive() {
    assert!(is_project_window("main"));
    assert!(is_project_window("window-1720000000000"));
    for utility in [
        "nexusdesk-native-menu",
        "window-snapshot-123",
        "browser-popup-123",
        "window-1720000000000-browser-popup-123",
        "window-",
        "main-browser-popup-123",
    ] {
        assert!(!is_project_window(utility), "{utility}");
    }
}
