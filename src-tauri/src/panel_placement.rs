//! 面板四向紧贴的**纯计算**（T-60 切片 A，供 T-59 切片 C 使用）。
//!
//! 输入：狗槽（物理像素）、目标显示器 safe work area（物理像素）、面板可见内容尺寸与
//! 窗口内 inset（物理像素）、首选方向、间距策略。输出：四个方向的候选矩形与排名。
//!
//! 约定：
//!
//! - 主轴（贴狗那一轴）**绝不夹取**：间距就是间距，位置不够就翻边；四向都不够时
//!   返回 `degraded = true`，内容由切片 C 决定滚动或缩小，**绝不挪狗、绝不压狗**。
//! - 副轴（另一轴）以狗中心对齐，再夹进 safe work area（任务栏/负坐标屏都靠这一步）。
//! - inset 一次性计入：窗口原点 = 内容原点 - inset，内容与窗口的差就是阴影/外边距。
//! - 间距只在目标屏 DPI 上换算一次：`gap = round(6 * dpi / 96)`，并夹进 4–8 DIP。
//! - 本模块不移动任何窗口、不读全局状态，纯函数，可单测。

// 冻结给切片 C（T-59 面板与生命周期）的契约面：`max_content_size`、`is_conformant`
// 等切片 A 不调用，只由单测覆盖，故整体允许 dead_code。
#![allow(dead_code)]

pub(crate) mod controller;
mod lifecycle;
mod measurement;

// C-1 先把测量决策面收口在本模块；窗口接线前由独立子模块测试消费。
#[allow(unused_imports)]
pub use measurement::{
    resolve_panel_measurement, ExecutablePlacement, PanelMeasurement, PanelResolution,
    PanelResolutionError, PanelScreenStamp, ScrollConstraint, UnavailablePlacement,
    UnavailableReason,
};

// C-2 面板开合/保活/销毁保护的纯状态机；真实窗口接线留给后续切片。
#[allow(unused_imports)]
pub use lifecycle::{
    CreateCompletion, MeasurementOutcome, MeasurementResult, MeasurementTicket, PanelGeneration,
    PanelLifecycle, PanelLifecycleEffect, PanelLifecycleState, PersistenceState, RetentionReason,
    RetentionState, TtlTicket,
};

use crate::geometry_authority::{
    dip_to_px, px_to_dip, Rect, GAP_MAX_DIP, GAP_MIN_DIP, GAP_TARGET_DIP,
};
use serde::{Deserialize, Serialize};

/// 面板相对狗的方向。`Above`/`Below` 是竖直方向，其余是水平方向。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Side {
    Left,
    Right,
    Above,
    Below,
}

impl Side {
    pub const ALL: [Side; 4] = [Side::Right, Side::Left, Side::Below, Side::Above];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Left => "left",
            Self::Right => "right",
            Self::Above => "above",
            Self::Below => "below",
        }
    }

    /// 前端历史写法（`left/right` + `above/below`）与 `top/bottom` 都接受。
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "left" => Some(Self::Left),
            "right" => Some(Self::Right),
            "above" | "top" => Some(Self::Above),
            "below" | "bottom" => Some(Self::Below),
            _ => None,
        }
    }

    pub fn opposite(self) -> Self {
        match self {
            Self::Left => Self::Right,
            Self::Right => Self::Left,
            Self::Above => Self::Below,
            Self::Below => Self::Above,
        }
    }

    pub fn is_horizontal(self) -> bool {
        matches!(self, Self::Left | Self::Right)
    }

    /// 排名：首选 0、反向 1、两个切向 2/3（顺序固定，保证结果确定）。
    fn rank(self, preferred: Side) -> u8 {
        if self == preferred {
            0
        } else if self == preferred.opposite() {
            1
        } else if self == Side::ALL[2] {
            2
        } else {
            3
        }
    }
}

/// 间距策略。默认 6 DIP 目标，允许 4–8 DIP。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct GapPolicy {
    pub target_dip: f64,
    pub min_dip: f64,
    pub max_dip: f64,
}

impl Default for GapPolicy {
    fn default() -> Self {
        Self {
            target_dip: GAP_TARGET_DIP,
            min_dip: GAP_MIN_DIP,
            max_dip: GAP_MAX_DIP,
        }
    }
}

impl GapPolicy {
    /// 目标屏 DPI 上唯一的物理间距。
    pub fn gap_px(&self, dpi: u32) -> Option<i32> {
        let target = dip_to_px(self.target_dip, dpi)?;
        let min = dip_to_px(self.min_dip, dpi)?;
        // 上限向下取整：宁可窄一点也要留在 8 DIP 内。
        let max = dip_to_px(self.max_dip - 0.001, dpi)?;
        Some(target.clamp(min.min(max), max.max(min)))
    }

    /// 实际间距是否落在允许的 DIP 区间（含端点，容忍 0.01 DIP 舍入）。
    pub fn is_conformant(&self, gap_px: i32, dpi: u32) -> bool {
        if dpi == 0 {
            return false;
        }
        let dip = px_to_dip(gap_px, dpi);
        dip >= self.min_dip - 0.01 && dip <= self.max_dip + 0.01
    }
}

/// 面板可见内容 + 窗口内 inset（全部物理像素）。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PanelMetrics {
    pub content_width: u32,
    pub content_height: u32,
    pub inset_left: u32,
    pub inset_top: u32,
    pub inset_right: u32,
    pub inset_bottom: u32,
}

impl PanelMetrics {
    /// 无 inset（窗口即内容）。
    pub fn new(content_width: u32, content_height: u32) -> Self {
        Self {
            content_width,
            content_height,
            inset_left: 0,
            inset_top: 0,
            inset_right: 0,
            inset_bottom: 0,
        }
    }

    /// 前端上报的是 CSS px：这里统一换算一次，之后全流程都是物理像素。
    pub fn from_dip(
        content_width: f64,
        content_height: f64,
        insets_dip: [f64; 4],
        dpi: u32,
    ) -> Option<Self> {
        let content_width = u32::try_from(dip_to_px(content_width, dpi)?).ok()?;
        let content_height = u32::try_from(dip_to_px(content_height, dpi)?).ok()?;
        if content_width == 0 || content_height == 0 {
            return None;
        }
        let inset = |value: f64| -> Option<u32> {
            let px = dip_to_px(value, dpi)?;
            u32::try_from(px.max(0)).ok()
        };
        Some(Self {
            content_width,
            content_height,
            inset_left: inset(insets_dip[0])?,
            inset_top: inset(insets_dip[1])?,
            inset_right: inset(insets_dip[2])?,
            inset_bottom: inset(insets_dip[3])?,
        })
    }

    pub fn window_width(&self) -> u32 {
        self.content_width
            .saturating_add(self.inset_left)
            .saturating_add(self.inset_right)
    }

    pub fn window_height(&self) -> u32 {
        self.content_height
            .saturating_add(self.inset_top)
            .saturating_add(self.inset_bottom)
    }
}

/// 目标显示器：safe work area（已扣掉固定任务栏）+ DPI。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorArea {
    pub key: String,
    pub work: Rect,
    pub dpi: u32,
}

impl MonitorArea {
    pub fn new(key: impl Into<String>, work: Rect, dpi: u32) -> Option<Self> {
        let valid = work.width > 0 && work.height > 0 && (48..=768).contains(&dpi);
        valid.then_some(Self {
            key: key.into(),
            work,
            dpi,
        })
    }
}

/// 一个候选落位。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Placement {
    pub side: Side,
    /// 窗口矩形（= 内容 + inset）。
    pub rect: Rect,
    /// 内容矩形（真正可见的部分）。
    pub content: Rect,
    /// 狗视觉边到内容边的实际间距（物理像素，主轴）。
    pub gap_px: i32,
    /// 窗口是否完整落在 safe work area 内。
    pub fits: bool,
    /// 超出 safe work area 的最大像素数（`fits=false` 时 > 0）。
    pub overflow_px: u32,
    /// 与狗视觉包围盒的重叠面积（正常路径恒为 0）。
    pub overlap_px: u64,
    /// 主轴是否被破坏（只有降级路径才会是 true，本模块当前不会产生）。
    pub main_clamped: bool,
}

/// 四向候选与选择结果。`candidates` 已排序，`chosen == candidates[0]`。
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlacementPlan {
    pub preferred: Side,
    pub gap_px: i32,
    pub gap_dip: f64,
    /// 四向都不够：切片 C 必须滚动/缩小内容，或让用户选方向。
    pub degraded: bool,
    pub candidates: Vec<Placement>,
    pub chosen: Placement,
}

/// 计算四个方向的候选并排名。输入非法（DPI 0、零尺寸内容、空工作区）返回 None。
pub fn place(
    dog: Rect,
    monitor: &MonitorArea,
    metrics: &PanelMetrics,
    preferred: Side,
    policy: GapPolicy,
) -> Option<PlacementPlan> {
    if monitor.dpi == 0 || monitor.work.width == 0 || monitor.work.height == 0 {
        return None;
    }
    if metrics.content_width == 0 || metrics.content_height == 0 {
        return None;
    }
    let gap_px = policy.gap_px(monitor.dpi)?;
    let mut candidates: Vec<Placement> = Side::ALL
        .iter()
        .filter_map(|side| candidate(*side, dog, monitor, metrics, gap_px))
        .collect();
    if candidates.len() != Side::ALL.len() {
        return None;
    }
    candidates.sort_by_key(|placement| {
        (
            !placement.fits,
            placement.overflow_px,
            placement.overlap_px,
            placement.side.rank(preferred),
        )
    });
    let chosen = *candidates.first()?;
    let degraded = !chosen.fits;
    if degraded {
        eprintln!(
            "PANEL_PLACE_DEGRADED dog=({},{},{}x{}) work=({},{},{}x{}) content={}x{} gap={} chosen={} overflow={}",
            dog.x,
            dog.y,
            dog.width,
            dog.height,
            monitor.work.x,
            monitor.work.y,
            monitor.work.width,
            monitor.work.height,
            metrics.content_width,
            metrics.content_height,
            gap_px,
            chosen.side.as_str(),
            chosen.overflow_px
        );
    }
    Some(PlacementPlan {
        preferred,
        gap_px,
        gap_dip: px_to_dip(gap_px, monitor.dpi),
        degraded,
        candidates,
        chosen,
    })
}

fn candidate(
    side: Side,
    dog: Rect,
    monitor: &MonitorArea,
    metrics: &PanelMetrics,
    gap_px: i32,
) -> Option<Placement> {
    let work = monitor.work;
    let content_w = i64::from(metrics.content_width);
    let content_h = i64::from(metrics.content_height);
    let inset_left = i64::from(metrics.inset_left);
    let inset_top = i64::from(metrics.inset_top);
    let window_w = i64::from(metrics.window_width());
    let window_h = i64::from(metrics.window_height());
    let gap = i64::from(gap_px);

    // 副轴：先以狗中心对齐，再夹进工作区（只夹副轴，主轴保持精确间距）。
    let cross_x = centered_origin(
        i64::from(dog.x),
        i64::from(dog.width),
        window_w,
        i64::from(work.x),
        i64::from(work.width),
    );
    let cross_y = centered_origin(
        i64::from(dog.y),
        i64::from(dog.height),
        window_h,
        i64::from(work.y),
        i64::from(work.height),
    );

    let (window_x, window_y, content_x, content_y) = match side {
        Side::Right => {
            let content_x = dog.right() + gap;
            (content_x - inset_left, cross_y, content_x, cross_y + inset_top)
        }
        Side::Left => {
            let content_x = i64::from(dog.x) - gap - content_w;
            (content_x - inset_left, cross_y, content_x, cross_y + inset_top)
        }
        Side::Below => {
            let content_y = dog.bottom() + gap;
            (cross_x, content_y - inset_top, cross_x + inset_left, content_y)
        }
        Side::Above => {
            let content_y = i64::from(dog.y) - gap - content_h;
            (cross_x, content_y - inset_top, cross_x + inset_left, content_y)
        }
    };

    let rect = Rect::checked(
        i32::try_from(window_x).ok()?,
        i32::try_from(window_y).ok()?,
        u32::try_from(window_w).ok()?,
        u32::try_from(window_h).ok()?,
    )?;
    let content = Rect::checked(
        i32::try_from(content_x).ok()?,
        i32::try_from(content_y).ok()?,
        metrics.content_width,
        metrics.content_height,
    )?;
    let actual_gap = match side {
        Side::Right => content.x as i64 - dog.right(),
        Side::Left => i64::from(dog.x) - content.right(),
        Side::Below => content.y as i64 - dog.bottom(),
        Side::Above => i64::from(dog.y) - content.bottom(),
    };
    Some(Placement {
        side,
        rect,
        content,
        gap_px: i32::try_from(actual_gap).unwrap_or(gap_px),
        fits: work.contains(&rect),
        overflow_px: rect.overflow_beyond(&work),
        overlap_px: rect.intersection_area(&dog),
        main_clamped: false,
    })
}

/// 居中起点 + 夹进工作区；面板比工作区还大时贴工作区起点。
fn centered_origin(start: i64, length: i64, panel: i64, work_start: i64, work_length: i64) -> i64 {
    let centered = start + (length - panel) / 2;
    let max = (work_start + work_length - panel).max(work_start);
    centered.clamp(work_start, max)
}

/// 该方向能容纳的最大可见内容尺寸（物理像素）：给切片 C 做滚动/缩小决策。
pub fn max_content_size(
    dog: Rect,
    monitor: &MonitorArea,
    gap_px: i32,
    side: Side,
) -> (u32, u32) {
    let work = monitor.work;
    let gap = i64::from(gap_px);
    let (main, cross) = match side {
        Side::Right => (
            work.right() - dog.right() - gap,
            i64::from(work.height),
        ),
        Side::Left => (
            i64::from(dog.x) - i64::from(work.x) - gap,
            i64::from(work.height),
        ),
        Side::Below => (
            work.bottom() - dog.bottom() - gap,
            i64::from(work.width),
        ),
        Side::Above => (
            i64::from(dog.y) - i64::from(work.y) - gap,
            i64::from(work.width),
        ),
    };
    let horizontal = side.is_horizontal();
    let clamp = |value: i64| u32::try_from(value.clamp(0, i64::from(u32::MAX))).unwrap_or(0);
    if horizontal {
        (clamp(main), clamp(cross))
    } else {
        (clamp(cross), clamp(main))
    }
}

/// 没有偏好时的默认方向：哪边空地最大就用哪边（平手按 Right→Left→Below→Above）。
pub fn auto_side(dog: Rect, work: Rect) -> Side {
    let spaces = [
        (Side::Right, work.right() - dog.right()),
        (Side::Left, i64::from(dog.x) - i64::from(work.x)),
        (Side::Below, work.bottom() - dog.bottom()),
        (Side::Above, i64::from(dog.y) - i64::from(work.y)),
    ];
    spaces
        .iter()
        .fold((Side::Right, i64::MIN), |best, (side, space)| {
            if *space > best.1 {
                (*side, *space)
            } else {
                best
            }
        })
        .0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dog() -> Rect {
        Rect::new(-900, 400, 100, 100)
    }

    fn monitor(dpi: u32) -> MonitorArea {
        MonitorArea::new(
            "DISPLAY1|1920x1040@-1920,0",
            Rect::new(-1920, 0, 1920, 1040),
            dpi,
        )
        .unwrap()
    }

    fn metrics() -> PanelMetrics {
        PanelMetrics::new(200, 150)
    }

    #[test]
    fn all_four_sides_keep_an_exact_four_to_eight_dip_gap() {
        for dpi in [96, 120, 144, 168, 192, 216, 240, 288] {
            let policy = GapPolicy::default();
            let gap = policy.gap_px(dpi).unwrap();
            assert!(
                policy.is_conformant(gap, dpi),
                "dpi={dpi} gap={gap} 不在 4–8 DIP"
            );
            let plan = place(dog(), &monitor(dpi), &metrics(), Side::Right, policy).unwrap();
            assert_eq!(plan.candidates.len(), 4);
            assert!(!plan.degraded);
            for placement in &plan.candidates {
                assert_eq!(placement.gap_px, gap, "dpi={dpi} side={:?}", placement.side);
                assert!(placement.fits);
                assert_eq!(placement.overlap_px, 0);
                assert!(!placement.main_clamped);
                let dip = px_to_dip(placement.gap_px, dpi);
                assert!((4.0..=8.0).contains(&dip), "dpi={dpi} dip={dip}");
            }
            assert_eq!(plan.chosen.side, Side::Right, "首选方向能放下就用首选");
        }
    }

    #[test]
    fn negative_coordinates_and_insets_are_counted_once() {
        // 副屏原点为负：狗在左屏中部，面板放左边不能跑到 -1920 之外。
        let dog = Rect::new(-1500, 400, 100, 100);
        let monitor = monitor(96);
        let mut metrics = PanelMetrics::new(200, 150);
        metrics.inset_left = 12;
        metrics.inset_top = 20;
        metrics.inset_right = 4;
        metrics.inset_bottom = 6;
        let plan = place(dog, &monitor, &metrics, Side::Left, GapPolicy::default()).unwrap();
        let left = plan
            .candidates
            .iter()
            .find(|placement| placement.side == Side::Left)
            .unwrap();
        assert!(left.fits, "工作区本身含负坐标，必须能放下");
        assert_eq!(left.gap_px, 6);
        // 内容左边 = 狗左边 - 间距 - 内容宽；窗口左边再减去 inset。
        assert_eq!(left.content.x, -1500 - 6 - 200);
        assert_eq!(left.rect.x, left.content.x - 12);
        assert_eq!(left.rect.width, 200 + 12 + 4);
        assert_eq!(left.rect.height, 150 + 20 + 6);
        assert_eq!(left.rect.y, left.content.y - 20);
        assert_eq!(left.rect.y, 362);
    }

    #[test]
    fn preferred_side_flips_when_it_does_not_fit() {
        // 狗贴左边缘：Left 放不下，自动翻到 Right。
        let dog = Rect::new(-1910, 900, 100, 100);
        let plan = place(dog, &monitor(96), &metrics(), Side::Left, GapPolicy::default()).unwrap();
        assert_eq!(plan.chosen.side, Side::Right);
        assert!(plan.chosen.fits);
        assert!(!plan.degraded);

        // 狗贴底边：Below 放不下，翻到 Above。
        let plan = place(dog, &monitor(96), &metrics(), Side::Below, GapPolicy::default()).unwrap();
        assert_eq!(plan.chosen.side, Side::Above);
        assert!(plan.chosen.fits);
    }

    #[test]
    fn no_side_fits_reports_degraded_without_moving_the_dog() {
        let dog = Rect::new(0, 0, 100, 100);
        let tiny = MonitorArea::new("tiny", Rect::new(0, 0, 120, 120), 96).unwrap();
        let plan = place(dog, &tiny, &metrics(), Side::Right, GapPolicy::default()).unwrap();
        assert!(plan.degraded);
        assert!(plan.candidates.iter().all(|placement| !placement.fits));
        // 主轴仍然保持精确间距：降级不等于压狗。
        assert_eq!(plan.chosen.gap_px, 6);
        assert_eq!(plan.chosen.overlap_px, 0);
        assert!(plan.chosen.overflow_px > 0);
        // 降级结果仍然是确定的：同一输入同一输出。
        let again = place(dog, &tiny, &metrics(), Side::Right, GapPolicy::default()).unwrap();
        assert_eq!(again, plan);
    }

    #[test]
    fn cross_axis_is_centered_then_clamped_into_the_work_area() {
        // 狗贴底：面板竖直居中会溢出底部，必须被夹回来，但间距不变。
        let dog = Rect::new(-800, 940, 100, 60);
        let plan = place(dog, &monitor(96), &metrics(), Side::Right, GapPolicy::default()).unwrap();
        let right = plan.chosen;
        assert_eq!(right.side, Side::Right);
        assert_eq!(right.gap_px, 6);
        assert!(right.fits);
        assert_eq!(right.rect.y + right.rect.height as i32, 1040);
    }

    #[test]
    fn invalid_inputs_return_none() {
        let monitor = monitor(96);
        assert!(place(dog(), &monitor, &PanelMetrics::new(0, 10), Side::Right, GapPolicy::default()).is_none());
        assert!(place(dog(), &MonitorArea { key: "x".into(), work: Rect::new(0, 0, 0, 0), dpi: 96 }, &metrics(), Side::Right, GapPolicy::default()).is_none());
        assert!(place(dog(), &MonitorArea { key: "x".into(), work: Rect::new(0, 0, 100, 100), dpi: 0 }, &metrics(), Side::Right, GapPolicy::default()).is_none());
        assert!(MonitorArea::new("x", Rect::new(0, 0, 100, 100), 0).is_none());
        assert!(PanelMetrics::from_dip(0.0, 10.0, [0.0; 4], 96).is_none());
    }

    #[test]
    fn auto_side_prefers_the_roomiest_edge() {
        let work = Rect::new(0, 0, 1920, 1040);
        assert_eq!(auto_side(Rect::new(0, 500, 100, 100), work), Side::Right);
        assert_eq!(auto_side(Rect::new(1820, 500, 100, 100), work), Side::Left);
        assert_eq!(auto_side(Rect::new(900, 0, 100, 100), work), Side::Below);
        assert_eq!(auto_side(Rect::new(900, 940, 100, 100), work), Side::Above);
    }

    #[test]
    fn max_content_size_shrinks_towards_the_edge() {
        let work = monitor(96);
        let dog = Rect::new(-1800, 400, 100, 100);
        let (left_w, left_h) = max_content_size(dog, &work, 6, Side::Left);
        assert_eq!(left_w, (-1800 - (-1920) - 6) as u32);
        assert_eq!(left_h, 1040);
        let (right_w, right_h) = max_content_size(dog, &work, 6, Side::Right);
        assert_eq!(right_w, 1694); // work.right(0) - dog.right(-1700) - 6
        assert_eq!(right_h, 1040);
        // 贴边时上限为 0，而不是负数回绕。
        let (edge_w, _) = max_content_size(Rect::new(-1920, 400, 100, 100), &work, 6, Side::Left);
        assert_eq!(edge_w, 0);
    }

    #[test]
    fn side_parsing_accepts_legacy_aliases() {
        assert_eq!(Side::parse("left"), Some(Side::Left));
        assert_eq!(Side::parse("TOP"), Some(Side::Above));
        assert_eq!(Side::parse("bottom"), Some(Side::Below));
        assert_eq!(Side::parse(" right "), Some(Side::Right));
        assert_eq!(Side::parse("diagonal"), None);
        assert_eq!(Side::Above.opposite(), Side::Below);
        assert_eq!(Side::Left.opposite(), Side::Right);
        assert!(Side::Left.is_horizontal());
        assert!(!Side::Above.is_horizontal());
    }
}
