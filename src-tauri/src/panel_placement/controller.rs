//! In-memory protection for panel drafts when journal or primary writes fail.
use super::{PanelLifecycle, PanelLifecycleEffect, PersistenceState};

#[derive(Default)]
pub struct PendingDraft {
    bytes: Option<Vec<u8>>,
    revision: u64,
}

impl PendingDraft {
    pub fn bytes(&self) -> Option<&[u8]> {
        self.bytes.as_deref()
    }

    /// Retain the exact pending data until both durable writes succeed.
    pub fn save_with<F>(
        &mut self,
        lifecycle: &mut PanelLifecycle,
        bytes: Vec<u8>,
        mut write: F,
    ) -> Result<Vec<PanelLifecycleEffect>, String>
    where
        F: FnMut(bool, &[u8]) -> Result<(), String>,
    {
        self.bytes = Some(bytes);
        let mut retention = lifecycle.retention();
        retention.unsaved_changes = true;
        retention.persistence = PersistenceState::InFlight;
        lifecycle.update_retention(retention);
        let data = self.bytes.as_deref().expect("pending draft installed");
        let result = write(true, data)
            .map_err(|e| format!("journal write failed: {e}"))
            .and_then(|()| {
                write(false, data).map_err(|e| format!("primary write failed after journal: {e}"))
            });
        match result {
            Ok(()) => {
                self.bytes = None;
                self.revision = self.revision.saturating_add(1);
                retention.unsaved_changes = false;
                retention.persistence = PersistenceState::Idle;
                Ok(lifecycle.update_retention(retention))
            }
            Err(error) => {
                retention.persistence = PersistenceState::Failed;
                lifecycle.update_retention(retention);
                eprintln!("PANEL_PERSISTENCE_FAILED {error}");
                Err(error)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn destroy_waits_for_manager_removal_before_reopening() {
        let mut lifecycle = PanelLifecycle::new(10);
        lifecycle.open();
        let generation = lifecycle.generation();
        lifecycle.complete_create(generation, CreateCompletion::Created);
        lifecycle.close(0);
        assert_eq!(lifecycle.state(), PanelLifecycleState::Destroying);
        lifecycle.open();
        let (done, effects) = confirm_destroy(&mut lifecycle, generation, true);
        assert!(!done);
        assert!(effects.is_empty());
        assert_eq!(lifecycle.generation(), generation);
        let (done, effects) = confirm_destroy(&mut lifecycle, generation, false);
        assert!(done);
        assert!(matches!(
            effects.first(),
            Some(PanelLifecycleEffect::CreateWindow { .. })
        ));
        assert!(lifecycle.generation().get() > generation.get());
        assert!(!confirm_destroy(&mut lifecycle, generation, false).0);
    }

    #[test]
    fn partial_write_keeps_data_and_blocks_destruction() {
        let mut lifecycle = PanelLifecycle::new(10);
        let mut pending = PendingDraft::default();
        let mut calls = Vec::new();
        let error = pending
            .save_with(&mut lifecycle, b"draft".to_vec(), |journal, data| {
                calls.push((journal, data.to_vec()));
                if journal {
                    Ok(())
                } else {
                    Err("disk full".into())
                }
            })
            .unwrap_err();
        assert!(error.contains("primary write failed after journal"));
        assert_eq!(calls.len(), 2);
        assert_eq!(pending.bytes(), Some(&b"draft"[..]));
        assert!(lifecycle.retention().unsaved_changes);
        assert_eq!(lifecycle.retention().persistence, PersistenceState::Failed);
        pending
            .save_with(&mut lifecycle, b"draft".to_vec(), |_, _| Ok(()))
            .unwrap();
        assert_eq!(pending.bytes(), None);
        assert!(!lifecycle.retention().is_blocked());
    }

    #[test]
    fn retry_after_each_failed_write_keeps_latest_bytes_and_revision() {
        for fail_journal in [true, false] {
            let mut lifecycle = PanelLifecycle::new(10);
            let mut pending = PendingDraft::default();
            assert!(pending.save_with(&mut lifecycle, b"old".to_vec(), |journal, _| {
                if journal == fail_journal { Err("disk full".into()) } else { Ok(()) }
            }).is_err());
            assert!(retention_preserves_pending(true, true, PersistenceState::Failed));
            assert!(retention_preserves_pending(true, true, PersistenceState::InFlight));
            assert!(!retention_preserves_pending(true, false, PersistenceState::Idle));
            assert_eq!(pending.revision, 0);
            let mut written = Vec::new();
            pending.save_with(&mut lifecycle, b"new".to_vec(), |_, bytes| {
                written.push(bytes.to_vec()); Ok(())
            }).unwrap();
            assert_eq!(written, vec![b"new".to_vec(), b"new".to_vec()]);
            assert_eq!(pending.revision, 1);
            assert!(pending.bytes().is_none());
        }
    }

    #[test]
    fn access_bounds_and_clean_reopen() {
        assert!(authorized("panel", true));
        assert!(authorized("main", false));
        assert!(!authorized("plugin", false));
        assert!(!authorized("main", true));
        assert!(valid_draft_size(&"x".repeat(MAX_DRAFT_BYTES)));
        assert!(!valid_draft_size(&"中".repeat(MAX_DRAFT_BYTES / 3 + 1)));
        let root = crate::state_store::unique_path(&std::env::temp_dir().join("panel-draft-test"), "case");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("panel-draft.json.journal"), "saved").unwrap();
        let recovered = load_draft_files(&root, 1).unwrap();
        assert!(recovered.dirty);
        std::fs::write(root.join("panel-draft.json"), "saved").unwrap();
        let clean = load_draft_files(&root, 1).unwrap();
        assert!(!clean.dirty);
        assert_eq!(clean.source, "journal");
        assert_eq!(clean.data.as_deref(), Some("saved"));
    }
    #[test]
    fn geometry_change_does_not_revoke_draft_generation() {
        use crate::geometry_authority::{Authority, DogSlot, Intent, Rect};
        let mut lifecycle = PanelLifecycle::new(10);
        lifecycle.open();
        let generation = lifecycle.generation().get();
        let authority = Authority::new(DogSlot::new(Rect::new(10, 10, 100, 100), "m", 96, "idle").unwrap());
        let epoch = authority.begin(Intent::Drag).unwrap();
        authority.cancel(epoch).unwrap();
        assert!(valid_generation(&lifecycle, generation));
        let mut pending = PendingDraft::default();
        pending.save_with(&mut lifecycle, b"draft".to_vec(), |_, _| Ok(())).unwrap();
        assert_eq!(pending.revision, 1);
        assert!(lifecycle.request_measurement().is_some());
    }
}

use super::{
    CreateCompletion, MeasurementResult, PanelLifecycleState, PanelMeasurement, PanelScreenStamp,
    Side,
};
use serde::Serialize;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
const MAX_DRAFT_BYTES: usize = 256 * 1024;
fn valid_draft_size(data: &str) -> bool { data.len() <= MAX_DRAFT_BYTES }
fn retention_preserves_pending(pending: bool, unsaved: bool, persistence: PersistenceState) -> bool {
    !pending || (unsaved && persistence != PersistenceState::Idle)
}

static CONTROLLER: OnceLock<Mutex<PanelLifecycle>> = OnceLock::new();
static CLOCK: OnceLock<Instant> = OnceLock::new();
static DRAFT: OnceLock<Mutex<PendingDraft>> = OnceLock::new();
fn draft() -> &'static Mutex<PendingDraft> {
    DRAFT.get_or_init(|| Mutex::new(PendingDraft::default()))
}
fn controller() -> &'static Mutex<PanelLifecycle> {
    CONTROLLER.get_or_init(|| Mutex::new(PanelLifecycle::new(60_000)))
}
fn now() -> u64 {
    CLOCK
        .get_or_init(Instant::now)
        .elapsed()
        .as_millis()
        .min(u64::MAX as u128) as u64
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PanelReply {
    status: &'static str,
    generation: u64,
    ticket: Option<u64>,
    epoch: u64,
    monitor: Option<crate::GeometryMonitorView>,
    placement: Option<super::ExecutablePlacement>,
    draft_revision: u64,
}
fn reply(
    app: &AppHandle,
    status: &'static str,
    state: &PanelLifecycle,
) -> Result<PanelReply, String> {
    let slot = crate::geometry_authority(app)
        .snapshot()
        .map_err(|e| e.to_string())?;
    let monitor = crate::monitor_view(app, &slot.monitor_key);
    Ok(PanelReply {
        status,
        generation: state.generation().get(),
        ticket: state.active_measurement_ticket().map(|t| t.serial),
        epoch: slot.epoch,
        monitor,
        placement: state.placement().cloned(),
        draft_revision: draft().lock().map_err(|e| e.to_string())?.revision,
    })
}
fn authorized(label: &str, panel_only: bool) -> bool {
    label == "panel" || (!panel_only && label == "main")
}
fn require_window(window: &tauri::WebviewWindow, panel_only: bool) -> Result<(), String> {
    if authorized(window.label(), panel_only) { Ok(()) } else { Err("unauthorized panel caller".into()) }
}
fn valid_generation(state: &PanelLifecycle, generation: u64) -> bool {
    state.generation().get() == generation
        && !matches!(state.state(), PanelLifecycleState::Closed | PanelLifecycleState::Destroying)
}
fn valid(app: &AppHandle, state: &PanelLifecycle, generation: u64, epoch: u64) -> bool {
    let authority = crate::geometry_authority(app);
    state.generation().get() == generation
        && authority
            .snapshot()
            .map(|s| s.epoch == epoch)
            .unwrap_or(false)
        && authority
            .stats()
            .map(|s| s.issued_epoch == epoch)
            .unwrap_or(false)
}
// Only manager removal (which follows the runtime Destroyed event) acknowledges destruction.
fn confirm_destroy(
    lifecycle: &mut PanelLifecycle,
    generation: super::PanelGeneration,
    window_present: bool,
) -> (bool, Vec<PanelLifecycleEffect>) {
    if window_present
        || lifecycle.generation() != generation
        || lifecycle.state() != PanelLifecycleState::Destroying
    {
        return (false, Vec::new());
    }
    (true, lifecycle.complete_destroy(generation))
}

fn effects(app: AppHandle, pending: Vec<PanelLifecycleEffect>) {
    for effect in pending {
        match effect {
            PanelLifecycleEffect::CreateWindow { generation } => {
                let app = app.clone();
                std::thread::spawn(move || {
                    let result = crate::window_factory::ensure(&app, "panel");
                    if let Err(e) = &result {
                        eprintln!("PANEL_CREATE_FAILED {e}");
                        crate::native_pet_lifecycle::stop(&app);
                        crate::native_pet_lifecycle::restore_legacy(&app);
                        let _ = app.emit("maltese-open-shortcut-panel", ());
                    }
                    let next = match controller().lock() {
                        Ok(mut state) => state.complete_create(
                            generation,
                            if result.is_ok() {
                                CreateCompletion::Created
                            } else {
                                CreateCompletion::Failed
                            },
                        ),
                        Err(_) => return,
                    };
                    effects(app, next);
                });
            }
            PanelLifecycleEffect::RequestMeasurement { ticket } => {
                if let Ok(slot) = crate::geometry_authority(&app).snapshot() {
                    let _ = app.emit_to("panel", "maltese-panel-measure", serde_json::json!({"generation": ticket.generation.get(), "ticket": ticket.serial, "epoch": slot.epoch}));
                }
            }
            PanelLifecycleEffect::ArmTtl {
                ticket,
                deadline_ms,
            } => {
                let app = app.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(deadline_ms.saturating_sub(now())));
                    let next = match controller().lock() {
                        Ok(mut state) => state.on_ttl_expired(ticket, now()),
                        Err(_) => return,
                    };
                    effects(app, next);
                });
            }
            PanelLifecycleEffect::CancelTtl { .. } => {} // Ticket validation cancels pending callbacks.
            PanelLifecycleEffect::HideWindow { generation } => {
                if let Ok(s) = controller().lock() {
                    if s.generation() == generation && s.state() == PanelLifecycleState::HiddenWarm
                    {
                        if let Some(w) = app.get_webview_window("panel") {
                            if let Err(e) = w.hide() {
                                eprintln!("PANEL_HIDE_FAILED {e}");
                            }
                        }
                    }
                }
            }
            PanelLifecycleEffect::ShowWindow {
                generation,
                placement,
            }
            | PanelLifecycleEffect::RepositionWindow {
                generation,
                placement,
            } => {
                let next = if let Ok(mut s) = controller().lock() {
                    let matches_placement = s.generation() == generation
                        && s.state() == PanelLifecycleState::Visible
                        && s.placement() == Some(&placement);
                    let valid = matches_placement
                        && crate::geometry_authority(&app)
                            .snapshot()
                            .map(|v| v.epoch == placement.epoch)
                            .unwrap_or(false)
                        && crate::geometry_authority(&app)
                            .stats()
                            .map(|v| v.issued_epoch == placement.epoch)
                            .unwrap_or(false);
                    if valid {
                        if let Some(w) = app.get_webview_window("panel") {
                            let rect = placement.window_rect();
                            let result = w
                                .set_size(tauri::PhysicalSize::new(rect.width, rect.height))
                                .and_then(|_| {
                                    w.set_position(tauri::PhysicalPosition::new(rect.x, rect.y))
                                })
                                .and_then(|_| w.show());
                            if let Err(e) = result {
                                eprintln!("PANEL_POSITION_FAILED {e}");
                                let _ = w.hide();
                                s.placement_failed(generation)
                            } else {
                                Vec::new()
                            }
                        } else {
                            eprintln!("PANEL_POSITION_FAILED missing window");
                            s.placement_failed(generation)
                        }
                    } else if matches_placement {
                        s.placement_failed(generation)
                    } else {
                        Vec::new()
                    }
                } else {
                    Vec::new()
                };
                effects(app.clone(), next);
            }
            PanelLifecycleEffect::DestroyWindow { generation } => {
                let app2 = app.clone();
                std::thread::spawn(move || {
                    {
                        let s = match controller().lock() {
                            Ok(s) => s,
                            Err(_) => return,
                        };
                        if s.generation() != generation
                            || s.state() != PanelLifecycleState::Destroying
                        {
                            return;
                        }
                        if let Some(w) = app2.get_webview_window("panel") {
                            // destroy only queues a runtime message; it does not confirm removal.
                            if let Err(e) = w.destroy() {
                                eprintln!("PANEL_DESTROY_FAILED {e}");
                                return;
                            }
                        }
                    }
                    let deadline = Instant::now() + Duration::from_secs(8);
                    loop {
                        let (done, next) = {
                            let mut s = match controller().lock() {
                                Ok(s) => s,
                                Err(_) => return,
                            };
                            if s.generation() != generation
                                || s.state() != PanelLifecycleState::Destroying
                            {
                                return;
                            }
                            confirm_destroy(
                                &mut s,
                                generation,
                                app2.get_webview_window("panel").is_some(),
                            )
                        };
                        if done {
                            effects(app2, next);
                            return;
                        }
                        if Instant::now() >= deadline {
                            eprintln!("PANEL_DESTROY_UNCONFIRMED generation={}", generation.get());
                            return;
                        }
                        std::thread::sleep(Duration::from_millis(15));
                    }
                });
            }
        }
    }
}

pub fn open(app: &AppHandle) -> Result<PanelReply, String> {
    let (out, next) = {
        let mut state = controller().lock().map_err(|e| e.to_string())?;
        let next = state.open();
        (reply(app, "ok", &state)?, next)
    };
    effects(app.clone(), next);
    Ok(out)
}
pub fn geometry_changed(app: &AppHandle) {
    let next = controller().lock().ok().and_then(|mut state| state.request_measurement())
        .map(|ticket| vec![PanelLifecycleEffect::RequestMeasurement { ticket }]).unwrap_or_default();
    effects(app.clone(), next);
}
#[tauri::command]
pub fn panel_open(app: AppHandle, window: tauri::WebviewWindow) -> Result<PanelReply, String> {
    require_window(&window, false)?;
    if !crate::state_store::current_native_renderer() {
        return Err("native renderer disabled".into());
    }
    if window.label() == "panel" {
        let state = controller().lock().map_err(|e| e.to_string())?;
        return reply(&app, "ok", &state);
    }
    open(&app)
}
#[tauri::command]
pub fn panel_hide(app: AppHandle, window: tauri::WebviewWindow, generation: u64) -> Result<PanelReply, String> {
    require_window(&window, true)?;
    let (out, next) = {
        let mut s = controller().lock().map_err(|e| e.to_string())?;
        if !valid_generation(&s, generation) {
            return reply(&app, "stale", &s);
        }
        let next = s.close(now());
        (reply(&app, "ok", &s)?, next)
    };
    effects(app, next);
    Ok(out)
}
#[tauri::command]
pub fn panel_report_ready(
    app: AppHandle,
    window: tauri::WebviewWindow,
    generation: u64,
    epoch: u64,
) -> Result<PanelReply, String> {
    require_window(&window, true)?;
    let (out, next) = {
        let mut s = controller().lock().map_err(|e| e.to_string())?;
        if !valid(&app, &s, generation, epoch) {
            return reply(&app, "stale", &s);
        }
        let g = s.generation();
        let next = s.mark_content_ready(g);
        (reply(&app, "ok", &s)?, next)
    };
    effects(app, next);
    Ok(out)
}
#[tauri::command]
pub fn panel_report_metrics(
    app: AppHandle,
    window: tauri::WebviewWindow,
    generation: u64,
    ticket: u64,
    screen: PanelScreenStamp,
    content_width_dip: f64,
    content_height_dip: f64,
    insets_dip: [f64; 4],
    preferred: Option<String>,
) -> Result<PanelReply, String> {
    require_window(&window, true)?;
    let (out, next) = {
        let mut s = controller().lock().map_err(|e| e.to_string())?;
        if !valid(&app, &s, generation, screen.epoch)
            || s.active_measurement_ticket().map(|t| t.serial) != Some(ticket)
        {
            return reply(&app, "stale", &s);
        }
        let t = s.active_measurement_ticket().unwrap();
        let monitor = crate::geometry_monitor_area(&app, &screen.monitor_key)
            .ok_or("panel monitor unavailable")?;
        let measurement = PanelMeasurement {
            screen,
            content_width_dip,
            content_height_dip,
            insets_dip,
            preferred: preferred.as_deref().and_then(Side::parse),
        };
        let outcome =
            s.complete_measurement(t, crate::geometry_authority(&app), &monitor, &measurement);
        let status = match outcome.result {
            MeasurementResult::Accepted(_) => "ok",
            MeasurementResult::StaleTicket => "stale",
            MeasurementResult::Rejected(ref e) => {
                eprintln!("PANEL_MEASUREMENT_REJECTED {e}");
                "rejected"
            }
            MeasurementResult::Unavailable(ref reason) => {
                eprintln!("PANEL_PLACEMENT_UNAVAILABLE {reason:?}");
                "unavailable"
            }
        };
        (reply(&app, status, &s)?, outcome.effects)
    };
    effects(app, next);
    Ok(out)
}
#[tauri::command]
pub fn panel_set_retention(
    app: AppHandle,
    window: tauri::WebviewWindow,
    generation: u64,
    request_generating: bool,
    editing: bool,
    unsaved_changes: bool,
    persistence: String,
) -> Result<PanelReply, String> {
    require_window(&window, true)?;
    let (out, next) = {
        let mut s = controller().lock().map_err(|e| e.to_string())?;
        if !valid_generation(&s, generation) {
            return reply(&app, "stale", &s);
        }
        let persistence = match persistence.as_str() {
            "idle" => PersistenceState::Idle,
            "inFlight" => PersistenceState::InFlight,
            "timedOut" => PersistenceState::TimedOut,
            "failed" => PersistenceState::Failed,
            _ => return Err("invalid persistence state".into()),
        };
        if !retention_preserves_pending(draft().lock().map_err(|e| e.to_string())?.bytes().is_some(), unsaved_changes, persistence) {
            return Err("pending draft must remain protected".into());
        }
        let next = s.update_retention(super::RetentionState {
            request_generating,
            editing,
            unsaved_changes,
            persistence,
        });
        (reply(&app, "ok", &s)?, next)
    };
    effects(app, next);
    Ok(out)
}
#[tauri::command]
pub fn panel_destroy_ack(
    app: AppHandle,
    window: tauri::WebviewWindow,
    generation: u64,
    epoch: u64,
) -> Result<PanelReply, String> {
    require_window(&window, false)?;
    let (out, next) = {
        let mut s = controller().lock().map_err(|e| e.to_string())?;
        if !valid(&app, &s, generation, epoch)
            || s.state() != PanelLifecycleState::Destroying
            || app.get_webview_window("panel").is_some()
        {
            return reply(&app, "stale", &s);
        }
        let g = s.generation();
        let next = s.complete_destroy(g);
        (reply(&app, "ok", &s)?, next)
    };
    effects(app, next);
    Ok(out)
}

/// Persist the latest draft journal first and retain it in memory on either failure.
#[tauri::command]
pub fn panel_persist_draft(
    app: AppHandle,
    window: tauri::WebviewWindow,
    generation: u64,
    draft_revision: u64,
    data: String,
) -> Result<PanelReply, String> {
    require_window(&window, true)?;
    if !valid_draft_size(&data) { return Err("draft exceeds 256 KiB".into()); }
    let (out, next) = {
        let mut s = controller().lock().map_err(|e| e.to_string())?;
        if !valid_generation(&s, generation) {
            return reply(&app, "stale", &s);
        }
        let mut pending = draft().lock().map_err(|e| e.to_string())?;
        if pending.revision != draft_revision { return Err("stale draft revision".into()); }
        let root = crate::paths::data_root();
        let primary = root.join("panel-draft.json");
        let journal = root.join("panel-draft.json.journal");
        let next = pending.save_with(&mut s, data.into_bytes(), |is_journal, bytes| {
            crate::state_store::write_atomic(if is_journal { &journal } else { &primary }, bytes)
        })?;
        drop(pending);
        (reply(&app, "ok", &s)?, next)
    };
    effects(app, next);
    Ok(out)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftSnapshot {
    data: Option<String>,
    source: &'static str,
    dirty: bool,
    revision: u64,
}
#[tauri::command]
pub fn panel_load_draft(
    window: tauri::WebviewWindow,
    generation: u64,
) -> Result<DraftSnapshot, String> {
    require_window(&window, true)?;
    let s = controller().lock().map_err(|e| e.to_string())?;
    if !valid_generation(&s, generation) {
        return Err("stale".into());
    }
    let pending = draft().lock().map_err(|e| e.to_string())?;
    if let Some(bytes) = pending.bytes() {
        return String::from_utf8(bytes.to_vec())
            .map(|data| DraftSnapshot { data: Some(data), source: "pending", dirty: true, revision: pending.revision })
            .map_err(|e| e.to_string());
    }
    let root = crate::paths::data_root();
    load_draft_files(&root, pending.revision)
}
fn load_draft_files(root: &std::path::Path, revision: u64) -> Result<DraftSnapshot, String> {
    for (path, source) in [
        (root.join("panel-draft.json.journal"), "journal"),
        (root.join("panel-draft.json"), "primary"),
    ] {
        match std::fs::read_to_string(&path) {
            Ok(data) => {
                let dirty = source == "journal" && std::fs::read(root.join("panel-draft.json"))
                    .map(|primary| primary != data.as_bytes()).unwrap_or(true);
                return Ok(DraftSnapshot { data: Some(data), source, dirty, revision });
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("read draft {}: {e}", path.display())),
        }
    }
    Ok(DraftSnapshot { data: None, source: "none", dirty: false, revision })
}
