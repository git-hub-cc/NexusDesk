use super::*;

#[test]
fn resolves_options_and_popup_pages_within_extension_origin() {
    let id = "a".repeat(32);
    let manifest = serde_json::json!({
        "options_ui": { "page": "settings/index.html?tab=general#theme" },
        "options_page": "legacy.html",
        "action": { "default_popup": "popup.html" }
    });
    let (options, popup) = manifest_pages(&id, &manifest);
    assert_eq!(
        options.unwrap(),
        format!("chrome-extension://{id}/settings/index.html?tab=general#theme")
    );
    assert_eq!(
        popup.unwrap(),
        format!("chrome-extension://{id}/popup.html")
    );
    let legacy = serde_json::json!({ "options_page": "options.html", "browser_action": { "default_popup": "/popup.html" } });
    assert!(manifest_pages(&id, &legacy).0.is_some());
    assert!(manifest_pages(&id, &legacy).1.is_some());
    assert_eq!(manifest_pages(&id, &serde_json::json!({})), (None, None));
    for page in [
        "",
        "https://example.com/options.html",
        "//example.com/options.html",
        "javascript:alert(1)",
    ] {
        assert!(extension_page(&id, page).is_none());
    }
    assert!(extension_page("invalid", "options.html").is_none());
}

#[test]
fn discovers_pages_for_new_and_existing_installations() {
    let root = std::env::temp_dir().join(format!(
        "nexusdesk-extension-pages-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap()
    ));
    let directory = root.join("browser-extensions/package/unpacked");
    std::fs::create_dir_all(&directory).unwrap();
    std::fs::write(
        directory.join("manifest.json"),
        br#"{"options_page":"options.html"}"#,
    )
    .unwrap();
    let id = "a".repeat(32);
    let make_item = || super::super::BrowserExtensionInfo {
        id: id.clone(),
        name: "Test".into(),
        enabled: true,
        removable: true,
        options_url: None,
        popup_url: None,
    };
    std::fs::write(directory.parent().unwrap().join("extension-id"), &id).unwrap();
    let mut items = vec![make_item()];
    add_pages(&root, &mut items);
    assert_eq!(
        items[0].options_url.as_deref(),
        Some(format!("chrome-extension://{id}/options.html").as_str())
    );
    std::fs::remove_file(directory.parent().unwrap().join("extension-id")).unwrap();
    let profile = root.join("browser/web/EBWebView/Default");
    std::fs::create_dir_all(&profile).unwrap();
    let preferences = serde_json::json!({ "extensions": { "settings": { (id.clone()): { "path": directory } } } });
    std::fs::write(profile.join("Secure Preferences"), preferences.to_string()).unwrap();
    let mut legacy = vec![make_item()];
    add_pages(&root, &mut legacy);
    assert_eq!(legacy[0].options_url, items[0].options_url);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn crx_headers_and_invalid_lengths() {
    for version in [2u32, 3] {
        let mut bytes = b"Cr24".to_vec();
        bytes.extend(version.to_le_bytes());
        bytes.extend(4u32.to_le_bytes());
        if version == 2 {
            bytes.extend(2u32.to_le_bytes());
        }
        bytes.extend(vec![0; if version == 2 { 6 } else { 4 }]);
        bytes.extend(b"PK\x03\x04payload");
        assert_eq!(zip_payload(&bytes).unwrap(), b"PK\x03\x04payload");
        assert!(zip_payload(&bytes[..12]).is_err());
    }
    assert!(zip_payload(b"<html>not a crx</html>").is_err());
    assert!(zip_payload(b"Cr24\x03\0\0\0\xff\xff\xff\xff").is_err());
}

#[test]
fn resolves_store_links_and_rejects_invalid_sources() {
    let id = "a".repeat(32);
    let direct = download_url(&id).unwrap();
    assert_eq!(
        direct,
        download_url(&format!(
            "https://chromewebstore.google.com/detail/test/{id}"
        ))
        .unwrap()
    );
    assert_eq!(
        download_url("https://example.com/test.crx")
            .unwrap()
            .host_str(),
        Some("example.com")
    );
    assert!(download_url("http://example.com/test.crx").is_err());
    assert!(download_url("https://chromewebstore.google.com/detail/bad").is_err());
    let edge = download_url(&format!(
        "https://microsoftedge.microsoft.com/addons/detail/test/{id}"
    ))
    .unwrap();
    assert_eq!(edge.host_str(), Some("edge.microsoft.com"));
    assert_eq!(edge.path(), "/extensionwebstorebase/v1/crx");
    assert!(
        edge.query_pairs().any(|(key, value)| key == "x"
            && value == format!("id={id}&installsource=ondemand&uc"))
    );
    assert!(download_url("https://microsoftedge.microsoft.com/addons/detail/test/bad").is_err());
    assert!(
        download_url("https://microsoftedge.microsoft.com/addons/Microsoft-Edge-Extensions-Home")
            .is_err()
    );
}

#[test]
fn upgrades_edge_cdn_redirects_and_preserves_signatures() {
    let current =
        reqwest::Url::parse("https://edge.microsoft.com/extensionwebstorebase/v1/crx").unwrap();
    let location = "http://msedgeextensions.f.tlu.dl.delivery.mp.microsoft.com/filestreamingservice/files/test?P1=123&P4=a%2bb%2fc%3d%3d";
    let target = redirect_url(&current, location).unwrap();
    assert_eq!(
        target.as_str(),
        location.replacen(
            "http://msedgeextensions.f.tlu.",
            "https://msedgeextensions.sf.tlu.",
            1
        )
    );
    assert_eq!(
        redirect_url(&current, "/next").unwrap().as_str(),
        "https://edge.microsoft.com/next"
    );
    assert!(redirect_url(&current, "http://example.com/file.crx").is_err());
    assert!(
        redirect_url(
            &current,
            "http://msedgeextensions.f.tlu.dl.delivery.mp.microsoft.com.evil.test/file.crx"
        )
        .is_err()
    );
    assert!(redirect_url(&current, "file:///test.crx").is_err());
}

#[test]
fn extracts_manifest_and_rejects_parent_paths() {
    fn package(name: &str, content: &[u8]) -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        writer
            .start_file(name, zip::write::SimpleFileOptions::default())
            .unwrap();
        writer.write_all(content).unwrap();
        let archive = writer.finish().unwrap().into_inner();
        let mut bytes = b"Cr24\x03\0\0\0\0\0\0\0".to_vec();
        bytes.extend(archive);
        bytes
    }
    let root = std::env::temp_dir().join(format!(
        "nexusdesk-extension-test-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap()
    ));
    std::fs::create_dir(&root).unwrap();
    let manifest = br#"{"manifest_version":3,"name":"Test","version":"1.0"}"#;
    extract(&package("manifest.json", manifest), &root).unwrap();
    assert_eq!(std::fs::read(root.join("manifest.json")).unwrap(), manifest);
    assert!(extract(&package("../outside.json", b"bad"), &root).is_err());
    assert!(!root.parent().unwrap().join("outside.json").exists());
    assert!(extract(&package("manifest.json", manifest), &root).is_err());
    std::fs::remove_dir_all(root).unwrap();
}
