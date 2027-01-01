use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
};

static SETTINGS_WRITE_LOCK: Mutex<()> = Mutex::new(());
const DEFAULT_PROFILE_ID: &str = "nexusdesk-default";

#[derive(Clone, Copy, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
enum NewlineShortcut {
    #[default]
    ShiftEnter,
    AltEnter,
}

impl NewlineShortcut {
    fn from_config(config: &toml::Value) -> Option<Self> {
        let Some(binding) = newline_binding(config) else {
            return Some(Self::default());
        };
        let primary = binding
            .as_array()
            .and_then(|bindings| bindings.first())
            .unwrap_or(binding)
            .as_str()?;
        match primary.trim().to_ascii_lowercase().as_str() {
            "shift-enter" => Some(Self::ShiftEnter),
            "alt-enter" => Some(Self::AltEnter),
            _ => None,
        }
    }

    fn bindings(self) -> toml::Value {
        let primary = match self {
            Self::ShiftEnter => "shift-enter",
            Self::AltEnter => "alt-enter",
        };
        toml::Value::Array(
            [primary, "ctrl-j", "ctrl-m", "enter"]
                .into_iter()
                .map(|key| toml::Value::String(key.into()))
                .collect(),
        )
    }
}

fn newline_binding(config: &toml::Value) -> Option<&toml::Value> {
    config
        .get("tui")?
        .get("keymap")?
        .get("editor")?
        .get("insert_newline")
}

pub(super) fn default_newline_override(config: &toml::Value) -> Option<String> {
    newline_binding(config).is_none().then(|| {
        format!(
            "tui.keymap.editor.insert_newline={}",
            NewlineShortcut::default().bindings()
        )
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexSettings {
    wire_api: String,
    profiles: Vec<ApiProfile>,
    active_profile_id: String,
    timeout_fallback: bool,
    timeout_seconds: u64,
    ping_retry_enabled: bool,
    ping_retry_limit: u32,
    idle_retry_enabled: bool,
    idle_retry_seconds: u64,
    error_fallback: bool,
    error_limit: u32,
    model: String,
    proxy_url: String,
    api_key_configured: bool,
    imagegen_proxy_url: String,
    imagegen_api_key_configured: bool,
    imagegen_trust: bool,
    trust_mode: bool,
    use_webscout_search: bool,
    show_tooltips: bool,
    newline_shortcut: Option<NewlineShortcut>,
    check_for_update_on_startup: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexSettingsInput {
    #[serde(flatten)]
    routing: ApiRouting,
    model: String,
    proxy_url: String,
    api_key: Option<String>,
    #[serde(skip_serializing)]
    imagegen_proxy_url: Option<String>,
    #[serde(skip_serializing)]
    imagegen_api_key: Option<String>,
    trust_mode: bool,
    show_tooltips: bool,
    newline_shortcut: Option<NewlineShortcut>,
    check_for_update_on_startup: bool,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ApiProfile {
    pub id: String,
    pub name: String,
    pub model: String,
    #[serde(default)]
    pub(super) models: Vec<String>,
    pub proxy_url: String,
    pub api_key: Option<String>,
    #[serde(default)]
    pub api_key_configured: bool,
    #[serde(default, skip_serializing)]
    pub(super) api_key_source_ids: Vec<String>,
}

impl ApiProfile {
    fn prepare_for_display(&mut self) {
        self.normalize_models();
        self.api_key_configured = self.api_key.take().is_some();
    }

    fn normalize_models(&mut self) {
        self.model = self.model.trim().to_owned();
        let mut seen = std::collections::HashSet::new();
        self.models.retain_mut(|model| {
            *model = model.trim().to_owned();
            !model.is_empty() && seen.insert(model.clone())
        });
        if !self.model.is_empty() && seen.insert(self.model.clone()) {
            self.models.push(self.model.clone());
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct ApiRouting {
    pub profiles: Vec<ApiProfile>,
    pub active_profile_id: String,
    pub timeout_fallback: bool,
    pub timeout_seconds: u64,
    pub ping_retry_enabled: bool,
    pub ping_retry_limit: u32,
    pub idle_retry_enabled: bool,
    pub idle_retry_seconds: u64,
    pub error_fallback: bool,
    pub error_limit: u32,
    pub use_webscout_search: bool,
    pub imagegen_trust: bool,
}

impl Default for ApiRouting {
    fn default() -> Self {
        Self {
            profiles: Vec::new(),
            active_profile_id: String::new(),
            timeout_fallback: false,
            timeout_seconds: 60,
            ping_retry_enabled: false,
            ping_retry_limit: 5,
            idle_retry_enabled: false,
            idle_retry_seconds: 30,
            error_fallback: false,
            error_limit: 3,
            use_webscout_search: false,
            imagegen_trust: false,
        }
    }
}

fn default_profile(model: &str, proxy_url: &str, auth: &JsonValue) -> ApiProfile {
    ApiProfile {
        id: DEFAULT_PROFILE_ID.into(),
        name: "默认配置".into(),
        model: model.into(),
        proxy_url: proxy_url.into(),
        api_key: non_empty_string(auth.get("OPENAI_API_KEY")),
        ..Default::default()
    }
}

pub(super) fn api_routing() -> Result<ApiRouting, String> {
    let saved = crate::core::db::read_global_value("nexusdesk.codex.saved")?;
    let mut routing = saved
        .map(|source| serde_json::from_str(&source).map_err(|error| error.to_string()))
        .unwrap_or_else(|| Ok(ApiRouting::default()))?;
    let defaults = ApiRouting::default();
    // 旧版使用 0 表示关闭，迁移后由独立开关控制。
    if routing.ping_retry_limit == 0 {
        routing.ping_retry_limit = defaults.ping_retry_limit;
    }
    if routing.idle_retry_seconds == 0 {
        routing.idle_retry_seconds = defaults.idle_retry_seconds;
    }
    Ok(routing)
}

fn merge_routing(routing: &mut ApiRouting, previous: &ApiRouting) -> Result<(), String> {
    if !(1..=3600).contains(&routing.timeout_seconds) {
        return Err("超时时间必须为 1–3600 秒".into());
    }
    if !(1..=100).contains(&routing.ping_retry_limit) {
        return Err("连续 Ping 上限必须为 1–100 次".into());
    }
    if !(1..=3600).contains(&routing.idle_retry_seconds) {
        return Err("无输出重试阈值必须为 1–3600 秒".into());
    }
    if !(1..=20).contains(&routing.error_limit) {
        return Err("错误上限必须为 1–20 次".into());
    }
    let mut ids = std::collections::HashSet::new();
    for profile in &mut routing.profiles {
        if profile.id.is_empty() || !ids.insert(profile.id.clone()) {
            return Err("配置组标识重复或为空".into());
        }
        profile.normalize_models();
        profile.proxy_url = normalize_base_url(&profile.proxy_url);
        profile.api_key = profile
            .api_key
            .take()
            .map(|key| normalize_api_key(&key))
            .filter(|key| !key.is_empty());
        validate_api_base_url(&profile.proxy_url)?;
        if profile
            .api_key
            .as_deref()
            .is_none_or(|key| key.trim().is_empty())
        {
            profile.api_key = std::iter::once(&profile.id)
                .chain(&profile.api_key_source_ids)
                .find_map(|id| {
                    previous
                        .profiles
                        .iter()
                        .find(|old| old.id == *id)
                        .and_then(|old| old.api_key.clone())
                });
        }
        profile.api_key_configured = profile.api_key.is_some();
    }
    if !routing.profiles.is_empty() && !ids.contains(&routing.active_profile_id) {
        return Err("请选择有效的当前配置组".into());
    }
    Ok(())
}

fn normalize_api_key(value: &str) -> String {
    value
        .trim()
        .split_once(' ')
        .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("Bearer"))
        .map(|(_, token)| token.trim())
        .unwrap_or(value.trim())
        .to_owned()
}

fn normalize_base_url(value: &str) -> String {
    let value = value.trim().trim_end_matches('/');
    if value.is_empty() {
        return String::new();
    }
    match reqwest::Url::parse(value) {
        Ok(mut url)
            if url.query().is_none()
                && url.fragment().is_none()
                && url.username().is_empty()
                && url.password().is_none() =>
        {
            let path = url.path().trim_end_matches('/');
            if path != "/v1" && !path.ends_with("/v1") {
                url.set_path(&format!("{}/v1", path));
            }
            url.to_string().trim_end_matches('/').to_owned()
        }
        _ => value.to_owned(),
    }
}

fn validate_api_base_url(value: &str) -> Result<(), String> {
    if value.is_empty() {
        return Ok(());
    }
    let url = reqwest::Url::parse(value).map_err(|_| "API 地址无效")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("API 地址必须为不含凭据、查询或片段的 HTTP(S) 地址".into());
    }
    Ok(())
}

fn shell_environment(config: &toml::Value) -> Option<&toml::Value> {
    config.get("shell_environment_policy")?.get("set")
}

fn update_imagegen_settings(
    config: &mut toml::Value,
    proxy_url: Option<&str>,
    api_key: Option<&str>,
) -> Result<(), String> {
    let proxy_url = proxy_url.map(normalize_base_url);
    if let Some(url) = &proxy_url {
        validate_api_base_url(url).map_err(|error| format!("ImageGen {error}"))?;
    }
    let api_key = api_key.map(normalize_api_key).filter(|key| !key.is_empty());
    if api_key.is_none()
        && proxy_url.as_ref().is_none_or(|url| {
            url.is_empty()
                && shell_environment(config)
                    .and_then(|env| env.get("OPENAI_BASE_URL"))
                    .is_none()
        })
    {
        return Ok(());
    }
    let env = config
        .as_table_mut()
        .ok_or("config.toml 顶层必须是表")?
        .entry("shell_environment_policy")
        .or_insert_with(|| toml::Value::Table(Default::default()))
        .as_table_mut()
        .ok_or("shell_environment_policy 必须是表")?
        .entry("set")
        .or_insert_with(|| toml::Value::Table(Default::default()))
        .as_table_mut()
        .ok_or("shell_environment_policy.set 必须是表")?;
    if let Some(url) = proxy_url {
        if url.is_empty() {
            env.remove("OPENAI_BASE_URL");
        } else {
            env.insert("OPENAI_BASE_URL".into(), toml::Value::String(url));
        }
    }
    if let Some(key) = api_key {
        env.insert("OPENAI_API_KEY".into(), toml::Value::String(key));
    }
    Ok(())
}

fn codex_dir() -> Result<PathBuf, String> {
    // 桌面应用统一读取当前用户的 Codex 配置，避免继承启动进程中的 CODEX_HOME。
    dirs::home_dir()
        .map(|home| home.join(".codex"))
        .ok_or_else(|| "找不到 Codex 配置目录".into())
}

pub(in crate::commands) struct ApiConfig {
    pub model: String,
    pub base_url: String,
    pub api_key: Option<String>,
    pub account_id: Option<String>,
    pub wire_api: String,
}

fn non_empty_string(value: Option<&JsonValue>) -> Option<String> {
    value
        .and_then(JsonValue::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

fn auth_credentials(auth: &JsonValue) -> (Option<String>, Option<String>) {
    let tokens = auth.get("tokens");
    let api_key = non_empty_string(auth.get("OPENAI_API_KEY"))
        .map(|key| normalize_api_key(&key))
        .or_else(|| non_empty_string(tokens.and_then(|value| value.get("access_token"))))
        .or_else(|| non_empty_string(auth.get("access_token")));
    let account_id = non_empty_string(tokens.and_then(|value| value.get("account_id")))
        .or_else(|| non_empty_string(auth.get("account_id")));
    (api_key, account_id)
}

pub(in crate::commands) fn api_config() -> Result<ApiConfig, String> {
    let dir = codex_dir()?;
    let config = read_config(&dir.join("config.toml"))?;
    let provider = config
        .get("model_provider")
        .and_then(toml::Value::as_str)
        .unwrap_or("");
    let model = config
        .get("model")
        .and_then(toml::Value::as_str)
        .unwrap_or("")
        .trim()
        .to_owned();
    if model.is_empty() {
        return Err("请先在 Codex 设置中配置模型".into());
    }
    let base_url = config
        .get("openai_base_url")
        .filter(|_| provider == "openai" || provider.is_empty())
        .or_else(|| {
            config
                .get("model_providers")
                .and_then(|providers| providers.get(provider))
                .and_then(|item| item.get("base_url"))
        })
        .and_then(toml::Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .unwrap_or("https://api.openai.com/v1")
        .trim()
        .trim_end_matches('/')
        .to_owned();
    let wire_api = config
        .get("model_providers")
        .and_then(|providers| providers.get(provider))
        .and_then(|item| item.get("wire_api"))
        .and_then(toml::Value::as_str)
        .unwrap_or("responses")
        .to_owned();
    let auth = read_json(&dir.join("auth.json"))?;
    let (api_key, account_id) = auth_credentials(&auth);
    Ok(ApiConfig {
        model,
        base_url,
        api_key,
        account_id,
        wire_api,
    })
}

fn read_json(path: &PathBuf) -> Result<JsonValue, String> {
    match fs::read(path) {
        Ok(bytes) => {
            serde_json::from_slice(&bytes).map_err(|error| format!("无法解析 auth.json：{error}"))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Ok(JsonValue::Object(Default::default()))
        }
        Err(error) => Err(error.to_string()),
    }
}

pub(in crate::commands) fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or("配置文件路径无效")?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let mut temporary =
        tempfile::NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
    temporary
        .write_all(bytes)
        .map_err(|error| error.to_string())?;
    temporary
        .as_file()
        .sync_all()
        .map_err(|error| error.to_string())?;
    temporary.persist(path).map_err(|error| error.to_string())?;
    Ok(())
}

fn read_config(path: &PathBuf) -> Result<toml::Value, String> {
    match fs::read_to_string(path) {
        Ok(source) => source
            .parse()
            .map_err(|error| format!("无法解析 config.toml：{error}")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Ok(toml::Value::Table(Default::default()))
        }
        Err(error) => Err(error.to_string()),
    }
}

fn update_base_url(config: &mut toml::Value, value: &str) -> Result<(), String> {
    let table = config.as_table_mut().ok_or("config.toml 顶层必须是表")?;
    let configured_provider = table
        .get("model_provider")
        .and_then(toml::Value::as_str)
        .filter(|provider| !provider.is_empty())
        .map(str::to_owned);
    let generated_provider = configured_provider.is_none() && !value.is_empty();
    let provider_id = configured_provider.unwrap_or_else(|| "openai".to_owned());
    if provider_id == "openai" && !generated_provider {
        if value.is_empty() {
            table.remove("openai_base_url");
        } else {
            table.insert("openai_base_url".into(), toml::Value::String(value.into()));
        }
    }
    if generated_provider {
        table.insert(
            "model_provider".into(),
            toml::Value::String("nexusdesk".into()),
        );
        let providers = table
            .entry("model_providers")
            .or_insert_with(|| toml::Value::Table(Default::default()))
            .as_table_mut()
            .ok_or("model_providers 必须是表")?;
        let provider = providers
            .entry("nexusdesk")
            .or_insert_with(|| toml::Value::Table(Default::default()))
            .as_table_mut()
            .ok_or("当前 Codex 模型提供方配置必须是表")?;
        provider.insert("name".into(), toml::Value::String("NexusDesk".into()));
        provider.insert("base_url".into(), toml::Value::String(value.into()));
        return Ok(());
    }
    let provider = table
        .get_mut("model_providers")
        .and_then(toml::Value::as_table_mut)
        .and_then(|providers| providers.get_mut(&provider_id));
    match (provider, value.is_empty()) {
        (Some(provider), false) => {
            let provider = provider
                .as_table_mut()
                .ok_or("当前 Codex 模型提供方配置必须是表")?;
            let name_missing = provider
                .get("name")
                .and_then(toml::Value::as_str)
                .is_none_or(|name| name.trim().is_empty());
            if name_missing {
                provider.insert("name".into(), toml::Value::String(provider_id.clone()));
            }
            provider.insert("base_url".into(), toml::Value::String(value.into()));
        }
        (Some(provider), true) => {
            if let Some(provider) = provider.as_table_mut() {
                provider.remove("base_url");
            }
        }
        (None, false) if provider_id == "openai" => {}
        (None, false) => {
            return Err(format!(
                "config.toml 中不存在 model_providers.{provider_id}，无法更新 base_url"
            ));
        }
        (None, true) => {}
    }
    Ok(())
}

#[tauri::command]
pub fn codex_settings_read() -> Result<CodexSettings, String> {
    let mut routing = api_routing()?;
    let dir = codex_dir()?;
    let path = dir.join("config.toml");
    let mut config = read_config(&path)?;
    // 仅首次初始化尚未配置模型或提供方的文件；已有配置只更新版本标记。
    let provider = config
        .get("model_provider")
        .and_then(toml::Value::as_str)
        .unwrap_or("")
        .trim();
    let has_base_url = config
        .get("openai_base_url")
        .and_then(toml::Value::as_str)
        .is_some_and(|value| !value.trim().is_empty())
        || config
            .get("model_providers")
            .and_then(toml::Value::as_table)
            .is_some_and(|providers| {
                providers.values().any(|item| {
                    item.get("base_url")
                        .and_then(toml::Value::as_str)
                        .is_some_and(|value| !value.trim().is_empty())
                })
            });
    let has_model = non_empty_config_model(&config).is_some();
    let valid_config = !provider.is_empty() || has_base_url || has_model;
    let source = fs::read_to_string(&path).unwrap_or_default();
    let marker = format!("# NexusDesk version: {}", env!("CARGO_PKG_VERSION"));
    let current_marker = source.lines().next().unwrap_or_default();
    let already_initialized = current_marker.starts_with("# NexusDesk version:");
    let updated = if current_marker == marker {
        source.clone()
    } else if already_initialized || valid_config {
        if already_initialized {
            source.replacen(current_marker, &marker, 1)
        } else {
            format!("{marker}\n{source}")
        }
    } else {
        config
            .as_table_mut()
            .ok_or("config.toml 顶层必须是表")?
            .insert("model".into(), toml::Value::String("gpt-6.1-sol".into()));
        format!(
            "{marker}\n{}",
            toml::to_string_pretty(&config).map_err(|error| error.to_string())?
        )
    };
    if updated != source {
        write_atomic(&path, updated.as_bytes())?;
    }
    let provider = config
        .get("model_provider")
        .and_then(toml::Value::as_str)
        .unwrap_or("");
    let proxy_url = config
        .get("openai_base_url")
        .filter(|_| provider == "openai" || provider.is_empty())
        .or_else(|| {
            config
                .get("model_providers")
                .and_then(|providers| providers.get(provider))
                .and_then(|item| item.get("base_url"))
        })
        .and_then(toml::Value::as_str)
        .unwrap_or("")
        .to_owned();
    let auth = read_json(&dir.join("auth.json"))?;
    let (api_key, _) = auth_credentials(&auth);
    let api_key_configured = api_key.is_some();
    let model = non_empty_config_model(&config)
        .unwrap_or_default()
        .to_owned();
    if routing.profiles.is_empty() {
        routing.active_profile_id = DEFAULT_PROFILE_ID.into();
        routing
            .profiles
            .push(default_profile(&model, &proxy_url, &auth));
    }
    for profile in &mut routing.profiles {
        profile.prepare_for_display();
    }
    let env = shell_environment(&config);
    Ok(CodexSettings {
        wire_api: config
            .get("model_providers")
            .and_then(|providers| providers.get(provider))
            .and_then(|item| item.get("wire_api"))
            .and_then(toml::Value::as_str)
            .unwrap_or("responses")
            .to_owned(),
        profiles: routing.profiles,
        active_profile_id: routing.active_profile_id,
        timeout_fallback: routing.timeout_fallback,
        timeout_seconds: routing.timeout_seconds,
        ping_retry_enabled: routing.ping_retry_enabled,
        ping_retry_limit: routing.ping_retry_limit,
        idle_retry_enabled: routing.idle_retry_enabled,
        idle_retry_seconds: routing.idle_retry_seconds,
        error_fallback: routing.error_fallback,
        error_limit: routing.error_limit,
        model,
        proxy_url,
        api_key_configured,
        imagegen_proxy_url: env
            .and_then(|env| env.get("OPENAI_BASE_URL"))
            .and_then(toml::Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        imagegen_api_key_configured: env
            .and_then(|env| env.get("OPENAI_API_KEY"))
            .and_then(toml::Value::as_str)
            .is_some_and(|key| !key.trim().is_empty()),
        imagegen_trust: routing.imagegen_trust,
        trust_mode: config.get("sandbox_mode").and_then(toml::Value::as_str)
            == Some("danger-full-access"),
        use_webscout_search: routing.use_webscout_search,
        show_tooltips: config
            .get("tui")
            .and_then(|tui| tui.get("show_tooltips"))
            .and_then(toml::Value::as_bool)
            .unwrap_or(true),
        newline_shortcut: NewlineShortcut::from_config(&config),
        check_for_update_on_startup: config
            .get("check_for_update_on_startup")
            .and_then(toml::Value::as_bool)
            .unwrap_or(true),
    })
}

fn non_empty_config_model(config: &toml::Value) -> Option<&str> {
    config
        .get("model")
        .and_then(toml::Value::as_str)
        .map(str::trim)
        .filter(|model| !model.is_empty())
}

#[tauri::command]
pub fn codex_settings_save(mut input: CodexSettingsInput) -> Result<(), String> {
    let _write_guard = SETTINGS_WRITE_LOCK
        .lock()
        .map_err(|error| format!("无法锁定 Codex 配置：{error}"))?;
    let dir = codex_dir()?;
    let mut previous = api_routing()?;
    if previous.profiles.is_empty() && !input.routing.profiles.is_empty() {
        let auth = read_json(&dir.join("auth.json"))?;
        previous.profiles.push(default_profile("", "", &auth));
    }
    merge_routing(&mut input.routing, &previous)?;
    if let Some(profile) = input
        .routing
        .profiles
        .iter_mut()
        .find(|profile| profile.id == input.routing.active_profile_id)
    {
        input.model = profile.model.clone();
        input.proxy_url = profile.proxy_url.clone();
        input.api_key = profile.api_key.clone();
    }
    let key = input
        .api_key
        .as_deref()
        .filter(|key| !key.trim().is_empty());

    let auth_bytes = if let Some(key) = key {
        let mut auth = read_json(&dir.join("auth.json"))?;
        let object = auth
            .as_object_mut()
            .ok_or("auth.json 顶层必须是 JSON 对象")?;
        object.insert("OPENAI_API_KEY".into(), JsonValue::String(key.to_owned()));
        Some(serde_json::to_vec_pretty(&auth).map_err(|error| error.to_string())?)
    } else if !input.routing.profiles.is_empty() {
        let mut auth = read_json(&dir.join("auth.json"))?;
        let object = auth
            .as_object_mut()
            .ok_or("auth.json 顶层必须是 JSON 对象")?;
        object.remove("OPENAI_API_KEY");
        Some(serde_json::to_vec_pretty(&auth).map_err(|error| error.to_string())?)
    } else {
        None
    };

    let path = dir.join("config.toml");
    let mut config = read_config(&path)?;
    let newline_shortcut = input.newline_shortcut.filter(|shortcut| {
        newline_binding(&config).is_none()
            || NewlineShortcut::from_config(&config) != Some(*shortcut)
    });
    let table = config.as_table_mut().ok_or("config.toml 顶层必须是表")?;
    let model = input.model.trim();
    if model.is_empty() {
        table.remove("model");
    } else {
        table.insert("model".into(), toml::Value::String(model.into()));
    }
    if input.trust_mode {
        table.insert(
            "sandbox_mode".into(),
            toml::Value::String("danger-full-access".into()),
        );
    } else {
        table.remove("sandbox_mode");
    }

    let tui = table
        .entry("tui")
        .or_insert_with(|| toml::Value::Table(Default::default()))
        .as_table_mut()
        .ok_or("tui 必须是表")?;
    tui.insert(
        "show_tooltips".into(),
        toml::Value::Boolean(input.show_tooltips),
    );
    if let Some(shortcut) = newline_shortcut {
        let keymap = tui
            .entry("keymap")
            .or_insert_with(|| toml::Value::Table(Default::default()))
            .as_table_mut()
            .ok_or("tui.keymap 必须是表")?;
        let editor = keymap
            .entry("editor")
            .or_insert_with(|| toml::Value::Table(Default::default()))
            .as_table_mut()
            .ok_or("tui.keymap.editor 必须是表")?;
        editor.insert("insert_newline".into(), shortcut.bindings());
    }
    table.insert(
        "check_for_update_on_startup".into(),
        toml::Value::Boolean(input.check_for_update_on_startup),
    );

    let proxy_url = normalize_base_url(&input.proxy_url);
    if !proxy_url.is_empty() {
        let parsed =
            reqwest::Url::parse(&proxy_url).map_err(|error| format!("代理地址无效：{error}"))?;
        if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
            return Err("代理地址必须是 HTTP 或 HTTPS URL".into());
        }
    }
    update_base_url(&mut config, &proxy_url)?;
    update_imagegen_settings(
        &mut config,
        input.imagegen_proxy_url.as_deref(),
        input.imagegen_api_key.as_deref(),
    )?;

    let source = toml::to_string_pretty(&config).map_err(|error| error.to_string())?;
    let source = format!(
        "# NexusDesk version: {}\n{source}",
        env!("CARGO_PKG_VERSION")
    );
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    write_atomic(&path, source.as_bytes())?;
    if let Some(auth_bytes) = auth_bytes {
        write_atomic(&dir.join("auth.json"), &auth_bytes)?;
    }
    let mut saved = serde_json::to_value(&input).map_err(|error| error.to_string())?;
    let auth = read_json(&dir.join("auth.json"))?;
    saved["apiKey"] = auth
        .get("OPENAI_API_KEY")
        .cloned()
        .unwrap_or(JsonValue::Null);
    crate::core::db::write_global_value(
        "nexusdesk.codex.saved",
        &serde_json::to_string(&saved).map_err(|error| error.to_string())?,
    )?;
    Ok(())
}

#[tauri::command]
pub async fn codex_browser_mcp_enable(
    app: tauri::AppHandle,
    initial_url: String,
) -> Result<Vec<String>, String> {
    let marker = initial_url
        .strip_prefix("about:blank#codex-")
        .ok_or("无效的网页标识")?;
    uuid::Uuid::parse_str(marker).map_err(|_| "无效的网页标识")?;
    let node = std::process::Command::new("node")
        .arg("--version")
        .output()
        .map_err(|error| format!("浏览器 MCP 无法启动：未找到 Node.js。请安装 Node.js 22 或更高版本，并确保 node 在 NexusDesk 的 PATH 中。{error}"))?;
    if !node.status.success() {
        return Err(format!(
            "浏览器 MCP 无法启动：Node.js 版本检查失败：{}",
            String::from_utf8_lossy(&node.stderr).trim()
        ));
    }
    let version = String::from_utf8_lossy(&node.stdout);
    let major = version
        .trim()
        .trim_start_matches('v')
        .split('.')
        .next()
        .and_then(|value| value.parse::<u32>().ok())
        .ok_or_else(|| format!("浏览器 MCP 无法识别 Node.js 版本：{}", version.trim()))?;
    if major < 22 {
        return Err(format!(
            "浏览器 MCP 需要 Node.js 22 或更高版本，当前版本为 {}。",
            version.trim()
        ));
    }
    let profile =
        crate::profiles::codex_browser_webview_directory(&crate::profiles::data_directory(&app))
            .join("EBWebView");
    let script = crate::profiles::data_directory(&app).join("codex-bound-browser.mjs");
    {
        let _write_guard = SETTINGS_WRITE_LOCK
            .lock()
            .map_err(|error| error.to_string())?;
        write_atomic(&script, include_bytes!("codex_browser_mcp.mjs"))?;
    }
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(2))
        .build()
        .map_err(|error| error.to_string())?;
    // 等待本次创建的 WebView 出现在调试目标中，只按唯一初始地址绑定一次。
    for _ in 0..50 {
        let target = async {
            let source = fs::read_to_string(profile.join("DevToolsActivePort")).ok()?;
            let port: u16 = source.lines().next()?.parse().ok()?;
            let targets: JsonValue = client
                .get(format!("http://127.0.0.1:{port}/json/list"))
                .send()
                .await
                .ok()?
                .json()
                .await
                .ok()?;
            let matches: Vec<_> = targets
                .as_array()?
                .iter()
                .filter(|target| target["type"] == "page" && target["url"] == initial_url)
                .collect();
            if matches.len() != 1 {
                return None;
            }
            matches[0]["id"].as_str().map(str::to_owned)
        }
        .await;
        if let Some(target_id) = target {
            let args = vec![
                script.to_string_lossy().into_owned(),
                profile.to_string_lossy().into_owned(),
                initial_url,
                target_id,
            ];
            return Ok(vec![
                "mcp_servers.nexusdesk-browser.command=\"node\"".into(),
                format!(
                    "mcp_servers.nexusdesk-browser.args={}",
                    serde_json::to_string(&args).map_err(|error| error.to_string())?
                ),
            ]);
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    Err("等待绑定网页超时，请重新点击按钮；未连接到其他网页".into())
}
