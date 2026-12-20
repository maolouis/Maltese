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
    redact_user_home(&truncate_chars(collapsed.trim(), 80))
}

/// 通用文本清洗（审计摘要/错误文案）：去控制字符并截断。
pub fn sanitize_text(raw: &str, max_chars: usize) -> String {
    let cleaned: String = raw
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    redact_user_home(&truncate_chars(collapsed.trim(), max_chars))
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

fn is_secret_key(raw: &str) -> bool {
    let key = raw
        .trim()
        .trim_start_matches('-')
        .trim_end_matches(':')
        .to_ascii_lowercase()
        .replace('-', "_");
    SECRET_KEYS
        .iter()
        .any(|secret| key == *secret || key.ends_with(&format!("_{secret}")))
}

fn replace_case_insensitive(haystack: &str, needle: &str, replacement: &str) -> String {
    if needle.is_empty() {
        return haystack.to_string();
    }
    let lower = haystack.to_ascii_lowercase();
    let needle = needle.to_ascii_lowercase();
    let mut out = String::with_capacity(haystack.len());
    let mut cursor = 0usize;
    while let Some(found) = lower[cursor..].find(&needle) {
        let start = cursor + found;
        out.push_str(&haystack[cursor..start]);
        out.push_str(replacement);
        cursor = start + needle.len();
    }
    out.push_str(&haystack[cursor..]);
    out
}

/// 用户主目录统一脱敏：`%USERPROFILE%`、`C:\Users\<name>` 一律替换为 `<user>`。
pub fn redact_user_home(text: &str) -> String {
    let mut out = text.to_string();
    for key in ["USERPROFILE", "HOME"] {
        if let Ok(home) = std::env::var(key) {
            let home = home.trim_end_matches(['\\', '/']);
            if !home.is_empty() {
                out = replace_case_insensitive(&out, home, "<user>");
            }
        }
    }
    out = replace_case_insensitive(&out, "%USERPROFILE%", "<user>");
    for prefix in ["C:\\Users\\", "C:/Users/"] {
        loop {
            let lower = out.to_ascii_lowercase();
            let Some(start) = lower.find(&prefix.to_ascii_lowercase()) else {
                break;
            };
            let name_start = start + prefix.len();
            let tail = &out[name_start..];
            let name_end = tail
                .find(['\\', '/'])
                .map(|offset| name_start + offset)
                .unwrap_or(out.len());
            if name_end == name_start {
                break;
            }
            out.replace_range(start..name_end, "<user>");
        }
    }
    out
}

fn split_wrapped(token: &str) -> (String, String, String) {
    let mut chars = token.char_indices();
    let mut open = String::new();
    let mut core_start = 0usize;
    for (index, ch) in chars.by_ref() {
        if matches!(ch, '\'' | '"' | '(' | '[' | '{' | '<') {
            open.push(ch);
            core_start = index + ch.len_utf8();
        } else {
            core_start = index;
            break;
        }
    }
    if open.is_empty() {
        core_start = 0;
    }
    let mut close = String::new();
    let mut core_end = token.len();
    for (index, ch) in token.char_indices().rev() {
        if index < core_start {
            break;
        }
        if matches!(ch, '\'' | '"' | ')' | ']' | '}' | '>' | ',' | ';' | '.') {
            close.insert(0, ch);
            core_end = index;
        } else {
            break;
        }
    }
    (
        open,
        token[core_start..core_end.max(core_start)].to_string(),
        close,
    )
}

fn redact_url_query(token: &str) -> String {
    let Some(question) = token.find('?') else {
        return token.to_string();
    };
    let (base, query) = token.split_at(question + 1);
    let rendered: Vec<String> = query
        .split('&')
        .map(|part| {
            if let Some(eq) = part.find('=') {
                if is_secret_key(&part[..eq]) {
                    return format!("{}=<redacted>", &part[..eq]);
                }
            }
            part.to_string()
        })
        .collect();
    format!("{base}{}", rendered.join("&"))
}

/// 审计/日志脱敏。token 间空白会被折叠（审计只需要语义，不需要原文排版）。
pub fn redact_secrets(text: &str) -> String {
    let text = redact_user_home(text);
    let mut out: Vec<String> = Vec::new();
    let mut redact_next = false;
    for raw in text.split_whitespace() {
        let (open, core, close) = split_wrapped(raw);
        if redact_next {
            if core.eq_ignore_ascii_case("bearer") {
                out.push(raw.to_string());
                continue;
            }
            out.push(format!("{open}<redacted>{close}"));
            redact_next = false;
            continue;
        }
        if core.is_empty() {
            out.push(raw.to_string());
            continue;
        }
        let lower = core.to_ascii_lowercase();
        if lower == "bearer" {
            out.push(raw.to_string());
            redact_next = true;
            continue;
        }
        if lower.starts_with("bearer:") || lower.starts_with("bearer=") {
            out.push(format!("{open}<redacted>{close}"));
            continue;
        }
        if lower.starts_with("sk-") && core.len() >= 8 {
            out.push(format!("{open}<redacted>{close}"));
            continue;
        }
        if is_jwt(&core) {
            out.push(format!("{open}<redacted>{close}"));
            continue;
        }
        let query_redacted = redact_url_query(&core);
        if query_redacted != core {
            out.push(format!("{open}{query_redacted}{close}"));
            continue;
        }
        if let Some(eq) = core.find('=') {
            if is_secret_key(&core[..eq]) {
                out.push(format!("{open}{}=<redacted>{close}", &core[..eq]));
                continue;
            }
        }
        if let Some(colon) = core.find(':') {
            if is_secret_key(&core[..colon]) {
                let value = core[colon + 1..].trim();
                if value.is_empty() {
                    out.push(format!("{open}{}:{close}", &core[..colon]));
                    redact_next = true;
                } else {
                    out.push(format!("{open}{}: <redacted>{close}", &core[..colon]));
                }
                continue;
            }
        }
        if lower.starts_with("--") {
            let flag = lower.trim_start_matches('-');
            if is_secret_key(flag) {
                out.push(raw.to_string());
                redact_next = true;
                continue;
            }
        }
        out.push(raw.to_string());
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
                } else if key == "path"
                    || key == "file_path"
                    || key == "filePath"
                    || key == "target"
                    || key == "paths"
                {
                    let placeholder = placeholder_path(&text, workspace, data_root);
                    paths.push(placeholder.clone());
                    parts.push(format!("{key}={placeholder}"));
                } else {
                    parts.push(format!("{key}={}", redact_secrets(&text)));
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
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// Raw paths supplement ACP locations for policy decisions; never use these as audit text.
pub fn raw_input_paths(raw: Option<&Value>) -> Vec<String> {
    let mut paths = Vec::new();
    if let Some(object) = raw.and_then(Value::as_object) {
        for key in ["path", "paths", "file_path", "filePath", "target", "destination", "source", "src", "dst", "old_path", "new_path"] {
            if let Some(value) = object.get(key) {
                match value {
                    Value::String(path) => paths.push(path.clone()),
                    Value::Array(items) => paths.extend(items.iter().map(|item| item.as_str().unwrap_or("").to_string())),
                    _ => paths.push(String::new()),
                }
            }
        }
    }
    paths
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


#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn redact_secrets_covers_quotes_flags_headers_and_urls() {
        for raw in [
            "\"sk-abc12345\"",
            "'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123456'",
            "--token abc12345",
            "--password=secret123",
            "--api-key key12345",
            "--secret s3cr3t",
            "Authorization: Bearer bearer12345",
            "Cookie: session=abc12345",
            "https://example.test/a?token=abc12345&x=1",
        ] {
            let redacted = redact_secrets(raw);
            assert!(
                !redacted.contains("sk-abc12345")
                    && !redacted.contains("eyJhbGci")
                    && !redacted.contains("abc12345")
                    && !redacted.contains("secret123")
                    && !redacted.contains("key12345")
                    && !redacted.contains("s3cr3t")
                    && !redacted.contains("bearer12345"),
                "{raw} 未完全脱敏：{redacted}"
            );
            assert!(redacted.contains("<redacted>"), "{raw} 缺少脱敏标记：{redacted}");
        }
    }

    #[test]
    fn user_home_is_redacted_in_title_and_args() {
        let title = sanitize_title(r"C:\Users\alice\.ssh\id_rsa");
        assert!(!title.contains("alice"), "{title}");
        assert!(title.contains("<user>"), "{title}");
        let env_title = sanitize_title(r"%USERPROFILE%\.ssh\id_rsa");
        assert!(!env_title.contains("%USERPROFILE%"), "{env_title}");

        let root = Path::new(r"C:\data");
        let workspace = Path::new(r"C:\data\doubao-chat");
        let (summary, paths, _) = args_summary(
            Some(&json!({
                "paths": r"C:\Users\alice\secret.txt",
                "command": "--token abc12345"
            })),
            workspace,
            root,
        );
        assert!(!summary.contains("alice"), "{summary}");
        assert!(!summary.contains("abc12345"), "{summary}");
        assert_eq!(paths.len(), 1, "字符串型 paths 也必须走占位：{paths:?}");
        assert!(!paths[0].contains("alice"), "{paths:?}");
    }
}
