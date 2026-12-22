use super::codex_diagnostics;
use axum::{
    Router,
    body::{Body, to_bytes},
    extract::State,
    http::{HeaderMap, HeaderName, HeaderValue, Request, StatusCode, header},
    response::Response,
    routing::any,
};
use futures_util::{Stream, StreamExt, stream};
use reqwest::Url;
use serde::Serialize;
use serde_json::json;
use std::{
    collections::{BTreeMap, HashMap},
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicI64, Ordering},
    },
    time::{Duration, Instant},
};
use tauri::{Emitter, State as TauriState};

const MAX_REQUEST_BYTES: usize = 128 * 1024 * 1024;
const MAX_CAPTURE_BYTES: usize = 16 * 1024 * 1024;
const MAX_RETAINED_ARCHIVE_BYTES: usize = 64 * 1024 * 1024;
static NEXT_REQUEST_ID: AtomicI64 = AtomicI64::new(1);
static NEXT_REVISION: AtomicI64 = AtomicI64::new(1);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexProxyRequest {
    id: i64,
    #[serde(skip)]
    revision: i64,
    #[serde(skip)]
    request_revision: i64,
    url: String,
    method: String,
    status: Option<u16>,
    started_at: i64,
    time_ms: u64,
    failed: bool,
    stream_state: String,
    ping_count: u32,
    attempt_number: u32,
    request_bytes: u64,
    response_bytes: u64,
    #[serde(skip)]
    request_message: Arc<String>,
    response_message: String,
    truncated: bool,
    in_flight: bool,
    archived: bool,
    #[serde(skip)]
    archive_pending: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    archive_error: Option<&'static str>,
}

impl CodexProxyRequest {
    pub(super) fn body_bytes(&self) -> usize {
        self.request_message.capacity() + self.response_message.capacity()
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyBatch {
    cursor: i64,
    requests: Vec<ProxyUpdate>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProxyUpdate {
    #[serde(flatten)]
    record: CodexProxyRequest,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_request"
    )]
    request_message: Option<Arc<String>>,
}

fn serialize_request<S: serde::Serializer>(
    value: &Option<Arc<String>>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    value
        .as_ref()
        .map(|text| text.as_str())
        .serialize(serializer)
}

#[derive(Default)]
struct CaptureStore {
    next_id: AtomicI64,
    requests: Mutex<HashMap<i64, CodexProxyRequest>>,
    retained_archives: Mutex<RetainedArchives>,
    changed: tokio::sync::Notify,
    publisher: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

#[derive(Default)]
struct RetainedArchives {
    by_revision: BTreeMap<i64, (i64, usize)>,
    bytes: usize,
}

impl RetainedArchives {
    fn remove(&mut self, revision: i64) {
        if let Some((_, bytes)) = self.by_revision.remove(&revision) {
            self.bytes -= bytes;
        }
    }

    fn retain(
        &mut self,
        request: &mut CodexProxyRequest,
        items: &mut HashMap<i64, CodexProxyRequest>,
        cursor: &AtomicI64,
        limit: usize,
    ) {
        let bytes = request.body_bytes();
        while self.bytes + bytes > limit {
            let Some((&revision, &(id, _))) = self
                .by_revision
                .iter()
                .find(|(_, (id, _))| !items[id].archive_pending)
            else {
                request.discard_archive_body();
                return;
            };
            self.remove(revision);
            let removed = items.get_mut(&id).unwrap();
            removed.discard_archive_body();
            removed.revision = NEXT_REVISION.fetch_add(1, Ordering::Relaxed);
            cursor.store(removed.revision, Ordering::Relaxed);
        }
        self.bytes += bytes;
        self.by_revision
            .insert(request.revision, (request.id, bytes));
    }
}

impl CodexProxyRequest {
    fn discard_archive_body(&mut self) {
        self.archive_error = Some("归档失败，正文不可用（待归档正文超过内存上限）。");
        self.release_body();
        codex_diagnostics::event("capture.body_discarded", json!({ "requestId": self.id }));
    }

    fn release_body(&mut self) {
        self.request_message = Arc::default();
        self.response_message = String::new();
    }
}

#[derive(Clone)]
struct ProxyRuntime {
    browser_automation: bool,
    app: Option<tauri::AppHandle>,
    session_id: String,
    submissions: Arc<Mutex<std::collections::HashSet<String>>>,
    upstream: Option<Url>,
    client: reqwest::Client,
    captures: Arc<CaptureStore>,
}

struct RunningProxy {
    base_url: String,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for RunningProxy {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[derive(Default)]
pub struct CodexProxyState {
    contexts: Mutex<HashMap<String, (String, Option<String>)>>,
    proxies: tokio::sync::Mutex<HashMap<(Option<Url>, String), RunningProxy>>,
    captures: Arc<CaptureStore>,
}

fn launch_config() -> Result<toml::Value, String> {
    let root = std::env::var_os("CODEX_HOME")
        .map(std::path::PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".codex")));
    let Some(root) = root else {
        return Ok(toml::Value::Table(Default::default()));
    };
    let source = match std::fs::read_to_string(root.join("config.toml")) {
        Ok(source) => source,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(format!("无法读取 Codex 配置：{error}")),
    };
    source.parse::<toml::Value>().map_err(|error| {
        format!(
            "无法解析 Codex 配置（第 {} 字节）",
            error.span().map_or(0, |span| span.start)
        )
    })
}

fn current_provider(config: &toml::Value) -> Result<(String, Option<Url>), String> {
    let provider_id = config
        .get("model_provider")
        .and_then(toml::Value::as_str)
        .unwrap_or("openai");
    if provider_id == "openai" {
        let base_url = config
            .get("openai_base_url")
            .and_then(toml::Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
            .or_else(|| {
                std::env::var("OPENAI_BASE_URL")
                    .ok()
                    .filter(|value| !value.is_empty())
            });
        return Ok((
            provider_id.into(),
            base_url.as_deref().map(validate_upstream).transpose()?,
        ));
    }
    let upstream_url = config
        .get("model_providers")
        .and_then(|providers| providers.get(provider_id))
        .and_then(|provider| provider.get("base_url"))
        .and_then(toml::Value::as_str)
        .ok_or("当前 Codex 提供商没有配置可捕获的 API 地址")?;
    Ok((provider_id.into(), Some(validate_upstream(upstream_url)?)))
}

fn validate_upstream(value: &str) -> Result<Url, String> {
    let url = Url::parse(value.trim()).map_err(|error| format!("上游地址无效：{error}"))?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("上游地址必须是 HTTP 或 HTTPS URL".into());
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("上游地址不能包含用户名、密码、查询参数或片段".into());
    }
    Ok(url)
}

fn safe_url(url: &Url) -> String {
    let mut safe = url.clone();
    safe.set_query(url.query().map(|_| "[redacted]"));
    safe.set_fragment(None);
    safe.to_string()
}

fn is_hop_header(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
            | "host"
    )
}

fn is_secret_header(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.contains("token")
        || lower.contains("secret")
        || lower.ends_with("-key")
        || matches!(
            lower.as_str(),
            "authorization"
                | "proxy-authorization"
                | "cookie"
                | "set-cookie"
                | "api-key"
                | "x-api-key"
                | "x-goog-api-key"
                | "openai-api-key"
        )
}

fn display_headers(headers: &HeaderMap) -> String {
    let mut values = Vec::new();
    for (name, value) in headers.iter() {
        let name = name.as_str();
        let value = if is_secret_header(name) {
            "[REDACTED]".to_owned()
        } else {
            value.to_str().unwrap_or("[non-text header]").to_owned()
        };
        values.push(format!("{name}: {value}"));
    }
    values.join("\r\n")
}

fn body_text(bytes: &[u8], total_bytes: u64) -> (String, bool) {
    let truncated = total_bytes > bytes.len() as u64;
    let text = match std::str::from_utf8(bytes) {
        Ok(text) => text.to_owned(),
        Err(_) => format!(
            "[二进制正文，Base64]\r\n{}",
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, bytes)
        ),
    };
    if truncated {
        (
            format!(
                "{text}\r\n\r\n[正文已截断：显示 {} / {total_bytes} 字节]",
                bytes.len()
            ),
            true,
        )
    } else {
        (text, false)
    }
}

// 仅解码诊断副本，发往上游的字节保持原样，
// 同时兼容使用 zstd 压缩 JSON 请求的 Codex 版本。
fn captured_body(bytes: &[u8], total_bytes: u64, encoding: Option<&str>) -> (String, bool) {
    use std::io::Read;
    if total_bytes > bytes.len() as u64 {
        return body_text(bytes, total_bytes);
    }
    let decoder: Option<Box<dyn Read + '_>> =
        match encoding.unwrap_or("").trim().to_ascii_lowercase().as_str() {
            "gzip" => Some(Box::new(flate2::read::GzDecoder::new(bytes))),
            "deflate" => Some(Box::new(flate2::read::ZlibDecoder::new(bytes))),
            "zstd" => match zstd::stream::read::Decoder::new(bytes) {
                Ok(decoder) => Some(Box::new(decoder)),
                Err(_) => None,
            },
            _ => None,
        };
    if let Some(decoder) = decoder {
        let mut decoded = Vec::new();
        match decoder
            .take((MAX_CAPTURE_BYTES + 1) as u64)
            .read_to_end(&mut decoded)
        {
            Ok(_) => {
                let truncated = decoded.len() > MAX_CAPTURE_BYTES;
                decoded.truncate(MAX_CAPTURE_BYTES);
                let (text, _) = body_text(&decoded, decoded.len() as u64);
                let note = if truncated {
                    "，解压后的正文超过显示限制，已截断"
                } else {
                    ""
                };
                return (
                    format!(
                        "[正文已按 Content-Encoding 解压显示{note}；转发保留原始字节]\r\n{text}"
                    ),
                    truncated,
                );
            }
            Err(_) => {
                return (
                    format!(
                        "[正文解压失败，以下为原始内容]\r\n{}",
                        body_text(bytes, total_bytes).0
                    ),
                    false,
                );
            }
        }
    }
    body_text(bytes, total_bytes)
}

fn push_capture(store: &Arc<CaptureStore>, mut request: CodexProxyRequest) -> i64 {
    let mut items = store
        .requests
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if request.id == 0 {
        request.id = NEXT_REQUEST_ID.fetch_add(1, Ordering::Relaxed);
    }
    let id = request.id;
    request.revision = NEXT_REVISION.fetch_add(1, Ordering::Relaxed);
    request.request_revision = items
        .get(&id)
        .filter(|item| Arc::ptr_eq(&item.request_message, &request.request_message))
        .map_or(request.revision, |item| item.request_revision);
    store.next_id.store(request.revision, Ordering::Relaxed);
    let mut retained = store
        .retained_archives
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(previous) = items.get(&id) {
        retained.remove(previous.revision);
    }
    if !request.in_flight {
        retained.retain(
            &mut request,
            &mut items,
            &store.next_id,
            MAX_RETAINED_ARCHIVE_BYTES,
        );
        if request.archive_error.is_none() {
            archive_capture(store, &mut request, "request.finished");
        }
    }
    items.insert(id, request);
    drop(items);
    store.changed.notify_one();
    id
}

fn publish_attempt(store: &CaptureStore, id: i64, attempt_number: u32, attempts: &str) {
    let mut items = store
        .requests
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if let Some(item) = items.get_mut(&id) {
        item.attempt_number = attempt_number;
        item.response_message = format!("[正在等待上游响应]{attempts}");
        item.revision = NEXT_REVISION.fetch_add(1, Ordering::Relaxed);
        store.next_id.store(item.revision, Ordering::Relaxed);
        store.changed.notify_one();
    }
}

fn archive_capture(store: &Arc<CaptureStore>, request: &mut CodexProxyRequest, kind: &'static str) {
    let saved = if request.in_flight {
        None
    } else {
        let store = Arc::downgrade(store);
        let (id, revision) = (request.id, request.revision);
        Some(Box::new(move |saved| {
            if let Some(store) = store.upgrade() {
                store.finish_archive(id, revision, saved);
            }
        }) as Box<dyn FnOnce(bool) + Send>)
    };
    let queued = codex_diagnostics::capture(request, request.request_message.clone(), kind, saved);
    request.archive_pending = queued && !request.in_flight;
}

impl CaptureStore {
    fn finish_archive(&self, id: i64, revision: i64, saved: bool) {
        let mut items = self
            .requests
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let Some(item) = items
            .get_mut(&id)
            .filter(|item| item.revision == revision && !item.in_flight)
        else {
            return;
        };
        item.archive_pending = false;
        if !saved {
            return;
        }
        self.retained_archives
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(revision);
        item.archived = true;
        item.release_body();
        item.revision = NEXT_REVISION.fetch_add(1, Ordering::Relaxed);
        self.next_id.store(item.revision, Ordering::Relaxed);
        drop(items);
        self.changed.notify_one();
    }
}

pub(super) fn archive_current(state: &CodexProxyState) {
    archive_unsaved(&state.captures, true);
}

fn archive_unsaved(store: &Arc<CaptureStore>, include_active: bool) {
    let mut items = store
        .requests
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    for item in items.values_mut().filter(|item| {
        !item.archived
            && item.archive_error.is_none()
            && !item.archive_pending
            && (include_active || !item.in_flight)
    }) {
        let kind = if item.in_flight {
            "request.snapshot"
        } else {
            "request.finished"
        };
        archive_capture(store, item, kind);
        if !item.in_flight && !item.archive_pending {
            break;
        }
    }
}

fn response_error(status: StatusCode, message: &str) -> Response<Body> {
    let mut response = Response::new(Body::from(message.to_owned()));
    *response.status_mut() = status;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    response
}

fn upstream_target(upstream: &Url, uri: &axum::http::Uri) -> Url {
    let mut target = upstream.clone();
    let base_path = upstream.path().trim_end_matches('/');
    target.set_path(&format!("{base_path}{}", uri.path()));
    target.set_query(uri.query());
    target
}

fn decode_request(body: &[u8], encoding: Option<&str>) -> Result<serde_json::Value, String> {
    use std::io::Read;
    let mut reader: Box<dyn Read + '_> =
        match encoding.unwrap_or("").trim().to_ascii_lowercase().as_str() {
            "" | "identity" => Box::new(body),
            "gzip" => Box::new(flate2::read::GzDecoder::new(body)),
            "deflate" => Box::new(flate2::read::ZlibDecoder::new(body)),
            "zstd" => Box::new(zstd::stream::read::Decoder::new(body).map_err(|_| "无法解压请求")?),
            _ => return Err("不支持此请求压缩格式".into()),
        };
    let mut decoded = Vec::new();
    reader
        .by_ref()
        .take((MAX_REQUEST_BYTES + 1) as u64)
        .read_to_end(&mut decoded)
        .map_err(|_| "无法解压请求")?;
    if decoded.len() > MAX_REQUEST_BYTES {
        return Err("请求解压后超过大小限制".into());
    }
    serde_json::from_slice(&decoded).map_err(|_| "仅支持 JSON 请求".into())
}

fn fallback_body(body: &[u8], encoding: Option<&str>, model: &str) -> Result<Vec<u8>, String> {
    let mut value = decode_request(body, encoding)?;
    let object = value.as_object_mut().ok_or("自动降级仅支持 JSON 对象")?;
    object.insert("model".into(), serde_json::Value::String(model.into()));
    // 不同提供方不能复用服务端响应标识，也不能丢弃它导致上下文缺失。
    if object
        .get("previous_response_id")
        .is_some_and(|id| !id.is_null())
    {
        return Err("当前请求依赖上游保存的上下文，无法安全自动降级".into());
    }
    serde_json::to_vec(&value).map_err(|error| error.to_string())
}

const BROWSER_PROMPT: &str = include_str!("../../resources/prompts/codex-browser.md");
const BROWSER_PROMPT_MARKER: &str = "[NexusDesk browser instructions]";

fn browser_request_body(body: &[u8], encoding: Option<&str>) -> Result<Vec<u8>, String> {
    let mut value = decode_request(body, encoding)?;
    let object = value.as_object_mut().ok_or("网页会话仅支持 JSON 对象")?;
    // 规则放在独立指令字段中，不修改用户原文，也不依赖之前的对话历史。
    let instructions = match object.get("instructions") {
        None | Some(serde_json::Value::Null) => "",
        Some(serde_json::Value::String(text)) => text.as_str(),
        _ => return Err("网页会话的 instructions 必须是字符串".into()),
    };
    if !instructions.contains(BROWSER_PROMPT_MARKER) {
        let instructions = format!("{instructions}\n\n{BROWSER_PROMPT_MARKER}\n{BROWSER_PROMPT}");
        object.insert("instructions".into(), json!(instructions));
    }
    serde_json::to_vec(&value).map_err(|error| error.to_string())
}

struct ForwardedResponse {
    response: reqwest::Response,
    first_chunk: Option<bytes::Bytes>,
    target: Url,
    attempts: String,
    watch: ResponseWatch,
}

#[derive(Clone, Copy, Default)]
struct ResponseWatch {
    ping_limit: u32,
    idle: Option<Duration>,
}

impl ResponseWatch {
    async fn with_idle_limit<T>(self, read: impl Future<Output = T>) -> Result<T, String> {
        match self.idle {
            Some(idle) => tokio::time::timeout(idle, read)
                .await
                .map_err(|_| format!("上游连续 {} 秒无输出", idle.as_secs())),
            None => Ok(read.await),
        }
    }
}

enum AttemptError {
    Upstream { timed_out: bool, message: String },
    Stalled(String),
}

impl From<reqwest::Error> for AttemptError {
    fn from(error: reqwest::Error) -> Self {
        Self::Upstream {
            timed_out: error.is_timeout(),
            message: error.without_url().to_string(),
        }
    }
}

const MAX_SSE_PRELUDE: usize = 64 * 1024;

#[derive(Default)]
struct SseWatch {
    frame: Vec<u8>,
    pings: u32,
    line_has_content: bool,
    skip_lf: bool,
    oversized: bool,
}

impl SseWatch {
    fn inspect(
        &mut self,
        chunk: &[u8],
        ping_limit: u32,
        stop_on_output: bool,
    ) -> Result<bool, String> {
        for &byte in chunk {
            let skip = self.skip_lf && byte == b'\n';
            self.skip_lf = byte == b'\r';
            if skip {
                continue;
            }
            let newline = matches!(byte, b'\n' | b'\r');
            if newline && !self.line_has_content {
                let activity = if self.oversized {
                    SseActivity::Output
                } else {
                    sse_frame_activity(&self.frame)
                };
                self.frame.clear();
                self.oversized = false;
                match activity {
                    SseActivity::Ping => {
                        self.pings += 1;
                        if self.pings >= ping_limit && ping_limit > 0 {
                            return Err(format!("上游连续发送 {} 次 Ping", self.pings));
                        }
                    }
                    SseActivity::Metadata => self.pings = 0,
                    SseActivity::Output => {
                        self.pings = 0;
                        if stop_on_output {
                            return Ok(true);
                        }
                    }
                    SseActivity::Empty => {}
                }
                continue;
            }
            self.line_has_content = !newline;
            if self.frame.len() < MAX_SSE_PRELUDE {
                self.frame.push(if newline { b'\n' } else { byte });
            } else if !self.oversized {
                self.oversized = true;
                self.pings = 0;
                if stop_on_output {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }
}

enum SseActivity {
    Empty,
    Ping,
    Metadata,
    Output,
}

fn sse_frame_activity(frame: &[u8]) -> SseActivity {
    let mut event = "";
    let mut data = Vec::new();
    let mut comment = false;
    for line in frame.split(|byte| *byte == b'\n') {
        if let Some(value) = line.strip_prefix(b"event:") {
            event = std::str::from_utf8(value).unwrap_or("").trim();
        } else if let Some(value) = line.strip_prefix(b"data:") {
            let value = value.strip_prefix(b" ").unwrap_or(value);
            if !data.is_empty() {
                data.push(b'\n');
            }
            data.extend_from_slice(value);
        } else if line.starts_with(b":") {
            comment = true;
        }
    }
    let value = serde_json::from_slice::<serde_json::Value>(&data).ok();
    let kind = value
        .as_ref()
        .and_then(|value| value.get("type"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or(event);
    if event.eq_ignore_ascii_case("ping")
        || kind.eq_ignore_ascii_case("ping")
        || data.eq_ignore_ascii_case(b"ping")
        || (comment && event.is_empty() && data.is_empty())
    {
        SseActivity::Ping
    } else if event.is_empty() && data.is_empty() {
        SseActivity::Empty
    } else if matches!(kind, "response.created" | "response.in_progress") {
        SseActivity::Metadata
    } else {
        SseActivity::Output
    }
}

fn watch_sse(response: &reqwest::Response) -> bool {
    let headers = response.headers();
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            value
                .split(';')
                .next()
                .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("text/event-stream"))
        })
        && headers
            .get(header::CONTENT_ENCODING)
            .is_none_or(|value| value.as_bytes().eq_ignore_ascii_case(b"identity"))
}

async fn wait_for_sse_output(
    response: &mut reqwest::Response,
    first_chunk: bytes::Bytes,
    watch: ResponseWatch,
) -> Result<bytes::Bytes, AttemptError> {
    let mut sse = SseWatch::default();
    let mut buffered = bytes::BytesMut::new();
    let mut chunk = first_chunk;
    loop {
        let output = sse
            .inspect(&chunk, watch.ping_limit, true)
            .map_err(AttemptError::Stalled)?;
        buffered.extend_from_slice(&chunk);
        if output || buffered.len() >= MAX_SSE_PRELUDE {
            break;
        }
        match watch
            .with_idle_limit(response.chunk())
            .await
            .map_err(AttemptError::Stalled)??
        {
            Some(next) => chunk = next,
            None => break,
        }
    }
    Ok(buffered.freeze())
}

struct RoutedRequest<'a> {
    method: &'a axum::http::Method,
    target: &'a Url,
    uri: &'a axum::http::Uri,
    headers: &'a HeaderMap,
    body: bytes::Bytes,
}

async fn send_upstream(
    runtime: &ProxyRuntime,
    request: RoutedRequest<'_>,
    request_id: i64,
    attempt_number: &mut u32,
) -> Result<ForwardedResponse, String> {
    let routing = tauri::async_runtime::spawn_blocking(super::codex_settings::api_routing)
        .await
        .map_err(|_| "无法读取降级设置")??;
    send_routed_traced(runtime, request, &routing, Some(request_id), attempt_number).await
}

async fn send_routed_traced(
    runtime: &ProxyRuntime,
    request: RoutedRequest<'_>,
    routing: &super::codex_settings::ApiRouting,
    request_id: Option<i64>,
    attempt_number: &mut u32,
) -> Result<ForwardedResponse, String> {
    let RoutedRequest {
        method,
        target,
        uri,
        headers,
        body,
    } = request;
    let route_id = uuid::Uuid::new_v4().to_string();
    let body_hash = blake3::hash(&body).to_hex().to_string();
    let route_started = Instant::now();
    codex_diagnostics::event(
        "route.started",
        json!({
            "requestId": request_id, "routeId": route_id, "bodyHash": body_hash, "target": safe_url(target),
            "timeoutFallback": routing.timeout_fallback, "errorFallback": routing.error_fallback,
            "timeoutSeconds": routing.timeout_seconds, "errorLimit": routing.error_limit,
            "pingRetryEnabled": routing.ping_retry_enabled, "pingRetryLimit": routing.ping_retry_limit,
            "idleRetryEnabled": routing.idle_retry_enabled, "idleRetrySeconds": routing.idle_retry_seconds,
        }),
    );
    let primary = routing
        .profiles
        .iter()
        .find(|profile| profile.id == routing.active_profile_id);
    let managed = primary.is_some_and(|profile| {
        profile.proxy_url.trim_end_matches('/')
            == runtime
                .upstream
                .as_ref()
                .map_or("", |url| url.as_str().trim_end_matches('/'))
    });
    let responses = method == axum::http::Method::POST
        && uri.path().trim_end_matches('/').ends_with("/responses");
    let eligible = (routing.timeout_fallback || routing.error_fallback) && responses && managed;
    let watch = if responses {
        ResponseWatch {
            ping_limit: if routing.ping_retry_enabled {
                routing.ping_retry_limit
            } else {
                0
            },
            idle: routing
                .idle_retry_enabled
                .then(|| Duration::from_secs(routing.idle_retry_seconds)),
        }
    } else {
        ResponseWatch::default()
    };
    let backups: Vec<_> = routing
        .profiles
        .iter()
        .filter(|profile| {
            profile.id != routing.active_profile_id
                && !profile.model.is_empty()
                && !profile.proxy_url.is_empty()
                && profile
                    .api_key
                    .as_deref()
                    .is_some_and(|key| !key.trim().is_empty())
        })
        .collect();
    let count = if eligible { backups.len() + 1 } else { 1 };
    let mut attempts = String::new();
    let mut index = 0;
    let mut errors = 0;
    let mut retried_stall = false;
    while index < count {
        let backup = if index > 0 {
            Some(backups[index - 1])
        } else {
            None
        };
        let destination = match backup {
            Some(profile) => upstream_target(&validate_upstream(&profile.proxy_url)?, uri),
            None => target.clone(),
        };
        let credentials = backup.or_else(|| primary.filter(|_| managed));
        let payload = match backup {
            Some(profile) => bytes::Bytes::from(fallback_body(
                &body,
                headers
                    .get(header::CONTENT_ENCODING)
                    .and_then(|value| value.to_str().ok()),
                &profile.model,
            )?),
            None => body.clone(),
        };
        let attempt_started = Instant::now();
        let (diagnostic_body, diagnostic_truncated) = captured_body(
            &payload[..payload.len().min(MAX_CAPTURE_BYTES)],
            payload.len() as u64,
            if backup.is_some() {
                None
            } else {
                headers
                    .get(header::CONTENT_ENCODING)
                    .and_then(|value| value.to_str().ok())
            },
        );
        codex_diagnostics::event(
            "route.attempt",
            json!({
                "requestId": request_id, "routeId": route_id, "bodyHash": body_hash,
                "destination": safe_url(&destination), "backupIndex": index, "retry": errors,
                "elapsedMs": route_started.elapsed().as_millis() as u64,
                "payloadHash": blake3::hash(&payload).to_hex().to_string(),
                "payloadBytes": payload.len(), "truncated": diagnostic_truncated,
                "requestSummary": codex_diagnostics::summarize_request(&diagnostic_body),
            }),
        );
        let mut outgoing = runtime
            .client
            .request(method.clone(), destination.clone())
            .body(payload);
        for (name, value) in headers {
            if is_hop_header(name.as_str())
                || name == header::CONTENT_LENGTH
                || (watch.ping_limit > 0 && name == header::ACCEPT_ENCODING)
                || (credentials.is_some()
                    && (is_secret_header(name.as_str())
                        || matches!(
                            name.as_str(),
                            "chatgpt-account-id" | "openai-organization" | "openai-project"
                        )))
                || (backup.is_some() && name == header::CONTENT_ENCODING)
            {
                continue;
            }
            outgoing = outgoing.header(name, value);
        }
        if let Some(key) = credentials.and_then(|profile| profile.api_key.as_deref()) {
            outgoing = outgoing.bearer_auth(key);
        }
        if backup.is_some() {
            outgoing = outgoing.header(header::CONTENT_TYPE, "application/json");
        }
        if watch.ping_limit > 0 {
            outgoing = outgoing.header(header::ACCEPT_ENCODING, "identity");
        }
        *attempt_number += 1;
        if let Some(id) = request_id {
            publish_attempt(&runtime.captures, id, *attempt_number, &attempts);
        }
        let send = async {
            let mut response = outgoing.send().await?;
            let first_chunk = if (eligible || watch.idle.is_some() || watch.ping_limit > 0)
                && response.status().is_success()
            {
                response.chunk().await?
            } else {
                None
            };
            Ok::<_, AttemptError>((response, first_chunk))
        };
        let result = async {
            let send = async {
                if eligible && routing.timeout_fallback {
                    tokio::time::timeout(Duration::from_secs(routing.timeout_seconds), send)
                        .await
                        .map_err(|_| AttemptError::Upstream {
                            timed_out: true,
                            message: "等待上游响应超时".into(),
                        })?
                } else {
                    send.await
                }
            };
            let (mut response, mut first_chunk) = watch
                .with_idle_limit(send)
                .await
                .map_err(AttemptError::Stalled)??;
            if (watch.idle.is_some() || watch.ping_limit > 0)
                && watch_sse(&response)
                && let Some(chunk) = first_chunk.take()
            {
                first_chunk = Some(wait_for_sse_output(&mut response, chunk, watch).await?);
            }
            Ok((response, first_chunk))
        }
        .await;
        match result {
            Ok((response, first_chunk)) => {
                codex_diagnostics::event(
                    "route.response",
                    json!({
                        "requestId": request_id, "routeId": route_id, "destination": safe_url(&destination), "backupIndex": index,
                        "status": response.status().as_u16(), "elapsedMs": attempt_started.elapsed().as_millis() as u64,
                        "firstChunkBytes": first_chunk.as_ref().map_or(0, |chunk| chunk.len()),
                    }),
                );
                if eligible
                    && routing.error_fallback
                    && index + 1 < count
                    && (response.status().is_client_error() || response.status().is_server_error())
                {
                    errors += 1;
                    attempts.push_str(&format!(
                        "\n[{}：HTTP {}，错误 {}/{}]",
                        safe_url(&destination),
                        response.status().as_u16(),
                        errors,
                        routing.error_limit
                    ));
                    if errors >= routing.error_limit {
                        index += 1;
                        errors = 0;
                        retried_stall = false;
                    } else {
                        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                    }
                    continue;
                }
                if let Some(profile) = backup {
                    attempts.push_str(&format!(
                        "\n[已降级至 {}，模型：{}]",
                        safe_url(&destination),
                        profile.model
                    ));
                }
                codex_diagnostics::event(
                    "route.selected",
                    json!({
                        "requestId": request_id, "routeId": route_id, "destination": safe_url(&destination),
                        "backupIndex": index, "elapsedMs": route_started.elapsed().as_millis() as u64,
                    }),
                );
                return Ok(ForwardedResponse {
                    response,
                    first_chunk,
                    target: destination,
                    attempts,
                    watch,
                });
            }
            Err(failure) => {
                let (timed_out, stalled, error) = match failure {
                    AttemptError::Upstream { timed_out, message } => (timed_out, false, message),
                    AttemptError::Stalled(message) => (true, true, message),
                };
                codex_diagnostics::event(
                    "route.failed",
                    json!({
                        "requestId": request_id, "routeId": route_id, "destination": safe_url(&destination), "backupIndex": index,
                        "timedOut": timed_out, "stalled": stalled, "error": error,
                        "attemptNumber": *attempt_number, "elapsedMs": attempt_started.elapsed().as_millis() as u64,
                    }),
                );
                attempts.push_str(&format!("\n[{}：{}]", safe_url(&destination), error));
                if stalled && !retried_stall {
                    retried_stall = true;
                    continue;
                }
                if !eligible || index + 1 == count {
                    return Err(attempts);
                }
                if timed_out && routing.timeout_fallback {
                    index += 1;
                    errors = 0;
                    retried_stall = false;
                } else if routing.error_fallback {
                    errors += 1;
                    attempts.push_str(&format!("\n[错误 {}/{}]", errors, routing.error_limit));
                    if errors >= routing.error_limit {
                        index += 1;
                        errors = 0;
                        retried_stall = false;
                    } else {
                        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                    }
                } else {
                    return Err(attempts);
                }
            }
        }
    }
    Err("没有可用的 API 配置".into())
}

async fn forward_request(
    State(runtime): State<ProxyRuntime>,
    request: Request<Body>,
) -> Response<Body> {
    let started = Instant::now();
    let started_at = chrono::Utc::now().timestamp_millis();
    let method = request.method().clone();
    let method_text = method.to_string();
    let uri = request.uri().clone();
    let mut headers = request.headers().clone();
    if headers
        .get(header::UPGRADE)
        .is_some_and(|value| value.as_bytes().eq_ignore_ascii_case(b"websocket"))
    {
        // Codex 收到 426 后会回退到 HTTP 流。
        return response_error(StatusCode::UPGRADE_REQUIRED, "请使用 HTTP 流");
    }
    let upstream = runtime.upstream.clone().unwrap_or_else(|| {
        let url = if headers.contains_key("chatgpt-account-id") {
            "https://chatgpt.com/backend-api/codex"
        } else {
            "https://api.openai.com/v1"
        };
        Url::parse(url).expect("有效的 OpenAI API 地址")
    });
    let target = upstream_target(&upstream, &uri);
    let mut shown_url = safe_url(&target);
    let body = match to_bytes(request.into_body(), MAX_REQUEST_BYTES).await {
        Ok(body) => body,
        Err(_) => {
            return response_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "Codex 请求正文超过本地代理的 128 MiB 限制",
            );
        }
    };
    if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&body)
        && let (Some(app), Some((key, message))) = (&runtime.app, user_submission(&value))
    {
        let runtime = runtime.clone();
        let app = app.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            use tauri::Manager;
            let mut seen = runtime
                .submissions
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if seen.contains(&key) {
                return;
            }
            let state = app.state::<CodexProxyState>();
            let context = state
                .contexts
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&runtime.session_id)
                .cloned();
            let Some((root, workspace)) = context else {
                return;
            };
            match append_commit_draft(&root, workspace.as_deref(), &message) {
                Ok(Some((root, message))) => {
                    seen.insert(key);
                    let _ = app.emit(
                        "codex-commit-draft",
                        json!({
                            "sessionId": runtime.session_id, "root": root, "message": message
                        }),
                    );
                }
                Ok(None) => {
                    seen.insert(key);
                }
                Err(error) => {
                    codex_diagnostics::event(
                        "commit.write_failed",
                        json!({"sessionId": runtime.session_id, "error": error}),
                    );
                    let _ = app.emit(
                        "codex-commit-draft",
                        json!({"sessionId": runtime.session_id, "error": error}),
                    );
                }
            }
        })
        .await;
    }
    let body = if runtime.browser_automation
        && method == axum::http::Method::POST
        && uri.path().trim_end_matches('/').ends_with("/responses")
    {
        match browser_request_body(
            &body,
            headers
                .get(header::CONTENT_ENCODING)
                .and_then(|value| value.to_str().ok()),
        ) {
            Ok(body) => {
                headers.remove(header::CONTENT_ENCODING);
                headers.remove(header::CONTENT_LENGTH);
                bytes::Bytes::from(body)
            }
            Err(error) => return response_error(StatusCode::BAD_REQUEST, &error),
        }
    } else {
        body
    };
    let request_bytes = body.len() as u64;
    let (request_body, request_truncated) = captured_body(
        &body[..body.len().min(MAX_CAPTURE_BYTES)],
        request_bytes,
        headers
            .get(header::CONTENT_ENCODING)
            .and_then(|value| value.to_str().ok()),
    );
    let mut request_message = Arc::new(format!(
        "{method_text} {shown_url}\r\n{}\r\n\r\n{request_body}",
        display_headers(&headers)
    ));
    let request_id = push_capture(
        &runtime.captures,
        CodexProxyRequest {
            id: 0,
            revision: 0,
            request_revision: 0,
            url: shown_url.clone(),
            method: method_text.clone(),
            status: None,
            started_at,
            time_ms: 0,
            failed: false,
            stream_state: "receiving".into(),
            ping_count: 0,
            attempt_number: 0,
            request_bytes,
            response_bytes: 0,
            request_message: request_message.clone(),
            response_message: "[正在等待上游响应]".into(),
            truncated: request_truncated,
            in_flight: true,
            archived: false,
            archive_pending: false,
            archive_error: None,
        },
    );
    codex_diagnostics::event(
        "request.accepted",
        json!({
            "requestId": request_id, "bodyHash": blake3::hash(&body).to_hex().to_string(),
            "url": shown_url, "requestBytes": request_bytes,
        }),
    );

    let request = RoutedRequest {
        method: &method,
        target: &target,
        uri: &uri,
        headers: &headers,
        body,
    };
    let mut attempt_number = 0;
    let forwarded = match send_upstream(&runtime, request, request_id, &mut attempt_number).await {
        Ok(response) => response,
        Err(error) => {
            let elapsed = started.elapsed().as_millis() as u64;
            let response_message = format!("502 Bad Gateway\r\n\r\n{error}");
            push_capture(
                &runtime.captures,
                CodexProxyRequest {
                    id: request_id,
                    revision: 0,
                    request_revision: 0,
                    url: shown_url,
                    method: method_text,
                    status: Some(502),
                    started_at,
                    time_ms: elapsed,
                    failed: true,
                    stream_state: "error".into(),
                    ping_count: 0,
                    attempt_number,
                    request_bytes,
                    response_bytes: 0,
                    request_message,
                    response_message,
                    truncated: request_truncated,
                    in_flight: false,
                    archived: false,
                    archive_pending: false,
                    archive_error: None,
                },
            );
            return response_error(StatusCode::BAD_GATEWAY, &error);
        }
    };

    shown_url = safe_url(&forwarded.target);
    if !forwarded.attempts.is_empty() {
        Arc::make_mut(&mut request_message).push_str(&forwarded.attempts);
    }
    let response = forwarded.response;
    let mut watch = forwarded.watch;

    let status = response.status();
    if !status.is_success() {
        watch = ResponseWatch::default();
    }
    let sse = watch_sse(&response).then(SseWatch::default);
    let response_headers = response.headers().clone();
    let response_header_text = display_headers(&response_headers);
    let response_stream: Pin<Box<dyn Stream<Item = Result<bytes::Bytes, reqwest::Error>> + Send>> =
        Box::pin(
            stream::iter(forwarded.first_chunk.into_iter().map(Ok)).chain(response.bytes_stream()),
        );
    let mut capture = ResponseCapture {
        id: request_id,
        stream: response_stream,
        store: runtime.captures,
        method: method_text,
        url: shown_url,
        status: status.as_u16(),
        attempt_number,
        started_at,
        started,
        request_bytes,
        response_bytes: 0,
        request_message,
        response_headers: response_header_text,
        response_encoding: response_headers
            .get(header::CONTENT_ENCODING)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned),
        response_body: Vec::new(),
        ping_count: 0,
        truncated: request_truncated,
        finished: false,
        published_at: Instant::now(),
    };
    capture.publish(None);
    let output = stream::unfold(
        (capture, sse, None::<String>),
        move |(mut state, mut sse, stalled)| async move {
            if state.finished {
                return None;
            }
            let next = match stalled {
                Some(error) => Err(error),
                None => watch
                    .with_idle_limit(state.next_chunk())
                    .await
                    .and_then(std::convert::identity),
            };
            match next {
                Ok(Some(chunk)) => {
                    let stalled = sse.as_mut().and_then(|sse| {
                        let result = sse.inspect(&chunk, watch.ping_limit, false);
                        state.ping_count = sse.pings;
                        result.err()
                    });
                    if stalled.is_some() {
                        state.stream = Box::pin(stream::empty());
                    }
                    if state.response_bytes == 0 {
                        codex_diagnostics::event(
                            "stream.first_chunk",
                            json!({
                                "requestId": state.id, "elapsedMs": state.started.elapsed().as_millis() as u64,
                                "bytes": chunk.len(),
                            }),
                        );
                    }
                    state.response_bytes += chunk.len() as u64;
                    let remaining = MAX_CAPTURE_BYTES.saturating_sub(state.response_body.len());
                    let keep = remaining.min(chunk.len());
                    state.response_body.extend_from_slice(&chunk[..keep]);
                    if keep < chunk.len() {
                        state.truncated = true;
                    }
                    if state.published_at.elapsed() >= std::time::Duration::from_secs(1) {
                        state.publish(None);
                        state.published_at = Instant::now();
                    }
                    Some((Ok::<_, std::io::Error>(chunk), (state, sse, stalled)))
                }
                Err(error_text) => {
                    state.stream = Box::pin(stream::empty());
                    state.complete(Some(&error_text));
                    Some((Err(std::io::Error::other(error_text)), (state, sse, None)))
                }
                Ok(None) => {
                    state.complete(None);
                    None
                }
            }
        },
    );
    let mut outgoing = Response::new(Body::from_stream(output));
    *outgoing.status_mut() = status;
    for (name, value) in response_headers.iter() {
        if is_hop_header(name.as_str()) {
            continue;
        }
        if let Ok(name) = HeaderName::from_bytes(name.as_str().as_bytes()) {
            outgoing.headers_mut().append(name, value.clone());
        }
    }
    outgoing
}

struct ResponseCapture {
    id: i64,
    stream: Pin<Box<dyn Stream<Item = Result<bytes::Bytes, reqwest::Error>> + Send>>,
    store: Arc<CaptureStore>,
    method: String,
    url: String,
    status: u16,
    attempt_number: u32,
    started_at: i64,
    started: Instant,
    request_bytes: u64,
    response_bytes: u64,
    request_message: Arc<String>,
    response_headers: String,
    response_encoding: Option<String>,
    response_body: Vec<u8>,
    ping_count: u32,
    truncated: bool,
    finished: bool,
    published_at: Instant,
}

// 只识别完整 SSE 帧中的顶层事件，避免正文文本或尚未收完的事件造成误判。
fn sse_outcome(body: &str) -> Option<bool> {
    let normalized = body.replace("\r\n", "\n").replace('\r', "\n");
    let mut outcome = None;
    let mut frames = normalized.split("\n\n").peekable();
    while let Some(frame) = frames.next() {
        if frames.peek().is_none() {
            break;
        }
        let data = frame
            .lines()
            .filter_map(|line| {
                line.strip_prefix("data:")
                    .map(|value| value.strip_prefix(' ').unwrap_or(value))
            })
            .collect::<Vec<_>>()
            .join("\n");
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(&data) {
            match value.get("type").and_then(serde_json::Value::as_str) {
                Some("response.completed") if outcome != Some(false) => outcome = Some(true),
                Some("response.failed" | "response.incomplete" | "error") => outcome = Some(false),
                _ => {}
            }
        }
    }
    outcome
}

fn response_state(
    status: u16,
    finished: bool,
    sse: bool,
    body: &str,
    error: Option<&str>,
) -> &'static str {
    let outcome = if sse { sse_outcome(body) } else { None };
    if status >= 400 || outcome == Some(false) {
        "error"
    } else if !finished {
        "receiving"
    } else if outcome == Some(true) {
        "completed"
    } else if error == Some("客户端已断开连接") {
        "closed"
    } else if error.is_some() {
        "error"
    } else if sse {
        "unconfirmed"
    } else {
        "completed"
    }
}

impl ResponseCapture {
    async fn next_chunk(&mut self) -> Result<Option<bytes::Bytes>, String> {
        loop {
            if let Ok(next) =
                tokio::time::timeout(Duration::from_secs(15), self.stream.next()).await
            {
                return next
                    .transpose()
                    .map_err(|error| error.without_url().to_string());
            }
            codex_diagnostics::event(
                "stream.waiting",
                json!({
                    "requestId": self.id, "elapsedMs": self.started.elapsed().as_millis() as u64,
                    "responseBytes": self.response_bytes,
                }),
            );
        }
    }

    fn complete(&mut self, error: Option<&str>) {
        codex_diagnostics::event(
            "stream.finished",
            json!({
                "requestId": self.id, "elapsedMs": self.started.elapsed().as_millis() as u64,
                "responseBytes": self.response_bytes, "error": error,
            }),
        );
        self.finished = true;
        self.publish(error);
    }

    fn publish(&mut self, error: Option<&str>) {
        let (body, body_truncated) = captured_body(
            &self.response_body,
            self.response_bytes,
            self.response_encoding.as_deref(),
        );
        let stream_state = response_state(
            self.status,
            self.finished,
            self.response_headers
                .to_ascii_lowercase()
                .contains("text/event-stream"),
            &body,
            error,
        );
        let response_message = format!(
            "{} {}\r\n{}\r\n\r\n{}{}",
            self.status,
            StatusCode::from_u16(self.status)
                .unwrap_or(StatusCode::OK)
                .canonical_reason()
                .unwrap_or(""),
            self.response_headers,
            body,
            error
                .map(|value| format!("\r\n\r\n[响应流中断：{value}]"))
                .unwrap_or_default()
        );
        self.id = push_capture(
            &self.store,
            CodexProxyRequest {
                id: self.id,
                revision: 0,
                request_revision: 0,
                url: self.url.clone(),
                method: self.method.clone(),
                status: Some(self.status),
                started_at: self.started_at,
                time_ms: self.started.elapsed().as_millis() as u64,
                failed: stream_state == "error",
                stream_state: stream_state.into(),
                ping_count: self.ping_count,
                attempt_number: self.attempt_number,
                request_bytes: self.request_bytes,
                response_bytes: self.response_bytes,
                request_message: self.request_message.clone(),
                response_message,
                truncated: self.truncated || body_truncated,
                in_flight: !self.finished,
                archived: false,
                archive_pending: false,
                archive_error: None,
            },
        );
    }
}

impl Drop for ResponseCapture {
    fn drop(&mut self) {
        if !self.finished {
            self.complete(Some("客户端已断开连接"));
        }
    }
}

// 从结构化用户消息提取内容，使用历史前缀去重。
fn user_submission(value: &serde_json::Value) -> Option<(String, String)> {
    let input = value
        .get("input")
        .or_else(|| value.get("messages"))?
        .as_array()?;
    let index = input.iter().rposition(|item| item["role"] == "user")?;
    // 标题生成也是 user 角色的请求，但不是用户提交的新消息。
    let is_title_prompt = |text: &str| {
        text.trim_start()
            .starts_with("Generate a concise, single-line task title")
            && text.contains("Do not answer the request.")
    };
    if value["instructions"].as_str().is_some_and(is_title_prompt)
        || input.iter().enumerate().any(|(position, item)| {
            if position != index && item["role"] != "developer" && item["role"] != "system" {
                return false;
            }
            let content = &item["content"];
            content.as_str().is_some_and(is_title_prompt)
                || content.as_array().is_some_and(|parts| {
                    parts
                        .iter()
                        .any(|part| part["text"].as_str().is_some_and(is_title_prompt))
                })
        })
    {
        return None;
    }
    let content = &input[index]["content"];
    let message = if let Some(text) = content.as_str() {
        text.to_owned()
    } else {
        content
            .as_array()?
            .iter()
            .filter(|part| part["type"] == "input_text" || part["type"] == "text")
            .filter_map(|part| part["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n")
    };
    let text = message.trim();
    if text.is_empty()
        || text.starts_with("<environment_context>")
        || text.starts_with("# AGENTS.md instructions")
    {
        return None;
    }
    let prefix = serde_json::to_vec(&input[..=index]).ok()?;
    Some((blake3::hash(&prefix).to_hex().to_string(), message))
}

pub(super) async fn prepare_launch(
    app: tauri::AppHandle,
    session_id: String,
    root: Option<String>,
    workspace: Option<String>,
    state: &CodexProxyState,
    browser_automation: bool,
) -> Result<Vec<String>, String> {
    let (provider_id, upstream, use_webscout_search, newline_override) =
        tauri::async_runtime::spawn_blocking(|| {
            let config = launch_config()?;
            let (provider_id, upstream) = current_provider(&config)?;
            let routing = super::codex_settings::api_routing()?;
            let newline_override = super::codex_settings::default_newline_override(&config);
            Ok::<_, String>((
                provider_id,
                upstream,
                routing.use_webscout_search,
                newline_override,
            ))
        })
        .await
        .map_err(|error| error.to_string())??;
    if !provider_id
        .bytes()
        .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
        || provider_id.is_empty()
    {
        return Err("Codex 捕获代理配置无效".into());
    }
    if let Some(root) = root {
        state
            .contexts
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(session_id.clone(), (root, workspace));
    }
    start_publisher(&state.captures, app.clone());
    let proxy_base_url =
        ensure_proxy(state, upstream, Some(app), session_id, browser_automation).await?;
    codex_diagnostics::event(
        "proxy.prepared",
        json!({ "providerId": provider_id, "proxyBaseUrl": proxy_base_url }),
    );
    let mut overrides = launch_overrides(&provider_id, &proxy_base_url);
    if let Some(newline_override) = newline_override {
        overrides.extend(["-c".into(), newline_override]);
    }
    if use_webscout_search {
        overrides.extend([
            "-c".into(),
            r#"web_search="disabled""#.into(),
            "-c".into(),
            r#"mcp_servers.nexusdesk-webscout={command="python",args=["-m","webscout_mcp","serve"]}"#
                .into(),
        ]);
    }
    Ok(overrides)
}

fn launch_overrides(provider: &str, url: &str) -> Vec<String> {
    if provider == "openai" {
        vec!["-c".into(), format!("openai_base_url=\"{url}\"")]
    } else {
        vec![
            "-c".into(),
            format!("model_providers.{provider}.base_url=\"{url}\""),
            "-c".into(),
            format!("model_providers.{provider}.supports_websockets=false"),
        ]
    }
}

fn start_publisher(store: &Arc<CaptureStore>, app: tauri::AppHandle) {
    let mut publisher = store.publisher.lock().unwrap_or_else(|e| e.into_inner());
    if publisher.as_ref().is_some_and(|task| !task.is_finished()) {
        return;
    }
    let weak = Arc::downgrade(store);
    *publisher = Some(tokio::spawn(async move {
        let mut cursor = None;
        let mut retry = tokio::time::interval(std::time::Duration::from_secs(5));
        retry.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            let Some(store) = weak.upgrade() else {
                break;
            };
            tokio::select! {
                _ = retry.tick() => {
                    archive_unsaved(&store, false);
                    continue;
                }
                _ = store.changed.notified() => {
                    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                }
            }
            let batch = capture_batch(&store, cursor);
            if !batch.requests.is_empty() && app.emit("codex-proxy-requests", &batch).is_ok() {
                cursor = Some(batch.cursor);
            }
        }
    }));
}

#[tauri::command]
pub async fn codex_proxy_stop(
    session_id: String,
    state: TauriState<'_, CodexProxyState>,
) -> Result<(), String> {
    stop_session(&state, &session_id).await;
    Ok(())
}

async fn stop_session(state: &CodexProxyState, session_id: &str) {
    state
        .contexts
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(session_id);
    state
        .proxies
        .lock()
        .await
        .retain(|(_, id), _| id != session_id);
}

async fn ensure_proxy(
    state: &CodexProxyState,
    upstream: Option<Url>,
    app: Option<tauri::AppHandle>,
    session_id: String,
    browser_automation: bool,
) -> Result<String, String> {
    let key = (upstream.clone(), session_id.clone());
    let mut proxies = state.proxies.lock().await;
    if let Some(running) = proxies
        .get(&key)
        .filter(|running| !running.task.is_finished())
    {
        return Ok(running.base_url.clone());
    }

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|error| error.to_string())?;
    let address = listener.local_addr().map_err(|error| error.to_string())?;
    let proxy_base_url = format!("http://{address}");
    let runtime = ProxyRuntime {
        browser_automation,
        app,
        session_id,
        submissions: Default::default(),
        upstream: upstream.clone(),
        client: reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|error| error.to_string())?,
        captures: state.captures.clone(),
    };
    let app = Router::new()
        .fallback(any(forward_request))
        .with_state(runtime);
    let task = tokio::spawn(async move {
        if let Err(error) = axum::serve(listener, app).await {
            log::error!("Codex local proxy stopped: {error}");
        }
    });
    proxies.insert(
        key,
        RunningProxy {
            base_url: proxy_base_url.clone(),
            task,
        },
    );
    Ok(proxy_base_url)
}

#[tauri::command]
pub fn codex_proxy_requests(
    cursor: Option<i64>,
    state: TauriState<'_, CodexProxyState>,
) -> ProxyBatch {
    capture_batch(&state.captures, cursor)
}

fn capture_batch(store: &CaptureStore, cursor: Option<i64>) -> ProxyBatch {
    let items = store
        .requests
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let latest = store.next_id.load(Ordering::Relaxed);
    let start = cursor.filter(|value| *value <= latest).unwrap_or(0);
    let mut requests = items
        .values()
        .filter(|item| item.revision > start)
        .map(|item| ProxyUpdate {
            record: item.clone(),
            request_message: (!item.archived
                && item.archive_error.is_none()
                && item.request_revision > start)
                .then(|| item.request_message.clone()),
        })
        .collect::<Vec<_>>();
    requests.sort_unstable_by_key(|update| update.record.revision);
    ProxyBatch {
        cursor: latest,
        requests,
    }
}

#[cfg(test)]
mod submission_tests {
    use super::*;

    #[test]
    fn retained_archive_budget_discards_oldest_failed_body_and_preserves_pending_write() {
        let store = Arc::new(CaptureStore::default());
        let ids = (0..3)
            .map(|_| {
                push_capture(
                    &store,
                    CodexProxyRequest {
                        id: 0,
                        revision: 0,
                        request_revision: 0,
                        url: "/responses".into(),
                        method: "POST".into(),
                        status: Some(200),
                        started_at: 1,
                        time_ms: 2,
                        failed: false,
                        stream_state: "completed".into(),
                        ping_count: 0,
                        attempt_number: 1,
                        request_bytes: 1,
                        response_bytes: 0,
                        request_message: Arc::new("x".into()),
                        response_message: String::new(),
                        truncated: false,
                        in_flight: false,
                        archived: false,
                        archive_pending: false,
                        archive_error: None,
                    },
                )
            })
            .collect::<Vec<_>>();
        let mut items = store.requests.lock().unwrap();
        let mut latest = items.remove(&ids[2]).unwrap();
        let mut retained = store.retained_archives.lock().unwrap();
        retained.remove(latest.revision);
        items.get_mut(&ids[0]).unwrap().archive_pending = true;
        retained.retain(&mut latest, &mut items, &store.next_id, 2);
        assert_eq!(retained.bytes, 2);
        assert_eq!(items[&ids[0]].request_message.as_str(), "x");
        assert!(items[&ids[1]].archive_error.is_some());
        assert!(items[&ids[1]].request_message.is_empty());
        assert!(latest.archive_error.is_none());
    }

    #[test]
    fn archive_acknowledgement_releases_bodies_without_removing_rows() {
        let store = Arc::new(CaptureStore::default());
        let mut ids = Vec::new();
        for _ in 0..13 {
            ids.push(push_capture(
                &store,
                CodexProxyRequest {
                    id: 0,
                    revision: 0,
                    request_revision: 0,
                    url: "https://example.test/responses".into(),
                    method: "POST".into(),
                    status: Some(200),
                    started_at: 1,
                    time_ms: 2,
                    failed: false,
                    stream_state: "completed".into(),
                    ping_count: 0,
                    attempt_number: 1,
                    request_bytes: 7,
                    response_bytes: 8,
                    request_message: Arc::new("request".into()),
                    response_message: "response".into(),
                    truncated: false,
                    in_flight: false,
                    archived: false,
                    archive_pending: false,
                    archive_error: None,
                },
            ));
        }
        let before = capture_batch(&store, None);
        for update in &before.requests {
            let item = &update.record;
            store.finish_archive(item.id, item.revision, false);
        }
        for update in &capture_batch(&store, None).requests {
            assert_eq!(update.record.response_message, "response");
            assert_eq!(update.request_message.as_deref().unwrap(), "request");
        }
        for update in &before.requests {
            let item = &update.record;
            store.finish_archive(item.id, item.revision, true);
        }
        let archived = capture_batch(&store, Some(before.cursor));
        assert_eq!(archived.requests.len(), ids.len());
        for (update, id) in archived.requests.iter().zip(ids) {
            assert_eq!(update.record.id, id);
            assert_eq!(update.record.status, Some(200));
            assert_eq!(update.record.response_bytes, 8);
            assert!(update.record.archived);
            assert!(update.record.request_message.is_empty());
            assert!(update.record.response_message.is_empty());
            assert!(update.request_message.is_none());
        }
        assert_eq!(capture_batch(&store, None).requests.len(), 13);
    }

    #[test]
    fn browser_rules_preserve_user_input_and_survive_new_conversations() {
        for input in ["first request", "new conversation"] {
            let original = json!({"instructions":"existing rules", "input":[{"role":"user", "content":input}], "stream":true});
            let body = browser_request_body(&serde_json::to_vec(&original).unwrap(), None).unwrap();
            let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(value["input"], original["input"]);
            assert_eq!(value["stream"], true);
            let instructions = value["instructions"].as_str().unwrap();
            assert!(instructions.starts_with("existing rules"));
            assert!(instructions.contains(BROWSER_PROMPT));
            assert_eq!(user_submission(&value), user_submission(&original));
            assert_eq!(browser_request_body(&body, None).unwrap(), body);
        }
    }

    #[test]
    fn browser_rules_support_compressed_requests_and_tool_continuations() {
        use std::io::Write;
        let original =
            json!({"input":[{"type":"function_call_output", "call_id":"call", "output":"done"}]});
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        encoder
            .write_all(&serde_json::to_vec(&original).unwrap())
            .unwrap();
        let body = browser_request_body(&encoder.finish().unwrap(), Some("gzip")).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["input"], original["input"]);
        assert!(
            value["instructions"]
                .as_str()
                .unwrap()
                .contains(BROWSER_PROMPT)
        );
    }

    #[test]
    fn excludes_internal_title_requests_without_losing_user_text() {
        let prompt = "Generate a concise, single-line task title of at most 36 characters and under five words where possible. Start with an imperative verb. Capitalize only the first word unless the user's language, proper nouns, acronyms, or code terms require otherwise. Preserve ticket references exactly. Write in the user's language. Do not use quotes, markdown, or trailing punctuation. Do not answer the request.\n\nUser prompt:\nwho are you";
        let user = json!({"role":"user", "content":"who are you"});
        assert_eq!(
            user_submission(&json!({"input":[user]})).unwrap().1,
            "who are you"
        );
        assert!(user_submission(&json!({"input":[{"role":"user", "content":prompt}]})).is_none());
        assert!(user_submission(&json!({"input":[{"role":"user", "content":[{"type":"input_text", "text":prompt}]}]})).is_none());
        assert!(user_submission(&json!({"instructions":prompt, "input":[user]})).is_none());
        assert!(
            user_submission(&json!({"messages":[{"role":"system", "content":prompt}, user]}))
                .is_none()
        );
        let next = json!({"input":[{"role":"user", "content":prompt}, user]});
        assert_eq!(user_submission(&next).unwrap().1, "who are you");
        let ordinary = "Please explain this text:\nUser prompt:\nwho are you";
        assert_eq!(
            user_submission(&json!({"input":[{"role":"user", "content":ordinary}]}))
                .unwrap()
                .1,
            ordinary
        );
    }

    #[test]
    fn captures_user_text_and_ignores_tool_retries() {
        let first = json!({"input": [{"role":"user", "content":[{"type":"input_text", "text":"first\nsecond"}]}]});
        let captured = user_submission(&first).unwrap();
        assert_eq!(captured.1, "first\nsecond");
        let retry = json!({"input": [first["input"][0].clone(), {"role":"assistant", "content":"working"}, {"type":"function_call_output", "output":"done"}]});
        assert_eq!(user_submission(&retry), Some(captured.clone()));
        let repeated = json!({"input": [first["input"][0].clone(), {"role":"assistant", "content":"done"}, first["input"][0].clone()]});
        assert_ne!(user_submission(&repeated).unwrap().0, captured.0);
        assert!(
            user_submission(&json!({"input":[{"role":"developer","content":"instructions"}]}))
                .is_none()
        );
        assert!(user_submission(&json!({"input":[{"role":"user","content":[{"type":"input_image","image_url":"image"}]}]})).is_none());
    }
}

fn draft_lock() -> &'static Mutex<()> {
    static LOCK: std::sync::OnceLock<Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn draft_path(root: &str) -> Result<std::path::PathBuf, String> {
    Ok(
        std::path::PathBuf::from(crate::core::git::repository_git_dir(root)?)
            .join("nexusdesk_commit_msg.txt"),
    )
}

#[tauri::command]
pub fn codex_commit_draft_save(root: String, message: String) -> Result<(), String> {
    let _guard = draft_lock().lock().unwrap_or_else(|e| e.into_inner());
    std::fs::write(draft_path(&root)?, message).map_err(|e| e.to_string())
}

fn append_commit_draft(
    root: &str,
    workspace: Option<&str>,
    message: &str,
) -> Result<Option<(String, String)>, String> {
    if message.trim().is_empty() || message.trim_start().starts_with('/') {
        return Ok(None);
    }
    let _guard = draft_lock().lock().unwrap_or_else(|e| e.into_inner());
    let path = draft_path(root)?;
    let root = workspace
        .filter(|workspace| draft_path(workspace).is_ok_and(|other| other == path))
        .unwrap_or(root);
    let current = match std::fs::read_to_string(&path) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(error.to_string()),
    };
    let mut current_lines = current.trim_end_matches(['\r', '\n']).lines().rev();
    if message
        .trim_end_matches(['\r', '\n'])
        .lines()
        .rev()
        .all(|line| current_lines.next() == Some(line))
    {
        return Ok(None);
    }
    let next = if current.trim().is_empty() {
        message.into()
    } else {
        format!("{current}\n{message}")
    };
    std::fs::write(path, &next).map_err(|e| e.to_string())?;
    Ok(Some((root.into(), next)))
}
