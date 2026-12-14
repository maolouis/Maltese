//! Persistent state and lifecycle events for the desktop pinned window.
//!
//! The file in `data/pinned-window.json` is the authority.  The in-memory
//! copy is only a cache used by the window commands and is always updated
//! after the file has been written successfully.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager};

const STATE_SCHEMA_VERSION: u32 = 2;
const STATE_FILE_NAME: &str = "pinned-window.json";
const FALLBACK_PAGE: &str = "builtin:assistant";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PinnedWindowState {
    pub schema_version: u32,
    pub pinned: bool,
    pub page_id: String,
    pub plugin_id: Option<String>,
    #[serde(deserialize_with = "deserialize_updated_at")]
    pub updated_at: String,
    #[serde(default)]
    pub generation: u64,
    #[serde(default)]
    pub disabled_plugin_ids: Vec<String>,
}

impl Default for PinnedWindowState {
    fn default() -> Self {
        Self {
            schema_version: STATE_SCHEMA_VERSION,
            pinned: false,
            page_id: FALLBACK_PAGE.to_string(),
            plugin_id: None,
            updated_at: String::new(),
            generation: 0,
            disabled_plugin_ids: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PinnedPageSnapshot {
    pub pinned: bool,
    pub page_id: String,
    pub plugin_id: Option<String>,
    pub fallback: bool,
    pub invalid_reason: Option<String>,
    pub generation: u64,
    pub updated_at: String,
}

static STATE: OnceLock<Mutex<PinnedWindowState>> = OnceLock::new();
static LAST_FAILURE: OnceLock<Mutex<Option<String>>> = OnceLock::new();

fn state_lock() -> &'static Mutex<PinnedWindowState> {
    STATE.get_or_init(|| Mutex::new(load_from_path(&state_path()).unwrap_or_default()))
}

fn failure_lock() -> &'static Mutex<Option<String>> {
    LAST_FAILURE.get_or_init(|| Mutex::new(None))
}

fn now_iso() -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis())
        .unwrap_or(0);
    let seconds = millis / 1000;
    let days = (seconds / 86_400) as i64;
    let day_seconds = seconds % 86_400;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    let year = year + if month <= 2 { 1 } else { 0 };
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        day_seconds / 3600,
        (day_seconds / 60) % 60,
        day_seconds % 60,
        millis % 1000
    )
}

fn deserialize_updated_at<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Value::deserialize(deserializer)?;
    Ok(match value {
        Value::String(value) => value,
        Value::Number(value) => value.to_string(),
        _ => String::new(),
    })
}

pub fn state_path() -> PathBuf {
    crate::paths::data_root().join(STATE_FILE_NAME)
}

fn normalize_page(value: &str) -> Result<String, String> {
    let value = value.trim();
    if value.is_empty() {
        return Err("固定页 id 不能为空".to_string());
    }
    const BUILTINS: [&str; 4] = ["chat", "todo", "music", "assistant"];
    if BUILTINS.contains(&value) {
        return Ok(format!("builtin:{value}"));
    }
    if let Some(id) = value.strip_prefix("builtin:") {
        if BUILTINS.contains(&id) {
            return Ok(value.to_string());
        }
        return Err(format!("未知的内置固定页：{id}"));
    }
    if let Some(id) = value.strip_prefix("plugin:") {
        if valid_plugin_id(id) {
            return Ok(value.to_string());
        }
        return Err(format!("插件 id 不合法：{id}"));
    }
    Err(format!("无法识别的固定页：{value}"))
}

fn valid_plugin_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
        && !value.starts_with('.')
        && !value.contains("..")
}

fn plugin_embed_reason(id: &str) -> Option<&'static str> {
    match id {
        "relationship" => Some("旧版 relationship 已停用，请改用 relation"),
        _ => None,
    }
}

// Billiards has a fixed-window information card rather than an embedded view.
fn startup_invalid_reason(id: &str, disabled: bool, installed: bool, embeddable: bool) -> Option<&'static str> {
    if let Some(reason) = plugin_embed_reason(id) { return Some(reason); }
    if disabled { return Some("插件已停用"); }
    if id == "billiards" { return None; }
    if !installed { return Some("插件未安装"); }
    if !embeddable { return Some("插件没有可嵌入界面"); }
    None
}

fn state_from_value(value: Value) -> Option<PinnedWindowState> {
    if let Value::String(page) = value {
        return normalize_page(&page).ok().map(|page_id| PinnedWindowState {
            schema_version: STATE_SCHEMA_VERSION,
            pinned: true,
            plugin_id: page_id.strip_prefix("plugin:").map(str::to_string),
            page_id,
            updated_at: now_iso(),
            ..Default::default()
        });
    }
    let mut value = value;
    if let Value::Object(ref mut object) = value {
        // Stage-A v1 documents omitted `pinned`; they represented an active
        // fixed page and therefore migrate as pinned=true.
        if !object.contains_key("pinned") {
            object.insert("pinned".to_string(), Value::Bool(true));
        }
    }
    let mut state: PinnedWindowState = serde_json::from_value(value).ok()?;
    let normalized = normalize_page(&state.page_id).ok()?;
    state.page_id = normalized.clone();
    state.plugin_id = normalized.strip_prefix("plugin:").map(str::to_string);
    state.schema_version = STATE_SCHEMA_VERSION;
    if state.updated_at.is_empty() {
        state.updated_at = now_iso();
    }
    Some(state)
}

fn load_from_path(path: &Path) -> Option<PinnedWindowState> {
    let content = fs::read_to_string(path).ok()?;
    let value = serde_json::from_str::<Value>(&content).ok()?;
    state_from_value(value)
}

fn atomic_write(path: &Path, state: &PinnedWindowState) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "固定页状态目录不存在".to_string())?;
    fs::create_dir_all(parent).map_err(|error| format!("创建固定页状态目录失败：{error}"))?;
    let tmp = parent.join(format!(".{STATE_FILE_NAME}.{}.tmp", std::process::id()));
    let body = serde_json::to_vec_pretty(state).map_err(|error| format!("序列化固定页状态失败：{error}"))?;
    fs::write(&tmp, body).map_err(|error| format!("写入固定页状态临时文件失败：{error}"))?;
    if let Err(error) = fs::rename(&tmp, path) {
        // Windows cannot replace an existing file with rename.  Keep the
        // normal path atomic and use a narrow fallback only for replacement.
        let _ = fs::remove_file(path);
        fs::rename(&tmp, path).map_err(|second| format!("替换固定页状态失败：{error}; {second}"))?;
    }
    Ok(())
}

fn snapshot_locked(state: &PinnedWindowState) -> PinnedPageSnapshot {
    PinnedPageSnapshot {
        pinned: state.pinned,
        page_id: state.page_id.clone(),
        plugin_id: state.plugin_id.clone(),
        fallback: failure_lock().lock().ok().and_then(|value| value.clone()).is_some(),
        invalid_reason: failure_lock().lock().ok().and_then(|value| value.clone()),
        generation: state.generation,
        updated_at: state.updated_at.clone(),
    }
}

fn emit_state(app: &AppHandle, id: &str, state: &str, generation: u64, reason: &str) {
    let payload = json!({ "id": id, "state": state, "generation": generation, "reason": reason });
    let _ = app.emit("maltese-plugin-state-changed", payload.clone());
    let _ = app.emit("maltese-plugin-list-changed", payload);
}

pub fn current_snapshot() -> PinnedPageSnapshot {
    state_lock().lock().map(|state| snapshot_locked(&state)).unwrap_or(PinnedPageSnapshot {
        pinned: false,
        page_id: FALLBACK_PAGE.to_string(),
        plugin_id: None,
        fallback: false,
        invalid_reason: None,
        generation: 0,
        updated_at: String::new(),
    })
}

pub fn disabled_plugins() -> Vec<String> {
    state_lock().lock().map(|state| state.disabled_plugin_ids.clone()).unwrap_or_default()
}

fn set_page(app: &AppHandle, page: &str, pinned: bool, _reason: &str) -> Result<PinnedPageSnapshot, String> {
    let mut page_id = normalize_page(page)?;
    let mut plugin_id = page_id.strip_prefix("plugin:").map(str::to_string);
    let plugin = plugin_id.as_deref().and_then(|id| crate::plugins::list_plugins(app.clone()).ok().and_then(|list| list.plugins.into_iter().find(|plugin| plugin.id == id)));
    let mut state = state_lock().lock().map_err(|_| "固定页状态锁已损坏".to_string())?;
    let invalid_reason = plugin_id.as_deref().and_then(|id| {
        let disabled = state.disabled_plugin_ids.iter().any(|item| item == id);
        let embeddable = plugin.as_ref().map(|item| item.builtin || item.ui.as_deref().map(|ui| !ui.trim().is_empty()).unwrap_or(false)).unwrap_or(false);
        startup_invalid_reason(id, disabled, plugin.is_some(), embeddable)
    });
    if invalid_reason.is_some() {
        page_id = FALLBACK_PAGE.to_string();
        plugin_id = None;
    }
    let next = PinnedWindowState {
        schema_version: STATE_SCHEMA_VERSION,
        pinned,
        page_id: page_id.clone(),
        plugin_id,
        updated_at: now_iso(),
        generation: state.generation.saturating_add(1),
        disabled_plugin_ids: state.disabled_plugin_ids.clone(),
    };
    atomic_write(&state_path(), &next)?;
    *state = next;
    if let Ok(mut failure) = failure_lock().lock() { *failure = invalid_reason.map(str::to_string); }
    let snapshot = snapshot_locked(&state);
    let _ = app.emit("maltese-pinned-page", json!({ "page": page_id, "snapshot": snapshot }));
    Ok(snapshot)
}

#[tauri::command]
pub async fn pin_page_to_desktop(app: AppHandle, page: String) -> Result<(), String> {
    let snapshot = set_page(&app, &page, true, "pinned")?;
    let window = crate::window_factory::ensure(&app, "pinned")?;
    crate::start_taskbar_watch(app.clone());
    let _ = crate::place_pinned_window(&app);
    let _ = window.unminimize();
    window.show().map_err(|error| error.to_string())?;
    let _ = window.set_always_on_top(true);
    crate::apply_pinned_taskbar_style(&window);
    let _ = window.set_focus();
    let _ = window.emit("maltese-pinned-page", json!({ "page": snapshot.page_id, "snapshot": snapshot }));
    Ok(())
}

#[tauri::command]
pub fn set_pinned_page(app: AppHandle, page: String) -> Result<PinnedPageSnapshot, String> {
    set_page(&app, &page, true, "changed")
}

#[tauri::command]
pub fn get_pinned_page() -> Option<String> {
    let state = state_lock().lock().ok()?;
    state.pinned.then(|| state.page_id.clone())
}

#[tauri::command]
pub fn get_pinned_page_snapshot() -> PinnedPageSnapshot {
    current_snapshot()
}

#[tauri::command]
pub fn unpin_page_from_desktop(app: AppHandle) -> Result<(), String> {
    let _ = set_page(&app, FALLBACK_PAGE, false, "unpinned")?;
    if let Some(window) = app.get_webview_window("pinned") {
        let _ = window.hide();
    }
    let _ = app.emit("maltese-unpinned-page", json!({}));
    Ok(())
}

#[tauri::command]
pub fn get_disabled_plugins() -> Vec<String> {
    disabled_plugins()
}

#[tauri::command]
pub fn set_plugin_enabled(app: AppHandle, id: String, enabled: bool) -> Result<(), String> {
    if !valid_plugin_id(&id) { return Err("插件 id 无效".to_string()); }
    let mut state = state_lock().lock().map_err(|_| "固定页状态锁已损坏".to_string())?;
    let mut disabled = state.disabled_plugin_ids.clone();
    if enabled { disabled.retain(|item| item != &id); } else if !disabled.contains(&id) { disabled.push(id.clone()); }
    disabled.sort();
    let generation = state.generation.saturating_add(1);
    let mut next = state.clone();
    next.disabled_plugin_ids = disabled;
    next.generation = generation;
    next.updated_at = now_iso();
    if !enabled && next.pinned && next.plugin_id.as_deref() == Some(id.as_str()) {
        next.page_id = FALLBACK_PAGE.to_string();
        next.plugin_id = None;
        if let Ok(mut failure) = failure_lock().lock() { *failure = Some(format!("插件 {id} 已停用")); }
        let _ = app.emit("maltese-pinned-page-invalidated", json!({ "pageId": format!("plugin:{id}"), "pluginId": id, "state": "disabled", "fallback": FALLBACK_PAGE, "generation": next.generation, "updatedAt": next.updated_at.clone() }));
    }
    atomic_write(&state_path(), &next)?;
    *state = next;
    emit_state(&app, &id, if enabled { "enabled" } else { "disabled" }, generation, "user");
    Ok(())
}

/// Called by the plugin manager after install/remove.  Removal of the current
/// page immediately falls back to the built-in assistant page.
pub fn plugin_lifecycle_changed(app: &AppHandle, id: &str, lifecycle: &str, reason: &str) {
    let Ok(mut state) = state_lock().lock() else { return; };
    let generation = state.generation.saturating_add(1);
    let current = state.page_id.clone();
    let hit = state.pinned && state.plugin_id.as_deref() == Some(id);
    let mut next = state.clone();
    next.generation = generation;
    next.updated_at = now_iso();
    if hit && matches!(lifecycle, "removed" | "disabled") {
        next.page_id = FALLBACK_PAGE.to_string();
        next.plugin_id = None;
        if let Ok(mut failure) = failure_lock().lock() { *failure = Some(format!("插件 {id} {lifecycle}")); }
        let _ = app.emit("maltese-pinned-page-invalidated", json!({ "pageId": current, "pluginId": id, "state": lifecycle, "fallback": FALLBACK_PAGE, "generation": next.generation, "updatedAt": next.updated_at.clone() }));
    }
    if atomic_write(&state_path(), &next).is_ok() { *state = next; }
    emit_state(app, id, lifecycle, generation, reason);
}

/// Read state before the first webview is shown and restore a valid pinned
/// window.  Invalid plugin pages are persisted as the assistant fallback.
pub fn restore_on_startup(app: &AppHandle) {
    let state = state_lock().lock().ok().map(|value| value.clone());
    let Some(state) = state else { return; };
    if !state.pinned { return; }
    if let Some(plugin_id) = state.plugin_id.as_deref() {
        let disabled = state.disabled_plugin_ids.iter().any(|item| item == plugin_id);
        let plugin = crate::plugins::list_plugins(app.clone()).ok().and_then(|list| list.plugins.into_iter().find(|plugin| plugin.id == plugin_id));
        let installed = plugin.is_some();
        let embeddable = plugin.as_ref().map(|plugin| plugin.builtin || plugin.ui.as_deref().map(|ui| !ui.trim().is_empty()).unwrap_or(false)).unwrap_or(false);
        let supported = plugin_embed_reason(plugin_id).is_none();
        if let Some(reason) = startup_invalid_reason(plugin_id, disabled, installed, embeddable) {
            if let Ok(mut failure) = failure_lock().lock() { *failure = Some(reason.to_string()); }
            let mut invalidation_version = (state.generation, state.updated_at.clone());
            if let Ok(mut current) = state_lock().lock() {
                let mut next = current.clone();
                next.page_id = FALLBACK_PAGE.to_string();
                next.plugin_id = None;
                next.generation = next.generation.saturating_add(1);
                next.updated_at = now_iso();
                invalidation_version = (next.generation, next.updated_at.clone());
                if atomic_write(&state_path(), &next).is_ok() { *current = next; }
            }
            let _ = app.emit("maltese-pinned-page-invalidated", json!({
                "pageId": format!("plugin:{plugin_id}"),
                "pluginId": plugin_id,
                "state": if !supported || !embeddable { "unsupported" } else if disabled { "disabled" } else { "missing" },
                "fallback": FALLBACK_PAGE,
                "reason": reason,
                "generation": invalidation_version.0,
                "updatedAt": invalidation_version.1,
            }));
        }
    }
    if let Ok(window) = crate::window_factory::ensure(app, "pinned") {
        let _ = crate::place_pinned_window(app);
        let _ = window.show();
        let _ = window.set_always_on_top(true);
        crate::apply_pinned_taskbar_style(&window);
        let _ = window.emit("maltese-pinned-page", json!({ "page": current_snapshot().page_id, "snapshot": current_snapshot() }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_legacy_and_plugin_ids() {
        assert_eq!(normalize_page("chat").unwrap(), "builtin:chat");
        assert_eq!(normalize_page("builtin:assistant").unwrap(), "builtin:assistant");
        assert_eq!(normalize_page("plugin:demo_1").unwrap(), "plugin:demo_1");
        assert!(normalize_page("plugin:../bad").is_err());
    }

    #[test]
    fn corrupted_file_is_ignored() {
        let path = std::env::temp_dir().join(format!("maltese-pinned-corrupt-{}.json", std::process::id()));
        fs::write(&path, "not-json").unwrap();
        assert!(load_from_path(&path).is_none());
        let _ = fs::remove_file(path);
    }

    #[test]
    fn atomic_write_roundtrip() {
        let dir = std::env::temp_dir().join(format!("maltese-pinned-atomic-{}", std::process::id()));
        let path = dir.join(STATE_FILE_NAME);
        let state = PinnedWindowState { schema_version: STATE_SCHEMA_VERSION, pinned: true, page_id: "builtin:assistant".into(), updated_at: "2026-12-13T00:00:00.000Z".into(), ..Default::default() };
        atomic_write(&path, &state).unwrap();
        assert_eq!(load_from_path(&path).unwrap().page_id, "builtin:assistant");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn legacy_bare_and_v1_documents_migrate() {
        let bare = state_from_value(Value::String("todo".into())).unwrap();
        assert_eq!(bare.page_id, "builtin:todo");
        assert!(bare.pinned);
        let v1 = serde_json::json!({
            "schemaVersion": 1,
            "pageId": "plugin:demo",
            "updatedAt": "2026-12-13T00:00:00.000Z"
        });
        let migrated = state_from_value(v1).unwrap();
        assert!(migrated.pinned);
        assert_eq!(migrated.plugin_id.as_deref(), Some("demo"));
        assert_eq!(migrated.schema_version, STATE_SCHEMA_VERSION);
    }

    #[test]
    fn billiards_is_explicitly_not_embeddable() {
        assert_eq!(startup_invalid_reason("billiards", false, true, false), None);
        assert_eq!(startup_invalid_reason("billiards", false, false, false), None);
        assert_eq!(startup_invalid_reason("billiards", true, true, false), Some("插件已停用"));
        assert_eq!(plugin_embed_reason("other"), None);
        assert!(normalize_page("plugin:billiards").is_ok());
    }

    #[test]
    fn legacy_relationship_is_explicitly_not_embeddable() {
        assert_eq!(plugin_embed_reason("relationship"), Some("旧版 relationship 已停用，请改用 relation"));
        assert!(startup_invalid_reason("relationship", false, true, true).is_some());
        assert_eq!(startup_invalid_reason("other", false, false, false), Some("插件未安装"));
        assert_eq!(startup_invalid_reason("other", true, true, true), Some("插件已停用"));
    }
}
