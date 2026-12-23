//! 非 Windows 平台的网易云媒体键/窗口激活降级实现。

#![allow(dead_code)]

const UNSUPPORTED_REASON: &str = "网易云媒体键与窗口切换依赖 Windows SendInput/Win32 窗口枚举，macOS 首版暂不支持";

#[tauri::command]
pub fn media_press_key(_command: String) -> Result<(), String> {
    Err(UNSUPPORTED_REASON.to_string())
}

#[tauri::command]
pub fn netease_focus() -> Result<(), String> {
    Err(UNSUPPORTED_REASON.to_string())
}
