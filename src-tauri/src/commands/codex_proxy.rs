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
use std::{
    collections::{HashMap, VecDeque},
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicI64, Ordering},
    },
    time::Instant,
};
use tauri::State as TauriState;

const MAX_REQUEST_BYTES: usize = 128 * 1024 * 1024;
const MAX_CAPTURE_BYTES: usize = 16 * 1024 * 1024;
const MAX_RECORDS: usize = 12;
static NEXT_REQUEST_ID: AtomicI64 = AtomicI64::new(1);
static NEXT_REVISION: AtomicI64 = AtomicI64::new(1);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexProxyRequest {
    id: i64,
    #[serde(skip)]
    revision: i64,
    url: String,
    method: String,
    status: Option<u16>,
    started_at: i64,
    time_ms: u64,
    failed: bool,
    stream_state: String,
    request_bytes: u64,
    response_bytes: u64,
    request_message: String,
    response_message: String,
    truncated: bool,
    in_flight: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureRoute {
    proxy_base_url: String,
    provider_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyBatch {
    cursor: i64,
    requests: Vec<CodexProxyRequest>,
}

#[derive(Default)]
struct CaptureStore {
    next_id: AtomicI64,
    requests: Mutex<VecDeque<CodexProxyRequest>>,
}

#[derive(Clone)]
struct ProxyRuntime {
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
    proxies: tokio::sync::Mutex<HashMap<Option<Url>, RunningProxy>>,
    captures: Arc<CaptureStore>,
}

fn current_provider() -> Result<(String, Option<Url>), String> {
    let root = std::env::var_os("CODEX_HOME")
        .map(std::path::PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".codex")));
    let Some(root) = root else {
        return Ok(("openai".into(), None));
    };
    let source = match std::fs::read_to_string(root.join("config.toml")) {
        Ok(source) => source,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(format!("无法读取 Codex 配置：{error}")),
    };
    let config = source.parse::<toml::Value>().map_err(|error| {
        format!(
            "无法解析 Codex 配置（第 {} 字节）",
            error.span().map_or(0, |span| span.start)
        )
    })?;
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

// Decode only the diagnostic copy. The bytes sent upstream stay untouched,
// including Codex versions that compress JSON requests with zstd.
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

fn push_capture(store: &CaptureStore, mut request: CodexProxyRequest) -> i64 {
    if request.id == 0 {
        request.id = NEXT_REQUEST_ID.fetch_add(1, Ordering::Relaxed);
    }
    let id = request.id;
    let mut items = store
        .requests
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    request.revision = NEXT_REVISION.fetch_add(1, Ordering::Relaxed);
    store.next_id.store(request.revision, Ordering::Relaxed);
    items.retain(|item| item.id != id);
    items.push_back(request);
    while items.len() > MAX_RECORDS {
        items.pop_front();
    }
    id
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

fn fallback_body(body: &[u8], encoding: Option<&str>, model: &str) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let mut reader: Box<dyn Read + '_> =
        match encoding.unwrap_or("").trim().to_ascii_lowercase().as_str() {
            "" | "identity" => Box::new(body),
            "gzip" => Box::new(flate2::read::GzDecoder::new(body)),
            "deflate" => Box::new(flate2::read::ZlibDecoder::new(body)),
            "zstd" => {
                Box::new(zstd::stream::read::Decoder::new(body).map_err(|_| "无法解压降级请求")?)
            }
            _ => return Err("不支持此请求压缩格式的自动降级".into()),
        };
    let mut decoded = Vec::new();
    reader
        .by_ref()
        .take((MAX_REQUEST_BYTES + 1) as u64)
        .read_to_end(&mut decoded)
        .map_err(|_| "无法解压降级请求")?;
    if decoded.len() > MAX_REQUEST_BYTES {
        return Err("降级请求解压后超过大小限制".into());
    }
    let mut value: serde_json::Value =
        serde_json::from_slice(&decoded).map_err(|_| "自动降级仅支持 JSON 请求")?;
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

struct ForwardedResponse {
    response: reqwest::Response,
    first_chunk: Option<bytes::Bytes>,
    target: Url,
    attempts: String,
}

async fn send_upstream(
    runtime: &ProxyRuntime,
    method: &axum::http::Method,
    target: &Url,
    uri: &axum::http::Uri,
    headers: &HeaderMap,
    body: bytes::Bytes,
) -> Result<ForwardedResponse, String> {
    let routing = tauri::async_runtime::spawn_blocking(super::codex_settings::api_routing)
        .await
        .map_err(|_| "无法读取降级设置")??;
    send_routed(runtime, method, target, uri, headers, body, &routing).await
}

async fn send_routed(
    runtime: &ProxyRuntime,
    method: &axum::http::Method,
    target: &Url,
    uri: &axum::http::Uri,
    headers: &HeaderMap,
    body: bytes::Bytes,
    routing: &super::codex_settings::ApiRouting,
) -> Result<ForwardedResponse, String> {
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
    let eligible = (routing.timeout_fallback || routing.error_fallback)
        && method == axum::http::Method::POST
        && uri.path().trim_end_matches('/').ends_with("/responses")
        && managed;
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
        let credentials =
            backup.or_else(|| primary.filter(|profile| managed && profile.id != "legacy"));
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
        let mut outgoing = runtime
            .client
            .request(method.clone(), destination.clone())
            .body(payload);
        for (name, value) in headers {
            if is_hop_header(name.as_str())
                || name == header::CONTENT_LENGTH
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
        let send = async {
            let mut response = outgoing
                .send()
                .await
                .map_err(|error| (error.is_timeout(), error.without_url().to_string()))?;
            let first_chunk = if eligible && response.status().is_success() {
                response
                    .chunk()
                    .await
                    .map_err(|error| (error.is_timeout(), error.without_url().to_string()))?
            } else {
                None
            };
            Ok::<_, (bool, String)>((response, first_chunk))
        };
        let result = if eligible {
            tokio::time::timeout(
                std::time::Duration::from_secs(routing.timeout_seconds),
                send,
            )
            .await
            .unwrap_or_else(|_| Err((true, "等待上游响应超时".into())))
        } else {
            send.await
        };
        match result {
            Ok((response, first_chunk)) => {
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
                return Ok(ForwardedResponse {
                    response,
                    first_chunk,
                    target: destination,
                    attempts,
                });
            }
            Err((timed_out, error)) => {
                attempts.push_str(&format!("\n[{}：{}]", safe_url(&destination), error));
                if !eligible || index + 1 == count {
                    return Err(attempts);
                }
                if timed_out && routing.timeout_fallback {
                    index += 1;
                    errors = 0;
                } else if routing.error_fallback {
                    errors += 1;
                    attempts.push_str(&format!("\n[错误 {}/{}]", errors, routing.error_limit));
                    if errors >= routing.error_limit {
                        index += 1;
                        errors = 0;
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
    let headers = request.headers().clone();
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
    let request_bytes = body.len() as u64;
    let (request_body, request_truncated) = captured_body(
        &body[..body.len().min(MAX_CAPTURE_BYTES)],
        request_bytes,
        headers
            .get(header::CONTENT_ENCODING)
            .and_then(|value| value.to_str().ok()),
    );
    let mut request_message = format!(
        "{method_text} {shown_url}\r\n{}\r\n\r\n{request_body}",
        display_headers(&headers)
    );
    let request_id = push_capture(
        &runtime.captures,
        CodexProxyRequest {
            id: 0,
            revision: 0,
            url: shown_url.clone(),
            method: method_text.clone(),
            status: None,
            started_at,
            time_ms: 0,
            failed: false,
            stream_state: "receiving".into(),
            request_bytes,
            response_bytes: 0,
            request_message: request_message.clone(),
            response_message: "[正在等待上游响应]".into(),
            truncated: request_truncated,
            in_flight: true,
        },
    );

    let forwarded = match send_upstream(&runtime, &method, &target, &uri, &headers, body).await {
        Ok(response) => response,
        Err(error) => {
            let elapsed = started.elapsed().as_millis() as u64;
            let response_message = format!("502 Bad Gateway\r\n\r\n{error}");
            push_capture(
                &runtime.captures,
                CodexProxyRequest {
                    id: request_id,
                    revision: 0,
                    url: shown_url,
                    method: method_text,
                    status: Some(502),
                    started_at,
                    time_ms: elapsed,
                    failed: true,
                    stream_state: "error".into(),
                    request_bytes,
                    response_bytes: 0,
                    request_message,
                    response_message,
                    truncated: request_truncated,
                    in_flight: false,
                },
            );
            return response_error(StatusCode::BAD_GATEWAY, &error.to_string());
        }
    };

    shown_url = safe_url(&forwarded.target);
    request_message.push_str(&forwarded.attempts);
    let response = forwarded.response;

    let status = response.status();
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
        truncated: request_truncated,
        finished: false,
        published_at: Instant::now(),
    };
    capture.publish(None);
    let output = stream::unfold(capture, |mut state| async move {
        if state.finished {
            return None;
        }
        match state.stream.next().await {
            Some(Ok(chunk)) => {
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
                Some((Ok::<_, std::io::Error>(chunk), state))
            }
            Some(Err(error)) => {
                let error_text = error.without_url().to_string();
                state.complete(Some(&error_text));
                Some((Err(std::io::Error::other(error_text)), state))
            }
            None => {
                state.complete(None);
                None
            }
        }
    });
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
    started_at: i64,
    started: Instant,
    request_bytes: u64,
    response_bytes: u64,
    request_message: String,
    response_headers: String,
    response_encoding: Option<String>,
    response_body: Vec<u8>,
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
    fn complete(&mut self, error: Option<&str>) {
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
                url: self.url.clone(),
                method: self.method.clone(),
                status: Some(self.status),
                started_at: self.started_at,
                time_ms: self.started.elapsed().as_millis() as u64,
                failed: stream_state == "error",
                stream_state: stream_state.into(),
                request_bytes: self.request_bytes,
                response_bytes: self.response_bytes,
                request_message: self.request_message.clone(),
                response_message,
                truncated: self.truncated || body_truncated,
                in_flight: !self.finished,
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

#[tauri::command]
pub async fn codex_proxy_start(
    state: TauriState<'_, CodexProxyState>,
) -> Result<CaptureRoute, String> {
    let (provider_id, upstream) = tauri::async_runtime::spawn_blocking(current_provider)
        .await
        .map_err(|error| error.to_string())??;
    let proxy_base_url = ensure_proxy(&state, upstream).await?;
    Ok(CaptureRoute {
        proxy_base_url,
        provider_id,
    })
}

async fn ensure_proxy(state: &CodexProxyState, upstream: Option<Url>) -> Result<String, String> {
    let mut proxies = state.proxies.lock().await;
    if let Some(running) = proxies
        .get(&upstream)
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
        upstream,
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
    let items = state
        .captures
        .requests
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let latest = state.captures.next_id.load(Ordering::Relaxed);
    let start = cursor.filter(|value| *value <= latest).unwrap_or(0);
    let requests = items
        .iter()
        .filter(|item| item.revision > start)
        .cloned()
        .collect::<Vec<_>>();
    ProxyBatch {
        cursor: latest,
        requests,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn mock_upstream(
        delay: bool,
        calls: Arc<Mutex<Vec<(HeaderMap, Vec<u8>)>>>,
    ) -> (Url, tokio::task::JoinHandle<()>) {
        let app = Router::new().fallback(any(move |request: Request<Body>| {
            let calls = calls.clone();
            async move {
                let (parts, body) = request.into_parts();
                let bytes = to_bytes(body, MAX_REQUEST_BYTES).await.unwrap();
                calls.lock().unwrap().push((parts.headers, bytes.to_vec()));
                if delay {
                    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                }
                Response::new(Body::from("success"))
            }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let task = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (url, task)
    }

    #[tokio::test]
    async fn timeout_fallback_replaces_model_and_credentials_and_disabled_sends_once() {
        use super::super::codex_settings::{ApiProfile, ApiRouting};
        let primary_calls = Arc::new(Mutex::new(Vec::new()));
        let backup_calls = Arc::new(Mutex::new(Vec::new()));
        let (primary, primary_task) = mock_upstream(true, primary_calls.clone()).await;
        let (backup, backup_task) = mock_upstream(false, backup_calls.clone()).await;
        let runtime = ProxyRuntime {
            upstream: Some(primary.clone()),
            client: reqwest::Client::builder().no_proxy().build().unwrap(),
            captures: Arc::default(),
        };
        let mut routing = ApiRouting {
            profiles: vec![
                ApiProfile {
                    id: "legacy".into(),
                    proxy_url: primary.as_str().trim_end_matches('/').into(),
                    ..Default::default()
                },
                ApiProfile {
                    id: "backup".into(),
                    proxy_url: backup.to_string(),
                    model: "backup-model".into(),
                    api_key: Some("backup-key".into()),
                    ..Default::default()
                },
            ],
            active_profile_id: "legacy".into(),
            timeout_fallback: true,
            timeout_seconds: 1,
            ..Default::default()
        };
        let mut headers = HeaderMap::new();
        headers.insert(
            "authorization",
            HeaderValue::from_static("Bearer primary-key"),
        );
        headers.insert(
            "chatgpt-account-id",
            HeaderValue::from_static("primary-account"),
        );
        headers.insert("x-api-key", HeaderValue::from_static("primary-secret"));
        let uri = "/responses".parse().unwrap();
        let target = upstream_target(&primary, &uri);
        let body = bytes::Bytes::from_static(br#"{"model":"primary-model","input":"hello"}"#);
        let result = send_routed(
            &runtime,
            &axum::http::Method::POST,
            &target,
            &uri,
            &headers,
            body.clone(),
            &routing,
        )
        .await
        .unwrap();
        assert_eq!(result.first_chunk.unwrap(), "success");
        assert!(result.attempts.contains("超时"));
        {
            let calls = backup_calls.lock().unwrap();
            assert_eq!(calls.len(), 1);
            assert_eq!(calls[0].0["authorization"], "Bearer backup-key");
            assert!(!calls[0].0.contains_key("chatgpt-account-id"));
            assert!(!calls[0].0.contains_key("x-api-key"));
            let value: serde_json::Value = serde_json::from_slice(&calls[0].1).unwrap();
            assert_eq!(value["model"], "backup-model");
            assert_eq!(value["input"], "hello");
        }
        routing.timeout_fallback = false;
        let result = send_routed(
            &runtime,
            &axum::http::Method::POST,
            &target,
            &uri,
            &headers,
            body,
            &routing,
        )
        .await
        .unwrap();
        assert!(result.first_chunk.is_none());
        assert_eq!(result.response.text().await.unwrap(), "success");
        assert_eq!(backup_calls.lock().unwrap().len(), 1);
        assert_eq!(primary_calls.lock().unwrap().len(), 2);
        primary_task.abort();
        backup_task.abort();
    }

    #[test]
    fn fallback_rewrites_compressed_json_and_rejects_server_context() {
        let original = br#"{"model":"primary","input":"hello"}"#;
        let compressed = zstd::stream::encode_all(&original[..], 1).unwrap();
        let rewritten = fallback_body(&compressed, Some("zstd"), "backup").unwrap();
        let value: serde_json::Value = serde_json::from_slice(&rewritten).unwrap();
        assert_eq!(value["model"], "backup");
        assert_eq!(value["input"], "hello");
        assert!(fallback_body(br#"{"previous_response_id":"resp_123"}"#, None, "backup").is_err());
    }

    #[tokio::test]
    async fn error_limit_retries_then_falls_back_and_preserves_disabled_behavior() {
        use super::super::codex_settings::{ApiProfile, ApiRouting};
        use std::sync::atomic::AtomicUsize;
        let calls = Arc::new(AtomicUsize::new(0));
        let counter = calls.clone();
        let app = Router::new().fallback(any(move || {
            let counter = counter.clone();
            async move {
                let attempt = counter.fetch_add(1, Ordering::Relaxed);
                let mut response = Response::new(Body::from("primary"));
                if attempt < 2 {
                    *response.status_mut() = StatusCode::BAD_GATEWAY;
                }
                response
            }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let primary = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let task = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let backup_calls = Arc::new(Mutex::new(Vec::new()));
        let (backup, backup_task) = mock_upstream(false, backup_calls.clone()).await;
        let runtime = ProxyRuntime {
            upstream: Some(primary.clone()),
            client: reqwest::Client::builder().no_proxy().build().unwrap(),
            captures: Arc::default(),
        };
        let mut routing = ApiRouting {
            profiles: vec![
                ApiProfile {
                    id: "legacy".into(),
                    proxy_url: primary.to_string(),
                    ..Default::default()
                },
                ApiProfile {
                    id: "backup".into(),
                    proxy_url: backup.to_string(),
                    model: "backup".into(),
                    api_key: Some("key".into()),
                    ..Default::default()
                },
            ],
            active_profile_id: "legacy".into(),
            error_fallback: true,
            error_limit: 2,
            ..Default::default()
        };
        let uri = "/responses".parse().unwrap();
        let target = upstream_target(&primary, &uri);
        let body = bytes::Bytes::from_static(br#"{"model":"primary","input":"hello"}"#);
        let headers = HeaderMap::new();
        let result = send_routed(
            &runtime,
            &axum::http::Method::POST,
            &target,
            &uri,
            &headers,
            body.clone(),
            &routing,
        )
        .await
        .unwrap();
        assert_eq!(calls.load(Ordering::Relaxed), 2);
        assert_eq!(backup_calls.lock().unwrap().len(), 1);
        assert!(result.attempts.contains("错误 2/2"));
        assert_eq!(result.first_chunk.unwrap(), "success");

        calls.store(0, Ordering::Relaxed);
        routing.error_limit = 3;
        let result = send_routed(
            &runtime,
            &axum::http::Method::POST,
            &target,
            &uri,
            &headers,
            body.clone(),
            &routing,
        )
        .await
        .unwrap();
        assert_eq!(result.first_chunk.unwrap(), "primary");
        assert_eq!(calls.load(Ordering::Relaxed), 3);
        assert_eq!(backup_calls.lock().unwrap().len(), 1);

        calls.store(0, Ordering::Relaxed);
        routing.error_fallback = false;
        let result = send_routed(
            &runtime,
            &axum::http::Method::POST,
            &target,
            &uri,
            &headers,
            body,
            &routing,
        )
        .await
        .unwrap();
        assert_eq!(result.response.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(calls.load(Ordering::Relaxed), 1);
        assert_eq!(backup_calls.lock().unwrap().len(), 1);
        task.abort();
        backup_task.abort();
    }

    #[test]
    fn proxy_url_keeps_provider_prefix_and_query_for_forwarding() {
        let upstream = Url::parse("https://api.example.test/v1").unwrap();
        let uri = "/responses?stream=true".parse().unwrap();
        assert_eq!(
            upstream_target(&upstream, &uri).as_str(),
            "https://api.example.test/v1/responses?stream=true"
        );
    }

    #[test]
    fn display_redacts_credentials_and_limits_large_body_capture() {
        let mut headers = HeaderMap::new();
        headers.insert("authorization", HeaderValue::from_static("Bearer hidden"));
        headers.insert("content-type", HeaderValue::from_static("application/json"));
        let shown = display_headers(&headers);
        assert!(shown.contains("[REDACTED]"));
        assert!(!shown.contains("hidden"));
        let (body, truncated) = body_text(b"shown", 100);
        assert!(truncated);
        assert!(body.contains("5 / 100"));
    }

    #[test]
    fn rejects_upstream_urls_that_can_hide_credentials() {
        assert!(validate_upstream("https://user:pass@example.test/v1").is_err());
        assert!(validate_upstream("https://example.test/v1?api_key=hidden").is_err());
        assert!(validate_upstream("file:///etc/passwd").is_err());
    }

    #[test]
    fn decodes_compressed_diagnostic_copies() {
        use std::io::Write;
        let original = br#"{"input":"test","stream":true}"#;
        let zstd = zstd::stream::encode_all(&original[..], 1).unwrap();
        let (text, truncated) = captured_body(&zstd, zstd.len() as u64, Some("zstd"));
        assert!(text.ends_with(std::str::from_utf8(original).unwrap()));
        assert!(!truncated);
        let mut gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        gzip.write_all(original).unwrap();
        let gzip = gzip.finish().unwrap();
        let (text, truncated) = captured_body(&gzip, gzip.len() as u64, Some("gzip"));
        assert!(text.ends_with(std::str::from_utf8(original).unwrap()));
        assert!(!truncated);
    }

    #[test]
    fn dropping_capture_preserves_completion_and_reports_unconfirmed_close() {
        for (body, expected) in [
            ("data: {\"type\":\"response.completed\"}\n\n", "completed"),
            (
                "data: {\"type\":\"response.output_text.delta\"}\n\n",
                "closed",
            ),
            ("data: {\"type\":\"response.failed\"}\n\n", "error"),
        ] {
            let store = Arc::new(CaptureStore::default());
            let capture = ResponseCapture {
                id: 0,
                stream: Box::pin(stream::empty()),
                store: store.clone(),
                method: "POST".into(),
                url: "https://example.test/responses".into(),
                status: 200,
                started_at: 0,
                started: Instant::now(),
                request_bytes: 0,
                response_bytes: body.len() as u64,
                request_message: String::new(),
                response_headers: "content-type: text/event-stream".into(),
                response_encoding: None,
                response_body: body.as_bytes().to_vec(),
                truncated: false,
                finished: false,
                published_at: Instant::now(),
            };
            drop(capture);
            let records = store.requests.lock().unwrap();
            let record = records.front().unwrap();
            assert_eq!(record.status, Some(200));
            assert_eq!(record.stream_state, expected);
            assert_eq!(record.failed, expected == "error");
            assert!(!record.in_flight);
            assert!(record.response_message.contains("客户端已断开连接"));
        }
    }

    #[test]
    fn distinguishes_business_completion_and_transport_shutdown() {
        let completed = "data: {\"type\":\"response.completed\"}\n\n";
        let partial = "data: {\"type\":\"response.completed\"}\n";
        let failed = "data: {\"type\":\"response.failed\"}\n\n";
        assert_eq!(
            response_state(200, true, true, completed, Some("reset")),
            "completed"
        );
        assert_eq!(
            response_state(200, true, true, partial, Some("reset")),
            "error"
        );
        assert_eq!(response_state(200, true, true, failed, None), "error");
        assert_eq!(
            response_state(
                200,
                true,
                true,
                "",
                Some("\u{5ba2}\u{6237}\u{7aef}\u{5df2}\u{65ad}\u{5f00}\u{8fde}\u{63a5}")
            ),
            "closed"
        );
        assert_eq!(response_state(200, true, true, "", None), "unconfirmed");
        assert_eq!(
            response_state(200, true, false, completed, Some("reset")),
            "error"
        );
        assert_eq!(response_state(500, true, true, completed, None), "error");
        assert_eq!(
            sse_outcome("data: {\"text\":\"response.completed\"}\n\n"),
            None
        );
        assert_eq!(sse_outcome(&format!("{completed}{failed}")), Some(false));
    }

    #[tokio::test]
    async fn forwards_exact_request_and_streams_before_completion() {
        use tokio::{
            net::TcpListener,
            sync::oneshot,
            time::{Duration, timeout},
        };

        let (release, receive) = oneshot::channel::<()>();
        let (sent, received) = oneshot::channel();
        let release_receive = Arc::new(Mutex::new(Some(receive)));
        let sent = Arc::new(Mutex::new(Some(sent)));
        let upstream = Router::new().fallback(any(move |request: Request<Body>| {
            let release_receive = release_receive.clone();
            let sent = sent.clone();
            async move {
                let headers = request.headers().clone();
                let uri = request.uri().to_string();
                let body = to_bytes(request.into_body(), MAX_REQUEST_BYTES)
                    .await
                    .unwrap();
                sent.lock()
                    .unwrap()
                    .take()
                    .unwrap()
                    .send((uri, headers, body))
                    .unwrap();
                let receive = release_receive.lock().unwrap().take().unwrap();
                let first = stream::once(async {
                    Ok::<_, std::io::Error>(bytes::Bytes::from_static(b"data: first\n\n"))
                });
                let last = stream::once(async move {
                    let _ = receive.await;
                    Ok::<_, std::io::Error>(bytes::Bytes::from_static(b"data: last\n\n"))
                });
                Response::builder()
                    .status(201)
                    .header("content-type", "text/event-stream")
                    .header("set-cookie", "hidden-response-cookie")
                    .body(Body::from_stream(first.chain(last)))
                    .unwrap()
            }
        }));
        let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_url = format!("http://{}/v1", upstream_listener.local_addr().unwrap());
        let upstream_task = tokio::spawn(async move {
            axum::serve(upstream_listener, upstream).await.unwrap();
        });
        let state = CodexProxyState::default();
        let upstream = Some(Url::parse(&upstream_url).unwrap());
        let (first, second) = tokio::join!(
            ensure_proxy(&state, upstream.clone()),
            ensure_proxy(&state, upstream),
        );
        let proxy_base_url = first.unwrap();
        assert_eq!(proxy_base_url, second.unwrap());
        let proxy_url = format!("{proxy_base_url}/responses?trace=private");
        let original = r#"{ "input": [{"role":"user","content":"你好"}], "encrypted_content":"opaque", "stream":true }"#;
        let response = timeout(
            Duration::from_secs(3),
            reqwest::Client::new()
                .post(proxy_url)
                .header("authorization", "Bearer hidden-request-token")
                .header("content-type", "application/json")
                .body(original)
                .send(),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(response.status(), 201);
        assert_eq!(response.headers()["set-cookie"], "hidden-response-cookie");
        let (uri, headers, body) = received.await.unwrap();
        assert_eq!(uri, "/v1/responses?trace=private");
        assert_eq!(body.as_ref(), original.as_bytes());
        assert_eq!(headers["authorization"], "Bearer hidden-request-token");
        let mut chunks = response.bytes_stream();
        let first = timeout(Duration::from_secs(2), chunks.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(first.as_ref(), b"data: first\n\n");
        let id = {
            let records = state.captures.requests.lock().unwrap();
            assert_eq!(records.len(), 1);
            let record = records.front().unwrap();
            assert!(record.in_flight);
            assert!(record.request_message.ends_with(original));
            assert!(!record.request_message.contains("hidden-request-token"));
            assert!(!record.url.contains("private"));
            record.id
        };
        release.send(()).unwrap();
        let mut result = first.to_vec();
        while let Some(chunk) = timeout(Duration::from_secs(2), chunks.next())
            .await
            .unwrap()
        {
            result.extend_from_slice(&chunk.unwrap());
        }
        assert_eq!(result, b"data: first\n\ndata: last\n\n");
        let records = state.captures.requests.lock().unwrap();
        assert_eq!(records.len(), 1, "stream snapshots update the same record");
        let record = records.front().unwrap();
        assert_eq!(record.id, id);
        assert!(!record.in_flight);
        assert!(!record.failed);
        assert_eq!(record.request_bytes, original.len() as u64);
        assert_eq!(record.response_bytes, result.len() as u64);
        assert!(
            record
                .response_message
                .ends_with("data: first\n\ndata: last\n\n")
        );
        assert!(!record.response_message.contains("hidden-response-cookie"));
        upstream_task.abort();
    }
}
