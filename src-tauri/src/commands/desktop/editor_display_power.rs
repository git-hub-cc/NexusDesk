use crate::commands::android::mirror_display_power::DisplayWakeLock;
use std::{collections::HashMap, sync::Mutex};

#[derive(Default)]
pub(crate) struct EditorDisplayWake(Mutex<HashMap<String, Option<DisplayWakeLock>>>);

impl EditorDisplayWake {
    pub(crate) fn refresh_window(&self, window: &tauri::Window) {
        let minimized = window.is_minimized().unwrap_or(true);
        if let Some(lock) = self.0.lock().unwrap().get_mut(window.label())
            && let Err(error) = Self::refresh(lock, minimized)
        {
            log::warn!(target: "editor_fullscreen", "display wake refresh failed: {error}");
        }
    }

    pub(crate) fn close_window(&self, label: &str) {
        self.0.lock().unwrap().remove(label);
    }

    fn refresh(lock: &mut Option<DisplayWakeLock>, minimized: bool) -> Result<(), String> {
        if minimized {
            lock.take();
        } else if lock.is_none() {
            *lock = Some(DisplayWakeLock::acquire(
                "editor_fullscreen",
                "NexusDesk 编辑器全屏",
            )?);
        }
        Ok(())
    }
}

#[tauri::command]
pub(crate) fn editor_keep_display_awake(
    window: tauri::Window,
    state: tauri::State<'_, EditorDisplayWake>,
    enabled: bool,
) -> Result<(), String> {
    if !enabled {
        state.close_window(window.label());
        return Ok(());
    }

    let minimized = window.is_minimized().unwrap_or(true);
    let mut windows = state.0.lock().unwrap();
    EditorDisplayWake::refresh(
        windows.entry(window.label().to_owned()).or_default(),
        minimized,
    )
}
