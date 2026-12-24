use base64::{Engine, prelude::BASE64_STANDARD};
use serde::{Deserialize, Serialize};
use std::time::Duration;

const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;

#[derive(Deserialize, Serialize)]
pub struct ChatImage {
    name: String,
    url: String,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageOverrides {
    profile_id: String,
    model: Option<String>,
    count: Option<u8>,
    quality: Option<String>,
}

fn image_endpoint(base: &str, editing: bool) -> Result<reqwest::Url, String> {
    let mut url = reqwest::Url::parse(base).map_err(|_| "图片 API 地址无效")?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("图片 API 地址必须是 HTTP 或 HTTPS URL".into());
    }
    let path = url.path().trim_end_matches('/');
    let base = [
        "/images/generations",
        "/images/edits",
        "/chat/completions",
        "/responses",
    ]
    .iter()
    .find_map(|suffix| path.strip_suffix(suffix))
    .unwrap_or(path);
    let operation = if editing { "edits" } else { "generations" };
    url.set_path(&format!("{base}/images/{operation}"));
    Ok(url)
}

pub(super) fn is_valid_image_data_url(url: &str) -> bool {
    let Some(data) = url.strip_prefix("data:") else {
        return false;
    };
    let Some((mime, encoded)) = data.split_once(";base64,") else {
        return false;
    };
    if !matches!(mime, "image/png" | "image/jpeg" | "image/webp")
        || encoded.len() > MAX_IMAGE_BYTES.div_ceil(3) * 4
    {
        return false;
    }
    BASE64_STANDARD
        .decode(encoded)
        .is_ok_and(|bytes| !bytes.is_empty() && bytes.len() <= MAX_IMAGE_BYTES)
}

fn parse_images(payload: serde_json::Value) -> Result<Vec<ChatImage>, String> {
    let data = payload
        .get("data")
        .and_then(|value| value.as_array())
        .ok_or("图片接口响应格式无效")?;
    let images: Vec<_> = data
        .iter()
        .enumerate()
        .filter_map(|(index, item)| {
            let url = item
                .get("b64_json")
                .and_then(|value| value.as_str())
                .filter(|value| !value.is_empty())
                .map(|value| format!("data:image/png;base64,{value}"))
                .or_else(|| {
                    item.get("url")
                        .and_then(|value| value.as_str())
                        .filter(|value| {
                            value.starts_with("https://")
                                || value.starts_with("http://")
                                || is_valid_image_data_url(value)
                        })
                        .map(str::to_owned)
                })?;
            Some(ChatImage {
                name: format!("生成图片-{}.png", index + 1),
                url,
            })
        })
        .collect();
    if images.is_empty() {
        return Err("图片接口未返回有效图片".into());
    }
    Ok(images)
}

async fn image_bytes(
    client: &reqwest::Client,
    image: ChatImage,
) -> Result<(Vec<u8>, String), String> {
    let (bytes, mime) = if let Some(data) = image.url.strip_prefix("data:") {
        let (mime, encoded) = data.split_once(";base64,").ok_or("参考图片格式无效")?;
        if encoded.len() > MAX_IMAGE_BYTES.div_ceil(3) * 4 {
            return Err("参考图片不能超过 20 MB".into());
        }
        (
            BASE64_STANDARD
                .decode(encoded)
                .map_err(|_| "参考图片编码无效")?,
            mime.to_owned(),
        )
    } else {
        let url = reqwest::Url::parse(&image.url).map_err(|_| "参考图片地址无效")?;
        if !matches!(url.scheme(), "http" | "https") {
            return Err("参考图片地址无效".into());
        }
        let mut response = client
            .get(url)
            .send()
            .await
            .map_err(|_| "下载参考图片失败")?
            .error_for_status()
            .map_err(|_| "下载参考图片失败")?;
        let mime = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("image/png")
            .split(';')
            .next()
            .unwrap_or("")
            .to_owned();
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| "读取参考图片失败")? {
            if bytes.len() + chunk.len() > MAX_IMAGE_BYTES {
                return Err("参考图片不能超过 20 MB".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        (bytes, mime)
    };
    if bytes.is_empty()
        || bytes.len() > MAX_IMAGE_BYTES
        || !matches!(mime.as_str(), "image/png" | "image/jpeg" | "image/webp")
    {
        return Err("请选择不超过 20 MB 的 PNG、JPEG 或 WebP 图片".into());
    }
    Ok((bytes, mime))
}

async fn image_part(
    client: &reqwest::Client,
    image: ChatImage,
) -> Result<reqwest::multipart::Part, String> {
    let name = image.name.clone();
    let (bytes, mime) = image_bytes(client, image).await?;
    reqwest::multipart::Part::bytes(bytes)
        .file_name(name)
        .mime_str(&mime)
        .map_err(|_| "参考图片类型无效".into())
}

#[tauri::command]
pub async fn copy_chat_image(image: ChatImage) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|_| "无法创建图片请求")?;
    let (bytes, _) = image_bytes(&client, image).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let reader = image::ImageReader::new(std::io::Cursor::new(bytes))
            .with_guessed_format()
            .map_err(|_| "无法识别图片格式")?;
        let pixels = reader.decode().map_err(|_| "无法解码图片")?.into_rgba8();
        let (width, height) = pixels.dimensions();
        arboard::Clipboard::new()
            .and_then(|mut clipboard| {
                clipboard.set_image(arboard::ImageData {
                    width: width as usize,
                    height: height as usize,
                    bytes: std::borrow::Cow::Owned(pixels.into_raw()),
                })
            })
            .map_err(|_| "复制图片失败，请检查剪贴板是否被占用".to_owned())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn chat_images(
    prompt: String,
    images: Vec<ChatImage>,
    overrides: ImageOverrides,
    size: String,
) -> Result<Vec<ChatImage>, String> {
    request_images(prompt, images, overrides, size, |id| {
        super::chat_settings::resolve(id, true)
    })
    .await
}

async fn request_images(
    prompt: String,
    images: Vec<ChatImage>,
    overrides: ImageOverrides,
    size: String,
    resolve: impl FnOnce(&str) -> Result<crate::commands::codex::codex_settings::ApiConfig, String>,
) -> Result<Vec<ChatImage>, String> {
    if prompt.trim().is_empty() || prompt.chars().count() > 32_000 {
        return Err("请输入不超过 32000 字的图片描述".into());
    }
    if images.len() > 4 {
        return Err("最多上传 4 张参考图片".into());
    }
    if size != "auto"
        && !size.split_once('x').is_some_and(|(width, height)| {
            [width, height].iter().all(|side| {
                side.bytes().all(|byte| byte.is_ascii_digit())
                    && side.parse::<u32>().is_ok_and(|pixels| pixels > 0)
            })
        })
    {
        return Err("请输入有效的图片尺寸，例如 1024x1024".into());
    }
    let count = overrides.count.unwrap_or(1);
    if !(1..=4).contains(&count) {
        return Err("每次可生成 1 至 4 张图片".into());
    }
    let quality = overrides.quality.as_deref();
    if !matches!(quality, None | Some("auto" | "low" | "medium" | "high")) {
        return Err("图片质量无效".into());
    }
    let config = resolve(&overrides.profile_id)?;
    let base = &config.base_url;
    let model = overrides
        .model
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("gpt-image-2.6-flare");
    let key = config.api_key.as_deref();
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(600))
        .build()
        .map_err(|_| "无法创建图片请求")?;
    let mut request = client.post(image_endpoint(base, !images.is_empty())?);
    if let Some(key) = key {
        request = request.bearer_auth(key);
    }
    if images.is_empty() {
        let mut body = serde_json::json!({
            "model": model, "prompt": prompt, "size": size, "n": count, "response_format": "url"
        });
        if let Some(quality) = quality {
            body["quality"] = quality.into();
        }
        request = request.json(&body);
    } else {
        let mut form = reqwest::multipart::Form::new()
            .text("model", model.to_owned())
            .text("prompt", prompt)
            .text("size", size)
            .text("n", count.to_string())
            .text("response_format", "url");
        if let Some(quality) = quality {
            form = form.text("quality", quality.to_owned());
        }
        for image in images {
            form = form.part("image", image_part(&client, image).await?);
        }
        request = request.multipart(form);
    }
    let response = request
        .send()
        .await
        .map_err(|_| "图片请求失败，请检查地址和网络，或稍后重试")?;
    let status = response.status();
    if !status.is_success() {
        let detail = response
            .text()
            .await
            .unwrap_or_default()
            .chars()
            .take(300)
            .collect::<String>();
        return Err(format!("图片 API 请求失败（HTTP {status}）：{detail}"));
    }
    let payload = response.json().await.map_err(|_| "图片接口响应格式无效")?;
    parse_images(payload)
}
