use image::{Rgba, RgbaImage};

pub(super) const SHAPES: [&str; 8] = [
    "画笔",
    "直线",
    "曲线",
    "矩形",
    "椭圆形",
    "圆形",
    "箭头",
    "圆角矩形",
];
pub(super) const COLORS: [u32; 6] = [0xff3434, 0xffb84d, 0x68c97c, 0x5ba8ff, 0xffffff, 0x202124];
pub(super) const WIDTHS: [u32; 3] = [2, 4, 6];
pub(super) type Point = (f32, f32);

#[derive(Clone)]
pub(super) struct Mark {
    pub shape: usize,
    pub color: u32,
    pub width: u32,
    pub points: Vec<Point>,
    pub control: Option<Point>,
}

impl Mark {
    pub fn new(shape: usize, color: u32, width: u32, point: Point) -> Self {
        Self {
            shape,
            color,
            width,
            points: vec![point, point],
            control: None,
        }
    }

    pub fn update(&mut self, point: Point) {
        if self.shape == 0 {
            self.points.push(point);
        } else {
            self.points[1] = point;
        }
    }

    pub fn draw(&self, image: &mut RgbaImage, origin: Point) {
        let start = self.points[0];
        let end = self.points[1];
        let dx = end.0 - start.0;
        let dy = end.1 - start.1;
        let left = start.0.min(end.0);
        let top = start.1.min(end.1);
        let w = dx.abs();
        let h = dy.abs();
        let mut path = Vec::new();
        match self.shape {
            0 => path.clone_from(&self.points),
            1 => path.extend([start, end]),
            2 => {
                let control = self
                    .control
                    .unwrap_or(((start.0 + end.0) / 2.0, (start.1 + end.1) / 2.0));
                let steps = ((dx.hypot(dy) + (control.0 - start.0).hypot(control.1 - start.1))
                    / 3.0)
                    .clamp(16.0, 1024.0) as usize;
                for i in 0..=steps {
                    let t = i as f32 / steps as f32;
                    path.push((
                        (1.0 - t).powi(2) * start.0
                            + 2.0 * (1.0 - t) * t * control.0
                            + t * t * end.0,
                        (1.0 - t).powi(2) * start.1
                            + 2.0 * (1.0 - t) * t * control.1
                            + t * t * end.1,
                    ));
                }
            }
            3 => path.extend([start, (end.0, start.1), end, (start.0, end.1), start]),
            4 | 5 => {
                let (left, top, w, h) = if self.shape == 5 {
                    let diameter = w.max(h);
                    let ex = start.0 + if dx < 0.0 { -diameter } else { diameter };
                    let ey = start.1 + if dy < 0.0 { -diameter } else { diameter };
                    (start.0.min(ex), start.1.min(ey), diameter, diameter)
                } else {
                    (left, top, w, h)
                };
                let steps = ((w + h) / 2.0).clamp(32.0, 1024.0) as usize;
                for i in 0..=steps {
                    let angle = std::f32::consts::TAU * i as f32 / steps as f32;
                    path.push((
                        left + w / 2.0 + angle.cos() * w / 2.0,
                        top + h / 2.0 + angle.sin() * h / 2.0,
                    ));
                }
            }
            6 => {
                let angle = dy.atan2(dx);
                let length = (self.width as f32 * 3.0).max(12.0);
                let wing = |offset: f32| {
                    (
                        end.0 - length * (angle + offset).cos(),
                        end.1 - length * (angle + offset).sin(),
                    )
                };
                path.extend([
                    start,
                    end,
                    wing(-std::f32::consts::FRAC_PI_6),
                    end,
                    wing(std::f32::consts::FRAC_PI_6),
                ]);
            }
            7 => {
                let radius = 14.0_f32.min(w / 4.0).min(h / 4.0);
                for (cx, cy, angle) in [
                    (
                        left + w - radius,
                        top + radius,
                        -std::f32::consts::FRAC_PI_2,
                    ),
                    (left + w - radius, top + h - radius, 0.0),
                    (left + radius, top + h - radius, std::f32::consts::FRAC_PI_2),
                    (left + radius, top + radius, std::f32::consts::PI),
                ] {
                    for i in 0..=12 {
                        let angle = angle + std::f32::consts::FRAC_PI_2 * i as f32 / 12.0;
                        path.push((cx + radius * angle.cos(), cy + radius * angle.sin()));
                    }
                }
                path.push(path[0]);
            }
            _ => return,
        }
        let color = Rgba([
            (self.color >> 16) as u8,
            (self.color >> 8) as u8,
            self.color as u8,
            255,
        ]);
        for segment in path.windows(2) {
            let (a, b) = (segment[0], segment[1]);
            // 分段限制扫描范围，避免长斜线遍历整个外接矩形。
            let steps = ((b.0 - a.0).abs().max((b.1 - a.1).abs()) / self.width.max(1) as f32)
                .ceil()
                .max(1.0) as usize;
            for i in 0..steps {
                let point = |step: usize| {
                    let t = step as f32 / steps as f32;
                    (
                        a.0 + (b.0 - a.0) * t - origin.0,
                        a.1 + (b.1 - a.1) * t - origin.1,
                    )
                };
                draw_segment(image, point(i), point(i + 1), self.width, color);
            }
        }
    }
}

fn draw_segment(image: &mut RgbaImage, a: Point, b: Point, width: u32, color: Rgba<u8>) {
    let radius = width as f32 / 2.0;
    let left = (a.0.min(b.0) - radius).floor().max(0.0) as u32;
    let top = (a.1.min(b.1) - radius).floor().max(0.0) as u32;
    let right = (a.0.max(b.0) + radius)
        .ceil()
        .max(0.0)
        .min(image.width() as f32) as u32;
    let bottom = (a.1.max(b.1) + radius)
        .ceil()
        .max(0.0)
        .min(image.height() as f32) as u32;
    let (dx, dy) = (b.0 - a.0, b.1 - a.1);
    let length_squared = dx * dx + dy * dy;
    for y in top..bottom {
        for x in left..right {
            // 在像素中心计算到线段的距离，使偶数线宽准确并保留圆头和圆角。
            let (px, py) = (x as f32 + 0.5 - a.0, y as f32 + 0.5 - a.1);
            let t = if length_squared > 0.0 {
                ((px * dx + py * dy) / length_squared).clamp(0.0, 1.0)
            } else {
                0.0
            };
            if (px - t * dx).powi(2) + (py - t * dy).powi(2) <= radius * radius {
                image.put_pixel(x, y, color);
            }
        }
    }
}
