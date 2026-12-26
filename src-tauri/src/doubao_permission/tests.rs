use super::*;
use crate::{
    agent_permission::{AgentTier, PathIssue},
    agent_tools::{normalize_kind, ToolKind},
    doubao_acp::{handle_notification, AcpClient, AcpTurn, SessionModes},
};
use serde_json::json;
use std::{
    fs,
    path::PathBuf,
    process::Command,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "maltese-t46-gate-{name}-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or(0)
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn modes(current: &str, available: &[&str]) -> SessionModes {
    SessionModes {
        current_mode_id: current.to_string(),
        available_mode_ids: available.iter().map(|value| value.to_string()).collect(),
    }
}

fn tool(kind: &str, title: &str, path: Option<&str>) -> ToolCallInfo {
    let locations = path.map(|value| vec![value.to_string()]).unwrap_or_default();
    ToolCallInfo {
        tool_call_id: "call-1".to_string(),
        title: title.to_string(),
        kind: kind.to_string(),
        status: "pending".to_string(),
        locations: locations.clone(),
        raw_input: path.map(|value| json!({ "path": value })),
    }
}

fn new_gate(tier: AgentTier, ws: &Path, root: &Path) -> DoubaoGate {
    DoubaoGate::new(
        tier,
        ws.to_path_buf(),
        Vec::new(),
        root.to_path_buf(),
        Some("req-1".to_string()),
    )
    .with_audit_dir(root.join("agent-audit"))
    .unwrap()
}

fn audit_text(root: &Path) -> String {
    let dir = root.join("agent-audit");
    let mut text = String::new();
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            if entry
                .path()
                .extension()
                .map(|ext| ext == "jsonl")
                .unwrap_or(false)
            {
                text.push_str(&fs::read_to_string(entry.path()).unwrap_or_default());
            }
        }
    }
    text
}

#[test]
fn permission_action_matrix_prefers_default_and_never_bypass() {
    assert_eq!(
        permission_action_for(AgentTier::Strict, Some(&modes("default", &["default", "auto"]))),
        PermissionAction::UseDefault
    );
    assert_eq!(
        permission_action_for(AgentTier::Strict, Some(&modes("plan", &["plan", "default", "auto"]))),
        PermissionAction::SetDefault
    );
    assert_eq!(
        permission_action_for(AgentTier::Strict, Some(&modes("plan", &["plan", "auto"]))),
        PermissionAction::UseAuto
    );
    assert_eq!(
        permission_action_for(AgentTier::Strict, Some(&modes("bypass_permissions", &["bypass_permissions"]))),
        PermissionAction::RejectBypass
    );
    assert_eq!(
        permission_action_for(AgentTier::Strict, Some(&modes("plan", &["plan"]))),
        PermissionAction::RejectNoSafeMode
    );
    assert_eq!(
        permission_action_for(AgentTier::ReadOnly, Some(&modes("auto", &["auto"]))),
        PermissionAction::RejectTierNeedsDefault
    );
    assert_eq!(
        permission_action_for(AgentTier::ReadOnly, Some(&modes("plan", &["plan", "default"]))),
        PermissionAction::SetDefault
    );
    assert_eq!(
        permission_action_for(AgentTier::ReadWrite, Some(&modes("default", &["default", "auto"]))),
        PermissionAction::UseDefault
    );
    assert_eq!(
        permission_action_for(AgentTier::All, Some(&modes("auto", &["auto"]))),
        PermissionAction::UseAuto
    );
    assert_eq!(permission_action(None), PermissionAction::UseDefault);
}

#[test]
fn allow_result_only_selects_allow_once() {
    let params = json!({
        "options": [
            { "optionId": "always", "kind": "allow_always" },
            { "optionId": "once", "kind": "allow_once" }
        ]
    });
    let result = permission_allow_result(&params).unwrap();
    assert_eq!(
        result,
        json!({ "outcome": { "outcome": "selected", "optionId": "once" } })
    );
    let no_once = json!({ "options": [{ "optionId": "always", "kind": "allow_always" }] });
    assert!(permission_allow_result(&no_once).is_none());
}

#[test]
fn read_only_gate_allows_workspace_read_and_audits_denial() {
    let root = temp_dir("readonly");
    let ws = root.join("doubao-chat");
    fs::create_dir_all(&ws).unwrap();
    let file = ws.join("note.txt");
    fs::write(&file, b"hello").unwrap();
    let mut gate = new_gate(AgentTier::ReadOnly, &ws, &root);
    let path = file.to_string_lossy().to_string();

    let read = tool("read", "Read", Some(&path));
    let allowed = gate.on_tool_call(&read);
    assert!(allowed.allow, "{allowed:?}");
    assert!(!allowed.immediate);
    let finished = gate.on_tool_update(
        &ToolCallInfo {
            status: "completed".to_string(),
            ..read.clone()
        },
        true,
    );
    assert!(finished.decision.allow);

    let write = tool("edit", "Write", Some(&path));
    let denied = gate.on_tool_call(&write);
    assert!(!denied.allow);
    assert_eq!(denied.reason, "write_denied");
    assert!(denied.immediate, "写入必须 0ms 强杀");

    let text = audit_text(&root);
    assert!(text.contains("tool_decision"));
    assert!(text.contains("tool_result"), "正常终态必须落盘 tool_result：{text}");
    assert!(text.contains("readonly_whitelist"));
    assert!(text.contains("write_denied"));
    assert!(text.contains("<workspace>\\\\note.txt"), "审计里只出现路径占位（JSON 转义）");
    assert!(!text.contains(&root.to_string_lossy().to_string()));
}

#[test]
fn read_write_gate_blocks_audit_and_policy_targets() {
    let root = temp_dir("protected");
    let ws = root.join("doubao-chat");
    fs::create_dir_all(&ws).unwrap();
    let mut gate = new_gate(AgentTier::ReadWrite, &ws, &root);
    let audit = tool(
        "edit",
        "Write",
        Some(&root.join("agent-audit").join("audit.jsonl").to_string_lossy()),
    );
    let decision = gate.on_tool_call(&audit);
    assert!(!decision.allow);
    assert_eq!(decision.reason, "self_protected");

    let mut all_gate = new_gate(AgentTier::All, &ws, &root);
    let policy = tool(
        "delete",
        "Delete",
        Some(&root.join("agent-permissions.json").to_string_lossy()),
    );
    let decision = all_gate.on_tool_call(&policy);
    assert!(!decision.allow);
    assert_eq!(decision.reason, "self_protected");
}

#[test]
fn protected_raw_paths_are_checked_in_all_entry_points() {
    let root = temp_dir("raw-protected");
    let ws = root.join("doubao-chat");
    fs::create_dir_all(&ws).unwrap();
    let target = root.join("private.json").to_string_lossy().to_string();
    let mut gate = new_gate(AgentTier::All, &ws, &root);
    let mut request = tool("edit", "Write", None);
    request.raw_input = Some(json!({"path": target}));
    assert!(!gate.on_tool_call(&request).allow);
    assert!(!gate.on_tool_update(&request, true).decision.allow);
    let params = json!({"options": [{"optionId": "once", "kind": "allow_once"}]});
    let value = json!({"toolCallId": "x", "kind": "edit", "rawInput": {"path": target}});
    assert!(!gate.on_permission_request(&params, &value).allow);
}

#[test]
fn all_tier_allows_execute_but_flags_it() {
    let root = temp_dir("all");
    let ws = root.join("doubao-chat");
    fs::create_dir_all(&ws).unwrap();
    let mut gate = new_gate(AgentTier::All, &ws, &root);
    let decision = gate.on_tool_call(&tool("execute", "Bash", None));
    assert!(decision.allow);
    assert!(decision.risk_flags.contains(&"execute"));
    let text = audit_text(&root);
    assert!(text.contains("\"tier\":\"all\""));
}

#[test]
fn mode_update_outside_scope_is_a_violation() {
    let root = temp_dir("mode");
    let ws = root.join("doubao-chat");
    fs::create_dir_all(&ws).unwrap();
    let mut gate = new_gate(AgentTier::ReadOnly, &ws, &root);
    let decision = gate.on_mode_update("auto");
    assert!(!decision.allow);
    assert_eq!(decision.reason, "mode_violation");
    assert!(decision.immediate);
    let text = audit_text(&root);
    assert!(text.contains("mode_changed"));
    assert!(text.contains("mode_violation"));
}

#[test]
fn late_update_is_flagged_without_prior_call() {
    let root = temp_dir("late");
    let ws = root.join("doubao-chat");
    fs::create_dir_all(&ws).unwrap();
    let mut gate = new_gate(AgentTier::ReadOnly, &ws, &root);
    let read = ToolCallInfo {
        status: "completed".to_string(),
        ..tool("read", "Read", Some(&ws.join("a.txt").to_string_lossy()))
    };
    let update = gate.on_tool_update(&read, false);
    assert!(update.late_violation);
    assert_eq!(update.decision.reason, "late_update");
    assert!(update.decision.allow, "只读回执在只读档内只提示，不误杀");

    let edit = ToolCallInfo {
        status: "completed".to_string(),
        ..tool("edit", "Write", Some(&ws.join("a.txt").to_string_lossy()))
    };
    let update = gate.on_tool_update(&edit, false);
    assert!(update.late_violation);
    assert!(!update.decision.allow);
}

#[test]
fn permission_request_uses_allow_once_and_rejects_write_in_readonly() {
    let root = temp_dir("permission");
    let ws = root.join("doubao-chat");
    fs::create_dir_all(&ws).unwrap();
    let file = ws.join("note.txt");
    fs::write(&file, b"hi").unwrap();
    let mut gate = new_gate(AgentTier::ReadWrite, &ws, &root);
    let params = json!({ "options": [{ "optionId": "allow-once", "kind": "allow_once" }] });
    let tool_value = json!({
        "toolCallId": "p1",
        "title": "Read",
        "kind": "read",
        "status": "pending",
        "locations": [{ "path": file.to_string_lossy() }],
        "rawInput": { "path": file.to_string_lossy() }
    });
    let decision = gate.on_permission_request(&params, &tool_value);
    assert!(decision.allow, "{decision:?}");
    assert_eq!(
        decision.result,
        json!({ "outcome": { "outcome": "selected", "optionId": "allow-once" } })
    );

    let mut read_only = new_gate(AgentTier::ReadOnly, &ws, &root);
    let write = json!({
        "toolCallId": "p2",
        "title": "Write",
        "kind": "edit",
        "status": "pending",
        "locations": [{ "path": ws.join("a.txt").to_string_lossy() }]
    });
    let rejected = read_only.on_permission_request(&params, &write);
    assert!(!rejected.allow);
    assert_eq!(rejected.reason, "write_denied");
}

#[test]
fn unknown_kind_and_traversal_are_fail_closed() {
    let root = temp_dir("failclosed");
    let ws = root.join("doubao-chat");
    fs::create_dir_all(&ws).unwrap();
    let mut gate = new_gate(AgentTier::ReadWrite, &ws, &root);
    let unknown = gate.on_tool_call(&tool("", "Mystery", None));
    assert!(!unknown.allow);
    assert_eq!(unknown.reason, "unknown_kind");

    let traversal = gate.on_tool_call(&tool(
        "read",
        "Read",
        Some(&format!("{}\\..\\secret.txt", ws.display())),
    ));
    assert!(!traversal.allow);
    assert_eq!(traversal.reason, PathIssue::Traversal.as_str());
    assert_eq!(normalize_kind("read_file"), ToolKind::Read);
}

// ---------------------------------------------------------------------------
// fake ACP server（stdio 契约）：验证 cancel / permission 响应的真实写出。
// ---------------------------------------------------------------------------

const FAKE_SERVER: &str = r#"
param([string]$LogPath)
$ErrorActionPreference = 'Stop'
while (($line = [Console]::In.ReadLine()) -ne $null) {
  [System.IO.File]::AppendAllText($LogPath, $line + "`n")
  try { $obj = $line | ConvertFrom-Json } catch { continue }
  if ($obj.method -eq 'initialize') {
    $resp = @{ jsonrpc = '2.0'; id = $obj.id; result = @{ protocolVersion = 1; agentCapabilities = @{} } }
    [Console]::Out.WriteLine(($resp | ConvertTo-Json -Depth 8 -Compress))
    [Console]::Out.Flush()
  }
  elseif ($obj.method -eq 'session/new') {
    $resp = @{ jsonrpc = '2.0'; id = $obj.id; result = @{ sessionId = 'fake-session'; modes = @{ currentModeId = 'auto'; availableModes = @(@{ id = 'auto'; name = 'Auto' }) } } }
    [Console]::Out.WriteLine(($resp | ConvertTo-Json -Depth 8 -Compress))
    [Console]::Out.Flush()
  }
}
"#;

fn fake_server_command(dir: &Path) -> (Command, PathBuf, PathBuf) {
    let script = dir.join("fake-acp.ps1");
    let log = dir.join("stdin.log");
    fs::write(&script, FAKE_SERVER).unwrap();
    let mut command = Command::new("powershell.exe");
    command.args([
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
    ]);
    command.arg(&script);
    command.arg("-LogPath").arg(&log);
    (command, script, log)
}

fn wait_for_log(path: &Path, needle: &str, timeout: Duration) -> bool {
    let deadline = std::time::Instant::now() + timeout;
    while std::time::Instant::now() < deadline {
        if fs::read_to_string(path)
            .map(|text| text.contains(needle))
            .unwrap_or(false)
        {
            return true;
        }
        std::thread::sleep(Duration::from_millis(40));
    }
    false
}

#[test]
fn stdio_denied_tool_call_sends_session_cancel() {
    let root = temp_dir("stdio-cancel");
    let ws = root.join("ws");
    fs::create_dir_all(&ws).unwrap();
    let (command, _script, log) = fake_server_command(&root);
    let mut client = AcpClient::spawn_command(command, &ws).unwrap();
    let mut turn = AcpTurn::default();
    turn.begin_prompt();
    let mut gate = new_gate(AgentTier::ReadOnly, &ws, &root);
    let message = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "s1",
            "update": {
                "sessionUpdate": "tool_call",
                "toolCallId": "t1",
                "title": "Write",
                "kind": "edit",
                "status": "pending",
                "locations": [{ "path": ws.join("a.txt").to_string_lossy() }]
            }
        }
    });
    let mut events: Vec<(String, String)> = Vec::new();
    let outcome = handle_notification(
        &mut turn,
        &mut client,
        Some("s1"),
        &message,
        &mut gate,
        &mut |kind, text| events.push((kind.to_string(), text.to_string())),
    )
    .unwrap();
    assert!(outcome.tool_started.is_some());
    assert!(turn.security_denied());
    assert!(
        wait_for_log(&log, "session/cancel", Duration::from_secs(3)),
        "拒绝工具后必须真实写出 session/cancel"
    );
    assert!(events.iter().any(|(kind, _)| kind == "tool"));
    drop(client);
}

#[test]
fn stdio_mode_violation_sends_session_cancel() {
    let root = temp_dir("stdio-mode");
    let ws = root.join("ws");
    fs::create_dir_all(&ws).unwrap();
    let (command, _script, log) = fake_server_command(&root);
    let mut client = AcpClient::spawn_command(command, &ws).unwrap();
    let mut turn = AcpTurn::default();
    turn.begin_prompt();
    let mut gate = new_gate(AgentTier::ReadOnly, &ws, &root);
    let message = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "s1",
            "update": { "sessionUpdate": "current_mode_update", "currentModeId": "auto" }
        }
    });
    let outcome = handle_notification(
        &mut turn,
        &mut client,
        Some("s1"),
        &message,
        &mut gate,
        &mut |_kind, _text| {},
    )
    .unwrap();
    assert!(turn.mode_violation());
    assert_eq!(outcome.mode_violated.as_deref(), Some("auto"));
    assert!(
        wait_for_log(&log, "session/cancel", Duration::from_secs(3)),
        "模式违规后必须真实写出 session/cancel"
    );
    drop(client);
}

#[test]
fn stdio_permission_request_returns_allow_once() {
    let root = temp_dir("stdio-permission");
    let ws = root.join("ws");
    fs::create_dir_all(&ws).unwrap();
    let file = ws.join("note.txt");
    fs::write(&file, b"hi").unwrap();
    let (command, _script, log) = fake_server_command(&root);
    let mut client = AcpClient::spawn_command(command, &ws).unwrap();
    let mut turn = AcpTurn::default();
    turn.begin_prompt();
    let mut gate = new_gate(AgentTier::ReadWrite, &ws, &root);
    let message = json!({
        "jsonrpc": "2.0",
        "id": 99,
        "method": "session/request_permission",
        "params": {
            "sessionId": "s1",
            "options": [{ "optionId": "allow-once", "kind": "allow_once" }],
            "toolCall": {
                "toolCallId": "p1",
                "title": "Read",
                "kind": "read",
                "status": "pending",
                "locations": [{ "path": file.to_string_lossy() }]
            }
        }
    });
    handle_notification(
        &mut turn,
        &mut client,
        Some("s1"),
        &message,
        &mut gate,
        &mut |_kind, _text| {},
    )
    .unwrap();
    assert!(!turn.security_denied());
    assert!(
        wait_for_log(&log, "allow-once", Duration::from_secs(3)),
        "允许响应必须带 allow_once"
    );
    assert!(!fs::read_to_string(&log).unwrap_or_default().contains("session/cancel"));
    drop(client);
}

#[test]
fn all_gate_denies_unknown_and_normalizes_both_move_endpoints() {
    let root = temp_dir("move-normalized");
    let ws = root.join("doubao-chat");
    fs::create_dir_all(&ws).unwrap();
    let protected = root.join("agent-audit");
    fs::create_dir_all(&protected).unwrap();
    let alias = ws.join("audit-link");
    let mut mklink = std::process::Command::new("cmd");
    mklink
        .args(["/C", "mklink", "/J"])
        .arg(&alias)
        .arg(&protected)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        mklink.creation_flags(0x0800_0000);
    }
    let status = mklink.status().unwrap();
    assert!(status.success());
    let source = ws.join("source.txt").to_string_lossy().to_string();
    let target = alias.join("audit.jsonl").to_string_lossy().to_string();
    let params = json!({"options": [{"optionId": "once", "kind": "allow_once"}]});
    let mut gate = new_gate(AgentTier::All, &ws, &root);
    for (from, to) in [(&source, &target), (&target, &source)] {
        let mut request = tool("move", "Move", None);
        request.raw_input = Some(json!({"source": from, "destination": to}));
        assert_eq!(gate.on_tool_call(&request).reason, "self_protected");
        assert_eq!(gate.on_tool_update(&request, true).decision.reason, "self_protected");
        let value = json!({"toolCallId": "x", "kind": "move", "rawInput": {"source": from, "destination": to}});
        assert_eq!(gate.on_permission_request(&params, &value).reason, "self_protected");
    }
    let unknown = tool("", "Mystery", None);
    assert!(!gate.on_tool_call(&unknown).allow);
    assert!(!gate.on_tool_update(&unknown, true).decision.allow);
    assert!(!gate.on_permission_request(&params, &json!({"toolCallId":"u", "kind":""})).allow);
}
