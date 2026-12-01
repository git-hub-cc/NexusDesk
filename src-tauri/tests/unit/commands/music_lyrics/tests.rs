use super::*;

#[tokio::test]
async fn success_is_persisted_and_reused_without_network() {
    let directory = tempfile::tempdir().unwrap();
    let result = cached_lyrics(directory.path(), "123", || async {
        Ok((Some("[00:01]歌词".into()), Some("翻译".into())))
    })
    .await
    .unwrap();
    assert_eq!(result.as_deref(), Some("[00:01]歌词"));
    let record: serde_json::Value =
        serde_json::from_slice(&std::fs::read(directory.path().join("123.json")).unwrap()).unwrap();
    assert_eq!(record["status"], "success");
    assert_eq!(record["tlyric"], "翻译");
    assert!(record["fetchedAt"].as_u64().unwrap() > 0);
    let loaded = cached_lyrics(directory.path(), "123", || async {
        panic!("持久化记录存在时不得访问网络");
    })
    .await
    .unwrap();
    assert_eq!(result, loaded);
}

#[tokio::test]
async fn failures_are_saved_and_not_retried() {
    let directory = tempfile::tempdir().unwrap();
    assert_eq!(
        cached_lyrics(directory.path(), "456", || async { Err("timeout".into()) })
            .await
            .unwrap_err(),
        "timeout"
    );
    let record: serde_json::Value =
        serde_json::from_slice(&std::fs::read(directory.path().join("456.json")).unwrap()).unwrap();
    assert_eq!(record["status"], "failed");
    assert_eq!(record["error"], "timeout");
    assert_eq!(
        cached_lyrics(directory.path(), "456", || async {
            panic!("失败记录存在时不得重试");
        })
        .await
        .unwrap_err(),
        "timeout"
    );
}

#[tokio::test]
async fn missing_lyrics_are_saved_and_not_retried() {
    let directory = tempfile::tempdir().unwrap();
    assert_eq!(
        cached_lyrics(directory.path(), "789", || async {
            Ok((Some(" \n".into()), None))
        })
        .await
        .unwrap(),
        None
    );
    let record: serde_json::Value =
        serde_json::from_slice(&std::fs::read(directory.path().join("789.json")).unwrap()).unwrap();
    assert_eq!(record["status"], "missing");
    assert_eq!(
        cached_lyrics(directory.path(), "789", || async {
            panic!("无歌词记录存在时不得重试");
        })
        .await
        .unwrap(),
        None
    );
}

#[tokio::test]
async fn concurrent_requests_share_one_download() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let directory = tempfile::tempdir().unwrap();
    let calls = AtomicUsize::new(0);
    let request = || async {
        calls.fetch_add(1, Ordering::Relaxed);
        tokio::task::yield_now().await;
        Ok((Some("歌词".into()), None))
    };
    let (first, second) = tokio::join!(
        cached_lyrics(directory.path(), "123", request),
        cached_lyrics(directory.path(), "123", request),
    );
    assert_eq!(first.unwrap(), second.unwrap());
    assert_eq!(calls.load(Ordering::Relaxed), 1);
}

#[tokio::test]
async fn corrupt_cache_can_be_replaced() {
    let directory = tempfile::tempdir().unwrap();
    std::fs::write(directory.path().join("123.json"), b"{partial").unwrap();
    assert_eq!(
        cached_lyrics(directory.path(), "123", || async {
            Ok((Some("歌词".into()), None))
        })
        .await
        .unwrap()
        .as_deref(),
        Some("歌词")
    );
    let _: LyricRecord =
        serde_json::from_slice(&std::fs::read(directory.path().join("123.json")).unwrap()).unwrap();
}

#[tokio::test]
async fn imported_paths_and_invalid_ids_do_not_request_or_write() {
    let directory = tempfile::tempdir().unwrap();
    for id in ["", "../123", "C:/Music/song.mp3"] {
        assert_eq!(
            cached_lyrics(directory.path(), id, || async {
                panic!("非网易云编号不得访问网络");
            })
            .await
            .unwrap(),
            None
        );
    }
    assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 0);
}

#[test]
fn api_errors_are_not_mistaken_for_missing_lyrics() {
    assert!(parse_response(serde_json::json!({"code": 503})).is_err());
    assert!(parse_response(serde_json::json!({"message": "invalid"})).is_err());
    assert_eq!(
        parse_response(serde_json::json!({"code": 200, "nolyric": true})).unwrap(),
        (None, None)
    );
}
