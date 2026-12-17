//! WebView2 崩溃/黑屏/僵死自动恢复与双向健康心跳看门狗（Bug 2 修复）。
//!
//! 职责划分：
//! - 策略与熔断器纯状态机见 [`crate::webview_recovery_policy`]；
//! - 系统电源/锁屏/显示变更/DWM 监听见 [`crate::display_surface_watch`]；
//! - 本模块负责 `ICoreWebView2::add_ProcessFailed` 挂载、5s 心跳巡检、DirectComposition
//!   重绘刷新、软重载与安全窗口重建。

use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, Position, Size, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder,
};
use webview2_com::{
    Microsoft::Web::WebView2::Win32::COREWEBVIEW2_PROCESS_FAILED_KIND, ProcessFailedEventHandler,
};
use windows::Win32::{
    Foundation::HWND,
    Graphics::Gdi::{RedrawWindow, RDW_ALLCHILDREN, RDW_FRAME, RDW_INVALIDATE, RDW_UPDATENOW},
    UI::WindowsAndMessaging::{
        SetWindowPos, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSIZE,
        SWP_NOZORDER,
    },
};

pub use crate::webview_recovery_policy::{
    plan_recovery_action, BreakerConfig, BreakerDecision, RecoveryAction, RecoveryReason,
    WindowCircuitBreaker, DEFAULT_BREAKER_MAX_ATTEMPTS,
};

/// 心跳巡检间隔（秒）。
const HEARTBEAT_CHECK_INTERVAL_SECS: u64 = 5;
/// 可见窗口允许无心跳的最长时间（毫秒），超时触发自动恢复。
const HEARTBEAT_TIMEOUT_MS: u64 = 20_000;
/// 睡眠/解锁/显示变更后的宽限期（毫秒），避免刚醒来误判失联。
const DISPLAY_RESUME_GRACE_MS: u64 = 12_000;

/// 需要参与表面恢复与巡检的已知窗口列表。
pub(crate) const MONITORED_WINDOW_LABELS: [&str; 12] = [
    "main",
    "bubble",
    "bongo-pet",
    "companion-1",
    "companion-2",
    "companion-3",
    "companion-4",
    "cursor-pet",
    "pinned",
    "settings",
    "translation",
    "billiards",
];

#[derive(Clone, Debug)]
struct HeartbeatEntry {
    last_seen_ms: u64,
    first_visible_ms: u64,
    seq: u64,
    has_heartbeat: bool,
}

static RECOVERY_INITIALIZED: OnceLock<()> = OnceLock::new();
/// 主窗口正在销毁重建期间置位，阻止 Tauri `ExitRequested` 在唯一窗口关闭时退出整个进程。
static RECREATING_MAIN_WINDOW: AtomicBool = AtomicBool::new(false);

static ATTACHED_HWNDS: OnceLock<Mutex<HashSet<(String, isize)>>> = OnceLock::new();
static BREAKERS: OnceLock<Mutex<HashMap<String, WindowCircuitBreaker>>> = OnceLock::new();
static HEARTBEATS: OnceLock<Mutex<HashMap<String, HeartbeatEntry>>> = OnceLock::new();
static IN_FLIGHT_RECOVERY: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

fn attached_hwnds() -> &'static Mutex<HashSet<(String, isize)>> {
    ATTACHED_HWNDS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn breakers() -> &'static Mutex<HashMap<String, WindowCircuitBreaker>> {
    BREAKERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn heartbeats() -> &'static Mutex<HashMap<String, HeartbeatEntry>> {
    HEARTBEATS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn in_flight() -> &'static Mutex<HashSet<String>> {
    IN_FLIGHT_RECOVERY.get_or_init(|| Mutex::new(HashSet::new()))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

/// 主窗口是否正处于安全重建窗口期（供 `RunEvent::ExitRequested` 防止误退出）。
pub fn is_recreating_main_window() -> bool {
    RECREATING_MAIN_WINDOW.load(Ordering::SeqCst)
}

struct MainRecreateGuard;

impl MainRecreateGuard {
    fn enter() -> Self {
        RECREATING_MAIN_WINDOW.store(true, Ordering::SeqCst);
        Self
    }
}

impl Drop for MainRecreateGuard {
    fn drop(&mut self) {
        RECREATING_MAIN_WINDOW.store(false, Ordering::SeqCst);
    }
}

struct InFlightGuard {
    label: String,
}

impl InFlightGuard {
    fn acquire(label: &str) -> Option<Self> {
        let mut set = in_flight().lock().ok()?;
        if set.insert(label.to_string()) {
            Some(Self {
                label: label.to_string(),
            })
        } else {
            None
        }
    }
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        if let Ok(mut set) = in_flight().lock() {
            set.remove(&self.label);
        }
    }
}

/// 初始化全局心跳看门狗与系统电源/锁屏/DWM 监听器（只启动一次）。
pub fn init(app: &AppHandle) {
    if RECOVERY_INITIALIZED.set(()).is_err() {
        return;
    }
    spawn_heartbeat_watchdog(app.clone());
    crate::display_surface_watch::start(app.clone());
    eprintln!("WEBVIEW_RECOVERY initialized watchdog=5s timeout=20s breaker=3/60s");
}

/// 记录窗口健康心跳（由前端周期性调用，或 `frontend_ready` 握手时调用）。
pub fn record_heartbeat(label: &str, seq: u64) {
    let now = now_ms();
    if let Ok(mut map) = heartbeats().lock() {
        let entry = map.entry(label.to_string()).or_insert(HeartbeatEntry {
            last_seen_ms: now,
            first_visible_ms: now,
            seq,
            has_heartbeat: true,
        });
        entry.last_seen_ms = now;
        entry.seq = seq;
        entry.has_heartbeat = true;
    }
    if let Ok(mut map) = breakers().lock() {
        if let Some(breaker) = map.get_mut(label) {
            breaker.record_healthy();
        }
    }
}

pub(crate) fn bump_heartbeat_grace(label: &str) {
    let now = now_ms();
    if let Ok(mut map) = heartbeats().lock() {
        if let Some(entry) = map.get_mut(label) {
            entry.last_seen_ms = now;
        }
    }
}

/// 前端轻量心跳命令。
#[tauri::command]
pub fn webview_heartbeat(label: String, seq: u64) {
    if !label.is_empty() {
        record_heartbeat(&label, seq);
    }
}

/// 手动重新加载界面（供托盘菜单、快捷键及诊断脚本调用）。
#[tauri::command]
pub async fn reload_webview_ui(app: AppHandle, label: Option<String>) -> Result<(), String> {
    let target = label.unwrap_or_else(|| crate::WINDOW_LABEL.to_string());
    tauri::async_runtime::spawn_blocking(move || {
        execute_recovery_blocking(&app, &target, RecoveryReason::ManualReload);
    })
    .await
    .map_err(|error| error.to_string())
}

/// 托盘入口：手动重载主窗口与当前可见浮层窗口，并重置熔断状态。
pub fn manual_reload_all(app: AppHandle) {
    tauri::async_runtime::spawn_blocking(move || {
        execute_recovery_blocking(&app, crate::WINDOW_LABEL, RecoveryReason::ManualReload);
        for label in MONITORED_WINDOW_LABELS {
            if label == crate::WINDOW_LABEL {
                continue;
            }
            if let Some(window) = app.get_webview_window(label) {
                if window.is_visible().unwrap_or(false) {
                    execute_recovery_blocking(&app, label, RecoveryReason::ManualReload);
                }
            }
        }
    });
}

/// 为指定 `WebviewWindow` 挂载原生 WebView2 `ICoreWebView2::add_ProcessFailed` 崩溃监听。
pub fn attach_window(app: &AppHandle, window: &WebviewWindow) {
    let label = window.label().to_string();
    let hwnd_key = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
    if hwnd_key != 0 {
        if let Ok(mut attached) = attached_hwnds().lock() {
            if !attached.insert((label.clone(), hwnd_key)) {
                return;
            }
        }
    }

    let app_handle = app.clone();
    let label_for_cb = label.clone();
    if let Err(error) = window.with_webview(move |platform_webview| {
        let controller = platform_webview.controller();
        let core_webview = match unsafe { controller.CoreWebView2() } {
            Ok(wv) => wv,
            Err(error) => {
                eprintln!(
                    "WEBVIEW_RECOVERY attach_failed label={label_for_cb} stage=CoreWebView2 error={error}"
                );
                return;
            }
        };

        let app_in_handler = app_handle.clone();
        let label_in_handler = label_for_cb.clone();
        let handler = ProcessFailedEventHandler::create(Box::new(move |_sender, args| {
            let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND(9);
            if let Some(args) = args {
                let _ = unsafe { args.ProcessFailedKind(&mut kind) };
            }
            let reason = RecoveryReason::from_process_failed_kind(kind);
            let kind_name = RecoveryReason::kind_name(kind);
            crate::paths::startup_log(&format!(
                "WEBVIEW_PROCESS_FAILED label={} kind={} code={} reason={}",
                label_in_handler,
                kind_name,
                kind.0,
                reason.as_str()
            ));
            request_recovery(&app_in_handler, &label_in_handler, reason);
            Ok(())
        }));

        let mut token = 0i64;
        match unsafe { core_webview.add_ProcessFailed(&handler, &mut token) } {
            Ok(()) => {
                eprintln!(
                    "WEBVIEW_RECOVERY attached label={label_for_cb} hwnd=0x{hwnd_key:x} token={token}"
                );
            }
            Err(error) => {
                eprintln!(
                    "WEBVIEW_RECOVERY attach_failed label={label_for_cb} stage=add_ProcessFailed error={error}"
                );
            }
        }
    }) {
        eprintln!("WEBVIEW_RECOVERY with_webview_failed label={label} error={error}");
    }
}

/// 异步请求对指定窗口执行崩溃/卡死恢复（可安全在 COM 回调或主线程中调用）。
pub fn request_recovery(app: &AppHandle, label: &str, reason: RecoveryReason) {
    let app = app.clone();
    let label = label.to_string();
    let _ = thread::Builder::new()
        .name(format!("wv-recover-{label}"))
        .spawn(move || {
            execute_recovery_blocking(&app, &label, reason);
        });
}

fn execute_recovery_blocking(app: &AppHandle, label: &str, reason: RecoveryReason) {
    let Some(_guard) = InFlightGuard::acquire(label) else {
        eprintln!(
            "WEBVIEW_RECOVERY skipped label={label} reason={} detail=already_in_flight",
            reason.as_str()
        );
        return;
    };

    let bypass = matches!(reason, RecoveryReason::ManualReload);
    let decision = {
        let mut map = match breakers().lock() {
            Ok(guard) => guard,
            Err(_) => return,
        };
        let breaker = map
            .entry(label.to_string())
            .or_insert_with(|| WindowCircuitBreaker::new(BreakerConfig::default()));
        breaker.try_acquire(now_ms(), bypass)
    };

    let (attempt_in_window, consecutive_failures, backoff_ms) = match decision {
        BreakerDecision::Allow {
            attempt_in_window,
            consecutive_failures,
            backoff_ms,
        } => (attempt_in_window, consecutive_failures, backoff_ms),
        BreakerDecision::Cooldown { remaining_ms } => {
            eprintln!(
                "WEBVIEW_RECOVERY cooldown label={label} reason={} remaining_ms={remaining_ms}",
                reason.as_str()
            );
            return;
        }
        BreakerDecision::CircuitOpen { attempts_in_window } => {
            crate::paths::startup_log(&format!(
                "WEBVIEW_RECOVERY circuit=OPEN label={label} reason={} attempts_in_60s={attempts_in_window} action=halted_manual_reload_available",
                reason.as_str()
            ));
            return;
        }
    };

    let action = plan_recovery_action(reason, consecutive_failures);
    if matches!(action, RecoveryAction::LogOnly) {
        eprintln!(
            "WEBVIEW_RECOVERY observed label={label} reason={} action=log_only",
            reason.as_str()
        );
        return;
    }

    crate::paths::startup_log(&format!(
        "WEBVIEW_RECOVERY begin label={label} reason={} action={action:?} attempt={attempt_in_window}/{DEFAULT_BREAKER_MAX_ATTEMPTS} backoff_ms={backoff_ms}",
        reason.as_str()
    ));

    if backoff_ms > 0 {
        thread::sleep(Duration::from_millis(backoff_ms));
    }

    match action {
        RecoveryAction::ReloadOnly => {
            let reloaded = soft_reload_window(app, label);
            eprintln!("WEBVIEW_RECOVERY done label={label} mode=reload_only ok={reloaded}");
        }
        RecoveryAction::ReloadThenRecreate => {
            if soft_reload_window(app, label) {
                bump_heartbeat_grace(label);
                eprintln!("WEBVIEW_RECOVERY done label={label} mode=soft_reload ok=true");
            } else {
                eprintln!("WEBVIEW_RECOVERY escalate label={label} from=soft_reload to=recreate");
                let rebuilt = recreate_window(app, label);
                crate::paths::startup_log(&format!(
                    "WEBVIEW_RECOVERY done label={label} mode=recreate_after_reload_fail ok={rebuilt}"
                ));
            }
        }
        RecoveryAction::RecreateWindow => {
            let rebuilt = recreate_window(app, label);
            crate::paths::startup_log(&format!(
                "WEBVIEW_RECOVERY done label={label} mode=recreate ok={rebuilt}"
            ));
        }
        RecoveryAction::LogOnly => {}
    }
}

/// 强制刷新单个透明 WebView2 窗口的 DirectComposition 表面与绘制脏区。
pub fn force_webview_repaint(window: &WebviewWindow, reason: &str) {
    let label = window.label().to_string();
    let reason_owned = reason.to_string();
    let _ = window.with_webview(move |platform_webview| {
        let controller = platform_webview.controller();
        unsafe {
            let _ = controller.SetIsVisible(false);
            let _ = controller.SetIsVisible(true);
            let _ = controller.NotifyParentWindowPositionChanged();
        }
        eprintln!("WEBVIEW_REPAINT controller_refreshed label={label} reason={reason_owned}");
    });

    if let Ok(hwnd) = window.hwnd() {
        let raw = HWND(hwnd.0 as *mut _);
        unsafe {
            let _ = RedrawWindow(
                Some(raw),
                None,
                None,
                RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_UPDATENOW | RDW_FRAME,
            );
            let _ = SetWindowPos(
                raw,
                None,
                0,
                0,
                0,
                0,
                SWP_NOMOVE
                    | SWP_NOSIZE
                    | SWP_NOZORDER
                    | SWP_NOACTIVATE
                    | SWP_NOOWNERZORDER
                    | SWP_FRAMECHANGED,
            );
        }
    }
    let _ = window.emit(
        "maltese-force-repaint",
        serde_json::json!({ "reason": reason }),
    );
}

/// 软重载：调用 `ICoreWebView2::Reload()`（或 `window.reload()`）并刷新表面。
fn soft_reload_window(app: &AppHandle, label: &str) -> bool {
    let Some(window) = app.get_webview_window(label) else {
        return false;
    };
    let com_ok = Arc::new(AtomicBool::new(false));
    let com_ok_cb = Arc::clone(&com_ok);
    let label_owned = label.to_string();
    let dispatched = window.with_webview(move |platform_webview| {
        let controller = platform_webview.controller();
        if let Ok(core) = unsafe { controller.CoreWebView2() } {
            match unsafe { core.Reload() } {
                Ok(()) => {
                    com_ok_cb.store(true, Ordering::SeqCst);
                    unsafe {
                        let _ = controller.SetIsVisible(false);
                        let _ = controller.SetIsVisible(true);
                        let _ = controller.NotifyParentWindowPositionChanged();
                    }
                    eprintln!("WEBVIEW_RECOVERY com_reload_ok label={label_owned}");
                }
                Err(error) => {
                    eprintln!("WEBVIEW_RECOVERY com_reload_err label={label_owned} error={error}");
                }
            }
        }
    });
    if dispatched.is_ok() {
        thread::sleep(Duration::from_millis(120));
    }
    let ok = if com_ok.load(Ordering::SeqCst) {
        true
    } else {
        window.reload().is_ok()
    };
    if ok {
        force_webview_repaint(&window, "soft_reload");
        if label == crate::WINDOW_LABEL && crate::is_island_shown() {
            let dispatch = app.clone();
            let _ = crate::native_pet_lifecycle::legacy_operation(&dispatch, move || {
                let _ = window.show();
                let _ = window.set_always_on_top(true);
            });
        }
    }
    ok
}

/// 安全重建窗口（必须在后台线程调用，绝不在主线程同步调用以规避 wry#583）。
fn recreate_window(app: &AppHandle, label: &str) -> bool {
    if label == crate::WINDOW_LABEL {
        return recreate_main_window(app);
    }
    recreate_secondary_window(app, label)
}

fn wait_window_removed(app: &AppHandle, label: &str, timeout: Duration) -> bool {
    let deadline = std::time::Instant::now() + timeout;
    while std::time::Instant::now() < deadline {
        if app.get_webview_window(label).is_none() {
            return true;
        }
        thread::sleep(Duration::from_millis(50));
    }
    app.get_webview_window(label).is_none()
}

fn recreate_secondary_window(app: &AppHandle, label: &str) -> bool {
    let mut was_visible = false;
    let mut saved_pos: Option<PhysicalPosition<i32>> = None;
    let mut saved_size: Option<PhysicalSize<u32>> = None;

    if let Some(old) = app.get_webview_window(label) {
        was_visible = old.is_visible().unwrap_or(false);
        saved_pos = old.outer_position().ok();
        saved_size = old.outer_size().ok();
        let _ = old.destroy();
        let _ = wait_window_removed(app, label, Duration::from_millis(1500));
    }

    match crate::window_factory::ensure(app, label) {
        Ok(new_window) => {
            if let Some(size) = saved_size {
                if size.width >= 32 && size.height >= 32 {
                    let _ = new_window.set_size(Size::Physical(size));
                }
            }
            if let Some(pos) = saved_pos {
                if pos.x > -30_000 && pos.y > -30_000 {
                    let _ = new_window.set_position(Position::Physical(pos));
                }
            }
            if was_visible {
                let _ = new_window.show();
            }
            if label == "bongo-pet" || label.starts_with("companion-") || label == "cursor-pet" {
                if let Some(config) = crate::desktop_extras::last_config() {
                    let _ = crate::desktop_extras::sync_extras_now(app, &config);
                }
            }
            bump_heartbeat_grace(label);
            true
        }
        Err(error) => {
            eprintln!("WEBVIEW_RECOVERY recreate_secondary_failed label={label} error={error}");
            false
        }
    }
}

fn recreate_main_window(app: &AppHandle) -> bool {
    let _guard = MainRecreateGuard::enter();
    let was_visible = crate::is_island_shown();
    let mut saved_pos: Option<PhysicalPosition<i32>> = None;
    let mut saved_size: Option<PhysicalSize<u32>> = None;
    let mut target_url = WebviewUrl::App("index.html".into());

    // 主窗口重建必须复用原 data directory 和 WebView2 选项
    // （additionalBrowserArgs / browserExtensionsEnabled / scrollBarStyle）。
    // 同一个 profile 上 EnvironmentOptions 变化会报 0x8007139F，
    // 重建出来的主窗口会只剩原生壳、没有 WebView。

    if let Some(old) = app.get_webview_window(crate::WINDOW_LABEL) {
        saved_pos = old.outer_position().ok();
        saved_size = old.outer_size().ok();
        if let Ok(url) = old.url() {
            if url.scheme() == "http" && url.host_str() == Some("maltese.localhost") {
                target_url = WebviewUrl::External(url);
            }
        }
        let _ = old.destroy();
        if !wait_window_removed(app, crate::WINDOW_LABEL, Duration::from_millis(2000)) {
            eprintln!("WEBVIEW_RECOVERY recreate_main old_window_still_registered");
            return false;
        }
    }

    let built = crate::window_factory::run_serialized_window_create(
        app,
        crate::WINDOW_LABEL,
        false,
        || {
            let mut builder = WebviewWindowBuilder::new(app, crate::WINDOW_LABEL, target_url)
                .title("Maltese 线条小狗桌面助手")
                .inner_size(640.0, 540.0)
                .decorations(false)
                .transparent(true)
                .resizable(true)
                .always_on_top(true)
                .skip_taskbar(true)
                .shadow(false)
                .visible(false)
                .disable_drag_drop_handler()
                .data_directory(crate::window_factory::webview_data_directory(app));
            // 重建主窗口也要沿用主窗口配置里的 WebView2 选项，否则同一
            // data directory 上的 EnvironmentOptions 变化会报 0x8007139F。
            if let Some(main_config) = app
                .config()
                .app
                .windows
                .iter()
                .find(|window| window.label == crate::WINDOW_LABEL)
            {
                if let Some(args) = main_config.additional_browser_args.as_deref() {
                    builder = builder.additional_browser_args(args);
                }
                builder = builder
                    .browser_extensions_enabled(main_config.browser_extensions_enabled)
                    .scroll_bar_style(crate::window_factory::webview_scroll_bar_style(
                        main_config.scroll_bar_style.clone(),
                    ));
            }
            builder.build().map_err(|error| error.to_string())
        },
    );

    let new_window = match built {
        Ok((window, _)) => window,
        Err(error) => {
            crate::paths::startup_log(&format!("WEBVIEW_RECOVERY recreate_main_failed error={error}"));
            return false;
        }
    };

    attach_window(app, &new_window);
    crate::on_main_window_recreated(app, &new_window, saved_pos, saved_size, was_visible);
    bump_heartbeat_grace(crate::WINDOW_LABEL);
    true
}

/// 心跳看门狗后台线程：每 5s 检查一次所有可见 WebView 窗口。
fn spawn_heartbeat_watchdog(app: AppHandle) {
    let _ = thread::Builder::new()
        .name("webview-heartbeat-watchdog".into())
        .spawn(move || loop {
            thread::sleep(Duration::from_secs(HEARTBEAT_CHECK_INTERVAL_SECS));

            if crate::display_surface_watch::is_system_suspended_or_locked() {
                continue;
            }
            let now = now_ms();
            let last_display = crate::display_surface_watch::last_display_event_ms();
            if last_display > 0 && now.saturating_sub(last_display) < DISPLAY_RESUME_GRACE_MS {
                continue;
            }

            for label in MONITORED_WINDOW_LABELS {
                let Some(window) = app.get_webview_window(label) else {
                    continue;
                };
                if !window.is_visible().unwrap_or(false) {
                    continue;
                }
                if label == crate::WINDOW_LABEL && !crate::is_frontend_ready() {
                    continue;
                }

                let stale_ms = {
                    let mut map = match heartbeats().lock() {
                        Ok(guard) => guard,
                        Err(_) => continue,
                    };
                    let entry = map.entry(label.to_string()).or_insert(HeartbeatEntry {
                        last_seen_ms: now,
                        first_visible_ms: now,
                        seq: 0,
                        has_heartbeat: false,
                    });
                    let base = if entry.has_heartbeat {
                        entry.last_seen_ms
                    } else {
                        entry.first_visible_ms
                    };
                    now.saturating_sub(base)
                };

                if stale_ms >= HEARTBEAT_TIMEOUT_MS {
                    crate::paths::startup_log(&format!(
                        "WEBVIEW_HEARTBEAT_TIMEOUT label={label} silent_ms={stale_ms}"
                    ));
                    bump_heartbeat_grace(label);
                    request_recovery(&app, label, RecoveryReason::HeartbeatTimeout);
                }
            }
        });
}
