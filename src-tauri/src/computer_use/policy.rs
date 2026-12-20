//! Fail-closed checks shared by future computer-use session operations.
//!
//! The gate does not grant a browser session or establish network isolation.
use crate::agent_audit::{self, ComputerAuditAction, ComputerAuditResult};
use crate::agent_permission::{self, AgentTier};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GateError {
    TierDenied,
    EpochChanged,
    SessionNotConfirmed,
    NetworkBoundaryUnverified,
    AuditUnavailable,
    Stopped,
}

/// A gate belongs to one process-local session. It is never persisted.
pub struct PolicyGate {
    epoch: u64,
    confirmed: bool,
    stopped: bool,
}

impl PolicyGate {
    pub fn new() -> Self {
        Self {
            epoch: agent_permission::tier_epoch(),
            confirmed: false,
            stopped: false,
        }
    }

    /// The caller must obtain a separate, trusted confirmation before calling this.
    /// This method is not exposed to IPC, models, or page content.
    pub fn confirm_session(&mut self) -> Result<(), GateError> {
        self.check_runtime()?;
        self.confirmed = true;
        Ok(())
    }

    pub fn stop(&mut self) {
        self.stopped = true;
        self.confirmed = false;
    }

    fn check_runtime(&mut self) -> Result<(), GateError> {
        if self.stopped {
            return Err(GateError::Stopped);
        }
        if self.epoch != agent_permission::tier_epoch() {
            self.stop();
            return Err(GateError::EpochChanged);
        }
        let policy = agent_permission::resolve_policy("doubao");
        if agent_permission::runtime_tier(&policy) != Ok(AgentTier::All) {
            self.stop();
            return Err(GateError::TierDenied);
        }
        if self.epoch != agent_permission::tier_epoch() {
            self.stop();
            return Err(GateError::EpochChanged);
        }
        Ok(())
    }

    /// Check before any future execution. Public networking remains unconditionally
    /// disabled until an OS-level boundary is implemented and verified.
    pub fn authorize(&mut self, action: ComputerAuditAction) -> Result<(), GateError> {
        self.check_runtime()?;
        if !self.confirmed {
            return Err(GateError::SessionNotConfirmed);
        }
        if agent_audit::record_computer_event(action, ComputerAuditResult::Denied).is_err() {
            self.stop();
            return Err(GateError::AuditUnavailable);
        }
        self.check_runtime()?;
        Err(GateError::NetworkBoundaryUnverified)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stopped_gate_cannot_be_reused() {
        let mut gate = PolicyGate::new();
        gate.stop();
        assert_eq!(gate.confirm_session(), Err(GateError::Stopped));
        assert_eq!(
            gate.authorize(ComputerAuditAction::Click),
            Err(GateError::Stopped)
        );
    }

    #[test]
    fn changed_epoch_stops_gate_before_reading_policy() {
        let mut gate = PolicyGate::new();
        gate.epoch = agent_permission::tier_epoch().wrapping_sub(1);
        assert_eq!(gate.confirm_session(), Err(GateError::EpochChanged));
        assert_eq!(
            gate.authorize(ComputerAuditAction::Click),
            Err(GateError::Stopped)
        );
    }
}
