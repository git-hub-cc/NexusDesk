use super::*;

fn fixture_file(root: &Path, relative: &str, content: &str) -> PathBuf {
    let path = root.join(relative);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, content).unwrap();
    path
}

fn zip_text(zip: &mut zip::ZipArchive<File>, name: &str) -> String {
    let mut text = String::new();
    zip.by_name(name).unwrap().read_to_string(&mut text).unwrap();
    text
}

#[test]
fn request_summaries_preserve_result_ids_and_compressed_body_metadata() {
    let message = "POST /responses\r\ncontent-type: application/json\r\n\r\n[正文已按 Content-Encoding 解压显示；转发保留原始字节]\r\n{\"client_metadata\":{\"session_id\":\"s1\"},\"model\":\"m1\",\"input\":[{\"role\":\"user\"},{\"type\":\"custom_tool_call_output\",\"call_id\":\"c1\"}]}\n[已降级]";
    let summary = request_summary(message);
    assert_eq!(summary["sessionId"], "s1");
    assert_eq!(summary["inputTypes"]["user"], 1);
    assert_eq!(summary["resultCallIds"], json!(["c1"]));
    assert_eq!(request_summary("not json")["parsed"], false);
}

#[test]
fn response_summaries_deduplicate_calls_and_preserve_argument_hashes() {
    let argument = "const path = 'docs/[...id].astro';\ntext('中文');";
    let call = json!({"type":"custom_tool_call","call_id":"c1","name":"exec","input":argument});
    let message = format!(
        "200 OK\r\ncontent-type: text/event-stream\r\n\r\ndata: {}\n\ndata: {}\n\n",
        json!({"type":"response.output_item.done","item":call}),
        json!({"type":"response.completed","response":{"id":"r1","output":[call]}}),
    );
    let summary = response_summary(&message);
    assert_eq!(summary["responseId"], "r1");
    assert_eq!(summary["calls"].as_array().unwrap().len(), 1);
    assert_eq!(summary["calls"][0]["argumentHash"], blake3::hash(argument.as_bytes()).to_hex().to_string());
    assert_eq!(summary["eventTypes"]["response.completed"], 1);
    let multiline = format!("data: {{\"type\":\"response.output_item.done\",\r\ndata: \"item\":{call}}}\r\n\r\n");
    assert_eq!(response_summary(&multiline)["calls"][0]["callId"], "c1");
}

#[test]
fn session_matching_uses_structured_call_ids_and_keeps_older_explicit_sessions() {
    let root = tempfile::tempdir().unwrap();
    let actual = fixture_file(root.path(), "actual.jsonl", "{\"payload\":{\"type\":\"custom_tool_call_output\",\"call_id\":\"c1\"}}\n");
    let decoy = fixture_file(root.path(), "decoy.jsonl", "{\"payload\":{\"text\":\"call_id c1\"}}\n");
    let historical = fixture_file(root.path(), "rollout-session-a.jsonl", "{}\n");
    let ids = HashSet::from(["session-a".into()]);
    let calls = HashSet::from(["c1".into()]);
    assert!(session_matches(&actual, &ids, &calls, 0).unwrap());
    assert!(!session_matches(&decoy, &ids, &calls, 0).unwrap());
    assert!(session_matches(&historical, &ids, &calls, i64::MAX).unwrap());
}

#[test]
fn bundle_includes_evicted_requests_full_matching_sessions_and_application_logs() {
    let root = tempfile::tempdir().unwrap();
    let journal = root.path().join("journal");
    for index in 0..16 {
        fixture_file(&journal, &format!("requests/{index}.json"), &json!({
            "requestSummary":{"sessionId":null},
            "responseSummary":{"calls":[{"callId":"c-from-evicted-request"}]},
            "responseMessage":"完整响应",
        }).to_string());
    }
    fixture_file(&journal, "events.jsonl", "{\"event\":\"stream.waiting\"}\n");
    let home = root.path().join("codex");
    let session = "{\"timestamp\":\"2026-11-30T16:10:33Z\",\"payload\":{\"type\":\"custom_tool_call_output\",\"call_id\":\"c-from-evicted-request\",\"output\":\"Script completed\\nWall time 0.2 seconds\"}}\n";
    fixture_file(&home, "sessions/2026/12/01/rollout.jsonl", session);
    fixture_file(&home, "sessions/2026/12/01/unrelated.jsonl", "{\"payload\":{\"call_id\":\"unrelated\"}}\n");
    fixture_file(&home, "log/codex-tui.log", "tool execution finished\n");
    fixture_file(&home, "auth.json", "must not export");
    fixture_file(&home, "config.toml", "must not export");
    let app = fixture_file(root.path(), "application/rust-current.log", "terminal output acknowledgement stalled\n");
    let target = fixture_file(root.path(), "logs.zip", "previous export");
    let result = write_bundle(&target, ExportContext {
        started_at: None, session_ids: vec![], call_ids: vec![],
        request_report: "# 请求摘要".into(),
        request_report_warnings: vec!["请求 2 正文不可用".into()],
        correlations: json!([{"requestId":1,"continuationRequestId":2}]),
    }, ExportSources {
        directory: journal, started_at: 0, app_logs: vec![app], homes: vec![home], lost_records: 0,
    }).unwrap();
    assert_eq!(result.session_count, 1);
    assert_eq!(result.warnings, ["请求 2 正文不可用"]);
    let mut zip = zip::ZipArchive::new(File::open(target).unwrap()).unwrap();
    assert_eq!(zip.len(), result.file_count);
    assert!(zip.by_name("proxy/requests/0.json").is_ok());
    assert!(zip.by_name("proxy/requests/15.json").is_ok());
    assert_eq!(zip_text(&mut zip, "codex-0/sessions/2026/12/01/rollout.jsonl"), session);
    assert!(zip.by_name("codex-0/sessions/2026/12/01/unrelated.jsonl").is_err());
    assert!(zip.by_name("codex-0/auth.json").is_err());
    assert!(zip.by_name("codex-0/config.toml").is_err());
    assert!(zip_text(&mut zip, "application/rust-current.log").contains("stalled"));
    let manifest: Value = serde_json::from_str(&zip_text(&mut zip, "manifest.json")).unwrap();
    assert_eq!(manifest["lostRecords"], 0);
    assert_eq!(manifest["warnings"], json!(["请求 2 正文不可用"]));
}

#[test]
fn missing_sources_and_dropped_diagnostics_are_explicit_in_the_manifest() {
    let root = tempfile::tempdir().unwrap();
    let journal = root.path().join("journal");
    fixture_file(&journal, "events.jsonl", "{}\n");
    let target = root.path().join("logs.zip");
    let result = write_bundle(&target, ExportContext {
        started_at: None, session_ids: vec![], call_ids: vec![],
        request_report: String::new(), request_report_warnings: Vec::new(), correlations: json!([]),
    }, ExportSources {
        directory: journal, started_at: 0, app_logs: vec![root.path().join("missing.log")],
        homes: vec![root.path().join("missing-home")], lost_records: 3,
    }).unwrap();
    assert!(result.warnings.iter().any(|warning| warning.contains("missing.log")));
    assert!(result.warnings.iter().any(|warning| warning.contains("未找到匹配")));
    assert!(result.warnings.iter().any(|warning| warning.contains("3 条")));
    let mut zip = zip::ZipArchive::new(File::open(target).unwrap()).unwrap();
    let manifest: Value = serde_json::from_str(&zip_text(&mut zip, "manifest.json")).unwrap();
    assert_eq!(manifest["lostRecords"], 3);
    assert_eq!(manifest["warnings"].as_array().unwrap().len(), result.warnings.len());
}
