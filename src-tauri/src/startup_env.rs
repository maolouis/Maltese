//! 启动早期进程环境归一化与 Windows 自启动注册表管理（Bug 1 修复）。
//!
//! 背景：
//! - Windows 通过 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 触发开机自启动时，
//!   子进程的初始工作目录（cwd）通常是 `C:\Windows\System32`（而非安装目录）；
//! - 任何依赖相对路径或默认 DLL 搜索顺序（cwd / System32）的初始化都会受其影响；
//! - 旧版 `sync_startup_path` / `get_launch_at_startup` / `set_launch_at_startup` 在主线程
//!   `.setup()` 里同步起 `reg.exe` 子进程，不仅在开机高负载期易卡顿，还依赖 PATH 与控制台句柄。
//!
//! 方案：
//! 1. 在 `main()` 最早期（创建任何线程、COM、Tauri Builder 或读取路径前）调用
//!    [`init_early_process_env`]：将进程工作目录修正为 `exe` 所在目录，并调用
//!    `SetDllDirectoryW(exe_dir)` 确保侧载 DLL 搜索优先命中安装目录；
//! 2. 自启动注册表读写直接走 Win32 Registry API（`RegOpenKeyExW` / `RegQueryValueExW` /
//!    `RegSetValueExW` / `RegDeleteValueW`），零子进程开销，不再阻塞启动主线程。

use std::{
    path::{Path, PathBuf},
    sync::OnceLock,
};
#[cfg(windows)]
use std::{ffi::OsStr, os::windows::ffi::OsStrExt};
#[cfg(windows)]
use windows::core::PCWSTR;
#[cfg(windows)]
use windows::Win32::{
    Foundation::{ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA, ERROR_SUCCESS},
    System::{
        LibraryLoader::SetDllDirectoryW,
        Registry::{
            RegCloseKey, RegCreateKeyW, RegDeleteValueW, RegOpenKeyExW, RegQueryValueExW,
            RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE, REG_SZ, REG_VALUE_TYPE,
        },
    },
};

#[cfg(windows)]
pub const STARTUP_RUN_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(windows)]
pub const STARTUP_REGISTRY_VALUE: &str = "Maltese Desktop Assistant";

#[derive(Clone, Debug)]
pub struct StartupEnvReport {
    pub exe_path: Option<PathBuf>,
    pub exe_dir: Option<PathBuf>,
    pub cwd_before: Option<PathBuf>,
    pub cwd_after: Option<PathBuf>,
    pub cwd_changed: bool,
    pub cwd_error: Option<String>,
    pub dll_dir_ok: bool,
}

static STARTUP_ENV_REPORT: OnceLock<StartupEnvReport> = OnceLock::new();

/// 去掉 Windows 扩展路径前缀（`\\?\` / `\\?\UNC\`），避免 `SetCurrentDirectoryW`、
/// `SetDllDirectoryW` 或注册表命令行里出现非标准前缀导致外壳/子进程解析失败。
pub fn normalize_windows_path(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{unc}"));
    }
    if let Some(local) = raw.strip_prefix(r"\\?\") {
        return PathBuf::from(local);
    }
    path.to_path_buf()
}

/// 从可执行文件路径推导并规范化其所在目录。
pub fn resolve_exe_dir(exe_path: &Path) -> Option<PathBuf> {
    let normalized = normalize_windows_path(exe_path);
    normalized
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .map(Path::to_path_buf)
}

#[cfg(windows)]
fn to_wide_null(text: &OsStr) -> Vec<u16> {
    text.encode_wide().chain(std::iter::once(0)).collect()
}

/// 进程入口最早期调用：修正工作目录为 `exe` 所在目录，并锁定 DLL 搜索目录。
///
/// 幂等：多次调用只执行一次，后续直接返回首次初始化报告。
pub fn init_early_process_env() -> &'static StartupEnvReport {
    STARTUP_ENV_REPORT.get_or_init(|| {
        let cwd_before = std::env::current_dir().ok();
        let exe_path = std::env::current_exe().ok().map(|p| normalize_windows_path(&p));
        let exe_dir = exe_path.as_deref().and_then(resolve_exe_dir);

        let mut cwd_changed = false;
        let mut cwd_error = None;
        let mut dll_dir_ok = false;

        if let Some(dir) = exe_dir.as_deref() {
            let needs_change = cwd_before
                .as_deref()
                .map(|before| !paths_equal_ignore_case(before, dir))
                .unwrap_or(true);
            if needs_change {
                match std::env::set_current_dir(dir) {
                    Ok(()) => cwd_changed = true,
                    Err(error) => cwd_error = Some(error.to_string()),
                }
            }
            #[cfg(windows)]
            {
                let wide_dir = to_wide_null(dir.as_os_str());
                dll_dir_ok = unsafe { SetDllDirectoryW(PCWSTR(wide_dir.as_ptr())).is_ok() };
            }
        }

        let cwd_after = std::env::current_dir().ok();
        StartupEnvReport {
            exe_path,
            exe_dir,
            cwd_before,
            cwd_after,
            cwd_changed,
            cwd_error,
            dll_dir_ok,
        }
    })
}

/// 记录启动早期环境诊断信息到 stderr 与 `paths.log`（GUI 版无控制台也能留证）。
pub fn log_startup_env() {
    let report = init_early_process_env();
    let format_opt = |path: &Option<PathBuf>| -> String {
        path.as_ref()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|| "-".to_string())
    };
    let line = format!(
        "STARTUP_ENV exe={} exe_dir={} cwd_before={} cwd_after={} cwd_changed={} dll_dir_ok={} cwd_error={}",
        format_opt(&report.exe_path),
        format_opt(&report.exe_dir),
        format_opt(&report.cwd_before),
        format_opt(&report.cwd_after),
        report.cwd_changed,
        report.dll_dir_ok,
        report.cwd_error.as_deref().unwrap_or("none")
    );
    crate::paths::startup_log(&line);
}

fn paths_equal_ignore_case(a: &Path, b: &Path) -> bool {
    let norm = |p: &Path| {
        normalize_windows_path(p)
            .to_string_lossy()
            .trim_end_matches(['\\', '/'])
            .replace('/', "\\")
            .to_ascii_lowercase()
    };
    norm(a) == norm(b)
}

/// 格式化写入 `HKCU\...\Run` 的自启动命令行（带引号，避免路径含空格解析错误）。
pub fn format_startup_command(exe_path: &Path) -> String {
    let clean = normalize_windows_path(exe_path);
    format!("\"{}\"", clean.display())
}

/// 解析 `HKCU\...\Run` 中登记的可执行文件路径（兼容带引号 / 带参数 / 裸路径）。
pub fn parse_startup_command_exe(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix('"') {
        let exe = rest.split('"').next()?.trim();
        return (!exe.is_empty()).then(|| exe.to_string());
    }
    // 无引号时兼容包含空格的 `.exe` 路径或后跟参数。
    let lower = trimmed.to_ascii_lowercase();
    if let Some(idx) = lower.find(".exe") {
        let end = idx + 4;
        return Some(trimmed[..end].trim().to_string());
    }
    Some(trimmed.to_string())
}

/// 判断注册表中已登记的自启命令行是否指向当前可执行文件。
pub fn startup_command_matches_exe(registered_raw: &str, current_exe: &Path) -> bool {
    let Some(registered_exe) = parse_startup_command_exe(registered_raw) else {
        return false;
    };
    paths_equal_ignore_case(Path::new(&registered_exe), current_exe)
}

/// 直接通过 Win32 Registry API 读取当前自启项原始值。
#[cfg(windows)]
pub fn read_startup_registry_value() -> Result<Option<String>, String> {
    let subkey = to_wide_null(OsStr::new(STARTUP_RUN_SUBKEY));
    let value_name = to_wide_null(OsStr::new(STARTUP_REGISTRY_VALUE));
    unsafe {
        let mut hkey = HKEY::default();
        let open = RegOpenKeyExW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey.as_ptr()),
            None,
            KEY_QUERY_VALUE,
            &mut hkey,
        );
        if open == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if open != ERROR_SUCCESS {
            return Err(format!("RegOpenKeyExW failed: {:?}", open));
        }

        let mut value_type = REG_VALUE_TYPE::default();
        let mut byte_len = 0u32;
        let probe = RegQueryValueExW(
            hkey,
            PCWSTR(value_name.as_ptr()),
            None,
            Some(&mut value_type),
            None,
            Some(&mut byte_len),
        );
        if probe == ERROR_FILE_NOT_FOUND {
            let _ = RegCloseKey(hkey);
            return Ok(None);
        }
        if probe != ERROR_SUCCESS && probe != ERROR_MORE_DATA {
            let _ = RegCloseKey(hkey);
            return Err(format!("RegQueryValueExW(probe) failed: {:?}", probe));
        }
        if byte_len == 0 {
            let _ = RegCloseKey(hkey);
            return Ok(None);
        }

        let mut buf = vec![0u8; byte_len as usize];
        let read = RegQueryValueExW(
            hkey,
            PCWSTR(value_name.as_ptr()),
            None,
            Some(&mut value_type),
            Some(buf.as_mut_ptr()),
            Some(&mut byte_len),
        );
        let _ = RegCloseKey(hkey);
        if read != ERROR_SUCCESS {
            return Err(format!("RegQueryValueExW(read) failed: {:?}", read));
        }

        let u16_count = (byte_len as usize) / 2;
        let wide: Vec<u16> = buf[..u16_count * 2]
            .chunks_exact(2)
            .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
            .take_while(|&unit| unit != 0)
            .collect();
        let text = String::from_utf16_lossy(&wide).trim().to_string();
        if text.is_empty() {
            Ok(None)
        } else {
            Ok(Some(text))
        }
    }
}

/// 查询是否已开启 Windows 开机自启。
#[cfg(windows)]
pub fn get_launch_at_startup() -> Result<bool, String> {
    Ok(read_startup_registry_value()?.is_some())
}

/// 启用或禁用 Windows 开机自启（直接写 `HKCU\...\Run`，不启动 `reg.exe` 子进程）。
#[cfg(windows)]
pub fn set_launch_at_startup(enabled: bool) -> Result<(), String> {
    let subkey = to_wide_null(OsStr::new(STARTUP_RUN_SUBKEY));
    let value_name = to_wide_null(OsStr::new(STARTUP_REGISTRY_VALUE));
    unsafe {
        let mut hkey = HKEY::default();
        let open = RegCreateKeyW(HKEY_CURRENT_USER, PCWSTR(subkey.as_ptr()), &mut hkey);
        if open != ERROR_SUCCESS {
            return Err(format!("RegCreateKeyW failed: {:?}", open));
        }

        let result = if enabled {
            let current_exe = std::env::current_exe()
                .map_err(|error| format!("Failed to resolve current executable: {error}"))?;
            let command = format_startup_command(&current_exe);
            let wide = to_wide_null(OsStr::new(&command));
            let bytes: Vec<u8> = wide.iter().flat_map(|unit| unit.to_le_bytes()).collect();
            let status = RegSetValueExW(
                hkey,
                PCWSTR(value_name.as_ptr()),
                None,
                REG_SZ,
                Some(&bytes),
            );
            if status == ERROR_SUCCESS {
                Ok(())
            } else {
                Err(format!("RegSetValueExW failed: {:?}", status))
            }
        } else {
            let status = RegDeleteValueW(hkey, PCWSTR(value_name.as_ptr()));
            if status == ERROR_SUCCESS || status == ERROR_FILE_NOT_FOUND {
                Ok(())
            } else {
                Err(format!("RegDeleteValueW failed: {:?}", status))
            }
        };

        let _ = RegCloseKey(hkey);
        result
    }
}

/// 判断当前进程是否适合自动改写用户 `HKCU\...\Run` 自启路径：
/// - 隔离数据目录（`MALTESE_DATA_DIR` 已设置）绝不覆盖用户真实自启项；
/// - 临时目录（`temp` / `acp-temp` / `.tmp`）或构建目录（`\target\`）下的开发/测试构建
///   绝不覆盖用户真实自启项，防止测试后删掉临时文件导致下次开机自启动彻底失效。
pub fn should_sync_startup_path(exe_path: &Path, has_data_dir_override: bool) -> bool {
    if has_data_dir_override {
        return false;
    }
    let normalized = normalize_windows_path(exe_path)
        .to_string_lossy()
        .replace('/', "\\")
        .to_ascii_lowercase();
    for blocked in ["\\temp\\", "\\acp-temp\\", "\\target\\", "\\.tmp"] {
        if normalized.contains(blocked) {
            return false;
        }
    }
    true
}

/// 升级/搬移目录后，如已开启自启且路径陈旧，则自动改写为当前 `exe` 路径。
#[cfg(windows)]
pub fn sync_startup_path() {
    let Ok(current) = std::env::current_exe() else {
        return;
    };
    let has_override = std::env::var_os("MALTESE_DATA_DIR")
        .map(|v| !v.is_empty())
        .unwrap_or(false);
    if !should_sync_startup_path(&current, has_override) {
        return;
    }
    let Ok(Some(registered)) = read_startup_registry_value() else {
        return; // 未开启自启，不改动用户配置
    };
    if startup_command_matches_exe(&registered, &current) {
        return;
    }
    if let Err(error) = set_launch_at_startup(true) {
        eprintln!("[startup] failed to sync startup registry path: {error}");
    } else {
        crate::paths::startup_log(&format!(
            "STARTUP_REGISTRY_SYNCED from={} to={}",
            registered,
            format_startup_command(&current)
        ));
    }
}


// ===================== macOS LaunchAgent 开机自启 =====================
// 使用用户级 `~/Library/LaunchAgents/com.maolouis.maltese.plist`（RunAtLoad=true, KeepAlive=false），
// 语义与 Windows HKCU\...\Run 一致：下次登录启动一次，用户主动退出后不自动拉起。

#[allow(dead_code)]
const LAUNCH_AGENT_LABEL: &str = "com.maolouis.maltese";

/// LaunchAgent plist 文件路径（纯函数，跨平台可测）。
pub(crate) fn launch_agent_plist_path(home: &Path) -> PathBuf {
    home.join("Library")
        .join("LaunchAgents")
        .join(format!("{LAUNCH_AGENT_LABEL}.plist"))
}

fn xml_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn xml_unescape(text: &str) -> String {
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

/// 渲染 LaunchAgent plist（纯函数）：ProgramArguments = [exe, "--autostart"]。
pub(crate) fn render_launch_agent_plist(exe: &Path) -> String {
    let escaped = xml_escape(&exe.to_string_lossy());
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
<plist version=\"1.0\">\n\
<dict>\n\
    <key>Label</key>\n\
    <string>{LAUNCH_AGENT_LABEL}</string>\n\
    <key>ProgramArguments</key>\n\
    <array>\n\
        <string>{escaped}</string>\n\
        <string>--autostart</string>\n\
    </array>\n\
    <key>RunAtLoad</key>\n\
    <true/>\n\
    <key>KeepAlive</key>\n\
    <false/>\n\
</dict>\n\
</plist>\n"
    )
}

/// 从 LaunchAgent plist 解析 ProgramArguments 首个可执行文件路径（纯函数）。
pub(crate) fn parse_launch_agent_exe(plist: &str) -> Option<String> {
    let key_pos = plist.find("<key>ProgramArguments</key>")? + "<key>ProgramArguments</key>".len();
    let rest = &plist[key_pos..];
    let array_start = rest.find("<array>")? + "<array>".len();
    let after_array = &rest[array_start..];
    let array_end = after_array.find("</array>")?;
    let array_inner = &after_array[..array_end];
    let s_start = array_inner.find("<string>")? + "<string>".len();
    let s_end = array_inner[s_start..].find("</string>")? + s_start;
    let value = xml_unescape(array_inner[s_start..s_end].trim());
    if value.is_empty() {
        None
    } else {
        Some(value)
    }
}

/// 判断 plist 的 RunAtLoad 是否为 true（纯函数）。
pub(crate) fn plist_run_at_load_enabled(plist: &str) -> bool {
    let Some(key_pos) = plist.find("<key>RunAtLoad</key>") else {
        return false;
    };
    let after = &plist[key_pos + "<key>RunAtLoad</key>".len()..];
    let slice = match after.find("<key>") {
        Some(next_key) => &after[..next_key],
        None => after,
    };
    slice.contains("<true/>") && !slice.contains("<false/>")
}

#[cfg(target_os = "macos")]
fn macos_launch_agent_file() -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME")
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "无法确定 HOME 目录，无法读写 macOS 开机自启配置。".to_string())?;
    Ok(launch_agent_plist_path(&PathBuf::from(home)))
}

#[cfg(target_os = "macos")]
pub fn get_launch_at_startup() -> Result<bool, String> {
    let path = macos_launch_agent_file()?;
    match std::fs::read_to_string(&path) {
        Ok(text) => Ok(plist_run_at_load_enabled(&text) && parse_launch_agent_exe(&text).is_some()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("读取 macOS 自启配置 {} 失败：{error}", path.display())),
    }
}

#[cfg(target_os = "macos")]
pub fn set_launch_at_startup(enabled: bool) -> Result<(), String> {
    let path = macos_launch_agent_file()?;
    if !enabled {
        return match std::fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(format!("删除 macOS 自启配置 {} 失败：{error}", path.display())),
        };
    }

    let exe = std::env::current_exe()
        .map_err(|error| format!("无法解析当前可执行文件路径：{error}"))?;
    let parent = path
        .parent()
        .ok_or_else(|| "自启 plist 路径无父目录。".to_string())?;
    std::fs::create_dir_all(parent)
        .map_err(|error| format!("创建 {} 目录失败：{error}", parent.display()))?;
    let xml = render_launch_agent_plist(&exe);
    let tmp = path.with_extension("plist.tmp");
    std::fs::write(&tmp, xml.as_bytes())
        .map_err(|error| format!("写入自启临时文件 {} 失败：{error}", tmp.display()))?;
    if let Err(error) = std::fs::rename(&tmp, &path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("替换自启 plist {} 失败：{error}", path.display()));
    }

    // 写后回读校验，绝不伪造成功
    let read_back = std::fs::read_to_string(&path)
        .map_err(|error| format!("自启 plist 写入后回读失败：{error}"))?;
    let parsed_exe = parse_launch_agent_exe(&read_back);
    let expected = exe.to_string_lossy().to_string();
    if plist_run_at_load_enabled(&read_back) && parsed_exe.as_deref() == Some(expected.as_str()) {
        Ok(())
    } else {
        Err("macOS 自启 plist 写入后校验未通过。".to_string())
    }
}

#[cfg(target_os = "macos")]
pub fn sync_startup_path() {
    let Ok(current) = std::env::current_exe() else {
        return;
    };
    let has_override = std::env::var_os("MALTESE_DATA_DIR")
        .map(|v| !v.is_empty())
        .unwrap_or(false);
    if !should_sync_startup_path(&current, has_override) {
        return;
    }
    let Ok(path) = macos_launch_agent_file() else {
        return;
    };
    // 与 Windows 一致：用户未开启自启时绝不擅自创建自启项。
    let Ok(text) = std::fs::read_to_string(&path) else {
        return;
    };
    let Some(registered) = parse_launch_agent_exe(&text) else {
        return;
    };
    if PathBuf::from(&registered) == current && plist_run_at_load_enabled(&text) {
        return;
    }
    if let Err(error) = set_launch_at_startup(true) {
        eprintln!("[startup] failed to sync macOS launch agent path: {error}");
    } else {
        crate::paths::startup_log(&format!(
            "STARTUP_LAUNCH_AGENT_SYNCED from={} to={}",
            registered,
            current.display()
        ));
    }
}

#[cfg(all(not(windows), not(target_os = "macos")))]
pub fn get_launch_at_startup() -> Result<bool, String> {
    Ok(false)
}

#[cfg(all(not(windows), not(target_os = "macos")))]
pub fn set_launch_at_startup(_enabled: bool) -> Result<(), String> {
    Err("开机自启在当前平台暂不支持。".to_string())
}

#[cfg(all(not(windows), not(target_os = "macos")))]
pub fn sync_startup_path() {}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_windows_path_strips_verbatim_prefixes() {
        assert_eq!(
            normalize_windows_path(Path::new(r"\\?\E:\Maltese2\maltese-assistant.exe")),
            PathBuf::from(r"E:\Maltese2\maltese-assistant.exe")
        );
        assert_eq!(
            normalize_windows_path(Path::new(r"\\?\UNC\server\share\maltese.exe")),
            PathBuf::from(r"\\server\share\maltese.exe")
        );
        assert_eq!(
            normalize_windows_path(Path::new(r"E:\Maltese2\maltese-assistant.exe")),
            PathBuf::from(r"E:\Maltese2\maltese-assistant.exe")
        );
    }

    #[test]
    fn resolve_exe_dir_handles_normal_and_verbatim_paths() {
        assert_eq!(
            resolve_exe_dir(Path::new(r"\\?\E:\Maltese2\maltese-assistant.exe")),
            Some(PathBuf::from(r"E:\Maltese2"))
        );
        assert_eq!(resolve_exe_dir(Path::new("maltese-assistant.exe")), None);
    }

    #[test]
    fn startup_command_roundtrip_and_matching() {
        let exe = Path::new(r"\\?\E:\Maltese 2\maltese-assistant.exe");
        let cmd = format_startup_command(exe);
        assert_eq!(cmd, r#""E:\Maltese 2\maltese-assistant.exe""#);
        assert_eq!(
            parse_startup_command_exe(&cmd).as_deref(),
            Some(r"E:\Maltese 2\maltese-assistant.exe")
        );
        assert_eq!(
            parse_startup_command_exe(r#""E:\Maltese 2\maltese-assistant.exe" --autostart"#)
                .as_deref(),
            Some(r"E:\Maltese 2\maltese-assistant.exe")
        );
        assert_eq!(
            parse_startup_command_exe(r"E:\Maltese 2\maltese-assistant.exe --silent").as_deref(),
            Some(r"E:\Maltese 2\maltese-assistant.exe")
        );
        assert!(startup_command_matches_exe(
            r#""e:/Maltese 2/maltese-assistant.exe""#,
            Path::new(r"E:\Maltese 2\maltese-assistant.exe")
        ));
        assert!(!startup_command_matches_exe(
            r#""E:\Old\maltese-assistant.exe""#,
            Path::new(r"E:\Maltese 2\maltese-assistant.exe")
        ));
    }

    #[test]
    fn should_sync_startup_path_skips_test_and_temp_binaries() {
        assert!(should_sync_startup_path(
            Path::new(r"E:\Maltese2\maltese-assistant.exe"),
            false
        ));
        assert!(!should_sync_startup_path(
            Path::new(r"E:\Maltese2\maltese-assistant.exe"),
            true
        ));
        assert!(!should_sync_startup_path(
            Path::new(r"E:\Maltese\src-tauri\target\release\maltese-assistant.exe"),
            false
        ));
        assert!(!should_sync_startup_path(
            Path::new(r"C:\Users\Someone\AppData\Local\Temp\maltese-assistant.exe"),
            false
        ));
        assert!(!should_sync_startup_path(
            Path::new(r"E:\Maltese\.tmp-build\maltese-assistant.exe"),
            false
        ));
    }

    #[test]
    fn init_early_process_env_sets_cwd_to_exe_dir() {
        let report = init_early_process_env();
        let expected_dir = report.exe_dir.as_deref().expect("exe_dir resolved");
        let actual_cwd = std::env::current_dir().expect("cwd readable");
        assert!(
            paths_equal_ignore_case(&actual_cwd, expected_dir),
            "cwd {} should match exe_dir {}",
            actual_cwd.display(),
            expected_dir.display()
        );
    }

    #[test]
    fn launch_agent_plist_roundtrip_with_special_characters() {
        let exe = Path::new("/Applications/Maltese & Co \"Demo\"/Maltese.app/Contents/MacOS/maltese-assistant");
        let plist = render_launch_agent_plist(exe);
        assert!(plist_run_at_load_enabled(&plist));
        assert!(plist.contains("<string>--autostart</string>"));
        assert_eq!(
            parse_launch_agent_exe(&plist).as_deref(),
            Some(exe.to_string_lossy().as_ref())
        );
        assert_eq!(
            launch_agent_plist_path(Path::new("/Users/tester")),
            PathBuf::from("/Users/tester/Library/LaunchAgents/com.maolouis.maltese.plist")
        );
    }

    #[test]
    fn launch_agent_plist_rejects_false_or_missing_program() {
        let exe = Path::new("/Applications/Maltese.app/Contents/MacOS/maltese-assistant");
        let disabled = render_launch_agent_plist(exe).replacen("<true/>", "<false/>", 1);
        assert!(!plist_run_at_load_enabled(&disabled));
        assert_eq!(
            parse_launch_agent_exe("<plist><dict><key>ProgramArguments</key><array></array></dict></plist>"),
            None
        );
        assert!(!plist_run_at_load_enabled("<plist/>"));
    }

    #[test]
    fn should_sync_startup_path_handles_unix_paths() {
        assert!(should_sync_startup_path(
            Path::new("/Applications/Maltese.app/Contents/MacOS/maltese-assistant"),
            false
        ));
        assert!(!should_sync_startup_path(
            Path::new("/Users/tester/project/target/release/maltese-assistant"),
            false
        ));
        assert!(!should_sync_startup_path(
            Path::new("/Applications/Maltese.app/Contents/MacOS/maltese-assistant"),
            true
        ));
    }
}
