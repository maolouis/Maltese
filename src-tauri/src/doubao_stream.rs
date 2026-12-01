//! 豆包 CLI `--output-format stream-json` 的逐行解析。
//!
//! 这里只做纯数据转换（输入一行 JSON，输出状态与要推送的事件），刻意不依赖 Tauri：
//! 解析规则可以单独跑测试/示例，不必把整个 App 链接起来。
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
}

/// 需要推给前端的事件；由调用方决定怎么发（Tauri event / 日志 / 测试断言）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StreamEmit {
    /// 正文增量。
    Delta(String),
    /// 最终正文（收尾用，前端只用来兜底）。
    Done(String),
    /// 工具调用提示：CLI 在 `-p` 模式下不会弹授权，直接把工具跑了，桌宠至少要留痕。
    Tool(String),
}

/// 消费一行事件，更新状态并返回要推送的事件（通常 0 或 1 条）。
pub fn apply_event(state: &mut StreamState, event: &Value) -> Vec<StreamEmit> {
    let mut emits = Vec::new();
    if let Some(session) = event.get("session_id").and_then(Value::as_str) {
        if !session.is_empty() && state.session_id.is_none() {
            state.session_id = Some(session.to_string());
        }
    }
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
        }
        Some("result") => {
            state.saw_event = true;
            if event.get("is_error").and_then(Value::as_bool) == Some(true) {
                state.error_message = Some(result_error_text(event));
            } else if let Some(text) = result_text(event) {
                state.final_text = Some(text.clone());
                emits.push(StreamEmit::Done(text));
            }
        }
        _ => {}
    }
    emits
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
    fn ignores_tool_blocks_for_text_but_records_names() {
        let event: Value = serde_json::from_str(
            r#"{"type":"assistant","session_id":"abc","message":{"id":"m","role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Write","input":{"file_path":"x"}}]}}"#,
        )
        .unwrap();
        assert!(assistant_text(&event).is_none());
        assert_eq!(tool_uses(&event), vec!["豆包正在使用工具：Write".to_string()]);
        let mut state = StreamState::default();
        let emits = apply_event(&mut state, &event);
        assert_eq!(emits, vec![StreamEmit::Tool("豆包正在使用工具：Write".to_string())]);
    }

    #[test]
    fn emits_delta_and_done() {
        let mut state = StreamState::default();
        let delta: Value = serde_json::from_str(
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"嗨"}}}"#,
        )
        .unwrap();
        assert_eq!(apply_event(&mut state, &delta), vec![StreamEmit::Delta("嗨".into())]);
        let result: Value = serde_json::from_str(
            r#"{"type":"result","subtype":"success","is_error":false,"result":{"type":"text","content":"嗨呀"}}"#,
        )
        .unwrap();
        assert_eq!(apply_event(&mut state, &result), vec![StreamEmit::Done("嗨呀".into())]);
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
