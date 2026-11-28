use base64::Engine;
use reqwest::{
    Client, Method,
    header::{HeaderMap, HeaderName, HeaderValue},
};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Instant;
use tauri::State;
use tokio::sync::oneshot;

#[derive(Default)]
pub struct HttpState(pub Mutex<HashMap<String, oneshot::Sender<()>>>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpResponse {
    status: u16,
    status_text: String,
    headers: Vec<(String, String)>,
    body: String,
    time_ms: u128,
    size_bytes: usize,
    is_binary: bool,
    truncated: bool,
}

#[tauri::command]
pub async fn send_http_request(
    request_id: String,
    method: String,
    url: String,
    headers: Vec<(String, String)>,
    body: String,
    body_bytes: Option<Vec<u8>>,
    timeout: Option<u64>,
    max_size_bytes: Option<usize>,
    source_path: Option<String>,
    max_image_count: Option<usize>,
    max_image_size_bytes: Option<usize>,
    remote_state: State<'_, super::remote_cmds::RemoteState>,
    state: State<'_, HttpState>,
) -> Result<HttpResponse, String> {
    let timeout = timeout.unwrap_or(300);
    let max_size = max_size_bytes.unwrap_or(20 * 1024 * 1024);
    if timeout == 0 || max_size == 0 {
        return Err("Timeout and response size limit must be positive".into());
    }
    let (tx, mut rx) = oneshot::channel();
    state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .insert(request_id.clone(), tx);

    let result = async {
        let body_bytes = if body_bytes.is_some() {
            body_bytes
        } else if let Some(source) = source_path {
            let prepared = prepare_attachments(
                &body,
                &source,
                max_image_count.unwrap_or(4),
                max_image_size_bytes.unwrap_or(20 * 1024 * 1024),
                Some(remote_state),
            );
            Some(tokio::select! {
                result = prepared => result?,
                _ = &mut rx => return Err("Request cancelled".into()),
            })
        } else {
            None
        };
        let client = Client::builder()
            .timeout(std::time::Duration::from_secs(timeout))
            .danger_accept_invalid_certs(true)
            .build()
            .map_err(|e| e.to_string())?;

        let req_method = Method::from_bytes(method.as_bytes()).map_err(|e| e.to_string())?;
        let mut req_headers = HeaderMap::new();
        for (k, v) in headers {
            if let (Ok(name), Ok(value)) = (
                HeaderName::from_bytes(k.as_bytes()),
                HeaderValue::from_str(&v),
            ) {
                req_headers.insert(name, value);
            }
        }

        let mut request = client.request(req_method, &url).headers(req_headers);
        if let Some(bytes) = body_bytes {
            request = request.body(bytes);
        } else if !body.is_empty() {
            request = request.body(body);
        }

        let start_time = Instant::now();

        let response_future = request.send();

        let mut response = tokio::select! {
            res = response_future => res.map_err(|e| e.to_string())?,
            _ = &mut rx => {
                return Err("Request cancelled".into());
            }
        };

        let status = response.status().as_u16();
        let status_text = response
            .status()
            .canonical_reason()
            .unwrap_or("Unknown")
            .to_string();

        let mut res_headers = Vec::new();
        let mut is_binary = false;
        for (k, v) in response.headers() {
            let val_str = v.to_str().unwrap_or("").to_string();
            res_headers.push((k.as_str().to_string(), val_str.clone()));
            if k == reqwest::header::CONTENT_TYPE {
                let lower = val_str.to_lowercase();
                if lower.starts_with("image/")
                    || (!lower.contains("text")
                        && !lower.contains("json")
                        && !lower.contains("xml")
                        && !lower.contains("javascript"))
                {
                    is_binary = true;
                }
            }
        }

        let mut bytes = Vec::new();
        let mut truncated = false;
        loop {
            let chunk = tokio::select! {
                res = response.chunk() => res.map_err(|e| e.to_string())?,
                _ = &mut rx => return Err("Request cancelled during body download".into()),
            };
            let Some(chunk) = chunk else { break };
            let remaining = max_size - bytes.len();
            bytes.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
            if chunk.len() > remaining {
                truncated = true;
                break;
            }
        }
        let time_ms = start_time.elapsed().as_millis();
        let size_bytes = bytes.len();
        let display_bytes = &bytes[..];

        let body_str = if is_binary {
            base64::prelude::BASE64_STANDARD.encode(display_bytes)
        } else {
            String::from_utf8_lossy(display_bytes).into_owned()
        };

        Ok(HttpResponse {
            status,
            status_text,
            headers: res_headers,
            body: body_str,
            time_ms,
            size_bytes,
            is_binary,
            truncated,
        })
    }
    .await;
    state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .remove(&request_id);
    result
}

async fn prepare_attachments(
    body: &str,
    source: &str,
    max_count: usize,
    max_bytes: usize,
    remote: Option<State<'_, super::remote_cmds::RemoteState>>,
) -> Result<Vec<u8>, String> {
    let pattern = regex::Regex::new(r#"(?i)(Content-Disposition:\s*form-data;[^\r\n]*filename="[^"]+"[^\r\n]*\r?\nContent-Type:\s*[^\r\n]+\r?\n\r?\n)<\s*([^\r\n]+)"#).map_err(|e| e.to_string())?;
    let parts: Vec<_> = pattern.captures_iter(body).collect();
    if parts.len() > max_count || max_bytes == 0 {
        return Err("附件数量或大小限制无效".into());
    }
    let mut bytes = Vec::new();
    let mut cursor = 0;
    for part in parts {
        let matched = part.get(0).unwrap();
        bytes.extend_from_slice(body[cursor..matched.start()].as_bytes());
        bytes.extend_from_slice(part[1].as_bytes());
        let path = resolve_attachment_path(source, part[2].trim().trim_matches(['\'', '"']))?;
        let data = if let Some(target) = path.strip_prefix("sftp://") {
            let (id, tail) = target.split_once('/').ok_or("无效的远程路径")?;
            let read = super::remote_cmds::remote_files(
                id.into(),
                "read_binary".into(),
                format!("/{tail}"),
                Some(max_bytes.to_string()),
                remote.clone().ok_or("远程连接未初始化")?,
            );
            let value = tokio::time::timeout(std::time::Duration::from_secs(30), read)
                .await
                .map_err(|_| "图片读取超时（30 秒）")??;
            serde_json::from_value::<Vec<u8>>(value).map_err(|e| e.to_string())?
        } else {
            tokio::time::timeout(
                std::time::Duration::from_secs(5),
                super::fs_cmds::read_binary_file_limited(path, max_bytes),
            )
            .await
            .map_err(|_| "图片读取超时（5 秒）")??
        };
        bytes.extend_from_slice(&data);
        cursor = matched.end();
    }
    bytes.extend_from_slice(body[cursor..].as_bytes());
    Ok(bytes)
}

fn resolve_attachment_path(source: &str, path: &str) -> Result<String, String> {
    let drive = regex::Regex::new(r"(?i)^[a-z]:[\\/]").unwrap();
    if path.starts_with("sftp://")
        || drive.is_match(path)
        || path.starts_with('/')
        || path.starts_with("\\\\")
    {
        return Ok(path.into());
    }
    if regex::Regex::new(r"(?i)^[a-z][a-z\d+.-]*:")
        .unwrap()
        .is_match(path)
    {
        return Err("不支持的附件路径协议".into());
    }
    let directory = source
        .rsplit_once(['/', '\\'])
        .map(|(directory, _)| directory)
        .unwrap_or(".");
    Ok(format!("{directory}/{path}"))
}

#[cfg(test)]
mod attachment_tests {
    use super::*;

    #[test]
    fn resolves_local_and_remote_paths_without_crossing_connections() {
        assert_eq!(
            resolve_attachment_path("C:\\project\\request.http", "image.png").unwrap(),
            "C:\\project/image.png"
        );
        assert_eq!(
            resolve_attachment_path("sftp://first/home/request.http", "../image.png").unwrap(),
            "sftp://first/home/../image.png"
        );
        assert_eq!(
            resolve_attachment_path("sftp://first/home/request.http", "sftp://second/image.png")
                .unwrap(),
            "sftp://second/image.png"
        );
        assert!(resolve_attachment_path("request.http", "https://example.com/a.png").is_err());
    }

    #[tokio::test]
    async fn assembles_binary_parts_and_checks_limits() {
        let directory = tempfile::tempdir().unwrap();
        std::fs::write(directory.path().join("image.png"), [0, 255, 13, 10]).unwrap();
        let body = "--boundary\r\nContent-Disposition: form-data; name=\"image\"; filename=\"image.png\"\r\nContent-Type: image/png\r\n\r\n< image.png\r\n--boundary--";
        let source = directory
            .path()
            .join("request.http")
            .to_string_lossy()
            .into_owned();
        let bytes = prepare_attachments(body, &source, 1, 4, None)
            .await
            .unwrap();
        assert!(bytes.windows(4).any(|part| part == [0, 255, 13, 10]));
        assert!(bytes.ends_with(b"\r\n--boundary--"));
        assert!(
            prepare_attachments(body, &source, 0, 4, None)
                .await
                .is_err()
        );
        assert!(
            prepare_attachments(body, &source, 1, 3, None)
                .await
                .is_err()
        );
        assert_eq!(
            prepare_attachments("{\"value\":1}", &source, 0, 4, None)
                .await
                .unwrap(),
            b"{\"value\":1}"
        );
    }
}

#[tauri::command]
pub fn cancel_http_request(request_id: String, state: State<'_, HttpState>) -> Result<(), String> {
    if let Some(tx) = state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .remove(&request_id)
    {
        let _ = tx.send(());
    }
    Ok(())
}
