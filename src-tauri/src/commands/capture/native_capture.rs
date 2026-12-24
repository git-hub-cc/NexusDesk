use super::capture_cmds::{self, CaptureState};
use crate::commands::theme_palette;
mod mark;
use ab_glyph::{Font, FontArc};
use mark::{COLORS, Mark, SHAPES, WIDTHS};
use std::{
    collections::HashMap,
    num::NonZeroU32,
    rc::Rc,
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant},
};
use tauri::Manager;
use winit::{
    application::ApplicationHandler,
    dpi::{PhysicalPosition, PhysicalSize},
    event::{ElementState, MouseButton, WindowEvent},
    event_loop::{ActiveEventLoop, EventLoop},
    keyboard::{Key, ModifiersState, NamedKey},
    window::{Window, WindowId, WindowLevel},
};

#[cfg(target_os = "windows")]
mod native {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM, POINT, RECT},
        Graphics::Dwm::{DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute},
        UI::WindowsAndMessaging::{
            EnumWindows, GetClassNameW, GetCursorPos, GetWindowRect, IsIconic, IsWindowVisible,
        },
    };

    pub fn window_bounds() -> Vec<[i32; 4]> {
        unsafe extern "system" fn collect(hwnd: HWND, data: LPARAM) -> i32 {
            if unsafe { IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 } {
                return 1;
            }
            let mut class = [0u16; 32];
            let len = unsafe { GetClassNameW(hwnd, class.as_mut_ptr(), class.len() as i32) };
            if [
                "Progman",
                "WorkerW",
                "Shell_TrayWnd",
                "Shell_SecondaryTrayWnd",
            ]
            .iter()
            .any(|name| {
                name.encode_utf16()
                    .eq(class[..len as usize].iter().copied())
            }) {
                return 1;
            }
            let mut cloaked = 0u32;
            let result = unsafe {
                DwmGetWindowAttribute(
                    hwnd,
                    DWMWA_CLOAKED as u32,
                    (&mut cloaked as *mut u32).cast(),
                    std::mem::size_of::<u32>() as u32,
                )
            };
            if result >= 0 && cloaked != 0 {
                return 1;
            }
            let mut rect = RECT::default();
            let result = unsafe {
                DwmGetWindowAttribute(
                    hwnd,
                    DWMWA_EXTENDED_FRAME_BOUNDS as u32,
                    (&mut rect as *mut RECT).cast(),
                    std::mem::size_of::<RECT>() as u32,
                )
            };
            if result < 0 && unsafe { GetWindowRect(hwnd, &mut rect) } == 0 {
                return 1;
            }
            let bounds = unsafe { &mut *(data as *mut Vec<[i32; 4]>) };
            bounds.push([rect.left, rect.top, rect.right, rect.bottom]);
            1
        }

        let mut bounds = Vec::new();
        unsafe { EnumWindows(Some(collect), &mut bounds as *mut Vec<[i32; 4]> as LPARAM) };
        bounds
    }

    pub fn cursor_position() -> Option<(i32, i32)> {
        let mut point = POINT::default();
        (unsafe { GetCursorPos(&mut point) } != 0).then_some((point.x, point.y))
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        fn SetThreadDpiAwarenessContext(context: *mut std::ffi::c_void) -> *mut std::ffi::c_void;
        fn MonitorFromPoint(point: Point, flags: u32) -> *mut std::ffi::c_void;
        fn GetMonitorInfoW(monitor: *mut std::ffi::c_void, info: *mut MonitorInfo) -> i32;
    }
    #[repr(C)]
    struct Point {
        x: i32,
        y: i32,
    }
    #[repr(C)]
    #[derive(Default)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }
    #[repr(C)]
    #[derive(Default)]
    struct MonitorInfo {
        size: u32,
        monitor: Rect,
        work: Rect,
        flags: u32,
    }

    pub fn work_area(x: i32, y: i32) -> Option<[i64; 4]> {
        let mut info = MonitorInfo {
            size: std::mem::size_of::<MonitorInfo>() as u32,
            ..Default::default()
        };
        let monitor = unsafe { MonitorFromPoint(Point { x, y }, 0) };
        if monitor.is_null() || unsafe { GetMonitorInfoW(monitor, &mut info) } == 0 {
            return None;
        }
        Some([
            info.work.left as i64,
            info.work.top as i64,
            (info.work.right - info.work.left) as i64,
            (info.work.bottom - info.work.top) as i64,
        ])
    }
    pub fn enable_per_monitor_dpi() -> Result<(), String> {
        // 截图事件循环在整个生命周期内独占此线程。
        // 即使 Tauri 已固定进程 DPI 感知模式，线程级覆盖仍然有效。
        const PER_MONITOR_AWARE_V2: isize = -4;
        let previous =
            unsafe { SetThreadDpiAwarenessContext(PER_MONITOR_AWARE_V2 as *mut std::ffi::c_void) };
        if previous.is_null() {
            return Err(format!(
                "Cannot enable capture PerMonitorV2 DPI awareness: {}",
                std::io::Error::last_os_error()
            ));
        }
        Ok(())
    }
    #[link(name = "dwmapi")]
    unsafe extern "system" {
        fn DwmSetWindowAttribute(
            hwnd: *mut std::ffi::c_void,
            attribute: u32,
            value: *const std::ffi::c_void,
            size: u32,
        ) -> i32;
    }
    pub fn configure_overlay(window: &winit::window::Window) {
        if let Ok(handle) = window.window_handle()
            && let RawWindowHandle::Win32(handle) = handle.as_raw()
        {
            let hwnd = handle.hwnd.get() as *mut std::ffi::c_void;
            // 显示截图覆盖层前，禁用 DWM 淡入淡出和缩放过渡。
            const DWMWA_TRANSITIONS_FORCEDISABLED: u32 = 3;
            let disabled: i32 = 1;
            unsafe {
                DwmSetWindowAttribute(
                    hwnd,
                    DWMWA_TRANSITIONS_FORCEDISABLED,
                    &disabled as *const i32 as *const std::ffi::c_void,
                    std::mem::size_of_val(&disabled) as u32,
                );
            }
        }
    }
}

pub(crate) struct Frame {
    pub x: i32,
    pub y: i32,
    pub image: image::RgbaImage,
}
pub(crate) enum Message {
    Start(Vec<Frame>),
    Cancel,
    PinSelection,
    AddPin {
        image: image::RgbaImage,
        region: [i64; 4],
        monitor: [i64; 4],
    },
    PinSaveFinished,
    Shutdown,
}
struct Pin {
    surface: softbuffer::Surface<Rc<Window>, Rc<Window>>,
    window: Rc<Window>,
    image: Arc<image::RgbaImage>,
    modifiers: ModifiersState,
    cache: PinPixels,
    surface_size: Option<PhysicalSize<u32>>,
    paint_frames: u64,
    paint_rebuilds: u64,
    paint_totals: [Duration; 3],
    paint_max: Duration,
    paint_reported: Instant,
}

#[derive(Default)]
struct PinPixels {
    size: Option<PhysicalSize<u32>>,
    pixels: Vec<u32>,
}

impl PinPixels {
    // 每张贴图独占缓存；图片更新时会连同窗口一起替换。
    fn update(&mut self, image: &image::RgbaImage, size: PhysicalSize<u32>) -> bool {
        if self.size == Some(size) {
            return false;
        }
        let scaled;
        let image = if image.dimensions() == (size.width, size.height) {
            image
        } else {
            scaled = image::imageops::resize(
                image,
                size.width,
                size.height,
                image::imageops::FilterType::Triangle,
            );
            &scaled
        };
        self.pixels.clear();
        self.pixels.extend(
            image
                .pixels()
                .map(|pixel| (pixel[0] as u32) << 16 | (pixel[1] as u32) << 8 | pixel[2] as u32),
        );
        self.size = Some(size);
        true
    }
}

fn pin_size(width: u32, height: u32, area: [i64; 4], original_monitor: bool) -> PhysicalSize<u32> {
    if original_monitor {
        return PhysicalSize::new(width, height);
    }
    let scale = (area[2] as f64 / width as f64)
        .min(area[3] as f64 / height as f64)
        .min(1.0);
    PhysicalSize::new(
        (width as f64 * scale).max(1.0) as u32,
        (height as f64 * scale).max(1.0) as u32,
    )
}

fn pin_position(
    region: Option<[i64; 4]>,
    width: u32,
    height: u32,
    area: [i64; 4],
    scale: f64,
) -> PhysicalPosition<i32> {
    let offset = (12.0 * scale).round() as i64;
    let axis = |origin: i64, available: i64, size: i64, source: Option<i64>| {
        let maximum = origin + (available - size).max(0);
        let preferred = source
            .map(|v| {
                if (origin..=maximum).contains(&(v + offset)) {
                    v + offset
                } else if (origin..=maximum).contains(&(v - offset)) {
                    v - offset
                } else {
                    v
                }
            })
            .unwrap_or(origin + (available - size).max(0) / 2);
        preferred.clamp(origin, maximum) as i32
    };
    PhysicalPosition::new(
        axis(
            area[0],
            area[2],
            width as i64,
            region.map(|region| region[0]),
        ),
        axis(
            area[1],
            area[3],
            height as i64,
            region.map(|region| region[1]),
        ),
    )
}

impl Pin {
    fn paint(&mut self) -> Result<(), String> {
        let started = Instant::now();
        let size = self.window.inner_size();
        let (Some(w), Some(h)) = (NonZeroU32::new(size.width), NonZeroU32::new(size.height)) else {
            return Ok(());
        };
        if self.surface_size != Some(size) {
            self.surface.resize(w, h).map_err(|e| e.to_string())?;
            self.surface_size = Some(size);
        }
        let rebuilt = self.cache.update(&self.image, size);
        let prepared = Instant::now();
        let mut buffer = self.surface.buffer_mut().map_err(|e| e.to_string())?;
        buffer.copy_from_slice(&self.cache.pixels);
        let copied = Instant::now();
        buffer.present().map_err(|e| e.to_string())?;
        let finished = Instant::now();
        self.paint_frames += 1;
        self.paint_rebuilds += u64::from(rebuilt);
        self.paint_totals[0] += prepared - started;
        self.paint_totals[1] += copied - prepared;
        self.paint_totals[2] += finished - copied;
        self.paint_max = self.paint_max.max(finished - started);
        // 汇总写日志，避免每帧同步落盘影响拖动；首帧与缓存重建也单独记录。
        if rebuilt || finished.duration_since(self.paint_reported) >= Duration::from_secs(2) {
            log::info!(target: "capture::pin", "profile={} size={}x{} frames={} rebuilds={} prepare_avg_us={} copy_avg_us={} present_avg_us={} max_us={}",
                if cfg!(debug_assertions) { "debug" } else { "release" },
                size.width, size.height, self.paint_frames, self.paint_rebuilds,
                self.paint_totals[0].as_micros() / self.paint_frames as u128,
                self.paint_totals[1].as_micros() / self.paint_frames as u128,
                self.paint_totals[2].as_micros() / self.paint_frames as u128,
                self.paint_max.as_micros());
            self.paint_frames = 0;
            self.paint_rebuilds = 0;
            self.paint_totals = [Duration::ZERO; 3];
            self.paint_max = Duration::ZERO;
            self.paint_reported = finished;
        }
        Ok(())
    }
}
struct Overlay {
    surface: softbuffer::Surface<Rc<Window>, Rc<Window>>,
    window: Rc<Window>,
    frame: Frame,
    pixels: Vec<u32>,
    cursor: (u32, u32),
    anchor: Option<(u32, u32)>,
    rect: Option<[u32; 4]>,
    window_rects: Vec<[u32; 4]>,
    hover_rect: Option<[u32; 4]>,
    dragging: bool,
    font: Rc<FontArc>,
    canvas: Vec<u32>,
    previous_rect: Option<[u32; 4]>,
    previous_ui: Vec<[u32; 4]>,
    pressed: Option<u32>,
    resize_edge: Option<(usize, [u32; 4])>,
    last_click: Option<(std::time::Instant, (u32, u32))>,
    modifiers: winit::keyboard::ModifiersState,
    decimal_color: bool,
    marking: bool,
    mark_shape: usize,
    mark_color: u32,
    mark_width: u32,
    marks: Vec<Mark>,
    undone_marks: Vec<Mark>,
    draft: Option<Mark>,
    bending: bool,
    bend_factor: f32,
}
const TOOLBAR_WIDTH: u32 = 520;
const TOOLBAR_HEIGHT: u32 = 40;
const SUBMENU_HEIGHT: u32 = 112;
const WINDOW_CLICK_TOLERANCE: u32 = 4;
const WINDOW_PREVIEW_INSET: i64 = 1;

fn clip_window_rect(frame: &Frame, bounds: [i32; 4]) -> Option<[u32; 4]> {
    let [left, top, right, bottom] = bounds.map(i64::from);
    let x = i64::from(frame.x);
    let y = i64::from(frame.y);
    let left = (left - x).max(0).saturating_add(WINDOW_PREVIEW_INSET);
    let top = (top - y).max(0).saturating_add(WINDOW_PREVIEW_INSET);
    let right = (right - x)
        .min(i64::from(frame.image.width()))
        .saturating_sub(WINDOW_PREVIEW_INSET);
    let bottom = (bottom - y)
        .min(i64::from(frame.image.height()))
        .saturating_sub(WINDOW_PREVIEW_INSET);
    (left < right && top < bottom).then(|| {
        [
            left as u32,
            top as u32,
            (right - left) as u32,
            (bottom - top) as u32,
        ]
    })
}

fn submenu_position(rect: [u32; 4], toolbar: (u32, u32), screen: (u32, u32)) -> (u32, u32) {
    let [rx, ry, rw, rh] = rect.map(i64::from);
    let (tx, ty) = (i64::from(toolbar.0), i64::from(toolbar.1));
    let (width, height) = (i64::from(TOOLBAR_WIDTH), i64::from(SUBMENU_HEIGHT));
    let above = (tx, ty - height - 6);
    let below = (tx, ty + i64::from(TOOLBAR_HEIGHT) + 6);
    let vertical = if ty < ry {
        [above, below]
    } else {
        [below, above]
    };
    let candidates = [
        vertical[0],
        vertical[1],
        (rx + rw + 6, ty),
        (rx - width - 6, ty),
    ];
    let overlap = |x: i64, y: i64, bounds: [i64; 4]| {
        let [bx, by, bw, bh] = bounds;
        (x + width).min(bx + bw).saturating_sub(x.max(bx)).max(0)
            * (y + height).min(by + bh).saturating_sub(y.max(by)).max(0)
    };
    let toolbar_bounds = [tx, ty, i64::from(TOOLBAR_WIDTH), i64::from(TOOLBAR_HEIGHT)];
    let max_x = i64::from(screen.0).saturating_sub(width).max(0);
    let max_y = i64::from(screen.1).saturating_sub(height).max(0);
    // 空间不足时将菜单限制在屏幕内，优先保留主工具栏可操作，再尽量减少选区遮挡。
    candidates
        .into_iter()
        .map(|(x, y)| (x.clamp(0, max_x), y.clamp(0, max_y)))
        .min_by_key(|&(x, y)| {
            (
                overlap(x, y, toolbar_bounds),
                overlap(x, y, [rx, ry, rw, rh]),
            )
        })
        .map(|(x, y)| (x as u32, y as u32))
        .unwrap()
}

// 所有几何数据均以截图的物理像素为单位。
impl Overlay {
    fn window_at_cursor(&self) -> Option<[u32; 4]> {
        let (cx, cy) = self.cursor;
        self.window_rects
            .iter()
            .copied()
            .find(|&[x, y, w, h]| (x..x + w).contains(&cx) && (y..y + h).contains(&cy))
    }

    fn selected_image(&self) -> Option<image::RgbaImage> {
        let [x, y, w, h] = self.rect?;
        let mut image = image::imageops::crop_imm(&self.frame.image, x, y, w, h).to_image();
        for mark in self.marks.iter().chain(self.draft.iter()) {
            mark.draw(&mut image, (x as f32, y as f32));
        }
        Some(image)
    }

    fn mark_point(&self) -> mark::Point {
        let [x, y, w, h] = self.rect.unwrap_or_default();
        (
            self.cursor.0.clamp(x, x + w) as f32,
            self.cursor.1.clamp(y, y + h) as f32,
        )
    }

    fn commit_draft(&mut self) {
        if let Some(mark) = self.draft.take() {
            self.marks.push(mark);
            self.undone_marks.clear();
        }
        self.bending = false;
    }

    fn undo_mark(&mut self, redo: bool) {
        if self.draft.take().is_some() {
            self.bending = false;
        } else if redo {
            if let Some(mark) = self.undone_marks.pop() {
                self.marks.push(mark);
            }
        } else if let Some(mark) = self.marks.pop() {
            self.undone_marks.push(mark);
        }
    }

    fn color_text(&self) -> String {
        let w = self.frame.image.width();
        let h = self.frame.image.height();
        let (x, y) = self.cursor;
        let color = self.pixels[(y.min(h - 1) * w + x.min(w - 1)) as usize];
        if self.decimal_color {
            format!(
                "rgb({}, {}, {})",
                (color >> 16) & 255,
                (color >> 8) & 255,
                color & 255
            )
        } else {
            format!("#{color:06X}")
        }
    }
    fn toolbar(&self) -> (u32, u32) {
        let [x, y, _, h] = self.rect.unwrap_or_default();
        (
            x.min(self.frame.image.width().saturating_sub(TOOLBAR_WIDTH)),
            if y + h + TOOLBAR_HEIGHT + 20 < self.frame.image.height() {
                y + h + 10
            } else {
                y.saturating_sub(54)
            },
        )
    }
    fn submenu(&self) -> (u32, u32) {
        submenu_position(
            self.rect.unwrap_or_default(),
            self.toolbar(),
            (self.frame.image.width(), self.frame.image.height()),
        )
    }
    fn button_at_cursor(&self) -> Option<u32> {
        if self.dragging || self.rect.is_none() {
            return None;
        }
        let (x, y) = self.cursor;
        let (tx, ty) = self.toolbar();
        if x >= tx && x < tx + TOOLBAR_WIDTH && y >= ty && y < ty + TOOLBAR_HEIGHT {
            return Some((x - tx) / 104);
        }
        if self.marking {
            let (sx, sy) = self.submenu();
            if x >= sx && x < sx + TOOLBAR_WIDTH && y >= sy && y < sy + SUBMENU_HEIGHT {
                let (dx, dy) = (x - sx, y - sy);
                return Some(if (6..38).contains(&dy) {
                    10 + dx / 65
                } else if (44..76).contains(&dy) && dx < 192 {
                    20 + dx / 32
                } else if (44..76).contains(&dy) && (208..328).contains(&dx) {
                    30 + (dx - 208) / 40
                } else if (44..76).contains(&dy) && (336..416).contains(&dx) {
                    40
                } else if (44..76).contains(&dy) && dx >= 424 {
                    41
                } else {
                    99
                });
            }
        }
        None
    }
    fn handles(&self) -> Vec<(u32, u32)> {
        self.rect
            .map(|[x, y, w, h]| {
                vec![
                    (x, y),
                    (x + w / 2, y),
                    (x + w, y),
                    (x + w, y + h / 2),
                    (x + w, y + h),
                    (x + w / 2, y + h),
                    (x, y + h),
                    (x, y + h / 2),
                ]
            })
            .unwrap_or_default()
    }
    fn handle_at_cursor(&self) -> Option<usize> {
        if self.marking {
            return None;
        }
        self.handles()
            .iter()
            .position(|&(x, y)| x.abs_diff(self.cursor.0) <= 6 && y.abs_diff(self.cursor.1) <= 6)
    }
    fn update_cursor(&self) {
        use winit::window::CursorIcon::*;
        self.window
            .set_cursor(if self.button_at_cursor().is_some() {
                Pointer
            } else {
                match self.handle_at_cursor() {
                    Some(0 | 4) => NwseResize,
                    Some(2 | 6) => NeswResize,
                    Some(1 | 5) => NsResize,
                    Some(3 | 7) => EwResize,
                    _ => Crosshair,
                }
            });
    }
    fn paint(&mut self) -> Result<(), String> {
        let w = self.frame.image.width();
        let h = self.frame.image.height();
        if self.canvas.is_empty() {
            self.surface
                .resize(
                    NonZeroU32::new(w).ok_or("Empty screen")?,
                    NonZeroU32::new(h).ok_or("Empty screen")?,
                )
                .map_err(|e| e.to_string())?;
            self.canvas = self
                .pixels
                .iter()
                .map(|p| ((p & 0xfefefe) >> 1) & 0x7f7f7f)
                .collect();
        }
        let visible_rect = self.rect.or(self.hover_rect);
        let mut regions = Vec::new();
        if self.rect.is_some() || visible_rect != self.previous_rect {
            for [x, y, w, h] in [self.previous_rect, visible_rect].into_iter().flatten() {
                regions.push([x, y, w + 1, h + 1]);
            }
        }
        regions.extend(self.previous_ui.iter().copied());
        let mut ui = Vec::new();
        if let Some([x, y, _, _]) = self.rect {
            let (tx, ty) = self.toolbar();
            ui.push([
                tx.saturating_sub(12),
                ty.saturating_sub(12),
                TOOLBAR_WIDTH + 24,
                TOOLBAR_HEIGHT + 24,
            ]);
            if self.marking {
                let (sx, sy) = self.submenu();
                ui.push([sx, sy, TOOLBAR_WIDTH, SUBMENU_HEIGHT]);
            }
            ui.push([x.saturating_sub(8), y.saturating_sub(34), 240, 40]);
            for (hx, hy) in self.handles() {
                ui.push([hx.saturating_sub(8), hy.saturating_sub(8), 17, 17]);
            }
        }
        let (mx, my) = self.magnifier_position();
        ui.push([mx, my, 180, 198]);
        regions.extend(ui.iter().copied());
        for &[x, y, rw, rh] in &regions {
            for py in y..y.saturating_add(rh).min(h) {
                for px in x..x.saturating_add(rw).min(w) {
                    let i = (py * w + px) as usize;
                    let p = self.pixels[i];
                    self.canvas[i] = if visible_rect.is_some_and(|[rx, ry, rw, rh]| {
                        px >= rx && px < rx + rw && py >= ry && py < ry + rh
                    }) {
                        p
                    } else {
                        ((p & 0xfefefe) >> 1) & 0x7f7f7f
                    };
                }
            }
        }
        if (!self.marks.is_empty() || self.draft.is_some())
            && let Some([x, y, _, _]) = self.rect
            && let Some(image) = self.selected_image()
        {
            for (dx, dy, pixel) in image.enumerate_pixels() {
                self.canvas[((y + dy) * w + x + dx) as usize] =
                    (pixel[0] as u32) << 16 | (pixel[1] as u32) << 8 | pixel[2] as u32;
            }
        }
        if let Some([x, y, rw, rh]) = visible_rect {
            self.box_fill(x, y, rw, 1, 0x62a9ef);
            self.box_fill(x, y + rh, rw, 1, 0x62a9ef);
            self.box_fill(x, y, 1, rh, 0x62a9ef);
            self.box_fill(x + rw, y, 1, rh + 1, 0x62a9ef);
        }
        if let Some([x, y, rw, rh]) = self.rect {
            for (hx, hy) in self.handles() {
                self.panel(
                    hx.saturating_sub(4),
                    hy.saturating_sub(4),
                    9,
                    9,
                    2,
                    0x91caff,
                );
            }
            self.panel(x, y.saturating_sub(28), 210, 24, 5, 0x24272d);
            self.mono_label(
                x + 8,
                y.saturating_sub(26),
                &format!("{rw} \u{00d7} {rh} px"),
                14.0,
            );
            if !self.dragging {
                let (tx, ty) = self.toolbar();
                self.panel(
                    tx,
                    ty,
                    TOOLBAR_WIDTH,
                    TOOLBAR_HEIGHT,
                    6,
                    theme_palette::BORDER,
                );
                self.panel(
                    tx + 1,
                    ty + 1,
                    TOOLBAR_WIDTH - 2,
                    TOOLBAR_HEIGHT - 2,
                    5,
                    theme_palette::BACKGROUND,
                );
                for (i, name) in [
                    "\u{6587}\u{5b57}\u{8bc6}\u{522b}",
                    "\u{590d}\u{5236}\u{56fe}\u{7247}",
                    "\u{4fdd}\u{5b58}\u{56fe}\u{7247}",
                    "标记",
                    "\u{53d6}\u{6d88}",
                ]
                .iter()
                .enumerate()
                {
                    let bx = tx + i as u32 * 104;
                    let pressed = self.pressed == Some(i as u32) || i == 3 && self.marking;
                    let hovered = self.button_at_cursor() == Some(i as u32);
                    if hovered || pressed {
                        self.panel(
                            bx + 4,
                            ty + 5,
                            96,
                            30,
                            3,
                            if pressed {
                                theme_palette::PRESSED
                            } else {
                                theme_palette::SUBTLE_HOVER
                            },
                        );
                    }
                    let color = if pressed {
                        theme_palette::FOREGROUND_ON_ACCENT
                    } else {
                        theme_palette::FOREGROUND
                    };
                    self.icon(bx + 10, ty + 12, i, color);
                    self.colored_label(bx + 32, ty + 10, name, 14.0, color);
                    if i == 3 {
                        // 直接绘制展开箭头，避免中文字体缺少符号字形。
                        for offset in 0..=4 {
                            let y = ty + 18 + if self.marking { 4 - offset } else { offset };
                            self.box_fill(bx + 82 + offset, y, 1, 1, color);
                            self.box_fill(bx + 90 - offset, y, 1, 1, color);
                        }
                    }
                }
                if self.marking {
                    self.paint_submenu();
                }
            }
        }
        if !self.marking && self.button_at_cursor().is_none() {
            let (mx, my) = self.magnifier_position();
            self.panel(mx, my, 180, 198, 7, 0x252830);
            let (cx, cy) = self.cursor;
            for gy in 0..11u32 {
                for gx in 0..11u32 {
                    let sx = (cx as i64 + gx as i64 - 5).clamp(0, w as i64 - 1) as u32;
                    let sy = (cy as i64 + gy as i64 - 5).clamp(0, h as i64 - 1) as u32;
                    self.box_fill(
                        mx + 35 + gx * 10,
                        my + 8 + gy * 10,
                        9,
                        9,
                        self.pixels[(sy * w + sx) as usize],
                    );
                }
            }
            self.box_fill(mx + 84, my + 8, 1, 110, 0x62a9ef);
            self.box_fill(mx + 35, my + 57, 110, 1, 0x62a9ef);
            self.label(mx + 10, my + 122, &self.color_text(), 15.0);
            self.label(
                mx + 10,
                my + 170,
                "C \u{590d}\u{5236} · Shift \u{5207}\u{6362}",
                12.0,
            );
            self.label(
                mx + 10,
                my + 146,
                &format!(
                    "{}, {}",
                    self.frame.x as i64 + cx as i64,
                    self.frame.y as i64 + cy as i64
                ),
                13.0,
            );
        }
        let mut buffer = self.surface.buffer_mut().map_err(|e| e.to_string())?;
        if buffer.age() != 1 {
            buffer.copy_from_slice(&self.canvas);
        } else {
            for &[x, y, rw, rh] in &regions {
                for py in y..y.saturating_add(rh).min(h) {
                    let start = (py * w + x.min(w)) as usize;
                    let end = (py * w + x.saturating_add(rw).min(w)) as usize;
                    buffer[start..end].copy_from_slice(&self.canvas[start..end]);
                }
            }
        }
        self.previous_rect = visible_rect;
        self.previous_ui = ui;
        buffer.present().map_err(|e| e.to_string())
    }
    fn magnifier_position(&self) -> (u32, u32) {
        let w = self.frame.image.width();
        let h = self.frame.image.height();
        let x = (self.cursor.0 + 24).min(w.saturating_sub(180));
        let y = (self.cursor.1 + 24).min(h.saturating_sub(198));
        if self.rect.is_some() && !self.dragging {
            let (tx, ty) = self.toolbar();
            if x < tx + TOOLBAR_WIDTH && x + 180 > tx && y < ty + TOOLBAR_HEIGHT && y + 198 > ty {
                // 精细预览应避开操作按钮。
                return (
                    x,
                    if ty >= 208 {
                        ty - 208
                    } else {
                        (ty + 54).min(h.saturating_sub(198))
                    },
                );
            }
        }
        (x, y)
    }
    fn menu_item(&mut self, bounds: [u32; 4], id: u32, label: &str, selected: bool, enabled: bool) {
        let [x, y, w, h] = bounds;
        let hovered = enabled && self.button_at_cursor() == Some(id);
        if selected || hovered {
            self.panel(
                x,
                y,
                w,
                h,
                4,
                if selected {
                    theme_palette::PRESSED
                } else {
                    theme_palette::SUBTLE_HOVER
                },
            );
        }
        self.colored_label(
            x + 8,
            y + 7,
            label,
            12.0,
            if selected {
                theme_palette::FOREGROUND_ON_ACCENT
            } else if enabled {
                theme_palette::FOREGROUND
            } else {
                theme_palette::DISABLED
            },
        );
    }

    fn paint_submenu(&mut self) {
        let (x, y) = self.submenu();
        self.panel(
            x,
            y,
            TOOLBAR_WIDTH,
            SUBMENU_HEIGHT,
            6,
            theme_palette::BORDER,
        );
        self.panel(
            x + 1,
            y + 1,
            TOOLBAR_WIDTH - 2,
            SUBMENU_HEIGHT - 2,
            5,
            theme_palette::BACKGROUND,
        );
        for (i, name) in SHAPES.iter().enumerate() {
            self.menu_item(
                [x + i as u32 * 65 + 3, y + 6, 59, 32],
                10 + i as u32,
                name,
                self.mark_shape == i,
                true,
            );
        }
        for (i, color) in COLORS.iter().enumerate() {
            let cx = x + i as u32 * 32 + 6;
            if self.mark_color == *color || self.button_at_cursor() == Some(20 + i as u32) {
                self.panel(cx, y + 46, 26, 28, 4, theme_palette::FOREGROUND);
            }
            self.panel(cx + 3, y + 49, 20, 22, 3, *color);
        }
        for (i, width) in WIDTHS.iter().enumerate() {
            self.menu_item(
                [x + 208 + i as u32 * 40, y + 44, 38, 32],
                30 + i as u32,
                &format!("{width}px"),
                self.mark_width == *width,
                true,
            );
        }
        self.menu_item(
            [x + 336, y + 44, 76, 32],
            40,
            "撤销",
            false,
            !self.marks.is_empty() || self.draft.is_some(),
        );
        self.menu_item(
            [x + 424, y + 44, 88, 32],
            41,
            "重做",
            false,
            !self.undone_marks.is_empty(),
        );
        let hint = if self.mark_shape == 2 {
            if self.draft.is_some() {
                "拖动调整弯曲 · 松开完成 · Ctrl+Z 撤销"
            } else {
                "先拖出直线，再拖动调整弯曲 · Ctrl+Z 撤销"
            }
        } else {
            "在选区内拖动绘制 · 点击“标记”返回选区调整 · Ctrl+Z 撤销"
        };
        self.colored_label(x + 10, y + 86, hint, 12.0, theme_palette::FOREGROUND);
    }

    fn icon(&mut self, x: u32, y: u32, kind: usize, color: u32) {
        // 原生渲染器沿用软件工具栏的线性图标。
        let lines: Vec<(u32, u32, u32, u32)> = match kind {
            0 => vec![
                (0, 4, 0, 0),
                (0, 0, 4, 0),
                (12, 0, 16, 0),
                (16, 0, 16, 4),
                (0, 12, 0, 16),
                (0, 16, 4, 16),
                (12, 16, 16, 16),
                (16, 12, 16, 16),
                (4, 6, 12, 6),
                (4, 10, 12, 10),
            ],
            1 => vec![
                (5, 5, 15, 5),
                (15, 5, 15, 16),
                (15, 16, 5, 16),
                (5, 16, 5, 5),
                (1, 11, 1, 1),
                (1, 1, 11, 1),
            ],
            2 => vec![
                (8, 0, 8, 11),
                (4, 7, 8, 11),
                (8, 11, 12, 7),
                (1, 12, 1, 16),
                (1, 16, 15, 16),
                (15, 16, 15, 12),
            ],
            3 => vec![
                (1, 12, 12, 1),
                (12, 1, 15, 4),
                (15, 4, 4, 15),
                (4, 15, 0, 16),
                (0, 16, 1, 12),
                (10, 3, 13, 6),
            ],
            _ => vec![(2, 2, 14, 14), (2, 14, 14, 2)],
        };
        for (ax, ay, bx, by) in lines {
            let steps = ax.abs_diff(bx).max(ay.abs_diff(by)).max(1);
            for t in 0..=steps {
                let px = ax as i32 + (bx as i32 - ax as i32) * t as i32 / steps as i32;
                let py = ay as i32 + (by as i32 - ay as i32) * t as i32 / steps as i32;
                self.box_fill(x + px as u32, y + py as u32, 1, 1, color);
            }
        }
    }
    fn box_fill(&mut self, x: u32, y: u32, w: u32, h: u32, color: u32) {
        let width = self.frame.image.width();
        for py in y..y.saturating_add(h).min(self.frame.image.height()) {
            for px in x..x.saturating_add(w).min(width) {
                self.canvas[(py * width + px) as usize] = color;
            }
        }
    }
    fn panel(&mut self, x: u32, y: u32, w: u32, h: u32, r: u32, color: u32) {
        for dy in 0..h {
            let inset = if dy < r {
                r - dy
            } else if dy >= h.saturating_sub(r) {
                dy + r + 1 - h
            } else {
                0
            };
            self.box_fill(x + inset, y + dy, w.saturating_sub(inset * 2), 1, color);
        }
    }
    fn mono_label(&mut self, x: u32, y: u32, text: &str, size: f32) {
        for (i, c) in text.chars().enumerate() {
            self.label(x + i as u32 * 9, y, &c.to_string(), size);
        }
    }
    fn label(&mut self, x: u32, y: u32, text: &str, size: f32) {
        self.colored_label(x, y, text, size, 0xe1e5ed);
    }
    fn colored_label(&mut self, x: u32, y: u32, text: &str, size: f32, color: u32) {
        // ab_glyph 的缩放值是整行高度，需按 em 换算才能得到预期字号。
        let scale = self
            .font
            .units_per_em()
            .map_or(size, |units| size * self.font.height_unscaled() / units);
        let top = i64::from(y) + ((size - scale) / 2.0).round() as i64;
        let mut glyphs = image::RgbaImage::new(
            (text.chars().count() as u32 * 20 + 8).min(self.frame.image.width()),
            scale.ceil() as u32 + 2,
        );
        imageproc::drawing::draw_text_mut(
            &mut glyphs,
            image::Rgba([225, 229, 237, 255]),
            0,
            0,
            scale,
            self.font.as_ref(),
            text,
        );
        let w = self.frame.image.width();
        for (dx, dy, p) in glyphs.enumerate_pixels() {
            let py = top + i64::from(dy);
            if x + dx >= w || py < 0 || py >= i64::from(self.frame.image.height()) || p[3] == 0 {
                continue;
            }
            let target = &mut self.canvas[(py as u32 * w + x + dx) as usize];
            let a = p[3] as u32;
            let blend = |shift: u32, c: u32| (((*target >> shift) & 255) * (255 - a) + c * a) / 255;
            *target = (blend(16, (color >> 16) & 255) << 16)
                | (blend(8, (color >> 8) & 255) << 8)
                | blend(0, color & 255);
        }
    }
}
struct CaptureApp {
    app: tauri::AppHandle,
    overlays: Vec<Overlay>,
    font: Rc<FontArc>,
    pins: HashMap<WindowId, Pin>,
    pin_save_parent: Option<Rc<Window>>,
}
impl CaptureApp {
    fn add_pin(
        &mut self,
        event_loop: &ActiveEventLoop,
        image: image::RgbaImage,
        region: [i64; 4],
        captured_monitor: [i64; 4],
    ) -> Result<(), String> {
        let source_monitor = event_loop.available_monitors().find(|monitor| {
            let p = monitor.position();
            let s = monitor.size();
            captured_monitor == [p.x as i64, p.y as i64, s.width as i64, s.height as i64]
        });
        let original_monitor = source_monitor.is_some();
        let monitor = source_monitor
            .or_else(|| event_loop.primary_monitor())
            .or_else(|| event_loop.available_monitors().next());
        let area = monitor
            .as_ref()
            .map(|monitor| {
                let p = monitor.position();
                let s = monitor.size();
                #[cfg(target_os = "windows")]
                if !original_monitor
                    && let Some(area) =
                        native::work_area(p.x + s.width as i32 / 2, p.y + s.height as i32 / 2)
                {
                    return area;
                }
                [p.x as i64, p.y as i64, s.width as i64, s.height as i64]
            })
            .unwrap_or([0, 0, image.width() as i64, image.height() as i64]);
        let PhysicalSize { width, height } =
            pin_size(image.width(), image.height(), area, original_monitor);
        let mut attributes = Window::default_attributes()
            .with_title("贴图 · Ctrl+S 保存 · Esc 关闭 · 拖动移动")
            .with_decorations(false)
            .with_window_level(WindowLevel::AlwaysOnTop)
            .with_visible(false)
            .with_inner_size(PhysicalSize::new(width, height));
        let position = pin_position(
            original_monitor.then_some(region),
            width,
            height,
            area,
            monitor.as_ref().map(|m| m.scale_factor()).unwrap_or(1.0),
        );
        attributes = attributes.with_position(position);
        #[cfg(target_os = "windows")]
        let attributes = {
            use winit::platform::windows::WindowAttributesExtWindows;
            attributes.with_skip_taskbar(true)
        };
        let window = Rc::new(
            event_loop
                .create_window(attributes)
                .map_err(|e| e.to_string())?,
        );
        window.set_outer_position(position);
        let _ = window.request_inner_size(PhysicalSize::new(width, height));
        let context = softbuffer::Context::new(window.clone()).map_err(|e| e.to_string())?;
        let surface =
            softbuffer::Surface::new(&context, window.clone()).map_err(|e| e.to_string())?;
        let mut pin = Pin {
            surface,
            window,
            image: Arc::new(image),
            modifiers: ModifiersState::empty(),
            cache: PinPixels::default(),
            surface_size: None,
            paint_frames: 0,
            paint_rebuilds: 0,
            paint_totals: [Duration::ZERO; 3],
            paint_max: Duration::ZERO,
            paint_reported: Instant::now(),
        };
        pin.paint()?;
        pin.window.set_visible(true);
        if self.overlays.is_empty() {
            pin.window.focus_window();
        }
        pin.window.request_redraw();
        self.pins.insert(pin.window.id(), pin);
        Ok(())
    }
    fn save_pin(&mut self, id: WindowId) {
        let Some(pin) = self.pins.get(&id) else {
            return;
        };
        if self.pin_save_parent.is_some() {
            return;
        }
        let Some(proxy) = self.app.state::<CaptureState>().proxy.get().cloned() else {
            return;
        };
        let app = self.app.clone();
        let image = Arc::clone(&pin.image);
        // 保存对话框关闭前需保留父窗口，即使用户已关闭对应贴图。
        self.pin_save_parent = Some(Rc::clone(&pin.window));
        capture_cmds::screenshot_save_dialog(&self.app)
            .set_parent(pin.window.as_ref())
            .save_file(move |path| {
                if let Some(path) = path
                    && let Err(error) = capture_cmds::save_screenshot(&image, path)
                {
                    capture_cmds::emit_error(&app, error);
                }
                let _ = proxy.send_event(Message::PinSaveFinished);
            });
    }
    fn cancel(&mut self) {
        self.overlays.clear();
        self.app
            .state::<CaptureState>()
            .active
            .store(false, Ordering::SeqCst);
    }
    fn finish(&mut self, index: usize, action: &'static str) {
        let o = &self.overlays[index];
        if let Some([x, y, w, h]) = o.rect {
            let image = o.selected_image().expect("selected region");
            let region = [
                o.frame.x as i64 + x as i64,
                o.frame.y as i64 + y as i64,
                w as i64,
                h as i64,
            ];
            for overlay in &self.overlays {
                overlay.window.set_visible(false);
            }
            let monitor = [
                o.frame.x as i64,
                o.frame.y as i64,
                o.frame.image.width() as i64,
                o.frame.image.height() as i64,
            ];
            self.overlays.clear();
            capture_cmds::complete(self.app.clone(), image, action, region, monitor);
        }
    }
}
impl ApplicationHandler<Message> for CaptureApp {
    fn resumed(&mut self, _: &ActiveEventLoop) {}
    fn user_event(&mut self, event_loop: &ActiveEventLoop, event: Message) {
        match event {
            Message::PinSelection => {
                if let Some(index) = self
                    .overlays
                    .iter()
                    .position(|o| o.rect.is_some() && !o.dragging)
                {
                    self.finish(index, "copy_pin");
                }
            }
            Message::AddPin {
                image,
                region,
                monitor,
            } => {
                if let Err(error) = self.add_pin(event_loop, image, region, monitor) {
                    capture_cmds::emit_error(&self.app, error);
                }
            }
            Message::PinSaveFinished => {
                if let Some(parent) = self.pin_save_parent.take()
                    && self.pins.contains_key(&parent.id())
                    && self.overlays.is_empty()
                {
                    parent.focus_window();
                }
            }
            Message::Shutdown => {
                self.cancel();
                event_loop.exit();
            }
            Message::Cancel => self.cancel(),
            Message::Start(frames) => {
                let started = std::time::Instant::now();
                // 覆盖层显示后鼠标会命中覆盖层。先在已启用 PerMonitorV2 的线程上记录底层窗口。
                #[cfg(target_os = "windows")]
                let (window_bounds, cursor_position) =
                    (native::window_bounds(), native::cursor_position());
                #[cfg(not(target_os = "windows"))]
                let (window_bounds, cursor_position) = (Vec::new(), None::<(i32, i32)>);
                let result = (|| -> Result<(), String> {
                    for frame in frames {
                        let attributes = Window::default_attributes()
                            .with_title("截图 / 文字识别")
                            .with_decorations(false)
                            .with_window_level(WindowLevel::AlwaysOnTop)
                            .with_resizable(false)
                            .with_visible(false)
                            .with_active(false)
                            .with_position(PhysicalPosition::new(frame.x, frame.y))
                            .with_inner_size(PhysicalSize::new(
                                frame.image.width(),
                                frame.image.height(),
                            ));
                        #[cfg(target_os = "windows")]
                        let attributes = {
                            use winit::platform::windows::WindowAttributesExtWindows;
                            attributes.with_skip_taskbar(true)
                        };
                        let window = Rc::new(
                            event_loop
                                .create_window(attributes)
                                .map_err(|e| e.to_string())?,
                        );
                        #[cfg(target_os = "windows")]
                        native::configure_overlay(&window);
                        window.set_outer_position(PhysicalPosition::new(frame.x, frame.y));
                        let _ = window.request_inner_size(PhysicalSize::new(
                            frame.image.width(),
                            frame.image.height(),
                        ));
                        window.set_cursor(winit::window::CursorIcon::Crosshair);
                        let context =
                            softbuffer::Context::new(window.clone()).map_err(|e| e.to_string())?;
                        let surface = softbuffer::Surface::new(&context, window.clone())
                            .map_err(|e| e.to_string())?;
                        let pixels = frame
                            .image
                            .pixels()
                            .map(|p| (p[0] as u32) << 16 | (p[1] as u32) << 8 | p[2] as u32)
                            .collect();
                        let window_rects = window_bounds
                            .iter()
                            .filter_map(|&bounds| clip_window_rect(&frame, bounds))
                            .collect();
                        let cursor = cursor_position.and_then(|(x, y)| {
                            let x = i64::from(x) - i64::from(frame.x);
                            let y = i64::from(y) - i64::from(frame.y);
                            ((0..i64::from(frame.image.width())).contains(&x)
                                && (0..i64::from(frame.image.height())).contains(&y))
                            .then_some((x as u32, y as u32))
                        });
                        let mut overlay = Overlay {
                            surface,
                            window,
                            frame,
                            pixels,
                            cursor: cursor.unwrap_or_default(),
                            anchor: None,
                            rect: None,
                            window_rects,
                            hover_rect: None,
                            dragging: false,
                            font: self.font.clone(),
                            canvas: Vec::new(),
                            previous_rect: None,
                            previous_ui: Vec::new(),
                            pressed: None,
                            last_click: None,
                            resize_edge: None,
                            modifiers: winit::keyboard::ModifiersState::empty(),
                            decimal_color: false,
                            marking: false,
                            mark_shape: 0,
                            mark_color: COLORS[0],
                            mark_width: 6,
                            marks: Vec::new(),
                            undone_marks: Vec::new(),
                            draft: None,
                            bending: false,
                            bend_factor: 0.5,
                        };
                        if cursor.is_some() {
                            overlay.hover_rect = overlay.window_at_cursor();
                        }
                        overlay.paint()?;
                        self.overlays.push(overlay);
                    }
                    for o in &self.overlays {
                        o.window.set_visible(true);
                        o.window.request_redraw();
                    }
                    if let Some(o) = self.overlays.first() {
                        o.window.focus_window();
                    }

                    log::info!(
                        "Native screenshot overlays ready in {:?}",
                        started.elapsed()
                    );
                    Ok(())
                })();
                if let Err(error) = result {
                    self.cancel();
                    capture_cmds::report_error(&self.app, error);
                }
            }
        }
    }
    fn window_event(&mut self, _: &ActiveEventLoop, id: WindowId, event: WindowEvent) {
        if let Some(pin) = self.pins.get_mut(&id) {
            match event {
                WindowEvent::ModifiersChanged(modifiers) => pin.modifiers = modifiers.state(),
                WindowEvent::Focused(false) => pin.modifiers = ModifiersState::empty(),
                WindowEvent::CloseRequested => {
                    pin.window.set_visible(false);
                    self.pins.remove(&id);
                }
                WindowEvent::KeyboardInput {
                    event,
                    is_synthetic: false,
                    ..
                } if event.state == ElementState::Pressed
                    && !event.repeat
                    && pin.window.has_focus()
                    && event.logical_key == Key::Named(NamedKey::Escape) =>
                {
                    pin.window.set_visible(false);
                    self.pins.remove(&id);
                }
                WindowEvent::KeyboardInput { event, .. }
                    if event.state == ElementState::Pressed
                        && !event.repeat
                        && pin.modifiers == ModifiersState::CONTROL
                        && matches!(&event.logical_key, Key::Character(key) if key.eq_ignore_ascii_case("s")) =>
                {
                    self.save_pin(id);
                }
                WindowEvent::MouseInput {
                    state: ElementState::Pressed,
                    button: MouseButton::Left,
                    ..
                } => {
                    let _ = pin.window.drag_window();
                }
                WindowEvent::Resized(_) => pin.window.request_redraw(),
                WindowEvent::RedrawRequested => {
                    if let Err(error) = pin.paint() {
                        log::error!("Pin screenshot: {error}");
                    }
                }
                _ => {}
            }
            return;
        }
        let Some(index) = self.overlays.iter().position(|o| o.window.id() == id) else {
            return;
        };
        let mut preview_window = false;
        if matches!(event, WindowEvent::CursorMoved { .. }) {
            preview_window = self
                .overlays
                .iter()
                .all(|overlay| overlay.rect.is_none() && !overlay.dragging);
            for (other_index, overlay) in self.overlays.iter_mut().enumerate() {
                if other_index != index && !overlay.dragging && overlay.hover_rect.take().is_some()
                {
                    overlay.window.request_redraw();
                }
            }
        }
        let o = &mut self.overlays[index];
        match event {
            WindowEvent::CloseRequested => self.cancel(),
            WindowEvent::ModifiersChanged(modifiers) => o.modifiers = modifiers.state(),
            WindowEvent::Focused(false) => o.modifiers = winit::keyboard::ModifiersState::empty(),
            WindowEvent::KeyboardInput { event, .. }
                if event.state == ElementState::Pressed && !event.repeat =>
            {
                if event.logical_key == Key::Named(NamedKey::Escape) {
                    self.cancel();
                } else if event.logical_key == Key::Named(NamedKey::Shift) {
                    let decimal_color = !o.decimal_color;
                    for overlay in &mut self.overlays {
                        overlay.decimal_color = decimal_color;
                        overlay.window.request_redraw();
                    }
                } else if !o.modifiers.intersects(
                    winit::keyboard::ModifiersState::CONTROL
                        | winit::keyboard::ModifiersState::ALT
                        | winit::keyboard::ModifiersState::SUPER,
                ) && matches!(&event.logical_key, Key::Character(key) if key.eq_ignore_ascii_case("c"))
                {
                    if let Err(error) = arboard::Clipboard::new()
                        .and_then(|mut clipboard| clipboard.set_text(o.color_text()))
                    {
                        log::error!("Copy screenshot color: {error}");
                    } else {
                        self.cancel();
                    }
                } else if o.rect.is_some()
                    && !o.dragging
                    && o.modifiers == winit::keyboard::ModifiersState::CONTROL
                    && let Key::Character(key) = &event.logical_key
                {
                    match key.to_lowercase().as_str() {
                        "c" => self.finish(index, "copy"),
                        "s" => self.finish(index, "save"),
                        "t" => self.finish(index, "ocr"),
                        "z" => {
                            o.undo_mark(false);
                            o.window.request_redraw();
                        }
                        "y" => {
                            o.undo_mark(true);
                            o.window.request_redraw();
                        }
                        _ => {}
                    }
                }
            }
            WindowEvent::CursorLeft { .. } if !o.dragging && o.hover_rect.take().is_some() => {
                o.window.request_redraw();
            }
            WindowEvent::CursorMoved { position, .. } => {
                o.cursor = (
                    position.x.max(0.0).min(o.frame.image.width() as f64) as u32,
                    position.y.max(0.0).min(o.frame.image.height() as f64) as u32,
                );
                let point = o.mark_point();
                if o.dragging
                    && let Some(draft) = o.draft.as_mut()
                {
                    if o.bending {
                        // 按住直线的任意位置拖动时，端点固定，曲线经过该点的拖动位置。
                        let (ax, ay) = o.anchor.unwrap_or(o.cursor);
                        draft.control = Some((
                            (draft.points[0].0 + draft.points[1].0) / 2.0
                                + (point.0 - ax as f32) / o.bend_factor,
                            (draft.points[0].1 + draft.points[1].1) / 2.0
                                + (point.1 - ay as f32) / o.bend_factor,
                        ));
                    } else {
                        draft.update(point);
                    }
                } else if o.dragging
                    && let Some((ax, ay)) = o.anchor
                {
                    let (mut x, mut y) = o.cursor;
                    let (mut ax, mut ay) = (ax, ay);
                    if o.hover_rect.is_some() {
                        if x.abs_diff(ax).max(y.abs_diff(ay)) < WINDOW_CLICK_TOLERANCE {
                            o.window.request_redraw();
                            return;
                        }
                        o.hover_rect = None;
                    }
                    if let Some((edge, [rx, ry, rw, rh])) = o.resize_edge {
                        if edge == 1 || edge == 5 {
                            ax = rx;
                            x = rx + rw;
                        }
                        if edge == 3 || edge == 7 {
                            ay = ry;
                            y = ry + rh;
                        }
                    }
                    let w = x.abs_diff(ax);
                    let h = y.abs_diff(ay);
                    o.rect = if w > 0 && h > 0 {
                        Some([x.min(ax), y.min(ay), w, h])
                    } else {
                        None
                    };
                } else if preview_window {
                    o.hover_rect = o.window_at_cursor();
                }
                o.window.request_redraw();
                o.update_cursor();
            }
            WindowEvent::MouseInput { state, button, .. } => {
                if button == MouseButton::Right {
                    self.cancel();
                    return;
                }
                if button != MouseButton::Left {
                    return;
                }
                if state == ElementState::Pressed {
                    o.window.focus_window();
                    if let Some(button) = o.button_at_cursor() {
                        o.pressed = Some(button);
                        o.window.request_redraw();
                    } else if o.marking {
                        if o.rect.is_some_and(|[x, y, w, h]| {
                            o.cursor.0 >= x
                                && o.cursor.0 < x + w
                                && o.cursor.1 >= y
                                && o.cursor.1 < y + h
                        }) {
                            o.bending = o.draft.is_some();
                            if let Some(draft) = &o.draft {
                                let (sx, sy) = draft.points[0];
                                let dx = draft.points[1].0 - sx;
                                let dy = draft.points[1].1 - sy;
                                let length_squared = dx * dx + dy * dy;
                                let t = if length_squared > 0.0 {
                                    (((o.cursor.0 as f32 - sx) * dx
                                        + (o.cursor.1 as f32 - sy) * dy)
                                        / length_squared)
                                        .clamp(0.15, 0.85)
                                } else {
                                    0.5
                                };
                                o.bend_factor = 2.0 * t * (1.0 - t);
                                o.anchor = Some(o.cursor);
                            }
                            if o.draft.is_none() {
                                o.draft = Some(Mark::new(
                                    o.mark_shape,
                                    o.mark_color,
                                    o.mark_width,
                                    o.mark_point(),
                                ));
                            }
                            o.dragging = true;
                            o.window.request_redraw();
                        }
                    } else if let Some(handle) = o.handle_at_cursor() {
                        let points = o.handles();
                        o.anchor = Some(points[(handle + 4) % 8]);
                        o.dragging = true;
                        // 拖动边缘控制点时保持另一坐标轴不变。
                        o.resize_edge = Some((handle, o.rect.unwrap()));
                    } else if o.rect.is_some_and(|[x, y, w, h]| {
                        o.cursor.0 > x && o.cursor.0 < x + w && o.cursor.1 > y && o.cursor.1 < y + h
                    }) {
                        let now = std::time::Instant::now();
                        if o.last_click.is_some_and(|(t, p)| {
                            now.duration_since(t).as_millis() < 500
                                && p.0.abs_diff(o.cursor.0) < 5
                                && p.1.abs_diff(o.cursor.1) < 5
                        }) {
                            self.finish(index, "copy");
                            return;
                        }
                        o.last_click = Some((now, o.cursor));
                    } else {
                        o.anchor = Some(o.cursor);
                        o.rect = None;
                        o.dragging = true;
                        o.resize_edge = None;
                        o.last_click = None;
                        o.marks.clear();
                        o.undone_marks.clear();
                        o.draft = None;
                        o.window.request_redraw();
                    }
                } else {
                    if o.dragging && o.draft.is_some() {
                        if o.mark_shape != 2 || o.bending {
                            o.commit_draft();
                        }
                        o.dragging = false;
                        o.window.request_redraw();
                        return;
                    }
                    if let Some(button) = o.pressed.take()
                        && o.button_at_cursor() == Some(button)
                    {
                        match button {
                            0 => self.finish(index, "ocr"),
                            1 => self.finish(index, "copy"),
                            2 => self.finish(index, "save"),
                            3 => {
                                o.commit_draft();
                                o.marking = !o.marking;
                                o.last_click = None;
                                o.window.request_redraw();
                            }
                            4 => self.cancel(),
                            10..=17 => {
                                o.commit_draft();
                                o.mark_shape = (button - 10) as usize;
                                o.window.request_redraw();
                            }
                            20..=25 => {
                                o.mark_color = COLORS[(button - 20) as usize];
                                o.window.request_redraw();
                            }
                            30..=32 => {
                                o.mark_width = WIDTHS[(button - 30) as usize];
                                o.window.request_redraw();
                            }
                            40 | 41 => {
                                o.undo_mark(button == 41);
                                o.window.request_redraw();
                            }
                            _ => {}
                        }
                        return;
                    }
                    if o.dragging
                        && let Some(rect) = o.hover_rect.take()
                    {
                        o.rect = Some(rect);
                    }
                    o.dragging = false;
                    o.update_cursor();
                    o.window.request_redraw();
                }
            }
            WindowEvent::RedrawRequested => {
                if let Err(error) = o.paint() {
                    self.cancel();
                    capture_cmds::report_error(&self.app, error);
                }
            }
            _ => {}
        }
    }
}
pub(crate) fn init(app: tauri::AppHandle) -> Result<(), String> {
    // 首次截图前仅加载一次中日韩字体，避免关键路径上的字体 I/O。
    let font = [
        "C:/Windows/Fonts/msyh.ttc",
        "C:/Windows/Fonts/simhei.ttf",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "/System/Library/Fonts/PingFang.ttc",
    ]
    .iter()
    .find_map(|path| {
        std::fs::read(path)
            .ok()
            .and_then(|bytes| FontArc::try_from_vec(bytes).ok())
    })
    .ok_or("无法加载中文字体")?;
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    std::thread::Builder::new()
        .name("native-capture".into())
        .spawn(move || {
            #[cfg(target_os = "windows")]
            if let Err(error) = native::enable_per_monitor_dpi() {
                let _ = sender.send(Err(error));
                return;
            }
            let mut builder = EventLoop::<Message>::with_user_event();
            #[cfg(target_os = "windows")]
            {
                use winit::platform::windows::EventLoopBuilderExtWindows;
                builder.with_any_thread(true);
            }
            #[cfg(target_os = "linux")]
            {
                use winit::platform::x11::EventLoopBuilderExtX11;
                builder.with_any_thread(true);
            }
            match builder.build() {
                Ok(event_loop) => {
                    let _ = app
                        .state::<CaptureState>()
                        .proxy
                        .set(event_loop.create_proxy());
                    let _ = sender.send(Ok(()));
                    let mut handler = CaptureApp {
                        app: app.clone(),
                        overlays: Vec::new(),
                        font: Rc::new(font),
                        pins: HashMap::new(),
                        pin_save_parent: None,
                    };
                    if let Err(error) = event_loop.run_app(&mut handler) {
                        capture_cmds::report_error(&app, error.to_string());
                    }
                }
                Err(error) => {
                    let _ = sender.send(Err(error.to_string()));
                }
            }
        })
        .map_err(|e| e.to_string())?;
    receiver.recv().map_err(|e| e.to_string())?
}
