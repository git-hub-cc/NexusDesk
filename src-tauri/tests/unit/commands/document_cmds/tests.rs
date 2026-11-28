use super::*;

#[test]
fn scoop_installations_resolve_real_executables() {
    // 覆盖用户、全局和自定义根目录，不改变进程环境。
    let directory = ConversionDirectory::create().unwrap();
    for root in ["Users/test/scoop", "ProgramData/scoop", "custom scoop"] {
        let root = directory.0.join(root);
        let paths = scoop_libreoffice_paths(&root);
        assert_eq!(
            paths[0],
            root.join("apps/libreoffice/current/LibreOffice/program/soffice.com")
        );
        assert_eq!(
            paths[1],
            root.join("apps/libreoffice/current/LibreOffice/program/soffice.exe")
        );
        assert_eq!(
            paths[2],
            root.join("apps/libreoffice/current/program/soffice.com")
        );
        assert_eq!(
            paths[3],
            root.join("apps/libreoffice/current/program/soffice.exe")
        );
        std::fs::create_dir_all(paths[2].parent().unwrap()).unwrap();
        std::fs::write(&paths[3], b"test").unwrap();
        assert_eq!(paths.iter().find(|path| path.is_file()), Some(&paths[3]));
        std::fs::write(&paths[2], b"test").unwrap();
        assert_eq!(paths.iter().find(|path| path.is_file()), Some(&paths[2]));
        std::fs::create_dir_all(paths[0].parent().unwrap()).unwrap();
        // 仅安装 EXE 时也应可用；两者都存在时优先使用 COM。
        std::fs::write(&paths[1], b"test").unwrap();
        assert_eq!(paths.iter().find(|path| path.is_file()), Some(&paths[1]));
        std::fs::write(&paths[0], b"test").unwrap();
        assert_eq!(paths.iter().find(|path| path.is_file()), Some(&paths[0]));
    }
}

#[test]
fn legacy_formats_use_matching_ooxml_filters() {
    assert_eq!(
        target_format("doc").unwrap(),
        ("docx", "docx:Office Open XML Text")
    );
    assert_eq!(
        target_format("ppt").unwrap(),
        ("pptx", "pptx:Impress MS PowerPoint 2007 XML")
    );
    assert!(target_format("../doc").is_err());
    assert!(target_format("docx").is_err());
    assert_eq!(
        target_format("xls").unwrap(),
        ("xlsx", "xlsx:Calc MS Excel 2007 XML")
    );
}

#[tokio::test]
async fn cancelled_preview_leaves_queue_without_starting_conversion() {
    let permit = PREVIEW_CONVERSION.acquire().await.unwrap();
    let waiting = tokio::spawn(wait_for_preview("cancel-test".into()));
    loop {
        if PREVIEW_QUEUE.lock().unwrap().contains_key("cancel-test") {
            break;
        }
        tokio::task::yield_now().await;
    }
    cancel_document_preview("cancel-test".into());
    let result = tokio::time::timeout(Duration::from_secs(1), waiting)
        .await
        .unwrap()
        .unwrap();
    assert!(result.is_err());
    assert!(!PREVIEW_QUEUE.lock().unwrap().contains_key("cancel-test"));
    drop(permit);
    assert!(wait_for_preview("next-test".into()).await.is_ok());
}

#[test]
fn conversion_directories_are_isolated_and_cleaned_on_error() {
    let first = ConversionDirectory::create().unwrap();
    let second = ConversionDirectory::create().unwrap();
    assert_ne!(first.0, second.0);
    let path = first.0.clone();
    let result: Result<(), ()> = (|| {
        let directory = first;
        std::fs::write(directory.0.join("document.doc"), b"test").unwrap();
        Err(())
    })();
    assert!(result.is_err());
    assert!(!path.exists());
    assert!(second.0.is_dir());
}

#[tokio::test]
#[ignore = "需要本机安装 LibreOffice"]
async fn libreoffice_converts_legacy_documents_through_modern_formats() {
    let executable = find_libreoffice().unwrap();
    let fixtures = [
        (
            "fodt",
            "doc",
            "doc:MS Word 97",
            "text",
            "<office:text><text:p>Word preview 测试</text:p></office:text>",
        ),
        (
            "fodp",
            "ppt",
            "ppt:MS PowerPoint 97",
            "presentation",
            "<office:presentation><draw:page draw:name=\"Slide 1\"><draw:frame svg:width=\"10cm\" svg:height=\"3cm\" svg:x=\"1cm\" svg:y=\"1cm\"><draw:text-box><text:p>Slide preview 测试</text:p></draw:text-box></draw:frame></draw:page></office:presentation>",
        ),
        (
            "fods",
            "xls",
            "xls:MS Excel 97",
            "spreadsheet",
            "<office:spreadsheet><table:table table:name=\"工作表一\"><table:table-row><table:table-cell office:value-type=\"string\"><text:p>Excel preview 测试</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet>",
        ),
    ];
    for (flat, legacy, legacy_filter, kind, body) in fixtures {
        let source = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"
xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"
xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"
xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
office:version="1.2" office:mimetype="application/vnd.oasis.opendocument.{kind}">
<office:body>{body}</office:body></office:document>"#
        );
        let old = convert_office(
            source.into_bytes(),
            flat,
            legacy,
            legacy_filter,
            &executable,
        )
        .await
        .unwrap();
        assert!(old.starts_with(&[0xd0, 0xcf]), "{legacy} 应为旧版 OLE 文件");
        let (modern, filter) = target_format(legacy).unwrap();
        let converted = convert_office(old, legacy, modern, filter, &executable)
            .await
            .unwrap();
        assert!(converted.starts_with(b"PK"), "{modern} 应为 OOXML 文件");
        if modern != "xlsx" {
            let filter = if modern == "docx" {
                "pdf:writer_pdf_Export"
            } else {
                "pdf:impress_pdf_Export"
            };
            let pdf = convert_office(converted, modern, "pdf", filter, &executable)
                .await
                .unwrap();
            assert!(pdf.starts_with(b"%PDF-"));
        }
    }
}
