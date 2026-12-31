mod capture_service;
mod cli;
mod clone_service;
pub mod commands;
pub mod core;
mod logging;
#[cfg(debug_assertions)]
mod memory_diagnostics;
mod profiles;
#[cfg(windows)]
mod project_file_message;
mod speech_input;
pub mod state;

use commands::desktop::editor_display_power::EditorDisplayWake;
use state::AppState;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{Emitter, Manager};

pub fn cli_entry() -> Option<i32> {
    cli::entry()
}

static STT_SHORTCUT_USERS: OnceLock<Mutex<usize>> = OnceLock::new();

#[tauri::command]
fn toggle_page_devtools(webview: tauri::Webview) -> Result<(), String> {
    if webview.is_devtools_open() {
        webview.close_devtools();
    } else {
        webview.open_devtools();
    }
    Ok(())
}

#[tauri::command]
fn close_page_devtools(webview: tauri::Webview) {
    if webview.is_devtools_open() {
        webview.close_devtools();
    }
}

#[tauri::command]
fn stt_shortcut_register(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(windows)]
    {
        use tauri_plugin_global_shortcut::GlobalShortcutExt;
        let users = STT_SHORTCUT_USERS.get_or_init(|| Mutex::new(0));
        let mut users = users.lock().map_err(|error| error.to_string())?;
        log::info!("[speech-remote] register-request users={users}");
        if *users == 0 {
            app.global_shortcut()
                .register("MediaPlayPause")
                .map_err(|error| {
                    log::warn!("[speech-remote] register-failed: {error}");
                    error.to_string()
                })?;
        }
        *users += 1;
        log::info!("[speech-remote] register-ready users={users}");
    }
    #[cfg(not(windows))]
    let _ = app;
    Ok(())
}

#[tauri::command]
fn stt_shortcut_unregister(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(windows)]
    {
        use tauri_plugin_global_shortcut::GlobalShortcutExt;
        let users = STT_SHORTCUT_USERS.get_or_init(|| Mutex::new(0));
        let mut users = users.lock().map_err(|error| error.to_string())?;
        log::info!("[speech-remote] unregister-request users={users}");
        if *users == 0 {
            return Ok(());
        }
        *users -= 1;
        if *users == 0 {
            app.global_shortcut()
                .unregister("MediaPlayPause")
                .map_err(|error| {
                    log::warn!("[speech-remote] unregister-failed: {error}");
                    error.to_string()
                })?;
        }
        log::info!("[speech-remote] unregister-complete users={users}");
    }
    #[cfg(not(windows))]
    let _ = app;
    Ok(())
}

fn is_project_window(label: &str) -> bool {
    label == "main"
        || label.strip_prefix("window-").is_some_and(|suffix| {
            !suffix.is_empty() && suffix.bytes().all(|byte| byte.is_ascii_digit())
        })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    configure_bundled_software();
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == clone_service::WORKER_ARGUMENT)
    {
        clone_service::run_worker();
        return;
    }
    logging::init().expect("Cannot initialize application logs");
    if std::env::args_os().any(|arg| arg == "--capture-service") {
        capture_service::run();
        return;
    }
    let project_value =
        commands::projects::project_cmds::project_value_argument(std::env::args_os());
    let project = project_value
        .as_ref()
        .filter(|v| !v.starts_with("sftp://"))
        .map(PathBuf::from);
    let project_handoff = commands::projects::project_cmds::ProjectHandoff::from_startup();
    let startup_url = commands::projects::project_cmds::startup_url_argument(std::env::args_os());
    let startup_file = commands::projects::project_cmds::startup_file_argument(std::env::args_os());
    let project = project.or_else(|| {
        startup_file
            .as_ref()
            .and_then(|path| path.parent().map(|parent| parent.to_path_buf()))
    });
    let startup_project = if let Some(value) = project_value {
        commands::projects::project_cmds::StartupProject::from_argument(value)
    } else {
        commands::projects::project_cmds::StartupProject::resolve(
            project,
            std::env::args_os().len() == 1,
        )
    };
    let project = &startup_project.local;
    let project_identity = startup_project
        .remote
        .as_deref()
        .map(PathBuf::from)
        .or_else(|| project.clone());
    match profiles::activate_existing_project(project_identity.as_deref(), startup_file.as_deref())
    {
        Ok(true) => return,
        Ok(false) => {}
        Err(error) => {
            log::warn!("Cannot open file in existing project: {error}");
            #[cfg(windows)]
            project_file_message::show_delivery_error();
            return;
        }
    }
    let window_project = project_identity.clone();
    let profile_root = dirs::home_dir()
        .expect("Cannot find home directory")
        .join(".nexus/profiles");
    let profile = profiles::allocate(&profile_root, project_identity.as_deref())
        .expect("Cannot create project profile");
    let window_state_file = format!(
        "window-state-{}.json",
        profiles::profile_key(project_identity.as_deref()).expect("Cannot identify project")
    );
    log::info!("Project WebView2 profile: {}", profile.directory.display());
    tauri::Builder::default()
        .manage(startup_project)
        .manage(commands::projects::project_cmds::StartupUrl(startup_url))
        .manage(commands::projects::project_cmds::OpenFiles(Mutex::new(
            startup_file
                .into_iter()
                .map(|path| path.to_string_lossy().into_owned())
                .collect(),
        )))
        .manage(project_handoff)
        .manage(profile)
        // 让 WebView2 管理 TSF 焦点和输入法组字；激活时解除宿主的
        // IMM 上下文可能让输入法回退到 IMM32。
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state == tauri_plugin_global_shortcut::ShortcutState::Pressed
                        && shortcut.key == tauri_plugin_global_shortcut::Code::MediaPlayPause
                    {
                        log::info!("[speech-remote] native-key-received key=MediaPlayPause state=Pressed");
                        if let Err(error) = app.emit("nexusdesk-speech-toggle", serde_json::json!({
                            "wiredRemote": true,
                        })) {
                            log::warn!("[speech-remote] native-event-emit-failed: {error}");
                        } else {
                            log::info!("[speech-remote] native-event-emitted");
                        }
                    }
                })
                .build(),
        )
        // 在 window-state 的 set_size 测量边框偏移之前，先规范化
        // 隐藏且无装饰 HWND 的客户区；初始 WM_NCCALCSIZE
        // 仍可能包含原生标题栏，导致恢复后的高度偏大。
        .plugin(tauri::plugin::Builder::<tauri::Wry>::new("window-frame")
            .on_window_ready(move |window| {
                if window.label() == "main" {
                    #[cfg(windows)]
                    if let Err(error) = project_file_message::install(&window) {
                        log::warn!("Cannot receive project file requests: {error}");
                    }
                    profiles::mark_project_window(&window, window_project.as_deref());
                }
                #[cfg(windows)]
                if window.label() == "main" && !window.is_decorated().unwrap_or(true) {
                    use windows_sys::Win32::UI::WindowsAndMessaging::{
                        SetWindowPos, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE,
                        SWP_NOSIZE, SWP_NOZORDER,
                    };
                    if let Ok(hwnd) = window.hwnd() {
                        // 重新计算非客户区，不显示窗口或调整尺寸。
                        if unsafe { SetWindowPos(hwnd.0 as _, std::ptr::null_mut(), 0, 0, 0, 0,
                            SWP_FRAMECHANGED | SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER) } == 0 {
                            log::warn!("Cannot initialize window frame: {}", std::io::Error::last_os_error());
                        }
                    }
                }
                #[cfg(not(windows))]
                let _ = window;
            })
            .build())
        .plugin(tauri_plugin_window_state::Builder::default()
            .with_filename(window_state_file)
            .with_filter(|label| label == "main")
            .with_state_flags(tauri_plugin_window_state::StateFlags::SIZE
                | tauri_plugin_window_state::StateFlags::POSITION
                | tauri_plugin_window_state::StateFlags::MAXIMIZED)
            .build())
        .manage(commands::android::android_mirror::MirrorState::default())
        .manage(commands::android::android_mirror::app_windows::AppWindows::default())
        .manage(commands::android::android_mirror::DeviceTracker::default())
        .manage(commands::android::android_mirror::MediaCacheLeases::default())
        .manage(commands::android::android_tab_audio::TabAudioState::default())
        .manage(commands::capture::capture_cmds::CaptureState::default())
        .manage(commands::codex::codex_proxy::CodexProxyState::default())
        .manage(commands::chat::chat_cmds::ChatRequests::default())
        .manage(commands::settings::settings_cmds::GlobalSettingsWatcher::default())
        .manage(EditorDisplayWake::default())
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Resized(_)) {
                window.state::<EditorDisplayWake>().refresh_window(window);
            }
            if matches!(event, tauri::WindowEvent::Resized(_)) && (is_project_window(window.label()) || window.label().starts_with(commands::android::android_mirror::app_windows::WINDOW_PREFIX)) {
                window.state::<commands::android::android_mirror::MirrorState>().refresh_window_display_wake(window);
            }
            if matches!(event, tauri::WindowEvent::Destroyed) {
                window.state::<EditorDisplayWake>().close_window(window.label());
                cli::close_desktop_window(window);
                if window.label() == speech_input::WINDOW_LABEL {
                    commands::speech::stt_cmds::stt_cancel();
                }
                commands::browser::browser_cmds::close_window_popups(window);
                let app = window.app_handle();
                app.state::<commands::android::android_tab_audio::TabAudioState>().close_window(window.label());
                app.state::<commands::android::android_mirror::app_windows::AppWindows>().close_window(app, window.label());
                app.state::<commands::android::android_mirror::MirrorState>().close_window(window.label());
                app.state::<commands::android::android_mirror::DeviceTracker>().close_window(window.label());
                app.state::<commands::android::android_mirror::MediaCacheLeases>().close_window(window.label());
                app.state::<commands::terminal::terminal_output::TerminalOutputState>().close_window(window.label());
                app.state::<commands::terminal::terminal_cmds::TerminalState>().close_window(window.label());
                app.state::<commands::database::database_cmds::DatabaseState>().close_window(window.label());
                // 工具窗口和快照不应阻止应用退出。
                // Destroyed 也能尊重前端对 CloseRequested 的取消。
                if is_project_window(window.label())
                    // 带有浏览器子 WebView 的项目不会出现在
                    // webview_windows() 中，统计原生窗口以将其包含在内。
                    && !app.windows().keys().any(|label| label != window.label() && is_project_window(label))
                {
                    app.exit(0);
                }
            }
        })
        .setup(|app| {
            #[cfg(debug_assertions)]
            memory_diagnostics::start(app.handle().clone());
            profiles::create_main(app.handle())?;
            cli::start_desktop(app.handle());
            commands::desktop::menu_cmds::warmup(app.handle())?;
            capture_service::connect(app.handle().clone());
            Ok(())
        })
        .manage(Arc::new(core::search::SearchState::default()))
        .manage(core::fs::WatcherState::default())
        .manage(commands::terminal::terminal_cmds::TerminalState::default())
        .manage(commands::terminal::terminal_output::TerminalOutputState::default())
        .manage(commands::projects::remote_cmds::RemoteState::default())
        .manage(commands::media::preview_cmds::PreviewState::default())
        .manage(commands::database::database_cmds::DatabaseState::default())
        .manage(commands::http::http_cmds::HttpState::default())
        .manage(AppState {
            db_conn: core::db::global_db().clone(),
        })
        .invoke_handler(|invoke| {
            if invoke.message.webview().label().starts_with("window-snapshot-")
                && !commands::projects::snapshot_cmds::allowed_command(invoke.message.command()) {
                invoke.resolver.reject("历史快照为只读，无法修改项目或运行终端");
                return true;
            }
            let handler: Box<dyn Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool> = Box::new(tauri::generate_handler![
            commands::remotion::remotion_start,
            commands::remotion::remotion_install,
            commands::remotion::remotion_request,
            commands::remotion::remotion_stop,
            commands::terminal::terminal_drop::enable_terminal_file_drop,
            commands::android::android_mirror::mirror_devices,
            commands::android::android_mirror::mirror_track_devices,
            commands::android::android_mirror::android_list_apps,
            commands::android::android_mirror::app_windows::android_recent_apps,
            commands::android::android_mirror::app_windows::android_app_windows,
            commands::android::android_mirror::app_windows::android_app_window_target,
            commands::android::android_mirror::android_restore_app_window,
            commands::android::android_mirror::app_windows::android_app_window_start_failed,
            commands::android::android_mirror::app_windows::android_open_recent_app,
            commands::android::android_mirror::app_windows::android_close_app_window,
            commands::android::android_mirror::android_launch_app,
            commands::android::android_mirror::android_force_stop_app,
            commands::android::android_mirror::android_uninstall_app,
            commands::android::android_mirror::android_play_alert,
            commands::android::android_tab_audio::android_tab_audio_start,
            commands::android::android_tab_audio::android_tab_music_update,
            commands::android::android_tab_audio::android_tab_audio_stop,
            commands::android::android_mirror::mirror_connect_wifi,
            commands::android::android_mirror::mirror_restore_wifi,
            commands::android::android_mirror::mirror_list_files,
            commands::android::android_mirror::mirror_push_file,
            commands::android::android_mirror::mirror_download_file,
            commands::android::android_mirror::mirror_cache_media,
            commands::android::android_mirror::mirror_release_media,
            commands::android::android_mirror::mirror_read_file,
            commands::android::android_mirror::mirror_read_image,
            commands::android::android_mirror::mirror_delete_files,
            commands::android::android_mirror::mirror_create_folder,
            commands::android::android_mirror::mirror_rename_file,
            commands::android::android_mirror::mirror_copy_file,
            commands::android::android_mirror::mirror_move_files,
            commands::android::android_mirror::mirror_start,
            commands::android::android_mirror::mirror_audio_start,
            commands::android::android_mirror::mirror_audio_update_apps,
            commands::android::android_mirror::mirror_audio_stop,
            commands::android::android_mirror::mirror_stop,
            commands::android::android_mirror::mirror_close_window,
            commands::android::android_mirror::mirror_secondary_audio_state,
            commands::android::android_mirror::mirror_visible,
            commands::android::android_mirror::mirror_probe,
            commands::android::android_mirror::mirror_keyboard_visible,
            commands::android::android_mirror::mirror_main_back,
            commands::android::android_mirror::mirror_secondary_page_changed,
            commands::android::android_mirror::mirror_toggle_screen_power,
            commands::clipboard::clipboard_cmds::watch_desktop_clipboard,
            commands::android::android_mirror::mirror_keep_display_awake,
            commands::android::android_mirror::mirror_run_gesture,
            commands::android::android_mirror::mirror_cancel_gesture,
            commands::android::android_mirror::mirror_control,
              commands::android::android_mirror::mirror_refresh_brightness,
            commands::projects::snapshot_cmds::open_git_snapshot,
            commands::projects::project_cmds::startup_project,
            commands::projects::project_cmds::remember_closed_project,
            commands::projects::project_cmds::startup_url,
            commands::projects::project_cmds::take_open_files,
            commands::projects::project_cmds::startup_project_handoff,
            commands::projects::project_cmds::open_project_instance,
            commands::projects::project_cmds::switch_project_instance,
            commands::projects::project_cmds::close_project_instance,
            profiles::register_project_instance,
            commands::settings::settings_cmds::read_global_settings,
            commands::settings::settings_cmds::watch_global_settings,
            commands::settings::settings_cmds::write_global_setting,
            commands::capture::capture_cmds::capture_start,
            commands::capture::capture_cmds::capture_retry_ocr,
            commands::capture::capture_cmds::document_ocr,
            stt_shortcut_register,
            toggle_page_devtools,
            commands::desktop::editor_display_power::editor_keep_display_awake,
            close_page_devtools,
            stt_shortcut_unregister,
            commands::browser::browser_cmds::create_browser,
            commands::browser::browser_cmds::browser_begin_session,
            commands::browser::browser_cmds::browser_set_theme,
            commands::browser::browser_cmds::browser_restart_application,
            commands::browser::browser_extensions::browser_list_extensions,
            commands::browser::browser_extensions::browser_remove_extension,
            commands::browser::browser_extensions::browser_open_extension_page,
            commands::browser::browser_cmds::browser_layout,
            commands::browser::browser_cmds::browser_exit_fullscreen,
            commands::browser::browser_cmds::browser_action,
            commands::browser::browser_downloads::browser_downloads,
            commands::browser::browser_downloads::browser_cancel_download,
            commands::browser::browser_cmds::browser_history,
            commands::desktop::menu_cmds::native_menu_open,
            commands::desktop::menu_cmds::native_menu_close,
            commands::browser::browser_passwords::browser_import_passwords,
            commands::browser::browser_passwords::browser_password_stats,
            commands::browser::browser_passwords::browser_export_passwords,
            commands::settings::cloud_sync::cloud_sync_navigation,
            commands::settings::cloud_sync::cloud_sync_partitions,
            commands::settings::cloud_sync::cloud_credentials,
            commands::settings::cloud_sync::cloud_connect,
            commands::desktop::navigation_cmds::navigation_fetch_icon,
            commands::music::music_cmds::music_service_resource,
            cli::cli_reply,
            commands::music::music_cmds::music_cover_url,
            commands::music::music_cmds::music_chorus,
            commands::music::music_cmds::music_lyric,
            commands::music::music_cmds::download_music,
            commands::music::music_cmds::list_local_music,
            commands::media::media_import::import_media_files,
            commands::music::music_cmds::list_music_playlists,
            commands::music::music_cmds::save_music_playlists,
            commands::music::music_cmds::delete_local_music,
            commands::media::video_cmds::video_tool_status,
            commands::media::video_cmds::transcode_video_for_preview,
            commands::media::video_cmds::prepare_video_for_preview,
            commands::media::video_cmds::convert_mkv_to_mp4,
            commands::media::video_cmds::cancel_mkv_to_mp4,
            commands::media::video_cmds::cancel_video_download,
            commands::desktop::software_manager::managed_software_inventory,
            commands::desktop::software_manager::managed_software_search,
            commands::desktop::software_manager::managed_software_has_store_source,
            commands::desktop::software_manager::managed_software_remove_store_source,
            commands::desktop::software_manager::managed_software_install,
            commands::desktop::software_manager::managed_software_uninstall,
            commands::media::video_cmds::list_local_videos,
            commands::media::video_cmds::delete_local_video,
            commands::media::video_cmds::rename_local_video,
            commands::media::video_cmds::download_video,
            commands::http::http_cmds::send_http_request,
            commands::http::http_cmds::cancel_http_request,
            commands::speech::stt_cmds::stt_model_status,
            commands::speech::stt_cmds::stt_download_model,
            commands::speech::stt_cmds::stt_transcribe,
            commands::speech::stt_cmds::stt_prepare,
            commands::speech::stt_cmds::stt_cancel,
            commands::codex::codex_proxy::codex_commit_draft_save,
            commands::codex::codex_proxy::codex_proxy_stop,
            commands::codex::codex_proxy::codex_proxy_requests,
            commands::codex::codex_export::codex_export_markdown,
            commands::codex::codex_diagnostics::codex_export_logs,
            commands::codex::codex_diagnostics::codex_diagnostic_event,
            commands::codex::codex_diagnostics::codex_request_detail,
            commands::codex::codex_settings::codex_settings_read,
            commands::codex::codex_settings::codex_settings_save,
            commands::codex::codex_settings::codex_browser_mcp_enable,
            commands::chat::chat_cmds::chat_completion,
            commands::chat::chat_settings::chat_settings_read,
            commands::chat::chat_settings::chat_settings_save,
            commands::chat::chat_cmds::prepare_chat,
            commands::chat::chat_cmds::cancel_chat,
            commands::chat::chat_images::chat_images,
            commands::chat::chat_images::copy_chat_image,
            logging::write_console_logs,
            commands::projects::remote_cmds::connect_remote,
            commands::projects::remote_cmds::reconnect_remote,
            commands::projects::remote_cmds::remote_files,
            commands::projects::remote_cmds::start_remote_terminal,
            commands::projects::remote_cmds::write_remote_terminal,
            commands::projects::remote_cmds::resize_remote_terminal,
            commands::projects::remote_cmds::close_remote_terminal,
            commands::projects::remote_cmds::close_remote,
            commands::graph::graph_cmds::get_graph_categories,
            commands::graph::graph_index::query_graph_index,
            commands::graph::graph_cmds::get_graph_sync_data,
            commands::graph::graph_cmds::create_graph_category,
            commands::graph::graph_cmds::link_graph_files,
            commands::graph::graph_cmds::move_graph_files,
            commands::graph::graph_cmds::edit_graph_category,
            commands::graph::graph_cmds::remove_graph_files,
            commands::git::git_cmds::get_git_image_diff,
            commands::git::git_cmds::is_git_installed,
            commands::git::git_cmds::clone_git_repository,
            commands::git::git_cmds::cancel_git_clone,
            commands::git::git_cmds::list_git_repositories,
            commands::git::git_cmds::push_git_repository,
            commands::git::git_cmds::pull_git_repository,
            commands::git::git_cmds::fetch_git_repository,
            commands::git::git_cmds::get_git_behind_count,
            commands::git::git_cmds::resolve_git_conflict,
            commands::git::git_cmds::get_git_conflict_versions,
            commands::git::git_cmds::finish_git_merge,
            commands::git::git_cmds::abort_git_merge,
            commands::git::git_cmds::get_git_settings,
            commands::git::git_cmds::save_git_settings,
            commands::git::git_cmds::undo_git_commit,
            commands::git::git_cmds::undo_pushed_git_commit,
            commands::git::git_cmds::restore_pushed_git_commit,
            commands::git::git_cmds::init_git_repository,
            commands::git::git_cmds::is_git_repository,
            commands::git::git_cmds::get_git_directory,
            commands::git::git_cmds::get_git_worktree_file_path,
            commands::media::preview_cmds::start_html_preview,
            commands::media::preview_cmds::stop_html_preview,
            commands::documents::markdown_preview::render_markdown,
            commands::terminal::terminal_cmds::start_terminal,
            commands::terminal::terminal_output::acknowledge_terminal_output,
            commands::terminal::terminal_cmds::check_terminal_command,
            commands::terminal::terminal_cmds::load_terminal_history,
            commands::terminal::terminal_cmds::delete_terminal_history,
            commands::terminal::terminal_cmds::save_terminal_history,
            commands::terminal::terminal_cmds::write_terminal,
            commands::terminal::terminal_cmds::resize_terminal,
            commands::terminal::terminal_cmds::close_terminal,
            core::search::search_everywhere,
            core::search::cancel_search,
            commands::files::fs_cmds::touch_file,
            commands::database::database_cmds::database_open,
            commands::database::database_cmds::database_tables,
            commands::database::database_cmds::database_page,
            commands::database::database_cmds::database_save,
            commands::database::database_cmds::database_query,
            commands::database::database_cmds::database_close,
            commands::files::fs_cmds::recent_files,
            commands::files::fs_cmds::compare_text,
            commands::files::fs_cmds::is_directory,
            commands::files::fs_cmds::project_directory_exists,
            commands::files::fs_cmds::init_project_db,
            commands::files::fs_cmds::read_file,
            commands::files::fs_cmds::read_file_snapshot,
            commands::files::fs_cmds::text_version,
            commands::files::fs_cmds::write_file_snapshot,
            commands::files::fs_cmds::read_binary_file,
            commands::files::fs_cmds::read_binary_file_limited,
            commands::documents::document_conversion::convert_document_to_markdown,
            commands::documents::document_cmds::prepare_document_preview,
            commands::documents::document_cmds::cancel_document_preview,
            commands::files::fs_cmds::write_binary_file,
            commands::files::fs_cmds::import_asset,
            commands::files::fs_cmds::write_file,
            commands::files::fs_cmds::list_local_history,
            commands::files::fs_cmds::local_history_content,
            commands::files::fs_cmds::get_file_links,
            commands::files::fs_cmds::parse_tree_file_links,
            commands::files::fs_cmds::read_directory,
            commands::files::fs_cmds::read_workspace_root,
            commands::files::fs_cmds::sync_project_index,
            commands::files::fs_cmds::get_logical_tree,
            commands::files::fs_cmds::get_logical_sync_data,
            commands::files::fs_cmds::prepare_category_sandbox,
            commands::files::fs_cmds::create_logical_folder,
            commands::files::fs_cmds::edit_logical_folder,
            commands::files::fs_cmds::remove_logical_file,
            commands::files::fs_cmds::get_hidden_logical_files,
            commands::files::fs_cmds::update_file_frontmatter,
            commands::files::fs_cmds::set_logical_references,
            commands::files::fs_cmds::link_logical_files,
            commands::files::fs_cmds::copy_file_to_dir,
            commands::files::fs_cmds::move_entry,
            commands::files::fs_cmds::rename_entry,
            commands::clipboard::clipboard_cmds::read_file_clipboard,
            commands::clipboard::clipboard_cmds::write_file_clipboard,
            commands::files::file_drag::start_native_file_drag,
            commands::files::file_drag::start_android_file_drag,
            commands::clipboard::clipboard_cmds::write_text_clipboard,
            commands::clipboard::clipboard_cmds::paste_text,
            commands::clipboard::clipboard_cmds::read_text_clipboard,
            commands::files::fs_cmds::delete_entry,
            commands::files::fs_cmds::stash_entry,
            commands::files::fs_cmds::restore_stashed_entry,
            commands::files::fs_cmds::create_physical_file,
            commands::files::fs_cmds::create_physical_dir,
            commands::git::git_cmds::get_git_status_snapshot,
            commands::git::git_cmds::get_git_staged_stats,
            commands::git::git_cmds::revert_git_file,
            commands::git::git_cmds::revert_git_files,
            commands::git::git_cmds::undo_git_revert,
            commands::git::git_cmds::undo_git_revert_record,
            commands::git::git_cmds::redo_git_revert,
            commands::git::git_cmds::ignore_git_file,
            commands::git::git_cmds::stage_git_file,
            commands::git::git_cmds::stage_git_files,
            commands::git::git_cmds::commit_git,
            commands::git::git_cmds::get_git_log,
            commands::git::git_cmds::get_git_path_history,
            commands::git::git_cmds::get_git_diff,
            commands::git::git_cmds::analyze_git_patch,
            commands::git::git_cmds::compare_text_model,
            commands::git::git_cmds::get_git_comparison_snapshot,
            commands::git::git_cmds::find_git_text_diff,
            commands::files::fs_cmds::save_git_worktree_and_index,
            commands::git::git_cmds::get_git_revision_files,
            commands::git::git_cmds::get_git_revision_changes,
            commands::git::git_cmds::get_git_revision_diff,
            commands::git::git_cmds::get_git_revision_text,
        ]);
            handler(invoke)
        })
        .build(app_context())
        .expect("error while building tauri application")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                cli::cleanup_desktop();
                use tauri::Manager;
                app.state::<commands::android::android_mirror::MirrorState>().shutdown();
                app.state::<commands::android::android_mirror::app_windows::AppWindows>().shutdown();
                commands::android::android_mirror::shutdown_adb();
                app.state::<commands::capture::capture_cmds::CaptureState>().shutdown();
                app.state::<commands::terminal::terminal_output::TerminalOutputState>().shutdown();
                app.state::<commands::terminal::terminal_cmds::TerminalState>().shutdown();
                app.state::<commands::projects::remote_cmds::RemoteState>().shutdown();
                if let Ok(mut connection) = core::db::global_db().lock() {
                    connection.take();
                }
            }
        });
}

fn app_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

#[cfg(windows)]
fn bundled_software_dir() -> Option<PathBuf> {
    let executable = std::env::current_exe().ok()?;
    Some(executable.parent()?.join("software"))
}

fn configure_bundled_software() {
    #[cfg(windows)]
    {
        let Some(directory) = bundled_software_dir().filter(|path| path.is_dir()) else {
            return;
        };
        let mut paths: Vec<_> = [
            "adb",
            "scrcpy",
            "ffmpeg/bin",
            "yt-dlp",
            "git/cmd",
            "codex/bin",
            "codex",
            "libreoffice/program",
        ]
        .into_iter()
        .map(|path| directory.join(path))
        .filter(|path| path.is_dir())
        .collect();
        paths.extend(std::env::split_paths(
            &std::env::var_os("PATH").unwrap_or_default(),
        ));
        if let Ok(path) = std::env::join_paths(paths) {
            // 在启动日志、服务和 Tauri 线程之前设置，仅影响本进程及其子进程。
            unsafe { std::env::set_var("PATH", path) };
        }
    }
}
