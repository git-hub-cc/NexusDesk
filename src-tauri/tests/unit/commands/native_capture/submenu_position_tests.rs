use super::*;

#[test]
fn bottom_selection_keeps_submenu_above_toolbar() {
    assert_eq!(
        submenu_position([100, 300, 800, 750], (100, 246), (1920, 1080)),
        (100, 128)
    );
}

#[test]
fn top_selection_keeps_submenu_below_toolbar() {
    assert_eq!(
        submenu_position([100, 10, 800, 200], (100, 220), (1920, 1080)),
        (100, 266)
    );
}

#[test]
fn bottom_menu_uses_screen_clamped_side_when_vertical_space_is_full() {
    assert_eq!(
        submenu_position([100, 850, 800, 120], (100, 980), (1920, 1080)),
        (906, 968)
    );
}

#[test]
fn tall_selection_moves_submenu_to_available_horizontal_side() {
    assert_eq!(
        submenu_position([100, 50, 800, 1000], (100, 0), (1920, 1080)),
        (906, 0)
    );
    assert_eq!(
        submenu_position([1100, 50, 800, 1000], (1100, 0), (1920, 1080)),
        (574, 0)
    );
}

#[test]
fn fullscreen_fallback_stays_on_screen_and_avoids_toolbar() {
    assert_eq!(
        submenu_position([0, 0, 1920, 1080], (0, 0), (1920, 1080)),
        (0, 46)
    );
}

#[test]
fn tiny_screen_fallback_does_not_underflow() {
    assert_eq!(
        submenu_position([0, 0, 320, 100], (0, 0), (320, 100)),
        (0, 0)
    );
}
