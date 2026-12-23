//! macOS Carbon 全局快捷键（零新增 crate/npm 依赖）。
//!
//! 通过 Carbon `RegisterEventHotKey` 注册系统级全局热键，`InstallEventHandler`
//! 监听 `kEventHotKeyPressed`。回调命中后在独立工作线程执行动作，避免在事件
//! 回调栈里同步重入 Tauri/AppKit 窗口 API。

#![allow(dead_code)]

use crate::clipboard_history::{parse_shortcut_binding, ShortcutBinding};
use std::collections::HashMap;
use std::ffi::c_void;
use std::ptr;
use std::sync::{Mutex, OnceLock};
use tauri::AppHandle;

type OSStatus = i32;
type EventRef = *mut c_void;
type EventTargetRef = *mut c_void;
type EventHandlerRef = *mut c_void;
type EventHotKeyRef = *mut c_void;
type EventHandlerCallRef = *mut c_void;

const NO_ERR: OSStatus = 0;
const EVENT_NOT_HANDLED_ERR: OSStatus = -9874;
const SIGNATURE_MLTS: u32 = u32::from_be_bytes(*b"MLTS");
const K_EVENT_CLASS_KEYBOARD: u32 = u32::from_be_bytes(*b"keyb");
const K_EVENT_HOT_KEY_PRESSED: u32 = u32::from_be_bytes(*b"hprs");
const K_EVENT_PARAM_DIRECT_OBJECT: u32 = u32::from_be_bytes(*b"----");
const TYPE_EVENT_HOT_KEY_ID: u32 = u32::from_be_bytes(*b"hkid");

// 与 clipboard_history::parse_shortcut_binding 输出的 Win32 MOD_* 位掩码一致。
const WIN32_MOD_ALT: u32 = 0x0001;
const WIN32_MOD_CONTROL: u32 = 0x0002;
const WIN32_MOD_SHIFT: u32 = 0x0004;
const WIN32_MOD_WIN: u32 = 0x0008;

// Carbon OptionBits：cmdKey=1<<8, shiftKey=1<<9, optionKey=1<<11, controlKey=1<<12。
const CMD_KEY: u32 = 1 << 8;
const SHIFT_KEY: u32 = 1 << 9;
const OPTION_KEY: u32 = 1 << 11;
const CONTROL_KEY: u32 = 1 << 12;

#[repr(C)]
#[derive(Clone, Copy)]
struct EventHotKeyID {
    signature: u32,
    id: u32,
}

#[repr(C)]
struct EventTypeSpec {
    event_class: u32,
    event_kind: u32,
}

#[link(name = "Carbon", kind = "framework")]
extern "C" {
    fn GetApplicationEventTarget() -> EventTargetRef;
    fn InstallEventHandler(
        target: EventTargetRef,
        handler: extern "C" fn(EventHandlerCallRef, EventRef, *mut c_void) -> OSStatus,
        num_types: u32,
        list: *const EventTypeSpec,
        user_data: *mut c_void,
        out_ref: *mut EventHandlerRef,
    ) -> OSStatus;
    fn RegisterEventHotKey(
        key_code: u32,
        modifiers: u32,
        hotkey_id: EventHotKeyID,
        target: EventTargetRef,
        options: u32,
        out_hotkey: *mut EventHotKeyRef,
    ) -> OSStatus;
    fn UnregisterEventHotKey(hotkey: EventHotKeyRef) -> OSStatus;
    fn GetEventParameter(
        event: EventRef,
        name: u32,
        desired_type: u32,
        actual_type: *mut u32,
        size: u32,
        actual_size: *mut u32,
        data: *mut c_void,
    ) -> OSStatus;
}

static APP: OnceLock<AppHandle> = OnceLock::new();
static ACTIONS: OnceLock<Mutex<HashMap<u32, fn(AppHandle)>>> = OnceLock::new();
static ACTIVE: OnceLock<Mutex<HashMap<u32, (ShortcutBinding, usize)>>> = OnceLock::new();
static HANDLER_READY: OnceLock<Mutex<bool>> = OnceLock::new();

fn actions() -> &'static Mutex<HashMap<u32, fn(AppHandle)>> {
    ACTIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn active_map() -> &'static Mutex<HashMap<u32, (ShortcutBinding, usize)>> {
    ACTIVE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Win32 虚拟键码（`shortcut_key_code` 产物）→ macOS Carbon virtual keycode（ANSI 布局物理位置）。
fn macos_keycode_from_vk(vk: u32) -> Option<u32> {
    // 字母 A-Z（Win32 0x41..=0x5A）按 QWERTY ANSI 物理键位映射到 Carbon kVK_ANSI_*。
    const VK_TO_ANSI: [u32; 26] = [
        0x00, // A
        0x0B, // B
        0x08, // C
        0x02, // D
        0x0E, // E
        0x03, // F
        0x05, // G
        0x04, // H
        0x22, // I
        0x26, // J
        0x28, // K
        0x25, // L
        0x2E, // M
        0x2D, // N
        0x1F, // O
        0x23, // P
        0x0C, // Q
        0x0F, // R
        0x01, // S
        0x11, // T
        0x20, // U
        0x09, // V
        0x0D, // W
        0x07, // X
        0x10, // Y
        0x06, // Z
    ];
    if (0x41..=0x5A).contains(&vk) {
        return Some(VK_TO_ANSI[(vk - 0x41) as usize]);
    }
    // 数字 0-9（Win32 0x30..=0x39）→ ANSI 数字键物理位置。
    match vk {
        0x30 => Some(0x1D), // 0
        0x31 => Some(0x12), // 1
        0x32 => Some(0x13), // 2
        0x33 => Some(0x14), // 3
        0x34 => Some(0x15), // 4
        0x35 => Some(0x17), // 5
        0x36 => Some(0x16), // 6
        0x37 => Some(0x1A), // 7
        0x38 => Some(0x1C), // 8
        0x39 => Some(0x19), // 9
        _ => {
            if (0x70..=0x87).contains(&vk) {
                // F1..F24：F1-F12 为固定表，F13-F20 为扩展表（macOS 键盘最多 F20）。
                const FKEYS_1_12: [u32; 12] = [
                    0x7A, 0x78, 0x63, 0x76, 0x60, 0x61, 0x62, 0x64, 0x65, 0x6D, 0x67, 0x6F,
                ];
                const FKEYS_13_20: [u32; 8] = [0x69, 0x6B, 0x71, 0x6A, 0x40, 0x4F, 0x50, 0x5A];
                let index = (vk - 0x70) as usize;
                if index < 12 {
                    return Some(FKEYS_1_12[index]);
                }
                if index - 12 < FKEYS_13_20.len() {
                    return Some(FKEYS_13_20[index - 12]);
                }
                return None;
            }
            match vk {
                0x1B => Some(0x35), // Esc
                0x09 => Some(0x30), // Tab
                0x0D => Some(0x24), // Return
                0x20 => Some(0x31), // Space
                0x08 => Some(0x33), // Backspace (Mac Delete)
                0x2E => Some(0x75), // Forward Delete
                0x2D => Some(0x72), // Insert -> Help
                0x24 => Some(0x73), // Home
                0x23 => Some(0x77), // End
                0x21 => Some(0x74), // PageUp
                0x22 => Some(0x79), // PageDown
                0x26 => Some(0x7E), // Up
                0x28 => Some(0x7D), // Down
                0x25 => Some(0x7B), // Left
                0x27 => Some(0x7C), // Right
                _ => None,
            }
        }
    }
}

fn carbon_modifiers(win32_modifiers: u32) -> u32 {
    let mut carbon = 0u32;
    if win32_modifiers & WIN32_MOD_ALT != 0 {
        carbon |= OPTION_KEY;
    }
    if win32_modifiers & WIN32_MOD_CONTROL != 0 {
        carbon |= CONTROL_KEY;
    }
    if win32_modifiers & WIN32_MOD_SHIFT != 0 {
        carbon |= SHIFT_KEY;
    }
    if win32_modifiers & WIN32_MOD_WIN != 0 {
        carbon |= CMD_KEY;
    }
    carbon
}

fn carbon_hotkey_params(modifiers: u32, vk: u32) -> Option<(u32, u32)> {
    let keycode = macos_keycode_from_vk(vk)?;
    Some((keycode, carbon_modifiers(modifiers)))
}

fn ensure_handler_installed() -> Result<(), String> {
    let ready = HANDLER_READY.get_or_init(|| Mutex::new(false));
    let mut guard = ready.lock().map_err(|error| error.to_string())?;
    if *guard {
        return Ok(());
    }
    let specs = [EventTypeSpec {
        event_class: K_EVENT_CLASS_KEYBOARD,
        event_kind: K_EVENT_HOT_KEY_PRESSED,
    }];
    let mut handler_ref: EventHandlerRef = ptr::null_mut();
    let target = unsafe { GetApplicationEventTarget() };
    if target.is_null() {
        return Err("无法获取 macOS 应用事件目标（GetApplicationEventTarget 为空）。".to_string());
    }
    let status = unsafe {
        InstallEventHandler(
            target,
            hotkey_event_handler,
            specs.len() as u32,
            specs.as_ptr(),
            ptr::null_mut(),
            &mut handler_ref,
        )
    };
    if status != NO_ERR {
        return Err(format!("macOS 全局快捷键事件监听器安装失败（OSStatus {status}）"));
    }
    *guard = true;
    Ok(())
}

extern "C" fn hotkey_event_handler(
    _next: EventHandlerCallRef,
    event: EventRef,
    _user_data: *mut c_void,
) -> OSStatus {
    if event.is_null() {
        return EVENT_NOT_HANDLED_ERR;
    }
    let mut hotkey_id = EventHotKeyID {
        signature: 0,
        id: 0,
    };
    let mut actual_size: u32 = 0;
    let status = unsafe {
        GetEventParameter(
            event,
            K_EVENT_PARAM_DIRECT_OBJECT,
            TYPE_EVENT_HOT_KEY_ID,
            ptr::null_mut(),
            std::mem::size_of::<EventHotKeyID>() as u32,
            &mut actual_size,
            &mut hotkey_id as *mut EventHotKeyID as *mut c_void,
        )
    };
    if status != NO_ERR || hotkey_id.signature != SIGNATURE_MLTS || hotkey_id.id == 0 {
        return EVENT_NOT_HANDLED_ERR;
    }
    let slot = hotkey_id.id;
    let handler = actions()
        .lock()
        .ok()
        .and_then(|map| map.get(&slot).copied());
    let app = APP.get().cloned();
    match (handler, app) {
        (Some(handler), Some(app)) => {
            std::thread::spawn(move || {
                handler(app);
            });
            NO_ERR
        }
        _ => EVENT_NOT_HANDLED_ERR,
    }
}

unsafe fn unregister_raw(raw: usize) {
    if raw != 0 {
        let _ = UnregisterEventHotKey(raw as EventHotKeyRef);
    }
}

fn register_slot(slot: u32, binding: &ShortcutBinding, handler: fn(AppHandle)) -> Result<usize, String> {
    ensure_handler_installed()?;
    let (keycode, modifiers) = carbon_hotkey_params(binding.modifiers, binding.key_code)
        .ok_or_else(|| format!("快捷键 {} 暂无法映射到 macOS 按键", binding.label))?;
    let hotkey_id = EventHotKeyID {
        signature: SIGNATURE_MLTS,
        id: slot,
    };
    let mut raw: EventHotKeyRef = ptr::null_mut();
    let target = unsafe { GetApplicationEventTarget() };
    let status = unsafe {
        RegisterEventHotKey(keycode, modifiers, hotkey_id, target, 0, &mut raw)
    };
    if status != NO_ERR || raw.is_null() {
        return Err(format!(
            "快捷键 {} 已被其它应用占用或无法注册（OSStatus {status}）",
            binding.label
        ));
    }
    if let Ok(mut map) = actions().lock() {
        map.insert(slot, handler);
    }
    Ok(raw as usize)
}

pub fn init(app: &AppHandle) {
    let _ = APP.set(app.clone());
}

/// 设置或清空指定槽位的全局快捷键（`shortcut` 为空字符串表示关闭快捷键）。
/// 语义与 Windows 端 `shortcut_hotkeys::apply_hotkey` 保持一致：注册失败自动回滚旧组合键。
pub fn set_hotkey(slot: u32, shortcut: &str, handler: fn(AppHandle)) -> Result<String, String> {
    if APP.get().is_none() {
        return Err("全局快捷键服务尚未初始化。".to_string());
    }
    let trimmed = shortcut.trim();
    if trimmed.is_empty() {
        let previous = active_map()
            .lock()
            .map_err(|error| error.to_string())?
            .remove(&slot);
        if let Some((_, raw)) = previous {
            unsafe { unregister_raw(raw) };
        }
        return Ok(String::new());
    }

    let binding = parse_shortcut_binding(trimmed)
        .ok_or_else(|| "快捷键无效，请至少使用一个修饰键。".to_string())?;
    if let Ok(mut map) = actions().lock() {
        map.insert(slot, handler);
    }

    {
        let active = active_map().lock().map_err(|error| error.to_string())?;
        if let Some((current, _)) = active.get(&slot) {
            if current.label == binding.label {
                return Ok(current.label.clone());
            }
        }
    }

    let previous = active_map()
        .lock()
        .map_err(|error| error.to_string())?
        .remove(&slot);
    if let Some((_, raw)) = previous.as_ref() {
        unsafe { unregister_raw(*raw) };
    }

    match register_slot(slot, &binding, handler) {
        Ok(raw) => {
            let label = binding.label.clone();
            active_map()
                .lock()
                .map_err(|error| error.to_string())?
                .insert(slot, (binding, raw));
            Ok(label)
        }
        Err(error) => {
            if let Some((old_binding, _)) = previous {
                if let Ok(raw) = register_slot(slot, &old_binding, handler) {
                    if let Ok(mut map) = active_map().lock() {
                        map.insert(slot, (old_binding, raw));
                    }
                }
            }
            Err(error)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_win32_vk_to_ansi_macos_keycodes() {
        assert_eq!(macos_keycode_from_vk(0x41), Some(0x00)); // A
        assert_eq!(macos_keycode_from_vk(0x4D), Some(0x2E)); // M
        assert_eq!(macos_keycode_from_vk(0x5A), Some(0x06)); // Z
        assert_eq!(macos_keycode_from_vk(0x31), Some(0x12)); // 1
        assert_eq!(macos_keycode_from_vk(0x30), Some(0x1D)); // 0
        assert_eq!(macos_keycode_from_vk(0x70), Some(0x7A)); // F1
        assert_eq!(macos_keycode_from_vk(0x7B), Some(0x6F)); // F12
        assert_eq!(macos_keycode_from_vk(0x0D), Some(0x24)); // Enter
        assert_eq!(macos_keycode_from_vk(0x25), Some(0x7B)); // Left
        assert_eq!(macos_keycode_from_vk(0xFFFF), None);
    }

    #[test]
    fn maps_modifiers_to_carbon_option_bits() {
        assert_eq!(carbon_modifiers(WIN32_MOD_WIN), CMD_KEY);
        assert_eq!(carbon_modifiers(WIN32_MOD_SHIFT), SHIFT_KEY);
        assert_eq!(carbon_modifiers(WIN32_MOD_ALT), OPTION_KEY);
        assert_eq!(carbon_modifiers(WIN32_MOD_CONTROL), CONTROL_KEY);
        assert_eq!(
            carbon_modifiers(WIN32_MOD_CONTROL | WIN32_MOD_ALT | WIN32_MOD_WIN),
            CONTROL_KEY | OPTION_KEY | CMD_KEY
        );
    }
}
