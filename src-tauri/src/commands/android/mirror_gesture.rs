use std::{
    collections::hash_map::RandomState,
    hash::BuildHasher,
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Debug, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Gesture {
    Up,
    Down,
    Left,
    Right,
    Tap,
}

#[derive(Clone, Copy, serde::Deserialize)]
pub struct SwipePoint {
    x: f64,
    y: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Phase {
    Press,
    Move,
    Release,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    pub(super) x: i32,
    pub(super) y: i32,
    pub(super) phase: Phase,
    pub(super) delay_ms: u64,
}

struct RecentTap {
    size: (u32, u32),
    position: (i32, i32),
    time: Instant,
}

#[derive(Default)]
pub(super) struct GesturePlanner {
    recent_tap: Option<RecentTap>,
}

fn swipe_center_jitter(sample_x: u8, sample_y: u8) -> (f64, f64) {
    const RADIUS: i32 = 8;
    let x = i32::from(sample_x) * (2 * RADIUS + 1) / 256 - RADIUS;
    let max_y = f64::from(RADIUS * RADIUS - x * x).sqrt() as i32;
    let y = i32::from(sample_y) * (2 * max_y + 1) / 256 - max_y;
    (f64::from(x), f64::from(y))
}

impl GesturePlanner {
    pub(super) fn plan(
        &mut self,
        gesture: Gesture,
        width: u32,
        height: u32,
        center: Option<SwipePoint>,
        start: Option<SwipePoint>,
    ) -> Vec<Step> {
        let width_px = f64::from(width);
        let height_px = f64::from(height);
        if matches!(gesture, Gesture::Tap) {
            let size = (width, height);
            let now = Instant::now();
            // 连击使用同一个落点，让安卓能识别双击。
            let (x, y) = self
                .recent_tap
                .as_ref()
                .filter(|tap| {
                    tap.size == size && now.duration_since(tap.time) <= Duration::from_millis(300)
                })
                .map_or_else(
                    || {
                        let sample = RandomState::new().hash_one(0_u8).to_le_bytes();
                        let x = width_px * (0.4 + 0.2 * f64::from(sample[0]) / 255.0);
                        let y = height_px * (0.4 + 0.2 * f64::from(sample[1]) / 255.0);
                        (x.round() as i32, y.round() as i32)
                    },
                    |tap| tap.position,
                );
            self.recent_tap = Some(RecentTap {
                size,
                position: (x, y),
                time: now,
            });
            return vec![
                Step {
                    x,
                    y,
                    phase: Phase::Press,
                    delay_ms: 40,
                },
                Step {
                    x,
                    y,
                    phase: Phase::Release,
                    delay_ms: 0,
                },
            ];
        }

        self.recent_tap = None;
        let sample = RandomState::new().hash_one(0_u8).to_le_bytes();
        Self::plan_swipe(gesture, width_px, height_px, center, start, sample)
    }

    fn plan_swipe(
        gesture: Gesture,
        width_px: f64,
        height_px: f64,
        center: Option<SwipePoint>,
        start: Option<SwipePoint>,
        sample: [u8; 8],
    ) -> Vec<Step> {
        let horizontal = matches!(gesture, Gesture::Left | Gesture::Right);
        let (axis_size, cross_axis_size) = if horizontal {
            (width_px, height_px)
        } else {
            (height_px, width_px)
        };
        if axis_size <= 1.0 {
            return Vec::new();
        }
        let reverse = matches!(gesture, Gesture::Left | Gesture::Up);
        const MOVE_COUNT: u32 = 16;
        let requested_half_length = if horizontal {
            40.0
        } else {
            f64::from(75 + 16 * u32::from(sample[4]) / 256)
        };
        let axis_last = axis_size - 1.0;
        let cross_last = cross_axis_size - 1.0;
        let (axis, cross) = start.or(center).map_or((0.5, 0.5), |point| {
            if horizontal {
                (point.x, point.y)
            } else {
                (point.y, point.x)
            }
        });
        let axis = (axis * axis_size).round();
        let cross = (cross * cross_axis_size).round().clamp(0.0, cross_last);
        let (axis_min, axis_max, cross_base, offset_base) = if start.is_some() {
            let axis_start = axis.clamp(0.0, axis_last);
            let length = 2.0 * requested_half_length;
            if reverse {
                ((axis_start - length).max(0.0), axis_start, cross, 1.0)
            } else {
                (axis_start, (axis_start + length).min(axis_last), cross, 0.0)
            }
        } else {
            let (jitter_x, jitter_y) = swipe_center_jitter(sample[0], sample[1]);
            let (axis_jitter, cross_jitter) = if horizontal {
                (jitter_x, jitter_y)
            } else {
                (jitter_y, jitter_x)
            };
            let half_length = requested_half_length.min(axis_last / 2.0);
            // 将整条轨迹移入画面，并在可用范围内保留中心偏移。
            let center = axis.clamp(half_length, axis_last - half_length);
            let center = (center + axis_jitter).clamp(half_length, axis_last - half_length);
            (
                center - half_length,
                center + half_length,
                (cross + cross_jitter).clamp(0.0, cross_last),
                0.275,
            )
        };
        let length = axis_max - axis_min;
        if length == 0.0 {
            return Vec::new();
        }
        let duration_ms = 60 + 21 * u32::from(sample[3]) / 256;
        let drift = (length * (0.06 + 0.01 * f64::from(sample[2]) / 255.0))
            .min(cross_axis_size * 0.05)
            .min(cross_base)
            .min(cross_last - cross_base);
        let mut steps = Vec::with_capacity(MOVE_COUNT as usize + 2);
        for index in 0..=MOVE_COUNT {
            let time = f64::from(index) / f64::from(MOVE_COUNT);
            let progress = 0.6 * time + 0.4 * time * time * (3.0 - 2.0 * time);
            let position = if reverse { 1.0 - progress } else { progress };
            let offset = drift * (position * (0.1 + 0.9 * position) - offset_base);
            let along = axis_min + position * length;
            let across = cross_base + if horizontal { -offset } else { offset };
            let (x, y) = if horizontal {
                (along, across)
            } else {
                (across, along)
            };
            steps.push(Step {
                x: x.round() as i32,
                y: y.round() as i32,
                phase: if index == 0 {
                    Phase::Press
                } else {
                    Phase::Move
                },
                delay_ms: if index == MOVE_COUNT {
                    0
                } else {
                    let timestamp = |index| duration_ms * index / MOVE_COUNT;
                    u64::from(timestamp(index + 1) - timestamp(index))
                },
            });
        }
        let last = steps.last().unwrap();
        steps.push(Step {
            x: last.x,
            y: last.y,
            phase: Phase::Release,
            delay_ms: 0,
        });
        steps
    }
}

#[cfg(test)]
mod tests {
    use super::{Gesture, GesturePlanner, Phase, SwipePoint, swipe_center_jitter};

    #[test]
    fn swipe_center_jitter_stays_within_eight_pixels() {
        assert_eq!(swipe_center_jitter(0, 0), (-8.0, 0.0));
        assert_eq!(swipe_center_jitter(255, 255), (8.0, 0.0));
        assert_eq!(swipe_center_jitter(128, 0), (0.0, -8.0));
        assert_eq!(swipe_center_jitter(128, 255), (0.0, 8.0));
        for sample_x in 0..=u8::MAX {
            for sample_y in [0, u8::MAX] {
                let (x, y) = swipe_center_jitter(sample_x, sample_y);
                assert!(x * x + y * y <= 64.0);
            }
        }
    }

    #[test]
    fn swipes_keep_their_direction_endpoints_and_timing() {
        let mut planner = GesturePlanner::default();
        for (gesture, reverse) in [
            (Gesture::Left, true),
            (Gesture::Right, false),
            (Gesture::Up, true),
            (Gesture::Down, false),
        ] {
            let steps = planner.plan(gesture, 800, 1200, None, None);
            assert_eq!(steps.len(), 18);
            assert_eq!(steps[0].phase, Phase::Press);
            let midpoint = &steps[8];
            assert!((midpoint.x - 400).pow(2) + (midpoint.y - 600).pow(2) <= 64);
            let start = (steps[0].x, steps[0].y);
            let end = (steps[16].x, steps[16].y);
            let (start_offset, end_offset) = if matches!(gesture, Gesture::Left | Gesture::Right) {
                assert_ne!(start.1, end.1);
                assert_eq!(start.0.abs_diff(end.0), 80);
                (start.0 - midpoint.x, end.0 - midpoint.x)
            } else {
                assert_ne!(start.0, end.0);
                assert!((150..=180).contains(&start.1.abs_diff(end.1)));
                (start.1 - midpoint.y, end.1 - midpoint.y)
            };
            assert_eq!(start_offset, -end_offset);
            assert_eq!(start_offset > 0, reverse);
            for step in &steps[1..17] {
                assert_eq!(step.phase, Phase::Move);
                assert!((start.0.min(end.0)..=start.0.max(end.0)).contains(&step.x));
                assert!((start.1.min(end.1)..=start.1.max(end.1)).contains(&step.y));
            }
            assert_ne!((steps[15].x, steps[15].y), end);
            assert_eq!(steps[17].phase, Phase::Release);
            assert_eq!((steps[17].x, steps[17].y), end);
            let duration_ms = steps.iter().map(|step| step.delay_ms).sum::<u64>();
            assert!((60..=80).contains(&duration_ms));
        }
    }

    #[test]
    fn custom_swipes_keep_their_length_at_all_four_edges() {
        for (gesture, center, horizontal, edge) in [
            (Gesture::Left, SwipePoint { x: 0.0, y: 0.8 }, true, 0),
            (Gesture::Right, SwipePoint { x: 1.0, y: 0.2 }, true, 799),
            (Gesture::Up, SwipePoint { x: 0.8, y: 0.0 }, false, 0),
            (Gesture::Down, SwipePoint { x: 0.2, y: 1.0 }, false, 1199),
        ] {
            let offsets = if edge == 0 { [0, 0, 8] } else { [-8, 0, 0] };
            for (sample_axis, offset) in [0, 128, 255].into_iter().zip(offsets) {
                let mut sample = [128; 8];
                sample[usize::from(!horizontal)] = sample_axis;
                let steps =
                    GesturePlanner::plan_swipe(gesture, 800.0, 1200.0, Some(center), None, sample);
                assert_eq!(steps.len(), 18);
                assert!(
                    steps
                        .iter()
                        .all(|step| (0..800).contains(&step.x) && (0..1200).contains(&step.y))
                );
                let (start, midpoint, end) = (&steps[0], &steps[8], &steps[16]);
                let (start_axis, midpoint_axis, end_axis, distance) = if horizontal {
                    (start.x, midpoint.x, end.x, 80)
                } else {
                    (start.y, midpoint.y, end.y, 166)
                };
                assert_eq!(end_axis, edge + offset);
                assert_eq!(start_axis.abs_diff(end_axis), distance);
                assert_eq!(start_axis + end_axis, 2 * midpoint_axis);
                let duration_ms = steps.iter().map(|step| step.delay_ms).sum::<u64>();
                assert_eq!(duration_ms, 70);
            }
        }
    }

    #[test]
    fn drag_swipes_press_at_the_start_and_stop_at_the_frame_edge() {
        for (gesture, start, press, release_axis, horizontal) in [
            (
                Gesture::Left,
                SwipePoint { x: 0.01, y: 0.5 },
                (8, 600),
                0,
                true,
            ),
            (
                Gesture::Right,
                SwipePoint { x: 0.99, y: 0.5 },
                (792, 600),
                799,
                true,
            ),
            (
                Gesture::Up,
                SwipePoint { x: 0.5, y: 0.01 },
                (400, 12),
                0,
                false,
            ),
            (
                Gesture::Down,
                SwipePoint { x: 0.5, y: 0.99 },
                (400, 1188),
                1199,
                false,
            ),
        ] {
            let steps =
                GesturePlanner::plan_swipe(gesture, 800.0, 1200.0, None, Some(start), [255; 8]);
            assert_eq!(steps[0].phase, Phase::Press);
            assert_eq!((steps[0].x, steps[0].y), press);
            let release = steps.last().unwrap();
            assert_eq!(release.phase, Phase::Release);
            assert_eq!(if horizontal { release.x } else { release.y }, release_axis);
        }
        let start = SwipePoint { x: 1.0, y: 0.5 };
        assert!(
            GesturePlanner::default()
                .plan(Gesture::Right, 800, 1200, None, Some(start))
                .is_empty()
        );
    }

    #[test]
    fn swipes_fit_small_frames_and_skip_an_axis_with_one_pixel() {
        let mut planner = GesturePlanner::default();
        let center = Some(SwipePoint { x: 0.0, y: 0.0 });
        let steps = planner.plan(Gesture::Right, 2, 1, center, None);
        assert_eq!((steps[0].x, steps[0].y), (0, 0));
        assert_eq!((steps[17].x, steps[17].y), (1, 0));
        assert!(planner.plan(Gesture::Right, 1, 2, center, None).is_empty());
        assert!(planner.plan(Gesture::Down, 2, 1, center, None).is_empty());
    }

    #[test]
    fn consecutive_taps_share_a_point_in_the_center_region() {
        let mut planner = GesturePlanner::default();
        let first = planner.plan(Gesture::Tap, 800, 1200, None, None);
        let second = planner.plan(Gesture::Tap, 800, 1200, None, None);
        let (x, y) = (first[0].x, first[0].y);
        assert!((320..=480).contains(&x));
        assert!((480..=720).contains(&y));
        for tap in [first, second] {
            assert_eq!(tap.len(), 2);
            assert_eq!((tap[0].phase, tap[0].delay_ms), (Phase::Press, 40));
            assert_eq!(tap[1].phase, Phase::Release);
            assert!(tap.iter().all(|step| (step.x, step.y) == (x, y)));
        }
    }
}
