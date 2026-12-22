use nexusdesk_lib::core::fs::read_markdown_file;

mod read_file_tests {
    use super::read_markdown_file;

    #[test]
    fn accepts_utf8_character_split_at_header_boundary() {
        let path = std::env::temp_dir().join(format!(
            "nexusdesk-read-boundary-{}-{}.txt",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let mut bytes = vec![b'a'; 8191];
        bytes.extend_from_slice("中".as_bytes());
        std::fs::write(&path, &bytes).unwrap();
        assert_eq!(
            read_markdown_file(&path).unwrap(),
            String::from_utf8(bytes).unwrap()
        );
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn rejects_invalid_utf8_in_header() {
        let path = std::env::temp_dir().join(format!(
            "nexusdesk-read-invalid-{}-{}.bin",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::write(&path, [b'a', 0xff]).unwrap();
        assert!(read_markdown_file(&path).is_err());
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn reads_utf16le_text_with_bom() {
        let path = std::env::temp_dir().join(format!(
            "nexusdesk-read-utf16le-{}-{}.txt",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let mut bytes = vec![0xff, 0xfe];
        for unit in "hello 中文".encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        std::fs::write(&path, bytes).unwrap();
        assert_eq!(read_markdown_file(&path).unwrap(), "hello 中文");
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn rejects_text_file_over_size_limit() {
        let path = std::env::temp_dir().join(format!(
            "nexusdesk-read-large-{}-{}.txt",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let file = std::fs::File::create(&path).unwrap();
        file.set_len(100 * 1024 * 1024 + 1).unwrap();
        assert!(read_markdown_file(&path).is_err());
        std::fs::remove_file(path).unwrap();
    }
}
