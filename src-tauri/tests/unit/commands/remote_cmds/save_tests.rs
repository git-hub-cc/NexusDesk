use super::*;
#[test]
fn fallback_for_generic_or_unsupported_rename() {
    assert!(rename_needs_direct_write(&ssh2::Error::new(
        ssh2::ErrorCode::SFTP(8),
        "unsupported"
    )));
    assert!(rename_needs_direct_write(&ssh2::Error::new(
        ssh2::ErrorCode::Session(-33),
        "unsupported"
    )));
    assert!(rename_needs_direct_write(&ssh2::Error::new(
        ssh2::ErrorCode::SFTP(4),
        "failure"
    )));
    for code in [2, 3, 6, 7] {
        assert!(!rename_needs_direct_write(&ssh2::Error::new(
            ssh2::ErrorCode::SFTP(code),
            "failure"
        )));
    }
}
