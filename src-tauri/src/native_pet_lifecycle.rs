//! Owns the experimental native pet lifecycle. The legacy window remains the fallback.
use crate::{
    geometry_authority::{self, ActionBoxTable, Rect},
    native_pet_window::{Gesture, MonitorSnapshotEntry, NativeWindow, WindowConfig},
    pet_characters::{PetCharacter, PetLibrary},
};
use std::{
    cell::RefCell,
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering},
        mpsc, Arc, Mutex, OnceLock, RwLock,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager};

/// How long the prepare worker waits for the UI thread to hide the legacy window.
const HIDE_TIMEOUT: Duration = Duration::from_secs(2);

static WINDOW: OnceLock<Mutex<Option<NativeWindow>>> = OnceLock::new();
static GENERATION: AtomicU64 = AtomicU64::new(0);
/// 0 = idle; otherwise the id of the single worker that currently owns the native
/// lifecycle (preparing, handing off, or running the active window).
static PREPARING: AtomicU64 = AtomicU64::new(0);
static NEXT_WORKER_ID: AtomicU64 = AtomicU64::new(0);
/// A start was requested while a close or restore was still settling. It is
/// consumed when the slot becomes free again, or cleared by stop/shutdown.
static START_WANTED: AtomicBool = AtomicBool::new(false);
static CLOSE_UNCONFIRMED: AtomicBool = AtomicBool::new(false);
/// Set from the moment ownership leaves legacy until the legacy window has
/// actually been shown again; keeps geometry and legacy work gated in between.
static RESTORING: AtomicBool = AtomicBool::new(false);
struct Workers {
    threads: Mutex<Vec<JoinHandle<()>>>,
    exiting: AtomicBool,
}
impl Workers {
    const fn new() -> Self {
        Self {
            threads: Mutex::new(Vec::new()),
            exiting: AtomicBool::new(false),
        }
    }
    fn spawn(&self, allow_exit: bool, task: impl FnOnce() + Send + 'static) -> bool {
        let mut threads = self.threads.lock().unwrap_or_else(|e| e.into_inner());
        if self.exiting.load(Ordering::SeqCst) && !allow_exit {
            return false;
        }
        match thread::Builder::new()
            .name("native-pet-worker".into())
            .spawn(task)
        {
            Ok(handle) => {
                threads.push(handle);
                true
            }
            Err(error) => {
                eprintln!("NATIVE_PET_LIFECYCLE spawn_failed error={error}");
                false
            }
        }
    }
    fn begin_exit(&self) {
        let _guard = self.threads.lock().unwrap_or_else(|e| e.into_inner());
        self.exiting.store(true, Ordering::SeqCst);
    }
    fn finished(&self) -> bool {
        // Collect finished handles under the lock, join them without it so a
        // worker waiting on the UI thread can never deadlock the exit check.
        let ready = {
            let mut threads = self.threads.lock().unwrap_or_else(|e| e.into_inner());
            let mut ready = Vec::new();
            let mut index = 0;
            while index < threads.len() {
                if threads[index].is_finished() {
                    ready.push(threads.swap_remove(index));
                } else {
                    index += 1;
                }
            }
            ready
        };
        for handle in ready {
            if handle.join().is_err() {
                eprintln!("NATIVE_PET_LIFECYCLE worker_panicked");
            }
        }
        let threads = self.threads.lock().unwrap_or_else(|e| e.into_inner());
        threads.is_empty()
    }
    fn wait_for(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            if self.finished() {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            thread::sleep(Duration::from_millis(5));
        }
    }
}
static WORKERS: Workers = Workers::new();
static EXIT_WAITER: AtomicBool = AtomicBool::new(false);
static NATIVE_AT_EXIT: AtomicBool = AtomicBool::new(false);

/// Clears the PREPARING slot on every exit path, including a worker panic.
struct WorkerSlot(u64);
impl Drop for WorkerSlot {
    fn drop(&mut self) {
        let _ = PREPARING.compare_exchange(self.0, 0, Ordering::SeqCst, Ordering::SeqCst);
    }
}
fn next_worker_id() -> u64 {
    loop {
        let id = NEXT_WORKER_ID
            .fetch_add(1, Ordering::SeqCst)
            .wrapping_add(1);
        if id != 0 {
            return id;
        }
    }
}

fn mark_restoring() {
    if crate::ISLAND_SHOWN.load(Ordering::SeqCst) {
        RESTORING.store(true, Ordering::SeqCst);
    }
}
fn restoring() -> bool {
    RESTORING.load(Ordering::SeqCst)
}
// Atomic reservations never block the Tauri thread while another thread is
// waiting for a window operation to be dispatched to it.
const LEGACY: u8 = 0;
const LEGACY_BUSY: u8 = 1;
const HANDOFF: u8 = 2;
const NATIVE: u8 = 3;
const EXITING: u8 = 4;
struct RendererGate(AtomicU8);
impl RendererGate {
    const fn new() -> Self {
        Self(AtomicU8::new(LEGACY))
    }
    fn state(&self) -> u8 {
        self.0.load(Ordering::SeqCst)
    }
    fn is_legacy(&self) -> bool {
        self.state() == LEGACY
    }
    #[cfg(test)]
    fn legacy(&self, show: impl FnOnce()) -> bool {
        self.legacy_guarded(false, show)
    }
    /// `blocked` carries close-unconfirmed / handoff barriers computed at
    /// execution time so legacy work never runs beside a live candidate.
    fn legacy_guarded(&self, blocked: bool, show: impl FnOnce()) -> bool {
        if blocked {
            return false;
        }
        if self
            .0
            .compare_exchange(LEGACY, LEGACY_BUSY, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return false;
        }
        struct Lease<'a>(&'a AtomicU8);
        impl Drop for Lease<'_> {
            fn drop(&mut self) {
                let _ = self.0.compare_exchange(
                    LEGACY_BUSY,
                    LEGACY,
                    Ordering::SeqCst,
                    Ordering::SeqCst,
                );
            }
        }
        let _lease = Lease(&self.0);
        show();
        true
    }
    fn begin(&self) -> bool {
        self.0
            .compare_exchange(LEGACY, HANDOFF, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
    }
    fn commit(&self) -> bool {
        self.0
            .compare_exchange(HANDOFF, NATIVE, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
    }
    fn finish(&self, success: bool) {
        let _ = self.0.compare_exchange(
            HANDOFF,
            if success { NATIVE } else { LEGACY },
            Ordering::SeqCst,
            Ordering::SeqCst,
        );
    }
    fn release_native(&self) {
        let _ = self
            .0
            .compare_exchange(NATIVE, LEGACY, Ordering::SeqCst, Ordering::SeqCst);
    }
    fn exit(&self) {
        self.0.store(EXITING, Ordering::SeqCst);
    }
}
static GATE: RendererGate = RendererGate::new();

/// Queue legacy visibility changes and check ownership where they actually run.
pub fn legacy_operation(
    app: &AppHandle,
    operation: impl FnOnce() + Send + 'static,
) -> Result<(), String> {
    legacy_operation_inner(app, false, operation)
}
fn legacy_operation_inner(
    app: &AppHandle,
    restoring: bool,
    operation: impl FnOnce() + Send + 'static,
) -> Result<(), String> {
    app.run_on_main_thread(move || {
        let blocked = CLOSE_UNCONFIRMED.load(Ordering::SeqCst);
        GATE.legacy_guarded(blocked, || {
            if crate::ISLAND_SHOWN.load(Ordering::SeqCst) && (restoring || !self::restoring()) {
                operation();
            }
        });
    })
    .map_err(|e| e.to_string())
}

fn handoff(
    gate: &RendererGate,
    hide_legacy: impl FnOnce() -> Result<(), String>,
    show_native: impl FnOnce() -> Result<(), String>,
    close_candidate: impl FnOnce() -> Result<(), String>,
    mark_restore: impl FnOnce(),
    restore_legacy: impl FnOnce(),
) -> Result<(), String> {
    let mut reserved = false;
    for _ in 0..100 {
        if gate.begin() {
            reserved = true;
            break;
        }
        if gate.state() != LEGACY_BUSY {
            break;
        }
        thread::sleep(Duration::from_millis(5));
    }
    if !reserved {
        close_candidate()?;
        return Err("legacy renderer busy or native already active".into());
    }
    if let Err(error) = hide_legacy() {
        // The legacy window could still be on screen, so the candidate must be
        // explicitly confirmed closed before ownership returns to legacy.
        if let Err(close_error) = close_candidate() {
            return Err(format!("{error}; candidate close unconfirmed: {close_error}"));
        }
        mark_restore();
        gate.finish(false);
        restore_legacy();
        return Err(error);
    }
    match show_native() {
        Ok(()) => {
            gate.finish(true);
            Ok(())
        }
        Err(error) => {
            if let Err(close_error) = close_candidate() {
                return Err(format!("{error}; candidate close unconfirmed: {close_error}"));
            }
            mark_restore();
            gate.finish(false);
            gate.release_native();
            restore_legacy();
            Err(error)
        }
    }
}
fn window() -> &'static Mutex<Option<NativeWindow>> {
    WINDOW.get_or_init(|| Mutex::new(None))
}
pub fn active() -> bool {
    window().lock().map(|w| w.is_some()).unwrap_or(false)
}
#[derive(Clone)]
struct Selection {
    generation: u64,
    character: PetCharacter,
    state: String,
}
static SELECTION: OnceLock<Mutex<Selection>> = OnceLock::new();
fn selection() -> &'static Mutex<Selection> {
    SELECTION.get_or_init(|| {
        Mutex::new(Selection {
            generation: 0,
            character: PetCharacter::Xiaobai,
            state: "idle".to_string(),
        })
    })
}
fn current_selection() -> Selection {
    selection()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}
/// Frontend reports the effective pet character/state. The latest selection is
/// kept even while no native window is active so the next `prepare` uses it;
/// an active window receives a generation-stamped select command.
pub fn report_selection(character: &str, state: &str) {
    let Some(character) = PetCharacter::parse(character) else {
        eprintln!("NATIVE_PET_SELECTION status=ignored reason=unknown-character character={character:?}");
        return;
    };
    let trimmed = state.trim();
    let state = if trimmed.is_empty() || trimmed.len() > 64 {
        "idle".to_string()
    } else {
        trimmed.to_string()
    };
    let (generation, character, state) = {
        let mut current = selection().lock().unwrap_or_else(|e| e.into_inner());
        current.generation = current.generation.saturating_add(1);
        current.character = character;
        current.state = state;
        (current.generation, current.character, current.state.clone())
    };
    eprintln!(
        "NATIVE_PET_SELECTION generation={generation} character={} state={state}",
        character.as_str()
    );
    let guard = window().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(native) = guard.as_ref() {
        native.select(generation, character, &state);
    }
}
fn geometry_locked(close_unconfirmed: bool, restoring: bool, state: u8) -> bool {
    close_unconfirmed || restoring || matches!(state, HANDOFF | NATIVE)
}
/// A shown candidate may only be registered while this handoff still owns the
/// renderer and no stop/exit has moved the generation on. stop() takes the same
/// window lock, so once registration happens stop() sees the window and closes it.
fn registration_allowed(
    gate_state: u8,
    handoff_generation: u64,
    current_generation: u64,
    slot_occupied: bool,
) -> bool {
    !slot_occupied && gate_state == HANDOFF && current_generation == handoff_generation
}
pub fn owns_geometry() -> bool {
    geometry_locked(
        CLOSE_UNCONFIRMED.load(Ordering::SeqCst),
        restoring(),
        GATE.state(),
    )
}
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeometryOwnership {
    pub owner: &'static str,
    pub handoff: bool,
    pub allow_dom_report: bool,
}
fn ownership(close_unconfirmed: bool, restoring: bool, state: u8) -> GeometryOwnership {
    let handoff = close_unconfirmed || restoring || state == HANDOFF || state == EXITING;
    let owner = if state == NATIVE { "native" } else if handoff { "transition" } else { "legacy" };
    GeometryOwnership { owner, handoff, allow_dom_report: !geometry_locked(close_unconfirmed, restoring, state) && state != EXITING }
}
pub fn geometry_ownership() -> GeometryOwnership {
    ownership(CLOSE_UNCONFIRMED.load(Ordering::SeqCst), restoring(), GATE.state())
}
/// Restore the legacy window at the last authoritative slot before opening UI.
pub fn restore_legacy(app: &AppHandle) {
    let generation = GENERATION.load(Ordering::SeqCst);
    let app = app.clone();
    let dispatch = app.clone();
    let _ = legacy_operation_inner(&dispatch, true, move || {
        if let Ok(legacy) = crate::main_window(&app) {
            if GENERATION.load(Ordering::SeqCst) != generation {
                return;
            }
            // Once expanded, the stage geometry owns the window rect; only the
            // collapsed legacy window is pinned to the authoritative dog slot.
            if matches!(crate::read_window_state().mode, crate::IslandMode::Collapsed) {
                if let Some(authority) = crate::GEOM_AUTHORITY.get() {
                    if let Ok(slot) = authority.snapshot() {
                        let _ = legacy.set_position(tauri::PhysicalPosition::new(
                            slot.visual_rect.x,
                            slot.visual_rect.y,
                        ));
                    }
                }
            }
            if legacy.show().is_ok() {
                RESTORING.store(false, Ordering::SeqCst);
                let _ = app.emit_to("main", "maltese-geometry-owner-changed", ());
                retry_start_if_wanted(app.app_handle());
            }
        }
    });
}
/// After a timeout the close is retried on a tracked worker. Only once the
/// window is confirmed gone may the gate and the legacy window reopen.
fn finish_unconfirmed_close(gate: &RendererGate, island_shown: bool, restore: impl FnOnce()) {
    gate.finish(false);
    gate.release_native();
    if island_shown && gate.is_legacy() {
        restore();
    }
}
fn revoke_candidate(native: NativeWindow, app: &AppHandle) -> Result<(), String> {
    match native.close_or_return() {
        Ok(()) => Ok(()),
        Err((error, pending)) => {
            CLOSE_UNCONFIRMED.store(true, Ordering::SeqCst);
            let app = app.clone();
            if !WORKERS.spawn(true, move || {
                let mut pending = pending;
                loop {
                    match pending.close_or_return() {
                        Ok(()) => break,
                        Err((_, window)) => {
                            pending = window;
                            thread::sleep(Duration::from_millis(5));
                        }
                    }
                }
                mark_restoring();
                CLOSE_UNCONFIRMED.store(false, Ordering::SeqCst);
                finish_unconfirmed_close(&GATE, crate::ISLAND_SHOWN.load(Ordering::SeqCst), || {
                    restore_legacy(&app)
                });
                retry_start_if_wanted(&app);
            }) {
                eprintln!("NATIVE_PET_LIFECYCLE candidate reaper unavailable");
            }
            Err(error)
        }
    }
}
fn base_ready(app: &AppHandle) -> bool {
    GATE.state() != EXITING
        && crate::state_store::current_native_renderer()
        && matches!(crate::read_window_state().mode, crate::IslandMode::Collapsed)
        && crate::ISLAND_SHOWN.load(Ordering::SeqCst)
        && app.get_webview_window(crate::WINDOW_LABEL).is_some()
}
fn desired(app: &AppHandle, generation: u64) -> bool {
    GENERATION.load(Ordering::SeqCst) == generation
        && !CLOSE_UNCONFIRMED.load(Ordering::SeqCst)
        && base_ready(app)
}
fn monitors(app: &AppHandle) -> Result<Vec<MonitorSnapshotEntry>, String> {
    let values = app.available_monitors().map_err(|e| e.to_string())?;
    let result = values
        .iter()
        .map(|m| MonitorSnapshotEntry {
            key: crate::monitor_fingerprint_of(m),
            dpi: crate::dpi_from_scale(m.scale_factor()),
            rect: Rect::new(
                m.position().x,
                m.position().y,
                m.size().width,
                m.size().height,
            ),
        })
        .collect::<Vec<_>>();
    if result.is_empty() {
        return Err("no monitors".into());
    }
    Ok(result)
}
fn prepare(
    app: &AppHandle,
    authority: Arc<geometry_authority::Authority>,
) -> Result<(WindowConfig, mpsc::Receiver<Gesture>), String> {
    let base = crate::get_pet_asset_base(app.clone());
    let root = if base.is_empty() {
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../assets/pets")
    } else {
        base.into()
    };
    let mut library = PetLibrary::load(&root)?;
    let selected = current_selection();
    let frame = library.select_primary(selected.character, &selected.state)?;
    let loaded = library.load_clip(&frame)?;
    let mut boxes = ActionBoxTable::new(loaded.action_box);
    if !boxes.insert(&loaded.box_key, loaded.action_box) {
        return Err("invalid action box key".into());
    }
    let generation = selected.generation;
    let (events, receiver) = mpsc::channel();
    Ok((
        WindowConfig {
            authority,
            boxes,
            source_bounds: loaded.source_bounds,
            frames: loaded.frames,
            box_key: loaded.box_key,
            generation,
            monitors: Arc::new(RwLock::new(monitors(app)?)),
            events,
            initially_visible: false,
            library: Some(library),
        },
        receiver,
    ))
}
/// Ask the UI thread to hide the legacy window and wait for its real result.
/// The closure re-checks ownership at execution time; a stale hide is skipped.
/// The caller holds no lock while waiting, so the UI thread can always drain
/// its dispatch queue and answer (or the deadline bounds the wait).
fn hide_legacy_on_ui(app: &AppHandle, generation: u64) -> Result<(), String> {
    let (tx, rx) = mpsc::sync_channel(1);
    let dispatch = app.clone();
    app.run_on_main_thread(move || {
        if GATE.state() != HANDOFF || GENERATION.load(Ordering::SeqCst) != generation {
            let _ = tx.send(Ok(()));
            return;
        }
        let result = crate::main_window(&dispatch)
            .and_then(|window| window.hide().map_err(|error| error.to_string()));
        let _ = tx.send(result);
    })
    .map_err(|error| format!("hide dispatch failed: {error}"))?;
    match rx.recv_timeout(HIDE_TIMEOUT) {
        Ok(result) => result,
        Err(mpsc::RecvTimeoutError::Timeout) => Err("legacy hide timed out".into()),
        Err(mpsc::RecvTimeoutError::Disconnected) => Err("legacy hide result lost".into()),
    }
}
fn retry_start_if_wanted(app: &AppHandle) {
    if START_WANTED.swap(false, Ordering::SeqCst) {
        request_start(app);
    }
}
#[cfg(windows)]
pub fn request_start(app: &AppHandle) {
    if !base_ready(app) || active() {
        START_WANTED.store(false, Ordering::SeqCst);
        return;
    }
    let state = GATE.state();
    if !matches!(state, LEGACY | LEGACY_BUSY)
        || restoring()
        || CLOSE_UNCONFIRMED.load(Ordering::SeqCst)
    {
        // A handoff/native window is still live, or a close/restore has not
        // settled. Remember the request; the owner retries when it releases.
        START_WANTED.store(true, Ordering::SeqCst);
        return;
    }
    let token = next_worker_id();
    if PREPARING
        .compare_exchange(0, token, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        START_WANTED.store(true, Ordering::SeqCst);
        return;
    }
    START_WANTED.store(false, Ordering::SeqCst);
    let generation = GENERATION.load(Ordering::SeqCst);
    let app = app.clone();
    crate::geometry_authority(&app);
    let Some(authority) = crate::GEOM_AUTHORITY.get().cloned() else {
        let _ = PREPARING.compare_exchange(token, 0, Ordering::SeqCst, Ordering::SeqCst);
        return;
    };
    let spawn_app = app.clone();
    if !WORKERS.spawn(false, move || {
        let slot = WorkerSlot(token);
        let result = run_worker(&spawn_app, generation, authority);
        if let Err(error) = result {
            eprintln!("NATIVE_PET_LIFECYCLE state=fallback reason={error}");
        }
        drop(slot);
        retry_start_if_wanted(&spawn_app);
    }) {
        let _ = PREPARING.compare_exchange(token, 0, Ordering::SeqCst, Ordering::SeqCst);
    }
}

#[cfg(not(windows))]
pub fn request_start(app: &AppHandle) {
let _ = app;
} fn run_worker(
    app: &AppHandle,
    generation: u64,
    authority: Arc<geometry_authority::Authority>,
) -> Result<(), String> {
    let (config, receiver) = prepare(app, authority.clone())?;
    if !desired(app, generation) {
        return Err("cancelled".into());
    }
    let snapshot = config.monitors.clone();
    let native = NativeWindow::start(config)?;
    if !desired(app, generation) || active() {
        return match revoke_candidate(native, app) {
            Ok(()) => Err("cancelled".into()),
            Err(error) => Err(format!("cancelled; candidate close unconfirmed: {error}")),
        };
    }
    let candidate = RefCell::new(Some(native));
    handoff(
        &GATE,
        || hide_legacy_on_ui(app, generation),
        || {
            if !desired(app, generation) {
                return Err("cancelled".into());
            }
            // Win32 hand-off only; no Tauri calls and no window() lock held yet.
            let native = candidate.borrow_mut().take().ok_or("candidate missing")?;
            if let Err(error) = native.show() {
                // show() may have partially shown the window; keep ownership so
                // the failure path explicitly closes this exact candidate.
                *candidate.borrow_mut() = Some(native);
                return Err(error);
            }
            // Register under the short window lock: stop() takes the same lock,
            // so it either sees this native window or this closure sees the
            // generation change and closes the candidate before releasing.
            let mut guard = match window().lock() {
                Ok(guard) => guard,
                Err(_) => {
                    *candidate.borrow_mut() = Some(native);
                    return Err("native window lock poisoned".into());
                }
            };
            if !registration_allowed(
                GATE.state(),
                generation,
                GENERATION.load(Ordering::SeqCst),
                guard.is_some(),
            ) || !GATE.commit()
            {
                drop(guard);
                *candidate.borrow_mut() = Some(native);
                return Err("cancelled".into());
            }
            START_WANTED.store(false, Ordering::SeqCst);
            let latest = current_selection();
            if latest.generation > native.generation() {
                native.select(latest.generation, latest.character, &latest.state);
            }
            *guard = Some(native);
            Ok(())
        },
        || {
            if let Some(native) = candidate.borrow_mut().take() {
                revoke_candidate(native, app)?;
            }
            Ok(())
        },
        || {
            mark_restoring();
        },
        || {
            if crate::ISLAND_SHOWN.load(Ordering::SeqCst) {
                restore_legacy(app);
            }
        },
    )?;
    if !desired(app, generation) {
        stop(app);
        if crate::ISLAND_SHOWN.load(Ordering::SeqCst) {
            restore_legacy(app);
        }
        return Err("cancelled after handoff".into());
    }
    eprintln!("NATIVE_PET_LIFECYCLE state=active");
    loop {
        match receiver.recv_timeout(Duration::from_millis(500)) {
            Ok(Gesture::Drag | Gesture::GeometryChanged) => {
                crate::persist_geometry_slot_if_due(&authority, false);
                crate::panel_placement::controller::geometry_changed(app);
            }
            Ok(Gesture::Click) => {
                let _ = app.emit("maltese-native-pet-gesture", "click");
            }
            Ok(Gesture::DoubleClick | Gesture::RightClick) => {
                let result = if uses_native_panel(crate::state_store::current_native_renderer()) {
                    crate::panel_placement::controller::open(app).map(|_| ())
                } else {
                    Err("native renderer disabled".into())
                };
                if let Err(error) = result {
                    eprintln!("PANEL_OPEN_FAILED {error}");
                    stop(app);
                    restore_legacy(app);
                    let _ = app.emit("maltese-open-shortcut-panel", ());
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                crate::persist_geometry_slot_if_due(&authority, false);
                if let Ok(fresh) = monitors(app) {
                    if let Ok(mut m) = snapshot.try_write() {
                        *m = fresh;
                    }
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                if desired(app, generation) {
                    stop(app);
                    restore_legacy(app);
                    eprintln!("NATIVE_PET_LIFECYCLE state=fallback reason=window_thread_exited");
                }
                break;
            }
        }
    }
    Ok(())
}
fn uses_native_panel(native_renderer: bool) -> bool { native_renderer }

#[cfg(test)]
#[test]
fn renderer_disabled_preserves_legacy_gesture_route() {
    assert!(!uses_native_panel(crate::state_store::AppState::default().native_pet_renderer));
    assert!(uses_native_panel(true));
}

pub fn stop(app: &AppHandle) {
    START_WANTED.store(false, Ordering::SeqCst);
    if !crate::ISLAND_SHOWN.load(Ordering::SeqCst) {
        // The island is hidden: no legacy restore is coming, so release the barrier.
        RESTORING.store(false, Ordering::SeqCst);
    }
    GENERATION.fetch_add(1, Ordering::SeqCst);
    // Only the thread that actually took the native window may release the gate.
    // If the slot is empty a handoff worker still owns the gate and will settle it.
    let native = match window().lock() {
        Ok(mut guard) => guard.take(),
        Err(_) => return,
    };
    let Some(native) = native else {
        return;
    };
    mark_restoring();
    match revoke_candidate(native, app) {
        Ok(()) => {
            eprintln!("NATIVE_PET_LIFECYCLE state=closed");
            GATE.release_native();
            retry_start_if_wanted(app);
        }
        Err(error) => {
            CLOSE_UNCONFIRMED.store(true, Ordering::SeqCst);
            eprintln!("NATIVE_PET_LIFECYCLE state=close_error error={error}");
        }
    }
}

pub fn shutdown(app: &AppHandle) {
    WORKERS.begin_exit();
    GATE.exit();
    stop(app);
}

/// Never wait on the UI thread: workers may be waiting for its dispatch queue.
/// A deadline is reported as a timeout, and exit stays deferred until joinable.
pub fn shutdown_ready(app: &AppHandle) -> bool {
    if owns_geometry() || active() {
        NATIVE_AT_EXIT.store(true, Ordering::SeqCst);
    }
    shutdown(app);
    if WORKERS.finished() {
        return true;
    }
    if !EXIT_WAITER.swap(true, Ordering::SeqCst) {
        let app = app.clone();
        let spawned = thread::Builder::new()
            .name("native-pet-exit-waiter".into())
            .spawn(move || {
                if !WORKERS.wait_for(Duration::from_secs(2)) {
                    eprintln!("NATIVE_PET_LIFECYCLE exit_wait=timeout; exit remains deferred");
                }
                loop {
                    if WORKERS.wait_for(Duration::from_secs(2)) {
                        eprintln!("NATIVE_PET_LIFECYCLE exit_wait=confirmed");
                        app.exit(0);
                        return;
                    }
                }
            });
        if spawned.is_err() {
            EXIT_WAITER.store(false, Ordering::SeqCst);
            eprintln!("NATIVE_PET_LIFECYCLE exit_waiter_spawn_failed");
        }
    }
    false
}
pub fn native_at_exit() -> bool {
    NATIVE_AT_EXIT.load(Ordering::SeqCst)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::Cell, rc::Rc};
    #[test]
    fn hide_failure_must_explicitly_confirm_candidate_close_before_restore() {
        struct Candidate {
            explicit: Rc<Cell<bool>>,
        }
        impl Drop for Candidate {
            fn drop(&mut self) {}
        }
        let gate = RendererGate::new();
        let closed = Rc::new(Cell::new(false));
        let candidate = Candidate {
            explicit: closed.clone(),
        };
        let restored = Cell::new(false);
        let _ = handoff(
            &gate,
            || Err("hide failed".into()),
            || Ok(()),
            move || {
                candidate.explicit.set(true);
                Ok(())
            },
            || {},
            || {
                assert!(closed.get(), "candidate close not confirmed");
                restored.set(true);
            },
        );
        assert!(restored.get());
    }
    #[test]
    fn failed_candidate_close_keeps_legacy_and_geometry_blocked() {
        let gate = RendererGate::new();
        let restored = Cell::new(false);
        let result = handoff(
            &gate,
            || Err("hide failed".into()),
            || Ok(()),
            || Err("close timeout".into()),
            || {},
            || restored.set(true),
        );
        assert!(result.is_err());
        assert!(!restored.get());
        assert!(!gate.legacy(|| panic!("legacy shown before close confirmation")));
        assert_eq!(gate.state(), HANDOFF);
    }
    #[test]
    fn close_unconfirmed_blocks_legacy_and_geometry_until_late_confirmation() {
        let gate = RendererGate::new();
        let restored = Cell::new(false);
        let result = handoff(
            &gate,
            || Err("hide failed".into()),
            || Ok(()),
            || Err("close timeout".into()),
            || {},
            || restored.set(true),
        );
        assert!(result.is_err());
        // While the close is unconfirmed no legacy operation may run and the
        // authoritative geometry stays locked to the native side.
        assert!(geometry_locked(true, false, gate.state()));
        assert!(!gate.legacy_guarded(true, || panic!("legacy shown while candidate close unconfirmed")));
        assert!(!restored.get());
        // Late success from the reaper clears the barrier and only then restores.
        finish_unconfirmed_close(&gate, true, || restored.set(true));
        assert!(gate.is_legacy());
        assert!(restored.get());
        assert!(gate.legacy(|| {}));
    }
    #[test]
    fn late_confirmation_after_native_stop_releases_gate_and_restores_once() {
        let gate = RendererGate::new();
        assert!(gate.begin());
        assert!(gate.commit());
        assert_eq!(gate.state(), NATIVE);
        let restored = Cell::new(0);
        finish_unconfirmed_close(&gate, true, || restored.set(restored.get() + 1));
        assert!(gate.is_legacy());
        assert_eq!(restored.get(), 1);
    }
    #[test]
    fn late_confirmation_never_restores_the_legacy_window_after_exit() {
        let gate = RendererGate::new();
        assert!(gate.begin());
        gate.exit();
        let restored = Cell::new(false);
        finish_unconfirmed_close(&gate, true, || restored.set(true));
        assert_eq!(gate.state(), EXITING);
        assert!(!restored.get());
        assert!(!gate.legacy(|| panic!("legacy shown after exit")));
    }
    #[test]
    fn geometry_barrier_covers_handoff_native_restoring_and_unconfirmed_close() {
        assert!(!geometry_locked(false, false, LEGACY));
        assert!(!geometry_locked(false, false, LEGACY_BUSY));
        assert!(geometry_locked(false, false, HANDOFF));
        assert!(geometry_locked(false, false, NATIVE));
        assert!(geometry_locked(false, true, LEGACY));
        assert!(geometry_locked(true, false, LEGACY));
        assert!(geometry_locked(true, false, EXITING));
    }

    #[test]
    fn ownership_tracks_actual_fallback_instead_of_requested_switch() {
        assert!(ownership(false, false, LEGACY).allow_dom_report);
        assert!(!ownership(false, false, HANDOFF).allow_dom_report);
        assert_eq!(ownership(false, false, NATIVE).owner, "native");
        assert!(!ownership(false, true, LEGACY).allow_dom_report);
        assert_eq!(ownership(false, false, LEGACY).owner, "legacy");
    }
    #[test]
    fn stop_during_slow_show_prevents_registration_and_keeps_worker_ownership() {
        let gate = RendererGate::new();
        assert!(gate.begin());
        // Registration is possible while this handoff still owns the renderer.
        assert!(registration_allowed(gate.state(), 10, 10, false));
        // A stop that finds the window slot empty leaves the gate with the
        // worker. Even if show() completes afterwards it may not register.
        assert!(!registration_allowed(gate.state(), 10, 11, false));
        assert!(!registration_allowed(gate.state(), 10, 10, true));
        assert_eq!(gate.state(), HANDOFF);
        assert!(!gate.legacy(|| panic!("legacy shown while handoff still unsettled")));
        // The worker closes the candidate explicitly, then settles the gate.
        gate.finish(false);
        assert!(gate.is_legacy());
    }
    #[test]
    fn workers_defer_exit_until_joinable_and_reap_panics() {
        let workers = Workers::new();
        let (tx, rx) = mpsc::channel::<()>();
        let (done_tx, done_rx) = mpsc::channel::<()>();
        assert!(workers.spawn(false, move || {
            let _ = done_tx.send(());
            let _ = rx.recv();
        }));
        done_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(!workers.finished(), "running worker must keep exit deferred");
        assert!(!workers.wait_for(Duration::from_millis(20)));
        tx.send(()).unwrap();
        assert!(workers.wait_for(Duration::from_secs(2)));
        // A panicking worker is still joined and must not wedge exit forever.
        assert!(workers.spawn(false, || panic!("worker panic in test")));
        assert!(workers.wait_for(Duration::from_secs(2)));
        // Exit refuses ordinary workers but still admits reapers.
        workers.begin_exit();
        assert!(!workers.spawn(false, || {}));
        assert!(workers.spawn(true, || {}));
        assert!(workers.wait_for(Duration::from_secs(2)));
    }
    #[test]
    fn concurrent_legacy_show_during_handoff_must_not_create_two_renderers() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let legacy = Arc::new(AtomicBool::new(true));
        let native = Arc::new(AtomicBool::new(false));
        let gate = Arc::new(RendererGate::new());
        let worker_gate = gate.clone();
        let (hidden_tx, hidden_rx) = mpsc::channel();
        let (continue_tx, continue_rx) = mpsc::channel();
        let hide_legacy = legacy.clone();
        let check_legacy = legacy.clone();
        let show_native = native.clone();
        let restore_legacy = legacy.clone();
        let worker = thread::spawn(move || {
            handoff(
                &worker_gate,
                || {
                    hide_legacy.store(false, Ordering::SeqCst);
                    hidden_tx.send(()).unwrap();
                    continue_rx.recv().unwrap();
                    Ok(())
                },
                || {
                    show_native.store(true, Ordering::SeqCst);
                    assert!(!check_legacy.load(Ordering::SeqCst), "both renderers visible");
                    Ok(())
                },
                || Ok(()),
                || {},
                || restore_legacy.store(true, Ordering::SeqCst),
            )
        });
        hidden_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        // A legacy show entry can see active() == false before native registration.
        gate.legacy(|| legacy.store(true, Ordering::SeqCst));
        continue_tx.send(()).unwrap();
        worker.join().unwrap().unwrap();
        assert!(!(legacy.load(Ordering::SeqCst) && native.load(Ordering::SeqCst)));
    }
    #[test]
    fn handoff_preserves_one_visible_renderer_and_restores_on_failure() {
        let gate = RendererGate::new();
        let legacy = Rc::new(Cell::new(true));
        let native = Rc::new(Cell::new(false));
        let l = legacy.clone();
        let l2 = legacy.clone();
        let n = native.clone();
        let l3 = legacy.clone();
        handoff(
            &gate,
            move || {
                l.set(false);
                Ok(())
            },
            move || {
                assert!(!l2.get());
                n.set(true);
                Ok(())
            },
            || Ok(()),
            || {},
            move || l3.set(true),
        )
        .unwrap();
        assert!(!legacy.get() && native.get());
        gate.release_native();
        legacy.set(true);
        native.set(false);
        let l = legacy.clone();
        let l2 = legacy.clone();
        let l3 = legacy.clone();
        assert!(handoff(
            &gate,
            move || {
                l.set(false);
                Ok(())
            },
            move || {
                assert!(!l2.get());
                Err("start failed".into())
            },
            || Ok(()),
            || {},
            move || l3.set(true)
        )
        .is_err());
        assert!(legacy.get() && !native.get());
    }
    #[test]
    fn only_one_handoff_can_reserve_the_renderer() {
        let gate = RendererGate::new();
        assert!(gate.begin());
        assert!(!gate.begin());
        gate.finish(true);
        assert!(!gate.begin());
        gate.release_native();
        assert!(gate.begin());
    }
    #[test]
    fn in_flight_legacy_show_never_blocks_shutdown_or_allows_handoff() {
        let gate = Arc::new(RendererGate::new());
        let worker_gate = gate.clone();
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let worker = thread::spawn(move || {
            worker_gate.legacy(|| {
                entered_tx.send(()).unwrap();
                release_rx.recv_timeout(Duration::from_secs(2)).unwrap();
            })
        });
        entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(!gate.begin());
        gate.exit();
        assert!(!gate.begin());
        release_tx.send(()).unwrap();
        assert!(worker.join().unwrap());
        assert!(!gate.legacy(|| panic!("reopened after shutdown")));
    }
    #[test]
    fn queued_show_checks_ownership_at_execution_and_exit_is_final() {
        let gate = RendererGate::new();
        let visible = Cell::new(false);
        // A previously queued operation executes only after handoff reserved it.
        let queued = || gate.legacy(|| visible.set(true));
        assert!(gate.begin());
        assert!(!queued());
        gate.finish(false);
        assert!(queued());
        visible.set(false);
        gate.exit();
        assert!(!queued());
        assert!(!visible.get());
        gate.finish(false);
        gate.release_native();
        assert!(!queued());
        assert!(!gate.commit());
    }
    #[test]
    fn failed_start_revokes_native_before_legacy_can_return() {
        let gate = RendererGate::new();
        let native = Cell::new(false);
        let legacy = Cell::new(true);
        let result = handoff(
            &gate,
            || {
                legacy.set(false);
                Ok(())
            },
            || {
                native.set(true);
                native.set(false);
                Err("show failed".into())
            },
            || Ok(()),
            || {},
            || {
                assert!(!native.get());
                assert!(gate.legacy(|| legacy.set(true)));
            },
        );
        assert!(result.is_err());
        assert!(legacy.get() && !native.get());
    }

    #[test]
    fn selection_report_normalizes_state_and_advances_generation() {
        let before = current_selection();
        report_selection("xiaojimao", "sleeping");
        let after = current_selection();
        assert_eq!(after.character, PetCharacter::Xiaojimao);
        assert_eq!(after.state, "sleeping");
        assert_eq!(after.generation, before.generation + 1);

        // Unknown characters are ignored without advancing the generation.
        report_selection("unknown-dog", "pet");
        let unchanged = current_selection();
        assert_eq!(unchanged.character, after.character);
        assert_eq!(unchanged.state, after.state);
        assert_eq!(unchanged.generation, after.generation);

        report_selection("duo", "   ");
        let normalized = current_selection();
        assert_eq!(normalized.character, PetCharacter::Duo);
        assert_eq!(normalized.state, "idle");
        assert_eq!(normalized.generation, after.generation + 1);
    }
}
