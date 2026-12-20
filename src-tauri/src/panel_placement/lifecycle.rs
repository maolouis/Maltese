//! 面板窗口开合、保活与销毁保护的纯状态逻辑（T-59 切片 C-2）。
//!
//! 本模块不创建/显示/销毁真实窗口，也不读取系统时钟或全局配置。调用方把事件喂给
//! [`PanelLifecycle`]，再执行返回的 [`PanelLifecycleEffect`]。这样窗口接线前就能单测
//! 全部竞态：
//!
//! - 窗口代次 [`PanelGeneration`] 只在真正新建窗口时递增；`Creating` 期间重入 `open`
//!   不会重复建窗，销毁中的重开必须等旧代销毁完成，再以新代重新创建，绝不复用旧代。
//! - 创建完成、内容 ready、几何测量是三件独立事件。三者齐备且测量通过
//!   [`resolve_panel_measurement`] 校验后才首次 `ShowWindow`；任一代次/票据过期即丢弃。
//! - `Visible -> HiddenWarm` 时发 `HideWindow` 并挂 TTL；TTL 用独立票据 + 显式 `now_ms`
//!   判定，重开或再次关闭后旧计时回调自动作废。
//! - 请求生成中、编辑中、有未保存内容、持久化在途/超时/失败时，关闭与 TTL 销毁都保留
//!   现有窗口；已经到期的 TTL 会延迟到保护解除后再销毁。
//!
//! geometry epoch 仍由 [`crate::geometry_authority::Authority`] 与
//! [`resolve_panel_measurement`] 校验；本模块不复制几何真值，也不改四向排序或 4–8 DIP
//! 间距契约。

use super::{
    resolve_panel_measurement, ExecutablePlacement, MonitorArea, PanelMeasurement, PanelResolution,
    PanelResolutionError, UnavailableReason,
};
use crate::geometry_authority::Authority;

/// 面板窗口生命周期阶段。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PanelLifecycleState {
    /// 没有任何面板窗口。
    Closed,
    /// 已发起创建，窗口可能尚未就绪；尚未首次显示。
    Creating,
    /// 窗口已创建且已显示。
    Visible,
    /// 窗口隐藏但保留（暖窗口），等待 TTL 到期销毁。
    HiddenWarm,
    /// 正在销毁窗口，等待 `Destroying -> Closed` 的完成回调。
    Destroying,
}

/// 窗口代次。0 表示尚未创建过；每次新建窗口单调递增，销毁中重开也不复用旧代。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct PanelGeneration(u64);

impl PanelGeneration {
    pub const NONE: Self = Self(0);

    pub const fn get(self) -> u64 {
        self.0
    }

    fn next(self) -> Option<Self> {
        self.0.checked_add(1).map(Self)
    }
}

/// 一次测量请求的票据。只有当前代次与当前序号都匹配的测量结果才会被采信。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct MeasurementTicket {
    pub generation: PanelGeneration,
    pub serial: u64,
}

/// 一次暖窗口 TTL 的票据。重开/重新关闭后旧票据的回调一律作废。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct TtlTicket {
    pub generation: PanelGeneration,
    pub serial: u64,
}

/// 生命周期产生、交给窗口层执行的效果。纯数据，不触发任何真实窗口操作。
#[derive(Clone, Debug, PartialEq)]
pub enum PanelLifecycleEffect {
    CreateWindow {
        generation: PanelGeneration,
    },
    ShowWindow {
        generation: PanelGeneration,
        placement: ExecutablePlacement,
    },
    HideWindow {
        generation: PanelGeneration,
    },
    RepositionWindow {
        generation: PanelGeneration,
        placement: ExecutablePlacement,
    },
    DestroyWindow {
        generation: PanelGeneration,
    },
    RequestMeasurement {
        ticket: MeasurementTicket,
    },
    CancelTtl {
        ticket: TtlTicket,
    },
    ArmTtl {
        ticket: TtlTicket,
        deadline_ms: u64,
    },
}

/// 异步创建窗口的结果。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CreateCompletion {
    Created,
    Failed,
}

/// 一次测量回调的判定结果。
#[derive(Clone, Debug, PartialEq)]
pub enum MeasurementResult {
    /// 票据属于旧代次/旧请求，整份结果丢弃。
    StaleTicket,
    /// 当前票据，但测量本身被拒绝（过期 epoch、屏幕/DPI/工作区不符、非法尺寸等）。
    Rejected(PanelResolutionError),
    /// 当前票据且合法，但当前没有可执行落位（不放狗、不压狗）。
    Unavailable(UnavailableReason),
    /// 当前票据且已通过 `resolve_panel_measurement` 校验。
    Accepted(ExecutablePlacement),
}

/// 测量回调的完整返回值：判定结果 + 由此触发的窗口效果。
#[derive(Clone, Debug, PartialEq)]
pub struct MeasurementOutcome {
    pub result: MeasurementResult,
    pub effects: Vec<PanelLifecycleEffect>,
}

/// 持久化闸门。非 `Idle` 时视为数据尚未安全落盘，禁止销毁窗口。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum PersistenceState {
    #[default]
    Idle,
    InFlight,
    TimedOut,
    Failed,
}

/// 销毁保护输入。由上层根据请求/编辑/草稿/持久化状态实时更新。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RetentionState {
    pub request_generating: bool,
    pub editing: bool,
    pub unsaved_changes: bool,
    pub persistence: PersistenceState,
}

/// 触发保留的具体原因，供上层提示或排障。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum RetentionReason {
    RequestGenerating,
    Editing,
    UnsavedChanges,
    PersistenceInFlight,
    PersistenceTimedOut,
    PersistenceFailed,
}

impl RetentionState {
    pub fn blockers(self) -> Vec<RetentionReason> {
        let mut reasons = Vec::new();
        if self.request_generating {
            reasons.push(RetentionReason::RequestGenerating);
        }
        if self.editing {
            reasons.push(RetentionReason::Editing);
        }
        if self.unsaved_changes {
            reasons.push(RetentionReason::UnsavedChanges);
        }
        match self.persistence {
            PersistenceState::Idle => {}
            PersistenceState::InFlight => reasons.push(RetentionReason::PersistenceInFlight),
            PersistenceState::TimedOut => reasons.push(RetentionReason::PersistenceTimedOut),
            PersistenceState::Failed => reasons.push(RetentionReason::PersistenceFailed),
        }
        reasons
    }

    pub fn is_blocked(self) -> bool {
        self.request_generating
            || self.editing
            || self.unsaved_changes
            || !matches!(self.persistence, PersistenceState::Idle)
    }
}

/// 面板生命周期状态机。除返回效果外不产生任何副作用。
#[derive(Clone, Debug, PartialEq)]
pub struct PanelLifecycle {
    ttl_ms: u64,
    state: PanelLifecycleState,
    generation: PanelGeneration,
    window_exists: bool,
    content_ready: bool,
    /// `Creating` 期间尚未建窗时收到关闭请求：等创建完成后立刻销毁，绝不显示。
    close_requested: bool,
    /// `Destroying` 期间收到重开请求：等旧代销毁确认后再新建下一代窗口。
    pending_reopen: bool,
    placement: Option<ExecutablePlacement>,
    measurement_ticket: Option<MeasurementTicket>,
    measurement_serial: u64,
    ttl_ticket: Option<TtlTicket>,
    ttl_serial: u64,
    ttl_deadline_ms: Option<u64>,
    /// TTL 到期时被销毁保护拦下；保护解除后补做销毁。
    destroy_deferred: bool,
    retention: RetentionState,
}

impl PanelLifecycle {
    /// `ttl_ms` 是 `HiddenWarm` 的保活时长，由调用方显式给出，本模块不读全局配置。
    pub fn new(ttl_ms: u64) -> Self {
        Self {
            ttl_ms,
            state: PanelLifecycleState::Closed,
            generation: PanelGeneration::NONE,
            window_exists: false,
            content_ready: false,
            close_requested: false,
            pending_reopen: false,
            placement: None,
            measurement_ticket: None,
            measurement_serial: 0,
            ttl_ticket: None,
            ttl_serial: 0,
            ttl_deadline_ms: None,
            destroy_deferred: false,
            retention: RetentionState::default(),
        }
    }

    pub fn state(&self) -> PanelLifecycleState {
        self.state
    }

    pub fn generation(&self) -> PanelGeneration {
        self.generation
    }

    pub fn ttl_ms(&self) -> u64 {
        self.ttl_ms
    }

    pub fn content_ready(&self) -> bool {
        self.content_ready
    }

    pub fn window_exists(&self) -> bool {
        self.window_exists
    }

    pub fn placement(&self) -> Option<&ExecutablePlacement> {
        self.placement.as_ref()
    }

    pub fn retention(&self) -> RetentionState {
        self.retention
    }

    pub fn is_destroy_deferred(&self) -> bool {
        self.destroy_deferred
    }

    pub fn pending_reopen(&self) -> bool {
        self.pending_reopen
    }

    pub fn active_measurement_ticket(&self) -> Option<MeasurementTicket> {
        self.measurement_ticket
    }

    pub fn active_ttl(&self) -> Option<(TtlTicket, u64)> {
        self.ttl_ticket.zip(self.ttl_deadline_ms)
    }

    /// 打开面板。重复/并发重入按当前阶段合并，不会重复发 `CreateWindow`。
    pub fn open(&mut self) -> Vec<PanelLifecycleEffect> {
        match self.state {
            PanelLifecycleState::Closed => {
                let Some(next) = self.generation.next() else {
                    return Vec::new();
                };
                self.generation = next;
                self.state = PanelLifecycleState::Creating;
                self.window_exists = false;
                self.content_ready = false;
                self.close_requested = false;
                self.pending_reopen = false;
                self.placement = None;
                self.destroy_deferred = false;
                self.ttl_ticket = None;
                self.ttl_deadline_ms = None;
                self.measurement_ticket = None;

                let mut effects = vec![PanelLifecycleEffect::CreateWindow { generation: next }];
                if let Some(ticket) = self.issue_measurement_ticket() {
                    effects.push(PanelLifecycleEffect::RequestMeasurement { ticket });
                }
                effects
            }
            PanelLifecycleState::Creating => {
                // 已在创建中：重入不重复建窗。若此前被关闭取消，则恢复等待并重新要测量。
                if self.close_requested {
                    self.close_requested = false;
                    self.placement = None;
                    let mut effects = Vec::new();
                    if let Some(ticket) = self.issue_measurement_ticket() {
                        effects.push(PanelLifecycleEffect::RequestMeasurement { ticket });
                    }
                    effects
                } else {
                    Vec::new()
                }
            }
            PanelLifecycleState::Visible => Vec::new(),
            PanelLifecycleState::HiddenWarm => {
                let mut effects = Vec::new();
                if let Some(ticket) = self.ttl_ticket.take() {
                    effects.push(PanelLifecycleEffect::CancelTtl { ticket });
                }
                self.ttl_deadline_ms = None;
                self.destroy_deferred = false;
                let Some(placement) = self.placement.clone() else {
                    // 暖窗口由 Visible 转入，正常恒有落位；无落位时保持关闭并等待测量。
                    return effects;
                };
                self.state = PanelLifecycleState::Visible;
                effects.push(PanelLifecycleEffect::ShowWindow {
                    generation: self.generation,
                    placement,
                });
                if let Some(ticket) = self.issue_measurement_ticket() {
                    effects.push(PanelLifecycleEffect::RequestMeasurement { ticket });
                }
                effects
            }
            PanelLifecycleState::Destroying => {
                // 销毁未确认前不建新窗；合并多次重开，等旧代销毁完成后再新建。
                self.pending_reopen = true;
                Vec::new()
            }
        }
    }

    /// 请求关闭面板。存在销毁保护时保留 `Visible`，不隐藏也不销毁。
    pub fn close(&mut self, now_ms: u64) -> Vec<PanelLifecycleEffect> {
        match self.state {
            PanelLifecycleState::Closed => Vec::new(),
            PanelLifecycleState::Creating => {
                if self.retention.is_blocked() { return Vec::new(); }
                if self.window_exists {
                    // 窗口已建好但还没首次显示：直接销毁，不需要 Hide/Show。
                    self.close_requested = false;
                    self.start_destroy()
                } else {
                    // 创建还在途：标记关闭，等创建完成回调到达后立刻销毁。
                    self.close_requested = true;
                    self.placement = None;
                    self.cancel_measurement_ticket();
                    Vec::new()
                }
            }
            PanelLifecycleState::Visible => {
                if self.retention.is_blocked() {
                    return Vec::new();
                }
                let Some(ticket) = self.issue_ttl_ticket(now_ms) else {
                    return Vec::new();
                };
                let deadline_ms = self.ttl_deadline_ms.unwrap_or(now_ms);
                self.state = PanelLifecycleState::HiddenWarm;
                self.destroy_deferred = false;
                self.cancel_measurement_ticket();
                vec![
                    PanelLifecycleEffect::HideWindow {
                        generation: self.generation,
                    },
                    PanelLifecycleEffect::ArmTtl {
                        ticket,
                        deadline_ms,
                    },
                ]
            }
            PanelLifecycleState::HiddenWarm => Vec::new(),
            PanelLifecycleState::Destroying => {
                // 关闭请求取消尚未执行的重开。
                self.pending_reopen = false;
                Vec::new()
            }
        }
    }

    /// 上报内容已 ready。只有当前代次、窗口已创建、内容 ready 且已有有效测量时
    /// 才首次显示。
    pub fn mark_content_ready(&mut self, generation: PanelGeneration) -> Vec<PanelLifecycleEffect> {
        if generation != self.generation {
            return Vec::new();
        }
        match self.state {
            PanelLifecycleState::Creating => {
                self.content_ready = true;
                self.maybe_show_creating()
            }
            PanelLifecycleState::Visible | PanelLifecycleState::HiddenWarm => {
                self.content_ready = true;
                Vec::new()
            }
            PanelLifecycleState::Closed | PanelLifecycleState::Destroying => Vec::new(),
        }
    }

    /// 异步创建窗口完成。过期代次、重复回调或非 `Creating` 阶段一律忽略。
    pub fn complete_create(
        &mut self,
        generation: PanelGeneration,
        completion: CreateCompletion,
    ) -> Vec<PanelLifecycleEffect> {
        if generation != self.generation
            || self.state != PanelLifecycleState::Creating
            || self.window_exists
        {
            return Vec::new();
        }
        match completion {
            CreateCompletion::Created => {
                self.window_exists = true;
                if self.close_requested && !self.retention.is_blocked() {
                    self.close_requested = false;
                    self.start_destroy()
                } else if self.close_requested {
                    self.close_requested = false;
                    self.issue_measurement_ticket()
                        .map(|ticket| vec![PanelLifecycleEffect::RequestMeasurement { ticket }])
                        .unwrap_or_default()
                } else {
                    self.maybe_show_creating()
                }
            }
            CreateCompletion::Failed => {
                self.state = PanelLifecycleState::Closed;
                self.window_exists = false;
                self.close_requested = false;
                self.content_ready = false;
                self.placement = None;
                self.cancel_measurement_ticket();
                self.clear_ttl();
                Vec::new()
            }
        }
    }

    /// 主动申请一次新的测量票据；旧票据立即作废。
    ///
    /// 首次显示前的刷新会清掉旧落位；已显示或暖窗口的刷新保留旧落位直到新结果到达。
    pub fn request_measurement(&mut self) -> Option<MeasurementTicket> {
        if matches!(
            self.state,
            PanelLifecycleState::Closed | PanelLifecycleState::Destroying
        ) {
            return None;
        }
        if self.state == PanelLifecycleState::Creating {
            self.placement = None;
        }
        self.issue_measurement_ticket()
    }

    /// 提交测量结果。先校验生命周期票据，再交给既有 `resolve_panel_measurement`
    /// 校验 geometry epoch、显示器、工作区、DPI 与 4–8 DIP 落位。
    pub fn complete_measurement(
        &mut self,
        ticket: MeasurementTicket,
        authority: &Authority,
        current_monitor: &MonitorArea,
        measurement: &PanelMeasurement,
    ) -> MeasurementOutcome {
        if ticket.generation != self.generation || self.measurement_ticket != Some(ticket) {
            return MeasurementOutcome {
                result: MeasurementResult::StaleTicket,
                effects: Vec::new(),
            };
        }
        // 当前票据只可能出现在 Creating / Visible / HiddenWarm。
        self.measurement_ticket = None;

        match resolve_panel_measurement(authority, current_monitor, measurement) {
            Err(error) => {
                if self.state == PanelLifecycleState::Creating {
                    self.placement = None;
                }
                MeasurementOutcome {
                    result: MeasurementResult::Rejected(error),
                    effects: Vec::new(),
                }
            }
            Ok(PanelResolution::Unavailable(unavailable)) => {
                if self.state == PanelLifecycleState::Creating {
                    self.placement = None;
                }
                MeasurementOutcome {
                    result: MeasurementResult::Unavailable(unavailable.reason),
                    effects: Vec::new(),
                }
            }
            Ok(PanelResolution::Placed(placement)) => {
                self.placement = Some(placement.clone());
                let mut effects = Vec::new();
                match self.state {
                    PanelLifecycleState::Creating => {
                        effects = self.maybe_show_creating();
                    }
                    PanelLifecycleState::Visible => {
                        effects.push(PanelLifecycleEffect::RepositionWindow {
                            generation: self.generation,
                            placement: placement.clone(),
                        });
                    }
                    PanelLifecycleState::HiddenWarm
                    | PanelLifecycleState::Closed
                    | PanelLifecycleState::Destroying => {}
                }
                MeasurementOutcome {
                    result: MeasurementResult::Accepted(placement),
                    effects,
                }
            }
        }
    }

    /// 暖窗口 TTL 到期回调。只接受当前代次、当前票据且已到 deadline 的回调。
    pub fn placement_failed(&mut self, generation: PanelGeneration) -> Vec<PanelLifecycleEffect> {
        if generation != self.generation || self.state != PanelLifecycleState::Visible { return Vec::new(); }
        self.state = PanelLifecycleState::Creating;
        self.placement = None;
        self.issue_measurement_ticket().map(|ticket| vec![PanelLifecycleEffect::RequestMeasurement { ticket }]).unwrap_or_default()
    }

    /// ??? TTL ???????????????????? deadline ????
    pub fn on_ttl_expired(&mut self, ticket: TtlTicket, now_ms: u64) -> Vec<PanelLifecycleEffect> {
        if self.state != PanelLifecycleState::HiddenWarm
            || ticket.generation != self.generation
            || self.ttl_ticket != Some(ticket)
        {
            return Vec::new();
        }
        let Some(deadline_ms) = self.ttl_deadline_ms else {
            return Vec::new();
        };
        if now_ms < deadline_ms {
            return Vec::new();
        }

        self.ttl_ticket = None;
        self.ttl_deadline_ms = None;
        if self.retention.is_blocked() {
            // 销毁保护：保留暖窗口，等保护解除后补做销毁。
            self.destroy_deferred = true;
            return Vec::new();
        }
        self.start_destroy()
    }

    /// 更新销毁保护输入。若此前 TTL 已到期但被保护拦下，保护解除后立即开始销毁。
    pub fn update_retention(&mut self, retention: RetentionState) -> Vec<PanelLifecycleEffect> {
        self.retention = retention;
        if self.state == PanelLifecycleState::HiddenWarm
            && self.destroy_deferred
            && !self.retention.is_blocked()
        {
            return self.start_destroy();
        }
        Vec::new()
    }

    /// 异步销毁完成。只接受当前正在销毁的代次；过期或重复回调直接忽略。
    pub fn complete_destroy(&mut self, generation: PanelGeneration) -> Vec<PanelLifecycleEffect> {
        if generation != self.generation || self.state != PanelLifecycleState::Destroying {
            return Vec::new();
        }
        self.window_exists = false;
        self.content_ready = false;
        self.close_requested = false;
        self.destroy_deferred = false;
        self.placement = None;
        self.cancel_measurement_ticket();
        self.clear_ttl();

        if self.pending_reopen {
            self.pending_reopen = false;
            // 销毁中重开：旧代确认销毁后分配全新代次，绝不复活旧窗口。
            let Some(next) = self.generation.next() else {
                self.state = PanelLifecycleState::Closed;
                return Vec::new();
            };
            self.generation = next;
            self.state = PanelLifecycleState::Creating;
            let mut effects = vec![PanelLifecycleEffect::CreateWindow { generation: next }];
            if let Some(ticket) = self.issue_measurement_ticket() {
                effects.push(PanelLifecycleEffect::RequestMeasurement { ticket });
            }
            effects
        } else {
            self.state = PanelLifecycleState::Closed;
            Vec::new()
        }
    }

    fn maybe_show_creating(&mut self) -> Vec<PanelLifecycleEffect> {
        if self.state != PanelLifecycleState::Creating
            || !self.window_exists
            || self.close_requested
            || !self.content_ready
        {
            return Vec::new();
        }
        let Some(placement) = self.placement.clone() else {
            return Vec::new();
        };
        self.state = PanelLifecycleState::Visible;
        vec![PanelLifecycleEffect::ShowWindow {
            generation: self.generation,
            placement,
        }]
    }

    fn start_destroy(&mut self) -> Vec<PanelLifecycleEffect> {
        self.clear_ttl();
        self.pending_reopen = false;
        self.close_requested = false;
        self.destroy_deferred = false;
        self.placement = None;
        self.cancel_measurement_ticket();
        self.state = PanelLifecycleState::Destroying;
        vec![PanelLifecycleEffect::DestroyWindow {
            generation: self.generation,
        }]
    }

    fn issue_measurement_ticket(&mut self) -> Option<MeasurementTicket> {
        if matches!(
            self.state,
            PanelLifecycleState::Closed | PanelLifecycleState::Destroying
        ) {
            return None;
        }
        self.measurement_serial = self.measurement_serial.checked_add(1)?;
        let ticket = MeasurementTicket {
            generation: self.generation,
            serial: self.measurement_serial,
        };
        self.measurement_ticket = Some(ticket);
        Some(ticket)
    }

    fn cancel_measurement_ticket(&mut self) {
        self.measurement_serial = self.measurement_serial.saturating_add(1);
        self.measurement_ticket = None;
    }

    fn issue_ttl_ticket(&mut self, now_ms: u64) -> Option<TtlTicket> {
        self.ttl_serial = self.ttl_serial.checked_add(1)?;
        let ticket = TtlTicket {
            generation: self.generation,
            serial: self.ttl_serial,
        };
        self.ttl_ticket = Some(ticket);
        self.ttl_deadline_ms = Some(now_ms.saturating_add(self.ttl_ms));
        Some(ticket)
    }

    fn clear_ttl(&mut self) {
        self.ttl_ticket = None;
        self.ttl_deadline_ms = None;
    }
}

#[cfg(test)]
mod tests;
