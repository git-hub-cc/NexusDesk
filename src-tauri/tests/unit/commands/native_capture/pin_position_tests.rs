use super::*;

fn metadata(x: i64, y: i64) -> capture_cmds::PinMetadata {
    capture_cmds::PinMetadata {
        region: [x, y, 200, 100],
        monitor: [-1920, 0, 1920, 1080],
        image_hash: String::new(),
    }
}

#[test]
fn offsets_in_physical_pixels_on_negative_monitor() {
    assert_eq!(
        pin_position(
            Some(&metadata(-1500, 100)),
            200,
            100,
            [-1920, 0, 1920, 1040],
            1.5
        ),
        PhysicalPosition::new(-1482, 118)
    );
}

#[test]
fn reverses_offset_near_work_area_edge() {
    assert_eq!(
        pin_position(
            Some(&metadata(-200, 940)),
            200,
            100,
            [-1920, 0, 1920, 1040],
            1.0
        ),
        PhysicalPosition::new(-212, 928)
    );
}

#[test]
fn centers_without_metadata_and_clamps_full_size_image() {
    assert_eq!(
        pin_position(None, 200, 100, [0, 40, 1920, 1000], 1.0),
        PhysicalPosition::new(860, 490)
    );
    assert_eq!(
        pin_position(Some(&metadata(0, 0)), 1920, 1000, [0, 40, 1920, 1000], 1.0),
        PhysicalPosition::new(0, 40)
    );
}
