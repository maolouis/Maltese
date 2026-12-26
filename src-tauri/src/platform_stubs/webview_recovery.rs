//! 非 Windows 平台的 WebView 健康恢复降级实现。
//!
//! Windows 版监听 WebView2 `ProcessFailed`、GPU 进程退出与系统锁屏/DWM 事件并重建原生窗口。
//! 非 Windows 上不伪造「已挂崩溃监听」：不启动 WebView2 看门狗；
//! 手动重载与启动超时兜底执行真实的 `WebviewWindow::reload()` 原生页面重载。

#![allow(dead_code)]

pub use crate::webview_recovery_policy::RecoveryReason;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Manager, WebviewWindow};

type HeartbeatMap = Mutex<HashMap<String, (u64, i64)>>;

fn heartbeats() -> &'static HeartbeatMap {
    static MAP: OnceLock<HeartbeatMap> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis() as i64)
        .unwrap_or(0)
}

fn reload_window(app: &AppHandle, label: &str) -> Result<(), String> {
    let window = app
        .get_webview_window(label)
        .ok_or_else(|| format!("窗口 {label} 不存在，无法重新加载"))?;
    window
        .reload()
        .map_err(|error| format!("重新加载窗口 {label} 失败：{error}"))
}

/// 非 Windows 未实现「销毁并重建原生 WebviewWindow」状态机，恒为 false（事实状态）。
pub fn is_recreating_main_window() -> bool {
    false
}

pub fn init(_app: &AppHandle) {
    eprintln!("WEBVIEW_RECOVERY non-windows mode=page_reload_only (native WebView2 watchdog disabled)");
}

pub fn attach_window(_app: &AppHandle, _window: &WebviewWindow) {
    // 非 WebView2 平台没有 ICoreWebView2::add_ProcessFailed 可挂接。
}

pub fn record_heartbeat(label: &str, seq: u64) {
    if let Ok(mut map) = heartbeats().lock() {
        map.insert(label.to_string(), (seq, now_ms()));
    }
}

#[tauri::command]
pub fn webview_heartbeat(label: String, seq: u64) {
    if !label.is_empty() {
        record_heartbeat(&label, seq);
    }
}

pub fn request_recovery(app: &AppHandle, label: &str, reason: RecoveryReason) {
    eprintln!(
        "WEBVIEW_RECOVERY non-windows request label={} reason={}",
        label,
        reason.as_str()
    );
    let app = app.clone();
    let label = label.to_string();
    std::thread::spawn(move || {
        if let Err(error) = reload_window(&app, &label) {
            eprintln!("WEBVIEW_RECOVERY reload_failed label={label} error={error}");
        }
    });
}

#[tauri::command]
pub async fn reload_webview_ui(app: AppHandle, label: Option<String>) -> Result<(), String> {
    let target = label.unwrap_or_else(|| crate::WINDOW_LABEL.to_string());
    reload_window(&app, &target)
}

pub fn manual_reload_all(app: AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        for label in ["main", "translation", "settings"] {
            let should_reload = app
                .get_webview_window(label)
                .and_then(|window| window.is_visible().ok())
                .unwrap_or(false);
            if should_reload {
                if let Err(error) = reload_window(&app, label) {
                    eprintln!("WEBVIEW_RECOVERY manual_reload label={label} error={error}");
                }
            }
        }
    });
}
