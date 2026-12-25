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

impl GesturePlanner {
    pub(super) fn plan(&mut self, gesture: Gesture, width: u32, height: u32) -> Vec<Step> {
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
        let horizontal = matches!(gesture, Gesture::Left | Gesture::Right);
        let (axis_size, cross_axis_size) = if horizontal {
            (width_px, height_px)
        } else {
            (height_px, width_px)
        };
        let sample = RandomState::new().hash_one(0_u8).to_le_bytes();
        let unit = |index: usize| f64::from(sample[index]) / 255.0;
        let lower = 0.375 + (unit(0) - 0.5) * 0.005;
        let upper = 0.625 + (unit(1) - 0.5) * 0.005;
        let reverse = matches!(gesture, Gesture::Left | Gesture::Up);
        let (start, end) = if reverse {
            (upper, lower)
        } else {
            (lower, upper)
        };
        const MOVE_COUNT: u32 = 16;
        let duration_ms = if horizontal {
            100 + 20 * u32::from(sample[3]) / 255
        } else {
            180 + 40 * u32::from(sample[3]) / 255
        };
        let drift =
            (axis_size * (upper - lower) * (0.06 + 0.01 * unit(2))).min(cross_axis_size * 0.05);
        let mut steps = Vec::with_capacity(MOVE_COUNT as usize + 2);
        for index in 0..=MOVE_COUNT {
            let time = f64::from(index) / f64::from(MOVE_COUNT);
            let progress = 0.6 * time + 0.4 * time * time * (3.0 - 2.0 * time);
            let axis_fraction = start + (end - start) * progress;
            let position = if reverse { 1.0 - progress } else { progress };
            // 侧移从上端逐渐增大，到下端时沿曲线结束。
            let offset = drift * (position * (0.1 + 0.9 * position) - 0.5);
            let along = axis_size * axis_fraction;
            let across = cross_axis_size * 0.5 + if horizontal { -offset } else { offset };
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
    use super::{Gesture, GesturePlanner, Phase};

    #[test]
    fn swipes_keep_their_direction_endpoints_and_timing() {
        let mut planner = GesturePlanner::default();
        for (gesture, nominal_start, nominal_midpoint, nominal_end) in [
            (Gesture::Left, (500, 594), (400, 603), (300, 607)),
            (Gesture::Right, (300, 607), (400, 603), (500, 594)),
            (Gesture::Up, (410, 750), (396, 600), (390, 450)),
            (Gesture::Down, (390, 450), (396, 600), (410, 750)),
        ] {
            let steps = planner.plan(gesture, 800, 1200);
            assert_eq!(steps.len(), 18);
            assert_eq!(steps[0].phase, Phase::Press);
            for (step, nominal) in [
                (&steps[0], nominal_start),
                (&steps[8], nominal_midpoint),
                (&steps[16], nominal_end),
            ] {
                assert!(step.x.abs_diff(nominal.0) <= 2);
                assert!(step.y.abs_diff(nominal.1) <= 3);
            }
            let start = (steps[0].x, steps[0].y);
            let end = (steps[16].x, steps[16].y);
            for step in &steps[1..17] {
                assert_eq!(step.phase, Phase::Move);
                assert!((start.0.min(end.0)..=start.0.max(end.0)).contains(&step.x));
                assert!((start.1.min(end.1)..=start.1.max(end.1)).contains(&step.y));
            }
            assert_ne!((steps[15].x, steps[15].y), end);
            assert_eq!(steps[17].phase, Phase::Release);
            assert_eq!((steps[17].x, steps[17].y), end);
            let duration_ms = steps.iter().map(|step| step.delay_ms).sum::<u64>();
            let expected_duration = if matches!(gesture, Gesture::Left | Gesture::Right) {
                100..=120
            } else {
                180..=220
            };
            assert!(expected_duration.contains(&duration_ms));
        }
    }

    #[test]
    fn consecutive_taps_share_a_point_in_the_center_region() {
        let mut planner = GesturePlanner::default();
        let first = planner.plan(Gesture::Tap, 800, 1200);
        let second = planner.plan(Gesture::Tap, 800, 1200);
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
