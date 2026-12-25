// 防止 Windows 发布版本额外显示控制台窗口，请勿删除！
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if let Some(code) = nexusdesk_lib::cli_entry() {
        std::process::exit(code);
    }
    nexusdesk_lib::run()
}
