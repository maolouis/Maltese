//! T-46：权限门禁的路径规范化、越界判定与敏感目录自保护。
//!
//! 规则全部 fail-closed：无法规范化、无法确认边界、命中敏感目录都返回拒绝。

use std::{
    path::{Component, Path, PathBuf},
};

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
    value.strip_prefix("\\\\?\\").unwrap_or(value)
}

/// 严格规范化路径：拒绝 `..` / UNC / 设备路径 / ADS / `%ENV%` / 尾部点或空格。
/// 已存在目录 canonicalize 本身，新文件 canonicalize 父目录（解析 junction/symlink）。
pub fn normalize_path(raw: &str, workspace: &Path) -> Result<PathBuf, PathIssue> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(PathIssue::Missing);
    }
    if trimmed.contains('%') {
        return Err(PathIssue::EnvExpansion);
    }
    let mut value = trimmed;
    if value.starts_with("\\\\?\\") {
        let rest = &value[4..];
        if rest.to_ascii_lowercase().starts_with("unc\\") {
            return Err(PathIssue::Unc);
        }
        value = rest;
    }
    let normalized_slashes = value.replace('/', "\\");
    let lower = normalized_slashes.to_ascii_lowercase();
    // 设备路径必须先于 UNC 判断：`\\.\C:` 也以 `\\` 开头，但它不是网络共享。
    if lower.starts_with("\\\\.\\") || lower.starts_with("\\?\\") {
        return Err(PathIssue::Device);
    }
    if normalized_slashes.starts_with("\\\\") {
        return Err(PathIssue::Unc);
    }
    let mut input = PathBuf::from(&normalized_slashes);
    if !input.is_absolute() {
        input = workspace.join(input);
    }
    let mut prefix: Option<std::ffi::OsString> = None;
    let mut names: Vec<std::ffi::OsString> = Vec::new();
    for component in input.components() {
        match component {
            Component::Prefix(value) => {
                let text = value.as_os_str().to_string_lossy();
                if text.to_ascii_lowercase().starts_with("unc") {
                    return Err(PathIssue::Unc);
                }
                prefix = Some(value.as_os_str().to_os_string());
            }
            Component::RootDir => {}
            Component::CurDir => {}
            Component::ParentDir => return Err(PathIssue::Traversal),
            Component::Normal(name) => {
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
    let mut out = PathBuf::from(format!("{}\\", prefix.to_string_lossy()));
    for name in names {
        out.push(name);
    }
    let canonical = if out.exists() {
        out.canonicalize().map_err(|_| PathIssue::ParentMissing)?
    } else {
        // 允许写入尚不存在的多级子目录：向上找到最近的已存在祖先，
        // canonicalize 它（解析 junction/symlink），再把剩余相对段拼回去。
        let mut suffix = Vec::new();
        let mut cursor = out.parent();
        let mut base = None;
        while let Some(dir) = cursor {
            if dir.exists() {
                base = Some(
                    dir.canonicalize()
                        .map_err(|_| PathIssue::ParentMissing)?,
                );
                break;
            }
            let name = dir.file_name().ok_or(PathIssue::NotAbsolute)?;
            suffix.push(name.to_os_string());
            cursor = dir.parent();
        }
        let mut base = base.ok_or(PathIssue::ParentMissing)?;
        for name in suffix.into_iter().rev() {
            base.push(name);
        }
        base.push(out.file_name().ok_or(PathIssue::NotAbsolute)?);
        base
    };
    Ok(PathBuf::from(strip_verbatim(&canonical.to_string_lossy())))
}

/// 大小写不敏感地判断 `path` 是否位于 `root` 内（含根本身）。
fn canonicalize_lenient(path: &Path) -> PathBuf {
    if let Ok(value) = path.canonicalize() {
        return PathBuf::from(strip_verbatim(&value.to_string_lossy()));
    }
    let mut suffix = Vec::new();
    let mut cursor = path.parent();
    while let Some(dir) = cursor {
        if let Ok(value) = dir.canonicalize() {
            let mut base = PathBuf::from(strip_verbatim(&value.to_string_lossy()));
            for name in suffix.into_iter().rev() {
                base.push(name);
            }
            if let Some(name) = path.file_name() {
                base.push(name);
            }
            return base;
        }
        if let Some(name) = dir.file_name() {
            suffix.push(name.to_os_string());
        }
        cursor = dir.parent();
    }
    path.to_path_buf()
}

pub fn path_within(root: &Path, path: &Path) -> bool {
    // 临时目录可能同时出现 8.3 短路径与长路径；比较前尽量 canonicalize，
    // 否则同一目录会被误判成“不在工作区”。不存在的子路径向上找祖先再拼回。
    let root = canonicalize_lenient(root);
    let path = canonicalize_lenient(path);
    let root = strip_verbatim(&root.to_string_lossy())
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_ascii_lowercase();
    let path = strip_verbatim(&path.to_string_lossy())
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_ascii_lowercase();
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
        roots.push(PathBuf::from(local).join("doubao_cli"));
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        roots.push(PathBuf::from(appdata));
    }
    if let Some(home) = home_dir() {
        for name in [".ssh", ".aws", ".azure", ".config", ".orca", ".gnupg"] {
            roots.push(home.join(name));
        }
    }
    if let Ok(system_root) = std::env::var("SystemRoot") {
        roots.push(PathBuf::from(system_root));
    } else {
        roots.push(PathBuf::from("C:\\Windows"));
    }
    roots.push(PathBuf::from("C:\\Program Files"));
    roots.push(PathBuf::from("C:\\Program Files (x86)"));
    roots.push(PathBuf::from("C:\\ProgramData"));
    roots
}

/// 敏感目录永拒（工作区自身除外）。
pub fn is_sensitive_path(path: &Path, workspace: &Path, data_root: &Path) -> bool {
    if path_within(workspace, path) {
        return false;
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
    let permissions = canonicalize_lenient(&data_root.join(PERMISSIONS_FILE))
        .to_string_lossy()
        .to_ascii_lowercase();
    let candidate = canonicalize_lenient(path)
        .to_string_lossy()
        .to_ascii_lowercase();
    candidate == permissions
        || candidate == format!("{permissions}.tmp")
        || candidate == format!("{permissions}.bak")
        || candidate == format!("{permissions}.old")
}
