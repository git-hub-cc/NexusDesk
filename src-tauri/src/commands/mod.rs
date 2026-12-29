pub mod android;
pub mod browser;
pub mod capture;
pub mod chat;
pub mod clipboard;
pub mod codex;
pub mod database;
pub mod desktop;
pub mod documents;
pub mod files;
pub mod git;
pub mod graph;
pub mod http;
pub mod media;
pub mod music;
pub mod projects;
pub mod remotion;
pub mod settings;
pub mod speech;
pub mod terminal;

mod theme_palette {
    pub(super) const BORDER: u32 = 0x1e1f22;
    pub(super) const BACKGROUND: u32 = 0x2b2d30;
    pub(super) const PRESSED: u32 = 0x2f65ca;
    pub(super) const SUBTLE_HOVER: u32 = 0x37393c;
    pub(super) const DISABLED: u32 = 0x777c86;
    pub(super) const FOREGROUND: u32 = 0xa9b7c6;
    pub(super) const FOREGROUND_ON_ACCENT: u32 = 0xffffff;
}
