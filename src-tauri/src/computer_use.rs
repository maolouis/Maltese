//! T-58 的封闭网络策略与动作契约。
//!
//! 这些纯逻辑不是操作系统级网络隔离，也不会启动浏览器或开放执行入口。
//! 在强制出站边界被实现并验证之前，生产能力始终关闭。

#[cfg_attr(not(windows), allow(dead_code))]
mod network;
#[cfg(windows)]
mod browser_identity;
#[cfg(all(test, windows))]
mod browser_launch;
#[cfg(test)]
mod proxy_observer;
#[cfg(test)]
mod cdp_observer;
#[cfg_attr(not(windows), allow(dead_code))]
mod policy;
#[cfg(windows)]
mod process_job;
#[cfg_attr(not(windows), allow(dead_code))]
mod proxy;
#[cfg(windows)]
mod safe_dir;
#[cfg(windows)]
mod secure_directory;
#[cfg(windows)]
mod session_lifecycle;
#[cfg(windows)]
mod session_watch;
#[cfg(test)]
mod proxy_test;

use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum ComputerAction {
    Navigate {
        url: String,
    },
    Screenshot,
    ReadPage,
    Click {
        x: f64,
        y: f64,
    },
    Drag {
        x: f64,
        y: f64,
        to_x: f64,
        to_y: f64,
    },
    Scroll {
        x: f64,
        y: f64,
        delta_x: f64,
        delta_y: f64,
    },
    InsertText {
        text: String,
    },
    Key {
        key: AllowedKey,
    },
    Wait {
        millis: u32,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AllowedKey {
    Enter,
    Tab,
    Escape,
    Backspace,
    Delete,
    ArrowUp,
    ArrowDown,
    ArrowLeft,
    ArrowRight,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseAvailability {
    pub available: bool,
    pub reason: &'static str,
}

/// Serializes T-58 tests that start a SessionWatch or mutate the global
/// permission epoch so parallel test threads cannot revoke each other.
#[cfg(all(test, windows))]
pub(super) fn epoch_test_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    LOCK.lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Never infer OS isolation from firewall configuration or a proxy setting.
#[tauri::command]
pub fn computer_use_availability() -> ComputerUseAvailability {
    ComputerUseAvailability {
        available: false,
        reason: "os_network_boundary_unverified",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn availability_is_closed_and_cannot_be_enabled_by_input() {
        let status = computer_use_availability();
        assert!(!status.available);
        assert_eq!(status.reason, "os_network_boundary_unverified");
    }

    #[test]
    fn action_contract_rejects_arbitrary_commands_and_extra_fields() {
        assert!(
            serde_json::from_str::<ComputerAction>(r#"{"action":"evaluate","script":"1"}"#)
                .is_err()
        );
        assert!(serde_json::from_str::<ComputerAction>(
            r#"{"action":"click","x":1,"y":2,"script":"1"}"#
        )
        .is_err());
        assert!(serde_json::from_str::<ComputerAction>(r#"{"action":"key","key":"f12"}"#).is_err());
        assert!(
            serde_json::from_str::<ComputerAction>(r#"{"action":"click","x":1,"y":2}"#).is_ok()
        );
    }
}
