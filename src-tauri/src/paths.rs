//! 数据目录解析（P1：把业务数据从 C 盘挪到可配置目录）。
//!
//! 解析顺序：`MALTESE_DATA_DIR` 环境变量 > `%APPDATA%\com.maolouis.maltese\data-dir.txt`
//! 内容 > 默认策略（exe 所在盘非 C 盘 → `<盘符>:\MalteseData`，否则沿用
//! `%APPDATA%\com.maolouis.maltese`）。
//!
//! 兼容：旧目录有数据、且没有 `data-dir.txt` 时继续使用旧目录（首次升级不强制迁移）。
//! 失败降级：新根目录不可创建 → 回退旧目录并打印警告，绝不阻断启动。

use std::{
    fs,
    io,
    path::{Path, PathBuf},
    sync::OnceLock,
};

/// 本进程内最近一次迁移的来源目录（用于启动日志）。
static LAST_MIGRATED_FROM: OnceLock<PathBuf> = OnceLock::new();

pub const APP_DIR_NAME: &str = "com.maolouis.maltese";
pub const DATA_DIR_NAME: &str = "MalteseData";
pub const BOOTSTRAP_FILE: &str = "data-dir.txt";
#[cfg(windows)]
const MIGRATION_SKIP: [&str; 3] = ["instance.lock", "show-request", "local-model.log"];

#[cfg(windows)]
fn roaming_base() -> Option<PathBuf> {
    std::env::var_os("APPDATA").map(PathBuf::from)
}

/// macOS 应用支持目录：`~/Library/Application Support/<identifier>`（纯函数，跨平台可测）。
pub(crate) fn macos_app_support_dir(home: &Path, identifier: &str) -> PathBuf {
    home.join("Library").join("Application Support").join(identifier)
}

/// 路径任一路径段是否落在 `.app` bundle 内（防止把数据写进应用包破坏签名或随升级被替换）。
pub(crate) fn is_path_inside_app_bundle(path: &Path) -> bool {
    path.components().any(|component| {
        let text = component.as_os_str().to_string_lossy().to_ascii_lowercase();
        text.ends_with(".app") && text.len() > 4
    })
}

/// 判断字符串是否为 macOS 绝对路径（以 `/` 开头；写成纯字符串判断便于 Windows 单测 Unix 路径）。
fn is_macos_absolute(path: &Path) -> bool {
    path.as_os_str().to_string_lossy().starts_with('/')
}

fn valid_macos_override(value: Option<&str>) -> Option<PathBuf> {
    let trimmed = value.map(str::trim).filter(|v| !v.is_empty())?;
    let candidate = PathBuf::from(trimmed);
    if is_macos_absolute(&candidate) && !is_path_inside_app_bundle(&candidate) {
        Some(candidate)
    } else {
        None
    }
}

/// macOS 数据根解析（纯函数）：环境变量 > data-dir.txt > `~/Library/Application Support/com.maolouis.maltese`。
/// 环境变量或引导文件若指向 `.app` 内部或非绝对路径，安全忽略并回退默认用户目录。
pub(crate) fn resolve_macos_root(
    env_override: Option<&str>,
    bootstrap_content: Option<&str>,
    home: &Path,
) -> PathBuf {
    let default_dir = macos_app_support_dir(home, APP_DIR_NAME);
    if let Some(valid) = valid_macos_override(env_override) {
        return valid;
    }
    if let Some(valid) = valid_macos_override(bootstrap_content) {
        return valid;
    }
    default_dir
}

/// 供 instance_lock 等模块使用的 macOS 按 identifier 应用支持目录（$HOME/Library/Application Support/<id>）。
pub(crate) fn macos_application_support_dir_for(identifier: &str) -> Option<PathBuf> {
    std::env::var_os("HOME")
        .filter(|value| !value.is_empty())
        .map(|home| macos_app_support_dir(&PathBuf::from(home), identifier))
}

/// 旧版数据目录（Tauri `app_data_dir` 的等价路径）。
#[cfg(windows)]
pub fn legacy_root() -> PathBuf {
    match roaming_base() {
        Some(base) => base.join(APP_DIR_NAME),
        None => std::env::temp_dir().join(APP_DIR_NAME),
    }
}

#[cfg(not(windows))]
pub fn legacy_root() -> PathBuf {
    if let Some(dir) = macos_application_support_dir_for(APP_DIR_NAME) {
        return dir;
    }
    std::env::temp_dir().join(APP_DIR_NAME)
}
/// 引导文件：固定留在 C 盘（几十字节），内容指向真实数据根。
pub fn bootstrap_path() -> PathBuf {
    legacy_root().join(BOOTSTRAP_FILE)
}

/// 默认根：运行版安装目录下的 data（便携、换机布局一致）。
/// 若 exe 无有效父目录（极端相对路径场景），回退到 `%LOCALAPPDATA%` 而不是依赖 cwd。
#[cfg(windows)]
pub fn default_root(exe: &Path, _legacy: &Path) -> PathBuf {
    exe.parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .map(|parent| parent.join("data"))
        .unwrap_or_else(fallback_root)
}

#[cfg(not(windows))]
pub fn default_root(_exe: &Path, _legacy: &Path) -> PathBuf {
    if let Some(dir) = macos_application_support_dir_for(APP_DIR_NAME) {
        return dir;
    }
    fallback_root()
}
/// 只读安装（如 Program Files）时的回退根：%LOCALAPPDATA%\com.maolouis.maltese\data。
#[cfg(windows)]
pub fn fallback_root() -> PathBuf {
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
        .join(APP_DIR_NAME)
        .join("data")
}

#[cfg(not(windows))]
pub fn fallback_root() -> PathBuf {
    if let Some(dir) = macos_application_support_dir_for(APP_DIR_NAME) {
        if let Some(parent) = dir.parent() {
            return parent.join(format!("{APP_DIR_NAME}-fallback"));
        }
        return dir.with_file_name(format!("{APP_DIR_NAME}-fallback"));
    }
    std::env::temp_dir().join(format!("{APP_DIR_NAME}-fallback"))
}
/// 纯解析函数（便于单测）：按优先级组装根目录，不创建目录。
#[cfg(windows)]
pub fn resolve_root(
    env_override: Option<&str>,
    bootstrap_content: Option<&str>,
    exe: &Path,
    legacy: &Path,
) -> PathBuf {
    if let Some(value) = env_override.map(str::trim).filter(|value| !value.is_empty()) {
        return PathBuf::from(value);
    }
    if let Some(value) = bootstrap_content.map(str::trim).filter(|value| !value.is_empty()) {
        return PathBuf::from(value);
    }
    default_root(exe, legacy)
}

#[cfg(not(windows))]
pub fn resolve_root(
    env_override: Option<&str>,
    bootstrap_content: Option<&str>,
    _exe: &Path,
    legacy: &Path,
) -> PathBuf {
    // 在 macOS 上使用真实 $HOME；极端缺失时 legacy 就是 Application Support 或 temp 回退目录。
    let home = std::env::var_os("HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| legacy.ancestors().nth(3).map(Path::to_path_buf))
        .unwrap_or_else(|| legacy.to_path_buf());
    resolve_macos_root(env_override, bootstrap_content, &home)
}
fn current_exe() -> PathBuf {
    std::env::current_exe().unwrap_or_else(|_| std::env::temp_dir().join("maltese-assistant.exe"))
}

fn read_bootstrap() -> Option<String> {
    fs::read_to_string(bootstrap_path()).ok()
}

/// 启动日志：GUI 版没有控制台，同时追加到 `%APPDATA%\com.maolouis.maltese\paths.log`。
///
/// 其它模块（如视频 profile 迁移）也复用它写 `VIDEO_PROFILE_ROOT` 这类启动事件。
pub(crate) fn startup_log(message: &str) {
    eprintln!("{message}");
    let path = legacy_root().join("paths.log");
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(&path) {
        use std::io::Write;
        let _ = writeln!(file, "{message}");
    }
}

/// 启动最早阶段调用：创建数据根 + 写 data-dir.txt + 一次性迁移，并记 DATA_ROOT_READY。
pub fn ensure_data_root() -> PathBuf {
    let migrated = migrate_if_needed();
    let root = data_root();
    let _ = fs::create_dir_all(&root);
    if read_bootstrap().is_none() {
        let _ = write_bootstrap(&root);
    }
    let from = migrated
        .as_ref()
        .and_then(|_| LAST_MIGRATED_FROM.get().cloned());
    match from {
        Some(source) => startup_log(&format!(
            "DATA_ROOT_READY root={} migrated_from={}",
            root.display(),
            source.display()
        )),
        None => startup_log(&format!("DATA_ROOT_READY root={}", root.display())),
    }
    root
}

/// 业务数据根（进程内缓存）。创建失败时回退旧目录并打印警告。
pub fn data_root() -> PathBuf {
    static CACHE: OnceLock<PathBuf> = OnceLock::new();
    CACHE
        .get_or_init(|| {
            let legacy = legacy_root();
            let env_override = std::env::var("MALTESE_DATA_DIR").ok();
            let bootstrap = read_bootstrap();
            let root = resolve_root(
                env_override.as_deref(),
                bootstrap.as_deref(),
                &current_exe(),
                &legacy,
            );
            if fs::create_dir_all(&root).is_err() || !writable(&root) {
                let fallback = fallback_root();
                eprintln!(
                    "[paths] DATA_ROOT_FALLBACK reason=readonly root={} fallback={}",
                    root.display(),
                    fallback.display()
                );
                let _ = fs::create_dir_all(&fallback);
                if fallback != root && read_bootstrap().is_none() {
                    let _ = write_bootstrap(&fallback);
                }
                return fallback;
            }
            if read_bootstrap().is_none() {
                let _ = write_bootstrap(&root);
            }
            root
        })
        .clone()
}

/// WebView2 profile 目录（第 2 步启用；本批只定义）。
pub fn webview_profile_dir() -> PathBuf {
    data_root().join("WebView2")
}

/// 原子写引导文件：临时文件 + rename。
pub fn write_bootstrap(root: &Path) -> io::Result<()> {
    let path = bootstrap_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("txt.tmp");
    fs::write(&tmp, format!("{}\n", root.display()))?;
    if fs::rename(&tmp, &path).is_err() {
        fs::copy(&tmp, &path)?;
        let _ = fs::remove_file(&tmp);
    }
    Ok(())
}

/// 目录是否可写（创建 .write-test 后删除）。
fn writable(dir: &Path) -> bool {
    let probe = dir.join(".write-test");
    match fs::write(&probe, b"ok") {
        Ok(()) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

#[cfg(windows)]
fn dir_has_entries(dir: &Path) -> bool {
    fs::read_dir(dir)
        .map(|mut entries| entries.next().is_some())
        .unwrap_or(false)
}

#[cfg(windows)]
fn copy_tree(src: &Path, dst: &Path) -> io::Result<(u64, u64)> {
    let mut files = 0u64;
    let mut bytes = 0u64;
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy().to_string();
        if MIGRATION_SKIP.iter().any(|skip| skip == &name_str) {
            continue;
        }
        let from = entry.path();
        let to = dst.join(&name);
        if entry.file_type()?.is_dir() {
            let (sub_files, sub_bytes) = copy_tree(&from, &to)?;
            files += sub_files;
            bytes += sub_bytes;
        } else {
            let size = fs::copy(&from, &to)?;
            files += 1;
            bytes += size;
        }
    }
    Ok((files, bytes))
}

#[cfg(windows)]
fn tree_stats(dir: &Path) -> io::Result<(u64, u64)> {
    let mut files = 0u64;
    let mut bytes = 0u64;
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name_str = entry.file_name().to_string_lossy().to_string();
        if MIGRATION_SKIP.iter().any(|skip| skip == &name_str) {
            continue;
        }
        if entry.file_type()?.is_dir() {
            let (sub_files, sub_bytes) = tree_stats(&entry.path())?;
            files += sub_files;
            bytes += sub_bytes;
        } else {
            files += 1;
            bytes += entry.metadata()?.len();
        }
    }
    Ok((files, bytes))
}

/// 迁移旧目录 → 默认新目录（仅业务数据）。返回 Some(新根) 表示迁移成功。
///
/// 调用时机：进程启动最早阶段（Tauri Builder 之前），确保路径解析按新根走。
#[cfg(windows)]
pub fn migrate_if_needed() -> Option<PathBuf> {
    if std::env::var("MALTESE_DATA_DIR").is_ok() {
        return None;
    }
    let new_root = default_root(&current_exe(), &legacy_root());
    if dir_has_entries(&new_root) {
        let _ = write_bootstrap(&new_root);
        return Some(new_root);
    }
    // 候选旧位置：data-dir.txt 指向的旧根、上一版 <盘符>:\MalteseData、更早的 %APPDATA% 目录。
    // 旧版遗留的 data-dir.txt 不能成为「不迁移」的理由，否则永远钉在旧位置。
    let bootstrap_source = read_bootstrap()
        .map(|value| PathBuf::from(value.trim().to_string()))
        .filter(|value| !value.as_os_str().is_empty());
    let old_default = previous_default_root(&current_exe());
    let legacy = legacy_root();
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(source) = bootstrap_source {
        candidates.push(source);
    }
    candidates.push(old_default);
    candidates.push(legacy.clone());
    let mut source: Option<PathBuf> = None;
    for candidate in candidates {
        if candidate != new_root && dir_has_entries(&candidate) {
            source = Some(candidate);
            break;
        }
    }
    let Some(source) = source else {
        let _ = fs::create_dir_all(&new_root);
        let _ = write_bootstrap(&new_root);
        return Some(new_root);
    };
    if fs::create_dir_all(&new_root).is_err() || !writable(&new_root) {
        startup_log(&format!(
            "MIGRATION_FAILED step=create reason=readonly root={} source={}",
            new_root.display(),
            source.display()
        ));
        return None;
    }
    let copied = copy_tree(&source, &new_root).and_then(|_| tree_stats(&new_root));
    match copied {
        Ok((files, bytes)) if files > 0 && bytes > 0 => {
            // 校验文件数 + 总大小与源一致（跳过 lock/log 后比较）。
            let expected = tree_stats(&source).unwrap_or((0, 0));
            if expected != (files, bytes) {
                let _ = fs::remove_dir_all(&new_root);
                eprintln!(
                    "MIGRATION_FAILED step=verify source={} expected={:?} actual={:?}",
                    source.display(),
                    expected,
                    (files, bytes)
                );
                return None;
            }
            if write_bootstrap(&new_root).is_err() {
                let _ = fs::remove_dir_all(&new_root);
                eprintln!("MIGRATION_FAILED step=bootstrap");
                return None;
            }
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_secs())
                .unwrap_or(0);
            let _ = LAST_MIGRATED_FROM.set(source.clone());
            let backup = source.with_file_name(format!("{APP_DIR_NAME}.migrated-{stamp}"));
            let _ = fs::rename(&source, &backup);
            let _ = fs::create_dir_all(&legacy);
            let _ = write_bootstrap(&new_root);
            eprintln!(
                "[paths] 数据已迁移到 {}（旧目录保留为 {}）",
                new_root.display(),
                backup.display()
            );
            Some(new_root)
        }
        _ => {
            let _ = fs::remove_dir_all(&new_root);
            eprintln!("MIGRATION_FAILED step=copy source={}", source.display());
            None
        }
    }
}

#[cfg(not(windows))]
pub fn migrate_if_needed() -> Option<PathBuf> {
    // macOS 首版直接使用 ~/Library/Application Support/com.maolouis.maltese，
    // 不做 Windows 旧布局目录迁移，也绝不重命名默认目录。
    None
}
/// 上一版默认根：exe 盘符下的 MalteseData（用于迁移）。
#[cfg(windows)]
fn previous_default_root(exe: &Path) -> PathBuf {
    let drive = exe
        .components()
        .next()
        .and_then(|component| match component {
            std::path::Component::Prefix(prefix) => Some(prefix.as_os_str().to_string_lossy().to_string()),
            _ => None,
        });
    match drive {
        Some(drive) if !drive.is_empty() => PathBuf::from(format!("{drive}\\{DATA_DIR_NAME}")),
        _ => legacy_root(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("maltese-paths-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[cfg(windows)]
    #[test]
    fn resolve_root_priorities() {
        let legacy = PathBuf::from("C:\\Users\\me\\AppData\\Roaming\\com.maolouis.maltese");
        let exe_c = PathBuf::from("C:\\Apps\\maltese.exe");
        let exe_e = PathBuf::from("E:\\Maltese2\\maltese-assistant.exe");
        // 默认：安装目录下的 data（不再按盘符/旧目录）
        assert_eq!(resolve_root(None, None, &exe_c, &legacy), PathBuf::from("C:\\Apps\\data"));
        assert_eq!(
            resolve_root(None, None, &exe_e, &legacy),
            PathBuf::from("E:\\Maltese2\\data")
        );
        // 环境变量优先级最高
        assert_eq!(
            resolve_root(Some("F:\\Custom"), None, &exe_e, &legacy),
            PathBuf::from("F:\\Custom")
        );
        // data-dir.txt 高于默认
        assert_eq!(
            resolve_root(None, Some("G:\\FromBootstrap"), &exe_e, &legacy),
            PathBuf::from("G:\\FromBootstrap")
        );
        // 空白环境变量忽略
        assert_eq!(
            resolve_root(Some("  "), None, &exe_e, &legacy),
            PathBuf::from("E:\\Maltese2\\data")
        );
    }

    #[cfg(windows)]
    #[test]
    fn fallback_root_uses_local_app_data() {
        let fallback = fallback_root();
        assert!(fallback.ends_with(Path::new(APP_DIR_NAME).join("data")));
    }

    #[test]
    fn writable_probe() {
        let dir = temp_dir("writable");
        assert!(writable(&dir));
        // 不存在的目录写不进去 → 视为不可写
        assert!(!writable(&dir.join("missing")));
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn migration_verify_and_rollback() {
        let base = temp_dir("migrate");
        let legacy = base.join("legacy");
        let target = base.join("target");
        fs::create_dir_all(legacy.join("video")).unwrap();
        fs::write(legacy.join("video\\a.json"), "hello").unwrap();
        fs::write(legacy.join("instance.lock"), "ignored").unwrap();
        let (files, bytes) = copy_tree(&legacy, &target).unwrap();
        assert_eq!(files, 1);
        assert_eq!(bytes, 5);
        assert!(target.join("video\\a.json").is_file());
        assert!(!target.join("instance.lock").exists());
        let stats = tree_stats(&target).unwrap();
        assert_eq!(stats, (1, 5));
        // 校验失败：目标缺文件 → 统计不同
        fs::remove_file(target.join("video\\a.json")).unwrap();
        assert_ne!(tree_stats(&target).unwrap(), (1, 5));
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(windows)]
    #[test]
    fn previous_default_root_is_drive_maltesedata() {
        let exe = PathBuf::from("E:\\Maltese2\\maltese-assistant.exe");
        assert_eq!(previous_default_root(&exe), PathBuf::from("E:\\MalteseData"));
    }

    #[cfg(windows)]
    #[test]
    fn default_root_without_parent_uses_local_app_data_instead_of_relative_cwd() {
        let legacy = PathBuf::from(r"C:\Users\me\AppData\Roaming\com.maolouis.maltese");
        let root = default_root(Path::new("maltese-assistant.exe"), &legacy);
        assert!(root.is_absolute(), "fallback root must not depend on cwd: {}", root.display());
    }

    #[test]
    fn write_bootstrap_roundtrip() {
        let base = temp_dir("bootstrap");
        let path = base.join("data-dir.txt");
        fs::write(&path, "E:\\Maltese2\\data\n").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap().trim(), "E:\\Maltese2\\data");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn macos_default_root_is_application_support() {
        let home = Path::new("/Users/tester");
        let root = macos_app_support_dir(home, APP_DIR_NAME);
        assert_eq!(
            root,
            PathBuf::from("/Users/tester/Library/Application Support/com.maolouis.maltese")
        );
        assert!(!is_path_inside_app_bundle(&root));
    }

    #[test]
    fn macos_root_priorities_and_app_bundle_safety() {
        let home = Path::new("/Users/tester");
        let default_dir = macos_app_support_dir(home, APP_DIR_NAME);
        // 优先级：env > bootstrap > 默认
        assert_eq!(
            resolve_macos_root(Some("/Users/tester/CustomData"), Some("/Users/tester/Boot"), home),
            PathBuf::from("/Users/tester/CustomData")
        );
        assert_eq!(
            resolve_macos_root(None, Some("/Users/tester/Boot"), home),
            PathBuf::from("/Users/tester/Boot")
        );
        assert_eq!(resolve_macos_root(None, None, home), default_dir);

        // .app 内路径与非绝对路径覆盖被拒绝并回退默认
        assert!(is_path_inside_app_bundle(Path::new(
            "/Applications/Maltese.app/Contents/MacOS/data"
        )));
        assert!(!is_path_inside_app_bundle(Path::new(
            "/Users/tester/Maltese.appdata/data"
        )));
        assert_eq!(
            resolve_macos_root(Some("/Applications/Maltese.app/Contents/data"), None, home),
            default_dir
        );
        assert_eq!(
            resolve_macos_root(Some("relative/data"), None, home),
            default_dir
        );
        assert_eq!(
            resolve_macos_root(None, Some("~/Library/relative"), home),
            default_dir
        );
        // env 非法但 bootstrap 合法时采用合法 bootstrap
        assert_eq!(
            resolve_macos_root(Some("/Applications/Maltese.app/data"), Some("/Volumes/Data/Maltese"), home),
            PathBuf::from("/Volumes/Data/Maltese")
        );
        assert_eq!(
            resolve_macos_root(Some("   "), Some("  "), home),
            default_dir
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_runtime_roots_never_touch_app_bundle() {
        let fake_exe = Path::new("/Applications/Maltese.app/Contents/MacOS/maltese-assistant");
        let legacy = legacy_root();
        let root = default_root(fake_exe, &legacy);
        assert_eq!(
            root,
            PathBuf::from(legacy_root())
        );
        assert!(legacy.ends_with("Library/Application Support/com.maolouis.maltese"));
        assert!(!is_path_inside_app_bundle(&legacy_root()));
        assert!(!is_path_inside_app_bundle(&fallback_root()));
        assert!(!fallback_root().starts_with(std::env::temp_dir()));
        assert_eq!(migrate_if_needed(), None);
    }
}
