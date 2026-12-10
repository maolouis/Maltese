//! T-46：ACP 工具元数据的归一化与脱敏。
//!
//! 这一层不决定放行与否（策略在 `agent_permission`），只负责把 Agent 送来的
//! `title` / `kind` / `locations` / `rawInput` 变成**可安全记录、可安全展示**的元数据：
//!
//! - `kind` 归一化成固定枚举，未知/空一律 `Unknown`，策略层按 fail-closed 处理；
//! - `title` 去掉控制字符并截断，防止伪造 JSONL 行或撑爆 UI；
//! - 参数摘要只取 path / command / query 等白名单键，整段 `rawInput` 永不落盘；
//! - 路径只出现 `<workspace>\...` / `<data>\...` / `<external>\文件名` 占位，
//!   同时给出 SHA-256 短哈希，既能关联又不泄露完整用户目录；
//! - `sk-*`、Bearer、JWT、`password=` 等一律 `<redacted>`。

use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

/// ACP `ToolKind` + 实际见过的别名。`Unknown` 表示空 kind，`Other` 表示非空但
/// 不在白名单内的工具（MCP、Task 等），两者在非「全部」档都必须拒绝。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ToolKind {
    Read,
    Edit,
    Delete,
    Move,
    Search,
    Execute,
    Think,
    Fetch,
    SwitchMode,
    Other,
    Unknown,
}

impl ToolKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Edit => "edit",
            Self::Delete => "delete",
            Self::Move => "move",
            Self::Search => "search",
            Self::Execute => "execute",
            Self::Think => "think",
            Self::Fetch => "fetch",
            Self::SwitchMode => "switch_mode",
            Self::Other => "other",
            Self::Unknown => "unknown",
        }
    }

    /// 只读类工具：允许读取文件/目录内容，不写盘、不联网。
    pub fn is_read_only(self) -> bool {
        matches!(self, Self::Read | Self::Search | Self::Think)
    }

    /// 本机高副作用工具：拒绝时 0ms 强杀，不给 cancel 宽限。
    pub fn is_high_risk(self) -> bool {
        matches!(self, Self::Edit | Self::Delete | Self::Execute | Self::Move)
    }

    /// 会触碰文件路径的工具：只读档/读写档要检查 `locations`。
    pub fn touches_paths(self) -> bool {
        matches!(
            self,
            Self::Read | Self::Edit | Self::Delete | Self::Move | Self::Search
        )
    }

    pub fn is_write_like(self) -> bool {
        matches!(self, Self::Edit | Self::Delete | Self::Move)
    }
}

/// 把 ACP / MCP 的原始 kind 转成固定枚举。大小写与常见别名都收敛，
/// 空字符串是 `Unknown`，任何不认识的非空值都是 `Other`（同样拒绝）。
pub fn normalize_kind(raw: &str) -> ToolKind {
    let value = raw.trim().to_ascii_lowercase().replace(['-', ' '], "_");
    match value.as_str() {
        "read" | "read_file" | "readfile" | "read_text_file" => ToolKind::Read,
        "edit" | "write" | "write_file" | "writefile" | "multiedit" | "multi_edit" | "patch"
        | "apply_patch" => ToolKind::Edit,
        "delete" | "delete_file" | "remove" | "remove_file" => ToolKind::Delete,
        "move" | "rename" | "move_file" => ToolKind::Move,
        "search" | "grep" | "glob" | "find" | "list_directory" | "ls" => ToolKind::Search,
        "execute" | "exec" | "shell" | "bash" | "powershell" | "run_command" | "terminal" => {
            ToolKind::Execute
        }
        "think" | "thought" | "reason" => ToolKind::Think,
        "fetch" | "web_fetch" | "web_search" | "http" | "browser" => ToolKind::Fetch,
        "switch_mode" | "switchmode" | "exit_plan_mode" | "set_mode" => ToolKind::SwitchMode,
        "" => ToolKind::Unknown,
        _ => ToolKind::Other,
    }
}

/// 用户可见标题：去控制字符、折叠空白、最多 80 字。
pub fn sanitize_title(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_chars(collapsed.trim(), 80)
}

/// 通用文本清洗（审计摘要/错误文案）：去控制字符并截断。
pub fn sanitize_text(raw: &str, max_chars: usize) -> String {
    let cleaned: String = raw
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_chars(collapsed.trim(), max_chars)
}

fn truncate_chars(value: &str, max_chars: usize) -> String {
    let mut out: String = value.chars().take(max_chars).collect();
    if value.chars().count() > max_chars {
        out.push('…');
    }
    out
}

const SECRET_KEYS: [&str; 10] = [
    "password",
    "passwd",
    "token",
    "secret",
    "api_key",
    "apikey",
    "authorization",
    "cookie",
    "session_key",
    "access_key",
];

fn is_jwt(token: &str) -> bool {
    token.starts_with("eyJ") && token.matches('.').count() == 2 && token.len() > 20
}

/// 审计/日志脱敏。token 间空白会被折叠（审计只需要语义，不需要原文排版）。
pub fn redact_secrets(text: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    let mut redact_next = false;
    for token in text.split_whitespace() {
        if redact_next {
            out.push("<redacted>".to_string());
            redact_next = false;
            continue;
        }
        let lower = token.to_ascii_lowercase();
        if lower == "bearer" {
            out.push(token.to_string());
            redact_next = true;
            continue;
        }
        if lower.starts_with("bearer:") || lower.starts_with("bearer=") {
            out.push("<redacted>".to_string());
            continue;
        }
        if lower.starts_with("sk-") && token.len() >= 8 {
            out.push("<redacted>".to_string());
            continue;
        }
        if is_jwt(token) {
            out.push("<redacted>".to_string());
            continue;
        }
        if let Some(eq) = token.find('=') {
            let key = token[..eq].to_ascii_lowercase();
            let key = key.trim_end_matches(':');
            if SECRET_KEYS.iter().any(|secret| key == *secret || key.ends_with(secret)) {
                out.push(format!("{}=<redacted>", &token[..eq]));
                continue;
            }
        }
        if let Some(colon) = token.find(':') {
            let key = token[..colon].to_ascii_lowercase();
            if SECRET_KEYS.iter().any(|secret| key == *secret) {
                out.push(format!("{}=<redacted>", &token[..colon]));
                continue;
            }
        }
        out.push(token.to_string());
    }
    out.join(" ")
}

pub fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    let digest = hasher.finalize();
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub fn short_hash(input: &str, hex_len: usize) -> String {
    let full = sha256_hex(input);
    full.chars().take(hex_len).collect()
}

/// 路径占位：完整用户目录绝不进日志/UI，只保留可关联的短哈希。
pub fn placeholder_path(raw: &str, workspace: &Path, data_root: &Path) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let slash = |value: &Path| {
        value
            .to_string_lossy()
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_ascii_lowercase()
    };
    let candidate = strip_verbatim(trimmed).replace('/', "\\");
    let lower = candidate.to_ascii_lowercase();
    let workspace_lower = slash(workspace);
    let data_lower = slash(data_root);
    if !workspace_lower.is_empty() && has_path_prefix(&lower, &workspace_lower) {
        let rest = candidate[workspace_lower.len()..].trim_start_matches('\\');
        return join_placeholder("<workspace>", rest);
    }
    if !data_lower.is_empty() && has_path_prefix(&lower, &data_lower) {
        let rest = candidate[data_lower.len()..].trim_start_matches('\\');
        return join_placeholder("<data>", rest);
    }
    if !Path::new(&candidate).is_absolute() {
        return join_placeholder("<workspace>", candidate.trim_start_matches(".\\"));
    }
    let name = Path::new(&candidate)
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_default();
    if name.is_empty() || name.len() > 80 {
        "<external>".to_string()
    } else {
        format!("<external>\\{}", sanitize_text(&name, 80))
    }
}

fn has_path_prefix(value: &str, prefix: &str) -> bool {
    value == prefix
        || value
            .strip_prefix(prefix)
            .map(|rest| rest.starts_with('\\'))
            .unwrap_or(false)
}

fn join_placeholder(root: &str, rest: &str) -> String {
    if rest.is_empty() {
        root.to_string()
    } else {
        format!("{root}\\{}", sanitize_text(rest, 120))
    }
}

fn strip_verbatim(value: &str) -> &str {
    if let Some(rest) = value.strip_prefix(r"\\?\") {
        rest
    } else {
        value
    }
}

/// `rawInput` 白名单摘要：只取路径/命令/查询/URL，其余键忽略。
/// 返回值里的路径已经占位化，原文不会进入审计。
pub fn args_summary(
    raw: Option<&Value>,
    workspace: &Path,
    data_root: &Path,
) -> (String, Vec<String>, String) {
    let Some(raw) = raw else {
        return (String::new(), Vec::new(), String::new());
    };
    let Some(object) = raw.as_object() else {
        return (String::new(), Vec::new(), String::new());
    };
    let mut parts: Vec<String> = Vec::new();
    let mut paths: Vec<String> = Vec::new();
    for key in [
        "path",
        "file_path",
        "filePath",
        "target",
        "paths",
        "command",
        "cmd",
        "query",
        "pattern",
        "url",
    ] {
        let Some(value) = object.get(key) else {
            continue;
        };
        match value {
            Value::String(text) => {
                let text = sanitize_text(text, 160);
                if text.is_empty() {
                    continue;
                }
                if key == "command" || key == "cmd" {
                    parts.push(format!("{key}={}", redact_secrets(&text)));
                } else if key == "path" || key == "file_path" || key == "filePath" || key == "target" {
                    let placeholder = placeholder_path(&text, workspace, data_root);
                    paths.push(placeholder.clone());
                    parts.push(format!("{key}={placeholder}"));
                } else if key == "paths" {
                    // paths 是字符串数组，不会走到这里；保留分支便于将来扩展。
                    parts.push(format!("{key}={text}"));
                } else {
                    parts.push(format!("{key}={text}"));
                }
            }
            Value::Array(items) => {
                let mut rendered: Vec<String> = Vec::new();
                for item in items.iter().take(5) {
                    if let Some(text) = item.as_str() {
                        let text = sanitize_text(text, 160);
                        if key == "paths" {
                            let placeholder = placeholder_path(&text, workspace, data_root);
                            paths.push(placeholder.clone());
                            rendered.push(placeholder);
                        } else {
                            rendered.push(redact_secrets(&text));
                        }
                    }
                }
                if !rendered.is_empty() {
                    parts.push(format!("{key}={}", rendered.join("、")));
                }
            }
            _ => {}
        }
    }
    let summary = truncate_chars(&parts.join(", "), 160);
    let hash = short_hash(&serde_json::to_string(raw).unwrap_or_default(), 16);
    (summary, paths, hash)
}

/// ACP `locations[].path` 提取（保持原顺序，最多 5 条）。
pub fn extract_location_paths(tool: &Value) -> Vec<String> {
    tool.get("locations")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.get("path").and_then(Value::as_str))
                .take(5)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// 把工具标题 + kind 拼成给用户看的一句话（不含路径）。
pub fn tool_label(title: &str, kind: ToolKind) -> String {
    let title = sanitize_title(title);
    let title = if title.is_empty() {
        "工具".to_string()
    } else {
        title
    };
    if kind == ToolKind::Unknown || kind == ToolKind::Other {
        title
    } else {
        format!("{title}（{}）", kind.as_str())
    }
}

/// 路径哈希：同一路径的大小写变体得到同一关联值。
pub fn path_hash(raw: &str) -> String {
    short_hash(&raw.trim().replace('/', "\\").to_ascii_lowercase(), 12)
}

/// 兼容旧代码：把字符串转成 `PathBuf`（不做安全校验，只用于内部已知路径）。
pub fn as_path(value: &str) -> PathBuf {
    PathBuf::from(value)
}
