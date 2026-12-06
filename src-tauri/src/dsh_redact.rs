//! T-19-S2：DSH 诊断脱敏。日志与自检摘要都只经过这里，保证本机绝对路径、
//! token / API key / JWT 不落盘，也不把项目名带进日志。

use std::path::Path;

const MAX_SUMMARY_LINES: usize = 4;
pub(crate) const MAX_LINE_CHARS: usize = 200;

/// 把 stderr 压成最多 4 行脱敏摘要。
pub(crate) fn stderr_lines(stderr: &str, root: &Path) -> Vec<String> {
    stderr_lines_for(stderr, root, None)
}

/// 同上，并额外擦除 stderr 里意外回显的 prompt（只替换、不记录）。
pub(crate) fn stderr_lines_for(stderr: &str, root: &Path, prompt: Option<&str>) -> Vec<String> {
    let prompt = prompt
        .map(str::trim)
        .filter(|value| value.chars().count() >= 4);
    stderr
        .lines()
        .filter(|line| !line.trim().is_empty())
        .take(MAX_SUMMARY_LINES)
        .map(|line| {
            let redacted = match prompt {
                Some(prompt) => redact_prompt(line, prompt),
                None => line.to_string(),
            };
            sanitize_line(&redacted, root)
        })
        .collect()
}

/// 多行 prompt 可能被 CLI 单行回显；整段、空格版和每一个足够长的分行都要擦。
fn redact_prompt(line: &str, prompt: &str) -> String {
    let mut text = line.replace(prompt, "<prompt>");
    let flat = prompt.replace(['\r', '\n'], " ");
    if flat != prompt {
        text = text.replace(&flat, "<prompt>");
    }
    for part in prompt
        .lines()
        .map(str::trim)
        .filter(|part| part.chars().count() >= 8)
    {
        text = text.replace(part, "<prompt>");
    }
    text
}

/// 单行脱敏：去控制字符、任意本机绝对路径换占位、密钥打码、截断到 200 字。
pub(crate) fn sanitize_line(raw: &str, root: &Path) -> String {
    let mut text: String = raw
        .replace(['\r', '\n'], " ")
        .chars()
        .filter(|ch| !ch.is_control())
        .collect();
    // 先替换已知根目录，再交给通用绝对路径扫描兜底（E:\dsh、E:\Maltese 等）。
    for form in path_forms(root) {
        if !form.is_empty() {
            text = text.replace(&form, "<data>");
        }
    }
    for (name, placeholder) in [
        ("USERPROFILE", "<home>"),
        ("LOCALAPPDATA", "<appdata>"),
        ("APPDATA", "<appdata>"),
        ("TEMP", "<temp>"),
        ("TMP", "<temp>"),
        ("ProgramFiles(x86)", "<program-files>"),
        ("ProgramFiles", "<program-files>"),
        ("ProgramData", "<programdata>"),
        ("SystemRoot", "<windows>"),
        ("windir", "<windows>"),
    ] {
        if let Ok(value) = std::env::var(name) {
            for form in path_forms(Path::new(&value)) {
                if !form.is_empty() {
                    text = text.replace(&form, placeholder);
                }
            }
        }
    }
    for (name, placeholder) in [
        ("%USERPROFILE%", "<home>"),
        ("%LOCALAPPDATA%", "<appdata>"),
        ("%APPDATA%", "<appdata>"),
        ("%TEMP%", "<temp>"),
        ("%TMP%", "<temp>"),
    ] {
        text = replace_ci(&text, name, placeholder);
    }
    text = mask_windows_paths(&text);
    text = mask_secrets(&text);
    let count = text.chars().count();
    if count > MAX_LINE_CHARS {
        text = text.chars().take(MAX_LINE_CHARS).collect::<String>() + "…";
    }
    text
}

fn path_forms(root: &Path) -> Vec<String> {
    let native = root.display().to_string();
    let slashed = native.replace('\\', "/");
    let doubled = native.replace('\\', "\\\\");
    let mut forms = vec![native];
    if !slashed.is_empty() {
        forms.push(slashed);
    }
    if !doubled.is_empty() {
        forms.push(doubled);
    }
    forms
}

pub(crate) fn replace_ci(text: &str, needle: &str, replacement: &str) -> String {
    if needle.is_empty() {
        return text.to_string();
    }
    let lower = text.to_ascii_lowercase();
    let target = needle.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;
    while let Some(offset) = lower[cursor..].find(&target) {
        let position = cursor + offset;
        out.push_str(&text[cursor..position]);
        out.push_str(replacement);
        cursor = position + needle.len();
    }
    out.push_str(&text[cursor..]);
    out
}

/// 兜底扫描任何 Windows 绝对路径（盘符或 UNC），路径整体换成 `<path>`。
/// 已知根目录已经换成 `<data>` / `<home>` 等占位，这里主要挡自定义安装目录与项目目录。
fn mask_windows_paths(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;
    let mut index = 0;
    while index < text.len() {
        let rest = &text[index..];
        let bytes = rest.as_bytes();
        let before_ok = index == 0
            || !text[..index]
                .chars()
                .next_back()
                .is_some_and(|ch| ch.is_ascii_alphanumeric() || ch == '_');
        let drive = before_ok
            && bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/');
        let unc = bytes.len() >= 3
            && bytes[0] == b'\\'
            && bytes[1] == b'\\'
            && !bytes[2].is_ascii_whitespace()
            && rest[2..].contains('\\');
        if drive || unc {
            let end = path_end(text, index);
            if end > index {
                out.push_str(&text[cursor..index]);
                out.push_str("<path>");
                cursor = end;
                index = end;
                continue;
            }
        }
        let ch = rest.chars().next().unwrap_or(' ');
        index += ch.len_utf8();
    }
    out.push_str(&text[cursor..]);
    out
}

fn path_delimiter(ch: char) -> bool {
    matches!(ch, '\r' | '\n' | '"' | '\'' | '<' | '>' | '|' | ',' | ';')
}

fn path_end(text: &str, start: usize) -> usize {
    let mut index = start;
    while index < text.len() {
        let ch = text[index..].chars().next().unwrap_or(' ');
        if path_delimiter(ch) {
            break;
        }
        if ch.is_whitespace() {
            // 路径可能含空格（Program Files 等）：下一个词带分隔符才继续吞。
            let mut next = index;
            while next < text.len() {
                let candidate = text[next..].chars().next().unwrap_or(' ');
                if !candidate.is_whitespace() {
                    break;
                }
                next += candidate.len_utf8();
            }
            let mut token_end = next;
            while token_end < text.len() {
                let candidate = text[token_end..].chars().next().unwrap_or(' ');
                if candidate.is_whitespace() || path_delimiter(candidate) {
                    break;
                }
                token_end += candidate.len_utf8();
            }
            let token = &text[next..token_end];
            if token.contains('\\') || token.contains('/') {
                index = token_end;
                continue;
            }
            break;
        }
        index += ch.len_utf8();
    }
    index
}

/// 打码 `sk-`、Bearer/Basic token、JWT 以及任意 key=value / key: value 形式的凭据。
fn mask_secrets(text: &str) -> String {
    let text = mask_runs_after(text, "sk-", "sk-***");
    let text = mask_bearer(&text);
    let text = mask_jwts(&text);
    mask_assignments(&text)
}

fn mask_bearer(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let lower = text.to_ascii_lowercase();
    let mut cursor = 0;
    let mut search = 0;
    while let Some(offset) = lower[search..].find("bearer") {
        let position = search + offset;
        let before_ok = position == 0
            || !text[..position]
                .chars()
                .next_back()
                .is_some_and(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-');
        let after_key = position + "bearer".len();
        let rest = &text[after_key..];
        let spaces = rest.len() - rest.trim_start().len();
        if !before_ok || spaces == 0 {
            search = after_key;
            continue;
        }
        let token_start = after_key + spaces;
        let token_end = token_end(text, token_start);
        if token_end == token_start {
            search = token_start;
            continue;
        }
        out.push_str(&text[cursor..token_start]);
        out.push_str("<redacted-token>");
        cursor = token_end;
        search = token_end;
    }
    out.push_str(&text[cursor..]);
    out
}

fn token_end(text: &str, start: usize) -> usize {
    let mut index = start;
    while index < text.len() {
        let ch = text[index..].chars().next().unwrap_or(' ');
        if !(ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-' | '~' | '+' | '/' | '=')) {
            break;
        }
        index += ch.len_utf8();
    }
    index
}

fn mask_jwts(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;
    let mut index = 0;
    while index < text.len() {
        let ch = text[index..].chars().next().unwrap_or(' ');
        if !(ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-')) {
            index += ch.len_utf8();
            continue;
        }
        let start = index;
        let mut end = index;
        while end < text.len() {
            let candidate = text[end..].chars().next().unwrap_or(' ');
            if candidate.is_ascii_alphanumeric() || matches!(candidate, '.' | '_' | '-') {
                end += candidate.len_utf8();
            } else {
                break;
            }
        }
        let token = &text[start..end];
        if looks_like_jwt(token) {
            out.push_str(&text[cursor..start]);
            out.push_str("<redacted-token>");
            cursor = end;
        }
        index = end;
    }
    out.push_str(&text[cursor..]);
    out
}

fn looks_like_jwt(token: &str) -> bool {
    if token.starts_with("eyJ") && token.contains('.') {
        return true;
    }
    let parts = token.split('.').collect::<Vec<_>>();
    parts.len() >= 3
        && token.len() >= 20
        && parts.iter().all(|part| part.len() >= 4 && !part.is_empty())
}

const SECRET_KEYS: &[&str] = &[
    "deepseek_api_key",
    "client_secret",
    "proxy_authorization",
    "authorization",
    "access_token",
    "refresh_token",
    "auth_token",
    "id_token",
    "api_key",
    "api-key",
    "apikey",
    "password",
    "passwd",
    "secret",
    "token",
];

fn mask_assignments(text: &str) -> String {
    let mut current = text.to_string();
    for key in SECRET_KEYS {
        current = mask_key_value(&current, key);
    }
    current
}

/// 把 `token=abc`、`"apiKey": "..."`、`Authorization: Bearer ...` 的值统一打码。
fn mask_key_value(text: &str, key: &str) -> String {
    let lower = text.to_ascii_lowercase();
    let target = key.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;
    let mut search = 0;
    while let Some(offset) = lower[search..].find(&target) {
        let position = search + offset;
        let before_ok = position == 0
            || !text[..position]
                .chars()
                .next_back()
                .is_some_and(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-');
        if !before_ok {
            search = position + target.len();
            continue;
        }
        let mut after = position + target.len();
        // JSON 键名后面可能先有一个引号：`"apiKey": "..."`。
        let mut probe = after;
        while probe < text.len() {
            let ch = text[probe..].chars().next().unwrap_or(' ');
            if ch.is_whitespace() {
                probe += ch.len_utf8();
            } else {
                break;
            }
        }
        if probe < text.len() {
            let ch = text[probe..].chars().next().unwrap_or(' ');
            if ch == '"' || ch == '\'' {
                probe += ch.len_utf8();
                while probe < text.len() {
                    let space = text[probe..].chars().next().unwrap_or(' ');
                    if space.is_whitespace() {
                        probe += space.len_utf8();
                    } else {
                        break;
                    }
                }
            }
        }
        let separator = text[probe..].chars().next().unwrap_or(' ');
        if separator != ':' && separator != '=' {
            search = after;
            continue;
        }
        after = probe + separator.len_utf8();
        while after < text.len() {
            let ch = text[after..].chars().next().unwrap_or(' ');
            if ch.is_whitespace() {
                after += ch.len_utf8();
            } else {
                break;
            }
        }
        let quote = text[after..]
            .chars()
            .next()
            .filter(|ch| *ch == '"' || *ch == '\'');
        let value_start = match quote {
            Some(ch) => after + ch.len_utf8(),
            None => after,
        };
        if value_start >= text.len() {
            search = after;
            continue;
        }
        let value_end = if let Some(ch) = quote {
            text[value_start..]
                .find(ch)
                .map(|relative| value_start + relative)
                .unwrap_or_else(|| value_delimiter_end(text, value_start))
        } else {
            value_delimiter_end(text, value_start)
        };
        if value_end <= value_start {
            search = value_start;
            continue;
        }
        out.push_str(&text[cursor..value_start]);
        out.push_str("<redacted>");
        cursor = value_end;
        if let Some(ch) = quote {
            if text[value_end..].starts_with(ch) {
                cursor += ch.len_utf8();
            }
        }
        search = cursor;
    }
    out.push_str(&text[cursor..]);
    out
}

fn value_delimiter_end(text: &str, start: usize) -> usize {
    // Bearer/Basic 后面还有一个空格，不能只打掉 scheme。
    let rest = &text[start..];
    let lower = rest.to_ascii_lowercase();
    let mut index = start;
    if lower.starts_with("bearer ") || lower.starts_with("basic ") {
        index += 7;
        while index < text.len() {
            let ch = text[index..].chars().next().unwrap_or(' ');
            if ch.is_whitespace() {
                index += ch.len_utf8();
            } else {
                break;
            }
        }
        let end = token_end(text, index);
        if end > index {
            return end;
        }
        // token 被前面步骤打成 `***` 之类时，仍要吞到分隔符，不能只打掉 `Bearer`。
    }
    while index < text.len() {
        let ch = text[index..].chars().next().unwrap_or(' ');
        if ch.is_whitespace() || matches!(ch, ',' | ';' | '&' | '}' | ']' | ')' | '"' | '\'' | '`')
        {
            break;
        }
        index += ch.len_utf8();
    }
    index
}

fn mask_runs_after(text: &str, marker: &str, replacement: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(position) = rest.find(marker) {
        out.push_str(&rest[..position]);
        out.push_str(replacement);
        let after = &rest[position + marker.len()..];
        let keep = after
            .find(|ch: char| !(ch.is_ascii_alphanumeric() || ch == '-' || ch == '_'))
            .unwrap_or(after.len());
        rest = &after[keep..];
    }
    out.push_str(rest);
    out
}
