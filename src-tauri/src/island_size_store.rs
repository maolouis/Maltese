//! 展开面板尺寸持久化（schema v2）。
//!
//! 存的是**面板内容逻辑像素**，不是窗口外框：窗口宽高还会随小狗槽尺寸、
//! 面板朝上/朝下变化。旧版 v1 只写了外框宽高，且会被默认展开尺寸覆盖污染，
//! 因此 v2 显式要求 `explicit = true`，legacy / 非显式记录一律忽略。
//!
//! 文件与 `island-rect.json` 同目录，原子写（临时文件 + rename）。

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub const PANEL_WIDTH_MIN: f64 = 200.0;
pub const PANEL_WIDTH_MAX: f64 = 2400.0;
pub const PANEL_HEIGHT_MIN: f64 = 220.0;
pub const PANEL_HEIGHT_MAX: f64 = 960.0;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandSizeSnapshot {
    pub version: u8,
    pub panel_width: f64,
    pub panel_height: f64,
    pub explicit: bool,
    pub updated_at: u64,
}

#[derive(Clone, Debug, PartialEq)]
pub enum LoadOutcome {
    Missing,
    Loaded(IslandSizeSnapshot),
    /// v1 / 没有 explicit=true：不是用户真实拖拽的结果，不能迁移。
    LegacyV1,
    /// JSON 损坏 / 字段非法。
    Invalid,
}

pub fn size_path() -> PathBuf {
    // 与 island-rect.json 同目录，跟随数据目录迁移，避免尺寸落到旧目录。
    crate::island_rect_store::snapshot_path().with_file_name("island-size.json")
}

/// 面板尺寸边界钳制；NaN / infinity 回退到最小尺寸。
pub fn clamp_panel_size(width: f64, height: f64) -> (f64, f64) {
    let width = if width.is_finite() {
        width.clamp(PANEL_WIDTH_MIN, PANEL_WIDTH_MAX)
    } else {
        PANEL_WIDTH_MIN
    };
    let height = if height.is_finite() {
        height.clamp(PANEL_HEIGHT_MIN, PANEL_HEIGHT_MAX)
    } else {
        PANEL_HEIGHT_MIN
    };
    (width, height)
}

/// 拖拽记录专用：原始值必须完整落在边界内，超出边界拒绝记账（不悄悄钳制）。
pub fn panel_size_is_accepted(width: f64, height: f64) -> bool {
    width.is_finite()
        && height.is_finite()
        && (PANEL_WIDTH_MIN..=PANEL_WIDTH_MAX).contains(&width)
        && (PANEL_HEIGHT_MIN..=PANEL_HEIGHT_MAX).contains(&height)
}

/// 面板逻辑尺寸 → 窗口逻辑尺寸。
/// above: 窗口高 = max(狗槽高, 面板高)；below: 窗口高 = 狗槽高 + gap + 面板高。
pub fn panel_to_window(
    panel_width: f64,
    panel_height: f64,
    below: bool,
    slot_width: f64,
    slot_height: f64,
    gap: f64,
) -> (f64, f64) {
    let width = slot_width + gap + panel_width;
    let height = if below {
        slot_height + gap + panel_height
    } else {
        slot_height.max(panel_height)
    };
    (width, height)
}

/// 窗口逻辑尺寸 → 面板逻辑尺寸（panel_to_window 的逆函数）。
pub fn window_to_panel(
    window_width: f64,
    window_height: f64,
    below: bool,
    slot_width: f64,
    slot_height: f64,
    gap: f64,
) -> (f64, f64) {
    let panel_width = window_width - slot_width - gap;
    let panel_height = if below {
        window_height - slot_height - gap
    } else {
        window_height
    };
    (panel_width, panel_height)
}

/// 读快照：文件不存在 / 损坏 / v1 / explicit != true 均返回可区分的失败值。
pub fn load(path: &Path) -> LoadOutcome {
    let Ok(text) = std::fs::read_to_string(path) else {
        return LoadOutcome::Missing;
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(text.trim_start_matches('\u{feff}'))
    else {
        return LoadOutcome::Invalid;
    };
    let version = value.get("version").and_then(serde_json::Value::as_u64);
    let explicit = value.get("explicit").and_then(serde_json::Value::as_bool);
    if version != Some(2) || explicit != Some(true) {
        return LoadOutcome::LegacyV1;
    }
    let panel_width = value
        .get("panelWidth")
        .and_then(serde_json::Value::as_f64);
    let panel_height = value
        .get("panelHeight")
        .and_then(serde_json::Value::as_f64);
    let (Some(panel_width), Some(panel_height)) = (panel_width, panel_height) else {
        return LoadOutcome::Invalid;
    };
    if !panel_width.is_finite() || !panel_height.is_finite() {
        return LoadOutcome::Invalid;
    }
    let updated_at = value
        .get("updatedAt")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or_default();
    let (panel_width, panel_height) = clamp_panel_size(panel_width, panel_height);
    LoadOutcome::Loaded(IslandSizeSnapshot {
        version: 2,
        panel_width,
        panel_height,
        explicit: true,
        updated_at,
    })
}

/// 原子写：先写 `path.tmp`，再 rename 覆盖。
pub fn save(path: &Path, snapshot: &IslandSizeSnapshot) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| format!("mkdir: {error}"))?;
    }
    let text =
        serde_json::to_string_pretty(snapshot).map_err(|error| format!("serialize: {error}"))?;
    let mut tmp = path.to_path_buf();
    tmp.set_extension("json.tmp");
    std::fs::write(&tmp, text).map_err(|error| format!("write tmp: {error}"))?;
    std::fs::rename(&tmp, path).map_err(|error| format!("rename: {error}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_path(name: &str) -> PathBuf {
        let mut path = std::env::temp_dir();
        path.push(format!(
            "island-size-test-{name}-{}.json",
            std::process::id()
        ));
        path
    }

    fn sample() -> IslandSizeSnapshot {
        IslandSizeSnapshot {
            version: 2,
            panel_width: 460.0,
            panel_height: 520.0,
            explicit: true,
            updated_at: 1_700_000_000_000,
        }
    }

    #[test]
    fn island_size_v2_roundtrip_is_atomic_and_lossless() {
        let path = temp_path("roundtrip");
        save(&path, &sample()).expect("save");
        assert_eq!(load(&path), LoadOutcome::Loaded(sample()));
        let mut tmp = path.clone();
        tmp.set_extension("json.tmp");
        assert!(!tmp.exists());
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn island_size_legacy_v1_is_ignored_without_migration() {
        let path = temp_path("legacy");
        std::fs::write(
            &path,
            r#"{"width":729,"height":520,"updatedAt":1700000000000}"#,
        )
        .expect("write");
        assert_eq!(load(&path), LoadOutcome::LegacyV1);

        std::fs::write(
            &path,
            r#"{"version":2,"panelWidth":460,"panelHeight":520,"explicit":false,"updatedAt":1}"#,
        )
        .expect("write");
        assert_eq!(load(&path), LoadOutcome::LegacyV1);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn island_size_corrupt_file_is_ignored() {
        let path = temp_path("corrupt");
        assert_eq!(load(&path), LoadOutcome::Missing);
        std::fs::write(&path, b"{not json").expect("write");
        assert_eq!(load(&path), LoadOutcome::Invalid);
        std::fs::write(
            &path,
            r#"{"version":2,"panelWidth":"wide","panelHeight":520,"explicit":true,"updatedAt":1}"#,
        )
        .expect("write");
        assert_eq!(load(&path), LoadOutcome::Invalid);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn island_size_boundaries_clamp_and_reject_out_of_range_drag() {
        assert_eq!(clamp_panel_size(100.0, 100.0), (200.0, 220.0));
        assert_eq!(clamp_panel_size(9999.0, 9999.0), (2400.0, 960.0));
        assert_eq!(clamp_panel_size(f64::NAN, f64::INFINITY), (200.0, 220.0));
        assert!(panel_size_is_accepted(200.0, 220.0));
        assert!(panel_size_is_accepted(2400.0, 960.0));
        assert!(!panel_size_is_accepted(199.0, 520.0));
        assert!(!panel_size_is_accepted(460.0, 219.0));
    }

    #[test]
    fn island_size_panel_window_roundtrip_is_subpixel_above_and_below() {
        let (slot_w, slot_h, gap) = (152.0, 128.0, 8.0);
        for below in [false, true] {
            let panel = (460.0, 520.0);
            let window = panel_to_window(panel.0, panel.1, below, slot_w, slot_h, gap);
            let back = window_to_panel(window.0, window.1, below, slot_w, slot_h, gap);
            assert!((back.0 - panel.0).abs() <= 1.0);
            assert!((back.1 - panel.1).abs() <= 1.0);
        }
        // 面板低于狗槽高时，above 窗口仍至少装下狗槽；逆变换会得到狗槽高。
        let window = panel_to_window(320.0, 220.0, false, slot_w, slot_h, gap);
        assert_eq!(window.1, slot_h.max(220.0));
    }
}
