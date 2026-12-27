use image::RgbaImage;
use std::path::{Path, PathBuf};
use std::sync::{
    Mutex, OnceLock,
    atomic::{AtomicBool, Ordering},
};
use tauri::{Emitter, Manager};
use tauri_plugin_dialog::{DialogExt, FileDialogBuilder, FilePath};

#[derive(Default)]
pub struct CaptureState {
    ocr: Mutex<Option<crate::core::ocr::Ocr>>,
    ocr_models: tokio::sync::OnceCell<PathBuf>,
    screenshot_ocr: Mutex<ScreenshotOcrState>,
    pub shortcut_error: Mutex<Option<String>>,
    pub(crate) active: AtomicBool,
    pub(crate) proxy: OnceLock<winit::event_loop::EventLoopProxy<super::native_capture::Message>>,
}

struct ScreenshotOcr {
    target: Option<u64>,
    image: RgbaImage,
    #[cfg(windows)]
    clipboard_sequence: u32,
}

#[derive(Default)]
enum ScreenshotOcrState {
    #[default]
    Idle,
    Running,
    Retry(ScreenshotOcr),
}

impl CaptureState {
    pub(crate) fn screenshot_ocr_running(&self) -> bool {
        matches!(
            *self.screenshot_ocr.lock().unwrap(),
            ScreenshotOcrState::Running
        )
    }

    async fn prepare_ocr(
        &self,
        app: &tauri::AppHandle,
        progress: impl Fn(u8),
    ) -> Result<&Path, String> {
        self.ocr_models
            .get_or_try_init(|| super::ocr_models::prepare(app, progress))
            .await
            .map(PathBuf::as_path)
    }

    fn recognize(
        &self,
        models: &Path,
        image: &image::RgbImage,
        document: bool,
    ) -> Result<String, String> {
        let mut engine = self.ocr.lock().map_err(|e| e.to_string())?;
        if engine.is_none() {
            *engine = Some(crate::core::ocr::Ocr::load(models)?);
        }
        let engine = engine.as_mut().ok_or("OCR 初始化失败")?;
        if document {
            engine.recognize_with_size(image, 1920.)
        } else {
            engine.recognize(image)
        }
    }

    pub fn shutdown(&self) {
        if let Some(proxy) = self.proxy.get() {
            let _ = proxy.send_event(super::native_capture::Message::Shutdown);
        }
    }
}

#[tauri::command]
pub async fn document_ocr(app: tauri::AppHandle, bytes: Vec<u8>) -> Result<String, String> {
    let image = tauri::async_runtime::spawn_blocking(move || {
        let image = image::load_from_memory(&bytes)
            .map_err(|e| e.to_string())?
            .to_rgb8();
        if image.width() > 1920 || image.height() > 1200 {
            return Err("OCR 图像分块尺寸过大".into());
        }
        Ok::<_, String>(image)
    })
    .await
    .map_err(|e| e.to_string())??;
    let models = app
        .state::<CaptureState>()
        .prepare_ocr(&app, |percent| {
            let _ = app.emit("document-ocr-download", Some(percent));
        })
        .await
        .map(Path::to_owned);
    let _ = app.emit("document-ocr-download", None::<u8>);
    let models = models?;
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<CaptureState>().recognize(&models, &image, true)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub fn start(app: &tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<CaptureState>();
    if state.active.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let started = std::time::Instant::now();
        let result = (|| {
            let mut frames = Vec::new();
            // 显示任何覆盖层之前先冻结所有显示器，不传输 PNG 或 IPC 数据。
            for screen in screenshots::Screen::all().map_err(|e| e.to_string())? {
                let frame = screen.capture().map_err(|e| e.to_string())?;
                let image = RgbaImage::from_raw(frame.width(), frame.height(), frame.into_raw())
                    .ok_or("Invalid screen image")?;
                frames.push(super::native_capture::Frame {
                    x: screen.display_info.x,
                    y: screen.display_info.y,
                    image,
                });
            }
            if frames.is_empty() {
                return Err("No monitors available".into());
            }
            log::info!("Screen capture ready in {:?}", started.elapsed());
            app.state::<CaptureState>()
                .proxy
                .get()
                .ok_or("Native capture is unavailable")?
                .send_event(super::native_capture::Message::Start(frames))
                .map_err(|e| e.to_string())
        })();
        if let Err(error) = result {
            report_error(&app, error);
        }
    });
    Ok(())
}
pub(crate) fn pin_selection(app: &tauri::AppHandle) -> Result<(), String> {
    app.state::<CaptureState>()
        .proxy
        .get()
        .ok_or("Native capture is unavailable")?
        .send_event(super::native_capture::Message::PinSelection)
        .map_err(|e| e.to_string())
}
pub(crate) fn report_error(app: &tauri::AppHandle, error: String) {
    app.state::<CaptureState>()
        .active
        .store(false, Ordering::SeqCst);
    emit_error(app, error);
}
pub(crate) fn emit_error(app: &tauri::AppHandle, error: String) {
    log::error!("Screenshot: {error}");
    crate::capture_service::emit(app, "capture-error", serde_json::json!(error));
}

pub(crate) fn screenshot_save_dialog(app: &tauri::AppHandle) -> FileDialogBuilder<tauri::Wry> {
    app.dialog()
        .file()
        .set_file_name("screenshot.webp")
        .add_filter("WebP", &["webp"])
}

pub(crate) fn save_screenshot(image: &RgbaImage, path: FilePath) -> Result<(), String> {
    image
        .save_with_format(
            path.into_path().map_err(|e| e.to_string())?,
            image::ImageFormat::WebP,
        )
        .map_err(|e| e.to_string())
}
#[tauri::command]
pub async fn capture_start(app: tauri::AppHandle) -> Result<(), String> {
    crate::capture_service::request(&app, "start")
}

#[tauri::command]
pub fn capture_retry_ocr(app: tauri::AppHandle) -> Result<(), String> {
    crate::capture_service::request(&app, "ocr-retry")
}

pub(crate) fn retry_screenshot_ocr(app: &tauri::AppHandle, target: Option<u64>) {
    let state = app.state::<CaptureState>();
    let mut screenshot = state.screenshot_ocr.lock().unwrap();
    if matches!(&*screenshot, ScreenshotOcrState::Retry(job) if job.target == target) {
        if let ScreenshotOcrState::Retry(job) =
            std::mem::replace(&mut *screenshot, ScreenshotOcrState::Running)
        {
            run_screenshot_ocr(app.clone(), job);
        }
    } else {
        crate::capture_service::emit_to(
            app,
            target,
            "capture-ocr",
            serde_json::json!({"status": "error", "message": "截图已不可用，请重新截图。"}),
        );
    }
}

fn run_screenshot_ocr(app: tauri::AppHandle, job: ScreenshotOcr) {
    let target = job.target;
    let report = |payload| crate::capture_service::emit_to(&app, target, "capture-ocr", payload);
    report(serde_json::json!({"status": "preparing"}));
    std::thread::spawn(move || {
        let state = app.state::<CaptureState>();
        let report =
            |payload| crate::capture_service::emit_to(&app, target, "capture-ocr", payload);
        let models = tauri::async_runtime::block_on(state.prepare_ocr(&app, |percent| {
            report(serde_json::json!({"status": "downloading", "percent": percent}));
        }));
        let outcome = models.and_then(|models| {
            report(serde_json::json!({"status": "recognizing"}));
            use image::buffer::ConvertBuffer;
            let image = job.image.convert();
            state.recognize(models, &image, false)
        });
        let mut screenshot = state.screenshot_ocr.lock().unwrap();
        let payload = match outcome {
            Ok(text) => {
                *screenshot = ScreenshotOcrState::Idle;
                #[cfg(windows)]
                let copied = !text.is_empty()
                    && crate::commands::clipboard::clipboard_windows::copy_ocr_text(
                        &text,
                        job.clipboard_sequence,
                    )
                    .unwrap_or(false);
                #[cfg(not(windows))]
                let copied = !text.is_empty()
                    && arboard::Clipboard::new()
                        .and_then(|mut clipboard| clipboard.set_text(text.clone()))
                        .is_ok();
                serde_json::json!({"status": "done", "text": text, "copied": copied})
            }
            Err(error) => {
                log::error!("截图 OCR 失败：{error}");
                *screenshot = ScreenshotOcrState::Retry(job);
                serde_json::json!({"status": "error", "message": error, "retry": true})
            }
        };
        report(payload);
    });
}
pub(crate) fn capture_cancel(app: tauri::AppHandle) {
    if !crate::capture_service::is_service() {
        let _ = crate::capture_service::request(&app, "cancel");
        return;
    }
    if let Some(proxy) = app.state::<CaptureState>().proxy.get() {
        let _ = proxy.send_event(super::native_capture::Message::Cancel);
    }
}
pub(crate) fn complete(
    app: tauri::AppHandle,
    image: RgbaImage,
    action: &'static str,
    region: [i64; 4],
    monitor: [i64; 4],
) {
    if action == "ocr" {
        let job = ScreenshotOcr {
            target: crate::capture_service::event_target(&app),
            image,
            #[cfg(windows)]
            clipboard_sequence: crate::commands::clipboard::clipboard_windows::sequence_number(),
        };
        let state = app.state::<CaptureState>();
        state.active.store(false, Ordering::SeqCst);
        let mut screenshot = state.screenshot_ocr.lock().unwrap();
        if matches!(*screenshot, ScreenshotOcrState::Running) {
            crate::capture_service::emit_to(
                &app,
                job.target,
                "capture-ocr-busy",
                serde_json::json!("已有截图正在识别。"),
            );
            return;
        }
        *screenshot = ScreenshotOcrState::Running;
        drop(screenshot);
        run_screenshot_ocr(app, job);
        return;
    }
    crate::capture_service::emit(
        &app,
        "capture-progress",
        serde_json::json!({"action":action}),
    );
    std::thread::spawn(move || {
        let started = std::time::Instant::now();
        let capture_id = uuid::Uuid::new_v4();
        let image_hash = blake3::hash(image.as_raw()).to_hex().to_string();
        log::info!(target: "capture::clipboard", "start id={capture_id} action={action} size={}x{} hash={image_hash}", image.width(), image.height());
        let result = (|| -> Result<Option<String>, String> {
            match action {
                "save" => {
                    if let Some(path) = screenshot_save_dialog(&app).blocking_save_file() {
                        save_screenshot(&image, path)?;
                    } else {
                        return Ok(None);
                    }
                    Ok(Some(String::new()))
                }
                "copy" | "copy_pin" => {
                    let directory = app
                        .path()
                        .app_data_dir()
                        .map_err(|e| e.to_string())?
                        .join("captures");
                    std::fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
                    let path = directory.join(format!("screenshot-{capture_id}.webp"));
                    image
                        .save_with_format(&path, image::ImageFormat::WebP)
                        .map_err(|e| e.to_string())?;
                    #[cfg(windows)]
                    let sequence =
                        crate::commands::clipboard::clipboard_windows::copy_capture(&image, &path)?;
                    #[cfg(not(windows))]
                    arboard::Clipboard::new()
                        .and_then(|mut clipboard| clipboard.set().file_list(&[&path]))
                        .map_err(|e| e.to_string())?;
                    #[cfg(windows)]
                    log::info!(target: "capture::clipboard", "copied id={capture_id} sequence={sequence} path={} hash={image_hash} elapsed_ms={}", path.display(), started.elapsed().as_millis());
                    if action == "copy_pin" {
                        app.state::<CaptureState>()
                            .proxy
                            .get()
                            .ok_or("Native capture is unavailable")?
                            .send_event(super::native_capture::Message::AddPin {
                                image,
                                region,
                                monitor,
                            })
                            .map_err(|e| e.to_string())?;
                    }
                    Ok(Some(String::new()))
                }
                _ => Err("Invalid capture action".into()),
            }
        })();
        match result {
            Ok(text) => {
                log::info!(target: "capture::clipboard", "complete id={capture_id} action={action} elapsed_ms={}", started.elapsed().as_millis());
                crate::capture_service::emit(
                    &app,
                    "capture-complete",
                    serde_json::json!({"action": action, "cancelled": text.is_none(), "text": text.unwrap_or_default(), "region": region}),
                );
            }
            Err(error) => {
                log::error!(target: "capture::clipboard", "failed id={capture_id} action={action} elapsed_ms={} error={error}", started.elapsed().as_millis());
                report_error(&app, error);
            }
        }
        app.state::<CaptureState>()
            .active
            .store(false, Ordering::SeqCst);
    });
}
