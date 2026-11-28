use super::stream_delta;
#[test]
fn parses_responses_delta() {
    let payload = serde_json::json!({"delta": "hello"});
    assert_eq!(
        stream_delta(&payload, "responses").as_deref(),
        Some("hello")
    );
}
#[test]
fn parses_chat_delta() {
    let payload = serde_json::json!({"choices": [{"delta": {"content": "hello"}}]});
    assert_eq!(stream_delta(&payload, "chat").as_deref(), Some("hello"));
}
