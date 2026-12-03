use super::codex_proxy::CodexProxyRequest;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicU64, AtomicUsize, Ordering},
        mpsc::{self, SyncSender},
    },
    time::{Duration, Instant},
};

static JOURNAL: OnceLock<Journal> = OnceLock::new();
static JOURNAL_FAILURE: Mutex<Option<(Instant, String)>> = Mutex::new(None);
static LOST_RECORDS: AtomicU64 = AtomicU64::new(0);
static QUEUED_CAPTURE_BYTES: AtomicUsize = AtomicUsize::new(0);
const MAX_QUEUED_CAPTURE_BYTES: usize = 64 * 1024 * 1024;

struct CaptureReservation(usize);

impl Drop for CaptureReservation {
    fn drop(&mut self) {
        QUEUED_CAPTURE_BYTES.fetch_sub(self.0, Ordering::Relaxed);
    }
}

struct Journal {
    directory: PathBuf,
    started_at: i64,
    sender: SyncSender<Job>,
}

enum Job {
    Event(Value),
    Capture(
        CodexProxyRequest,
        Arc<String>,
        &'static str,
        Option<Box<dyn FnOnce(bool) + Send>>,
        CaptureReservation,
    ),
    Flush(mpsc::Sender<()>),
}

fn journal() -> Result<&'static Journal, String> {
    if let Some(journal) = JOURNAL.get() {
        return Ok(journal);
    }
    let mut failure = JOURNAL_FAILURE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((_, error)) = failure
        .as_ref()
        .filter(|(at, _)| at.elapsed() < Duration::from_secs(5))
    {
        return Err(error.clone());
    }
    if JOURNAL.get().is_none() {
        match open_journal() {
            Ok(journal) => {
                JOURNAL.get_or_init(|| journal);
            }
            Err(error) => {
                *failure = Some((Instant::now(), error.clone()));
                return Err(error);
            }
        }
    }
    *failure = None;
    Ok(JOURNAL.get().unwrap())
}

fn open_journal() -> Result<Journal, String> {
    let started_at = chrono::Utc::now().timestamp_millis();
    let directory = dirs::home_dir()
        .ok_or("找不到用户目录")?
        .join(".nexus/logs/codex")
        .join(format!("{started_at}-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(directory.join("requests")).map_err(|e| e.to_string())?;
    let mut events = OpenOptions::new()
        .create(true)
        .append(true)
        .open(directory.join("events.jsonl"))
        .map_err(|e| e.to_string())?;
    let (sender, receiver) = mpsc::sync_channel(64);
    let root = directory.clone();
    std::thread::Builder::new()
        .name("codex-diagnostics".into())
        .spawn(move || {
            for job in receiver {
                let result = match job {
                    Job::Event(value) => append_json(&mut events, &value),
                    Job::Capture(record, request_message, kind, saved, reservation) => {
                        let result =
                            write_capture(&root, &mut events, record, &request_message, kind);
                        drop(reservation);
                        if let Some(saved) = saved {
                            saved(result.is_ok());
                        }
                        result
                    }
                    Job::Flush(reply) => {
                        let result = events.flush();
                        let _ = reply.send(());
                        result
                    }
                };
                if let Err(error) = result {
                    LOST_RECORDS.fetch_add(1, Ordering::Relaxed);
                    log::error!(target: "codex", "diagnostic write failed: {error}");
                }
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(Journal {
        directory,
        started_at,
        sender,
    })
}

fn enqueue(job: Job) -> bool {
    if cfg!(test) {
        return false;
    }
    // 诊断写盘不阻塞代理转发；队列满或写入失败时在导出清单中明确记录。
    let result =
        journal().and_then(|journal| journal.sender.try_send(job).map_err(|e| e.to_string()));
    if let Err(error) = result {
        let lost = LOST_RECORDS.fetch_add(1, Ordering::Relaxed) + 1;
        if lost == 1 || lost.is_multiple_of(100) {
            log::error!(target: "codex", "diagnostic enqueue failed lost_records={lost}: {error}");
        }
        return false;
    }
    true
}

pub(super) fn event(kind: &str, details: Value) {
    enqueue(Job::Event(json!({
        "timestamp": chrono::Utc::now().to_rfc3339(),
        "event": kind,
        "pid": std::process::id(),
        "details": details,
    })));
}

pub(super) fn capture(
    record: &CodexProxyRequest,
    request_message: Arc<String>,
    kind: &'static str,
    saved: Option<Box<dyn FnOnce(bool) + Send>>,
) -> bool {
    let bytes = record.body_bytes();
    if QUEUED_CAPTURE_BYTES
        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |current| {
            current
                .checked_add(bytes)
                .filter(|total| *total <= MAX_QUEUED_CAPTURE_BYTES)
        })
        .is_err()
    {
        LOST_RECORDS.fetch_add(1, Ordering::Relaxed);
        return false;
    }
    enqueue(Job::Capture(
        record.clone(),
        request_message,
        kind,
        saved,
        CaptureReservation(bytes),
    ))
}

fn append_json(writer: &mut impl Write, value: &Value) -> std::io::Result<()> {
    serde_json::to_writer(&mut *writer, value)?;
    writer.write_all(b"\n")?;
    writer.flush()
}

fn message_body(message: &str) -> &str {
    let first = message.lines().next().unwrap_or("");
    let http = first.starts_with("HTTP/")
        || first.split_whitespace().next().is_some_and(|part| {
            (part.len() == 3 && part.bytes().all(|byte| byte.is_ascii_digit()))
                || matches!(
                    part,
                    "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS"
                )
        });
    let body = if http {
        message
            .split_once("\r\n\r\n")
            .or_else(|| message.split_once("\n\n"))
            .map_or(message, |(_, body)| body)
    } else {
        message
    };
    if body.starts_with("[正文已按 Content-Encoding") {
        body.split_once('\n').map_or(body, |(_, body)| body)
    } else {
        body
    }
}

fn first_json(source: &str) -> Value {
    serde_json::Deserializer::from_str(source)
        .into_iter::<Value>()
        .next()
        .and_then(Result::ok)
        .unwrap_or(Value::Null)
}

fn request_summary(message: &str) -> Value {
    let body = first_json(message_body(message));
    let mut results = Vec::new();
    let mut input_types = std::collections::BTreeMap::<String, usize>::new();
    if let Some(input) = body["input"].as_array() {
        for item in input {
            let kind = item["type"]
                .as_str()
                .or(item["role"].as_str())
                .unwrap_or("unknown");
            *input_types.entry(kind.into()).or_default() += 1;
            if matches!(kind, "function_call_output" | "custom_tool_call_output") {
                results.push(item["call_id"].clone());
            }
        }
    }
    json!({
        "parsed": body.is_object(),
        "sessionId": body["client_metadata"]["session_id"],
        "previousResponseId": body["previous_response_id"],
        "model": body["model"],
        "inputTypes": input_types,
        "resultCallIds": results,
    })
}

pub(super) fn summarize_request(message: &str) -> Value {
    request_summary(message)
}

fn response_summary(message: &str) -> Value {
    let body = message_body(message);
    let mut response = first_json(body);
    let mut calls = std::collections::BTreeMap::new();
    let mut event_types = std::collections::BTreeMap::<String, usize>::new();
    let mut inspect = |item: &Value| {
        if matches!(
            item["type"].as_str(),
            Some("function_call" | "custom_tool_call")
        ) {
            if let Some(id) = item["call_id"].as_str() {
                let arguments = item["arguments"]
                    .as_str()
                    .or(item["input"].as_str())
                    .unwrap_or("");
                calls.insert(
                    id.to_owned(),
                    json!({
                        "callId": id, "name": item["name"],
                        "argumentBytes": arguments.len(),
                        "argumentHash": blake3::hash(arguments.as_bytes()).to_hex().to_string(),
                    }),
                );
            }
        }
    };
    let normalized = body.replace("\r\n", "\n").replace('\r', "\n");
    for frame in normalized.split("\n\n") {
        let data = frame
            .lines()
            .filter_map(|line| {
                line.strip_prefix("data:")
                    .map(|data| data.strip_prefix(' ').unwrap_or(data))
            })
            .collect::<Vec<_>>()
            .join("\n");
        let value = first_json(&data);
        if let Some(kind) = value["type"].as_str() {
            *event_types.entry(kind.into()).or_default() += 1;
        }
        inspect(&value["item"]);
        if value["response"].is_object() {
            response = value["response"].clone();
        }
    }
    if let Some(output) = response["output"].as_array() {
        for item in output {
            inspect(item);
        }
    }
    json!({ "responseId": response["id"], "status": response["status"], "calls": calls.into_values().collect::<Vec<_>>(), "eventTypes": event_types })
}

fn write_capture(
    root: &Path,
    events: &mut File,
    record: CodexProxyRequest,
    request_message: &str,
    kind: &str,
) -> std::io::Result<()> {
    let mut snapshot = serde_json::to_value(record)?;
    let id = snapshot["id"].as_i64().unwrap_or_default();
    let request = request_summary(request_message);
    let response = response_summary(snapshot["responseMessage"].as_str().unwrap_or(""));
    let captured_at = snapshot["startedAt"].as_i64().unwrap_or_default()
        + snapshot["timeMs"].as_i64().unwrap_or_default();
    append_json(
        events,
        &json!({
        "timestamp": chrono::DateTime::from_timestamp_millis(captured_at).map(|time| time.to_rfc3339()),
        "recordedAt": chrono::Utc::now().to_rfc3339(),
        "event": kind,
            "requestId": id,
            "panelRequestId": -(1_000_000_000_000_i64 + id),
            "startedAt": snapshot["startedAt"], "timeMs": snapshot["timeMs"],
            "url": snapshot["url"], "status": snapshot["status"], "streamState": snapshot["streamState"],
            "request": request, "response": response,
        }),
    )?;
    snapshot["capturedAt"] = captured_at.into();
    snapshot["requestMessage"] = request_message.into();
    snapshot["requestSummary"] = request;
    snapshot["responseSummary"] = response;
    let target = root.join("requests").join(format!("{id}.json"));
    let mut temporary = tempfile::NamedTempFile::new_in(root.join("requests"))?;
    serde_json::to_writer(temporary.as_file_mut(), &snapshot)?;
    temporary.as_file().sync_all()?;
    temporary.persist(target).map_err(|e| e.error)?;
    Ok(())
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportContext {
    pub started_at: Option<i64>,
    pub session_ids: Vec<String>,
    pub call_ids: Vec<String>,
    pub request_report: String,
    #[serde(default)]
    pub request_report_warnings: Vec<String>,
    pub correlations: Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    file_count: usize,
    session_count: usize,
    warnings: Vec<String>,
}

fn files_under(
    root: &Path,
    extension: &str,
    output: &mut Vec<PathBuf>,
    warnings: &mut Vec<String>,
) {
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) => {
            warnings.push(format!("无法读取 {}：{error}", root.display()));
            return;
        }
    };
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                warnings.push(error.to_string());
                continue;
            }
        };
        let kind = match entry.file_type() {
            Ok(kind) => kind,
            Err(error) => {
                warnings.push(error.to_string());
                continue;
            }
        };
        if kind.is_dir() {
            files_under(&entry.path(), extension, output, warnings);
        } else if kind.is_file()
            && entry
                .path()
                .extension()
                .is_some_and(|value| value == extension)
        {
            output.push(entry.path());
        }
    }
}

fn session_matches(
    path: &Path,
    session_ids: &HashSet<String>,
    call_ids: &HashSet<String>,
    since: i64,
) -> Result<bool, String> {
    if session_ids.iter().any(|id| {
        path.file_name()
            .is_some_and(|name| name.to_string_lossy().contains(id))
    }) {
        return Ok(true);
    }
    let modified = path
        .metadata()
        .and_then(|meta| meta.modified())
        .ok()
        .map(chrono::DateTime::<chrono::Utc>::from)
        .map(|time| time.timestamp_millis());
    if modified.is_some_and(|time| time < since) {
        return Ok(false);
    }
    let file =
        File::open(path).map_err(|error| format!("无法读取会话 {}：{error}", path.display()))?;
    // 无会话标识的提供方按调用 ID 查找，避免把同一时段其他项目的会话混入。
    for line in BufReader::new(file).lines() {
        let line = line.map_err(|error| format!("无法读取会话 {}：{error}", path.display()))?;
        let Ok(event) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if event["payload"]["call_id"]
            .as_str()
            .is_some_and(|id| call_ids.contains(id))
            || event["payload"]["id"]
                .as_str()
                .is_some_and(|id| session_ids.contains(id))
        {
            return Ok(true);
        }
    }
    Ok(false)
}

struct Bundle {
    zip: zip::ZipWriter<File>,
    entries: Vec<Value>,
    warnings: Vec<String>,
}

impl Bundle {
    fn text(&mut self, name: &str, content: &[u8]) -> Result<(), String> {
        self.zip
            .start_file(
                name,
                zip::write::SimpleFileOptions::default()
                    .compression_method(zip::CompressionMethod::Deflated),
            )
            .map_err(|e| e.to_string())?;
        self.zip.write_all(content).map_err(|e| e.to_string())
    }

    fn file(&mut self, name: &str, path: &Path) -> Result<bool, String> {
        let file = match File::open(path) {
            Ok(file) => file,
            Err(error) => {
                self.warnings
                    .push(format!("无法读取 {}：{error}", path.display()));
                return Ok(false);
            }
        };
        let length = file.metadata().map_err(|e| e.to_string())?.len();
        self.zip
            .start_file(
                name,
                zip::write::SimpleFileOptions::default()
                    .compression_method(zip::CompressionMethod::Deflated),
            )
            .map_err(|e| e.to_string())?;
        // 对仍在追加的日志取本次快照长度，避免导出追着新输出无限增长。
        let copied =
            std::io::copy(&mut file.take(length), &mut self.zip).map_err(|e| e.to_string())?;
        self.entries
            .push(json!({ "entry": name, "source": path, "bytes": copied, "sourceBytes": length }));
        if copied < length {
            self.warnings.push(format!(
                "读取期间日志被截短 {}：复制 {copied}/{length} 字节",
                path.display()
            ));
        }
        Ok(true)
    }
}

fn export_bundle(path: &Path, context: ExportContext) -> Result<ExportResult, String> {
    let journal = journal()?;
    event(
        "export.started",
        json!({ "sessionIds": context.session_ids }),
    );
    let (reply, complete) = mpsc::channel();
    journal
        .sender
        .send(Job::Flush(reply))
        .map_err(|e| e.to_string())?;
    complete
        .recv_timeout(Duration::from_secs(30))
        .map_err(|e| format!("等待诊断日志写盘失败：{e}"))?;
    let mut homes = Vec::new();
    if let Some(home) = std::env::var_os("CODEX_HOME") {
        homes.push(PathBuf::from(home));
    }
    if let Some(home) = dirs::home_dir() {
        let home = home.join(".codex");
        if !homes.contains(&home) {
            homes.push(home);
        }
    }
    let result = write_bundle(
        path,
        context,
        ExportSources {
            directory: journal.directory.clone(),
            started_at: journal.started_at,
            app_logs: crate::logging::active_log_paths(),
            homes,
            lost_records: LOST_RECORDS.load(Ordering::Relaxed),
        },
    )?;
    event(
        "export.finished",
        json!({ "files": result.file_count, "sessions": result.session_count, "warnings": result.warnings }),
    );
    Ok(result)
}

struct ExportSources {
    directory: PathBuf,
    started_at: i64,
    app_logs: Vec<PathBuf>,
    homes: Vec<PathBuf>,
    lost_records: u64,
}

fn write_bundle(
    path: &Path,
    context: ExportContext,
    sources: ExportSources,
) -> Result<ExportResult, String> {
    let parent = path
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let temporary = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    let mut bundle = Bundle {
        zip: zip::ZipWriter::new(temporary.reopen().map_err(|e| e.to_string())?),
        entries: Vec::new(),
        warnings: context.request_report_warnings.clone(),
    };
    let mut session_ids: HashSet<String> = context
        .session_ids
        .iter()
        .filter(|id| !id.is_empty())
        .cloned()
        .collect();
    let mut call_ids: HashSet<String> = context
        .call_ids
        .iter()
        .filter(|id| !id.is_empty())
        .cloned()
        .collect();
    let since = context
        .started_at
        .unwrap_or(sources.started_at)
        .min(sources.started_at);
    let mut files = Vec::new();
    files_under(&sources.directory, "json", &mut files, &mut bundle.warnings);
    for file in &files {
        match File::open(file)
            .map_err(|error| error.to_string())
            .and_then(|reader| {
                serde_json::from_reader::<_, Value>(reader).map_err(|error| error.to_string())
            }) {
            Ok(snapshot) => {
                if let Some(id) = snapshot["requestSummary"]["sessionId"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                {
                    session_ids.insert(id.into());
                }
                if let Some(calls) = snapshot["responseSummary"]["calls"].as_array() {
                    for call in calls {
                        if let Some(id) = call["callId"].as_str().filter(|id| !id.is_empty()) {
                            call_ids.insert(id.into());
                        }
                    }
                }
            }
            Err(error) => bundle
                .warnings
                .push(format!("无法解析请求快照 {}：{error}", file.display())),
        }
    }
    files_under(
        &sources.directory,
        "jsonl",
        &mut files,
        &mut bundle.warnings,
    );
    for file in files {
        let relative = file
            .strip_prefix(&sources.directory)
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .replace('\\', "/");
        bundle.file(&format!("proxy/{relative}"), &file)?;
    }
    if sources.app_logs.is_empty() {
        bundle
            .warnings
            .push("未找到本次应用运行的 Rust 或界面日志。".into());
    }
    for file in sources.app_logs {
        if let Some(name) = file.file_name() {
            bundle.file(&format!("application/{}", name.to_string_lossy()), &file)?;
        }
    }
    let homes = sources.homes;
    let mut session_count = 0;
    for (index, home) in homes.iter().enumerate() {
        let mut sessions = Vec::new();
        files_under(
            &home.join("sessions"),
            "jsonl",
            &mut sessions,
            &mut bundle.warnings,
        );
        for file in sessions {
            let matches = match session_matches(&file, &session_ids, &call_ids, since) {
                Ok(matches) => matches,
                Err(error) => {
                    bundle.warnings.push(error);
                    continue;
                }
            };
            if matches {
                let relative = file
                    .strip_prefix(home)
                    .map_err(|e| e.to_string())?
                    .to_string_lossy()
                    .replace('\\', "/");
                if bundle.file(&format!("codex-{index}/{relative}"), &file)? {
                    session_count += 1;
                }
            }
        }
        let log_directory = home.join("log");
        if log_directory.exists() {
            let mut logs = Vec::new();
            files_under(&log_directory, "log", &mut logs, &mut bundle.warnings);
            for file in logs {
                let relative = file
                    .strip_prefix(home)
                    .map_err(|e| e.to_string())?
                    .to_string_lossy()
                    .replace('\\', "/");
                bundle.file(&format!("codex-{index}/{relative}"), &file)?;
            }
        }
    }
    if session_count == 0 {
        bundle.warnings.push(
            "未找到匹配的 Codex 本地会话；工具执行结果只能依赖网络捕获，无法确认实际完成时间。"
                .into(),
        );
    }
    let lost = sources.lost_records;
    if lost > 0 {
        bundle.warnings.push(format!(
            "诊断日志有 {lost} 条排队或写入失败，请结合应用日志分析。"
        ));
    }
    bundle.text("requests.md", context.request_report.as_bytes())?;
    bundle.text(
        "correlations.json",
        &serde_json::to_vec_pretty(&context.correlations).map_err(|e| e.to_string())?,
    )?;
    bundle.text("README.md", include_bytes!("codex_diagnostics_readme.md"))?;
    let result = ExportResult {
        file_count: bundle.entries.len() + 4,
        session_count,
        warnings: bundle.warnings.clone(),
    };
    let manifest = json!({
        "version": 1, "exportedAt": chrono::Utc::now().to_rfc3339(),
        "applicationVersion": env!("CARGO_PKG_VERSION"), "pid": std::process::id(),
        "journalStartedAt": sources.started_at, "codexHomes": homes,
        "sessionIds": session_ids, "lostRecords": lost,
        "sources": bundle.entries, "warnings": bundle.warnings,
    });
    bundle.text(
        "manifest.json",
        &serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?,
    )?;
    bundle
        .zip
        .finish()
        .map_err(|e| e.to_string())?
        .sync_all()
        .map_err(|e| e.to_string())?;
    temporary.persist(path).map_err(|e| e.to_string())?;
    Ok(result)
}

#[tauri::command]
pub async fn codex_export_logs(
    path: String,
    context: ExportContext,
    state: tauri::State<'_, super::codex_proxy::CodexProxyState>,
) -> Result<ExportResult, String> {
    super::codex_proxy::archive_current(&state);
    tauri::async_runtime::spawn_blocking(move || export_bundle(Path::new(&path), context))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn codex_diagnostic_event(kind: String, details: Value) -> Result<(), String> {
    if !matches!(
        kind.as_str(),
        "capture.subscribe_failed"
            | "capture.missing_request"
            | "capture.gap"
            | "continuation.updated"
            | "capture.cleared"
    ) {
        return Err("不支持的 Codex 诊断事件".into());
    }
    event(&kind, details);
    Ok(())
}

pub(super) fn read_request_detail(request_id: i64) -> Result<Value, String> {
    if request_id <= 0 {
        return Err("无效的请求 ID".into());
    }
    let journal = journal()?;
    let path = journal
        .directory
        .join("requests")
        .join(format!("{request_id}.json"));
    let file = File::open(path).map_err(|error| error.to_string())?;
    let snapshot: Value = serde_json::from_reader(file).map_err(|error| error.to_string())?;
    if snapshot["id"].as_i64() != Some(request_id)
        || !snapshot["requestMessage"].is_string()
        || !snapshot["responseMessage"].is_string()
    {
        return Err("请求归档内容无效".into());
    }
    Ok(snapshot)
}

#[tauri::command]
pub async fn codex_request_detail(request_id: i64) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut snapshot = read_request_detail(request_id)?;
        Ok(json!({
            "requestMessage": snapshot["requestMessage"].take(),
            "responseMessage": snapshot["responseMessage"].take(),
        }))
    })
    .await
    .map_err(|error| error.to_string())?
}
