//! Input primitives shared by a future native window procedure.
#![allow(dead_code)]
use crate::geometry_authority::{ActionBoxTable, Authority, DogSlot, GeometryError, Intent, Rect};
use crate::pet_characters::{LoadedClip, PetCharacter, PetLibrary};

pub fn hit_test(alpha: &[u8], width: u32, height: u32, x: i32, y: i32) -> bool {
    if x < 0 || y < 0 || x as u32 >= width || y as u32 >= height {
        return false;
    }
    let index = (y as usize)
        .checked_mul(width as usize)
        .and_then(|v| v.checked_add(x as usize));
    index.and_then(|i| alpha.get(i)).is_some_and(|a| *a > 24)
}

/// Screen-space point in a scaled window mapped to the original alpha plane.
pub fn hit_test_scaled(
    alpha: &[u8],
    width: u32,
    height: u32,
    window: Rect,
    point: (i32, i32),
) -> bool {
    let x = i64::from(point.0) - i64::from(window.x);
    let y = i64::from(point.1) - i64::from(window.y);
    if x < 0
        || y < 0
        || x >= i64::from(window.width)
        || y >= i64::from(window.height)
        || window.width == 0
        || window.height == 0
    {
        return false;
    }
    let source_x = x * i64::from(width) / i64::from(window.width);
    let source_y = y * i64::from(height) / i64::from(window.height);
    hit_test(alpha, width, height, source_x as i32, source_y as i32)
}
#[derive(Debug, PartialEq, Eq)]
pub enum Gesture {
    Click,
    DoubleClick,
    RightClick,
    Drag,
    GeometryChanged,
}
fn drag_threshold_exceeded(start: (i32, i32), point: (i32, i32)) -> bool {
    (i64::from(point.0) - i64::from(start.0)).abs() > 3
        || (i64::from(point.1) - i64::from(start.1)).abs() > 3
}
pub struct Drag {
    guard: IntentGuard,
    start: (i32, i32),
    slot: DogSlot,
}
impl Drag {
    pub fn begin(authority: &Arc<Authority>, start: (i32, i32), events: Option<mpsc::Sender<Gesture>>) -> Result<Self, GeometryError> {
        let guard = IntentGuard::begin(authority, Intent::Drag, events)?;
        let slot = authority.snapshot()?;
        Ok(Self { guard, start, slot })
    }
    pub fn cancel(self, _authority: &Authority) { drop(self); }
    /// Commit the target monitor, DPI and action box atomically.
    pub fn finish(
        self,
        _authority: &Authority,
        point: (i32, i32),
        monitor_key: String,
        dpi: u32,
        boxes: &ActionBoxTable,
    ) -> Result<DogSlot, GeometryError> {
        let result = (|| {
        let dx = point
            .0
            .checked_sub(self.start.0)
            .ok_or(GeometryError::InvalidRect)?;
        let dy = point
            .1
            .checked_sub(self.start.1)
            .ok_or(GeometryError::InvalidRect)?;
        let r = self.slot.visual_rect;
        let old_box = boxes
            .visual_rect(
                Rect::new(0, 0, 1, 1),
                self.slot.dpi,
                &self.slot.action_box_key,
            )
            .ok_or(GeometryError::InvalidRect)?;
        let x =
            r.x.checked_sub(old_box.x)
                .and_then(|n| n.checked_add(dx))
                .ok_or(GeometryError::InvalidRect)?;
        let y =
            r.y.checked_sub(old_box.y)
                .and_then(|n| n.checked_add(dy))
                .ok_or(GeometryError::InvalidRect)?;
        let rect = boxes
            .visual_rect(Rect::new(x, y, 1, 1), dpi, &self.slot.action_box_key)
            .ok_or(GeometryError::InvalidRect)?;
        let mut slot = self.slot;
        slot.epoch = 0;
        slot.visual_rect = rect;
        slot.monitor_key = monitor_key;
        slot.dpi = dpi;
        self.guard.commit(slot)
        })();
        result
    }
}
use crate::{
    native_surface::{Recovery, Surface},
    pet_animator::Animator,
    pet_asset_catalog::Frame,
};
use std::{
    cell::RefCell,
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        mpsc, Arc, RwLock,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use windows::{
    core::w,
    Win32::{
        Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, POINT, WPARAM},
        System::LibraryLoader::GetModuleHandleW,
        UI::{
            HiDpi::{SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2},
            Input::KeyboardAndMouse::{ReleaseCapture, SetCapture},
            WindowsAndMessaging::*,
        },
    },
};

/// The application updates this snapshot away from the window thread.
#[derive(Clone)]
pub struct MonitorSnapshotEntry {
    pub key: String,
    pub dpi: u32,
    pub rect: Rect,
}
pub type MonitorSnapshot = Arc<RwLock<Vec<MonitorSnapshotEntry>>>;
fn resolve_monitor(monitors: &MonitorSnapshot, point: (i32, i32)) -> Option<(String, u32)> {
    let monitors = monitors.try_read().ok()?;
    let x = i64::from(point.0);
    let y = i64::from(point.1);
    monitors
        .iter()
        .find(|m| {
            x >= i64::from(m.rect.x)
                && x < m.rect.right()
                && y >= i64::from(m.rect.y)
                && y < m.rect.bottom()
        })
        .map(|m| (m.key.clone(), m.dpi))
}

pub struct WindowConfig {
    pub authority: Arc<Authority>,
    pub boxes: ActionBoxTable,
    pub source_bounds: Rect,
    pub frames: Vec<Frame>,
    /// 当前动作键（与 boxes / 狗槽 action_box_key 对应），例如 `xiaobai:idle`。
    pub box_key: String,
    /// 当前动画代次；异步加载结果只在代次仍为最新时生效。
    pub generation: u64,
    pub monitors: MonitorSnapshot,
    pub events: mpsc::Sender<Gesture>,
    pub initially_visible: bool,
    /// 角色/动作选择库；None 表示固定单帧测试窗口。
    pub library: Option<PetLibrary>,
}
#[derive(Default)]
pub struct WindowMetrics {
    pub presents: AtomicUsize,
    pub rebuilds: AtomicUsize,
    pub destroyed: AtomicUsize,
    pub stale_loads: AtomicUsize,
    pub clips_applied: AtomicUsize,
    pub displayed_generation: AtomicU64,
    pub loader_stopped: AtomicBool,
}
pub struct NativeWindow {
    hwnd: isize,
    thread: Option<JoinHandle<()>>,
    commands: mpsc::Sender<WindowCommand>,
    loader_closed: Arc<AtomicBool>,
    initial_generation: u64,
    pub metrics: Arc<WindowMetrics>,
}
enum WindowCommand {
    Select {
        generation: u64,
        character: PetCharacter,
        state: String,
    },
}
struct LoadRequest {
    generation: u64,
    character: PetCharacter,
    state: String,
}
struct LoaderResult {
    generation: u64,
    outcome: Result<LoadedClip, String>,
}
struct Clip {
    generation: u64,
    box_key: String,
    source_bounds: Rect,
    frames: Vec<Frame>,
    delays: Vec<Duration>,
}
struct WindowState {
    config: WindowConfig,
    surface: Surface,
    rect: Rect,
    clip: Clip,
    animator: Animator,
    requested_generation: u64,
    applied_generation: u64,
    commands: mpsc::Receiver<WindowCommand>,
    loader_tx: Option<mpsc::Sender<LoadRequest>>,
    loader_results: Option<mpsc::Receiver<LoaderResult>>,
    loader_closed: Option<Arc<AtomicBool>>,
    last_tick: Instant,
    recovery: Recovery,
    drag: Option<Drag>,
    press: Option<(i32, i32)>,
    preview: (i32, i32),
    metrics: Arc<WindowMetrics>,
}
impl Drop for WindowState {
    fn drop(&mut self) {
        if let Some(drag) = self.drag.take() { drag.cancel(&self.config.authority); }
        if let Some(closed) = &self.loader_closed {
            closed.store(true, Ordering::SeqCst);
        }
        self.loader_tx.take();
        self.loader_results.take();
    }
}
/// 后台解码线程：按需扫描/加载选中的动作帧，只回传结果，从不直接触碰窗口、
/// 几何权威或持久化。窗口销毁后通过 closed 标志与断开的通道自然退出。
fn spawn_action_loader(
    mut library: PetLibrary,
    closed: Arc<AtomicBool>,
    metrics: Arc<WindowMetrics>,
    requests: mpsc::Receiver<LoadRequest>,
    results: mpsc::Sender<LoaderResult>,
) {
    let loader_metrics = metrics.clone();
    let spawned = thread::Builder::new()
        .name("native-pet-action-loader".into())
        .spawn(move || {
            loop {
                let Ok(mut request) = requests.recv() else {
                    break;
                };
                // 只保留最新请求；较早的排队的加载不再浪费解码时间。
                while let Ok(newer) = requests.try_recv() {
                    request = newer;
                }
                if closed.load(Ordering::SeqCst) {
                    eprintln!("NATIVE_PET_ACTION_LOAD status=skipped reason=closed generation={}", request.generation);
                    break;
                }
                let outcome = match library.select_primary(request.character, &request.state) {
                    Ok(frame) => library.load_clip(&frame),
                    Err(error) => Err(error),
                };
                if closed.load(Ordering::SeqCst) {
                    eprintln!("NATIVE_PET_ACTION_LOAD status=discarded reason=closed generation={}", request.generation);
                    break;
                }
                if results
                    .send(LoaderResult {
                        generation: request.generation,
                        outcome,
                    })
                    .is_err()
                {
                    break;
                }
            }
            loader_metrics
                .loader_stopped
                .store(true, Ordering::SeqCst);
            eprintln!("NATIVE_PET_ACTION_LOADER status=stopped");
        });
    if let Err(error) = spawned {
        metrics.loader_stopped.store(true, Ordering::SeqCst);
        eprintln!("NATIVE_PET_ACTION_LOADER status=spawn_failed error={error}");
    }
}
/// 保持画布锚点不变，按新动作的整段并集包围盒提交狗槽。
/// `legacy_unknown_at_origin` 为真时，若旧 `action_box_key` 在表里
/// 只有 `default` 回退（如旧版本持久化的 legacy `idle`），
/// 则视为旧盒未知，把旧可见矩形左上角当作画布锚点；
/// 用于首次显示，使预选非默认动作与运行期切换得到同一画布锚点。
struct IntentGuard {
    authority: Arc<Authority>,
    epoch: u64,
    events: Option<mpsc::Sender<Gesture>>,
}
impl IntentGuard {
    fn begin(authority: &Arc<Authority>, intent: Intent, events: Option<mpsc::Sender<Gesture>>) -> Result<Self, GeometryError> {
        Ok(Self { authority: authority.clone(), epoch: authority.begin(intent)?, events })
    }
    fn commit(self, slot: DogSlot) -> Result<DogSlot, GeometryError> { self.authority.commit(self.epoch, slot) }
}
impl Drop for IntentGuard {
    fn drop(&mut self) {
        let _ = self.authority.cancel(self.epoch);
        if let Some(events) = &self.events { let _ = events.send(Gesture::GeometryChanged); }
    }
}
fn prepare_action_box(
    authority: &Arc<Authority>,
    boxes: &ActionBoxTable,
    monitors: &MonitorSnapshot,
    box_key: &str,
    legacy_unknown_at_origin: bool,
    events: Option<mpsc::Sender<Gesture>>,
) -> Result<(IntentGuard, DogSlot), String> {
    let mut last_error = String::from("action commit retries exhausted");
    for _attempt in 0..3 {
        let guard = match IntentGuard::begin(authority, Intent::Action, events.clone()) {
            Ok(epoch) => epoch,
            Err(error) => {
                last_error = error.to_string();
                continue;
            }
        };
        let slot = match authority.snapshot() {
            Ok(slot) => slot,
            Err(error) => {
                last_error = error.to_string();
                continue;
            }
        };
        let old_box = if legacy_unknown_at_origin && boxes.resolve(&slot.action_box_key).key == "default" {
            Some(Rect::new(0, 0, 1, 1))
        } else {
            boxes.visual_rect(Rect::new(0, 0, 1, 1), slot.dpi, &slot.action_box_key)
        };
        let Some(old_box) = old_box else {
            last_error = "invalid old action box".into();
            continue;
        };
        let (Some(cx), Some(cy)) = (
            slot.visual_rect.x.checked_sub(old_box.x),
            slot.visual_rect.y.checked_sub(old_box.y),
        ) else {
            last_error = "invalid canvas anchor".into();
            continue;
        };
        let Some(base_rect) = boxes.visual_rect(Rect::new(cx, cy, 1, 1), slot.dpi, box_key) else {
            last_error = "invalid new action box".into();
            continue;
        };
        let center = base_rect.center();
        let (monitor_key, dpi) = match (i32::try_from(center.0), i32::try_from(center.1)) {
            (Ok(x), Ok(y)) => resolve_monitor(monitors, (x, y))
                .unwrap_or_else(|| (slot.monitor_key.clone(), slot.dpi)),
            _ => (slot.monitor_key.clone(), slot.dpi),
        };
        let Some(rect) = boxes.visual_rect(Rect::new(cx, cy, 1, 1), dpi, box_key) else {
            last_error = "invalid scaled action box".into();
            continue;
        };
        let mut next = slot;
        next.epoch = 0;
        next.visual_rect = rect;
        next.monitor_key = monitor_key;
        next.dpi = dpi;
        next.action_box_key = box_key.to_string();
        return Ok((guard, next));
    }
    Err(last_error)
}
fn commit_action_box(
    authority: &Arc<Authority>,
    boxes: &ActionBoxTable,
    monitors: &MonitorSnapshot,
    box_key: &str,
    legacy_unknown_at_origin: bool,
    events: Option<mpsc::Sender<Gesture>>,
) -> Result<DogSlot, String> {
    let (guard, next) = prepare_action_box(
        authority,
        boxes,
        monitors,
        box_key,
        legacy_unknown_at_origin,
        events,
    )?;
    guard.commit(next).map_err(|error| error.to_string())
}
impl WindowState {
    fn refresh_monitor(&mut self) -> Result<(), String> {
        let slot = self
            .config
            .authority
            .snapshot()
            .map_err(|e| e.to_string())?;
        let (cx, cy) = slot.visual_rect.center();
        let point = (
            i32::try_from(cx).map_err(|e| e.to_string())?,
            i32::try_from(cy).map_err(|e| e.to_string())?,
        );
        let Some((key, dpi)) = resolve_monitor(&self.config.monitors, point) else {
            return Ok(());
        };
        if key == slot.monitor_key && dpi == slot.dpi {
            self.rect = slot.visual_rect;
            return Ok(());
        }
        let guard = IntentGuard::begin(&self.config.authority, Intent::MonitorOrDpiChange, Some(self.config.events.clone()))
            .map_err(|e| e.to_string())?;
        let slot = self
            .config
            .authority
            .snapshot()
            .map_err(|e| e.to_string())?;
        let (cx, cy) = slot.visual_rect.center();
        let point = (
            i32::try_from(cx).map_err(|e| e.to_string())?,
            i32::try_from(cy).map_err(|e| e.to_string())?,
        );
        let (key, dpi) =
            resolve_monitor(&self.config.monitors, point).ok_or("monitor unavailable")?;
        let box_old = self
            .config
            .boxes
            .visual_rect(Rect::new(0, 0, 1, 1), slot.dpi, &slot.action_box_key)
            .ok_or("invalid old action box")?;
        let x = slot
            .visual_rect
            .x
            .checked_sub(box_old.x)
            .ok_or("invalid canvas x")?;
        let y = slot
            .visual_rect
            .y
            .checked_sub(box_old.y)
            .ok_or("invalid canvas y")?;
        let rect = self
            .config
            .boxes
            .visual_rect(Rect::new(x, y, 1, 1), dpi, &slot.action_box_key)
            .ok_or("invalid new action box")?;
        let mut next = slot;
        next.epoch = 0;
        next.monitor_key = key;
        next.dpi = dpi;
        next.visual_rect = rect;
        self.rect = guard.commit(next)
            .map_err(|e| e.to_string())?
            .visual_rect;
        let _ = self.config.events.send(Gesture::GeometryChanged);
        Ok(())
    }
    fn pump_commands(&mut self) {
        loop {
            let Ok(command) = self.commands.try_recv() else {
                break;
            };
            let WindowCommand::Select {
                generation,
                character,
                state,
            } = command;
            if generation <= self.requested_generation {
                eprintln!(
                    "NATIVE_PET_ACTION_REQUEST status=ignored reason=stale generation={generation} latest={}",
                    self.requested_generation
                );
                continue;
            }
            let Some(tx) = &self.loader_tx else {
                eprintln!("NATIVE_PET_ACTION_REQUEST status=ignored reason=no-library generation={generation}");
                continue;
            };
            self.requested_generation = generation;
            if tx
                .send(LoadRequest {
                    generation,
                    character,
                    state: state.clone(),
                })
                .is_ok()
            {
                eprintln!(
                    "NATIVE_PET_ACTION_REQUEST generation={generation} character={} state={state}",
                    character.as_str()
                );
            } else {
                eprintln!("NATIVE_PET_ACTION_REQUEST status=ignored reason=loader-closed generation={generation}");
            }
        }
    }
    fn pump_loader_results(&mut self, hwnd: HWND) {
        loop {
            let received = match &self.loader_results {
                Some(results) => results.try_recv(),
                None => break,
            };
            let Ok(result) = received else {
                break;
            };
            if result.generation != self.requested_generation
                || result.generation <= self.applied_generation
            {
                self.metrics.stale_loads.fetch_add(1, Ordering::SeqCst);
                eprintln!(
                    "NATIVE_PET_ACTION_DROPPED reason=stale generation={} latest={} applied={}",
                    result.generation, self.requested_generation, self.applied_generation
                );
                continue;
            }
            match result.outcome {
                Ok(loaded) => {
                    let _ = self.apply_loaded_clip(hwnd, result.generation, loaded);
                }
                Err(error) => {
                    eprintln!(
                        "NATIVE_PET_ACTION_DROPPED reason=load-error generation={} error={error}",
                        result.generation
                    );
                }
            }
        }
    }
    /// 保持画布锚点不变，按新动作的整段并集包围盒提交狗槽。
    fn commit_action_box(&mut self, loaded: &LoadedClip) -> Result<DogSlot, String> {
        commit_action_box(
            &self.config.authority,
            &self.config.boxes,
            &self.config.monitors,
            &loaded.box_key,
            false,
            Some(self.config.events.clone()),
        )
    }
    fn apply_loaded_clip(&mut self, hwnd: HWND, generation: u64, loaded: LoadedClip) -> bool {
        if loaded.frames.is_empty()
            || loaded.source_bounds.width == 0
            || loaded.source_bounds.height == 0
        {
            eprintln!("NATIVE_PET_ACTION_DROPPED reason=invalid-clip generation={generation}");
            return false;
        }
        if !self.config.boxes.insert(&loaded.box_key, loaded.action_box) {
            eprintln!(
                "NATIVE_PET_ACTION_DROPPED reason=invalid-box-key generation={generation} box={}",
                loaded.box_key
            );
            return false;
        }
        let slot = match self.commit_action_box(&loaded) {
            Ok(slot) => slot,
            Err(error) => {
                eprintln!("NATIVE_PET_ACTION_DROPPED reason=commit-failed generation={generation} error={error}");
                return false;
            }
        };
        self.rect = slot.visual_rect;
        self.animator.reset_playback();
        let LoadedClip {
            frames,
            delays,
            source_bounds,
            box_key,
            ..
        } = loaded;
        self.clip = Clip {
            generation,
            box_key: box_key.clone(),
            source_bounds,
            frames,
            delays,
        };
        self.applied_generation = generation;
        self.metrics.clips_applied.fetch_add(1, Ordering::SeqCst);
        let _ = self.config.events.send(Gesture::GeometryChanged);
        eprintln!(
            "NATIVE_PET_ACTION_APPLIED generation={generation} box={box_key} rect=({},{},{}x{})",
            slot.visual_rect.x, slot.visual_rect.y, slot.visual_rect.width, slot.visual_rect.height
        );
        if let Err(error) = self.rebuild(hwnd) {
            eprintln!("NATIVE_SURFACE_REBUILD status=error error={error}");
        }
        true
    }
    fn present(&mut self, hwnd: HWND) -> Result<(), String> {
        let clip = &self.clip;
        let frame = &clip.frames[self.animator.frame() % clip.frames.len()];
        let width = self.rect.width as usize;
        let height = self.rect.height as usize;
        let mut pixels = vec![
            0u8;
            width
                .checked_mul(height)
                .and_then(|n| n.checked_mul(4))
                .ok_or("surface too large")?
        ];
        let bounds = clip.source_bounds;
        for y in 0..height {
            let sy = i64::from(bounds.y) + (y as i64 * i64::from(bounds.height) / height as i64);
            for x in 0..width {
                let sx = i64::from(bounds.x) + (x as i64 * i64::from(bounds.width) / width as i64);
                if sx < 0 || sy < 0 || sx >= i64::from(frame.width) || sy >= i64::from(frame.height)
                {
                    continue;
                }
                let source = (sy as usize * frame.width as usize + sx as usize) * 4;
                let dest = (y * width + x) * 4;
                pixels[dest..dest + 4].copy_from_slice(&frame.bgra[source..source + 4]);
            }
        }
        let generation = clip.generation;
        self.surface.present(
            hwnd,
            (self.rect.x + self.preview.0, self.rect.y + self.preview.1),
            &pixels,
        )?;
        self.metrics
            .displayed_generation
            .store(generation, Ordering::SeqCst);
        self.metrics.presents.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
    fn rebuild(&mut self, hwnd: HWND) -> Result<(), String> {
        self.surface = Surface::new(self.rect.width, self.rect.height)?;
        self.present(hwnd)?;
        self.metrics.rebuilds.fetch_add(1, Ordering::SeqCst);
        eprintln!(
            "NATIVE_SURFACE_REBUILD status=ok width={} height={}",
            self.rect.width, self.rect.height
        );
        Ok(())
    }
}
unsafe fn cursor() -> Option<(i32, i32)> {
    let mut p = POINT::default();
    GetCursorPos(&mut p).ok()?;
    Some((p.x, p.y))
}
unsafe extern "system" fn window_proc(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut RefCell<WindowState>;
    if ptr.is_null() {
        return DefWindowProcW(hwnd, msg, w, l);
    }
    if msg == WM_CLOSE {
        if let Ok(mut state) = (*ptr).try_borrow_mut() {
            if let Some(closed) = &state.loader_closed {
                closed.store(true, Ordering::SeqCst);
            }
            state.loader_tx.take();
            state.loader_results.take();
        }
        let _ = DestroyWindow(hwnd);
        return LRESULT(0);
    }
    let Ok(mut state) = (*ptr).try_borrow_mut() else {
        return if msg == WM_NCHITTEST {
            LRESULT(HTTRANSPARENT as isize)
        } else {
            DefWindowProcW(hwnd, msg, w, l)
        };
    };
    match msg {
        WM_NCHITTEST => {
            let point = (
                (l.0 as u32 as u16 as i16) as i32,
                ((l.0 as u32 >> 16) as u16 as i16) as i32,
            );
            let clip = &state.clip;
            let frame = &clip.frames[state.animator.frame() % clip.frames.len()];
            let mut rect = state.rect;
            rect.x += state.preview.0;
            rect.y += state.preview.1;
            let bounds = clip.source_bounds;
            let x = i64::from(point.0) - i64::from(rect.x);
            let y = i64::from(point.1) - i64::from(rect.y);
            let hit = if x >= 0 && y >= 0 && x < i64::from(rect.width) && y < i64::from(rect.height)
            {
                let sx = i64::from(bounds.x) + x * i64::from(bounds.width) / i64::from(rect.width);
                let sy =
                    i64::from(bounds.y) + y * i64::from(bounds.height) / i64::from(rect.height);
                i32::try_from(sx)
                    .ok()
                    .zip(i32::try_from(sy).ok())
                    .is_some_and(|(sx, sy)| {
                        hit_test(&frame.alpha, frame.width, frame.height, sx, sy)
                    })
            } else {
                false
            };
            return LRESULT(if hit {
                HTCLIENT as isize
            } else {
                HTTRANSPARENT as isize
            });
        }
        WM_LBUTTONDOWN => {
            if let Some(point) = cursor() {
                state.press = Some(point);
                let _ = SetCapture(hwnd);
            }
        }
        WM_MOUSEMOVE => {
            if let (Some(start), Some(point)) = (state.press, cursor()) {
                if state.drag.is_none() && drag_threshold_exceeded(start, point) {
                    state.drag = Drag::begin(&state.config.authority, start, Some(state.config.events.clone())).ok();
                }
                if state.drag.is_none() { return LRESULT(0); }
                state.preview = (
                    point.0.saturating_sub(start.0),
                    point.1.saturating_sub(start.1),
                );
                let _ = state.present(hwnd);
            }
        }
        WM_LBUTTONUP => {
            let point = cursor();
            let press = state.press.take();
            let drag = state.drag.take().or_else(|| match (press, point) {
                (Some(start), Some(end)) if drag_threshold_exceeded(start, end) =>
                    Drag::begin(&state.config.authority, start, Some(state.config.events.clone())).ok(),
                _ => None,
            });
            let _ = ReleaseCapture();
            if let Some(drag) = drag {
                if let Some(point) = point {
                    if let Some(start) = press {
                        state.preview = (point.0.saturating_sub(start.0), point.1.saturating_sub(start.1));
                    }
                    let centre = state.rect.center();
                    let dest = (
                        centre.0 + i64::from(state.preview.0),
                        centre.1 + i64::from(state.preview.1),
                    );
                    if let (Ok(x), Ok(y)) = (i32::try_from(dest.0), i32::try_from(dest.1)) {
                        if let Some((monitor, dpi)) =
                            resolve_monitor(&state.config.monitors, (x, y))
                        {
                            if let Ok(slot) = drag.finish(
                                &state.config.authority,
                                point,
                                monitor,
                                dpi,
                                &state.config.boxes,
                            ) {
                                state.rect = slot.visual_rect;
                                let _ = state.config.events.send(Gesture::Drag);
                            }
                        } else {
                            drag.cancel(&state.config.authority);
                        }
                    } else {
                        drag.cancel(&state.config.authority);
                    }
                } else {
                    drag.cancel(&state.config.authority);
                }
                let _ = state.config.events.send(Gesture::GeometryChanged);
            } else if press.is_some() {
                let _ = state.config.events.send(Gesture::Click);
            }
            state.preview = (0, 0);
            if let Err(e) = state.rebuild(hwnd) {
                eprintln!("NATIVE_SURFACE_REBUILD status=error error={e}");
            }
        }
        WM_LBUTTONDBLCLK => {
            if let Some(drag) = state.drag.take() {
                drag.cancel(&state.config.authority);
                let _ = state.config.events.send(Gesture::GeometryChanged);
            }
            state.press = None;
            let _ = ReleaseCapture();
            let _ = state.config.events.send(Gesture::DoubleClick);
        }
        WM_CAPTURECHANGED | WM_CANCELMODE => {
            if let Some(drag) = state.drag.take() {
                drag.cancel(&state.config.authority);
                let _ = state.config.events.send(Gesture::GeometryChanged);
            }
            state.press = None;
            state.preview = (0, 0);
            let _ = state.rebuild(hwnd);
        }
        WM_RBUTTONUP => {
            let _ = state.config.events.send(Gesture::RightClick);
        }
        WM_APP => {
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        }
        WM_DWMCOMPOSITIONCHANGED
        | WM_DWMCOLORIZATIONCOLORCHANGED
        | WM_DISPLAYCHANGE
        | WM_DPICHANGED => {
            state.recovery.notify(Instant::now());
            eprintln!("NATIVE_SURFACE_RECOVERY event={msg} status=scheduled");
        }
        WM_TIMER => {
            state.pump_commands();
            state.pump_loader_results(hwnd);
            let now = Instant::now();
            let elapsed = now.saturating_duration_since(state.last_tick);
            state.last_tick = now;
            let WindowState { animator, clip, .. } = &mut *state;
            animator.advance(elapsed, &clip.delays);
            if state.recovery.due(now) {
                if let Err(e) = state.refresh_monitor() {
                    eprintln!("NATIVE_SURFACE_DPI status=error error={e}");
                }
                if let Err(e) = state.rebuild(hwnd) {
                    eprintln!("NATIVE_SURFACE_REBUILD status=error error={e}");
                }
            } else if let Err(e) = state.present(hwnd) {
                eprintln!("NATIVE_SURFACE_PRESENT status=error error={e}");
            }
        }
        WM_DESTROY => {
            if let Some(closed) = &state.loader_closed {
                closed.store(true, Ordering::SeqCst);
            }
            state.loader_tx.take();
            state.metrics.destroyed.fetch_add(1, Ordering::SeqCst);
            PostQuitMessage(0);
            return LRESULT(0);
        }
        _ => {}
    }
    DefWindowProcW(hwnd, msg, w, l)
}
impl NativeWindow {
    pub fn start(mut config: WindowConfig) -> Result<Self, String> {
        if config.frames.is_empty() {
            return Err("empty animation".into());
        }
        if config.source_bounds.width == 0 || config.source_bounds.height == 0 {
            return Err("empty source bounds".into());
        }
        for f in &config.frames {
            let n = (f.width as usize)
                .checked_mul(f.height as usize)
                .ok_or("invalid frame")?;
            if n == 0 || f.alpha.len() != n || f.bgra.len() != n * 4 {
                return Err("invalid frame".into());
            }
        }
        let old_slot = config.authority.snapshot().map_err(|e| e.to_string())?;
        let prepared_action = if old_slot.action_box_key == config.box_key {
            None
        } else {
            match prepare_action_box(
                &config.authority,
                &config.boxes,
                &config.monitors,
                &config.box_key,
                true,
                Some(config.events.clone()),
            ) {
                Ok(prepared) => Some(prepared),
                Err(error) => {
                    eprintln!(
                        "NATIVE_PET_INITIAL_ACTION status=error generation={} box={} error={error}",
                        config.generation, config.box_key
                    );
                    None
                }
            }
        };
        let slot = prepared_action
            .as_ref()
            .map(|(_, slot)| slot.clone())
            .unwrap_or(old_slot);
        let rect = slot.visual_rect;
        let frames = std::mem::take(&mut config.frames);
        let initial_generation = config.generation;
        let initial_box_key = config.box_key.clone();
        let metrics = Arc::new(WindowMetrics::default());
        let thread_metrics = metrics.clone();
        let loader_closed = Arc::new(AtomicBool::new(false));
        let thread_closed = loader_closed.clone();
        let (commands, command_receiver) = mpsc::channel();
        let (sender, receiver) = mpsc::sync_channel(1);
        let (startup_sender, startup_receiver) = mpsc::sync_channel(1);
        let thread = thread::spawn(move || unsafe {
            SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            let instance = match GetModuleHandleW(None) {
                Ok(v) => HINSTANCE(v.0),
                Err(e) => {
                    let _ = sender.send(Err(e.to_string()));
                    return;
                }
            };
            let class = w!("MalteseNativePetB2");
            let wc = WNDCLASSW {
                style: CS_DBLCLKS,
                lpfnWndProc: Some(window_proc),
                hInstance: instance,
                lpszClassName: class,
                ..Default::default()
            };
            // Registration is process-wide; an already registered identical class is usable.
            RegisterClassW(&wc);
            let hwnd = match CreateWindowExW(
                WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_NOACTIVATE,
                class,
                w!("Maltese pet"),
                WS_POPUP,
                rect.x,
                rect.y,
                rect.width as i32,
                rect.height as i32,
                None,
                None,
                Some(instance),
                None,
            ) {
                Ok(h) => h,
                Err(e) => {
                    let _ = sender.send(Err(e.to_string()));
                    return;
                }
            };
            let surface = match Surface::new(rect.width, rect.height) {
                Ok(s) => s,
                Err(e) => {
                    let _ = DestroyWindow(hwnd);
                    let _ = sender.send(Err(e));
                    return;
                }
            };
            let delays = frames
                .iter()
                .map(|f| Duration::from_millis(u64::from(f.delay_ms)))
                .collect();
            let mut loader_tx_state = None;
            let mut loader_results_state = None;
            if let Some(library) = config.library.take() {
                let (requests_tx, requests_rx) = mpsc::channel();
                let (results_tx, results_rx) = mpsc::channel();
                spawn_action_loader(
                    library,
                    thread_closed.clone(),
                    thread_metrics.clone(),
                    requests_rx,
                    results_tx,
                );
                loader_tx_state = Some(requests_tx);
                loader_results_state = Some(results_rx);
            }
            let clip = Clip {
                generation: config.generation,
                box_key: config.box_key.clone(),
                source_bounds: config.source_bounds,
                frames,
                delays,
            };
            let initial_generation = clip.generation;
            let mut state = Box::new(RefCell::new(WindowState {
                config,
                surface,
                rect,
                clip,
                animator: Animator::default(),
                requested_generation: initial_generation,
                applied_generation: initial_generation,
                commands: command_receiver,
                loader_tx: loader_tx_state,
                loader_results: loader_results_state,
                loader_closed: Some(thread_closed),
                last_tick: Instant::now(),
                recovery: Recovery::default(),
                drag: None,
                press: None,
                preview: (0, 0),
                metrics: thread_metrics,
            }));
            SetWindowLongPtrW(
                hwnd,
                GWLP_USERDATA,
                (&mut *state as *mut RefCell<WindowState>) as isize,
            );
            if let Err(e) = state.borrow_mut().present(hwnd) {
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
                let _ = DestroyWindow(hwnd);
                let _ = sender.send(Err(e));
                return;
            }
            if SetTimer(Some(hwnd), 1, 16, None) == 0 {
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
                let _ = DestroyWindow(hwnd);
                let _ = sender.send(Err("SetTimer failed".into()));
                return;
            }
            if sender.send(Ok(hwnd.0 as isize)).is_err() {
                let _ = DestroyWindow(hwnd);
                return;
            }
            if startup_receiver.recv() != Ok(true) {
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
                let _ = KillTimer(Some(hwnd), 1);
                let _ = DestroyWindow(hwnd);
                return;
            }
            if state.borrow().config.initially_visible {
                let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            }
            let mut message = MSG::default();
            while GetMessageW(&mut message, None, 0, 0).0 > 0 {
                let _ = TranslateMessage(&message);
                DispatchMessageW(&message);
            }
            if IsWindow(Some(hwnd)).as_bool() {
                let _ = KillTimer(Some(hwnd), 1);
                let _ = DestroyWindow(hwnd);
            }
        });
        match receiver.recv() {
            Ok(Ok(hwnd)) => {
                if let Some((guard, next)) = prepared_action {
                    match guard.commit(next) {
                        Ok(committed) => eprintln!(
                            "NATIVE_PET_INITIAL_ACTION_APPLIED generation={} box={} rect=({},{},{}x{}) epoch={}",
                            initial_generation,
                            initial_box_key,
                            committed.visual_rect.x,
                            committed.visual_rect.y,
                            committed.visual_rect.width,
                            committed.visual_rect.height,
                            committed.epoch
                        ),
                        Err(error) => {
                            let _ = startup_sender.send(false);
                            let _ = thread.join();
                            return Err(error.to_string());
                        }
                    }
                }
                if startup_sender.send(true).is_err() {
                    let _ = thread.join();
                    return Err("native window startup handshake failed".into());
                }
                Ok(Self {
                    hwnd,
                    thread: Some(thread),
                    commands,
                    loader_closed,
                    initial_generation,
                    metrics,
                })
            }
            Ok(Err(e)) => {
                let _ = thread.join();
                Err(e)
            }
            Err(e) => {
                let _ = thread.join();
                Err(e.to_string())
            }
        }
    }
    pub fn hwnd(&self) -> isize {
        self.hwnd
    }
    /// Generation of the clip that was loaded synchronously during prepare.
    pub fn generation(&self) -> u64 {
        self.initial_generation
    }
    /// Queue a character/state selection; the window thread ignores older
    /// generations and only applies the latest successfully loaded clip.
    pub fn select(&self, generation: u64, character: PetCharacter, state: &str) {
        let _ = self.commands.send(WindowCommand::Select {
            generation,
            character,
            state: state.to_string(),
        });
    }
    pub fn show(&self) -> Result<(), String> {
        unsafe {
            let hwnd = HWND(self.hwnd as *mut _);
            let mut result = 0usize;
            if SendMessageTimeoutW(
                hwnd,
                WM_APP,
                WPARAM(0),
                LPARAM(0),
                SMTO_ABORTIFHUNG,
                1000,
                Some(&mut result),
            ).0 == 0 || !IsWindowVisible(hwnd).as_bool() {
                return Err("native window did not become visible".into());
            }
            Ok(())
        }
    }
    pub fn close(mut self) -> Result<(), String> {
        let result = self.shutdown();
        if result.is_err() {
            // Keep the join handle alive on a detached reaper instead of losing it.
            if let Some(handle) = self.thread.take() {
                spawn_joiner(handle);
            }
        }
        result
    }
    /// Preserve the join handle on timeout so a background reaper can confirm
    /// eventual termination instead of mistaking a deadline for a close.
    pub fn close_or_return(mut self) -> Result<(), (String, Self)> {
        match self.shutdown() {
            Ok(()) => Ok(()),
            Err(error) => Err((error, self)),
        }
    }
    fn shutdown(&mut self) -> Result<(), String> {
        self.loader_closed.store(true, Ordering::SeqCst);
        let Some(thread) = self.thread.take() else {
            // Without a live thread only the window itself can prove closure.
            if unsafe { IsWindow(Some(HWND(self.hwnd as *mut _))).as_bool() } {
                return Err("native pet window still exists".into());
            }
            return Ok(());
        };
        let post_result = unsafe {
            PostMessageW(
                Some(HWND(self.hwnd as *mut _)),
                WM_CLOSE,
                WPARAM(0),
                LPARAM(0),
            )
            .map_err(|e| e.to_string())
        };
        // The UI thread must not wait forever if the window thread is stuck.
        let deadline = Instant::now() + Duration::from_secs(2);
        while !thread.is_finished() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        if !thread.is_finished() {
            self.thread = Some(thread);
            return Err("native pet thread did not stop within two seconds".into());
        }
        let joined = thread.join();
        let window_exists = unsafe { IsWindow(Some(HWND(self.hwnd as *mut _))).as_bool() };
        if window_exists {
            return Err("native pet window still exists after its thread stopped".into());
        }
        if joined.is_err() {
            return Err("native pet thread panicked".into());
        }
        if post_result.is_err() {
            post_result?;
        }
        Ok(())
    }
}
fn spawn_joiner(handle: JoinHandle<()>) {
    if thread::Builder::new()
        .name("native-pet-close-reaper".into())
        .spawn(move || {
            if handle.join().is_err() {
                eprintln!("NATIVE_PET_WINDOW close_reaper=panicked");
            }
        })
        .is_err()
    {
        eprintln!("NATIVE_PET_WINDOW close_reaper_spawn_failed");
    }
}
impl Drop for NativeWindow {
    fn drop(&mut self) {
        if let Err(error) = self.shutdown() {
            if let Some(handle) = self.thread.take() {
                eprintln!("NATIVE_PET_WINDOW drop_close_unconfirmed error={error}");
                spawn_joiner(handle);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::geometry_authority::ActionBox;
    use crate::pet_characters::{test_support::fixture_library, TestGate};
    static WINDOW_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn desktop_gui_tests_enabled(test_name: &str) -> bool {
        if std::env::var("T71_ENABLE_DESKTOP_TESTS").ok().as_deref() == Some("1") {
            true
        } else {
            eprintln!(
                "[SKIP] native_pet_window::tests::{test_name}: interactive desktop HWND test requires T71_ENABLE_DESKTOP_TESTS=1"
            );
            false
        }
    }

    fn lock_window_tests() -> std::sync::MutexGuard<'static, ()> {
        WINDOW_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
    #[test]
    fn cancelled_guard_settles_without_overwriting_newer_geometry() {
        let authority = Arc::new(Authority::new(DogSlot::new(Rect::new(10, 20, 30, 40), "m", 96, "idle").unwrap()));
        let (tx, rx) = mpsc::channel();
        let before = authority.snapshot().unwrap();
        let guard = IntentGuard::begin(&authority, Intent::Action, Some(tx.clone())).unwrap();
        drop(guard);
        let after = authority.snapshot().unwrap();
        assert_eq!(before.visual_rect, after.visual_rect);
        let stats = authority.stats().unwrap();
        assert_eq!(stats.slot_epoch, stats.issued_epoch);
        assert_eq!(rx.try_recv().unwrap(), Gesture::GeometryChanged);
        let old = IntentGuard::begin(&authority, Intent::Action, Some(tx)).unwrap();
        let newer = IntentGuard::begin(&authority, Intent::Drag, None).unwrap();
        let mut slot = after.clone();
        slot.epoch = 0;
        slot.visual_rect.x += 20;
        newer.commit(slot).unwrap();
        drop(old);
        assert_eq!(authority.snapshot().unwrap().visual_rect.x, 30);
        let stats = authority.stats().unwrap();
        assert_eq!(stats.slot_epoch, stats.issued_epoch);
    }
    fn boxes() -> ActionBoxTable {
        ActionBoxTable::new(ActionBox::new(10.0, 20.0, 100.0, 100.0).unwrap())
    }
    fn fixture_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "maltese-native-window-{tag}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("fixture root");
        dir
    }
    fn start_fixture_window(
        tag: &str,
        gate: Option<Arc<TestGate>>,
    ) -> (NativeWindow, Arc<Authority>, mpsc::Receiver<Gesture>, std::path::PathBuf) {
        let root = fixture_dir(tag);
        let mut library = fixture_library(&root).expect("fixture library");
        let frame = library
            .select_primary(PetCharacter::Xiaobai, "idle")
            .expect("fixture idle selection");
        let clip = library.load_clip(&frame).expect("fixture initial clip");
        library.test_gate = gate;
        let mut action_boxes = ActionBoxTable::new(clip.action_box);
        assert!(action_boxes.insert(&clip.box_key, clip.action_box));
        let authority = Arc::new(Authority::new(
            DogSlot::new(Rect::new(100, 100, 10, 10), "m", 96, "idle").unwrap(),
        ));
        let (events, receiver) = mpsc::channel();
        let monitors = Arc::new(RwLock::new(vec![MonitorSnapshotEntry {
            key: "m".into(),
            dpi: 96,
            rect: Rect::new(0, 0, 1920, 1080),
        }]));
        let box_key = clip.box_key.clone();
        let window = NativeWindow::start(WindowConfig {
            authority: authority.clone(),
            boxes: action_boxes,
            source_bounds: clip.source_bounds,
            frames: clip.frames,
            box_key,
            generation: 1,
            monitors,
            events,
            initially_visible: false,
            library: Some(library),
        })
        .unwrap();
        (window, authority, receiver, root)
    }
    fn wait_for(predicate: impl Fn() -> bool, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if predicate() {
                return true;
            }
            thread::sleep(Duration::from_millis(10));
        }
        predicate()
    }
    #[test]
    fn alpha_boundary_and_outside() {
        let a = [0, 24, 25, 255];
        assert!(!hit_test(&a, 2, 2, 0, 0));
        assert!(!hit_test(&a, 2, 2, 1, 0));
        assert!(hit_test(&a, 2, 2, 0, 1));
        assert!(hit_test(&a, 2, 2, 1, 1));
        assert!(!hit_test(&a, 2, 2, -1, 0));
        assert!(!hit_test(&a, 2, 2, 2, 0));
        let w = Rect::new(-100, -50, 4, 4);
        assert!(!hit_test_scaled(&a, 2, 2, w, (-98, -50)));
        assert!(hit_test_scaled(&a, 2, 2, w, (-100, -48)));
        assert!(!hit_test_scaled(&a, 2, 2, w, (-96, -48)));
    }
    #[test]
    fn monitor_snapshot_never_waits_for_a_writer() {
        let monitors = Arc::new(RwLock::new(vec![MonitorSnapshotEntry {
            key: "m".into(),
            dpi: 96,
            rect: Rect::new(-100, 0, 200, 200),
        }]));
        assert_eq!(resolve_monitor(&monitors, (-1, 1)), Some(("m".into(), 96)));
        let _write = monitors.write().unwrap();
        assert_eq!(resolve_monitor(&monitors, (-1, 1)), None);
    }
    #[test]
    fn drag_rejects_stale_epoch() {
        let slot = DogSlot::new(Rect::new(50, 60, 100, 100), "m", 96, "idle").unwrap();
        let a = Arc::new(Authority::new(slot));
        let drag = Drag::begin(&a, (0, 0), None).unwrap();
        a.begin(Intent::Tuck).unwrap();
        assert!(drag.finish(&a, (10, 10), "m".into(), 96, &boxes()).is_err());
        assert_eq!(a.snapshot().unwrap().visual_rect.x, 50);
    }
    #[test]
    fn click_then_double_click_does_not_issue_epoch_and_cancel_settles_drag() {
        let slot = DogSlot::new(Rect::new(50, 60, 100, 100), "m", 96, "idle").unwrap();
        let authority = Arc::new(Authority::new(slot));
        for point in [(0, 0), (2, -3), (0, 0)] {
            assert!(!drag_threshold_exceeded((0, 0), point));
        }
        assert_eq!(authority.stats().unwrap().issued_epoch, authority.snapshot().unwrap().epoch);
        assert!(drag_threshold_exceeded((0, 0), (4, 0)));
        let drag = Drag::begin(&authority, (0, 0), None).unwrap();
        drag.cancel(&authority);
        assert_eq!(authority.stats().unwrap().issued_epoch, authority.snapshot().unwrap().epoch);
    }
    #[test]
    fn drag_commits_monitor_dpi_and_box_together() {
        let slot = DogSlot::new(Rect::new(50, 60, 100, 100), "m", 96, "idle").unwrap();
        let a = Arc::new(Authority::new(slot));
        let drag = Drag::begin(&a, (0, 0), None).unwrap();
        let moved = drag
            .finish(&a, (-100, 10), "other".into(), 144, &boxes())
            .unwrap();
        assert_eq!(moved.visual_rect, Rect::new(-45, 80, 150, 150));
        assert_eq!(moved.dpi, 144);
        assert_eq!(moved.monitor_key, "other");
        assert_eq!(a.snapshot().unwrap(), moved);
    }
    #[test]
    fn hwnd_renders_hit_tests_recovers_and_exits() {
        if !desktop_gui_tests_enabled("hwnd_renders_hit_tests_recovers_and_exits") {
            return;
        }
        let _window_guard = lock_window_tests();
        use windows::Win32::System::Threading::{
            GetCurrentProcess, GetGuiResources, GR_GDIOBJECTS,
        };
        let before = unsafe { GetGuiResources(GetCurrentProcess(), GR_GDIOBJECTS) };
        let authority = Arc::new(Authority::new(
            DogSlot::new(Rect::new(100, 100, 8, 8), "m", 96, "idle").unwrap(),
        ));
        let frame = Frame {
            width: 2,
            height: 2,
            bgra: vec![0, 0, 0, 0, 0, 0, 0, 24, 0, 0, 0, 25, 0, 0, 0, 255],
            alpha: vec![0, 24, 25, 255],
            delay_ms: 100,
            bounds: Some(Rect::new(0, 0, 2, 2)),
        };
        let (events, receiver) = mpsc::channel();
        let monitors = Arc::new(RwLock::new(vec![MonitorSnapshotEntry {
            key: "m".into(),
            dpi: 96,
            rect: Rect::new(0, 0, 1920, 1080),
        }]));
        let window = NativeWindow::start(WindowConfig {
            authority: authority.clone(),
            boxes: boxes(),
            source_bounds: Rect::new(0, 0, 2, 2),
            frames: vec![frame],
            box_key: "idle".into(),
            generation: 1,
            monitors: monitors.clone(),
            events,
            initially_visible: false,
            library: None,
        })
        .unwrap();
        let metrics = window.metrics.clone();
        let hwnd = HWND(window.hwnd() as *mut _);
        assert!(!unsafe { IsWindowVisible(hwnd).as_bool() });
        window.show().unwrap();
        let visible_deadline = Instant::now() + Duration::from_secs(2);
        while !unsafe { IsWindowVisible(hwnd).as_bool() } && Instant::now() < visible_deadline {
            thread::sleep(Duration::from_millis(10));
        }
        assert!(unsafe { IsWindowVisible(hwnd).as_bool() });
        unsafe {
            SendMessageW(hwnd, WM_RBUTTONUP, Some(WPARAM(0)), Some(LPARAM(0)));
        }
        assert_eq!(
            receiver.recv_timeout(Duration::from_secs(1)).unwrap(),
            Gesture::RightClick
        );
        let hit = |x: u32, y: u32| unsafe {
            SendMessageW(
                hwnd,
                WM_NCHITTEST,
                Some(WPARAM(0)),
                Some(LPARAM(((y << 16) | x) as isize)),
            )
            .0
        };
        assert_eq!(hit(101, 101), HTTRANSPARENT as isize);
        assert_eq!(hit(105, 101), HTTRANSPARENT as isize);
        assert_eq!(hit(101, 105), HTCLIENT as isize);
        assert_eq!(hit(105, 105), HTCLIENT as isize);
        assert!(metrics.presents.load(Ordering::SeqCst) >= 1);
        monitors.write().unwrap()[0].key = "new-monitor".into();
        unsafe {
            for message in [
                WM_DWMCOMPOSITIONCHANGED,
                WM_DWMCOLORIZATIONCOLORCHANGED,
                WM_DISPLAYCHANGE,
                WM_DPICHANGED,
            ] {
                SendMessageW(hwnd, message, Some(WPARAM(0)), Some(LPARAM(0)));
            }
        }
        let deadline = Instant::now() + Duration::from_secs(4);
        while metrics.rebuilds.load(Ordering::SeqCst) == 0 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(25));
        }
        assert_eq!(metrics.rebuilds.load(Ordering::SeqCst), 1);
        assert_eq!(
            receiver.recv_timeout(Duration::from_secs(1)).unwrap(),
            Gesture::GeometryChanged
        );
        assert_eq!(authority.snapshot().unwrap().monitor_key, "new-monitor");
        let close_started = Instant::now();
        window.close().unwrap();
        assert!(close_started.elapsed() < Duration::from_secs(3), "native close exceeded its deadline");
        assert_eq!(metrics.destroyed.load(Ordering::SeqCst), 1);
        let after = unsafe { GetGuiResources(GetCurrentProcess(), GR_GDIOBJECTS) };
        assert_eq!(
            after, before,
            "GDI handles leaked: before={before} after={after}"
        );
    }
    #[test]
    fn empty_animation_fails_before_window_thread_starts() {
        let authority = Arc::new(Authority::new(
            DogSlot::new(Rect::new(10, 10, 8, 8), "m", 96, "idle").unwrap(),
        ));
        let (events, _) = mpsc::channel();
        let result = NativeWindow::start(WindowConfig {
            authority,
            boxes: boxes(),
            source_bounds: Rect::new(0, 0, 2, 2),
            frames: vec![],
            box_key: "idle".into(),
            generation: 1,
            monitors: Arc::new(RwLock::new(vec![])),
            events,
            initially_visible: false,
            library: None,
        });
        assert!(result.is_err());
    }
    /// Creates a hidden message-only window (`HWND_MESSAGE`) owned by a test worker thread
    /// so `PostMessageW(hwnd, WM_CLOSE)` targets only this private test window and NEVER
    /// broadcasts `WM_CLOSE` across the desktop session (as invalid sentinel `hwnd: -1` does
    /// on Windows where `(HWND)-1` aliases `HWND_BROADCAST`).
    fn spawn_stuck_message_window(
        release: mpsc::Receiver<()>,
        expected_close_msgs: usize,
    ) -> (isize, JoinHandle<()>) {
        use windows::core::w;
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, PeekMessageW, HWND_MESSAGE, MSG, PM_REMOVE,
            WINDOW_EX_STYLE, WINDOW_STYLE,
        };
        let (hwnd_tx, hwnd_rx) = mpsc::channel::<isize>();
        let worker = thread::spawn(move || {
            let hwnd = unsafe {
                CreateWindowExW(
                    WINDOW_EX_STYLE::default(),
                    w!("STATIC"),
                    w!("maltese-test-close-only"),
                    WINDOW_STYLE::default(),
                    0,
                    0,
                    0,
                    0,
                    Some(HWND_MESSAGE),
                    None,
                    None,
                    None,
                )
                .expect("create private HWND_MESSAGE window")
            };
            let _ = hwnd_tx.send(hwnd.0 as isize);
            let _ = release.recv_timeout(Duration::from_secs(6));
            if expected_close_msgs > 0 {
                let deadline = Instant::now() + Duration::from_secs(3);
                let mut seen = 0usize;
                let mut msg = MSG::default();
                while seen < expected_close_msgs && Instant::now() < deadline {
                    while unsafe { PeekMessageW(&mut msg, Some(hwnd), 0, 0, PM_REMOVE).as_bool() } {
                        if msg.message == WM_CLOSE {
                            seen += 1;
                        }
                    }
                    if seen < expected_close_msgs {
                        thread::sleep(Duration::from_millis(5));
                    }
                }
            }
            unsafe {
                let _ = DestroyWindow(hwnd);
            }
        });
        let hwnd = hwnd_rx
            .recv_timeout(Duration::from_secs(3))
            .expect("private test hwnd");
        (hwnd, worker)
    }
    #[test]
    fn unresponsive_window_thread_close_is_bounded() {
        let (release, wait) = mpsc::channel::<()>();
        let (hwnd, worker) = spawn_stuck_message_window(wait, 0);
        let window = NativeWindow { hwnd, thread: Some(worker), commands: mpsc::channel().0, loader_closed: Arc::new(AtomicBool::new(false)), initial_generation: 0, metrics: Arc::new(WindowMetrics::default()) };
        let started = Instant::now();
        assert!(window.close().is_err());
        assert!(started.elapsed() < Duration::from_secs(3));
        let _ = release.send(());
    }
    #[test]
    fn close_timeout_is_not_success_and_late_stop_is_confirmed() {
        let (release, wait) = mpsc::channel::<()>();
        // Wait for all 3 WM_CLOSE messages (2 timed-out attempts + 1 confirming attempt)
        // before destroying the private message-only window so PostMessageW never races DestroyWindow.
        let (hwnd, worker) = spawn_stuck_message_window(wait, 3);
        let window = NativeWindow { hwnd, thread: Some(worker), commands: mpsc::channel().0, loader_closed: Arc::new(AtomicBool::new(false)), initial_generation: 0, metrics: Arc::new(WindowMetrics::default()) };
        let started = Instant::now();
        let mut pending = match window.close_or_return() {
            Ok(()) => panic!("stuck thread must not be reported as closed"),
            Err((_, window)) => window,
        };
        // The first attempt waits for its bounded deadline, never a fake success.
        assert!(started.elapsed() >= Duration::from_millis(1900));
        assert!(started.elapsed() < Duration::from_secs(3));
        // Still running: a second attempt must keep reporting unconfirmed.
        pending = match pending.close_or_return() {
            Ok(()) => panic!("thread still running must stay unconfirmed"),
            Err((_, window)) => window,
        };
        // Release the thread: the late exit is then confirmed through the retained handle.
        release.send(()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut confirmed = false;
        while Instant::now() < deadline {
            match pending.close_or_return() {
                Ok(()) => { confirmed = true; break; }
                Err((_, window)) => pending = window,
            }
        }
        assert!(confirmed, "late thread stop must be confirmed as closed");
    }

    #[test]
    fn hwnd_action_switch_commits_geometry_and_matches_hit_generation() {
        if !desktop_gui_tests_enabled("hwnd_action_switch_commits_geometry_and_matches_hit_generation") {
            return;
        }
        let _window_guard = lock_window_tests();
        let (window, authority, events, root) = start_fixture_window("switch", None);
        let metrics = window.metrics.clone();
        let hwnd = HWND(window.hwnd() as *mut _);
        window.show().unwrap();
        assert_eq!(metrics.displayed_generation.load(Ordering::SeqCst), 1);
        let hit = |x: u32, y: u32| unsafe {
            SendMessageW(
                hwnd,
                WM_NCHITTEST,
                Some(WPARAM(0)),
                Some(LPARAM(((y << 16) | x) as isize)),
            )
            .0
        };
        assert_eq!(hit(101, 101), HTCLIENT as isize);

        // Xiaobai happy: action box (6,6,10,10) around the same canvas anchor (100,100).
        window.select(2, PetCharacter::Xiaobai, "happy");
        assert!(wait_for(
            || metrics.displayed_generation.load(Ordering::SeqCst) == 2,
            Duration::from_secs(3)
        ));
        assert_eq!(metrics.displayed_generation.load(Ordering::SeqCst), 2);
        let slot = authority.snapshot().unwrap();
        assert_eq!(slot.action_box_key, "xiaobai:happy");
        assert_eq!(slot.visual_rect, Rect::new(106, 106, 10, 10));
        assert_eq!(slot.monitor_key, "m");
        assert_eq!(slot.dpi, 96);
        assert_eq!(
            events.recv_timeout(Duration::from_secs(1)).unwrap(),
            Gesture::GeometryChanged
        );
        assert_eq!(hit(109, 109), HTCLIENT as isize);
        assert_eq!(hit(102, 102), HTTRANSPARENT as isize);
        assert_eq!(hit(111, 111), HTCLIENT as isize);
        assert_eq!(hit(116, 111), HTTRANSPARENT as isize);

        // Switching to Xiaojimao idle keeps the canvas origin: box (2,3,10,10) -> (102,103,10,10).
        window.select(3, PetCharacter::Xiaojimao, "idle");
        assert!(wait_for(
            || metrics.displayed_generation.load(Ordering::SeqCst) == 3,
            Duration::from_secs(3)
        ));
        let slot = authority.snapshot().unwrap();
        assert_eq!(slot.action_box_key, "xiaojimao:idle");
        assert_eq!(slot.visual_rect, Rect::new(102, 103, 10, 10));
        assert_eq!(hit(103, 104), HTCLIENT as isize);
        assert_eq!(hit(101, 103), HTTRANSPARENT as isize);
        assert_eq!(hit(102, 102), HTTRANSPARENT as isize);
        assert_eq!(metrics.stale_loads.load(Ordering::SeqCst), 0);
        window.close().unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn stale_async_load_cannot_overwrite_newer_selection() {
        if !desktop_gui_tests_enabled("stale_async_load_cannot_overwrite_newer_selection") {
            return;
        }
        let _window_guard = lock_window_tests();
        let gate = TestGate::closed();
        let (window, authority, _events, root) = start_fixture_window("stale", Some(gate.clone()));
        let metrics = window.metrics.clone();
        let hwnd = HWND(window.hwnd() as *mut _);
        window.show().unwrap();
        window.select(2, PetCharacter::Xiaobai, "happy");
        assert!(
            gate.wait_entered(Duration::from_secs(2)),
            "loader did not enter the gated load"
        );
        window.select(3, PetCharacter::Xiaojimao, "idle");
        // Let the window timer consume the newer command before the older load finishes.
        thread::sleep(Duration::from_millis(60));
        gate.open();
        assert!(wait_for(
            || metrics.displayed_generation.load(Ordering::SeqCst) == 3,
            Duration::from_secs(3)
        ));
        assert_eq!(
            metrics.clips_applied.load(Ordering::SeqCst),
            1,
            "the superseded generation must never be applied"
        );
        assert!(metrics.stale_loads.load(Ordering::SeqCst) >= 1);
        let slot = authority.snapshot().unwrap();
        assert_eq!(slot.action_box_key, "xiaojimao:idle");
        assert_eq!(slot.visual_rect, Rect::new(102, 103, 10, 10));
        let hit = |x: u32, y: u32| unsafe {
            SendMessageW(
                hwnd,
                WM_NCHITTEST,
                Some(WPARAM(0)),
                Some(LPARAM(((y << 16) | x) as isize)),
            )
            .0
        };
        assert_eq!(hit(103, 104), HTCLIENT as isize);
        assert_eq!(hit(101, 103), HTTRANSPARENT as isize);
        window.close().unwrap();
        assert!(wait_for(
            || metrics.loader_stopped.load(Ordering::SeqCst),
            Duration::from_secs(2)
        ));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn close_discards_inflight_action_and_never_revives_window_or_geometry() {
        if !desktop_gui_tests_enabled("close_discards_inflight_action_and_never_revives_window_or_geometry") {
            return;
        }
        let _window_guard = lock_window_tests();
        let gate = TestGate::closed();
        let (window, authority, _events, root) = start_fixture_window("exit", Some(gate.clone()));
        let metrics = window.metrics.clone();
        let hwnd = HWND(window.hwnd() as *mut _);
        window.show().unwrap();
        window.select(2, PetCharacter::Xiaobai, "happy");
        assert!(gate.wait_entered(Duration::from_secs(2)));
        let before = authority.snapshot().unwrap();
        let applied_before = metrics.clips_applied.load(Ordering::SeqCst);
        window.close().unwrap();
        assert_eq!(metrics.destroyed.load(Ordering::SeqCst), 1);
        assert!(!unsafe { IsWindow(Some(hwnd)).as_bool() });
        gate.open();
        assert!(
            wait_for(
                || metrics.loader_stopped.load(Ordering::SeqCst),
                Duration::from_secs(2)
            ),
            "loader must stop after the window closed"
        );
        thread::sleep(Duration::from_millis(80));
        assert_eq!(
            metrics.clips_applied.load(Ordering::SeqCst),
            applied_before,
            "an in-flight load finishing after close must be discarded"
        );
        assert_eq!(metrics.displayed_generation.load(Ordering::SeqCst), 1);
        assert_eq!(authority.snapshot().unwrap(), before);
        assert!(!unsafe { IsWindow(Some(hwnd)).as_bool() });
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn preselected_nondefault_multifile_union_first_display_matches_runtime_switch() {
        if !desktop_gui_tests_enabled("preselected_nondefault_multifile_union_first_display_matches_runtime_switch") {
            return;
        }
        let _window_guard = lock_window_tests();
        // Regression for the T-60 B-8 DEFECT-1: a preselected non-default
        // character/action must take its action-wide union box on first display.
        // Fixture mirror: xiaojimao/sleep a.png opaque (2,2,4,12), b.png opaque
        // (12,2,6,12) on 20x20 canvases -> full-frame union (2,2,16,12).
        use crate::pet_characters::test_support::write_png;
        let root = fixture_dir("preselect-union");
        write_png(&root.join("chars/xiaobai/idle/idle.png"), 10, 10, Some((0, 0, 10, 10))).unwrap();
        write_png(&root.join("chars/xiaobai/happy/happy.png"), 20, 20, Some((6, 6, 10, 10))).unwrap();
        write_png(&root.join("chars/xiaojimao/idle/ji.png"), 14, 14, Some((2, 3, 10, 10))).unwrap();
        write_png(&root.join("chars/xiaojimao/sleep/a.png"), 20, 20, Some((2, 2, 4, 12))).unwrap();
        write_png(&root.join("chars/xiaojimao/sleep/b.png"), 20, 20, Some((12, 2, 6, 12))).unwrap();
        write_png(&root.join("chars/shared/idle/s1.png"), 14, 14, Some((2, 2, 10, 10))).unwrap();
        write_png(&root.join("chars/shared/sleep/s2.png"), 14, 14, Some((1, 1, 10, 10))).unwrap();
        let mut library = PetLibrary::load(&root).expect("preselect-union library");
        let frame = library
            .select_primary(PetCharacter::Xiaojimao, "sleeping")
            .expect("preselected xiaojimao sleep");
        let clip = library.load_clip(&frame).expect("preselected clip");
        assert_eq!(clip.box_key, "xiaojimao:sleep");
        assert_eq!(clip.action_box, ActionBox::new(2.0, 2.0, 16.0, 12.0).unwrap());
        assert_eq!(clip.source_bounds, Rect::new(2, 2, 16, 12));
        let mut action_boxes = ActionBoxTable::new(clip.action_box);
        assert!(action_boxes.insert(&clip.box_key, clip.action_box));
        let authority = Arc::new(Authority::new(
            DogSlot::new(Rect::new(100, 100, 10, 10), "m", 96, "idle").unwrap(),
        ));
        let (events, _receiver) = mpsc::channel();
        let monitors = Arc::new(RwLock::new(vec![MonitorSnapshotEntry {
            key: "m".into(),
            dpi: 96,
            rect: Rect::new(0, 0, 1920, 1080),
        }]));
        let box_key = clip.box_key.clone();
        let window = NativeWindow::start(WindowConfig {
            authority: authority.clone(),
            boxes: action_boxes,
            source_bounds: clip.source_bounds,
            frames: clip.frames,
            box_key,
            generation: 2,
            monitors,
            events,
            initially_visible: false,
            library: Some(library),
        })
        .expect("start preselected window");
        let metrics = window.metrics.clone();
        let hwnd = HWND(window.hwnd() as *mut _);
        let slot = authority.snapshot().unwrap();
        // Legacy "idle" slot top-left is the canvas anchor: (100,100)+(2,2) -> (102,102,16,12),
        // the same rect a runtime select(2, Xiaojimao, "sleeping") produces.
        assert_eq!(slot.action_box_key, "xiaojimao:sleep");
        assert_eq!(slot.visual_rect, Rect::new(102, 102, 16, 12));
        assert_eq!(slot.epoch, 1);
        let mut wr = windows::Win32::Foundation::RECT::default();
        unsafe {
            windows::Win32::UI::WindowsAndMessaging::GetWindowRect(hwnd, &mut wr)
                .expect("GetWindowRect");
        }
        assert_eq!((wr.left, wr.top, wr.right - wr.left, wr.bottom - wr.top), (102, 102, 16, 12));
        assert_eq!(metrics.displayed_generation.load(Ordering::SeqCst), 2);
        let hit = |x: i32, y: i32| unsafe {
            SendMessageW(
                hwnd,
                WM_NCHITTEST,
                Some(WPARAM(0)),
                Some(LPARAM((((y as u32 & 0xffff) << 16) | (x as u32 & 0xffff)) as isize)),
            )
            .0
        };
        // Frame a is opaque only in columns [2,6): hits follow the new union rect.
        assert_eq!(hit(102, 102), HTCLIENT as isize);
        assert_eq!(hit(103, 103), HTCLIENT as isize);
        assert_eq!(hit(107, 103), HTTRANSPARENT as isize);
        assert_eq!(hit(115, 105), HTTRANSPARENT as isize);
        window.close().unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn matching_initial_action_key_skips_the_action_commit() {
        if !desktop_gui_tests_enabled("matching_initial_action_key_skips_the_action_commit") {
            return;
        }
        let _window_guard = lock_window_tests();
        let root = fixture_dir("preselect-match");
        let mut library = fixture_library(&root).expect("fixture library");
        let frame = library
            .select_primary(PetCharacter::Xiaojimao, "sleeping")
            .expect("xiaojimao sleeping selection");
        let clip = library.load_clip(&frame).expect("preselected clip");
        assert_eq!(clip.action_box, ActionBox::new(4.0, 4.0, 10.0, 10.0).unwrap());
        let mut action_boxes = ActionBoxTable::new(clip.action_box);
        assert!(action_boxes.insert(&clip.box_key, clip.action_box));
        let authority = Arc::new(Authority::new(
            DogSlot::new(Rect::new(104, 104, 10, 10), "m", 96, "xiaojimao:sleep").unwrap(),
        ));
        let before = authority.snapshot().unwrap();
        let (events, _receiver) = mpsc::channel();
        let monitors = Arc::new(RwLock::new(vec![MonitorSnapshotEntry {
            key: "m".into(),
            dpi: 96,
            rect: Rect::new(0, 0, 1920, 1080),
        }]));
        let box_key = clip.box_key.clone();
        let window = NativeWindow::start(WindowConfig {
            authority: authority.clone(),
            boxes: action_boxes,
            source_bounds: clip.source_bounds,
            frames: clip.frames,
            box_key,
            generation: 2,
            monitors,
            events,
            initially_visible: false,
            library: Some(library),
        })
        .expect("start matching window");
        assert_eq!(authority.snapshot().unwrap(), before);
        window.close().unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn failed_initial_action_commit_mirrors_legacy_then_retries_with_correct_hit_box() {
        if !desktop_gui_tests_enabled("failed_initial_action_commit_mirrors_legacy_then_retries_with_correct_hit_box") {
            return;
        }
        let _window_guard = lock_window_tests();
        let root = fixture_dir("initial-action-retry");
        let mut library = fixture_library(&root).expect("retry fixture library");
        let frame = library
            .select_primary(PetCharacter::Xiaojimao, "sleeping")
            .unwrap();
        let clip = library.load_clip(&frame).unwrap();
        let mut action_boxes = ActionBoxTable::new(clip.action_box);
        assert!(action_boxes.insert(&clip.box_key, clip.action_box));
        let authority = Arc::new(Authority::new(
            DogSlot::new(Rect::new(100, 100, 10, 10), "m", 96, "idle").unwrap(),
        ));
        let monitors = Arc::new(RwLock::new(vec![MonitorSnapshotEntry {
            key: "m".into(),
            dpi: 96,
            rect: Rect::new(0, 0, 1920, 1080),
        }]));

        // An initialization failure drops the prepared candidate without committing it.
        let before = authority.snapshot().unwrap();
        let (pending_epoch, pending) = prepare_action_box(
            &authority,
            &action_boxes,
            &monitors,
            &clip.box_key,
            true,
            None,
        )
        .expect("prepare action geometry");
        assert_eq!(pending.visual_rect, Rect::new(104, 104, 10, 10));
        assert_eq!(authority.snapshot().unwrap(), before);
        assert_eq!(authority.stats().unwrap().commits, 0);
        drop((pending_epoch, pending));

        assert!(authority.mirror(Rect::new(100, 100, 40, 40), "m".into(), 96));
        let mirrored = authority.snapshot().unwrap();
        assert_eq!(mirrored.action_box_key, "idle");
        assert_eq!(mirrored.visual_rect, Rect::new(100, 100, 40, 40));

        let (events, _receiver) = mpsc::channel();
        let window = NativeWindow::start(WindowConfig {
            authority: authority.clone(),
            boxes: action_boxes,
            source_bounds: clip.source_bounds,
            frames: clip.frames,
            box_key: clip.box_key.clone(),
            generation: 2,
            monitors,
            events,
            initially_visible: false,
            library: Some(library),
        })
        .expect("retry starts with committed action geometry");
        let slot = authority.snapshot().unwrap();
        assert_eq!(slot.action_box_key, "xiaojimao:sleep");
        assert_eq!(slot.visual_rect, Rect::new(104, 104, 10, 10));
        assert_eq!(slot.epoch, mirrored.epoch + 1);
        let hwnd = HWND(window.hwnd() as *mut _);
        let hit = |x: i32, y: i32| unsafe {
            SendMessageW(
                hwnd,
                WM_NCHITTEST,
                Some(WPARAM(0)),
                Some(LPARAM(
                    (((y as u32 & 0xffff) << 16) | (x as u32 & 0xffff)) as isize,
                )),
            )
            .0
        };
        assert_eq!(hit(108, 108), HTCLIENT as isize);
        assert_eq!(hit(103, 108), HTTRANSPARENT as isize);
        assert_eq!(hit(114, 108), HTTRANSPARENT as isize);
        window.close().unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn initial_action_epoch_exhaustion_keeps_legacy_geometry() {
        if !desktop_gui_tests_enabled("initial_action_epoch_exhaustion_keeps_legacy_geometry") {
            return;
        }
        let _window_guard = lock_window_tests();
        let root = fixture_dir("initial-action-epoch-exhausted");
        let mut library = fixture_library(&root).unwrap();
        let frame = library
            .select_primary(PetCharacter::Xiaojimao, "sleeping")
            .unwrap();
        let clip = library.load_clip(&frame).unwrap();
        let mut action_boxes = ActionBoxTable::new(clip.action_box);
        assert!(action_boxes.insert(&clip.box_key, clip.action_box));
        let mut original = DogSlot::new(Rect::new(100, 100, 10, 10), "m", 96, "idle").unwrap();
        original.epoch = u64::MAX;
        let authority = Arc::new(Authority::new(original.clone()));
        let (events, _receiver) = mpsc::channel();
        let window = NativeWindow::start(WindowConfig {
            authority: authority.clone(),
            boxes: action_boxes,
            source_bounds: clip.source_bounds,
            frames: clip.frames,
            box_key: clip.box_key,
            generation: 2,
            monitors: Arc::new(RwLock::new(vec![])),
            events,
            initially_visible: false,
            library: Some(library),
        })
        .expect("exhausted epoch safely uses legacy geometry");
        assert_eq!(authority.snapshot().unwrap(), original);
        assert_eq!(authority.stats().unwrap().commits, 0);
        let mut wr = windows::Win32::Foundation::RECT::default();
        unsafe {
            windows::Win32::UI::WindowsAndMessaging::GetWindowRect(
                HWND(window.hwnd() as *mut _),
                &mut wr,
            )
            .unwrap();
        }
        assert_eq!(
            (wr.left, wr.top, wr.right - wr.left, wr.bottom - wr.top),
            (100, 100, 10, 10)
        );
        window.close().unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }
}
