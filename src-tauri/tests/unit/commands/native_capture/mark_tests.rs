use super::*;

const BACKGROUND: Rgba<u8> = Rgba([255, 255, 255, 255]);
const RED: Rgba<u8> = Rgba([255, 52, 52, 255]);

#[test]
fn all_shapes_render_at_crop_relative_coordinates() {
    for shape in 0..SHAPES.len() {
        let mut image = RgbaImage::from_pixel(100, 100, BACKGROUND);
        let mut mark = Mark::new(shape, COLORS[0], 4, (210.0, 310.0));
        mark.update((270.0, 360.0));
        mark.draw(&mut image, (200.0, 300.0));
        assert!(
            image.pixels().any(|pixel| *pixel == RED),
            "{}",
            SHAPES[shape]
        );
        assert_eq!(*image.get_pixel(95, 95), BACKGROUND);
    }
}

#[test]
fn curve_bends_through_midpoint_and_keeps_endpoints() {
    let mut image = RgbaImage::from_pixel(100, 100, BACKGROUND);
    let mut mark = Mark::new(2, COLORS[0], 2, (10.0, 20.0));
    mark.update((90.0, 20.0));
    mark.control = Some((50.0, 100.0));
    mark.draw(&mut image, (0.0, 0.0));
    assert_eq!(*image.get_pixel(10, 20), RED);
    assert_eq!(*image.get_pixel(90, 20), RED);
    assert_eq!(*image.get_pixel(50, 60), RED);
    assert_eq!(*image.get_pixel(50, 20), BACKGROUND);
}

#[test]
fn reverse_circle_keeps_equal_diameter() {
    let mut image = RgbaImage::from_pixel(100, 100, BACKGROUND);
    let mut mark = Mark::new(5, COLORS[0], 2, (80.0, 80.0));
    mark.update((20.0, 50.0));
    mark.draw(&mut image, (0.0, 0.0));
    for (x, y) in [(20, 50), (80, 50), (50, 20), (50, 80)] {
        assert_eq!(*image.get_pixel(x, y), RED);
    }
    assert_eq!(*image.get_pixel(50, 50), BACKGROUND);
}

#[test]
fn brush_click_draws_a_dot_and_strokes_clip_at_crop_edges() {
    let mut image = RgbaImage::from_pixel(20, 20, BACKGROUND);
    let mark = Mark::new(0, COLORS[0], 6, (100.0, 200.0));
    mark.draw(&mut image, (100.0, 200.0));
    assert_eq!(*image.get_pixel(0, 0), RED);
    assert_eq!(*image.get_pixel(10, 10), BACKGROUND);
    let mut line = Mark::new(1, COLORS[0], 6, (90.0, 210.0));
    line.update((140.0, 210.0));
    line.draw(&mut image, (100.0, 200.0));
    assert_eq!(*image.get_pixel(0, 10), RED);
    assert_eq!(*image.get_pixel(19, 10), RED);
}

#[test]
fn straight_strokes_have_exact_selected_width_in_both_axes() {
    for width in WIDTHS {
        for vertical in [false, true] {
            let mut image = RgbaImage::from_pixel(40, 40, BACKGROUND);
            let mut mark = Mark::new(1, COLORS[0], width, (10.0, 10.0));
            mark.update(if vertical { (10.0, 30.0) } else { (30.0, 10.0) });
            mark.draw(&mut image, (0.0, 0.0));
            let covered = (0..40)
                .filter(|&offset| {
                    let pixel = if vertical {
                        image.get_pixel(offset, 20)
                    } else {
                        image.get_pixel(20, offset)
                    };
                    *pixel == RED
                })
                .count();
            assert_eq!(
                covered, width as usize,
                "width={width}, vertical={vertical}"
            );
        }
    }
}

#[test]
fn diagonal_strokes_are_continuous_with_round_caps() {
    let mut image = RgbaImage::from_pixel(40, 40, BACKGROUND);
    let mut mark = Mark::new(1, COLORS[0], 6, (10.0, 10.0));
    mark.update((30.0, 30.0));
    mark.draw(&mut image, (0.0, 0.0));
    for offset in 10..=30 {
        assert_eq!(*image.get_pixel(offset, offset), RED);
    }
    assert_eq!(*image.get_pixel(8, 8), RED);
    assert_eq!(*image.get_pixel(7, 7), BACKGROUND);
    assert_eq!(*image.get_pixel(31, 31), RED);
    assert_eq!(*image.get_pixel(32, 32), BACKGROUND);
}

#[test]
fn even_width_strokes_clip_without_expanding_at_image_edges() {
    for width in WIDTHS {
        let mut image = RgbaImage::from_pixel(20, 20, BACKGROUND);
        let mut mark = Mark::new(1, COLORS[0], width, (-10.0, 0.0));
        mark.update((30.0, 0.0));
        mark.draw(&mut image, (0.0, 0.0));
        for x in 0..20 {
            for y in 0..20 {
                assert_eq!(
                    *image.get_pixel(x, y),
                    if y < width / 2 { RED } else { BACKGROUND }
                );
            }
        }
    }
}
