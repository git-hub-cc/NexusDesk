use nexusdesk_lib::core::sandbox::*;

mod tests {
    use super::*;

    #[test]
    fn links_write_through_and_refresh_without_deleting_sources() {
        let root = std::env::temp_dir().join(format!(
            "nexusdesk-sandbox-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let a = root.join("a/same");
        let b = root.join("b/same");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        std::fs::write(a.join("note.md"), "original").unwrap();
        let sources = vec![
            a.to_string_lossy().into_owned(),
            b.to_string_lossy().into_owned(),
        ];
        let sandbox = prepare(&root.join("mirrors"), &root, "../分类", &sources).unwrap();
        let links: Vec<_> = std::fs::read_dir(&sandbox)
            .unwrap()
            .map(|e| e.unwrap().path())
            .filter(|p| p.file_name().unwrap() != ".nexusdesk-links.json")
            .collect();
        assert_eq!(links.len(), 2);
        let link = links.iter().find(|p| p.join("note.md").exists()).unwrap();
        std::fs::write(link.join("note.md"), "changed").unwrap();
        assert_eq!(
            std::fs::read_to_string(a.join("note.md")).unwrap(),
            "changed"
        );
        std::fs::write(sandbox.join("user-file"), "keep").unwrap();
        prepare(&root.join("mirrors"), &root, "../分类", &[]).unwrap();
        assert!(links.iter().all(|p| std::fs::symlink_metadata(p).is_err()));
        assert!(a.join("note.md").exists());
        assert_eq!(
            std::fs::read_to_string(sandbox.join("user-file")).unwrap(),
            "keep"
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}
