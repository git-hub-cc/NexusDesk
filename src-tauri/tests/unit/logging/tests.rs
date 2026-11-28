use super::*;

#[test]
fn separates_sources_and_rotates_without_overwriting() {
    let root = std::env::temp_dir().join(format!(
        "nexusdesk-logs-{}-{}",
        std::process::id(),
        Local::now().timestamp_nanos_opt().unwrap()
    ));
    let output = || {
        Mutex::new(Output {
            day: String::new(),
            file: None,
            bytes: 0,
            sequence: 0,
        })
    };
    let logger = Logger {
        root: root.clone(),
        session: "test".into(),
        rust: output(),
        console: output(),
    };
    logger.write(false, "INFO", "test", "first").unwrap();
    logger
        .write(true, "ERROR", "webview", "console failure")
        .unwrap();
    logger.rust.lock().unwrap().bytes = MAX_BYTES;
    logger.write(false, "WARN", "test", "second").unwrap();
    logger.rust.lock().unwrap().day = "previous-day".into();
    logger.write(false, "INFO", "test", "third").unwrap();
    let day = root.join(Local::now().format("%Y-%m-%d").to_string());
    assert_eq!(std::fs::read_dir(&day).unwrap().count(), 4);
    assert!(
        std::fs::read_to_string(day.join("rust-test-0001.log"))
            .unwrap()
            .contains("first")
    );
    assert!(
        std::fs::read_to_string(day.join("rust-test-0002.log"))
            .unwrap()
            .contains("second")
    );
    assert!(
        std::fs::read_to_string(day.join("console-test-0001.log"))
            .unwrap()
            .contains("console failure")
    );
    std::fs::remove_dir_all(root).unwrap();
}
