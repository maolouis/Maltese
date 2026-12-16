//! Input primitives shared by a future native window procedure.
#![allow(dead_code)]
use crate::geometry_authority::{Authority, DogSlot, GeometryError, Intent, Rect};

pub fn hit_test(alpha: &[u8], width: u32, height: u32, x: i32, y: i32) -> bool {
    if x < 0 || y < 0 || x as u32 >= width || y as u32 >= height {
        return false;
    }
    let index = (y as usize)
        .checked_mul(width as usize)
        .and_then(|v| v.checked_add(x as usize));
    index.and_then(|i| alpha.get(i)).is_some_and(|a| *a > 24)
}
#[derive(Debug, PartialEq, Eq)]
pub enum Gesture {
    Click,
    DoubleClick,
    RightClick,
    Drag,
}
pub struct Drag {
    epoch: u64,
    start: (i32, i32),
    slot: DogSlot,
}
impl Drag {
    pub fn begin(authority: &Authority, start: (i32, i32)) -> Result<Self, GeometryError> {
        let slot = authority.snapshot()?;
        let epoch = authority.begin(Intent::Drag)?;
        Ok(Self { epoch, start, slot })
    }
    /// Cross-monitor conversion needs the target DPI action box; reject until that is available.
    pub fn finish(
        self,
        authority: &Authority,
        point: (i32, i32),
        monitor_key: String,
        dpi: u32,
    ) -> Result<DogSlot, GeometryError> {
        if dpi != self.slot.dpi || monitor_key != self.slot.monitor_key {
            return Err(GeometryError::InvalidRect);
        }
        let dx = point
            .0
            .checked_sub(self.start.0)
            .ok_or(GeometryError::InvalidRect)?;
        let dy = point
            .1
            .checked_sub(self.start.1)
            .ok_or(GeometryError::InvalidRect)?;
        let r = self.slot.visual_rect;
        let x = r.x.checked_add(dx).ok_or(GeometryError::InvalidRect)?;
        let y = r.y.checked_add(dy).ok_or(GeometryError::InvalidRect)?;
        let mut slot = self.slot;
        slot.epoch = 0;
        slot.visual_rect = Rect::new(x, y, r.width, r.height);
        slot.monitor_key = monitor_key;
        slot.dpi = dpi;
        authority.commit(self.epoch, slot)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn alpha_boundary_and_outside() {
        let a = [0, 24, 25, 255];
        assert!(!hit_test(&a, 2, 2, 0, 0));
        assert!(!hit_test(&a, 2, 2, 1, 0));
        assert!(hit_test(&a, 2, 2, 0, 1));
        assert!(hit_test(&a, 2, 2, 1, 1));
        assert!(!hit_test(&a, 2, 2, -1, 0));
        assert!(!hit_test(&a, 2, 2, 2, 0));
    }
    #[test]
    fn drag_rejects_stale_epoch() {
        let slot = DogSlot::new(Rect::new(50, 60, 100, 100), "m", 96, "idle").unwrap();
        let a = Authority::new(slot);
        let drag = Drag::begin(&a, (0, 0)).unwrap();
        a.begin(Intent::Tuck).unwrap();
        assert!(drag.finish(&a, (10, 10), "m".into(), 96).is_err());
        assert_eq!(a.snapshot().unwrap().visual_rect.x, 50);
    }
}
