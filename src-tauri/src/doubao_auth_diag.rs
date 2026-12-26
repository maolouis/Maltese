//! 豆包 CLI 登录诊断的纯函数：安全存储检测、可复制修复命令、日志脱敏。
//!
//! 2.0.9.1 的边界：只检测固定路径、只生成命令给用户手动执行；
//! 不自动改 ACL、不执行 `doubao logout`、不把用户目录/ID/token 写进日志或 payload。

use std::path::PathBuf;

use crate::doubao_cli_status::CapturedOutput;

const LOGIN_DIR_NAMES: [&str; 2] = ["doubao-cli-pc-login", "doubao-cli-pc-login-display"];

fn login_root() -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA").map(|root| PathBuf::from(root).join("doubao_cli"))
}

/// 只 `exists()` 固定目录，不列内容、不接受前端传参。
pub(crate) fn login_dir_exists() -> bool {
    login_root()
        .map(|root| LOGIN_DIR_NAMES.iter().any(|name| root.join(name).exists()))
        .unwrap_or(false)
}

/// 用 `%LOCALAPPDATA%` 占位，避免把用户目录写进任何 payload；`/reset` 只恢复继承 ACL。
pub(crate) fn login_fix_command() -> String {
    let root = login_root();
    let mut commands = Vec::new();
    for name in LOGIN_DIR_NAMES {
        let exists = root
            .as_ref()
            .map(|path| path.join(name).exists())
            .unwrap_or(false);
        if exists {
            commands.push(format!(
                "icacls \"%LOCALAPPDATA%\\doubao_cli\\{name}\" /reset /T /C"
            ));
        }
    }
    if commands.is_empty() {
        "icacls \"%LOCALAPPDATA%\\doubao_cli\" /reset /T /C".to_string()
    } else {
        commands.join(" && ")
    }
}

/// 第一个已知错误 token；中文文案按同一语义归一，供日志排查。
pub(crate) fn auth_error_token(outcome: &CapturedOutput) -> String {
    if outcome.timed_out {
        return "timed_out".to_string();
    }
    let combined = outcome.combined();
    let lower = combined.to_ascii_lowercase();
    for token in [
        "enterprise_required",
        "auth_unavailable",
        "login_required",
        "host_unavailable",
        "not_configured",
        "invalid_arguments",
        "conflict",
        "internal_error",
    ] {
        if lower.contains(token) {
            return token.to_string();
        }
    }
    if combined.contains("企业账号") || combined.contains("团队账号") {
        return "enterprise_required".to_string();
    }
    if combined.contains("安全存储") || combined.contains("无法访问登录数据") {
        return "auth_unavailable".to_string();
    }
    if combined.contains("未登录") || combined.contains("请先登录") {
        return "login_required".to_string();
    }
    "none".to_string()
}

/// 脱敏一行 stderr：去掉用户目录、SID、Bearer、token/用户 ID/设备 ID 与超长数字。
pub(crate) fn stderr_first_line_redacted(outcome: &CapturedOutput) -> String {
    outcome
        .stderr
        .lines()
        .find(|line| !line.trim().is_empty())
        .map(redact_diag_text)
        .unwrap_or_default()
}

pub(crate) fn redact_diag_text(raw: &str) -> String {
    let line = raw.lines().find(|line| !line.trim().is_empty()).unwrap_or("");
    let mut text = replace_long_digits(&replace_key_values(&redact_bearer(&replace_sids(
        &replace_user_paths(line.trim()),
    ))));
    let max = 160;
    if text.chars().count() > max {
        text = text.chars().take(max - 1).collect::<String>() + "…";
    }
    text
}

/// `C:\Users\<name>\...` → `C:\Users\<user>\...`（大小写不敏感，保留盘符）。
fn replace_user_paths(text: &str) -> String {
    let lower = text.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0usize;
    while let Some(offset) = lower[cursor..].find(":\\users\\") {
        let colon = cursor + offset;
        let user_start = colon + ":\\users\\".len();
        out.push_str(&text[cursor..colon]);
        out.push_str(":\\Users\\<user>");
        let bytes = text.as_bytes();
        let mut end = user_start;
        while end < bytes.len()
            && !matches!(
                bytes[end],
                b'\\' | b'/' | b' ' | b'\t' | b'"' | b'\'' | b'\r' | b'\n'
            )
        {
            end += 1;
        }
        cursor = end;
    }
    out.push_str(&text[cursor..]);
    out
}

/// 状态 payload 展示用：把 `C:\Users\<真实用户名>` 换成 `<user>`，不暴露本机账户。
pub(crate) fn redact_user_path(text: &str) -> String {
    replace_user_paths(text)
}

/// `S-1-5-21-...` → `<sid>`。
fn replace_sids(text: &str) -> String {
    let lower = text.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0usize;
    while let Some(offset) = lower[cursor..].find("s-1-5-21-") {
        let start = cursor + offset;
        out.push_str(&text[cursor..start]);
        out.push_str("<sid>");
        let bytes = text.as_bytes();
        let mut end = start + "s-1-5-21-".len();
        while end < bytes.len() && (bytes[end].is_ascii_digit() || bytes[end] == b'-') {
            end += 1;
        }
        cursor = end;
    }
    out.push_str(&text[cursor..]);
    out
}

/// `Bearer abc...` → `Bearer <redacted>`。
fn redact_bearer(text: &str) -> String {
    let lower = text.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0usize;
    while let Some(offset) = lower[cursor..].find("bearer ") {
        let start = cursor + offset;
        let value_start = start + "bearer ".len();
        out.push_str(&text[cursor..value_start]);
        out.push_str("<redacted>");
        let bytes = text.as_bytes();
        let mut end = value_start;
        while end < bytes.len()
            && !matches!(
                bytes[end],
                b' ' | b'\t' | b',' | b';' | b'"' | b'\'' | b'}' | b']' | b'\r' | b'\n'
            )
        {
            end += 1;
        }
        cursor = end;
    }
    out.push_str(&text[cursor..]);
    out
}

/// `token=...` / `user_id: ...` / `设备 ID=...` → 值替换为 `<redacted>`。
fn replace_key_values(text: &str) -> String {
    const KEYS: [&str; 8] = [
        "user_id",
        "userid",
        "device_id",
        "deviceid",
        "用户 id",
        "设备 id",
        "用户id",
        "token",
    ];
    let mut result = text.to_string();
    for key in KEYS {
        result = redact_one_key(&result, key);
    }
    result
}

fn redact_one_key(text: &str, key: &str) -> String {
    let lower = text.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0usize;
    let bytes = text.as_bytes();
    while let Some(offset) = lower[cursor..].find(key) {
        let start = cursor + offset;
        let key_end = start + key.len();
        let mut sep = key_end;
        while sep < bytes.len() && matches!(bytes[sep], b' ' | b'\t' | b'"' | b'\'') {
            sep += 1;
        }
        if sep >= bytes.len() || !(bytes[sep] == b':' || bytes[sep] == b'=') {
            out.push_str(&text[cursor..key_end]);
            cursor = key_end;
            continue;
        }
        let mut value_start = sep + 1;
        while value_start < bytes.len()
            && matches!(bytes[value_start], b' ' | b'\t' | b'"' | b'\'')
        {
            value_start += 1;
        }
        let mut value_end = value_start;
        while value_end < bytes.len()
            && !matches!(
                bytes[value_end],
                b' ' | b'\t' | b',' | b';' | b'"' | b'\'' | b'}' | b']' | b'\r' | b'\n'
            )
        {
            value_end += 1;
        }
        out.push_str(&text[cursor..start]);
        out.push_str(key);
        out.push_str(&text[key_end..value_start]);
        out.push_str("<redacted>");
        cursor = value_end;
    }
    out.push_str(&text[cursor..]);
    out
}

/// 16 位以上的纯数字（用户 ID/设备 ID）→ `<id>`；版本号与时间戳不受影响。
fn replace_long_digits(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0usize;
    let mut index = 0usize;
    while index < bytes.len() {
        if bytes[index].is_ascii_digit() {
            let start = index;
            while index < bytes.len() && bytes[index].is_ascii_digit() {
                index += 1;
            }
            if index - start >= 16 {
                out.push_str(&text[cursor..start]);
                out.push_str("<id>");
                cursor = index;
            }
        } else {
            index += 1;
        }
    }
    out.push_str(&text[cursor..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn outcome(stdout: &str, stderr: &str, code: Option<i32>) -> CapturedOutput {
        CapturedOutput {
            stdout: stdout.into(),
            stderr: stderr.into(),
            code,
            timed_out: false,
        }
    }

    #[test]
    fn auth_error_token_normalizes_known_reasons() {
        assert_eq!(
            auth_error_token(&outcome("enterprise_required: 企业账号", "", Some(4))),
            "enterprise_required"
        );
        assert_eq!(
            auth_error_token(&outcome("auth_unavailable: 安全存储", "", Some(1))),
            "auth_unavailable"
        );
        assert_eq!(auth_error_token(&outcome("登录成功", "", Some(0))), "none");
        let mut timed_out = outcome("", "", None);
        timed_out.timed_out = true;
        assert_eq!(auth_error_token(&timed_out), "timed_out");
    }

    #[test]
    fn stderr_redaction_removes_user_paths_sids_tokens_and_ids() {
        let raw = r#"failed for C:\Users\alice\AppData\Local\doubao_cli sid S-1-5-21-1004-2005-3006-4007 Bearer abc.def token=secret user_id: 123456789012345678 bare 987654321098765432"#;
        let redacted = redact_diag_text(raw);
        assert!(redacted.contains("C:\\Users\\<user>"));
        assert!(!redacted.contains("alice"));
        assert!(!redacted.contains("S-1-5-21"));
        assert!(!redacted.contains("Bearer abc.def"));
        assert!(!redacted.contains("secret"));
        assert!(!redacted.contains("123456789012345678"));
        assert!(!redacted.contains("987654321098765432"));
        assert!(redacted.contains("<sid>"));
        assert!(redacted.contains("<redacted>"));
        assert!(redacted.contains("<id>"));
    }

    #[test]
    fn login_fix_command_uses_env_placeholder_and_fixed_paths() {
        let command = login_fix_command();
        assert!(command.starts_with("icacls \"%LOCALAPPDATA%\\doubao_cli"));
        assert!(!command.contains("C:\\Users"));
        assert!(!command.contains("doubao logout"));
    }

    #[test]
    fn payload_path_redacts_real_user_directory() {
        let redacted = redact_user_path(r"C:\Users\alice\AppData\Local\doubao_cli\doubao.exe");
        assert_eq!(
            redacted,
            r"C:\Users\<user>\AppData\Local\doubao_cli\doubao.exe"
        );
        assert!(!redacted.contains("alice"));
    }

    /// 真实 Windows 进程：cmd /C + CREATE_NEW_CONSOLE 必须把 stub 的 exit 4 透传回来。
    /// 这条用例专门防止退回 `start "" /WAIT`（外层 cmd 恒返回 0，5 秒早退永远触发不了）。
    /// 注意：该用例会以 CREATE_NEW_CONSOLE 弹出真实可见的控制台/Windows Terminal 窗口，
    /// 默认在无交互测试运行下跳过；需在专用桌面环境设置 `T71_ENABLE_DESKTOP_TESTS=1` 运行。
    #[test]
    #[cfg(windows)]
    fn cmd_console_propagates_real_cli_exit_code_and_triggers_early_exit() {
        if std::env::var("T71_ENABLE_DESKTOP_TESTS").ok().as_deref() != Some("1") {
            eprintln!(
                "[SKIP] doubao_auth_diag::tests::cmd_console_propagates_real_cli_exit_code_and_triggers_early_exit: interactive console window test (CREATE_NEW_CONSOLE) requires T71_ENABLE_DESKTOP_TESTS=1"
            );
            return;
        }
        use std::fs;
        use std::time::{Duration, Instant};

        use crate::doubao_cli_status::{
            early_login_exit_code, spawn_login_console_for_test,
        };

        let dir = std::env::temp_dir().join(format!("doubao-login-exit-{}", std::process::id()));
        fs::create_dir_all(&dir).expect("create stub dir");
        let stub = dir.join("login stub 4.cmd");
        fs::write(
            &stub,
            "@echo off\r\nping -n 2 127.0.0.1 >nul\r\nexit /b 4\r\n",
        )
        .expect("write stub");

        let started = Instant::now();
        let (mut child, method) = spawn_login_console_for_test(&stub).expect("spawn login stub");
        let status = child.wait().expect("wait login stub");
        let elapsed = started.elapsed();
        assert_eq!(method, "cmd-console");
        assert_eq!(
            status.code(),
            Some(4),
            "cmd.exe 必须透传子进程退出码，不能恒为 0"
        );
        assert_eq!(
            early_login_exit_code(elapsed, status.code().unwrap()),
            Some(4),
            "1 秒内 exit 4 必须触发 5 秒早退"
        );
        assert!(elapsed < Duration::from_secs(5));
        let _ = fs::remove_dir_all(&dir);
    }
}
