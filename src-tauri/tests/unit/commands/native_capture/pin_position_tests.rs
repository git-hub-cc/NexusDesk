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
fn keeps_source_when_neither_offset_fits() {
    for scale in [1.0, 1.5, 2.0] {
        assert_eq!(
            pin_position(
                Some(&metadata(-1915, 45)),
                1910,
                990,
                [-1920, 40, 1920, 1000],
                scale
            ),
            PhysicalPosition::new(-1915, 45)
        );
    }
}

#[test]
fn offsets_only_the_axis_with_enough_space() {
    assert_eq!(
        pin_position(Some(&metadata(5, 100)), 1910, 100, [0, 0, 1920, 1040], 1.0),
        PhysicalPosition::new(5, 112)
    );
    assert_eq!(
        pin_position(Some(&metadata(100, 5)), 200, 1030, [0, 0, 1920, 1040], 1.0),
        PhysicalPosition::new(112, 5)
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

#[test]
fn fullscreen_keeps_physical_size_and_original_position() {
    let area = [-3840, -100, 3840, 2160];
    let size = pin_size(3840, 2160, area, true);
    assert_eq!(size, PhysicalSize::new(3840, 2160));
    for scale in [1.0, 1.5, 2.0] {
        assert_eq!(
            pin_position(
                Some(&metadata(-3840, -100)),
                size.width,
                size.height,
                area,
                scale
            ),
            PhysicalPosition::new(-3840, -100)
        );
    }
}

#[test]
fn original_monitor_preserves_size_but_fallback_fits_work_area() {
    let area = [0, 40, 1920, 1040];
    assert_eq!(
        pin_size(1920, 1080, area, true),
        PhysicalSize::new(1920, 1080)
    );
    let size = pin_size(3840, 2160, area, false);
    assert_eq!(size.height, 1040);
    assert!(size.width <= 1920);
    assert!((size.width as f64 / size.height as f64 - 3840.0 / 2160.0).abs() < 0.001);
    assert_eq!(pin_size(200, 100, area, false), PhysicalSize::new(200, 100));
}

#[test]
fn pixel_cache_preserves_colors_and_reuses_allocation() {
    let image = image::RgbaImage::from_raw(2, 1, vec![1, 2, 3, 255, 250, 128, 64, 0]).unwrap();
    let mut cache = PinPixels::default();
    let size = PhysicalSize::new(2, 1);
    assert!(cache.update(&image, size));
    assert_eq!(cache.pixels, vec![0x00010203, 0x00fa8040]);
    let address = cache.pixels.as_ptr();
    for _ in 0..10 {
        assert!(!cache.update(&image, size));
        assert_eq!(cache.pixels.as_ptr(), address);
    }
}

#[test]
fn pixel_cache_rebuilds_for_resizes_and_restores_original_pixels() {
    let image = image::RgbaImage::from_pixel(2, 2, image::Rgba([20, 40, 60, 255]));
    let mut cache = PinPixels::default();
    assert!(cache.update(&image, PhysicalSize::new(2, 2)));
    assert!(cache.update(&image, PhysicalSize::new(3, 4)));
    assert_eq!(cache.pixels, vec![0x0014283c; 12]);
    assert!(!cache.update(&image, PhysicalSize::new(3, 4)));
    assert!(cache.update(&image, PhysicalSize::new(2, 2)));
    assert_eq!(cache.pixels, vec![0x0014283c; 4]);
}

#[test]
#[ignore = "手动对比开发版与发布版的全屏贴图绘制成本"]
fn profile_pin_pixels() {
    for (width, height) in [(1920, 1080), (3840, 2160)] {
        let image = image::RgbaImage::from_fn(width, height, |x, y| {
            image::Rgba([x as u8, y as u8, (x + y) as u8, 255])
        });
        let size = PhysicalSize::new(width, height);
        let mut cache = PinPixels::default();
        let started = Instant::now();
        cache.update(&image, size);
        let prepare = started.elapsed();
        let mut buffer = vec![0; (width * height) as usize];
        let started = Instant::now();
        for _ in 0..30 {
            assert!(!cache.update(std::hint::black_box(&image), size));
            buffer.copy_from_slice(std::hint::black_box(&cache.pixels));
            std::hint::black_box(&buffer);
        }
        let cached = started.elapsed() / 30;
        let started = Instant::now();
        // 模拟原先每次重绘都缩放并转换全图的路径。
        let scaled = image::imageops::resize(
            &image,
            width * 96 / 100,
            height * 96 / 100,
            image::imageops::FilterType::Triangle,
        );
        let pixels: Vec<u32> = scaled
            .pixels()
            .map(|pixel| (pixel[0] as u32) << 16 | (pixel[1] as u32) << 8 | pixel[2] as u32)
            .collect();
        std::hint::black_box(pixels);
        eprintln!(
            "profile={} size={width}x{height} first_prepare_us={} cached_prepare_copy_avg_us={} previous_resize_convert_us={}",
            if cfg!(debug_assertions) {
                "debug"
            } else {
                "release"
            },
            prepare.as_micros(),
            cached.as_micros(),
            started.elapsed().as_micros()
        );
    }
}
