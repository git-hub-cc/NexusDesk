use super::*;
#[test]
fn bundled_models_recognize_text_and_blank() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut ocr = Ocr::load(&root.join("resources/ocr")).unwrap();
    let image = image::open(root.join("../tests/fixtures/ocr.png"))
        .unwrap()
        .to_rgb8();
    let result = ocr.recognize(&image).unwrap();
    println!("OCR: {result}");
    assert!(result.contains("中文测试"), "{result}");
    assert!(result.contains("12345"), "{result}");
    let document = imageops::resize(
        &image,
        1920,
        image.height() * 1920 / image.width(),
        imageops::FilterType::Lanczos3,
    );
    let result = ocr.recognize_with_size(&document, 1920.).unwrap();
    assert!(result.contains("中文测试"), "{result}");
    assert!(result.contains("12345"), "{result}");
    assert!(
        ocr.recognize(&RgbImage::from_pixel(320, 160, image::Rgb([255, 255, 255])))
            .unwrap()
            .is_empty()
    );
}
#[test]
fn ctc_blank_and_repeats() {
    let keys = vec!["".into(), "中".into(), "文".into()];
    assert_eq!(
        ctc(
            &[0., 1., 0., 0., 1., 0., 1., 0., 0., 0., 1., 0., 0., 0., 1.],
            3,
            &keys
        ),
        "中中文"
    );
}

#[test]
fn reloads_models_in_the_same_process() {
    let models = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/ocr");
    drop(Ocr::load(&models).unwrap());
    Ocr::load(&models).unwrap();
}
