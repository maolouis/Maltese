//! T-70 路线 A：Windows 桌面聊天桥（`/v1/chat-relay/poll` → 本机模型 → `/v1/chat-relay/replies`）。
//!
//! 零持久化红线：
//! - 聊天正文、回复正文、模型返回内容**绝不写 SQLite、绝不写 localStorage、绝不写日志**；
//!   错误只记静态错误码（如 `CHAT_TIMEOUT` / `NEEDS_LOGIN`），绝不包含 URL、request_id 或正文。
//! - 模型接口配置（含 API Key）仅驻留本进程内存 `Mutex`（由前端启动时从本机模型设置读取后通过命令注入），
//!   桥开关布尔值只把 `"0"/"1"` 存进 `todo_sync` 元数据 DB（不存任何聊天内容）。
//! - 会话鉴权复用 `todo_sync::authorized_sync_request`（独立设备会话 + 单飞 refresh + keyring token）。
//! - 轮询失败指数退避：5s → 15s → 30s → 60s 封顶，成功一次即复位；NEEDS_LOGIN 时按 60s 退避等待重新登录。
//! - 收到消息先检查 `expires_at_ms`（创建起 60s 生命周期）避免对已过期消息做无谓生成；回复正文过滤控制字符并
//!   截断到 ≤6000 UTF-8B（既满足服务端 8192B 正文上限，又确保 JSON 转义后包体 ≤16384B 代理与服务端硬上限）。

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter};

use crate::todo_sync::{authorized_sync_request, now_ms};

pub(crate) const CHAT_REPLY_MAX_BYTES: usize = 6_000;
const POLL_BATCH_LIMIT: u8 = 5;

#[derive(Clone)]
struct ModelConfig {
    base_url: String,
    model: String,
    api_key: Option<String>,
    character: String,
}

struct ChatRelayRuntime {
    enabled: bool,
    model: Option<ModelConfig>,
    consecutive_errors: u32,
    next_poll_at_ms: i64,
    in_flight: bool,
    last_poll_at_ms: i64,
    last_error_code: String,
}

fn runtime() -> &'static Mutex<ChatRelayRuntime> {
    static RT: OnceLock<Mutex<ChatRelayRuntime>> = OnceLock::new();
    RT.get_or_init(|| {
        Mutex::new(ChatRelayRuntime {
            enabled: false,
            model: None,
            consecutive_errors: 0,
            next_poll_at_ms: 0,
            in_flight: false,
            last_poll_at_ms: 0,
            last_error_code: String::new(),
        })
    })
}

/// 指数退避序列（failures 为已发生的连续失败次数，0 表示首次失败后等待 5s）：
/// 5s → 15s → 30s → 60s（封顶）。
pub(crate) fn backoff_delay_ms(failures: u32) -> u64 {
    match failures {
        0 => 5_000,
        1 => 15_000,
        2 => 30_000,
        _ => 60_000,
    }
}

fn is_forbidden_chat_control(c: char) -> bool {
    matches!(
        c,
        '\u{0000}'..='\u{0008}'
            | '\u{000b}'
            | '\u{000c}'
            | '\u{000e}'..='\u{001f}'
            | '\u{007f}'..='\u{009f}'
    )
}

/// 清理回复文本：去除服务端禁止的控制字符、UTF-8 安全截断到 ≤6000B、去首尾空白。
/// 返回空串表示没有可发送的正文（调用方跳过发送，不硬编码兜底话术）。
pub(crate) fn sanitize_reply_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(CHAT_REPLY_MAX_BYTES));
    for c in raw.chars() {
        if is_forbidden_chat_control(c) {
            continue;
        }
        if out.len() + c.len_utf8() > CHAT_REPLY_MAX_BYTES {
            break;
        }
        out.push(c);
    }
    let trimmed = out.trim().to_string();
    // 极端情况下 trim 后若仍超字节（不会，trim 只减不增）兜底截断。
    if trimmed.len() > CHAT_REPLY_MAX_BYTES {
        let mut end = CHAT_REPLY_MAX_BYTES;
        while !trimmed.is_char_boundary(end) {
            end -= 1;
        }
        trimmed[..end].to_string()
    } else {
        trimmed
    }
}

#[derive(Debug, Deserialize)]
struct PollMessage {
    request_id: String,
    text: String,
    #[allow(dead_code)]
    #[serde(default)]
    expires_at_ms: i64,
}

fn is_valid_uuid(raw: &str) -> bool {
    raw.len() == 36
        && raw.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

fn parse_poll_messages(body: &str) -> Vec<PollMessage> {
    let Ok(value) = serde_json::from_str::<Value>(body) else {
        return Vec::new();
    };
    value
        .get("messages")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|m| serde_json::from_value::<PollMessage>(m.clone()).ok())
                .filter(|m| {
                    is_valid_uuid(&m.request_id)
                        && !m.text.trim().is_empty()
                        && m.text.len() <= 8192
                })
                .take(POLL_BATCH_LIMIT as usize)
                .collect()
        })
        .unwrap_or_default()
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatRelayStatus {
    pub enabled: bool,
    pub configured: bool,
    pub model_name: String,
    pub character: String,
    pub in_flight: bool,
    pub last_poll_at_ms: i64,
    pub last_error_code: String,
    pub consecutive_errors: u32,
}

fn snapshot_status() -> ChatRelayStatus {
    let rt = runtime().lock().unwrap_or_else(|e| e.into_inner());
    let (configured, model_name, character) = rt
        .model
        .as_ref()
        .map(|m| (!m.base_url.trim().is_empty() && !m.model.trim().is_empty(), m.model.clone(), m.character.clone()))
        .unwrap_or((false, String::new(), "xiaojimao".to_string()));
    ChatRelayStatus {
        enabled: rt.enabled,
        configured,
        model_name,
        character,
        in_flight: rt.in_flight,
        last_poll_at_ms: rt.last_poll_at_ms,
        last_error_code: rt.last_error_code.clone(),
        consecutive_errors: rt.consecutive_errors,
    }
}

fn emit_status(app: &AppHandle) {
    // 状态事件只含布尔/计数/静态码/模型名，绝不包含聊天正文。
    let _ = app.emit("chat-relay-status", snapshot_status());
}

#[tauri::command]
pub fn chat_relay_status() -> ChatRelayStatus {
    snapshot_status()
}

#[tauri::command]
pub fn chat_relay_set_enabled(enabled: bool, app: AppHandle) -> Result<ChatRelayStatus, String> {
    {
        let mut rt = runtime().lock().unwrap_or_else(|e| e.into_inner());
        rt.enabled = enabled;
        rt.next_poll_at_ms = 0;
        if enabled {
            rt.consecutive_errors = 0;
            rt.last_error_code.clear();
        }
    }
    // 只持久化开关布尔值，绝不持久化模型 Key 或任何聊天正文。
    if let Ok(store) = crate::todo_sync::MetaStore::open_at(
        &crate::paths::legacy_root().join("todo-sync").join("sync-meta.sqlite"),
    ) {
        let _ = store.set_meta("chat_relay_enabled", if enabled { "1" } else { "0" });
    }
    emit_status(&app);
    Ok(snapshot_status())
}

#[tauri::command]
pub fn chat_relay_configure_model(
    base_url: String,
    model: String,
    api_key: Option<String>,
    character: String,
    app: AppHandle,
) -> Result<ChatRelayStatus, String> {
    let base_url = base_url.trim().to_string();
    let model = model.trim().to_string();
    if base_url.len() > 512 || model.len() > 200 {
        return Err("MODEL_CONFIG_TOO_LONG".to_string());
    }
    if let Some(k) = api_key.as_deref() {
        if k.len() > 512 {
            return Err("MODEL_KEY_TOO_LONG".to_string());
        }
    }
    let clean_character = if !character.is_empty()
        && character.len() <= 32
        && character
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        character
    } else {
        "xiaojimao".to_string()
    };
    {
        let mut rt = runtime().lock().unwrap_or_else(|e| e.into_inner());
        rt.model = Some(ModelConfig {
            base_url,
            model,
            api_key: api_key.map(|k| k.trim().to_string()).filter(|k| !k.is_empty()),
            character: clean_character,
        });
        rt.next_poll_at_ms = 0;
    }
    emit_status(&app);
    Ok(snapshot_status())
}

/// 应用启动时从 meta DB 恢复开关布尔状态，并启动轮询后台任务（正文绝不落盘）。
pub fn init(app: &AppHandle) {
    if let Ok(store) = crate::todo_sync::MetaStore::open_at(
        &crate::paths::legacy_root().join("todo-sync").join("sync-meta.sqlite"),
    ) {
        if store.get_meta("chat_relay_enabled").as_deref() == Some("1") {
            if let Ok(mut rt) = runtime().lock() {
                rt.enabled = true;
            }
        }
    }
    start_chat_relay_loop(app.clone());
}

async fn process_one_poll(app: &AppHandle) -> (bool, u64) {
    // 返回 (是否成功, 下次轮询等待毫秒数)。
    {
        let mut rt = runtime().lock().unwrap_or_else(|e| e.into_inner());
        rt.in_flight = true;
        rt.last_poll_at_ms = now_ms();
    }
    emit_status(app);

    let result = authorized_sync_request(
        "POST",
        "/v1/chat-relay/poll",
        Some(&json!({ "limit": POLL_BATCH_LIMIT }).to_string()),
        Some(app),
    )
    .await;

    match result {
        Err(code) => match code.as_str() {
            "NEEDS_LOGIN" => {
                set_error_state(app, "NEEDS_LOGIN", 60_000, false);
                (false, 60_000)
            }
            "RATE_LIMITED" | "COOLDOWN" => {
                set_error_state(app, "RATE_LIMITED", 30_000, true);
                (false, 30_000)
            }
            _ => {
                let delay = {
                    let mut rt = runtime().lock().unwrap_or_else(|e| e.into_inner());
                    let delay = backoff_delay_ms(rt.consecutive_errors);
                    rt.in_flight = false;
                    rt.consecutive_errors = rt.consecutive_errors.saturating_add(1);
                    rt.last_error_code = "RELAY_NET".to_string();
                    rt.next_poll_at_ms = now_ms() + delay as i64;
                    delay
                };
                emit_status(app);
                (false, delay)
            }
        },
        Ok((status, body, retry_secs)) => match status {
            200 => {
                let mut messages = parse_poll_messages(&body);
                drop(body);
                let model_cfg = {
                    let rt = runtime().lock().unwrap_or_else(|e| e.into_inner());
                    rt.model.clone()
                };
                {
                    let mut rt = runtime().lock().unwrap_or_else(|e| e.into_inner());
                    rt.consecutive_errors = 0;
                    if rt.last_error_code != "MODEL_CONFIG_MISSING" {
                        rt.last_error_code.clear();
                    }
                }
                let count = messages.len();
                for msg in messages.drain(..) {
                    let PollMessage {
                        request_id,
                        text,
                        expires_at_ms,
                    } = msg;
                    if expires_at_ms > 0 && now_ms() >= expires_at_ms {
                        drop(text);
                        continue;
                    }
                    let Some(cfg) = model_cfg.as_ref() else {
                        drop(text);
                        break;
                    };
                    let generated = crate::local_chat::generate_chat_relay_reply(
                        &cfg.base_url,
                        &cfg.model,
                        cfg.api_key.as_deref(),
                        &text,
                        &cfg.character,
                    )
                    .await;
                    // 用户原文在生成完成后立即显式释放（仅内存驻留期间存在）。
                    drop(text);
                    match generated {
                        Ok(reply_text) => {
                            let clean = sanitize_reply_text(&reply_text);
                            drop(reply_text);
                            if !clean.is_empty() {
                                let payload = json!({ "request_id": request_id, "text": clean }).to_string();
                                drop(clean);
                                let _ = authorized_sync_request("POST", "/v1/chat-relay/replies", Some(&payload), Some(app)).await;
                                drop(payload);
                            }
                        }
                        Err(static_code) => set_error_state_only(static_code),
                    }
                }
                {
                    let mut rt = runtime().lock().unwrap_or_else(|e| e.into_inner());
                    rt.in_flight = false;
                }
                // 刚处理过消息则 1.5s 后马上拉下一批；空批则 4s 后轻量轮询（满足 30s 在线心跳窗口）。
                let wait: u64 = if count > 0 { 1_500 } else { 4_000 };
                {
                    let mut rt = runtime().lock().unwrap_or_else(|e| e.into_inner());
                    rt.next_poll_at_ms = now_ms() + wait as i64;
                }
                emit_status(app);
                (true, wait)
            }
            429 => {
                let secs_ms = retry_secs.unwrap_or(30).clamp(5, 3600) * 1000;
                set_error_state(app, "RATE_LIMITED", secs_ms, true);
                (false, secs_ms)
            }
            503 => {
                set_error_state(app, "RELAY_DISABLED", 60_000, true);
                (false, 60_000)
            }
            401 => {
                set_error_state(app, "NEEDS_LOGIN", 30_000, true);
                (false, 30_000)
            }
            _ => {
                let delay = {
                    let mut rt = runtime().lock().unwrap_or_else(|e| e.into_inner());
                    let delay = backoff_delay_ms(rt.consecutive_errors);
                    rt.in_flight = false;
                    rt.consecutive_errors = rt.consecutive_errors.saturating_add(1);
                    rt.last_error_code = "RELAY_HTTP".to_string();
                    rt.next_poll_at_ms = now_ms() + delay as i64;
                    delay
                };
                emit_status(app);
                (false, delay)
            }
        },
    }
}

fn set_error_state(app: &AppHandle, code: &str, wait_ms: u64, count_error: bool) {
    {
        let mut rt = runtime().lock().unwrap_or_else(|e| e.into_inner());
        rt.in_flight = false;
        rt.last_error_code = code.to_string();
        if count_error {
            rt.consecutive_errors = rt.consecutive_errors.saturating_add(1);
        }
        rt.next_poll_at_ms = now_ms() + wait_ms as i64;
    }
    emit_status(app);
}

fn set_error_state_only(code: &str) {
    // 只记录静态码（如 CHAT_TIMEOUT），不记录 URL、request_id 或模型报错正文。
    if code.chars().all(|c| c.is_ascii_uppercase() || c == '_') && code.len() <= 32 {
        let mut rt = runtime().lock().unwrap_or_else(|e| e.into_inner());
        rt.last_error_code = code.to_string();
    }
}

fn start_chat_relay_loop(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(1_000)).await;
            let (enabled, due, has_model) = {
                let rt = runtime().lock().unwrap_or_else(|e| e.into_inner());
                let has_model = rt
                    .model
                    .as_ref()
                    .is_some_and(|m| !m.base_url.is_empty() && !m.model.is_empty());
                (rt.enabled, now_ms() >= rt.next_poll_at_ms, has_model)
            };
            if !enabled || !due {
                continue;
            }
            if !has_model {
                {
                    let mut rt = runtime().lock().unwrap_or_else(|e| e.into_inner());
                    rt.last_error_code = "MODEL_CONFIG_MISSING".to_string();
                    rt.next_poll_at_ms = now_ms() + 30_000;
                }
                emit_status(&app);
                continue;
            }

            let _ = process_one_poll(&app).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_sequence_is_5_15_30_60_capped() {
        assert_eq!(backoff_delay_ms(0), 5_000);
        assert_eq!(backoff_delay_ms(1), 15_000);
        assert_eq!(backoff_delay_ms(2), 30_000);
        assert_eq!(backoff_delay_ms(3), 60_000);
        assert_eq!(backoff_delay_ms(99), 60_000);
    }

    #[test]
    fn sanitize_reply_strips_forbidden_controls_keeps_newlines_and_caps_utf8() {
        let mut input = String::from("  你好\u{0000}\u{0007}\u{001b}\u{007f}\u{0085}主人\n\t第二行  ");
        for _ in 0..4000 {
            input.push('狗');
        }
        let clean = sanitize_reply_text(&input);
        assert!(clean.len() <= CHAT_REPLY_MAX_BYTES);
        assert!(clean.starts_with("你好主人"));
        assert!(clean.contains('\n'));
        assert!(clean.contains('\t'));
        assert!(!clean.chars().any(is_forbidden_chat_control));
        assert_eq!(clean.trim(), clean);
    }

    #[test]
    fn parse_poll_messages_filters_invalid_and_caps_batch() {
        let id1 = "11111111-1111-4111-8111-111111111111";
        let body = json!({
            "ok": true,
            "messages": [
                { "request_id": id1, "text": "在吗小狗", "expires_at_ms": 123, "extra": 1 },
                { "request_id": "not-uuid", "text": "坏 id" },
                { "request_id": id1, "text": "   " },
                { "request_id": id1, "text": "x".repeat(9000) },
            ]
        })
        .to_string();
        let msgs = parse_poll_messages(&body);
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].request_id, id1);
        assert_eq!(msgs[0].text, "在吗小狗");
        assert!(parse_poll_messages("not json").is_empty());
    }
}
