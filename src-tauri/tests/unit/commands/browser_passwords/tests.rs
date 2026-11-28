use super::*;
#[test]
fn csv_handles_chrome_exports() {
    let rows = csv_rows("\u{feff}name,url,username,password,note\r\nsite,https://example.com,alice,\"a,b\"\"c\",\"line1\nline2\"\r\n").unwrap();
    assert_eq!(rows[1][3], "a,b\"c");
    assert_eq!(rows[1][4], "line1\nline2");
    assert!(csv_rows("a,\"broken").is_err());
}
#[test]
fn matches_exact_origin_only() {
    assert_eq!(
        origin("https://accounts.google.com/v3/signin/challenge/pwd"),
        origin("https://accounts.google.com/v3/signin/identifier?flowName=GlifWebSignIn")
    );
    assert_eq!(
        origin("https://example.com/login"),
        origin("https://example.com/other")
    );
    assert_ne!(
        origin("https://example.com"),
        origin("https://sub.example.com")
    );
    assert_ne!(origin("https://example.com"), origin("http://example.com"));
    assert!(origin("https://user:pass@example.com").is_none());
    assert!(origin("file:///test").is_none());
}
#[cfg(windows)]
#[test]
fn encrypted_roundtrip() {
    let bytes = b"secret";
    let encrypted = crypt(bytes, false).unwrap();
    assert_ne!(encrypted, bytes);
    assert_eq!(crypt(&encrypted, true).unwrap(), bytes);
}
