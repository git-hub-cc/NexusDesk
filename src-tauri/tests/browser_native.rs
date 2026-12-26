#![cfg(windows)]

#[path = "../src/commands/browser/browser_layout_state.rs"]
mod browser_layout_state;

#[test]
fn stale_layout_cannot_reshow_a_tab_or_replace_the_other_pane() {
    use browser_layout_state::{BrowserPane::*, BrowserWindow, LayoutChange::*};

    let mut window = BrowserWindow::default();
    let background = tauri::webview::Color(244, 246, 248, 255);
    window.background = Some(background);
    assert!(matches!(
        window.layout(Left, "old", 1, true, true),
        Apply { .. }
    ));
    assert!(matches!(
        window.layout(Right, "right", 2, true, true),
        Apply { .. }
    ));
    let Apply { hide_previous } = window.layout(Left, "new", 5, true, true) else {
        panic!("new active browser did not claim the left pane");
    };
    assert_eq!(hide_previous.as_deref(), Some("old"));
    assert!(matches!(window.layout(Left, "old", 4, true, true), Stale));
    assert!(matches!(
        window.layout(Left, "old", 7, false, false),
        Apply {
            hide_previous: None
        }
    ));
    assert!(matches!(
        window.layout(Left, "new", 6, true, false),
        Apply { .. }
    ));
    assert!(matches!(window.layout(Left, "new", 5, true, true), Stale));
    assert!(window.owns_pane("right"));
    assert!(!window.owns_pane("old"));
    assert!(!window.owns_pane("new"));
    window.forget("right");
    assert!(!window.owns_pane("right"));
    assert!(window.fullscreen.is_none());
    assert_eq!(window.background, Some(background));
}

#[test]
fn late_cleanup_from_previous_tab_does_not_reject_new_active_tab() {
    use browser_layout_state::{BrowserPane::Left, BrowserWindow, LayoutChange::*};

    let mut window = BrowserWindow::default();
    assert!(matches!(
        window.layout(Left, "old", 1, true, true),
        Apply { .. }
    ));
    assert!(matches!(
        window.layout(Left, "old", 3, false, false),
        Apply {
            hide_previous: None
        }
    ));
    assert!(matches!(
        window.layout(Left, "new", 2, true, true),
        Apply {
            hide_previous: None
        }
    ));
    assert!(window.owns_pane("new"));
    assert!(!window.owns_pane("old"));
    assert!(matches!(window.layout(Left, "old", 2, true, true), Stale));
    assert!(window.owns_pane("new"));
}
