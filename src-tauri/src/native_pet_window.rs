//! Input primitives shared by a future native window procedure.
#![allow(dead_code)]
use crate::geometry_authority::{ActionBoxTable, Authority, DogSlot, GeometryError, Intent, Rect};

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
pub struct Drag {
    epoch: u64,
    start: (i32, i32),
    slot: DogSlot,
}
impl Drag {
    pub fn begin(authority: &Authority, start: (i32, i32)) -> Result<Self, GeometryError> {
        let epoch = authority.begin(Intent::Drag)?;
        let slot = authority.snapshot()?;
        Ok(Self { epoch, start, slot })
    }
    /// Commit the target monitor, DPI and action box atomically.
    pub fn finish(
        self,
        authority: &Authority,
        point: (i32, i32),
        monitor_key: String,
        dpi: u32,
        boxes: &ActionBoxTable,
    ) -> Result<DogSlot, GeometryError> {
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
        authority.commit(self.epoch, slot)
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
        atomic::{AtomicUsize, Ordering},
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
    pub monitors: MonitorSnapshot,
    pub events: mpsc::Sender<Gesture>,
    pub initially_visible: bool,
}
#[derive(Default)]
pub struct WindowMetrics {
    pub presents: AtomicUsize,
    pub rebuilds: AtomicUsize,
    pub destroyed: AtomicUsize,
}
pub struct NativeWindow {
    hwnd: isize,
    thread: Option<JoinHandle<()>>,
    pub metrics: Arc<WindowMetrics>,
}
struct WindowState {
    config: WindowConfig,
    surface: Surface,
    rect: Rect,
    frames: Vec<Frame>,
    animator: Animator,
    delays: Vec<Duration>,
    last_tick: Instant,
    recovery: Recovery,
    drag: Option<Drag>,
    press: Option<(i32, i32)>,
    preview: (i32, i32),
    metrics: Arc<WindowMetrics>,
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
        let epoch = self
            .config
            .authority
            .begin(Intent::MonitorOrDpiChange)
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
        self.rect = self
            .config
            .authority
            .commit(epoch, next)
            .map_err(|e| e.to_string())?
            .visual_rect;
        let _ = self.config.events.send(Gesture::GeometryChanged);
        Ok(())
    }
    fn present(&mut self, hwnd: HWND) -> Result<(), String> {
        let frame = &self.frames[self.animator.frame()];
        let width = self.rect.width as usize;
        let height = self.rect.height as usize;
        let mut pixels = vec![
            0u8;
            width
                .checked_mul(height)
                .and_then(|n| n.checked_mul(4))
                .ok_or("surface too large")?
        ];
        let bounds = self.config.source_bounds;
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
        self.surface.present(
            hwnd,
            (self.rect.x + self.preview.0, self.rect.y + self.preview.1),
            &pixels,
        )?;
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
            let frame = &state.frames[state.animator.frame()];
            let mut rect = state.rect;
            rect.x += state.preview.0;
            rect.y += state.preview.1;
            let bounds = state.config.source_bounds;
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
                if let Ok(drag) = Drag::begin(&state.config.authority, point) {
                    state.drag = Some(drag);
                    state.press = Some(point);
                    let _ = SetCapture(hwnd);
                }
            }
        }
        WM_MOUSEMOVE => {
            if let (Some(start), Some(point)) = (state.press, cursor()) {
                state.preview = (
                    point.0.saturating_sub(start.0),
                    point.1.saturating_sub(start.1),
                );
                let _ = state.present(hwnd);
            }
        }
        WM_LBUTTONUP => {
            let _ = ReleaseCapture();
            if let (Some(drag), Some(start), Some(point)) =
                (state.drag.take(), state.press.take(), cursor())
            {
                let moved = (i64::from(point.0) - i64::from(start.0)).abs() > 3
                    || (i64::from(point.1) - i64::from(start.1)).abs() > 3;
                if moved {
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
                        }
                    }
                } else {
                    let _ = state.config.events.send(Gesture::Click);
                }
            }
            state.preview = (0, 0);
            if let Err(e) = state.rebuild(hwnd) {
                eprintln!("NATIVE_SURFACE_REBUILD status=error error={e}");
            }
        }
        WM_LBUTTONDBLCLK => {
            state.drag = None;
            state.press = None;
            let _ = ReleaseCapture();
            let _ = state.config.events.send(Gesture::DoubleClick);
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
            let now = Instant::now();
            let elapsed = now.saturating_duration_since(state.last_tick);
            state.last_tick = now;
            let WindowState {
                animator, delays, ..
            } = &mut *state;
            animator.advance(elapsed, delays);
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
        let rect = config
            .authority
            .snapshot()
            .map_err(|e| e.to_string())?
            .visual_rect;
        let frames = std::mem::take(&mut config.frames);
        let metrics = Arc::new(WindowMetrics::default());
        let thread_metrics = metrics.clone();
        let (sender, receiver) = mpsc::sync_channel(1);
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
            let mut state = Box::new(RefCell::new(WindowState {
                config,
                surface,
                rect,
                frames,
                animator: Animator::default(),
                delays,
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
            if state.borrow().config.initially_visible {
                let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            }
            if sender.send(Ok(hwnd.0 as isize)).is_err() {
                let _ = DestroyWindow(hwnd);
                return;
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
            Ok(Ok(hwnd)) => Ok(Self {
                hwnd,
                thread: Some(thread),
                metrics,
            }),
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
    fn boxes() -> ActionBoxTable {
        ActionBoxTable::new(ActionBox::new(10.0, 20.0, 100.0, 100.0).unwrap())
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
        let a = Authority::new(slot);
        let drag = Drag::begin(&a, (0, 0)).unwrap();
        a.begin(Intent::Tuck).unwrap();
        assert!(drag.finish(&a, (10, 10), "m".into(), 96, &boxes()).is_err());
        assert_eq!(a.snapshot().unwrap().visual_rect.x, 50);
    }
    #[test]
    fn drag_commits_monitor_dpi_and_box_together() {
        let slot = DogSlot::new(Rect::new(50, 60, 100, 100), "m", 96, "idle").unwrap();
        let a = Authority::new(slot);
        let drag = Drag::begin(&a, (0, 0)).unwrap();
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
            monitors: monitors.clone(),
            events,
            initially_visible: false,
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
            monitors: Arc::new(RwLock::new(vec![])),
            events,
            initially_visible: false,
        });
        assert!(result.is_err());
    }
    #[test]
    fn unresponsive_window_thread_close_is_bounded() {
        let (release, wait) = mpsc::channel::<()>();
        let worker = thread::spawn(move || { let _ = wait.recv_timeout(Duration::from_secs(5)); });
        let window = NativeWindow { hwnd: -1, thread: Some(worker), metrics: Arc::new(WindowMetrics::default()) };
        let started = Instant::now();
        assert!(window.close().is_err());
        assert!(started.elapsed() < Duration::from_secs(3));
        let _ = release.send(());
    }
    #[test]
    fn close_timeout_is_not_success_and_late_stop_is_confirmed() {
        let (release, wait) = mpsc::channel::<()>();
        let worker = thread::spawn(move || { let _ = wait.recv_timeout(Duration::from_secs(6)); });
        let window = NativeWindow { hwnd: -1, thread: Some(worker), metrics: Arc::new(WindowMetrics::default()) };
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
}
