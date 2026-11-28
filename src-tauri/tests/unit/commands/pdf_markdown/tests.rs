use super::*;
fn item(text: &str, x: f64, y: f64) -> Item {
    Item {
        text: text.into(),
        x,
        y,
        width: text.chars().count() as f64 * 6.,
        height: 10.,
    }
}
#[test]
fn code_preserves_nested_indentation_blank_rows_and_backticks() {
    assert_eq!(
        markdown(vec![
            item("Python", 40., 0.),
            item("def run():", 80., 20.),
            item("if ready:", 104., 40.),
            item("return \"a  b\"", 128., 60.),
            item("run()", 80., 100.)
        ]),
        "```python\ndef run():\n    if ready:\n        return \"a  b\"\n\nrun()\n```"
    );
    assert_eq!(
        markdown(vec![
            item("JSON", 36., 0.),
            item("{\"text\": \"```\"}", 36., 20.)
        ]),
        "````json\n{\"text\": \"```\"}\n````"
    );
}
#[test]
fn code_stops_before_prose_and_chinese_fragments_join() {
    assert_eq!(
        markdown(vec![
            item("def run():", 36., 0.),
            item("return 1", 60., 20.),
            item("The result is ready.", 36., 40.)
        ]),
        "```python\ndef run():\n    return 1\n```\n\nThe result is ready."
    );
    assert_eq!(
        markdown(vec![item("中文", 36., 0.), item("段落", 48., 0.)]),
        "中文段落"
    );
}

#[test]
fn rotation_is_applied_before_visual_lines_are_reconstructed() {
    let mut collector = Collector::default();
    collector.rotations.insert(1, 90);
    collector
        .begin_page(
            1,
            &MediaBox {
                llx: 0.,
                lly: 0.,
                urx: 300.,
                ury: 300.,
            },
            None,
        )
        .unwrap();
    collector
        .output_character(
            &Transform::row_major(0., 1., -1., 0., -200., 40.),
            0.6,
            0.,
            10.,
            "Python",
        )
        .unwrap();
    collector.begin_word().unwrap();
    collector
        .output_character(
            &Transform::row_major(0., 1., -1., 0., -180., 40.),
            0.6,
            0.,
            10.,
            "x = 1",
        )
        .unwrap();
    collector.end_page().unwrap();
    assert_eq!(collector.pages[0], "```python\nx = 1\n```");
}

#[test]
fn real_pdf_keeps_pages_and_code_blocks() {
    use pdf_extract::{Dictionary, Document, Object, Stream};
    let mut doc = Document::new();
    let pages_id = doc.new_object_id();
    let mut font = Dictionary::new();
    font.set("Type", "Font");
    font.set("Subtype", "Type1");
    font.set("BaseFont", "Courier");
    let font_id = doc.add_object(font);
    let mut fonts = Dictionary::new();
    fonts.set("F1", font_id);
    let mut resources = Dictionary::new();
    resources.set("Font", fonts);
    let content_id = doc.add_object(Stream::new(
        Dictionary::new(),
        b"BT /F1 10 Tf 40 200 Td (Python) Tj 0 -20 Td (x = 1) Tj ET".to_vec(),
    ));
    let mut page = Dictionary::new();
    page.set("Type", "Page");
    page.set("Parent", pages_id);
    page.set("Resources", resources);
    page.set("Contents", content_id);
    page.set("MediaBox", vec![0.into(), 0.into(), 300.into(), 300.into()]);
    let page_id = doc.add_object(page);
    let mut pages = Dictionary::new();
    pages.set("Type", "Pages");
    pages.set("Kids", vec![Object::Reference(page_id)]);
    pages.set("Count", 1);
    doc.objects.insert(pages_id, Object::Dictionary(pages));
    let mut catalog = Dictionary::new();
    catalog.set("Type", "Catalog");
    catalog.set("Pages", pages_id);
    let catalog_id = doc.add_object(catalog);
    doc.trailer.set("Root", catalog_id);
    let mut bytes = Vec::new();
    doc.save_to(&mut bytes).unwrap();
    assert_eq!(
        convert(&bytes).unwrap(),
        "## 第 1 页\n\n```python\nx = 1\n```"
    );
}
