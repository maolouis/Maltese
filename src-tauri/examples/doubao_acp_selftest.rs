//! Tauri 之外的 ACP 最小集成测试：用 Node 假 ACP 服务验证
//! initialize / session/new / session/load 历史回放隔离 / set_config / 正文流 /
//! tool_call 取消 / permission 拒绝 / 首正文超时状态机 / 非零退出。
//!
//! 运行：`cargo run --example doubao_acp_selftest`
//! 不需要登录真实豆包 CLI，也不会读写用户文件。

#[path = "../src/doubao_acp.rs"]
mod doubao_acp;

use doubao_acp::{
    handle_notification, parse_session_info, AcpClient, AcpTimeouts, AcpTurn, AcpUpdate,
    PromptTimeout, PromptWatch, RecvResult, ToolCallInfo,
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

/// 和 `doubao_chat::AcpRun` 同一条事件路径：通知全部交给 `handle_notification`，
/// 这里只收集它推出去的 delta / tool 提示。
#[derive(Default)]
struct TurnDriver {
    turn: AcpTurn,
    deltas: Vec<String>,
    tools: Vec<String>,
}

impl TurnDriver {
    fn feed(&mut self, client: &mut AcpClient, message: &Value, session: Option<&str>) {
        let mut deltas = Vec::new();
        let mut tools = Vec::new();
        handle_notification(
            &mut self.turn,
            client,
            session,
            message,
            &mut |kind, text| match kind {
                "delta" => deltas.push(text.to_string()),
                "tool" => tools.push(text.to_string()),
                _ => {}
            },
        )
        .expect("handle ACP notification");
        self.deltas.extend(deltas);
        self.tools.extend(tools);
    }

    /// 读到指定 id 的响应为止；期间所有通知按产品路径处理。
    fn drive_response(
        &mut self,
        client: &mut AcpClient,
        id: u64,
        timeout: Duration,
        session: Option<&str>,
    ) -> Value {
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
                    self.feed(client, &message, session);
                }
                RecvResult::Timeout => panic!("timed out waiting for ACP response {id}"),
                RecvResult::Closed => panic!("fake ACP exited before response {id}"),
            }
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
        .resolve_model_with("GLM 5.4", &[])
        .expect("resolve model")
        .value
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

    // 本轮事件路径：tool_call（只读 Read）必须在执行前被 session/cancel 拦下。
    let mut driver = TurnDriver::default();
    client
        .send_request(
            5,
            "session/prompt",
            json!({ "sessionId": info.session_id, "prompt": [{ "type": "text", "text": "tool-read" }] }),
        )
        .expect("send prompt tool-read");
    driver.turn.begin_prompt();
    let response = driver.drive_response(
        &mut client,
        5,
        Duration::from_secs(3),
        Some(&info.session_id),
    );
    assert_eq!(
        response.get("stopReason").and_then(Value::as_str),
        Some("cancelled"),
        "本轮 pending 的 tool_call 必须触发 session/cancel"
    );
    assert_eq!(driver.tools.len(), 1, "工具提示只推一次");
    assert!(driver.tools[0].contains("Read"));
    assert!(driver.turn.security_denied(), "本轮工具调用必须置安全拒绝");
    assert!(driver.turn.text().is_empty());
    println!("PASS tool_call is cancelled before execution");

    // 写工具权限请求：客户端拒绝，假服务不执行写
    client
        .send_request(
            6,
            "session/prompt",
            json!({ "sessionId": info.session_id, "prompt": [{ "type": "text", "text": "permission" }] }),
        )
        .expect("send prompt permission");
    driver.turn.begin_prompt();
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
    driver.feed(&mut client, &permission, Some(&info.session_id));
    let response = driver.drive_response(
        &mut client,
        6,
        Duration::from_secs(3),
        Some(&info.session_id),
    );
    assert_eq!(
        response.get("stopReason").and_then(Value::as_str),
        Some("cancelled")
    );
    assert!(driver.turn.security_denied(), "权限请求必须置安全拒绝");
    assert!(driver.turn.has_denials(), "被拒的工具要留痕");
    println!("PASS permission request is rejected");

    // session/load 历史回放：等价于每次 doubao_chat 新建的 AcpRun（全新一轮）。
    let mut replay = TurnDriver::default();
    client
        .send_request(
            7,
            "session/load",
            json!({ "sessionId": "history", "cwd": workspace(), "mcpServers": [] }),
        )
        .expect("send session/load history");
    let loaded = replay.drive_response(&mut client, 7, Duration::from_secs(5), Some("history"));
    let history = parse_session_info(&loaded, Some("history")).expect("parse loaded session");
    assert_eq!(history.session_id, "history");
    assert!(
        replay.deltas.is_empty(),
        "历史回放不能 emit delta，实际 {:?}",
        replay.deltas
    );
    assert!(replay.turn.text().is_empty(), "历史正文不能并进本轮");
    assert!(
        !replay.turn.security_denied(),
        "历史 tool_call 不能置 security_denied"
    );
    assert!(!replay.turn.has_denials(), "历史拒绝事件不能记进本轮");
    assert!(replay.tools.is_empty(), "历史工具调用不能提示");
    println!("PASS session/load history replay is ignored");

    // 同一会话的本轮：只有本轮正文进来
    client
        .send_request(
            8,
            "session/prompt",
            json!({ "sessionId": "history", "prompt": [{ "type": "text", "text": "chunks" }] }),
        )
        .expect("send prompt chunks after load");
    replay.turn.begin_prompt();
    let response = replay.drive_response(&mut client, 8, Duration::from_secs(5), Some("history"));
    assert_eq!(
        response.get("stopReason").and_then(Value::as_str),
        Some("end_turn")
    );
    assert_eq!(replay.deltas, vec!["你".to_string(), "好".to_string()]);
    assert_eq!(replay.turn.text(), "你好", "不能混入历史正文");
    assert!(!replay.turn.security_denied(), "历史工具调用不能影响本轮");
    println!("PASS this-turn text excludes replayed history");

    // 本轮迟到的 failed tool_call 不算本轮调用
    client
        .send_request(
            9,
            "session/prompt",
            json!({ "sessionId": "history", "prompt": [{ "type": "text", "text": "tool-failed" }] }),
        )
        .expect("send prompt tool-failed");
    replay.turn.begin_prompt();
    let response = replay.drive_response(&mut client, 9, Duration::from_secs(5), Some("history"));
    assert_eq!(
        response.get("stopReason").and_then(Value::as_str),
        Some("end_turn"),
        "历史 failed tool_call 不能中断本轮"
    );
    assert_eq!(replay.turn.text(), "ok");
    assert!(
        !replay.turn.security_denied(),
        "历史 failed tool_call 不算本轮调用"
    );
    println!("PASS historical failed tool_call does not count for this turn");

    // begin_prompt 清空上一轮残留：正文、拒绝标记、工具留痕都不能串到下一轮。
    let mut reset = AcpTurn::default();
    reset.begin_prompt();
    reset.apply_update(&AcpUpdate::MessageChunk("上一轮正文".into()));
    reset.apply_update(&AcpUpdate::ToolCall(ToolCallInfo {
        tool_call_id: "t1".into(),
        title: "Read".into(),
        kind: "read".into(),
        status: "pending".into(),
        locations: Vec::new(),
    }));
    assert!(reset.security_denied());
    reset.begin_prompt();
    assert!(reset.text().is_empty(), "text 必须清空");
    assert!(!reset.security_denied(), "security_denied 必须清空");
    assert!(!reset.has_denials(), "denials 必须清空");
    assert!(
        !reset.tool_denied_error().contains("Read"),
        "tool_notes 必须清空"
    );
    println!("PASS begin_prompt resets this-turn state");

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
