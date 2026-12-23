//! 非 Windows 平台的微信消息提醒降级实现。
//!
//! Windows 版依赖 UI Automation 读取微信窗口控件树；macOS 首版不接入此监听。
//! 状态如实返回 disabled，开启返回明确错误；关闭/清空为真实生效的空操作。

#![allow(dead_code)]

use serde::Serialize;
use serde_json::json;
use tauri::AppHandle;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReminderSnapshot {
    revision: u64,
    enabled: bool,
    status: String,
    pending: bool,
    last_attention_at: Option<u64>,
    error: Option<String>,
}

const UNSUPPORTED_REASON: &str = "微信消息提醒监听依赖 Windows 窗口自动化接口，macOS 首版暂不支持";

fn disabled_snapshot(error: Option<String>, revision: u64) -> ReminderSnapshot {
    ReminderSnapshot {
        revision,
        enabled: false,
        status: "disabled".to_string(),
        pending: false,
        last_attention_at: None,
        error,
    }
}

pub fn init(_app: &AppHandle) -> Result<(), String> {
    Ok(())
}

#[tauri::command]
pub fn get_wechat_reminder_state() -> Result<ReminderSnapshot, String> {
    Ok(disabled_snapshot(Some(UNSUPPORTED_REASON.to_string()), 0))
}

pub(crate) fn diagnostic_state() -> Result<serde_json::Value, String> {
    Ok(json!({
        "enabled": false,
        "status": "disabled",
        "pending": false,
        "lastAttentionAt": null,
        "error": UNSUPPORTED_REASON,
    }))
}

#[tauri::command]
pub fn set_wechat_reminders_enabled(enabled: bool) -> Result<ReminderSnapshot, String> {
    if enabled {
        return Err(UNSUPPORTED_REASON.to_string());
    }
    Ok(disabled_snapshot(None, 1))
}

#[tauri::command]
pub async fn open_wechat() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        if !std::path::Path::new("/Applications/WeChat.app").exists() {
            return Err("未找到 /Applications/WeChat.app，请先安装并登录桌面版微信".to_string());
        }
        tauri::async_runtime::spawn_blocking(|| {
            let status = std::process::Command::new("/usr/bin/open")
                .arg("-a")
                .arg("WeChat")
                .status()
                .map_err(|error| format!("启动微信失败：{error}"))?;
            if status.success() {
                Ok(())
            } else {
                Err(format!("启动微信失败（{status}）"))
            }
        })
        .await
        .map_err(|error| format!("打开微信的线程失败：{error}"))?
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("微信唤起在此平台未实现".to_string())
    }
}
