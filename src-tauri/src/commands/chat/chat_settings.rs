use crate::commands::codex::codex_settings::{ApiConfig, api_config, write_atomic};
use serde::{Deserialize, Serialize};
use std::{fs, path::PathBuf, sync::Mutex};

static WRITE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
struct Profile {
    id: String,
    name: String,
    api: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    key: Option<String>,
    key_configured: bool,
    model: String,
    format: String,
    image_model: Option<String>,
    image_size: Option<String>,
    custom_size: Option<String>,
    count: Option<u8>,
    quality: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Group {
    active_id: String,
    profiles: Vec<Profile>,
}

impl Default for Group {
    fn default() -> Self {
        Self {
            active_id: "codex".into(),
            profiles: Vec::new(),
        }
    }
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSettings {
    text: Group,
    image: Group,
    image_defaults: Profile,
}

fn path() -> Result<PathBuf, String> {
    dirs::config_dir()
        .map(|root| root.join("NexusDesk").join("chat-settings-v1.bin"))
        .ok_or_else(|| "找不到对话配置目录".into())
}

fn load() -> Result<ChatSettings, String> {
    read_settings(&path()?)
}

fn read_settings(path: &std::path::Path) -> Result<ChatSettings, String> {
    match fs::read(path) {
        Ok(bytes) => {
            #[cfg(windows)]
            let bytes = crate::commands::browser::browser_passwords::crypt(&bytes, true)?;
            serde_json::from_slice(&bytes).map_err(|err| format!("对话配置无效：{err}"))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(ChatSettings::default()),
        Err(err) => Err(err.to_string()),
    }
}

impl ChatSettings {
    fn redact(&mut self) {
        self.image_defaults.key = None;
        for profile in self
            .text
            .profiles
            .iter_mut()
            .chain(&mut self.image.profiles)
        {
            profile.key_configured = profile.key.take().is_some();
        }
    }

    fn merge_keys(&mut self, previous: Self) -> Result<(), String> {
        self.image_defaults.key = None;
        for (group, old) in [
            (&mut self.text, previous.text),
            (&mut self.image, previous.image),
        ] {
            let mut ids = std::collections::HashSet::new();
            for profile in &mut group.profiles {
                if profile.id.is_empty() || profile.id == "codex" || !ids.insert(&profile.id) {
                    return Err("配置组标识无效或重复".into());
                }
                profile.key = match profile.key.take() {
                    Some(key) => Some(key.trim().to_owned()).filter(|key| !key.is_empty()),
                    None => old
                        .profiles
                        .iter()
                        .find(|item| item.id == profile.id)
                        .and_then(|item| item.key.clone()),
                };
            }
        }
        Ok(())
    }
}

#[tauri::command]
pub fn chat_settings_read() -> Result<ChatSettings, String> {
    let mut settings = load()?;
    settings.redact();
    Ok(settings)
}

#[tauri::command]
pub fn chat_settings_save(input: ChatSettings) -> Result<(), String> {
    save_settings(&path()?, input)
}

fn save_settings(path: &std::path::Path, mut input: ChatSettings) -> Result<(), String> {
    let _guard = WRITE_LOCK.lock().map_err(|_| "对话配置锁不可用")?;
    input.merge_keys(read_settings(path)?)?;
    let bytes = serde_json::to_vec(&input).map_err(|err| err.to_string())?;
    #[cfg(windows)]
    let bytes = crate::commands::browser::browser_passwords::crypt(&bytes, false)?;
    write_atomic(path, &bytes)
}

pub(super) fn resolve(id: &str, image: bool) -> Result<ApiConfig, String> {
    if id == "codex" {
        return api_config();
    }
    let settings = load()?;
    let group = if image { settings.image } else { settings.text };
    group.resolve(id, image)
}

impl Group {
    fn resolve(self, id: &str, image: bool) -> Result<ApiConfig, String> {
        let profile = self
            .profiles
            .into_iter()
            .find(|item| item.id == id)
            .ok_or("请求配置组不存在")?;
        if profile.api.trim().is_empty() {
            return Err("请填写 API 地址".into());
        }
        if !image && profile.model.trim().is_empty() {
            return Err("请填写对话模型".into());
        }
        Ok(ApiConfig {
            base_url: profile.api.trim().into(),
            model: profile.model.trim().into(),
            api_key: profile.key,
            account_id: None,
            wire_api: profile.format,
        })
    }
}
