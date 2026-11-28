use super::*;
use std::io::Write;

fn archive(files: &[(&str, &[u8])]) -> Vec<u8> {
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (path, bytes) in files {
        zip.start_file(*path, zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(bytes).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

#[test]
fn word_preserves_bookmarks_tables_links_headings_and_images() {
    let xml = r#"<w:document xmlns:w="word" xmlns:r="rels" xmlns:a="drawing"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:bookmarkStart w:name="位置"/><w:r><w:t>中文标题</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>A|B</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>0</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:hyperlink r:id="link"><w:r><w:t>网址</w:t></w:r></w:hyperlink><w:r><a:blip r:embed="image"/></w:r></w:p></w:body></w:document>"#;
    let rels = r#"<Relationships><Relationship Id="image" Target="media/图片%20(1).png" Type="image"/><Relationship Id="link" Target="https://example.com" TargetMode="External" Type="hyperlink"/></Relationships>"#;
    let mut input = OfficeArchive::new(archive(&[
        ("word/document.xml", xml.as_bytes()),
        ("word/_rels/document.xml.rels", rels.as_bytes()),
        ("word/media/图片 (1).png", &[1, 2, 3]),
    ]))
    .unwrap();
    let content = docx(&mut input).unwrap();
    assert!(content.contains("# <a id=\"位置\"></a>中文标题"));
    assert!(content.contains("| A&#124;B | 0 |"));
    assert!(content.contains("[网址](https://example.com)"));
    assert!(content.contains("![图片](nexus-asset:"));
    assert_eq!(input.assets.len(), 1);
}

#[test]
fn presentation_follows_relationship_order_and_keeps_image_only_slides() {
    let presentation = r#"<p:presentation xmlns:p="presentation" xmlns:r="rels"><p:sldIdLst><p:sldId id="256" r:id="second"/><p:sldId id="257" r:id="first"/></p:sldIdLst></p:presentation>"#;
    let rels = r#"<Relationships><Relationship Id="first" Target="slides/slide1.xml"/><Relationship Id="second" Target="slides/slide2.xml"/></Relationships>"#;
    let slide1 = r#"<p:sld xmlns:p="presentation" xmlns:a="drawing"><a:p><a:r><a:t>第二页</a:t></a:r></a:p></p:sld>"#;
    let slide2 = r#"<p:sld xmlns:p="presentation"/>"#;
    let assets = r#"<Relationships><Relationship Id="image" Target="../media/image.png" Type="image"/></Relationships>"#;
    let mut input = OfficeArchive::new(archive(&[
        ("ppt/presentation.xml", presentation.as_bytes()),
        ("ppt/_rels/presentation.xml.rels", rels.as_bytes()),
        ("ppt/slides/slide1.xml", slide1.as_bytes()),
        ("ppt/slides/slide2.xml", slide2.as_bytes()),
        ("ppt/slides/_rels/slide2.xml.rels", assets.as_bytes()),
        ("ppt/media/image.png", &[1, 2, 3]),
    ]))
    .unwrap();
    let content = pptx(&mut input).unwrap();
    assert!(content.starts_with("## 第 1 页\n\n![image.png]"));
    assert!(content.contains("## 第 2 页\n\n- 第二页"));
    assert_eq!(input.assets.len(), 1);
}

#[tokio::test]
async fn conversion_saves_assets_and_never_overwrites_existing_output() {
    let directory = tempfile::tempdir().unwrap();
    let source = directory.path().join("中文.csv");
    std::fs::write(&source, "名称,数量\r\n中文,0\r\n\"多行\n内容\",false").unwrap();
    std::fs::write(source.with_extension("md"), "existing").unwrap();
    let result = convert_document_to_markdown(source.to_string_lossy().into_owned())
        .await
        .unwrap();
    assert!(result.path.ends_with("中文 (1).md"));
    assert!(result.content.contains("| 中文 | 0 |"));
    assert!(result.content.contains("多行<br>内容"));
    assert_eq!(
        std::fs::read_to_string(source.with_extension("md")).unwrap(),
        "existing"
    );
    assert_eq!(
        std::fs::read_to_string(&result.path).unwrap(),
        result.content
    );
    std::fs::write(&source, "").unwrap();
    assert!(
        convert_document_to_markdown(source.to_string_lossy().into_owned())
            .await
            .is_err()
    );
}

#[test]
fn malformed_archives_and_missing_attachments_fail_without_silent_loss() {
    assert!(OfficeArchive::new(vec![1, 2, 3]).is_err());
    let mut input = OfficeArchive::new(archive(&[])).unwrap();
    assert!(docx(&mut input).is_err());
    assert!(
        input
            .asset(&Relationship {
                path: "missing.png".into(),
                external: false,
                kind: "image".into()
            })
            .is_err()
    );
}

#[test]
fn legacy_compressed_attachments_are_unwrapped_and_deduplicated() {
    let mut compound = cfb::CompoundFile::create(Cursor::new(Vec::new())).unwrap();
    let content = b"attachment data";
    let mut native = vec![0, 0, 0, 0, 2, 0];
    native.extend_from_slice(b"notes.txt\0C:\\notes.txt\0");
    native.extend_from_slice(&0u32.to_le_bytes());
    native.extend_from_slice(&1u32.to_le_bytes());
    native.push(0);
    native.extend_from_slice(&(content.len() as u32).to_le_bytes());
    native.extend_from_slice(content);
    compound
        .create_stream("/\u{1}Ole10Native")
        .unwrap()
        .write_all(&native)
        .unwrap();
    let payload = compound.into_inner().into_inner();
    let mut compressor =
        flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
    compressor.write_all(&payload).unwrap();
    let compressed = compressor.finish().unwrap();
    let mut record = Vec::new();
    record.extend_from_slice(&16u16.to_le_bytes());
    record.extend_from_slice(&4113u16.to_le_bytes());
    record.extend_from_slice(&((compressed.len() + 4) as u32).to_le_bytes());
    record.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    record.extend_from_slice(&compressed);
    let mut repeated = record.clone();
    repeated.extend_from_slice(&record);
    let mut assets = BTreeMap::new();
    scan_ppt_records(&repeated, 0, &mut assets).unwrap();
    assert_eq!(assets.len(), 1);
    let (name, bytes) = assets.values().next().unwrap();
    assert_eq!(name, "notes.txt");
    assert_eq!(bytes, content);
    let mut truncated = BTreeMap::new();
    assert!(scan_ppt_records(&record[..record.len() - 1], 0, &mut truncated).is_err());
}
