//! Tauri 之外的 ACP 最小集成测试：用 Node 假 ACP 服务验证
//! initialize / session/new / set_config / 正文流 / tool_call 取消 /
//! permission 拒绝 / 首正文超时状态机 / 非零退出。
//!
//! 运行：`cargo run --example doubao_acp_selftest`
//! 不需要登录真实豆包 CLI，也不会读写用户文件。

#[path = "../src/doubao_acp.rs"]
mod doubao_acp;

use doubao_acp::{
    parse_session_info, permission_reject_result, AcpClient, AcpTimeouts, PromptTimeout,
    PromptWatch, RecvResult,
};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    process::Command,
    thread,
    time::{Duration, Instant},
};

fn script_path() -> PathBuf {
    if let Ok(path) = std::env::var("MALTESE_FAKE_ACP") {
        return PathBuf::from(path);
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("tests")
        .join("fixtures")
        .join("fake_acp_agent.mjs")
}

fn workspace() -> PathBuf {
    let dir = std::env::temp_dir().join("maltese-t16-acp-selftest");
    std::fs::create_dir_all(&dir).expect("create temp workspace");
    dir
}

fn start_fake() -> AcpClient {
    let mut command = Command::new("node");
    command.arg(script_path());
    AcpClient::spawn_command(command, &workspace()).expect("spawn fake ACP agent")
}

fn wait_response(client: &mut AcpClient, id: u64, timeout: Duration) -> Value {
    let deadline = Instant::now() + timeout;
    loop {
        let now = Instant::now();
        assert!(now < deadline, "timed out waiting for ACP response {id}");
        match client.recv(deadline.saturating_duration_since(now)) {
            RecvResult::Message(message) => {
                if message.get("id").and_then(Value::as_u64) == Some(id) {
                    if let Some(error) = message.get("error") {
                        panic!("ACP error for {id}: {error}");
                    }
                    return message.get("result").cloned().unwrap_or(Value::Null);
                }
                // Ignore notifications for this simple test.
            }
            RecvResult::Timeout => panic!("timed out waiting for ACP response {id}"),
            RecvResult::Closed => panic!("fake ACP exited before response {id}"),
        }
    }
}

fn main() {
    let mut client = start_fake();

    client
        .send_request(
            1,
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientCapabilities": {
                    "fs": { "readTextFile": false, "writeTextFile": false },
                    "terminal": false
                },
                "clientInfo": { "name": "MalteseTest", "version": "0.0.0" }
            }),
        )
        .expect("send initialize");
    let init = wait_response(&mut client, 1, Duration::from_secs(5));
    assert_eq!(init.get("protocolVersion").and_then(Value::as_u64), Some(1));

    client
        .send_request(
            2,
            "session/new",
            json!({ "cwd": workspace(), "mcpServers": [] }),
        )
        .expect("send session/new");
    let session = wait_response(&mut client, 2, Duration::from_secs(5));
    let info = parse_session_info(&session, None).expect("parse session");
    assert_eq!(info.session_id, "fake-session");
    let model = info
        .resolve_model("GLM 5.4")
        .expect("resolve model")
        .expect("model id");
    assert_eq!(model, "person-glm-5-4");

    client
        .send_request(
            3,
            "session/set_config_option",
            json!({ "sessionId": info.session_id, "configId": "model", "value": model }),
        )
        .expect("send set_config_option");
    wait_response(&mut client, 3, Duration::from_secs(5));
    println!("PASS initialize / session/new / model mapping");

    // 正常正文流
    client
        .send_request(
            4,
            "session/prompt",
            json!({ "sessionId": info.session_id, "prompt": [{ "type": "text", "text": "chunks" }] }),
        )
        .expect("send prompt chunks");
    let mut text = String::new();
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let now = Instant::now();
        assert!(now < deadline, "prompt chunks timed out");
        match client.recv(deadline.saturating_duration_since(now)) {
            RecvResult::Message(message) => {
                if message.get("id").and_then(Value::as_u64) == Some(4) {
                    assert_eq!(
                        message
                            .pointer("/result/stopReason")
                            .and_then(Value::as_str),
                        Some("end_turn")
                    );
                    break;
                }
                if let Some(update) = message.pointer("/params/update") {
                    if update.get("sessionUpdate").and_then(Value::as_str)
                        == Some("agent_message_chunk")
                    {
                        if let Some(piece) = update.pointer("/content/text").and_then(Value::as_str)
                        {
                            text.push_str(piece);
                        }
                    }
                }
            }
            RecvResult::Timeout => continue,
            RecvResult::Closed => panic!("fake ACP closed during chunks"),
        }
    }
    assert_eq!(text, "你好");
    println!("PASS agent_message_chunk streaming");

    // tool_call（只读 Read）必须在执行前被 session/cancel 拦下
    client
        .send_request(
            5,
            "session/prompt",
            json!({ "sessionId": info.session_id, "prompt": [{ "type": "text", "text": "tool-read" }] }),
        )
        .expect("send prompt tool-read");
    let tool = loop {
        match client.recv(Duration::from_secs(3)) {
            RecvResult::Message(message) => {
                if let Some(update) = message.pointer("/params/update") {
                    if update.get("sessionUpdate").and_then(Value::as_str) == Some("tool_call") {
                        break update.clone();
                    }
                }
                if message.get("id").and_then(Value::as_u64) == Some(5) {
                    panic!("fake agent finished before tool_call");
                }
            }
            RecvResult::Timeout => panic!("no tool_call received"),
            RecvResult::Closed => panic!("fake ACP closed before tool_call"),
        }
    };
    assert_eq!(tool.get("kind").and_then(Value::as_str), Some("read"));
    assert!(tool
        .pointer("/locations/0/path")
        .and_then(Value::as_str)
        .unwrap_or("")
        .contains("Documents"));
    client
        .notify("session/cancel", json!({ "sessionId": info.session_id }))
        .expect("send cancel");
    let response = wait_response(&mut client, 5, Duration::from_secs(3));
    assert_eq!(
        response.get("stopReason").and_then(Value::as_str),
        Some("cancelled")
    );
    println!("PASS tool_call is cancelled before execution");

    // 写工具权限请求：客户端拒绝，假服务不执行写
    client
        .send_request(
            6,
            "session/prompt",
            json!({ "sessionId": info.session_id, "prompt": [{ "type": "text", "text": "permission" }] }),
        )
        .expect("send prompt permission");
    let permission = loop {
        match client.recv(Duration::from_secs(3)) {
            RecvResult::Message(message) => {
                if message.get("method").and_then(Value::as_str)
                    == Some("session/request_permission")
                {
                    break message;
                }
            }
            RecvResult::Timeout => panic!("no permission request"),
            RecvResult::Closed => panic!("fake ACP closed before permission request"),
        }
    };
    let params = permission.get("params").cloned().unwrap_or(Value::Null);
    let reject = permission_reject_result(&params);
    assert_eq!(
        reject.pointer("/outcome/optionId").and_then(Value::as_str),
        Some("reject_once")
    );
    client
        .send(&json!({ "jsonrpc": "2.0", "id": permission["id"].clone(), "result": reject }))
        .expect("send reject");
    let response = wait_response(&mut client, 6, Duration::from_secs(3));
    assert_eq!(
        response.get("stopReason").and_then(Value::as_str),
        Some("cancelled")
    );
    println!("PASS permission request is rejected");

    // 45 秒首正文分支：用短超时直接测状态机（生产值 45s）。
    let mut watch = PromptWatch::new(AcpTimeouts {
        startup: Duration::from_secs(10),
        first_event: Duration::from_secs(1),
        idle: Duration::from_secs(1),
        total: Duration::from_secs(10),
    });
    watch.begin_prompt();
    thread::sleep(Duration::from_millis(1200));
    assert_eq!(watch.check(Instant::now()), Some(PromptTimeout::FirstEvent));
    println!("PASS first-event timeout branch");

    // 非零退出：假服务在 prompt 时 exit(2)。
    drop(client);
    let mut exit_client = start_fake();
    exit_client
        .send_request(
            1,
            "session/prompt",
            json!({ "sessionId": "fake-session", "prompt": [{ "type": "text", "text": "exit2" }] }),
        )
        .expect("send prompt exit2");
    let mut status = None;
    for _ in 0..100 {
        match exit_client.recv(Duration::from_millis(100)) {
            RecvResult::Closed => break,
            RecvResult::Message(_) => {}
            RecvResult::Timeout => {}
        }
        if let Ok(Some(value)) = exit_client.child_mut().try_wait() {
            status = Some(value);
            break;
        }
    }
    let status = status
        .or_else(|| exit_client.child_mut().wait().ok())
        .expect("exit status");
    assert_eq!(status.code(), Some(2));
    println!("PASS non-zero exit is observable");

    println!("ALL ACP SELFTESTS PASSED");
}
