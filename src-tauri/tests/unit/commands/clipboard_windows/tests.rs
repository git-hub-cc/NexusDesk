use super::*;

#[test]
fn dibv5_round_trip_preserves_rows_colors_and_alpha() {
    let image = image::RgbaImage::from_raw(
        2,
        2,
        vec![255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 64, 12, 34, 56, 0],
    )
    .unwrap();
    let dib = encode_dibv5(&image).unwrap();
    let mut bmp = b"BM".to_vec();
    bmp.extend_from_slice(&((14 + dib.len()) as u32).to_le_bytes());
    bmp.extend_from_slice(&[0; 4]);
    bmp.extend_from_slice(&138u32.to_le_bytes());
    bmp.extend_from_slice(&dib);
    let decoded = image::load_from_memory_with_format(&bmp, image::ImageFormat::Bmp)
        .unwrap()
        .into_rgba8();
    assert_eq!(decoded, image);
}

#[test]
fn empty_dibv5_is_rejected_before_clipboard_is_changed() {
    assert!(encode_dibv5(&image::RgbaImage::new(0, 1)).is_err());
    assert!(encode_dibv5(&image::RgbaImage::new(1, 0)).is_err());
}
