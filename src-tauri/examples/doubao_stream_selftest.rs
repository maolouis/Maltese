//! 豆包 stream-json 解析的自检示例（不链接 Tauri，Windows 上能直接跑）：
//!
//! ```text
//! cargo run --example doubao_stream_selftest
//! ```
//!
//! 为什么不用 `cargo test --lib`：这个仓库的 lib 测试二进制在本机启动时
//! 报 STATUS_ENTRYPOINT_NOT_FOUND（Tauri/WebView2 依赖的 DLL 问题），
//! 属于环境限制；把纯解析逻辑放进独立模块后，用本示例验证同一份代码。

#[path = "../src/doubao_stream.rs"]
mod doubao_stream;

use doubao_stream::{apply_event, StreamEmit, StreamState};
use serde_json::Value;

fn parse_line(state: &mut StreamState, line: &str) -> Vec<StreamEmit> {
    let event: Value = serde_json::from_str(line).expect("valid json");
    apply_event(state, &event)
}

fn main() {
    let mut state = StreamState::default();
    let emits = parse_line(
        &mut state,
        r#"{"type":"system","subtype":"init","session_id":"abc"}"#,
    );
    assert!(emits.is_empty());
    assert_eq!(state.session_id.as_deref(), Some("abc"));

    let emits = parse_line(
        &mut state,
        r#"{"type":"stream_event","session_id":"abc","message_id":"m","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你"}}}"#,
    );
    assert_eq!(emits, vec![StreamEmit::Delta("你".into())]);

    let emits = parse_line(
        &mut state,
        r#"{"type":"assistant","session_id":"abc","message":{"id":"m","role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Write","input":{}}]}}"#,
    );
    assert_eq!(emits, vec![StreamEmit::Tool("豆包正在使用工具：Write".into())]);

    let emits = parse_line(
        &mut state,
        r#"{"type":"result","subtype":"success","is_error":false,"session_id":"abc","result":{"type":"text","content":"你好呀"}}"#,
    );
    assert_eq!(emits, vec![StreamEmit::Done("你好呀".into())]);
    assert_eq!(state.final_text.as_deref(), Some("你好呀"));

    let mut error_state = StreamState::default();
    let emits = parse_line(
        &mut error_state,
        r#"{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["数据不存在（错误码 712017001）"],"error":{"code":"internal_error"}}"#,
    );
    assert!(emits.is_empty());
    assert!(error_state
        .error_message
        .as_deref()
        .unwrap_or_default()
        .contains("数据不存在"));

    println!("doubao_stream selftest: ok（5 组事件断言全部通过）");
}
