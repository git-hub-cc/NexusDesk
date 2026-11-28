use super::*;
#[test]
fn file_drop_encodes_unicode_multiple_paths_and_header() {
    let paths = vec![
        "C:\\notes\\one.md".to_string(),
        "C:\\notes\\\u{4e8c}.md".to_string(),
    ];
    let bytes = encode_file_drop(&paths).unwrap();
    assert_eq!(&bytes[..4], &20u32.to_le_bytes());
    assert_eq!(&bytes[16..20], &1u32.to_le_bytes());
    let units: Vec<u16> = bytes[20..]
        .chunks_exact(2)
        .map(|b| u16::from_le_bytes([b[0], b[1]]))
        .collect();
    assert_eq!(
        String::from_utf16(&units).unwrap(),
        format!("{}\0{}\0\0", paths[0], paths[1])
    );
    assert!(encode_file_drop(&["bad\0path".into()]).is_err());
}
