//! 非 Windows 平台的桌面台球（桌面图标操作）降级实现。

#![allow(dead_code)]

use serde::{Deserialize, Serialize};

const UNSUPPORTED_REASON: &str = "桌面台球直接操作 SysListView32 桌面图标，仅支持 Windows；macOS 首版不支持";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopIconCell {
    pub index: i32,
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopIconLayout {
    pub visible: bool,
    pub area_x: i32,
    pub area_y: i32,
    pub area_w: i32,
    pub area_h: i32,
    pub cells: Vec<DesktopIconCell>,
    pub error: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IconMove {
    pub index: i32,
    pub x: i32,
    pub y: i32,
}

#[tauri::command]
pub fn desktop_icons_begin_game() -> DesktopIconLayout {
    DesktopIconLayout {
        visible: false,
        area_x: 0,
        area_y: 0,
        area_w: 0,
        area_h: 0,
        cells: Vec::new(),
        error: Some(UNSUPPORTED_REASON.to_string()),
    }
}

#[tauri::command]
pub fn desktop_icons_move(_moves: Vec<IconMove>) -> Result<(), String> {
    Err(UNSUPPORTED_REASON.to_string())
}

#[tauri::command]
pub fn desktop_icons_restore() -> Result<(), String> {
    // 从未开启台球局（GAME_ACTIVE 恒 false），无图标位置被改动，无需恢复。
    Ok(())
}

#[tauri::command]
pub fn desktop_icons_available() -> bool {
    false
}

pub fn restore_desktop_on_startup() {
    // 非 Windows 从未修改桌面图标位置，启动时无需恢复。
}
