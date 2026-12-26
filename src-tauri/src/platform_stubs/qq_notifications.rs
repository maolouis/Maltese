//! 非 Windows 平台的 QQ 通知降级实现。
//!
//! Windows 版依赖 WinRT `UserNotificationListener` 读取系统通知库；macOS 没有等价公开接口。
//! 这里不启动后台监听、不伪造通知条目：关闭/清空返回真实可用状态，开启返回明确不支持。

#![allow(dead_code)]

use serde::Serialize;
use serde_json::json;
use tauri::AppHandle;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationItem {
    id: String,
    created_at: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum NotificationStatus {
    Disabled,
    Waiting,
    Listening,
    PermissionDenied,
    PermissionRequired,
    Error,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationSnapshot {
    revision: u64,
    enabled: bool,
    status: NotificationStatus,
    items: Vec<NotificationItem>,
    error: Option<String>,
}

const UNSUPPORTED_REASON: &str = "QQ 通知监听依赖 Windows 用户通知接口，macOS 首版暂不支持";

fn disabled_snapshot(error: Option<String>, revision: u64) -> NotificationSnapshot {
    NotificationSnapshot {
        revision,
        enabled: false,
        status: NotificationStatus::Disabled,
        items: Vec::new(),
        error,
    }
}

pub fn init(_app: &AppHandle) -> Result<(), String> {
    Ok(())
}

#[tauri::command]
pub fn get_qq_notification_state() -> Result<NotificationSnapshot, String> {
    Ok(disabled_snapshot(
        Some(UNSUPPORTED_REASON.to_string()),
        0,
    ))
}

pub(crate) fn diagnostic_state() -> Result<serde_json::Value, String> {
    Ok(json!({
        "enabled": false,
        "status": "disabled",
        "error": UNSUPPORTED_REASON,
        "itemCount": 0,
    }))
}

#[tauri::command]
pub fn set_qq_notifications_enabled(enabled: bool) -> Result<NotificationSnapshot, String> {
    if enabled {
        return Err(UNSUPPORTED_REASON.to_string());
    }
    // 关闭监听在非 Windows 上是真实成立的空操作。
    Ok(disabled_snapshot(None, 1))
}

#[tauri::command]
pub fn clear_qq_notifications() -> Result<NotificationSnapshot, String> {
    Ok(disabled_snapshot(None, 1))
}

#[tauri::command]
pub async fn request_qq_notification_access(_app: AppHandle) -> Result<String, String> {
    Err(UNSUPPORTED_REASON.to_string())
}

#[tauri::command]
pub fn open_qq_notification_settings(_app: AppHandle, _access: bool) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let status = std::process::Command::new("/usr/bin/open")
            .arg("x-apple.systempreferences:com.apple.preference.notifications")
            .status()
            .map_err(|error| format!("无法打开 macOS 通知设置：{error}"))?;
        if status.success() {
            return Ok(());
        }
        return Err(format!("打开 macOS 通知设置失败（{status}）"));
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("Windows 通知设置仅支持 Windows".to_string())
    }
}

#[tauri::command]
pub async fn open_qq() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let app_path = std::path::Path::new("/Applications/QQ.app");
        if !app_path.exists() {
            return Err("未找到 /Applications/QQ.app，请先安装 QQ for Mac".to_string());
        }
        tauri::async_runtime::spawn_blocking(|| {
            let status = std::process::Command::new("/usr/bin/open")
                .arg("-a")
                .arg("QQ")
                .status()
                .map_err(|error| format!("启动 QQ 失败：{error}"))?;
            if status.success() {
                Ok(())
            } else {
                Err(format!("启动 QQ 失败（{status}）"))
            }
        })
        .await
        .map_err(|error| format!("打开 QQ 的线程失败：{error}"))?
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("QQ 应用唤起在此平台未实现".to_string())
    }
}
