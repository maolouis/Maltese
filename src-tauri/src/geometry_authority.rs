//! 几何单一真值（T-60 切片 A）。
//!
//! 三件事：
//!
//! 1. **唯一狗槽**：[`DogSlot`] 是屏幕物理像素下「狗可见内容包围盒」的唯一权威表示，
//!    带 `monitor_key` / `dpi` / `epoch` / `action_box_key`。任何路径改狗位置都必须先
//!    [`Authority::begin`] 拿 epoch，再 [`Authority::commit`]；过期 epoch 一律拒绝，
//!    因此「慢测量」或「旧窗口」的异步写永远压不掉新状态。
//! 2. **动作级稳定包围盒**：[`ActionBox`] 用 DIP 描述一个动作相对宠物画布锚点的稳定
//!    包围盒，切片 B 的原生渲染按它算 `visual_rect`，避免每帧 alpha 包围盒抖动。
//! 3. **持久化**：[`GeometryStore`] 原子写 `geometry.json`，epoch 单调，旧 epoch 写不回去。
//!
//! 旧行为保持：本模块同时保留既有的 `GEOM_BEGIN/GEOM_WRITE` 记录函数（`begin` /
//! `commit` / `record`），仅供诊断日志；`MALTESE_GEOM_AUTHORITY=0` 关闭它们的输出。
//!
//! 注意：切片 A **不移动任何窗口**。legacy 路径的 `set_position` 仍留在 `lib.rs`，
//! 但它们前后必须走 [`Authority::observe`] / [`Authority::mirror`]，见契约文档
//! `docs/t60-slice-a-contracts.md`。

// 本模块是冻结给切片 B（原生渲染与输入）使用的契约面：`Intent::Drag/Tuck/Wander`、
// `ActionBoxTable`、`max_content_size` 等切片 A 自己还不会调用，只为契约与单测存在。
// 打开 `tauri dev` 时若不加这行，这些「暂时没人调」的公开 API 会被报成 dead_code。
#![allow(dead_code)]

use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fmt,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex, MutexGuard,
    },
};

/// 面板与狗之间的目标间距（DIP）；实际换算见 `panel_placement::GapPolicy`。
pub const GAP_TARGET_DIP: f64 = 6.0;
/// 允许的间距下限（DIP）。
pub const GAP_MIN_DIP: f64 = 4.0;
/// 允许的间距上限（DIP）。
pub const GAP_MAX_DIP: f64 = 8.0;
/// 狗槽允许的最小边（物理像素）：再小就不可能是可见狗，视为无效测量。
pub const MIN_SLOT_EDGE: u32 = 8;
/// 狗槽允许的最大边（物理像素）。
pub const MAX_SLOT_EDGE: u32 = 16_384;
/// 坐标哨兵上限（物理像素）：Windows 最小化会用 -32000 之类的哨兵值。
pub const MAX_ABS_COORD: i32 = 10_000_000;
/// 持久化文件名（位于 `<data_root>/state/`）。
pub const GEOMETRY_FILE: &str = "geometry.json";
const GEOMETRY_SCHEMA: u32 = 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl Rect {
    pub const fn new(x: i32, y: i32, width: u32, height: u32) -> Self {
        Self {
            x,
            y,
            width,
            height,
        }
    }

    /// 只接受「有意义」的矩形：非零宽高、坐标不是哨兵值。
    pub fn checked(x: i32, y: i32, width: u32, height: u32) -> Option<Self> {
        if width == 0 || height == 0 || x.abs() > MAX_ABS_COORD || y.abs() > MAX_ABS_COORD {
            return None;
        }
        Some(Self::new(x, y, width, height))
    }

    pub fn right(&self) -> i64 {
        i64::from(self.x) + i64::from(self.width)
    }

    pub fn bottom(&self) -> i64 {
        i64::from(self.y) + i64::from(self.height)
    }

    /// 中心点（物理像素，允许负坐标）。
    pub fn center(&self) -> (i64, i64) {
        (
            i64::from(self.x) + i64::from(self.width) / 2,
            i64::from(self.y) + i64::from(self.height) / 2,
        )
    }

    /// `other` 是否完整落在 `self` 内（含边界）。
    pub fn contains(&self, other: &Rect) -> bool {
        other.x >= self.x
            && other.y >= self.y
            && other.right() <= self.right()
            && other.bottom() <= self.bottom()
    }

    /// 两个矩形的交集面积（u64 避免 4K 双屏撑爆 u32）。
    pub fn intersection_area(&self, other: &Rect) -> u64 {
        let left = i64::from(self.x).max(i64::from(other.x));
        let top = i64::from(self.y).max(i64::from(other.y));
        let right = self.right().min(other.right());
        let bottom = self.bottom().min(other.bottom());
        let width = (right - left).max(0) as u64;
        let height = (bottom - top).max(0) as u64;
        width * height
    }

    /// 超出 `outer` 四边的最大像素数；完全在内为 0。
    pub fn overflow_beyond(&self, outer: &Rect) -> u32 {
        let dx = (i64::from(outer.x) - i64::from(self.x))
            .max(self.right() - outer.right())
            .max(0);
        let dy = (i64::from(outer.y) - i64::from(self.y))
            .max(self.bottom() - outer.bottom())
            .max(0);
        u32::try_from(dx.max(dy)).unwrap_or(u32::MAX)
    }

    /// 只夹原点，尺寸不变（面板的副轴对齐就是这么做的）。
    pub fn clamped_origin_into(&self, outer: &Rect) -> (i32, i32) {
        let max_x = (outer.right() - i64::from(self.width)).max(i64::from(outer.x));
        let max_y = (outer.bottom() - i64::from(self.height)).max(i64::from(outer.y));
        let x = i64::from(self.x).clamp(i64::from(outer.x), max_x);
        let y = i64::from(self.y).clamp(i64::from(outer.y), max_y);
        (
            i32::try_from(x).unwrap_or(self.x),
            i32::try_from(y).unwrap_or(self.y),
        )
    }

    /// 完整夹进 `outer`（主副轴都夹）：只给降级路径用，会破坏间距。
    pub fn clamped_into(&self, outer: &Rect) -> Rect {
        let (x, y) = self.clamped_origin_into(outer);
        Rect::new(x, y, self.width, self.height)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GeometryError {
    /// 上报的 epoch 不是当前挂起的那一个（被更新的意图抢先了）。
    StaleEpoch { reported: u64, current: u64 },
    /// epoch 不比已提交的 epoch 大，写了就是倒退。
    EpochNotAdvancing { reported: u64, committed: u64 },
    /// 调用方自己塞了 epoch，但和 intent epoch 不一致。
    EpochMismatch { reported: u64, expected: u64 },
    EpochExhausted,
    InvalidDpi(u32),
    InvalidRect,
    EmptyMonitorKey,
    EmptyActionKey,
    KeyTooLong,
    Poisoned,
}

impl fmt::Display for GeometryError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::StaleEpoch { reported, current } => {
                write!(formatter, "stale epoch {reported} (pending {current})")
            }
            Self::EpochNotAdvancing { reported, committed } => {
                write!(formatter, "epoch {reported} does not advance {committed}")
            }
            Self::EpochMismatch { reported, expected } => {
                write!(formatter, "epoch {reported} != intent epoch {expected}")
            }
            Self::EpochExhausted => write!(formatter, "epoch space exhausted"),
            Self::InvalidDpi(dpi) => write!(formatter, "invalid dpi {dpi}"),
            Self::InvalidRect => write!(formatter, "invalid rect"),
            Self::EmptyMonitorKey => write!(formatter, "empty monitor key"),
            Self::EmptyActionKey => write!(formatter, "empty action box key"),
            Self::KeyTooLong => write!(formatter, "key too long"),
            Self::Poisoned => write!(formatter, "geometry authority poisoned"),
        }
    }
}

/// 谁在改狗槽。`PanelChange` 是 legacy 面板测量纠偏，切片 C 之后不再由前端发起。
/// `Action` 是 T-60 B-8 新增的动作包围盒切换（保持画布锚点不变，只改 action_box_key）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Intent {
    Drag,
    Tuck,
    Wander,
    MonitorOrDpiChange,
    PanelChange,
    Action,
}

impl Intent {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Drag => "drag",
            Self::Tuck => "tuck",
            Self::Wander => "wander",
            Self::MonitorOrDpiChange => "monitorOrDpiChange",
            Self::PanelChange => "panelChange",
            Self::Action => "action",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim() {
            "drag" => Some(Self::Drag),
            "tuck" => Some(Self::Tuck),
            "wander" => Some(Self::Wander),
            "monitorOrDpiChange" | "monitor-or-dpi-change" => Some(Self::MonitorOrDpiChange),
            "panelChange" | "panel-change" => Some(Self::PanelChange),
            "action" | "action-box" => Some(Self::Action),
            _ => None,
        }
    }
}

/// 唯一权威狗槽：屏幕物理像素、目标显示器、缩放与代次。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DogSlot {
    /// 狗可见内容的包围盒（物理像素，含负坐标屏）。
    pub visual_rect: Rect,
    /// 目标显示器指纹（与 `list_monitors` 的 `key` 一致：`name|WxH@x,y`）。
    pub monitor_key: String,
    /// 该显示器 DPI（96 = 100%）。
    pub dpi: u32,
    /// 代次：单调递增，过期代次的写入/测量一律拒绝。
    pub epoch: u64,
    /// 动作级稳定包围盒的键，例如 `idle` / `idle:blink` / `shared:carry`。
    pub action_box_key: String,
}

impl DogSlot {
    pub fn new(
        visual_rect: Rect,
        monitor_key: impl Into<String>,
        dpi: u32,
        action_box_key: impl Into<String>,
    ) -> Result<Self, GeometryError> {
        let slot = Self {
            visual_rect,
            monitor_key: monitor_key.into(),
            dpi,
            epoch: 0,
            action_box_key: action_box_key.into(),
        };
        slot.validate()?;
        Ok(slot)
    }

    pub fn validate(&self) -> Result<(), GeometryError> {
        if !(48..=768).contains(&self.dpi) {
            return Err(GeometryError::InvalidDpi(self.dpi));
        }
        let rect = &self.visual_rect;
        if rect.width < MIN_SLOT_EDGE
            || rect.height < MIN_SLOT_EDGE
            || rect.width > MAX_SLOT_EDGE
            || rect.height > MAX_SLOT_EDGE
            || rect.x.abs() > MAX_ABS_COORD
            || rect.y.abs() > MAX_ABS_COORD
        {
            return Err(GeometryError::InvalidRect);
        }
        if self.monitor_key.trim().is_empty() {
            return Err(GeometryError::EmptyMonitorKey);
        }
        if self.monitor_key.len() > 256 || self.action_box_key.len() > 128 {
            return Err(GeometryError::KeyTooLong);
        }
        if !is_valid_action_key(&self.action_box_key) {
            return Err(GeometryError::EmptyActionKey);
        }
        Ok(())
    }
}

/// 动作键只允许 `a-z 0-9 _ - :`，且不能为空、不能以分隔符开头/结尾。
pub fn is_valid_action_key(key: &str) -> bool {
    let trimmed = key.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return false;
    }
    if trimmed.starts_with(':') || trimmed.ends_with(':') || trimmed.contains("::") {
        return false;
    }
    trimmed
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || matches!(character, '_' | '-' | ':'))
}

/// 测量样本的 epoch 判定结果。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", tag = "state")]
pub enum Observe {
    /// 带 epoch 且与当前已提交代次一致：可以采信。
    Accepted { epoch: u64 },
    /// 没带 epoch（旧前端 / 旧窗口）：兼容接受，但打日志。
    Unstamped { epoch: u64 },
    /// 过期或超前：必须丢弃，绝不能用来移动窗口。
    Stale { reported: u64, current: u64 },
}

impl Observe {
    pub fn is_accepted(self) -> bool {
        !matches!(self, Self::Stale { .. })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorityStats {
    pub slot_epoch: u64,
    pub issued_epoch: u64,
    pub commits: u64,
    pub rejected: u64,
    pub dirty: bool,
}

struct Inner {
    issued: u64,
    slot: DogSlot,
    dirty: bool,
    commits: u64,
    rejected: u64,
}

/// 唯一写入口。一个 mutex 同时保护「挂起 epoch」与「已提交狗槽」，
/// 因此判定与提交之间不存在窗口期。
pub struct Authority {
    inner: Mutex<Inner>,
}

impl Authority {
    pub fn new(slot: DogSlot) -> Self {
        let epoch = slot.epoch;
        Self {
            inner: Mutex::new(Inner {
                issued: epoch,
                slot,
                dirty: false,
                commits: 0,
                rejected: 0,
            }),
        }
    }

    fn lock(&self) -> Result<MutexGuard<'_, Inner>, GeometryError> {
        self.inner.lock().map_err(|_| GeometryError::Poisoned)
    }

    /// 开始一次改狗槽的意图：分配新的 epoch，之前所有挂起/在飞的测量立刻失效。
    pub fn begin(&self, intent: Intent) -> Result<u64, GeometryError> {
        let mut inner = self.lock()?;
        let base = inner.issued.max(inner.slot.epoch);
        let epoch = base.checked_add(1).ok_or(GeometryError::EpochExhausted)?;
        inner.issued = epoch;
        eprintln!(
            "GEOM_INTENT_BEGIN intent={} epoch={epoch} slot_epoch={}",
            intent.as_str(),
            inner.slot.epoch
        );
        Ok(epoch)
    }

    /// 提交一次意图。`epoch` 必须是最近一次 [`Self::begin`] 的返回值，否则拒绝。
    pub fn commit(&self, epoch: u64, next: DogSlot) -> Result<DogSlot, GeometryError> {
        let mut inner = self.lock()?;
        if epoch != inner.issued {
            inner.rejected += 1;
            return Err(GeometryError::StaleEpoch {
                reported: epoch,
                current: inner.issued,
            });
        }
        if epoch <= inner.slot.epoch {
            inner.rejected += 1;
            return Err(GeometryError::EpochNotAdvancing {
                reported: epoch,
                committed: inner.slot.epoch,
            });
        }
        if next.epoch != 0 && next.epoch != epoch {
            inner.rejected += 1;
            return Err(GeometryError::EpochMismatch {
                reported: next.epoch,
                expected: epoch,
            });
        }
        if let Err(error) = next.validate() {
            inner.rejected += 1;
            return Err(error);
        }
        let committed = DogSlot { epoch, ..next };
        inner.slot = committed.clone();
        inner.dirty = true;
        inner.commits += 1;
        eprintln!(
            "GEOM_SLOT_COMMIT epoch={epoch} rect=({},{},{}x{}) monitor={} dpi={} action={}",
            committed.visual_rect.x,
            committed.visual_rect.y,
            committed.visual_rect.width,
            committed.visual_rect.height,
            committed.monitor_key,
            committed.dpi,
            committed.action_box_key
        );
        Ok(committed)
    }

    /// Settle a cancelled intent without replacing a newer committed geometry.
    pub fn cancel(&self, epoch: u64) -> Result<(), GeometryError> {
        let mut inner = self.lock()?;
        if inner.issued == epoch && inner.slot.epoch < epoch {
            inner.slot.epoch = epoch;
            inner.dirty = true;
            inner.commits += 1;
        }
        Ok(())
    }

    /// 采信一段测量：只有代次与当前已提交狗槽一致才返回 accepted。
    pub fn observe(&self, reported: Option<u64>) -> Result<Observe, GeometryError> {
        let inner = self.lock()?;
        let current = inner.slot.epoch;
        Ok(match reported {
            None => {
                eprintln!("GEOM_MEASURE_UNSTAMPED current={current}");
                Observe::Unstamped { epoch: current }
            }
            Some(epoch) if epoch == current => Observe::Accepted { epoch },
            Some(epoch) => {
                eprintln!("GEOM_MEASURE_STALE reported={epoch} current={current}");
                Observe::Stale {
                    reported: epoch,
                    current,
                }
            }
        })
    }

    /// 把「实际观察到的窗口/狗矩形」镜像进权威槽（legacy 兼容路径）。
    /// 只在真的变了的时候推进 epoch；不做任何窗口移动。
    pub fn mirror(&self, rect: Rect, monitor_key: &str, dpi: u32) -> bool {
        let Ok(mut inner) = self.lock() else {
            return false;
        };
        let unchanged = inner.slot.visual_rect == rect
            && inner.slot.monitor_key == monitor_key
            && inner.slot.dpi == dpi;
        if unchanged {
            return false;
        }
        let candidate = DogSlot {
            visual_rect: rect,
            monitor_key: monitor_key.to_string(),
            dpi,
            epoch: 0,
            action_box_key: inner.slot.action_box_key.clone(),
        };
        if candidate.validate().is_err() {
            eprintln!("GEOM_MIRROR_REJECT rect=({},{},{}x{}) dpi={dpi}", rect.x, rect.y, rect.width, rect.height);
            return false;
        }
        let Some(epoch) = inner.issued.max(inner.slot.epoch).checked_add(1) else {
            return false;
        };
        inner.issued = epoch;
        inner.slot = DogSlot { epoch, ..candidate };
        inner.dirty = true;
        eprintln!(
            "GEOM_MIRROR epoch={epoch} rect=({},{},{}x{}) monitor={monitor_key} dpi={dpi}",
            rect.x, rect.y, rect.width, rect.height
        );
        true
    }

    pub fn snapshot(&self) -> Result<DogSlot, GeometryError> {
        self.lock().map(|inner| inner.slot.clone())
    }

    pub fn stats(&self) -> Result<AuthorityStats, GeometryError> {
        let inner = self.lock()?;
        Ok(AuthorityStats {
            slot_epoch: inner.slot.epoch,
            issued_epoch: inner.issued,
            commits: inner.commits,
            rejected: inner.rejected,
            dirty: inner.dirty,
        })
    }

    pub fn is_dirty(&self) -> bool {
        self.lock().map(|inner| inner.dirty).unwrap_or(false)
    }

    /// 已落盘：调用方在成功写盘后清脏标记。
    pub fn mark_clean(&self) {
        if let Ok(mut inner) = self.lock() {
            inner.dirty = false;
        }
    }

    /// A newer commit may arrive while the previous snapshot is being written.
    pub fn mark_clean_if_epoch(&self, saved_epoch: u64) -> bool {
        if let Ok(mut inner) = self.lock() {
            if inner.slot.epoch == saved_epoch {
                inner.dirty = false;
                return true;
            }
        }
        false
    }
}

/// DIP → 物理像素，四舍五入（远离零），全库只允许这一处换算。
pub fn dip_to_px(value: f64, dpi: u32) -> Option<i32> {
    if dpi == 0 || !value.is_finite() || value.abs() > 1.0e6 {
        return None;
    }
    let scaled = value * f64::from(dpi) / 96.0;
    let rounded = if scaled >= 0.0 {
        (scaled + 0.5).floor()
    } else {
        (scaled - 0.5).ceil()
    };
    i32::try_from(rounded as i64).ok()
}

pub fn px_to_dip(value: i32, dpi: u32) -> f64 {
    if dpi == 0 {
        return 0.0;
    }
    f64::from(value) * 96.0 / f64::from(dpi)
}

/// 动作级稳定包围盒：相对于宠物画布锚点（左上角 = 0,0）的 DIP 坐标。
/// DIP 允许负值（动作有向左上探出的部分），由渲染层保证画布锚点不变。
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionBox {
    pub left: f64,
    pub top: f64,
    pub width: f64,
    pub height: f64,
}

impl ActionBox {
    pub fn new(left: f64, top: f64, width: f64, height: f64) -> Option<Self> {
        let finite = [left, top, width, height]
            .iter()
            .all(|value| value.is_finite() && value.abs() <= 1.0e6);
        (finite && width > 0.0 && height > 0.0).then_some(Self {
            left,
            top,
            width,
            height,
        })
    }

    /// 覆盖整块画布（兜底包围盒）。
    pub fn full_canvas(width: f64, height: f64) -> Option<Self> {
        Self::new(0.0, 0.0, width, height)
    }

    /// 相对画布锚点的物理矩形。
    pub fn to_rect(self, canvas_origin: (i32, i32), dpi: u32) -> Option<Rect> {
        let left = dip_to_px(self.left, dpi)?;
        let top = dip_to_px(self.top, dpi)?;
        let width = dip_to_px(self.width, dpi)?;
        let height = dip_to_px(self.height, dpi)?;
        Rect::checked(
            canvas_origin.0.checked_add(left)?,
            canvas_origin.1.checked_add(top)?,
            u32::try_from(width).ok()?,
            u32::try_from(height).ok()?,
        )
    }
}

/// 动作键 → 稳定包围盒，带回退链：精确 → 去掉 `:xxx` 的基础动作 → `idle` → 默认。
pub struct ActionBoxTable {
    boxes: BTreeMap<String, ActionBox>,
    default: ActionBox,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ResolvedAction {
    pub key: &'static str,
    pub action: ActionBox,
    /// 是否走了回退（说明素材还没有这个动作的包围盒）。
    pub fallback: bool,
}

impl ActionBoxTable {
    pub fn new(default: ActionBox) -> Self {
        Self {
            boxes: BTreeMap::new(),
            default,
        }
    }

    /// 插入一个动作包围盒；非法键或非法盒子返回 false（不打断启动）。
    pub fn insert(&mut self, key: &str, action: ActionBox) -> bool {
        if !is_valid_action_key(key) {
            return false;
        }
        self.boxes.insert(key.trim().to_string(), action);
        true
    }

    /// 解析动作键。`key` 非法时用 `idle`/默认，保证永远有可用包围盒。
    pub fn resolve(&self, key: &str) -> ResolvedAction {
        let key = key.trim();
        if let Some(action) = self.boxes.get(key) {
            return ResolvedAction {
                key: "exact",
                action: *action,
                fallback: false,
            };
        }
        if let Some(base) = key.split(':').next() {
            if let Some(action) = self.boxes.get(base) {
                return ResolvedAction {
                    key: "base",
                    action: *action,
                    fallback: true,
                };
            }
        }
        if let Some(action) = self.boxes.get("idle") {
            return ResolvedAction {
                key: "idle",
                action: *action,
                fallback: true,
            };
        }
        ResolvedAction {
            key: "default",
            action: self.default,
            fallback: true,
        }
    }

    /// 片段 B 的入口：画布 + DPI + 动作键 → 稳定 `visual_rect`。
    pub fn visual_rect(&self, canvas: Rect, dpi: u32, key: &str) -> Option<Rect> {
        let resolved = self.resolve(key);
        resolved
            .action
            .to_rect((canvas.x, canvas.y), dpi)
            .or_else(|| self.default.to_rect((canvas.x, canvas.y), dpi))
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredGeometry {
    schema_version: u32,
    slot: DogSlot,
    saved_at: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredSlot {
    pub slot: DogSlot,
    pub saved_at: u64,
}

/// 狗槽持久化：原子写 + epoch 单调（旧 epoch 写不回去）。
pub struct GeometryStore {
    path: PathBuf,
}

impl GeometryStore {
    pub fn new(path: PathBuf) -> Self {
        Self { path }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn load(&self) -> Result<Option<StoredSlot>, String> {
        let bytes = match std::fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(format!("read geometry {}: {error}", self.path.display())),
        };
        let value: serde_json::Value = match serde_json::from_slice(&bytes) {
            Ok(value) => value,
            Err(error) => {
                let backup = crate::state_store::quarantine(&self.path, "corrupt")?;
                eprintln!(
                    "GEOMETRY_CORRUPT path={} reason={error} backup={}",
                    self.path.display(),
                    backup.display()
                );
                return Ok(None);
            }
        };
        match value.get("schemaVersion").and_then(|value| value.as_u64()) {
            Some(version) if version == u64::from(GEOMETRY_SCHEMA) => {}
            Some(version) => {
                return Err(format!(
                    "unsupported geometry schema {version} at {}",
                    self.path.display()
                ))
            }
            None => {
                let backup = crate::state_store::quarantine(&self.path, "corrupt")?;
                eprintln!(
                    "GEOMETRY_CORRUPT path={} reason=missing-schema backup={}",
                    self.path.display(),
                    backup.display()
                );
                return Ok(None);
            }
        }
        let stored: StoredGeometry = match serde_json::from_value(value) {
            Ok(stored) => stored,
            Err(error) => {
                let backup = crate::state_store::quarantine(&self.path, "corrupt")?;
                eprintln!(
                    "GEOMETRY_CORRUPT path={} reason={error} backup={}",
                    self.path.display(),
                    backup.display()
                );
                return Ok(None);
            }
        };
        if stored.slot.validate().is_err() {
            let backup = crate::state_store::quarantine(&self.path, "invalid")?;
            eprintln!(
                "GEOMETRY_INVALID path={} backup={}",
                self.path.display(),
                backup.display()
            );
            return Ok(None);
        }
        Ok(Some(StoredSlot {
            slot: stored.slot,
            saved_at: stored.saved_at,
        }))
    }

    /// 只允许 epoch 前进：旧 epoch 的写入被拒绝（防回滚）。
    pub fn save(&self, slot: &DogSlot) -> Result<(), String> {
        slot.validate()
            .map_err(|error| format!("invalid slot: {error}"))?;
        if let Some(existing) = self.load()? {
            if existing.slot.epoch > slot.epoch {
                return Err(format!(
                    "stale geometry epoch {} < {}",
                    slot.epoch, existing.slot.epoch
                ));
            }
        }
        let stored = StoredGeometry {
            schema_version: GEOMETRY_SCHEMA,
            slot: slot.clone(),
            saved_at: now_unix_millis(),
        };
        let bytes = serde_json::to_vec_pretty(&stored)
            .map_err(|error| format!("encode geometry: {error}"))?;
        crate::state_store::write_atomic(&self.path, &bytes)
    }
}

fn now_unix_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis().min(u128::from(u64::MAX)) as u64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// 旧诊断日志（行为不变，只记录）。`MALTESE_GEOM_AUTHORITY=0` 关闭输出。
// ---------------------------------------------------------------------------

static EPOCH: AtomicU64 = AtomicU64::new(0);

fn enabled() -> bool {
    !matches!(std::env::var("MALTESE_GEOM_AUTHORITY").as_deref(), Ok("0"))
}

/// 一次几何写入开始：分配 epoch。返回 0 表示记录被关闭。
pub fn begin(source: &str) -> u64 {
    if !enabled() {
        return 0;
    }
    let epoch = EPOCH.fetch_add(1, Ordering::SeqCst) + 1;
    eprintln!("GEOM_BEGIN source={source} epoch={epoch}");
    epoch
}

/// 一次几何写入落定。
pub fn commit(source: &str, epoch: u64, before: Option<Rect>, after: Option<Rect>) {
    if epoch == 0 {
        return;
    }
    eprintln!("GEOM_WRITE source={source} epoch={epoch} before={before:?} after={after:?}");
}

/// 一步式记录（begin + commit）。
pub fn record(source: &str, before: Option<Rect>, after: Option<Rect>) {
    let epoch = begin(source);
    commit(source, epoch, before, after);
}

pub fn rect(x: i32, y: i32, width: u32, height: u32) -> Rect {
    Rect::new(x, y, width, height)
}

pub fn window_rect(window: &tauri::WebviewWindow) -> Option<Rect> {
    let position = window.outer_position().ok()?;
    let size = window.outer_size().ok()?;
    Some(Rect::new(position.x, position.y, size.width, size.height))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn slot() -> DogSlot {
        DogSlot::new(Rect::new(-50, 40, 100, 100), "DISPLAY1|1920x1080@-1920,0", 96, "idle").unwrap()
    }

    #[test]
    fn newer_intent_rejects_slow_or_replayed_writes() {
        let initial = slot();
        let authority = Authority::new(initial.clone());
        let old = authority.begin(Intent::Drag).unwrap();
        let new = authority.begin(Intent::MonitorOrDpiChange).unwrap();
        assert!(new > old);
        assert_eq!(
            authority.commit(old, initial.clone()),
            Err(GeometryError::StaleEpoch {
                reported: old,
                current: new
            })
        );
        let mut moved = initial.clone();
        moved.dpi = 144;
        assert!(authority.commit(new, moved).unwrap().epoch == new);
        // 同一个 epoch 不能用第二次。
        assert!(authority.commit(new, initial.clone()).is_err());
        assert_eq!(authority.snapshot().unwrap().dpi, 144);
        assert_eq!(authority.stats().unwrap().rejected, 2);
    }

    #[test]
    fn commit_validates_inputs_without_consuming_the_intent() {
        let authority = Authority::new(slot());
        let epoch = authority.begin(Intent::Drag).unwrap();
        let mut bad = slot();
        bad.dpi = 0;
        assert_eq!(authority.commit(epoch, bad), Err(GeometryError::InvalidDpi(0)));
        let mut bad = slot();
        bad.action_box_key = String::new();
        assert_eq!(authority.commit(epoch, bad), Err(GeometryError::EmptyActionKey));
        let mut bad = slot();
        bad.epoch = epoch + 7;
        assert!(matches!(
            authority.commit(epoch, bad),
            Err(GeometryError::EpochMismatch { .. })
        ));
        // 修好之后同一个 epoch 仍可提交（调用方不用重新 begin）。
        let mut good = slot();
        good.epoch = 0;
        assert!(authority.commit(epoch, good).is_ok());
    }

    #[test]
    fn stale_measurements_are_rejected_and_mirror_advances_the_epoch() {
        let authority = Authority::new(slot());
        let base = authority.snapshot().unwrap().epoch;
        assert_eq!(
            authority.observe(Some(base)).unwrap(),
            Observe::Accepted { epoch: base }
        );
        assert!(matches!(
            authority.observe(None).unwrap(),
            Observe::Unstamped { .. }
        ));
        // 窗口被拖走 3px：镜像推进 epoch，旧样本立即过期。
        assert!(authority.mirror(Rect::new(-47, 40, 100, 100), "DISPLAY1|1920x1080@-1920,0", 96));
        let moved_epoch = authority.snapshot().unwrap().epoch;
        assert!(moved_epoch > base);
        assert_eq!(
            authority.observe(Some(base)).unwrap(),
            Observe::Stale {
                reported: base,
                current: moved_epoch
            }
        );
        assert!(matches!(
            authority.observe(Some(moved_epoch + 5)).unwrap(),
            Observe::Stale { .. }
        ));
        // 同一矩形重复镜像不再推进 epoch。
        assert!(!authority.mirror(Rect::new(-47, 40, 100, 100), "DISPLAY1|1920x1080@-1920,0", 96));
        assert_eq!(authority.snapshot().unwrap().epoch, moved_epoch);
    }

    #[test]
    fn mirror_keeps_action_key_and_rejects_sentinel_rects() {
        let authority = Authority::new(slot());
        assert!(!authority.mirror(Rect::new(-32000, -32000, 0, 0), "m", 96));
        assert!(authority.mirror(Rect::new(10, 10, 120, 120), "m", 144));
        let snapshot = authority.snapshot().unwrap();
        assert_eq!(snapshot.action_box_key, "idle");
        assert_eq!(snapshot.dpi, 144);
        assert!(authority.is_dirty());
        authority.mark_clean();
        assert!(!authority.is_dirty());
    }

    #[test]
    fn completing_an_old_save_does_not_clear_a_new_commit() {
        let authority = Authority::new(slot());
        assert!(authority.mirror(Rect::new(10, 10, 120, 120), "m", 96));
        let saved_epoch = authority.snapshot().unwrap().epoch;
        assert!(authority.mirror(Rect::new(20, 20, 120, 120), "m", 96));
        assert!(!authority.mark_clean_if_epoch(saved_epoch));
        assert!(authority.is_dirty());
        assert!(authority.mark_clean_if_epoch(authority.snapshot().unwrap().epoch));
        assert!(!authority.is_dirty());
    }

    #[test]
    fn dip_conversion_is_single_sourced_and_handles_negatives() {
        assert_eq!(dip_to_px(6.0, 96), Some(6));
        assert_eq!(dip_to_px(6.0, 120), Some(8));
        assert_eq!(dip_to_px(6.0, 144), Some(9));
        assert_eq!(dip_to_px(6.0, 168), Some(11));
        assert_eq!(dip_to_px(-3.4, 96), Some(-3));
        assert_eq!(dip_to_px(-3.5, 96), Some(-4));
        assert_eq!(dip_to_px(1.0, 0), None);
        assert_eq!(dip_to_px(f64::NAN, 96), None);
        assert!((px_to_dip(9, 144) - 6.0).abs() < 1e-9);
    }

    #[test]
    fn action_boxes_support_negative_offsets_and_fallback_chain() {
        let mut table = ActionBoxTable::new(ActionBox::full_canvas(128.0, 128.0).unwrap());
        assert!(table.insert("idle", ActionBox::new(-2.0, 0.0, 120.0, 118.0).unwrap()));
        assert!(table.insert("carry", ActionBox::new(0.0, 4.0, 128.0, 124.0).unwrap()));
        assert!(!table.insert("", ActionBox::full_canvas(10.0, 10.0).unwrap()));
        assert!(!table.insert("bad key!", ActionBox::full_canvas(10.0, 10.0).unwrap()));

        let canvas = Rect::new(1000, 200, 128, 128);
        assert_eq!(
            table.visual_rect(canvas, 96, "carry"),
            Some(Rect::new(1000, 204, 128, 124))
        );
        // `idle:blink` 没有单独包围盒 → 回退到基础动作 `idle`，负偏移保留。
        assert_eq!(
            table.visual_rect(canvas, 96, "idle:blink"),
            Some(Rect::new(998, 200, 120, 118))
        );
        // 未知动作 → idle → 仍然稳定。
        assert_eq!(
            table.visual_rect(canvas, 96, "unknown:action"),
            Some(Rect::new(998, 200, 120, 118))
        );
        // 144 DPI 下偏移按 DIP 换算。-2 DIP → -3px。
        assert_eq!(
            table.visual_rect(canvas, 144, "idle"),
            Some(Rect::new(997, 200, 180, 177))
        );
        let resolved = table.resolve("carry:run");
        assert!(resolved.fallback);
        assert_eq!(resolved.key, "base");
    }

    #[test]
    fn action_key_validation() {
        assert!(is_valid_action_key("idle"));
        assert!(is_valid_action_key("shared:carry"));
        assert!(is_valid_action_key("idle-blink_2"));
        assert!(!is_valid_action_key(""));
        assert!(!is_valid_action_key(":idle"));
        assert!(!is_valid_action_key("idle:"));
        assert!(!is_valid_action_key("a::b"));
        assert!(!is_valid_action_key("with space"));
        assert!(!is_valid_action_key(&"x".repeat(129)));
    }

    #[test]
    fn rect_math_handles_negative_origins() {
        let work = Rect::new(-1920, 0, 1920, 1040);
        let inside = Rect::new(-1800, 100, 200, 150);
        assert!(work.contains(&inside));
        assert_eq!(inside.overflow_beyond(&work), 0);
        let outside = Rect::new(-100, 100, 200, 150);
        assert!(!work.contains(&outside));
        assert_eq!(outside.overflow_beyond(&work), 100);
        // 已在工作区内的原点不动；越过右边界 100px 的原点被夹回 -200（`right - width`）。
        assert_eq!(inside.clamped_origin_into(&work), (-1800, 100));
        assert_eq!(outside.clamped_origin_into(&work), (-200, 100));
        // 交集只有 x 的 50px 与 y 的 50px 重叠（两块竖边高度不同，取小的那段）。
        assert_eq!(inside.intersection_area(&Rect::new(-1850, 50, 100, 100)), 50 * 50);
        assert_eq!(inside.center(), (-1700, 175));
    }

    fn store(name: &str) -> GeometryStore {
        let dir = crate::state_store::unique_path(
            &std::env::temp_dir().join(format!("maltese-geometry-{name}")),
            "case",
        );
        std::fs::create_dir_all(&dir).unwrap();
        GeometryStore::new(dir.join(GEOMETRY_FILE))
    }

    #[test]
    fn geometry_store_roundtrip_and_epoch_monotonicity() {
        let store = store("roundtrip");
        assert_eq!(store.load().unwrap(), None);
        let mut first = slot();
        first.epoch = 1;
        store.save(&first).unwrap();
        assert_eq!(store.load().unwrap().unwrap().slot, first);
        let mut back = first.clone();
        back.epoch = 0;
        back.visual_rect = Rect::new(0, 0, 10, 10);
        let error = store.save(&back).unwrap_err();
        assert!(error.contains("stale geometry epoch"), "{error}");
        let mut next = first.clone();
        next.epoch = 2;
        next.dpi = 144;
        store.save(&next).unwrap();
        assert_eq!(store.load().unwrap().unwrap().slot.dpi, 144);
    }

    #[test]
    fn geometry_store_quarantines_corrupt_files_and_rejects_future_schema() {
        let store = store("corrupt");
        std::fs::write(store.path(), b"nope").unwrap();
        assert_eq!(store.load().unwrap(), None);
        assert!(!store.path().exists(), "损坏文件必须被改名隔离而不是删除");
        let parent = store.path().parent().unwrap();
        assert!(std::fs::read_dir(parent).unwrap().any(|entry| entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .contains(".corrupt.")));

        std::fs::write(
            store.path(),
            serde_json::to_vec(&serde_json::json!({"schemaVersion": GEOMETRY_SCHEMA + 1})).unwrap(),
        )
        .unwrap();
        let error = store.load().unwrap_err();
        assert!(error.contains("unsupported geometry schema"), "{error}");
        assert!(store.path().exists());
    }

    #[test]
    fn legacy_logging_epochs_are_monotonic_and_zero_when_disabled() {
        let first = begin("unit-test");
        let second = begin("unit-test");
        if first != 0 {
            assert!(second > first, "epoch 必须单调递增");
        }
        let value = rect(-259, 859, 259, 221);
        assert_eq!((value.x, value.y), (-259, 859));
        commit("unit-test", 0, None, None);
        record("unit-test", None, Some(value));
    }

    #[test]
    fn action_intent_roundtrips_and_pool_action_boxes_resolve_exactly() {
        assert_eq!(Intent::Action.as_str(), "action");
        assert_eq!(Intent::parse("action"), Some(Intent::Action));
        assert_eq!(Intent::parse("action-box"), Some(Intent::Action));
        let mut table = ActionBoxTable::new(ActionBox::new(0.0, 0.0, 4.0, 4.0).unwrap());
        assert!(table.insert("xiaobai:idle", ActionBox::new(1.0, 2.0, 4.0, 4.0).unwrap()));
        assert!(table.insert("xiaobai:happy", ActionBox::new(5.0, 6.0, 8.0, 8.0).unwrap()));
        assert!(!table.insert("bad key!", ActionBox::new(0.0, 0.0, 1.0, 1.0).unwrap()));
        let exact = table.resolve("xiaobai:happy");
        assert!(!exact.fallback);
        assert_eq!(
            table.visual_rect(rect(100, 200, 1, 1), 96, "xiaobai:happy"),
            Some(rect(105, 206, 8, 8))
        );
        // Unknown/persisted legacy keys fall back to the initial action box.
        let fallback = table.resolve("idle");
        assert!(fallback.fallback);
        assert_eq!(fallback.key, "default");
        assert_eq!(
            table.visual_rect(rect(100, 200, 1, 1), 96, "idle"),
            Some(rect(100, 200, 4, 4))
        );
    }
}
