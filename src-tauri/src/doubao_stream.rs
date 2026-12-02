//! 豆包 CLI `--output-format stream-json` 的逐行解析。
//!
//! T-16 之后聊天主链路已经改走 ACP（见 `doubao_acp.rs` / `doubao_chat.rs`），
//! 这里保留的是旧 `-p` 流式格式的纯数据解析，用于：
//! - `doubao model list --json` / 旧版本 CLI 的兼容读取；
//! - 回归测试：确认权限拒绝（`permission_denials`）、工具结果、非零退出现在都有明确
//!   的中文错误，而不是像旧实现那样直接丢掉。
//!
//! 实测事件形状（doubao 2.38.4）：
//!
//! ```text
//! {"type":"system","subtype":"init","session_id":"..."}
//! {"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"…"}}}
//! {"type":"assistant","message":{"content":[{"type":"text","text":"…"}]}}      // 也可能含 tool_use
//! {"type":"user","message":{"content":[{"type":"tool_result",…}]}}
//! {"type":"result","subtype":"success","is_error":false,"result":{"type":"text","content":"…"},"session_id":"…"}
//! {"type":"result","subtype":"error_during_execution","is_error":true,"errors":["中文错误"],"error":{"code":"invalid_arguments"}}
//! {"type":"result","subtype":"success","permission_denials":[{"tool_name":"Read","tool_use_id":"…"}]}
//! ```

use serde_json::Value;

#[derive(Clone, Debug, Default)]
pub struct StreamState {
    /// 已经收到任何 stdout 字节（含非 JSON 噪声）。
    pub saw_output: bool,
    /// 收到过结构化事件（用于区分「CLI 没动」和「CLI 在跑但没答」）。
    pub saw_event: bool,
    /// 正文增量累加。
    pub text: String,
    /// 整段 assistant / result 正文（有就以它为准）。
    pub final_text: Option<String>,
    pub session_id: Option<String>,
    pub error_message: Option<String>,
    /// `result.permission_denials` / 事件顶层 `permission_denials`：CLI 被拒绝的工具列表。
    pub permission_denials: Vec<String>,
    /// `user` 事件里的 `tool_result` 文本（成功/失败都留痕）。
    pub tool_results: Vec<String>,
    /// 进程退出码（由调用方在进程结束后写入；None 表示还没拿到）。
    pub exit_code: Option<i32>,
}

/// 需要推给前端的事件；由调用方决定怎么发（Tauri event / 日志 / 测试断言）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StreamEmit {
    /// 正文增量。
    Delta(String),
    /// 最终正文（收尾用，前端只用来兜底）。
    Done(String),
    /// 工具调用提示：旧 `-p` 模式不会弹授权，桌宠至少要留痕。
    Tool(String),
    /// 权限拒绝：CLI 明确报告某个工具没被授权（新 ACP 路径不会出现，保留给旧格式兼容）。
    ToolDenied(String),
}

/// 消费一行事件，更新状态并返回要推送的事件（通常 0 或 1 条）。
pub fn apply_event(state: &mut StreamState, event: &Value) -> Vec<StreamEmit> {
    let mut emits = Vec::new();
    if let Some(session) = event.get("session_id").and_then(Value::as_str) {
        if !session.is_empty() && state.session_id.is_none() {
            state.session_id = Some(session.to_string());
        }
    }
    collect_permission_denials(state, event, &mut emits);
    match event.get("type").and_then(Value::as_str) {
        Some("system") => {
            state.saw_event = true;
        }
        Some("stream_event") => {
            state.saw_event = true;
            if let Some(text) = stream_delta_text(event) {
                state.text.push_str(&text);
                emits.push(StreamEmit::Delta(text));
            }
        }
        Some("assistant") => {
            state.saw_event = true;
            for tool in tool_uses(event) {
                emits.push(StreamEmit::Tool(tool));
            }
            if let Some(text) = assistant_text(event) {
                state.final_text = Some(text);
            }
        }
        Some("user") => {
            state.saw_event = true;
            for result in tool_results(event) {
                state.tool_results.push(result.clone());
                // 工具结果不是正文；只有失败/权限类结果值得提示。
                if result.contains("拒绝") || result.contains("permission") {
                    emits.push(StreamEmit::Tool(result));
                }
            }
        }
        Some("result") => {
            state.saw_event = true;
            if event.get("is_error").and_then(Value::as_bool) == Some(true)
                || !state.permission_denials.is_empty()
            {
                let error = result_error_text(event);
                state.error_message = Some(error);
            } else if let Some(text) = result_text(event) {
                state.final_text = Some(text.clone());
                emits.push(StreamEmit::Done(text));
            }
        }
        _ => {}
    }
    emits
}

/// 进程退出后补一刀：非零退出要变成可操作错误，而不是只留下半截正文。
pub fn apply_exit_code(state: &mut StreamState, exit_code: i32) {
    state.exit_code = Some(exit_code);
    if exit_code == 0 {
        return;
    }
    let detail = state
        .error_message
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| format!("（{value}）"))
        .unwrap_or_default();
    let message = if exit_code == 130 {
        "已停止生成。".to_string()
    } else {
        format!("豆包 CLI 异常退出（退出码 {exit_code}）{detail}。可以重试；反复出现就点设置里的「检查 CLI」。")
    };
    state.error_message = Some(message);
}

pub fn stream_delta_text(event: &Value) -> Option<String> {
    let inner = event.get("event")?;
    if inner.get("type").and_then(Value::as_str) != Some("content_block_delta") {
        return None;
    }
    let delta = inner.get("delta")?;
    if delta.get("type").and_then(Value::as_str) != Some("text_delta") {
        return None;
    }
    delta
        .get("text")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

pub fn assistant_text(event: &Value) -> Option<String> {
    let content = event.pointer("/message/content")?.as_array()?;
    let mut chunks = Vec::new();
    for block in content {
        if block.get("type").and_then(Value::as_str) == Some("text") {
            if let Some(text) = block.get("text").and_then(Value::as_str) {
                chunks.push(text.to_string());
            }
        }
    }
    if chunks.is_empty() {
        None
    } else {
        Some(chunks.join(""))
    }
}

pub fn tool_uses(event: &Value) -> Vec<String> {
    let mut names = Vec::new();
    if let Some(content) = event.pointer("/message/content").and_then(Value::as_array) {
        for block in content {
            if block.get("type").and_then(Value::as_str) != Some("tool_use") {
                continue;
            }
            let name = block.get("name").and_then(Value::as_str).unwrap_or("工具");
            names.push(format!("豆包正在使用工具：{name}"));
        }
    }
    names
}

/// `user` 事件里的 `tool_result`：content 可能是字符串，也可能是 `[{type:"text",text}]`；
/// 失败结果带 `is_error: true`，文本前加“工具返回错误：”。
pub fn tool_results(event: &Value) -> Vec<String> {
    let Some(content) = event.pointer("/message/content").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut results = Vec::new();
    for block in content {
        if block.get("type").and_then(Value::as_str) != Some("tool_result") {
            continue;
        }
        let text = block
            .get("content")
            .map(content_text)
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| "(没有返回内容)".to_string());
        let is_error = block.get("is_error").and_then(Value::as_bool) == Some(true);
        if is_error {
            results.push(format!("工具返回错误：{text}"));
        } else {
            results.push(text);
        }
    }
    results
}

fn content_text(value: &Value) -> String {
    if let Some(text) = value.as_str() {
        return text.to_string();
    }
    if let Some(items) = value.as_array() {
        return items
            .iter()
            .filter_map(|item| item.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("");
    }
    String::new()
}

fn collect_permission_denials(state: &mut StreamState, event: &Value, emits: &mut Vec<StreamEmit>) {
    let candidates = [
        event.get("permission_denials"),
        event.pointer("/result/permission_denials"),
        event.pointer("/message/permission_denials"),
    ];
    for candidate in candidates.into_iter().flatten() {
        let Some(items) = candidate.as_array() else {
            continue;
        };
        for item in items {
            let name = item
                .get("tool_name")
                .or_else(|| item.get("toolName"))
                .or_else(|| item.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("工具");
            let summary = format!("豆包尝试调用工具「{name}」但被权限策略拒绝");
            if !state.permission_denials.contains(&summary) {
                state.permission_denials.push(summary.clone());
                emits.push(StreamEmit::ToolDenied(summary));
            }
        }
    }
}

pub fn result_text(event: &Value) -> Option<String> {
    let result = event.get("result")?;
    if let Some(text) = result.get("content").and_then(Value::as_str) {
        return Some(text.to_string());
    }
    if let Some(text) = result.get("text").and_then(Value::as_str) {
        return Some(text.to_string());
    }
    None
}

pub fn result_error_text(event: &Value) -> String {
    let denials = event
        .get("permission_denials")
        .or_else(|| event.pointer("/result/permission_denials"))
        .and_then(Value::as_array);
    if let Some(denials) = denials {
        if !denials.is_empty() {
            let names = denials
                .iter()
                .filter_map(|item| {
                    item.get("tool_name")
                        .or_else(|| item.get("toolName"))
                        .or_else(|| item.get("name"))
                        .and_then(Value::as_str)
                })
                .collect::<Vec<_>>()
                .join("、");
            return if names.is_empty() {
                "豆包尝试调用工具但被权限策略拒绝。".to_string()
            } else {
                format!("豆包尝试调用工具（{names}）但被权限策略拒绝。")
            };
        }
    }
    if let Some(errors) = event.get("errors").and_then(Value::as_array) {
        let joined = errors
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .collect::<Vec<_>>()
            .join("；");
        if !joined.is_empty() {
            return joined;
        }
    }
    let code = event
        .pointer("/error/code")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    format!("豆包 CLI 返回错误（{code}）。")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_lines(lines: &[&str]) -> StreamState {
        let mut state = StreamState::default();
        for line in lines {
            let value: Value = serde_json::from_str(line).expect("valid json");
            let _ = apply_event(&mut state, &value);
        }
        state
    }

    #[test]
    fn parses_stream_deltas_and_result() {
        let state = parse_lines(&[
            r#"{"type":"system","subtype":"init","session_id":"abc"}"#,
            r#"{"type":"stream_event","session_id":"abc","message_id":"m","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你"}}}"#,
            r#"{"type":"stream_event","session_id":"abc","message_id":"m","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"好"}}}"#,
            r#"{"type":"assistant","session_id":"abc","message":{"id":"m","role":"assistant","content":[{"type":"text","text":"你好"}]}}"#,
            r#"{"type":"result","subtype":"success","is_error":false,"session_id":"abc","result":{"type":"text","content":"你好呀"}}"#,
        ]);
        assert_eq!(state.text, "你好");
        assert_eq!(state.final_text.as_deref(), Some("你好呀"));
        assert_eq!(state.session_id.as_deref(), Some("abc"));
        assert!(state.error_message.is_none());
    }

    #[test]
    fn parses_error_result_and_code() {
        let state = parse_lines(&[
            r#"{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["数据不存在（错误码 712017001）"],"error":{"code":"internal_error"}}"#,
        ]);
        let message = state.error_message.expect("error captured");
        assert!(message.contains("数据不存在"));
    }

    #[test]
    fn permission_denials_become_actionable_error_and_tool_denied_emit() {
        let mut state = StreamState::default();
        let event: Value = serde_json::from_str(
            r#"{"type":"result","subtype":"success","is_error":false,"result":{"type":"text","content":"好"},"permission_denials":[{"tool_name":"Read","tool_use_id":"t1"}]}"#,
        )
        .unwrap();
        let emits = apply_event(&mut state, &event);
        assert_eq!(state.permission_denials.len(), 1);
        assert!(state.permission_denials[0].contains("Read"));
        assert!(emits
            .iter()
            .any(|emit| matches!(emit, StreamEmit::ToolDenied(_))));
        let message = state.error_message.expect("permission denial is an error");
        assert!(message.contains("Read"));
        assert!(message.contains("权限策略"));
        // 权限拒绝时不把 result 正文当成成功收尾。
        assert!(state.final_text.is_none());
    }

    #[test]
    fn tool_result_is_captured_and_error_is_marked() {
        let state = parse_lines(&[
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"文件内容","is_error":false}]}}"#,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t2","content":[{"type":"text","text":"权限被拒绝"}],"is_error":true}]}}"#,
        ]);
        assert_eq!(state.tool_results.len(), 2);
        assert!(state.tool_results[0].contains("文件内容"));
        assert!(state.tool_results[1].starts_with("工具返回错误："));
        assert!(state.tool_results[1].contains("权限被拒绝"));
    }

    #[test]
    fn non_zero_exit_is_an_actionable_error() {
        let mut state = StreamState::default();
        state.text = "只出来一半".into();
        apply_exit_code(&mut state, 2);
        let message = state.error_message.expect("exit code captured");
        assert!(message.contains("退出码 2"));
        assert!(message.contains("检查 CLI"));
        assert_eq!(state.text, "只出来一半");
    }

    #[test]
    fn exit_code_130_means_user_cancelled() {
        let mut state = StreamState::default();
        apply_exit_code(&mut state, 130);
        assert_eq!(state.error_message.as_deref(), Some("已停止生成。"));
        assert_eq!(state.exit_code, Some(130));
    }

    #[test]
    fn ignores_tool_blocks_for_text_but_records_names() {
        let event: Value = serde_json::from_str(
            r#"{"type":"assistant","session_id":"abc","message":{"id":"m","role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Write","input":{"file_path":"x"}}]}}"#,
        )
        .unwrap();
        assert!(assistant_text(&event).is_none());
        assert_eq!(
            tool_uses(&event),
            vec!["豆包正在使用工具：Write".to_string()]
        );
        let mut state = StreamState::default();
        let emits = apply_event(&mut state, &event);
        assert_eq!(
            emits,
            vec![StreamEmit::Tool("豆包正在使用工具：Write".to_string())]
        );
    }

    #[test]
    fn emits_delta_and_done() {
        let mut state = StreamState::default();
        let delta: Value = serde_json::from_str(
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"嗨"}}}"#,
        )
        .unwrap();
        assert_eq!(
            apply_event(&mut state, &delta),
            vec![StreamEmit::Delta("嗨".into())]
        );
        let result: Value = serde_json::from_str(
            r#"{"type":"result","subtype":"success","is_error":false,"result":{"type":"text","content":"嗨呀"}}"#,
        )
        .unwrap();
        assert_eq!(
            apply_event(&mut state, &result),
            vec![StreamEmit::Done("嗨呀".into())]
        );
        assert_eq!(state.final_text.as_deref(), Some("嗨呀"));
    }

    #[test]
    fn noise_and_plain_text_is_ignored() {
        let state = parse_lines(&[
            r#"not json"#,
            r#"{"type":"system","subtype":"init","session_id":"abc"}"#,
        ]);
        assert!(state.saw_event);
        assert_eq!(state.session_id.as_deref(), Some("abc"));
        assert!(state.text.is_empty());
    }
}
