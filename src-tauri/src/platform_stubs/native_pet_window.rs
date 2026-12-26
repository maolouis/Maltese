//! 非 Windows 原生分层窗口（D2D / DirectComposition）类型桩。
//!
//! 仅供跨平台的 `native_pet_lifecycle` 几何/门控状态机引用；非 Windows 上
//! `NativeWindow::start` 永远返回不支持，`native_pet_lifecycle::request_start`
//! 也已在非 Windows 门控为空操作，因此不会创建任何原生句柄。

#![allow(dead_code)]

use crate::geometry_authority::{ActionBoxTable, Authority, Rect};
use crate::pet_asset_catalog::Frame;
use crate::pet_characters::{PetCharacter, PetLibrary};
use std::sync::{mpsc, Arc, RwLock};

const UNSUPPORTED_REASON: &str = "原生分层窗口（DirectComposition）仅支持 Windows，macOS 使用 Web 渲染";

#[derive(Debug, PartialEq, Eq)]
pub enum Gesture {
    Click,
    DoubleClick,
    RightClick,
    Drag,
    GeometryChanged,
}

#[derive(Clone)]
pub struct MonitorSnapshotEntry {
    pub key: String,
    pub dpi: u32,
    pub rect: Rect,
}

pub type MonitorSnapshot = Arc<RwLock<Vec<MonitorSnapshotEntry>>>;

pub struct WindowConfig {
    pub authority: Arc<Authority>,
    pub boxes: ActionBoxTable,
    pub source_bounds: Rect,
    pub frames: Vec<Frame>,
    pub box_key: String,
    pub generation: u64,
    pub monitors: MonitorSnapshot,
    pub events: mpsc::Sender<Gesture>,
    pub initially_visible: bool,
    pub library: Option<PetLibrary>,
}

pub struct NativeWindow {
    generation: u64,
}

impl NativeWindow {
    pub fn start(_config: WindowConfig) -> Result<Self, String> {
        Err(UNSUPPORTED_REASON.to_string())
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn select(&self, _generation: u64, _character: PetCharacter, _state: &str) {}

    pub fn show(&self) -> Result<(), String> {
        Err(UNSUPPORTED_REASON.to_string())
    }

    pub fn close_or_return(self) -> Result<(), (String, Self)> {
        Ok(())
    }
}

pub fn hit_test(alpha: &[u8], width: u32, height: u32, x: i32, y: i32) -> bool {
    if x < 0 || y < 0 || x >= width as i32 || y >= height as i32 {
        return false;
    }
    let index = (y as u32 * width + x as u32) as usize;
    alpha.get(index).copied().unwrap_or(0) > 16
}
