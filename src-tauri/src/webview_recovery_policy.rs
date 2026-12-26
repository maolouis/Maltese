//! WebView2 恢复策略与滑动窗口熔断器（纯状态机，无 Win32/Tauri 运行时依赖，便于全量单测）。

use std::collections::VecDeque;
#[cfg(windows)]
use webview2_com::Microsoft::Web::WebView2::Win32::{
    COREWEBVIEW2_PROCESS_FAILED_KIND,
    COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
    COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED,
    COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED,
    COREWEBVIEW2_PROCESS_FAILED_KIND_PPAPI_BROKER_PROCESS_EXITED,
    COREWEBVIEW2_PROCESS_FAILED_KIND_PPAPI_PLUGIN_PROCESS_EXITED,
    COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
    COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
    COREWEBVIEW2_PROCESS_FAILED_KIND_SANDBOX_HELPER_PROCESS_EXITED,
    COREWEBVIEW2_PROCESS_FAILED_KIND_UTILITY_PROCESS_EXITED,
};

/// 默认熔断器窗口：60 秒内最多允许 3 次自动恢复。
pub const DEFAULT_BREAKER_WINDOW_MS: u64 = 60_000;
pub const DEFAULT_BREAKER_MAX_ATTEMPTS: usize = 3;
/// 同窗口突发崩溃事件的防抖冷却（毫秒）。
pub const DEFAULT_BURST_COOLDOWN_MS: u64 = 1_200;
/// 指数退避阶梯（毫秒）。
const BACKOFF_SCHEDULE_MS: [u64; 3] = [500, 2_000, 5_000];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
pub enum RecoveryReason {
    BrowserProcessExited,
    RenderProcessExited,
    RenderProcessUnresponsive,
    FrameRenderProcessExited,
    GpuProcessExited,
    UtilityOrOtherProcessExited(i32),
    HeartbeatTimeout,
    StartupTimeout,
    ManualReload,
}

impl RecoveryReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::BrowserProcessExited => "browser_process_exited",
            Self::RenderProcessExited => "render_process_exited",
            Self::RenderProcessUnresponsive => "render_process_unresponsive",
            Self::FrameRenderProcessExited => "frame_render_process_exited",
            Self::GpuProcessExited => "gpu_process_exited",
            Self::UtilityOrOtherProcessExited(_) => "utility_or_other_process_exited",
            Self::HeartbeatTimeout => "heartbeat_timeout",
            Self::StartupTimeout => "startup_timeout",
            Self::ManualReload => "manual_reload",
        }
    }

    #[cfg(windows)]
    pub fn from_process_failed_kind(kind: COREWEBVIEW2_PROCESS_FAILED_KIND) -> Self {
        match kind {
            COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => Self::BrowserProcessExited,
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => Self::RenderProcessExited,
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE => {
                Self::RenderProcessUnresponsive
            }
            COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED => {
                Self::FrameRenderProcessExited
            }
            COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED => Self::GpuProcessExited,
            other => Self::UtilityOrOtherProcessExited(other.0),
        }
    }

    #[cfg(windows)]
    pub fn kind_name(kind: COREWEBVIEW2_PROCESS_FAILED_KIND) -> &'static str {
        match kind {
            COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => "BROWSER_PROCESS_EXITED",
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => "RENDER_PROCESS_EXITED",
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE => {
                "RENDER_PROCESS_UNRESPONSIVE"
            }
            COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED => {
                "FRAME_RENDER_PROCESS_EXITED"
            }
            COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED => "GPU_PROCESS_EXITED",
            COREWEBVIEW2_PROCESS_FAILED_KIND_UTILITY_PROCESS_EXITED => "UTILITY_PROCESS_EXITED",
            COREWEBVIEW2_PROCESS_FAILED_KIND_SANDBOX_HELPER_PROCESS_EXITED => {
                "SANDBOX_HELPER_PROCESS_EXITED"
            }
            COREWEBVIEW2_PROCESS_FAILED_KIND_PPAPI_PLUGIN_PROCESS_EXITED => {
                "PPAPI_PLUGIN_PROCESS_EXITED"
            }
            COREWEBVIEW2_PROCESS_FAILED_KIND_PPAPI_BROKER_PROCESS_EXITED => {
                "PPAPI_BROKER_PROCESS_EXITED"
            }
            _ => "UNKNOWN_PROCESS_EXITED",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RecoveryAction {
    /// 仅重绘/重载（帧崩溃或 GPU 瞬时崩溃后由 Chromium 自动重启 GPU 时用）。
    ReloadOnly,
    /// 先软重载，若失败或持续无心跳再升级重建。
    ReloadThenRecreate,
    /// 直接安全重建窗口（Browser 进程彻底退出或连续软重载无效）。
    RecreateWindow,
    /// 无需重载（例如非关键 utility/sandbox 辅助进程退出，仅记录日志）。
    LogOnly,
}

/// 根据崩溃原因与当前窗口连续恢复次数决定动作。
pub fn plan_recovery_action(reason: RecoveryReason, consecutive_failures: u32) -> RecoveryAction {
    match reason {
        RecoveryReason::BrowserProcessExited => RecoveryAction::RecreateWindow,
        RecoveryReason::ManualReload => RecoveryAction::ReloadThenRecreate,
        RecoveryReason::RenderProcessExited
        | RecoveryReason::RenderProcessUnresponsive
        | RecoveryReason::HeartbeatTimeout
        | RecoveryReason::StartupTimeout => {
            if consecutive_failures >= 1 {
                RecoveryAction::RecreateWindow
            } else {
                RecoveryAction::ReloadThenRecreate
            }
        }
        RecoveryReason::GpuProcessExited => {
            if consecutive_failures >= 2 {
                RecoveryAction::RecreateWindow
            } else {
                RecoveryAction::ReloadOnly
            }
        }
        RecoveryReason::FrameRenderProcessExited => RecoveryAction::ReloadOnly,
        RecoveryReason::UtilityOrOtherProcessExited(_) => RecoveryAction::LogOnly,
    }
}

#[derive(Clone, Copy, Debug)]
pub struct BreakerConfig {
    pub window_ms: u64,
    pub max_attempts: usize,
    pub cooldown_ms: u64,
}

impl Default for BreakerConfig {
    fn default() -> Self {
        Self {
            window_ms: DEFAULT_BREAKER_WINDOW_MS,
            max_attempts: DEFAULT_BREAKER_MAX_ATTEMPTS,
            cooldown_ms: DEFAULT_BURST_COOLDOWN_MS,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BreakerDecision {
    Allow {
        attempt_in_window: usize,
        consecutive_failures: u32,
        backoff_ms: u64,
    },
    Cooldown {
        remaining_ms: u64,
    },
    CircuitOpen {
        attempts_in_window: usize,
    },
}

/// 单窗口恢复熔断器（滑动窗口 + 突发冷却 + 指数退避）。
#[derive(Clone, Debug)]
pub struct WindowCircuitBreaker {
    config: BreakerConfig,
    attempts: VecDeque<u64>,
    last_attempt_ms: Option<u64>,
    consecutive_failures: u32,
    circuit_open: bool,
}

impl WindowCircuitBreaker {
    pub fn new(config: BreakerConfig) -> Self {
        Self {
            config,
            attempts: VecDeque::new(),
            last_attempt_ms: None,
            consecutive_failures: 0,
            circuit_open: false,
        }
    }

    fn prune(&mut self, now_ms: u64) {
        let cutoff = now_ms.saturating_sub(self.config.window_ms);
        while let Some(&front) = self.attempts.front() {
            if front < cutoff {
                self.attempts.pop_front();
            } else {
                break;
            }
        }
        if self.attempts.len() < self.config.max_attempts {
            self.circuit_open = false;
        }
    }

    pub fn try_acquire(&mut self, now_ms: u64, bypass_breaker: bool) -> BreakerDecision {
        self.prune(now_ms);
        if bypass_breaker {
            self.attempts.clear();
            self.consecutive_failures = 0;
            self.circuit_open = false;
            self.last_attempt_ms = Some(now_ms);
            return BreakerDecision::Allow {
                attempt_in_window: 1,
                consecutive_failures: 0,
                backoff_ms: 0,
            };
        }

        if let Some(last) = self.last_attempt_ms {
            let elapsed = now_ms.saturating_sub(last);
            if elapsed < self.config.cooldown_ms {
                return BreakerDecision::Cooldown {
                    remaining_ms: self.config.cooldown_ms - elapsed,
                };
            }
        }

        if self.attempts.len() >= self.config.max_attempts {
            self.circuit_open = true;
            return BreakerDecision::CircuitOpen {
                attempts_in_window: self.attempts.len(),
            };
        }

        let previous_consecutive = self.consecutive_failures;
        self.attempts.push_back(now_ms);
        self.last_attempt_ms = Some(now_ms);
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        let attempt_in_window = self.attempts.len();
        let backoff_idx = attempt_in_window
            .saturating_sub(1)
            .min(BACKOFF_SCHEDULE_MS.len() - 1);
        BreakerDecision::Allow {
            attempt_in_window,
            consecutive_failures: previous_consecutive,
            backoff_ms: BACKOFF_SCHEDULE_MS[backoff_idx],
        }
    }

    pub fn record_healthy(&mut self) {
        self.consecutive_failures = 0;
        self.circuit_open = false;
    }

    #[cfg(test)]
    pub fn is_open(&self) -> bool {
        self.circuit_open
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn circuit_breaker_limits_recoveries_within_sliding_window_and_applies_backoff() {
        let mut breaker = WindowCircuitBreaker::new(BreakerConfig {
            window_ms: 60_000,
            max_attempts: 3,
            cooldown_ms: 1_000,
        });

        assert_eq!(
            breaker.try_acquire(10_000, false),
            BreakerDecision::Allow {
                attempt_in_window: 1,
                consecutive_failures: 0,
                backoff_ms: 500,
            }
        );
        assert_eq!(
            breaker.try_acquire(10_400, false),
            BreakerDecision::Cooldown { remaining_ms: 600 }
        );
        assert_eq!(
            breaker.try_acquire(12_000, false),
            BreakerDecision::Allow {
                attempt_in_window: 2,
                consecutive_failures: 1,
                backoff_ms: 2_000,
            }
        );
        assert_eq!(
            breaker.try_acquire(15_000, false),
            BreakerDecision::Allow {
                attempt_in_window: 3,
                consecutive_failures: 2,
                backoff_ms: 5_000,
            }
        );
        assert_eq!(
            breaker.try_acquire(20_000, false),
            BreakerDecision::CircuitOpen {
                attempts_in_window: 3
            }
        );
        assert!(breaker.is_open());

        assert_eq!(
            breaker.try_acquire(71_000, false),
            BreakerDecision::Allow {
                attempt_in_window: 3,
                consecutive_failures: 3,
                backoff_ms: 5_000,
            }
        );
    }

    #[test]
    fn circuit_breaker_resets_on_healthy_heartbeat_and_manual_bypass() {
        let mut breaker = WindowCircuitBreaker::new(BreakerConfig {
            window_ms: 60_000,
            max_attempts: 2,
            cooldown_ms: 500,
        });

        assert!(matches!(
            breaker.try_acquire(1_000, false),
            BreakerDecision::Allow { .. }
        ));
        assert!(matches!(
            breaker.try_acquire(2_000, false),
            BreakerDecision::Allow { .. }
        ));
        assert!(matches!(
            breaker.try_acquire(3_000, false),
            BreakerDecision::CircuitOpen { .. }
        ));

        assert_eq!(
            breaker.try_acquire(3_100, true),
            BreakerDecision::Allow {
                attempt_in_window: 1,
                consecutive_failures: 0,
                backoff_ms: 0,
            }
        );
        assert!(!breaker.is_open());

        breaker.record_healthy();
        assert_eq!(
            breaker.try_acquire(5_000, false),
            BreakerDecision::Allow {
                attempt_in_window: 1,
                consecutive_failures: 0,
                backoff_ms: 500,
            }
        );
    }

    #[test]
    fn recovery_action_policy_distinguishes_process_failure_kinds_and_escalates() {
        assert_eq!(
            plan_recovery_action(RecoveryReason::BrowserProcessExited, 0),
            RecoveryAction::RecreateWindow
        );
        assert_eq!(
            plan_recovery_action(RecoveryReason::RenderProcessExited, 0),
            RecoveryAction::ReloadThenRecreate
        );
        assert_eq!(
            plan_recovery_action(RecoveryReason::RenderProcessExited, 1),
            RecoveryAction::RecreateWindow
        );
        assert_eq!(
            plan_recovery_action(RecoveryReason::GpuProcessExited, 0),
            RecoveryAction::ReloadOnly
        );
        assert_eq!(
            plan_recovery_action(RecoveryReason::GpuProcessExited, 2),
            RecoveryAction::RecreateWindow
        );
        assert_eq!(
            plan_recovery_action(RecoveryReason::HeartbeatTimeout, 0),
            RecoveryAction::ReloadThenRecreate
        );
        assert_eq!(
            plan_recovery_action(RecoveryReason::HeartbeatTimeout, 1),
            RecoveryAction::RecreateWindow
        );
        assert_eq!(
            plan_recovery_action(RecoveryReason::FrameRenderProcessExited, 0),
            RecoveryAction::ReloadOnly
        );
        assert_eq!(
            plan_recovery_action(RecoveryReason::UtilityOrOtherProcessExited(4), 0),
            RecoveryAction::LogOnly
        );
    }

    #[cfg(windows)]
    #[test]
    fn process_failed_kind_maps_to_expected_recovery_reason() {
        assert_eq!(
            RecoveryReason::from_process_failed_kind(
                COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED
            ),
            RecoveryReason::BrowserProcessExited
        );
        assert_eq!(
            RecoveryReason::from_process_failed_kind(
                COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED
            ),
            RecoveryReason::RenderProcessExited
        );
        assert_eq!(
            RecoveryReason::from_process_failed_kind(
                COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE
            ),
            RecoveryReason::RenderProcessUnresponsive
        );
        assert_eq!(
            RecoveryReason::from_process_failed_kind(
                COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED
            ),
            RecoveryReason::GpuProcessExited
        );
        assert_eq!(
            RecoveryReason::from_process_failed_kind(
                COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED
            ),
            RecoveryReason::FrameRenderProcessExited
        );
    }
}
