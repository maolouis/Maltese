//! 从面板测量到可执行落位的纯决策（T-59 切片 C-1）。
//!
//! 本模块只消费 T-60 切片 A 的 `DogSlot` / `Authority` 快照与 `panel_placement` 的
//! 四向算法，不读窗口、不移动狗、不改 epoch、不写持久化：
//!
//! 1. 测量必须带明确的 epoch、显示器指纹、safe work area 与 DPI；任一与当前权威槽或
//!    当前显示器不一致，整份测量拒绝，不能用旧值落位。
//! 2. 测量中的内容尺寸与 inset 只按测量时的 DPI 换算一次（复用 `PanelMetrics::from_dip`
//!    与 `geometry_authority::dip_to_px`），之后全部是物理像素。
//! 3. 四向任一方向完整容纳时直接返回可执行结果；四向均不足时，用 `max_content_size`
//!    扣除窗口 inset 得到可见视口上限，约束面板滚动尺寸后重新调用 `place` 并再次验证
//!    4–8 DIP（目标 6 DIP）间距。仍无任何方向可放时显式返回 `Unavailable`。
//! 4. 输出只是计算结果；调用方须在真正设置窗口前再次确认 epoch 仍有效。

use super::{
    auto_side, max_content_size, place, GapPolicy, MonitorArea, PanelMetrics, PlacementPlan, Side,
};
use crate::geometry_authority::{Authority, DogSlot, GeometryError, Rect};
use serde::{Deserialize, Serialize};
use std::fmt;

/// 测量发生时的屏幕与代次指纹。`work` 同时覆盖任务栏/停靠区变化与屏位变化。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PanelScreenStamp {
    pub epoch: u64,
    pub monitor_key: String,
    pub work: Rect,
    pub dpi: u32,
}

impl PanelScreenStamp {
    pub fn from_monitor(epoch: u64, monitor: &MonitorArea) -> Self {
        Self {
            epoch,
            monitor_key: monitor.key.clone(),
            work: monitor.work,
            dpi: monitor.dpi,
        }
    }
}

/// 面板上报的原始测量：尺寸与 inset 是 CSS/DIP，带测量时的屏幕指纹。
#[derive(Clone, Debug, PartialEq)]
pub struct PanelMeasurement {
    pub screen: PanelScreenStamp,
    pub content_width_dip: f64,
    pub content_height_dip: f64,
    /// `[left, top, right, bottom]`，与 `PanelMetrics::from_dip` 顺序一致。
    pub insets_dip: [f64; 4],
    pub preferred: Option<Side>,
}

impl PanelMeasurement {
    pub fn new(
        epoch: u64,
        monitor: &MonitorArea,
        content_width_dip: f64,
        content_height_dip: f64,
        insets_dip: [f64; 4],
        preferred: Option<Side>,
    ) -> Self {
        Self {
            screen: PanelScreenStamp::from_monitor(epoch, monitor),
            content_width_dip,
            content_height_dip,
            insets_dip,
            preferred,
        }
    }
}

/// 内容超过可用视口时的滚动约束（全部为物理像素）。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrollConstraint {
    pub viewport_width: u32,
    pub viewport_height: u32,
    pub content_width: u32,
    pub content_height: u32,
    pub max_offset_x: u32,
    pub max_offset_y: u32,
}

impl ScrollConstraint {
    pub fn scrolls_x(&self) -> bool {
        self.max_offset_x > 0
    }

    pub fn scrolls_y(&self) -> bool {
        self.max_offset_y > 0
    }
}

/// 可直接交给窗口层的计算结果。`plan.chosen.rect` 是包含 inset 的窗口矩形，
/// `plan.chosen.content` 是 4–8 DIP 间距约束下的可见内容矩形。
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutablePlacement {
    pub epoch: u64,
    pub monitor_key: String,
    pub dpi: u32,
    pub dog_rect: Rect,
    /// 实际采用的视口尺寸 + 原始 inset（滚动降级时内容尺寸已约束）。
    pub metrics: PanelMetrics,
    /// 仅滚动降级时存在；普通四向放置为 `None`。
    pub scroll: Option<ScrollConstraint>,
    pub plan: PlacementPlan,
}

impl ExecutablePlacement {
    pub fn side(&self) -> Side {
        self.plan.chosen.side
    }

    pub fn window_rect(&self) -> Rect {
        self.plan.chosen.rect
    }

    pub fn content_rect(&self) -> Rect {
        self.plan.chosen.content
    }
}

/// 明确不可放置的原因。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum UnavailableReason {
    /// 四个方向都没有任何正的可见视口可用（贴边、狗过大或 inset 吃光空间）。
    NoUsableSpace,
    /// 尺寸合法，但候选矩形无法通过存在性/间距/工作区不变量复核。
    PlacementValidationFailed,
}

/// 不能放置时的显式结果，仍保留本次验证过的权威槽信息。
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnavailablePlacement {
    pub epoch: u64,
    pub monitor_key: String,
    pub dpi: u32,
    pub dog_rect: Rect,
    pub reason: UnavailableReason,
}

/// 纯逻辑决策结果：要么可执行，要么明确不可用。
#[derive(Clone, Debug, PartialEq)]
pub enum PanelResolution {
    Placed(ExecutablePlacement),
    Unavailable(UnavailablePlacement),
}

/// 测量在进入几何计算前被拒绝的原因。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PanelResolutionError {
    Authority(GeometryError),
    InvalidSlot(GeometryError),
    InvalidCurrentMonitor,
    StaleEpoch { reported: u64, current: u64 },
    StaleScreen { reported: String, current: String },
    StaleWorkArea { reported: Rect, current: Rect },
    StaleDpi { reported: u32, current: u32 },
    InvalidContentSize,
    InvalidInset,
    DimensionsOutOfRange,
}

impl fmt::Display for PanelResolutionError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Authority(error) => write!(formatter, "geometry authority unavailable: {error}"),
            Self::InvalidSlot(error) => write!(formatter, "invalid dog slot: {error}"),
            Self::InvalidCurrentMonitor => write!(formatter, "invalid current monitor"),
            Self::StaleEpoch { reported, current } => {
                write!(
                    formatter,
                    "stale panel epoch {reported} (current {current})"
                )
            }
            Self::StaleScreen { reported, current } => {
                write!(
                    formatter,
                    "stale panel screen {reported} (current {current})"
                )
            }
            Self::StaleWorkArea { reported, current } => {
                write!(
                    formatter,
                    "stale panel work area {reported:?} (current {current:?})"
                )
            }
            Self::StaleDpi { reported, current } => {
                write!(formatter, "stale panel dpi {reported} (current {current})")
            }
            Self::InvalidContentSize => write!(formatter, "invalid panel content size"),
            Self::InvalidInset => write!(formatter, "invalid panel inset"),
            Self::DimensionsOutOfRange => write!(formatter, "panel dimensions out of range"),
        }
    }
}

impl std::error::Error for PanelResolutionError {}

/// 把一次面板测量解成可执行落位或显式不可用。
///
/// 只读取权威槽快照与当前显示器信息；不调用 `begin` / `commit` / `mirror`，因此不会
/// 移动狗，也不会推进 epoch。
pub fn resolve_panel_measurement(
    authority: &Authority,
    current_monitor: &MonitorArea,
    measurement: &PanelMeasurement,
) -> Result<PanelResolution, PanelResolutionError> {
    let slot = authority
        .snapshot()
        .map_err(PanelResolutionError::Authority)?;
    let stats = authority.stats().map_err(PanelResolutionError::Authority)?;
    slot.validate().map_err(PanelResolutionError::InvalidSlot)?;

    let current_epoch = stats.issued_epoch.max(slot.epoch);
    if measurement.screen.epoch != slot.epoch || measurement.screen.epoch != stats.issued_epoch {
        return Err(PanelResolutionError::StaleEpoch {
            reported: measurement.screen.epoch,
            current: current_epoch,
        });
    }

    if !valid_monitor(current_monitor) {
        return Err(PanelResolutionError::InvalidCurrentMonitor);
    }

    if measurement.screen.monitor_key != slot.monitor_key {
        return Err(PanelResolutionError::StaleScreen {
            reported: measurement.screen.monitor_key.clone(),
            current: slot.monitor_key.clone(),
        });
    }
    if current_monitor.key != slot.monitor_key {
        return Err(PanelResolutionError::StaleScreen {
            reported: measurement.screen.monitor_key.clone(),
            current: current_monitor.key.clone(),
        });
    }
    if measurement.screen.work != current_monitor.work {
        return Err(PanelResolutionError::StaleWorkArea {
            reported: measurement.screen.work,
            current: current_monitor.work,
        });
    }
    if measurement.screen.dpi != current_monitor.dpi {
        return Err(PanelResolutionError::StaleDpi {
            reported: measurement.screen.dpi,
            current: current_monitor.dpi,
        });
    }
    if slot.dpi != current_monitor.dpi {
        return Err(PanelResolutionError::StaleDpi {
            reported: slot.dpi,
            current: current_monitor.dpi,
        });
    }

    let metrics = dip_metrics(measurement, current_monitor.dpi)?;
    let dog = slot.visual_rect;
    let preferred = measurement
        .preferred
        .unwrap_or_else(|| auto_side(dog, current_monitor.work));
    let policy = GapPolicy::default();
    let Some(initial) = place(dog, current_monitor, &metrics, preferred, policy) else {
        return Ok(unavailable(
            &slot,
            current_monitor,
            UnavailableReason::PlacementValidationFailed,
        ));
    };

    if !initial.degraded {
        if validate_plan(&slot, current_monitor, &metrics, &initial) {
            return Ok(PanelResolution::Placed(ExecutablePlacement {
                epoch: slot.epoch,
                monitor_key: current_monitor.key.clone(),
                dpi: current_monitor.dpi,
                dog_rect: dog,
                metrics,
                scroll: None,
                plan: initial,
            }));
        }
        return Ok(unavailable(
            &slot,
            current_monitor,
            UnavailableReason::PlacementValidationFailed,
        ));
    }

    // 四向完整内容均不足：按现有候选顺序（overflow → overlap → preferred rank）尝试
    // 约束视口滚动。候选顺序直接复用 `place` 的排序，不在这里另写一套排名。
    let mut had_candidate = false;
    for candidate in &initial.candidates {
        let side = candidate.side;
        let (capacity_width, capacity_height) =
            side_viewport_capacity(dog, current_monitor, initial.gap_px, &metrics, side);
        let viewport_width = metrics.content_width.min(capacity_width);
        let viewport_height = metrics.content_height.min(capacity_height);
        if viewport_width == 0 || viewport_height == 0 {
            continue;
        }
        if viewport_width == metrics.content_width && viewport_height == metrics.content_height {
            continue;
        }
        had_candidate = true;

        let constrained = PanelMetrics {
            content_width: viewport_width,
            content_height: viewport_height,
            ..metrics
        };
        let Some(trial) = place(dog, current_monitor, &constrained, side, policy) else {
            continue;
        };
        if trial.degraded || trial.chosen.side != side {
            continue;
        }
        if !validate_plan(&slot, current_monitor, &constrained, &trial) {
            continue;
        }

        let scroll = ScrollConstraint {
            viewport_width,
            viewport_height,
            content_width: metrics.content_width,
            content_height: metrics.content_height,
            max_offset_x: metrics.content_width - viewport_width,
            max_offset_y: metrics.content_height - viewport_height,
        };
        return Ok(PanelResolution::Placed(ExecutablePlacement {
            epoch: slot.epoch,
            monitor_key: current_monitor.key.clone(),
            dpi: current_monitor.dpi,
            dog_rect: dog,
            metrics: constrained,
            scroll: Some(scroll),
            plan: trial,
        }));
    }

    let reason = if had_candidate {
        UnavailableReason::PlacementValidationFailed
    } else {
        UnavailableReason::NoUsableSpace
    };
    Ok(unavailable(&slot, current_monitor, reason))
}

fn valid_monitor(monitor: &MonitorArea) -> bool {
    !monitor.key.trim().is_empty()
        && monitor.key.len() <= 256
        && (48..=768).contains(&monitor.dpi)
        && Rect::checked(
            monitor.work.x,
            monitor.work.y,
            monitor.work.width,
            monitor.work.height,
        )
        .is_some()
}

fn dip_metrics(
    measurement: &PanelMeasurement,
    dpi: u32,
) -> Result<PanelMetrics, PanelResolutionError> {
    if !measurement.content_width_dip.is_finite()
        || !measurement.content_height_dip.is_finite()
        || measurement.content_width_dip <= 0.0
        || measurement.content_height_dip <= 0.0
    {
        return Err(PanelResolutionError::InvalidContentSize);
    }
    if measurement
        .insets_dip
        .iter()
        .any(|value| !value.is_finite() || *value < 0.0)
    {
        return Err(PanelResolutionError::InvalidInset);
    }
    let metrics = PanelMetrics::from_dip(
        measurement.content_width_dip,
        measurement.content_height_dip,
        measurement.insets_dip,
        dpi,
    )
    .ok_or(PanelResolutionError::DimensionsOutOfRange)?;

    let window_width = metrics
        .content_width
        .checked_add(metrics.inset_left)
        .and_then(|value| value.checked_add(metrics.inset_right))
        .ok_or(PanelResolutionError::DimensionsOutOfRange)?;
    let window_height = metrics
        .content_height
        .checked_add(metrics.inset_top)
        .and_then(|value| value.checked_add(metrics.inset_bottom))
        .ok_or(PanelResolutionError::DimensionsOutOfRange)?;
    if window_width == 0
        || window_height == 0
        || Rect::checked(0, 0, window_width, window_height).is_none()
    {
        return Err(PanelResolutionError::DimensionsOutOfRange);
    }
    Ok(metrics)
}

/// 某方向能容纳的最大可见视口。先复用切片 A 的 `max_content_size` 取几何空地，
/// 再扣除窗口 inset 在工作区中实际占用的位置：
/// - 主轴扣除朝工作区外侧的 inset（右扣右、左扣左、下扣下、上扣上）；
/// - 副轴两侧窗口共用同一轴线，扣除上下或左右两侧 inset 之和。
///
/// 切片 A 的 helper 返回的是贴狗侧可用空地；窗口外框必须完整落在 safe work area，
/// 所以这里必须再扣 inset，否则滚动后的窗口仍会溢出工作区或任务栏。
fn side_viewport_capacity(
    dog: Rect,
    monitor: &MonitorArea,
    gap_px: i32,
    metrics: &PanelMetrics,
    side: Side,
) -> (u32, u32) {
    let (max_width, max_height) = max_content_size(dog, monitor, gap_px, side);
    let inset_x = metrics.inset_left.saturating_add(metrics.inset_right);
    let inset_y = metrics.inset_top.saturating_add(metrics.inset_bottom);
    let work_width = monitor.work.width.saturating_sub(inset_x);
    let work_height = monitor.work.height.saturating_sub(inset_y);
    let (width, height) = match side {
        Side::Right => (
            max_width.saturating_sub(metrics.inset_right),
            max_height.saturating_sub(inset_y),
        ),
        Side::Left => (
            max_width.saturating_sub(metrics.inset_left),
            max_height.saturating_sub(inset_y),
        ),
        Side::Below => (
            max_width.saturating_sub(inset_x),
            max_height.saturating_sub(metrics.inset_bottom),
        ),
        Side::Above => (
            max_width.saturating_sub(inset_x),
            max_height.saturating_sub(metrics.inset_top),
        ),
    };
    (width.min(work_width), height.min(work_height))
}

fn validate_plan(
    slot: &DogSlot,
    monitor: &MonitorArea,
    metrics: &PanelMetrics,
    plan: &PlacementPlan,
) -> bool {
    let policy = GapPolicy::default();
    let Some(expected_gap) = policy.gap_px(monitor.dpi) else {
        return false;
    };
    if plan.degraded || plan.gap_px != expected_gap || plan.candidates.len() != Side::ALL.len() {
        return false;
    }
    let chosen = plan.chosen;
    if !chosen.fits
        || chosen.overflow_px != 0
        || chosen.main_clamped
        || chosen.gap_px != expected_gap
        || !policy.is_conformant(chosen.gap_px, monitor.dpi)
    {
        return false;
    }
    if !monitor.work.contains(&chosen.rect) {
        return false;
    }
    if chosen.content.width != metrics.content_width
        || chosen.content.height != metrics.content_height
    {
        return false;
    }
    if chosen.rect.width != metrics.window_width() || chosen.rect.height != metrics.window_height()
    {
        return false;
    }
    // 窗口矩形必须恰好是内容矩形四边加 inset；任何一边重复计入都会在这里失败。
    if i64::from(chosen.rect.x) + i64::from(metrics.inset_left) != i64::from(chosen.content.x)
        || i64::from(chosen.rect.y) + i64::from(metrics.inset_top) != i64::from(chosen.content.y)
        || chosen.rect.right() != chosen.content.right() + i64::from(metrics.inset_right)
        || chosen.rect.bottom() != chosen.content.bottom() + i64::from(metrics.inset_bottom)
    {
        return false;
    }
    let dog = slot.visual_rect;
    let actual_gap = match chosen.side {
        Side::Right => i64::from(chosen.content.x) - dog.right(),
        Side::Left => i64::from(dog.x) - chosen.content.right(),
        Side::Below => i64::from(chosen.content.y) - dog.bottom(),
        Side::Above => i64::from(dog.y) - chosen.content.bottom(),
    };
    if actual_gap != i64::from(expected_gap) || chosen.content.intersection_area(&dog) != 0 {
        return false;
    }
    true
}

fn unavailable(
    slot: &DogSlot,
    monitor: &MonitorArea,
    reason: UnavailableReason,
) -> PanelResolution {
    PanelResolution::Unavailable(UnavailablePlacement {
        epoch: slot.epoch,
        monitor_key: monitor.key.clone(),
        dpi: monitor.dpi,
        dog_rect: slot.visual_rect,
        reason,
    })
}

#[cfg(test)]
mod tests;
