use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Manager};

const MAX_ENTRIES: usize = 5_000;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserNetworkEntry {
    pub id: String,
    pub url: String,
    pub method: String,
    pub status: Option<u16>,
    pub status_text: String,
    pub resource_type: String,
    pub mime_type: String,
    pub started_at: i64,
    pub time_ms: f64,
    pub request_bytes: u64,
    pub response_bytes: u64,
    pub failed: bool,
    pub failure: Option<String>,
    pub request_headers: Vec<Header>,
    pub response_headers: Vec<Header>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Header {
    pub name: String,
    pub value: String,
}

#[derive(Default)]
struct Session {
    entries: VecDeque<BrowserNetworkEntry>,
    active: HashMap<String, String>,
    hops: HashMap<String, u32>,
    monotonic_starts: HashMap<String, f64>,
}

fn sessions() -> &'static Mutex<HashMap<String, Session>> {
    static SESSIONS: OnceLock<Mutex<HashMap<String, Session>>> = OnceLock::new();
    SESSIONS.get_or_init(Default::default)
}

fn redact_url(value: &str) -> String {
    let Ok(mut url) = reqwest::Url::parse(value) else {
        return value.to_owned();
    };
    if let Some(query) = url.query() {
        let redacted = query
            .split('&')
            .map(|part| {
                let mut pieces = part.splitn(2, '=');
                let key = pieces.next().unwrap_or_default();
                let value = pieces.next().unwrap_or_default();
                let sensitive = matches!(
                    key.to_ascii_lowercase().as_str(),
                    "token"
                        | "access_token"
                        | "refresh_token"
                        | "auth"
                        | "authorization"
                        | "key"
                        | "api_key"
                        | "apikey"
                        | "signature"
                        | "sig"
                        | "password"
                        | "session"
                        | "sessionid"
                        | "code"
                        | "state"
                );
                format!("{key}={}", if sensitive { "REDACTED" } else { value })
            })
            .collect::<Vec<_>>()
            .join("&");
        url.set_query(Some(&redacted));
    }
    url.set_fragment(None);
    url.to_string()
}

fn safe_headers(value: Option<&Value>) -> Vec<Header> {
    let Some(headers) = value.and_then(Value::as_object) else {
        return Vec::new();
    };
    headers
        .iter()
        .map(|(name, value)| Header {
            name: name.clone(),
            value: if matches!(
                name.to_ascii_lowercase().as_str(),
                "authorization" | "proxy-authorization" | "cookie" | "set-cookie"
            ) {
                "REDACTED".into()
            } else {
                value
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| value.to_string())
            },
        })
        .collect()
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn emit_snapshot(app: Option<&AppHandle>, label: &str) {
    let Ok(all) = sessions().lock() else { return };
    let Some(session) = all.get(label) else {
        return;
    };
    let summary = json!({
        "count": session.entries.len(),
        "lastUrl": session.entries.back().map(|entry| entry.url.chars().take(2048).collect::<String>()).unwrap_or_default(),
    });
    drop(all);
    if let Some((window_label, _)) = label.split_once("-browser-") {
        if let Some(app) = app {
            let _ = app.emit_to(window_label, &format!("browser-network-{label}"), summary);
        }
    }
}

pub fn requests(label: &str) -> Result<Vec<BrowserNetworkEntry>, String> {
    let all = sessions().lock().map_err(|error| error.to_string())?;
    Ok(all
        .get(label)
        .map(|session| session.entries.iter().cloned().collect())
        .unwrap_or_default())
}

pub fn clear(label: &str) -> Result<(), String> {
    let mut all = sessions().lock().map_err(|error| error.to_string())?;
    if let Some(session) = all.get_mut(label) {
        session.entries.clear();
        session.active.clear();
        session.hops.clear();
        session.monotonic_starts.clear();
    }
    Ok(())
}

pub fn clear_and_emit(app: &AppHandle, label: &str) -> Result<(), String> {
    clear(label)?;
    emit_snapshot(Some(app), label);
    Ok(())
}

pub fn forget(label: &str) {
    if let Ok(mut all) = sessions().lock() {
        all.remove(label);
    }
}

pub fn export_har(label: &str) -> Result<String, String> {
    let entries = requests(label)?;
    let har_entries = entries.iter().map(|entry| {
        let started = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(entry.started_at)
            .unwrap_or_else(chrono::Utc::now);
        let query = reqwest::Url::parse(&entry.url).ok().map(|url| {
            url.query_pairs().map(|(name, value)| json!({ "name": name, "value": value })).collect::<Vec<_>>()
        }).unwrap_or_default();
        json!({
            "startedDateTime": started.to_rfc3339(),
            "time": entry.time_ms,
            "request": {
                "method": entry.method,
                "url": entry.url,
                "httpVersion": "HTTP/2",
                "headers": entry.request_headers.iter().map(|h| json!({"name": h.name, "value": h.value})).collect::<Vec<_>>(),
                "queryString": query,
                "cookies": [],
                "headersSize": -1,
                "bodySize": entry.request_bytes as i64
            },
            "response": {
                "status": entry.status.unwrap_or(0),
                "statusText": entry.status_text,
                "httpVersion": "HTTP/2",
                "headers": entry.response_headers.iter().map(|h| json!({"name": h.name, "value": h.value})).collect::<Vec<_>>(),
                "cookies": [],
                "content": { "size": entry.response_bytes, "mimeType": entry.mime_type },
                "redirectURL": "",
                "headersSize": -1,
                "bodySize": entry.response_bytes as i64
            },
            "cache": {},
            "timings": { "send": 0, "wait": entry.time_ms, "receive": 0 },
            "_resourceType": entry.resource_type,
            "_failed": entry.failed,
            "_failure": entry.failure
        })
    }).collect::<Vec<_>>();
    serde_json::to_string_pretty(&json!({
        "log": { "version": "1.2", "creator": { "name": "NexusDesk", "version": env!("CARGO_PKG_VERSION") }, "entries": har_entries }
    })).map_err(|error| error.to_string())
}

#[tauri::command]
pub fn browser_network_requests(
    window: tauri::Window,
    label: String,
) -> Result<Vec<BrowserNetworkEntry>, String> {
    validate_label(window.label(), &label)?;
    requests(&label)
}

#[tauri::command]
pub fn browser_network_clear(
    app: AppHandle,
    window: tauri::Window,
    label: String,
) -> Result<(), String> {
    validate_label(window.label(), &label)?;
    clear_and_emit(&app, &label)
}

#[tauri::command]
pub fn browser_network_export_har(window: tauri::Window, label: String) -> Result<String, String> {
    validate_label(window.label(), &label)?;
    export_har(&label)
}

fn validate_label(window_label: &str, label: &str) -> Result<(), String> {
    if label.starts_with(&format!("{window_label}-browser-")) && label.len() <= 200 {
        Ok(())
    } else {
        Err("无效的网页标签".into())
    }
}

fn string(value: &Value, path: &[&str]) -> String {
    let mut current = value;
    for segment in path {
        current = current.get(*segment).unwrap_or(&Value::Null);
    }
    current.as_str().unwrap_or_default().to_owned()
}

fn number(value: &Value, path: &[&str]) -> f64 {
    let mut current = value;
    for segment in path {
        current = current.get(*segment).unwrap_or(&Value::Null);
    }
    current.as_f64().unwrap_or_default()
}

fn handle_event(app: Option<&AppHandle>, label: &str, event: &str, params: Value) {
    let cdp_id = string(&params, &["requestId"]);
    if cdp_id.is_empty() {
        return;
    }
    match event {
        "Network.requestWillBeSent" => {
            let url = string(&params, &["request", "url"]);
            if url.is_empty() {
                return;
            }
            let method = string(&params, &["request", "method"]);
            let resource_type = string(&params, &["type"]);
            let mono = number(&params, &["timestamp"]);
            let wall = number(&params, &["wallTime"]);
            let mut all = match sessions().lock() {
                Ok(all) => all,
                Err(_) => return,
            };
            let Some(session) = all.get_mut(label) else {
                return;
            };
            if let Some(previous_id) = session.active.get(&cdp_id).cloned() {
                session.monotonic_starts.remove(&previous_id);
                let redirect = &params["redirectResponse"];
                if !redirect.is_null() {
                    if let Some(previous) = session
                        .entries
                        .iter_mut()
                        .find(|entry| entry.id == previous_id)
                    {
                        previous.status = redirect["status"].as_u64().map(|status| status as u16);
                        previous.status_text = string(redirect, &["statusText"]);
                        previous.mime_type = string(redirect, &["mimeType"]);
                        previous.response_bytes =
                            redirect["encodedDataLength"].as_u64().unwrap_or_default();
                    }
                }
            }
            let hop = session.hops.entry(cdp_id.clone()).or_insert(0);
            *hop += 1;
            let id = format!("{cdp_id}:{}", *hop);
            session.active.insert(cdp_id.clone(), id.clone());
            session.monotonic_starts.insert(id.clone(), mono);
            session.entries.push_back(BrowserNetworkEntry {
                id,
                url: redact_url(&url),
                method,
                status: None,
                status_text: String::new(),
                resource_type,
                mime_type: String::new(),
                started_at: if wall > 0.0 {
                    (wall * 1000.0) as i64
                } else {
                    now_ms()
                },
                time_ms: 0.0,
                request_bytes: string(&params, &["request", "postData"]).len() as u64,
                response_bytes: 0,
                failed: false,
                failure: None,
                request_headers: safe_headers(params["request"].get("headers")),
                response_headers: Vec::new(),
            });
            while session.entries.len() > MAX_ENTRIES {
                if let Some(entry) = session.entries.pop_front() {
                    session.monotonic_starts.remove(&entry.id);
                    session
                        .hops
                        .retain(|request_id, _| session.active.get(request_id) != Some(&entry.id));
                    session.active.retain(|_, id| id != &entry.id);
                }
            }
            drop(all);
            emit_snapshot(app, label);
        }
        "Network.responseReceived" => {
            let mut all = match sessions().lock() {
                Ok(all) => all,
                Err(_) => return,
            };
            let Some(session) = all.get_mut(label) else {
                return;
            };
            let Some(id) = session.active.get(&cdp_id).cloned() else {
                return;
            };
            if let Some(entry) = session.entries.iter_mut().find(|entry| entry.id == id) {
                entry.status = params["response"]["status"]
                    .as_u64()
                    .map(|status| status as u16);
                entry.status_text = string(&params, &["response", "statusText"]);
                entry.mime_type = string(&params, &["response", "mimeType"]);
                entry.response_bytes = params["response"]["encodedDataLength"]
                    .as_u64()
                    .unwrap_or_default();
                entry.response_headers = safe_headers(params["response"].get("headers"));
            }
            drop(all);
            emit_snapshot(app, label);
        }
        "Network.loadingFinished" => {
            let mut all = match sessions().lock() {
                Ok(all) => all,
                Err(_) => return,
            };
            let Some(session) = all.get_mut(label) else {
                return;
            };
            session.hops.remove(&cdp_id);
            let Some(id) = session.active.remove(&cdp_id) else {
                return;
            };
            let start = session.monotonic_starts.remove(&id).unwrap_or_default();
            if let Some(entry) = session.entries.iter_mut().find(|entry| entry.id == id) {
                entry.time_ms =
                    ((number(&params, &["timestamp"]) - start).max(0.0) * 1000.0).round();
                entry.response_bytes = params["encodedDataLength"]
                    .as_u64()
                    .unwrap_or(entry.response_bytes);
            }
            drop(all);
            emit_snapshot(app, label);
        }
        "Network.loadingFailed" => {
            let mut all = match sessions().lock() {
                Ok(all) => all,
                Err(_) => return,
            };
            let Some(session) = all.get_mut(label) else {
                return;
            };
            session.hops.remove(&cdp_id);
            let Some(id) = session.active.remove(&cdp_id) else {
                return;
            };
            let start = session.monotonic_starts.remove(&id).unwrap_or_default();
            if let Some(entry) = session.entries.iter_mut().find(|entry| entry.id == id) {
                entry.failed = true;
                entry.failure = Some(string(&params, &["errorText"]));
                entry.time_ms =
                    ((number(&params, &["timestamp"]) - start).max(0.0) * 1000.0).round();
            }
            drop(all);
            emit_snapshot(app, label);
        }
        _ => {}
    }
}

#[cfg(windows)]
pub fn start_capture(view: &tauri::Webview, window: tauri::Window) -> Result<(), String> {
    use webview2_com::{
        CallDevToolsProtocolMethodCompletedHandler, DevToolsProtocolEventReceivedEventHandler,
    };
    use windows::core::w;

    let label = view.label().to_owned();
    sessions()
        .lock()
        .map_err(|error| error.to_string())?
        .insert(label.clone(), Session::default());
    let app = window.app_handle().clone();
    let view = view.clone();
    let error_label = label.clone();
    view.clone().with_webview(move |platform| unsafe {
        let core = match platform.controller().CoreWebView2() {
            Ok(core) => core,
            Err(error) => { log::warn!(target: "browser-network", "label={label} CDP unavailable: {error}"); return; }
        };
        let methods = [
            "Network.requestWillBeSent",
            "Network.responseReceived",
            "Network.loadingFinished",
            "Network.loadingFailed",
        ];
        let mut setup_error = None;
        for method in methods {
            let event_name = windows::core::HSTRING::from(method);
            let receiver = match core.GetDevToolsProtocolEventReceiver(&event_name) {
                Ok(receiver) => receiver,
                Err(error) => { setup_error = Some(error.to_string()); break; }
            };
            let event_label = label.clone();
            let event_name = method.to_owned();
            let event_app = app.clone();
            let handler = DevToolsProtocolEventReceivedEventHandler::create(Box::new(move |_, args| {
                if let Some(args) = args {
                    let mut payload = windows::core::PWSTR::null();
                    if args.ParameterObjectAsJson(&mut payload).is_ok() {
                        let json = webview2_com::take_pwstr(payload);
                        if let Ok(value) = serde_json::from_str::<Value>(&json) {
                            handle_event(Some(&event_app), &event_label, &event_name, value);
                        }
                    }
                }
                Ok(())
            }));
            let mut token = 0;
            if let Err(error) = receiver.add_DevToolsProtocolEventReceived(&handler, &mut token) {
                setup_error = Some(error.to_string());
                break;
            }
        }
        if let Some(error) = setup_error {
            log::warn!(target: "browser-network", "label={label} CDP observer setup failed: {error}");
            return;
        }
        let enable = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |error, _| {
            if error.is_err() {
                log::warn!(target: "browser-network", "label={label} Network.enable failed: {error:?}");
            }
            Ok(())
        }));
        if let Err(error) = core.CallDevToolsProtocolMethod(w!("Network.enable"), w!("{}"), &enable) {
            log::warn!(target: "browser-network", "label={error_label} CDP enable failed: {error}");
        }
        let _ = window;
    }).map_err(|error| error.to_string())
}

#[cfg(not(windows))]
pub fn start_capture(_view: &tauri::Webview, _window: tauri::Window) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sensitive_query_values_and_headers_are_redacted() {
        assert!(
            redact_url("https://example.com/video?token=secret&part=2").contains("token=REDACTED")
        );
        let headers = safe_headers(Some(&json!({"Cookie":"secret", "Accept":"video/*"})));
        for (name, expected) in [("Cookie", "REDACTED"), ("Accept", "video/*")] {
            let header = headers.iter().find(|header| header.name == name).unwrap();
            assert_eq!(header.value, expected, "{name}");
        }
    }

    #[test]
    fn cdp_events_build_har_entries() {
        clear("test-browser").unwrap();
        sessions()
            .lock()
            .unwrap()
            .insert("test-browser".into(), Session::default());
        handle_event(
            None,
            "test-browser",
            "Network.requestWillBeSent",
            json!({
                "requestId":"r1", "timestamp":10.0, "wallTime":1700000000.0, "type":"Media",
                "request":{"url":"https://example.com/a.mp4?sig=secret", "method":"GET", "headers":{"Cookie":"secret"}}
            }),
        );
        handle_event(
            None,
            "test-browser",
            "Network.responseReceived",
            json!({
                "requestId":"r1", "response":{"status":200,"statusText":"OK","mimeType":"video/mp4","headers":{"Content-Type":"video/mp4"}}
            }),
        );
        handle_event(
            None,
            "test-browser",
            "Network.loadingFinished",
            json!({"requestId":"r1","timestamp":10.5,"encodedDataLength":1234}),
        );
        let values = requests("test-browser").unwrap();
        assert_eq!(values.len(), 1);
        assert_eq!(values[0].status, Some(200));
        assert_eq!(values[0].response_bytes, 1234);
        assert!(values[0].url.contains("sig=REDACTED"));
        let har: Value = serde_json::from_str(&export_har("test-browser").unwrap()).unwrap();
        assert_eq!(har["log"]["entries"][0]["response"]["status"], 200);
    }

    #[test]
    fn ordinary_and_closed_views_do_not_create_capture_sessions() {
        let label = "test-unmonitored-browser";
        let request = json!({"requestId":"late", "request":{"url":"https://example.com"}});
        handle_event(None, label, "Network.requestWillBeSent", request.clone());
        assert!(!sessions().lock().unwrap().contains_key(label));
        sessions()
            .lock()
            .unwrap()
            .insert(label.into(), Session::default());
        handle_event(None, label, "Network.requestWillBeSent", request.clone());
        assert_eq!(requests(label).unwrap().len(), 1);
        forget(label);
        handle_event(None, label, "Network.requestWillBeSent", request);
        assert!(!sessions().lock().unwrap().contains_key(label));
    }
}
