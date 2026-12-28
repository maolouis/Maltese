//! 小狗只跟随物理屏幕和 DPI。面板、气泡仍独立读取实时任务栏边界。
use super::{
    dpi_from_scale, monitor_fingerprint_of, work_rect_of_monitor, IslandPosition, Monitor,
    ScreenRect,
};
use std::sync::Mutex;

#[derive(Default)]
struct Anchor {
    // 指纹包含屏幕名称、分辨率及虚拟桌面原点。只保留当前屏，切屏时重新取样。
    current: Option<(String, u32, ScreenRect)>,
}

impl Anchor {
    fn bounds(&mut self, key: String, dpi: u32, work: ScreenRect) -> ScreenRect {
        if let Some((name, scale, initial)) = &self.current {
            if name == &key && *scale == dpi {
                return ScreenRect {
                    top: initial.top,
                    bottom: initial.bottom,
                    ..work
                };
            }
        }
        self.current = Some((key, dpi, work));
        work
    }
}

pub(super) fn for_monitor(monitor: &Monitor) -> ScreenRect {
    static ANCHOR: Mutex<Anchor> = Mutex::new(Anchor { current: None });
    let work = work_rect_of_monitor(monitor);
    if !cfg!(windows) {
        return super::safe_rect_for_monitor(monitor);
    }
    let key = monitor_fingerprint_of(monitor);
    let dpi = dpi_from_scale(monitor.scale_factor());
    ANCHOR
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .bounds(key, dpi, work)
}

pub(super) fn place_slot(
    pos: IslandPosition,
    w: i32,
    h: i32,
    screen: ScreenRect,
    bounds: ScreenRect,
    keep_on_target: bool,
) -> IslandPosition {
    // 自由拖拽允许部分出屏。拔屏或分辨率缩小时，完全离屏的旧坐标必须收回。
    let slot = ScreenRect::new(
        pos.x,
        pos.y,
        pos.x.saturating_add(w),
        pos.y.saturating_add(h),
    );
    let limit = match slot.intersect(screen) {
        // 指定屏幕只约束物理边界，任务栏收起后露出的区域也可拖入。
        Some(_) if keep_on_target => screen,
        Some(_) => return pos,
        None => bounds,
    };
    IslandPosition {
        x: pos.x.clamp(limit.left, (limit.right - w).max(limit.left)),
        y: pos.y.clamp(limit.top, (limit.bottom - h).max(limit.top)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn taskbar_resize_and_restore_keep_default_and_custom_y() {
        for dpi in [96, 120, 144] {
            let mut anchor = Anchor::default();
            let screen = ScreenRect::new(-1920, -100, 0, 980);
            let h = (144 * dpi / 96) as i32;
            let pos = IslandPosition {
                x: -400,
                y: 980 - h,
            };
            for (top, bottom) in [(-100, 980), (-100, 890), (-20, 980), (-100, 980)] {
                let work = ScreenRect::new(-1920, top, 0, bottom);
                let bounds = anchor.bounds("secondary".into(), dpi, work);
                assert_eq!(bounds.bottom - h, pos.y);
                assert_eq!(bounds.top, -100);
                assert_eq!(place_slot(pos, h, h, screen, bounds, true).y, pos.y);
            }
        }
    }

    #[test]
    fn taskbar_preferred_monitor_allows_drag_into_revealed_edges() {
        let screen = ScreenRect::new(-1920, -100, 0, 980);
        for dpi in [96, 120, 144] {
            let h = (144 * dpi / 96) as i32;
            for (initial, y) in [
                (ScreenRect::new(-1920, -100, 0, 920), screen.bottom - h),
                (ScreenRect::new(-1920, -40, 0, 980), screen.top),
            ] {
                let mut anchor = Anchor::default();
                anchor.bounds("secondary".into(), dpi, initial);
                let dragged = IslandPosition { x: -400, y };
                for work in [screen, initial, screen] {
                    let bounds = anchor.bounds("secondary".into(), dpi, work);
                    assert_eq!(place_slot(dragged, h, h, screen, bounds, true), dragged);
                }
                let offscreen = IslandPosition { x: 500, y: 1200 };
                let restored = place_slot(offscreen, h, h, screen, initial, true);
                assert_eq!(
                    (restored.x, restored.y),
                    (initial.right - h, initial.bottom - h)
                );
            }
        }
    }

    #[test]
    fn taskbar_initial_inset_and_display_changes() {
        let mut anchor = Anchor::default();
        let initial = ScreenRect::new(0, 48, 1920, 1080);
        assert_eq!(anchor.bounds("A|1920x1080".into(), 96, initial).top, 48);
        let smaller = ScreenRect::new(0, 0, 1280, 720);
        let bounds = anchor.bounds("A|1280x720".into(), 96, smaller);
        let old = IslandPosition { x: -900, y: 930 };
        let fixed = place_slot(old, 144, 144, smaller, bounds, false);
        assert_eq!((fixed.x, fixed.y), (0, 576));
        let partial = IslandPosition { x: 200, y: -40 };
        assert_eq!(place_slot(partial, 144, 144, smaller, bounds, false).y, -40);
        let scaled = ScreenRect::new(0, 0, 1280, 648);
        assert_eq!(anchor.bounds("A|1280x720".into(), 144, scaled), scaled);
    }
}
