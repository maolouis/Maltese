//! T-46：权限门禁的路径规范化、越界判定与敏感目录自保护。
//!
//! 规则全部 fail-closed：无法规范化、无法确认边界、命中敏感目录都返回拒绝。

use std::path::{Component, Path, PathBuf};

use super::{AUDIT_DIR_NAME, PERMISSIONS_FILE};

/// 路径规范化失败原因（全部 fail-closed）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PathIssue {
    Missing,
    EnvExpansion,
    Unc,
    Device,
    Traversal,
    AlternateDataStream,
    TrailingDotOrSpace,
    NotAbsolute,
    ParentMissing,
}

impl PathIssue {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Missing => "path_missing",
            Self::EnvExpansion => "path_env",
            Self::Unc => "path_unc",
            Self::Device => "path_device",
            Self::Traversal => "path_traversal",
            Self::AlternateDataStream => "path_ads",
            Self::TrailingDotOrSpace => "path_trailing",
            Self::NotAbsolute => "path_invalid",
            Self::ParentMissing => "path_invalid",
        }
    }
}

fn strip_verbatim(value: &str) -> &str {
    // 仅剥离本机 canonicalize 产生的 `\\?\C:\...` 盘符绝对路径；
    // GLOBALROOT / Volume{ / PIPE / UNC 等命名空间必须原样保留，交给拒绝逻辑。
    if let Some(rest) = value.strip_prefix(r"\\?\") {
        let bytes = rest.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/')
        {
            return rest;
        }
    }
    value
}

fn comparison_key(path: &Path) -> String {
    strip_verbatim(&path.to_string_lossy())
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_ascii_lowercase()
}

/// 解析路径；不存在的尾部逐级回退到最近存在的祖先，canonicalize 后再拼回。
/// 输出统一经 `strip_verbatim` 规范化，避免 `\\?\` 前缀导致保护路径比较失配。
fn canonicalize_with_missing_tail(path: &Path) -> std::io::Result<PathBuf> {
    let mut current = path.to_path_buf();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    loop {
        // 悬空 junction / symlink：symlink_metadata 存在但 exists() 为 false，必须 fail-closed，
        // 不能继续退到父目录再拼回，否则会绕过“悬空链接”保护。
        match std::fs::symlink_metadata(&current) {
            Ok(_) if !current.exists() => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "dangling junction or symlink",
                ));
            }
            Ok(_) => {
                let base = std::fs::canonicalize(&current)?;
                let mut out = PathBuf::from(strip_verbatim(&base.to_string_lossy()));
                for name in tail.iter().rev() {
                    out.push(name);
                }
                return Ok(out);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        let Some(name) = current.file_name().map(|name| name.to_os_string()) else {
            return Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "path has no existing ancestor",
            ));
        };
        tail.push(name);
        let Some(parent) = current.parent() else {
            return Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "path has no parent",
            ));
        };
        current = parent.to_path_buf();
    }
}

fn namespace_issue(value: &str) -> Option<PathIssue> {
    let lower = value.to_ascii_lowercase();
    if lower.starts_with("\\\\?\\")
        || lower.starts_with("\\\\.\\")
        || lower.starts_with("\\??\\")
        || lower.starts_with("\\\\??\\")
    {
        return Some(PathIssue::Device);
    }
    if lower.starts_with("\\\\") {
        return Some(PathIssue::Unc);
    }
    None
}

/// 严格规范化路径：拒绝 `..` / UNC / 设备路径 / 盘符相对路径 / ADS / `%ENV%` / 尾部点或空格。
/// 已存在路径 canonicalize 本身，新文件 canonicalize 父目录（解析 junction/symlink）。
pub fn normalize_path(raw: &str, workspace: &Path) -> Result<PathBuf, PathIssue> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(PathIssue::Missing);
    }
    if trimmed.contains('%') {
        return Err(PathIssue::EnvExpansion);
    }
    // 必须在斜杠替换前后都检查：`//?/C:/...` 替换后才会暴露成 `\\?\C:\...`。
    if let Some(issue) = namespace_issue(trimmed) {
        return Err(issue);
    }
    let normalized_slashes = trimmed.replace('/', "\\");
    if let Some(issue) = namespace_issue(&normalized_slashes) {
        return Err(issue);
    }
    let mut input = PathBuf::from(&normalized_slashes);
    let starts_with_prefix = matches!(input.components().next(), Some(Component::Prefix(_)));
    if !input.is_absolute() && !starts_with_prefix {
        input = workspace.join(input);
    }
    let mut prefix: Option<std::ffi::OsString> = None;
    let mut names: Vec<std::ffi::OsString> = Vec::new();
    let mut seen_root = false;
    for component in input.components() {
        match component {
            Component::Prefix(value) => {
                if prefix.is_some() || seen_root {
                    return Err(PathIssue::NotAbsolute);
                }
                let text = value.as_os_str().to_string_lossy();
                if text.to_ascii_lowercase().starts_with("unc") {
                    return Err(PathIssue::Unc);
                }
                prefix = Some(value.as_os_str().to_os_string());
            }
            Component::RootDir => {
                if prefix.is_none() || seen_root {
                    return Err(PathIssue::NotAbsolute);
                }
                seen_root = true;
            }
            Component::CurDir => {}
            Component::ParentDir => return Err(PathIssue::Traversal),
            Component::Normal(name) => {
                // 盘符相对路径（E:sub\a.txt）在 Prefix 后没有 RootDir，必须拒绝；
                // 这同时覆盖 C:Windows\win.ini 等经典绕过。
                if prefix.is_some() && !seen_root {
                    return Err(PathIssue::NotAbsolute);
                }
                let text = name.to_string_lossy();
                if text.contains(':') {
                    return Err(PathIssue::AlternateDataStream);
                }
                if text.ends_with('.') || text.ends_with(' ') {
                    return Err(PathIssue::TrailingDotOrSpace);
                }
                if text.is_empty() {
                    continue;
                }
                names.push(name.to_os_string());
            }
        }
    }
    let Some(prefix) = prefix else {
        return Err(PathIssue::NotAbsolute);
    };
    if !seen_root {
        return Err(PathIssue::NotAbsolute);
    }
    let mut out = PathBuf::from(format!("{}\\", prefix.to_string_lossy()));
    for name in names {
        out.push(name);
    }
    let canonical = canonicalize_with_missing_tail(&out).map_err(|_| PathIssue::ParentMissing)?;
    Ok(PathBuf::from(strip_verbatim(&canonical.to_string_lossy())))
}

/// 大小写不敏感地判断 `path` 是否位于 `root` 内（含根本身）。
pub fn path_within(root: &Path, path: &Path) -> bool {
    // 临时目录可能同时出现 8.3 短路径与长路径；比较前尽量 canonicalize，
    // 否则同一目录会被误判成“不在工作区”。不存在的子路径向上找祖先再拼回。
    // 任一路径无法安全解析（尤其是悬空 junction）都直接判为不在范围内。
    let Ok(root) = canonicalize_with_missing_tail(root) else {
        return false;
    };
    let Ok(path) = canonicalize_with_missing_tail(path) else {
        return false;
    };
    let root = comparison_key(&root);
    let path = comparison_key(&path);
    if root.is_empty() {
        return false;
    }
    path == root || path.starts_with(&format!("{root}\\"))
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE").map(PathBuf::from)
}

fn sensitive_dirs(data_root: &Path) -> Vec<PathBuf> {
    let mut roots = vec![data_root.to_path_buf()];
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let local = PathBuf::from(local);
        roots.push(local.join("doubao_cli"));
        roots.push(local.join("Google").join("Chrome").join("User Data"));
        roots.push(local.join("Microsoft").join("Edge").join("User Data"));
        roots.push(local.join("Microsoft").join("Credentials"));
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        let appdata = PathBuf::from(appdata);
        roots.push(appdata.clone());
        roots.push(appdata.join("Microsoft").join("Credentials"));
    }
    if let Some(home) = home_dir() {
        for name in [
            ".ssh", ".aws", ".azure", ".config", ".orca", ".gnupg", ".kube", ".docker", ".claude",
            ".codex", ".gemini",
        ] {
            roots.push(home.join(name));
        }
    }
    // 不能写死 C:：Windows 可以装在 D:，Program Files 也可能被重定向。
    let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
    roots.push(PathBuf::from(system_root));
    for key in ["ProgramFiles", "ProgramFiles(x86)", "ProgramData"] {
        if let Ok(value) = std::env::var(key) {
            roots.push(PathBuf::from(value));
        }
    }
    if std::env::var_os("ProgramFiles").is_none() {
        roots.push(PathBuf::from("C:\\Program Files"));
    }
    if std::env::var_os("ProgramFiles(x86)").is_none() {
        roots.push(PathBuf::from("C:\\Program Files (x86)"));
    }
    if std::env::var_os("ProgramData").is_none() {
        roots.push(PathBuf::from("C:\\ProgramData"));
    }
    roots
}

/// 敏感目录永拒（工作区自身除外）。
pub fn is_sensitive_path(path: &Path, workspace: &Path, data_root: &Path) -> bool {
    if path_within(workspace, path) {
        return false;
    }
    // 盘符根（C:\）本身就是系统敏感面，不能被当成授权目录或工作区。
    if path.is_absolute()
        && !path
            .components()
            .any(|component| matches!(component, Component::Normal(_)))
    {
        return true;
    }
    sensitive_dirs(data_root)
        .iter()
        .any(|root| path_within(root, path))
}

/// 审计与策略文件自保护：任何档位（含全部）都不得写/删。
pub fn is_protected_path(path: &Path, data_root: &Path) -> bool {
    let audit = data_root.join(AUDIT_DIR_NAME);
    if path_within(&audit, path) {
        return true;
    }
    // 解析失败（悬空 junction / 权限不足）按“受保护”处理，绝不退回词法比较放行。
    let Ok(permissions) = canonicalize_with_missing_tail(&data_root.join(PERMISSIONS_FILE)) else {
        return true;
    };
    let Ok(candidate) = canonicalize_with_missing_tail(path) else {
        return true;
    };
    let permissions = comparison_key(&permissions);
    let candidate = comparison_key(&candidate);
    let data_root_key = canonicalize_with_missing_tail(data_root)
        .map(|path| comparison_key(&path))
        .unwrap_or_else(|_| comparison_key(data_root));
    if candidate == data_root_key {
        return true;
    }
    candidate == permissions
        || candidate == format!("{permissions}.tmp")
        || candidate == format!("{permissions}.bak")
        || candidate == format!("{permissions}.old")
}
