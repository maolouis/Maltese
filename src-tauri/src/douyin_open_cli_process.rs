// douyin-open-cli 的进程调用与 JSON 解析。
//
// 单独成文件是为了让 `douyin_open_cli` 保持在可读的规模；这里不依赖 tauri，
// 单测可以直接调用。

use crate::douyin_open_cli::{DouyinError, DEFAULT_TIMEOUT, MAX_DETAIL_CHARS};
use serde_json::Value;
use std::{
    path::Path,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub struct CliProcessOutput {
    pub stdout: String,
    pub stderr: String,
    pub code: Option<i32>,
}

pub(crate) fn tail(text: &str, max: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max {
        return trimmed.to_string();
    }
    let skip = trimmed.chars().count() - max;
    trimmed.chars().skip(skip).collect()
}

pub fn run_cli_raw(
    exe: &Path,
    args: &[String],
    timeout: Duration,
) -> Result<CliProcessOutput, DouyinError> {
    let mut command = Command::new(exe);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);

    let mut child = command
        .spawn()
        .map_err(|error| DouyinError::new("CLI_FAILED", format!("无法启动抖音 CLI：{error}")))?;

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| DouyinError::new("CLI_FAILED", "无法读取抖音 CLI 的输出。"))?;
    let mut stderr_reader = child.stderr.take().map(|stream| {
        thread::spawn(move || {
            use std::io::Read;
            let mut buffer = String::new();
            let mut stream = stream;
            let _ = stream.read_to_string(&mut buffer);
            buffer
        })
    });
    let stdout_reader = thread::spawn(move || {
        use std::io::Read;
        let mut buffer = String::new();
        let mut stream = stdout;
        let _ = stream.read_to_string(&mut buffer);
        buffer
    });

    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let stdout = stdout_reader.join().unwrap_or_default();
                let stderr = stderr_reader
                    .take()
                    .map(|handle| handle.join().unwrap_or_default())
                    .unwrap_or_default();
                return Ok(CliProcessOutput {
                    stdout,
                    stderr,
                    code: status.code(),
                });
            }
            Ok(None) => {
                if started.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_reader.join();
                    if let Some(handle) = stderr_reader.take() {
                        let _ = handle.join();
                    }
                    return Err(DouyinError::new(
                        "CLI_TIMEOUT",
                        "抖音 CLI 在限定时间内没有返回，请稍后重试。",
                    ));
                }
                thread::sleep(Duration::from_millis(25));
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_reader.join();
                if let Some(handle) = stderr_reader.take() {
                    let _ = handle.join();
                }
                return Err(DouyinError::new(
                    "CLI_FAILED",
                    format!("等待抖音 CLI 退出时出错：{error}"),
                ));
            }
        }
    }
}

fn extract_json_slice(text: &str) -> Option<&str> {
    let start = text.find('{')?;
    let end = text.rfind('}')?;
    if end <= start {
        return None;
    }
    Some(&text[start..=end])
}

/// 从任意 CLI JSON 里尽最大努力找 `log_id`（字段名大小写/下划线不敏感），
/// 只在 `error` / `data` 分支里向下找；找不到返回 None。
pub(crate) fn find_log_id(value: &Value) -> Option<String> {
    fn scan(value: &Value) -> Option<String> {
        let object = value.as_object()?;
        for (key, item) in object {
            let normalized = key.to_ascii_lowercase().replace(['_', '-'], "");
            if normalized == "logid" {
                if let Some(found) = item
                    .as_str()
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
                {
                    return Some(found.to_string());
                }
                if let Some(found) = item.as_i64() {
                    return Some(found.to_string());
                }
            }
        }
        for key in ["error", "data"] {
            if let Some(found) = object.get(key).and_then(scan) {
                return Some(found);
            }
        }
        None
    }
    scan(value)
}

fn map_cli_error(raw_code: &str, raw_message: &str, log_id: Option<String>) -> DouyinError {
    let error = match raw_code {
        "AUTH_REQUIRED" => DouyinError::with_detail(
            "NOT_LOGGED_IN",
            "还没有登录抖音账号，请先扫码登录。",
            raw_code,
        ),
        "AUTH_PENDING" | "LOGIN_PENDING" => DouyinError::with_detail(
            "AUTH_PENDING",
            "扫码还没有完成，请先在抖音里确认授权。",
            raw_code,
        ),
        "AUTH_REFRESH_FAILED" => DouyinError::with_detail(
            "AUTH_REFRESH_FAILED",
            "登录凭据续期失败，请稍后重试；仍失败时再重新扫码。",
            raw_code,
        ),
        "INVALID_ARGUMENT" => DouyinError::with_detail(
            "INVALID_ARGUMENT",
            if raw_message.trim().is_empty() {
                "参数不合法。"
            } else {
                raw_message
            },
            raw_code,
        ),
        "REQUEST_TIMEOUT" | "REQUEST_CANCELED" | "NETWORK_ERROR" => DouyinError::with_detail(
            "CLI_FAILED",
            "抖音接口这次没有返回结果，请稍后重试。",
            raw_code,
        ),
        _ => DouyinError::with_detail(
            "CLI_FAILED",
            if raw_message.trim().is_empty() {
                "抖音 CLI 返回错误。".to_string()
            } else {
                raw_message.to_string()
            },
            raw_code,
        ),
    };
    error.with_raw_code(raw_code).with_log_id(log_id)
}

fn interpret_cli_value(value: Value) -> Result<Value, DouyinError> {
    if value.get("ok").and_then(Value::as_bool) == Some(false) {
        let error = value.get("error");
        let raw_code = error
            .and_then(|item| item.get("code"))
            .and_then(Value::as_str)
            .unwrap_or("CLI_FAILED");
        let raw_message = error
            .and_then(|item| item.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let log_id = find_log_id(&value);
        return Err(map_cli_error(raw_code, raw_message, log_id));
    }
    Ok(value)
}

/// 从 stdout 里提取 JSON 对象（不解释 ok/error 语义）。
/// 供能力探测与回复回执解析复用：探测 help 输出时不能把 `ok:false` 当成解析失败。
pub(crate) fn parse_json_payload(stdout: &str) -> Option<Value> {
    let stdout = stdout.trim().trim_start_matches('\u{feff}');
    serde_json::from_str::<Value>(stdout).ok().or_else(|| {
        extract_json_slice(stdout).and_then(|slice| serde_json::from_str::<Value>(slice).ok())
    })
}

/// 如果 CLI 返回了结构化业务错误（`{"ok":false,...}`），转成统一的 DouyinError。
/// 返回 `None` 表示不是业务错误；调用方据此区分「确定未发送」与「结果未知」。
pub(crate) fn cli_value_error(value: &Value) -> Option<DouyinError> {
    interpret_cli_value(value.clone()).err()
}

pub fn parse_cli_json(output: &CliProcessOutput) -> Result<Value, DouyinError> {
    let stdout = output.stdout.trim().trim_start_matches('\u{feff}');
    let parsed =
        serde_json::from_str::<Value>(stdout).or_else(|first| match extract_json_slice(stdout) {
            Some(slice) => serde_json::from_str::<Value>(slice),
            None => Err(first),
        });
    match parsed {
        Ok(value) => interpret_cli_value(value),
        Err(_) => {
            let stderr = tail(&output.stderr, MAX_DETAIL_CHARS);
            let message = if stderr.is_empty() {
                format!(
                    "抖音 CLI 没有返回可解析的结果（退出码 {:?}）。",
                    output.code
                )
            } else {
                format!(
                    "抖音 CLI 没有返回可解析的结果（退出码 {:?}）：{stderr}",
                    output.code
                )
            };
            Err(DouyinError::new("CLI_FAILED", message))
        }
    }
}

pub fn run_cli_json(exe: &Path, args: &[String]) -> Result<Value, DouyinError> {
    let output = run_cli_raw(exe, args, DEFAULT_TIMEOUT)?;
    if output.stdout.trim().is_empty() && !output.stderr.trim().is_empty() {
        return Err(DouyinError::new(
            "CLI_FAILED",
            format!(
                "抖音 CLI 没有返回结果：{}",
                tail(&output.stderr, MAX_DETAIL_CHARS)
            ),
        ));
    }
    parse_cli_json(&output)
}
