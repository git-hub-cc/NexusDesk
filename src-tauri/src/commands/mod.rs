pub mod cloud_sync;
pub mod database_cmds;
pub mod document_cmds;
pub mod document_conversion;
pub mod fs_cmds;
pub mod git_cmds;
mod pdf_markdown;
pub mod project_cmds;
pub mod remote_cmds;
pub mod settings_cmds;
pub mod terminal_cmds;
pub mod terminal_drop;
pub mod terminal_output;

pub mod android_tab_audio;
pub mod browser_cmds;
pub mod browser_downloads;
pub mod browser_extensions;
mod browser_layout_state;
#[cfg(windows)]
mod browser_native;
pub mod browser_passwords;
pub mod chat;
pub mod chat_images;
pub mod chat_settings;
pub mod clipboard_cmds;
#[cfg(windows)]
mod clipboard_windows;
pub mod codex_diagnostics;
pub mod codex_export;
pub mod codex_proxy;
pub mod codex_settings;
pub mod file_drag;
pub mod graph_cmds;
pub mod http_cmds;
pub mod markdown_preview;
pub mod media_import;
pub mod music_cmds;
pub mod navigation_cmds;
pub mod preview_cmds;
pub mod stt_cmds;
pub mod video_cmds;

pub mod menu_cmds;

pub mod capture_cmds;

pub(crate) mod native_capture;

mod theme_palette {
    pub(super) const BORDER: u32 = 0x1e1f22;
    pub(super) const BACKGROUND: u32 = 0x2b2d30;
    pub(super) const PRESSED: u32 = 0x2f65ca;
    pub(super) const SUBTLE_HOVER: u32 = 0x37393c;
    pub(super) const DISABLED: u32 = 0x777c86;
    pub(super) const FOREGROUND: u32 = 0xa9b7c6;
    pub(super) const FOREGROUND_ON_ACCENT: u32 = 0xffffff;
}

pub mod snapshot_cmds;

pub mod android_mirror;
mod mirror_display_power;
pub mod software_manager;

pub mod graph_index;
