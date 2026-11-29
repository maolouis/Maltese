//! 系统电源/锁屏/显示变更/DWM 重启监听窗口（Bug 2 表面恢复）。
//!
//! 使用隐藏顶层窗口（`WS_POPUP`，parent = `None`）而非 `HWND_MESSAGE`，确保能接收 Windows
//! 广播消息：`WM_POWERBROADCAST`、`WM_DISPLAYCHANGE`、`WM_DWMCOMPOSITIONCHANGED`、
//! `WM_WTSSESSION_CHANGE`（通过 `WTSRegisterSessionNotification`）及 `TaskbarCreated`。

use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        OnceLock,
    },
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager};
use windows::core::w;
use windows::Win32::{
    Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, WPARAM},
    System::{
        LibraryLoader::GetModuleHandleW,
        RemoteDesktop::{
            WTSRegisterSessionNotification, WTSUnRegisterSessionNotification,
            NOTIFY_FOR_THIS_SESSION,
        },
    },
    UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, RegisterClassW,
        RegisterWindowMessageW, TranslateMessage, MSG, PBT_APMRESUMEAUTOMATIC,
        PBT_APMRESUMECRITICAL, PBT_APMRESUMESUSPEND, PBT_APMSUSPEND, WINDOW_EX_STYLE,
        WINDOW_STYLE, WM_DESTROY, WM_DISPLAYCHANGE, WM_DWMCOMPOSITIONCHANGED, WM_POWERBROADCAST,
        WM_WTSSESSION_CHANGE, WNDCLASSW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_POPUP,
        WTS_SESSION_LOCK, WTS_SESSION_UNLOCK,
    },
};

static WATCHER_APP: OnceLock<AppHandle> = OnceLock::new();
static TASKBAR_CREATED_MSG: AtomicU64 = AtomicU64::new(0);
static SYSTEM_SUSPENDED_OR_LOCKED: AtomicBool = AtomicBool::new(false);
static LAST_DISPLAY_EVENT_MS: AtomicU64 = AtomicU64::new(0);
static DISPLAY_REPAINT_EPOCH: AtomicU64 = AtomicU64::new(0);

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

pub fn is_system_suspended_or_locked() -> bool {
    SYSTEM_SUSPENDED_OR_LOCKED.load(Ordering::SeqCst)
}

pub fn last_display_event_ms() -> u64 {
    LAST_DISPLAY_EVENT_MS.load(Ordering::SeqCst)
}

/// 启动专用后台消息循环线程监听电源/锁屏/显示变更/DWM 事件（幂等）。
pub fn start(app: AppHandle) {
    if WATCHER_APP.set(app).is_err() {
        return;
    }
    let _ = thread::Builder::new()
        .name("display-power-watch".into())
        .spawn(|| {
            if let Err(error) = run_display_watcher_loop() {
                eprintln!("WEBVIEW_RECOVERY display_watcher_failed: {error}");
            }
        });
}

fn run_display_watcher_loop() -> Result<(), String> {
    unsafe {
        let class_name = w!("MalteseSystemPowerDisplayWatcher");
        let module = GetModuleHandleW(None).map_err(|error| error.to_string())?;
        let instance = HINSTANCE(module.0);
        let class = WNDCLASSW {
            lpfnWndProc: Some(display_watcher_wndproc),
            hInstance: instance,
            lpszClassName: class_name,
            ..Default::default()
        };
        let _ = RegisterClassW(&class);

        let taskbar_msg = RegisterWindowMessageW(w!("TaskbarCreated"));
        TASKBAR_CREATED_MSG.store(u64::from(taskbar_msg), Ordering::SeqCst);

        let hwnd = CreateWindowExW(
            WINDOW_EX_STYLE(WS_EX_NOACTIVATE.0 | WS_EX_TOOLWINDOW.0),
            class_name,
            w!("Maltese Display Power Watcher"),
            WINDOW_STYLE(WS_POPUP.0),
            0,
            0,
            0,
            0,
            None,
            None,
            Some(instance),
            None,
        )
        .map_err(|error| error.to_string())?;

        let wts_ok = WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION).is_ok();
        eprintln!(
            "WEBVIEW_RECOVERY display_watcher_ready wts_session_hook={wts_ok} taskbar_msg=0x{taskbar_msg:x}"
        );

        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).into() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        if wts_ok {
            let _ = WTSUnRegisterSessionNotification(hwnd);
        }
    }
    Ok(())
}

unsafe extern "system" fn display_watcher_wndproc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    let taskbar_msg = TASKBAR_CREATED_MSG.load(Ordering::Relaxed) as u32;
    match message {
        WM_POWERBROADCAST => match wparam.0 as u32 {
            PBT_APMSUSPEND => {
                SYSTEM_SUSPENDED_OR_LOCKED.store(true, Ordering::SeqCst);
                eprintln!("WEBVIEW_RECOVERY system_event=power_suspend");
            }
            PBT_APMRESUMEAUTOMATIC | PBT_APMRESUMESUSPEND | PBT_APMRESUMECRITICAL => {
                SYSTEM_SUSPENDED_OR_LOCKED.store(false, Ordering::SeqCst);
                schedule_display_surface_recovery("power_resume");
            }
            _ => {}
        },
        WM_WTSSESSION_CHANGE => match wparam.0 as u32 {
            WTS_SESSION_LOCK => {
                SYSTEM_SUSPENDED_OR_LOCKED.store(true, Ordering::SeqCst);
                eprintln!("WEBVIEW_RECOVERY system_event=session_lock");
            }
            WTS_SESSION_UNLOCK => {
                SYSTEM_SUSPENDED_OR_LOCKED.store(false, Ordering::SeqCst);
                schedule_display_surface_recovery("session_unlock");
            }
            _ => {}
        },
        WM_DISPLAYCHANGE => schedule_display_surface_recovery("display_change"),
        WM_DWMCOMPOSITIONCHANGED => schedule_display_surface_recovery("dwm_composition_changed"),
        m if taskbar_msg != 0 && m == taskbar_msg => {
            schedule_display_surface_recovery("taskbar_created");
        }
        WM_DESTROY => {
            let _ = WTSUnRegisterSessionNotification(hwnd);
        }
        _ => {}
    }
    DefWindowProcW(hwnd, message, wparam, lparam)
}

fn schedule_display_surface_recovery(reason: &'static str) {
    LAST_DISPLAY_EVENT_MS.store(now_ms(), Ordering::SeqCst);
    let epoch = DISPLAY_REPAINT_EPOCH.fetch_add(1, Ordering::SeqCst) + 1;
    let Some(app) = WATCHER_APP.get().cloned() else {
        return;
    };
    let _ = thread::Builder::new()
        .name("display-surface-recover".into())
        .spawn(move || {
            // 合并 350ms 内的连发系统事件（锁屏解锁往往连发 WM_WTSSESSION_CHANGE + WM_DISPLAYCHANGE）。
            thread::sleep(Duration::from_millis(350));
            if DISPLAY_REPAINT_EPOCH.load(Ordering::SeqCst) != epoch {
                return;
            }
            eprintln!("WEBVIEW_RECOVERY surface_recover_begin reason={reason}");
            let mut refreshed = 0usize;
            for label in crate::webview_recovery::MONITORED_WINDOW_LABELS {
                if let Some(window) = app.get_webview_window(label) {
                    if window.is_visible().unwrap_or(false) {
                        crate::webview_recovery::bump_heartbeat_grace(label);
                        crate::webview_recovery::force_webview_repaint(&window, reason);
                        if label == crate::WINDOW_LABEL {
                            let _ = window.set_always_on_top(true);
                        }
                        refreshed += 1;
                    }
                }
            }
            crate::on_display_environment_recovered(&app, reason);
            eprintln!(
                "WEBVIEW_RECOVERY surface_recover_done reason={reason} refreshed_windows={refreshed}"
            );
        });
}
