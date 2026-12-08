use super::*;
use crate::orca_bubble::{parse_agent_notices, parse_item_notices};
use crate::orca_cli_data::{
    agents_truncated, mark_unreachable_bots, missing_cli_snapshot, parse_health,
    parse_needs_you_items, parse_rate_limits, scan_approvals_with, unreachable_bot_count, CliError,
};
use crate::orca_cli_worktree::{
    normalize_worktree_path, path_is_same_or_beneath, pick_git_worktree_for_folder_path,
    validate_worktree_id,
};
use serde_json::json;
use std::path::Path;
use std::time::{Duration, Instant};

#[test]
fn read_whitelist_accepts_only_read_commands() {
    assert!(is_allowed_read_args(&["status", "--json"]));
    assert!(is_allowed_read_args(&["bot", "list", "--json"]));
    assert!(is_allowed_read_args(&[
        "bot",
        "item",
        "list",
        "--bot",
        "maltese-dev",
        "--status",
        "needs_you",
        "--json"
    ]));
    assert!(is_allowed_read_args(&[
        "bot", "item", "show", "uid-1", "--json"
    ]));
    assert!(is_allowed_read_args(&["agent", "list", "--json"]));
    assert!(is_allowed_read_args(&[
        "worktree", "ps", "--json", "--limit", "50"
    ]));
    assert!(is_allowed_read_args(&[
        "worktree",
        "show",
        "--worktree",
        "folder:abc",
        "--json"
    ]));
    assert!(is_allowed_read_args(&["worktree", "list", "--json"]));
    assert!(!is_allowed_read_args(&[
        "worktree",
        "show",
        "--worktree",
        "folder:abc"
    ]));
    assert!(!is_allowed_read_args(&[
        "worktree",
        "list",
        "--repo",
        "id:x",
        "--json"
    ]));
    assert!(is_allowed_read_args(&[
        "terminal",
        "list",
        "--worktree",
        "folder:abc",
        "--json"
    ]));
    assert!(is_allowed_read_args(&["account", "list", "--json"]));

    assert!(!is_allowed_read_args(&[
        "bot", "item", "set", "uid-1", "--status", "done"
    ]));
    assert!(!is_allowed_read_args(&[
        "terminal",
        "send",
        "--terminal",
        "term_x"
    ]));
    assert!(!is_allowed_read_args(&["account", "add"]));
    assert!(!is_allowed_read_args(&[
        "worktree",
        "rm",
        "--worktree",
        "x"
    ]));
    assert!(!is_allowed_read_args(&[
        "bot", "item", "list", "--bot", "x", "--status", "waiting", "--json"
    ]));
    assert!(!is_allowed_read_args(&["status", "--json", "&&", "calc"]));
    assert!(!is_allowed_read_args(&[
        "bot", "item", "list", "--bot", "--status", "x"
    ]));
}

#[test]
fn activate_worktree_rejects_folder_workspaces() {
    // folder 工作区不直接进 activate；需要走 orca_open_worktree 先解析。
    let error = validate_worktree_id("folder:abc").expect_err("folder id must be rejected");
    assert!(error.contains("Orca 侧边栏"), "{error}");
    assert!(validate_worktree_id("").is_err());
    assert!(validate_worktree_id("   ").is_err());

    // 真实 git worktree id 必须原样保留。
    let id = "63662d88-42a7-4ff9-b946-34da9f249b8e::E:/Maltese";
    assert_eq!(validate_worktree_id(id).unwrap(), id);
    assert_eq!(
        validate_worktree_id("  folder:abc  ").unwrap_err(),
        "文件夹工作区不能直接激活，请先解析成 Git 工作树；解析失败时请从 Orca 侧边栏打开该工作区。"
    );
}

#[test]
fn folder_path_resolves_to_most_specific_git_worktree() {
    let worktrees = vec![
        json!({"id": "repo-a::E:/Maltese", "path": "E:/Maltese"}),
        json!({"id": "repo-a::E:/Maltese/sub", "path": "E:/Maltese/sub"}),
        json!({"id": "folder:abc", "path": "E:/Maltese/sub/deep"}),
        json!({"id": "repo-b::C:/Other", "path": "C:/Other"}),
    ];

    // 文件夹在某个工作树内部时取最长（最具体）的祖先，不能被 folder 行抢走。
    assert_eq!(
        pick_git_worktree_for_folder_path(&worktrees, "E:\\Maltese\\sub\\deep"),
        Some("repo-a::E:/Maltese/sub".to_string())
    );
    // 没有更具体的匹配时回退到仓库主工作树。
    assert_eq!(
        pick_git_worktree_for_folder_path(&worktrees, "E:/Maltese/other"),
        Some("repo-a::E:/Maltese".to_string())
    );
    // 前缀必须落在路径分隔符上，E:/Maltese-other 不能误匹配 E:/Maltese。
    assert_eq!(
        pick_git_worktree_for_folder_path(&worktrees, "E:/Maltese-other"),
        None
    );
    assert_eq!(
        pick_git_worktree_for_folder_path(&worktrees, "C:/Users/Administrator"),
        None
    );
    assert_eq!(pick_git_worktree_for_folder_path(&worktrees, ""), None);
}

#[test]
fn folder_path_normalization_handles_windows_forms() {
    assert_eq!(
        normalize_worktree_path(r"\\?\E:\Maltese\Sub\"),
        "e:/maltese/sub"
    );
    assert_eq!(normalize_worktree_path("E:/Maltese/Sub/"), "e:/maltese/sub");
    assert_eq!(normalize_worktree_path("C:\\"), "c:/");
    assert!(path_is_same_or_beneath("c:/", "c:/foo"));
    assert!(path_is_same_or_beneath("c:/foo", "c:/foo/bar"));
    assert!(!path_is_same_or_beneath("c:/foo", "c:/foobar"));
}

#[test]
fn action_whitelist_accepts_only_click_actions() {
    assert!(is_allowed_action_args(&[
        "worktree",
        "activate",
        "--worktree",
        "folder:abc",
        "--json"
    ]));
    assert!(is_allowed_action_args(&[
        "terminal",
        "switch",
        "--terminal",
        "term_abc123",
        "--json"
    ]));
    assert!(is_allowed_action_args(&["open"]));
    assert!(is_allowed_action_args(&["open", "--json"]));

    assert!(!is_allowed_action_args(&[
        "worktree",
        "rm",
        "--worktree",
        "folder:abc"
    ]));
    assert!(!is_allowed_action_args(&[
        "terminal",
        "send",
        "--terminal",
        "term_abc123"
    ]));
    assert!(!is_allowed_action_args(&[
        "account",
        "select",
        "--account",
        "x"
    ]));
    assert!(!is_allowed_action_args(&[
        "terminal",
        "switch",
        "--terminal",
        "pane_abc"
    ]));
    assert!(is_allowed_action_args(&[
        "bot",
        "chats",
        "open",
        "chat-1",
        "--bot",
        "maltese-dev-3",
        "--focus",
        "--json"
    ]));
    assert!(!is_allowed_action_args(&[
        "bot",
        "chats",
        "open",
        "--help",
        "--bot",
        "maltese-dev-3",
        "--focus",
        "--json"
    ]));
}

#[test]
fn envelope_parses_ok_and_error() {
    let value = parse_envelope(br#"{"ok":true,"result":{"app":{"running":true}}}"#).unwrap();
    assert_eq!(value.pointer("/app/running"), Some(&json!(true)));

    let error = parse_envelope(
        r#"{"ok":false,"error":{"code":"NO_LOGIN","message":"请先登录"}}"#.as_bytes(),
    )
    .unwrap_err();
    assert_eq!(error.code, "cli_error");
    assert!(error.message.contains("登录"));

    let invalid = parse_envelope(b"not json").unwrap_err();
    assert_eq!(invalid.code, "invalid_json");
}

#[test]
fn needs_you_reads_items_only_and_never_counts_or_waiting() {
    let value = json!({
        "items": [
            {"uid": "u1", "number": 1, "title": "A", "status": "needs_you", "updatedAt": 10},
            {"uid": "u2", "number": 2, "title": "B", "status": "needs_you", "updatedAt": 20}
        ],
        "counts": {"waiting": 9, "done": 3}
    });
    let items = parse_needs_you_items(&value, "bot-a").unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0].bot_name, "bot-a");
    assert_eq!(items[0].updated_at, Some(10));

    let empty = json!({"items": [], "counts": {"waiting": 9}});
    assert_eq!(parse_needs_you_items(&empty, "bot-a").unwrap().len(), 0);

    // 缺少 items 字段时必须报错，不能当成 0 条审批。
    let malformed = json!({"counts": {"waiting": 3}});
    assert!(parse_needs_you_items(&malformed, "bot-a").is_err());
}

#[test]
fn item_notices_use_question_event_id_and_keep_priority() {
    let value = json!({
        "items": [
            {
                "uid": "u1",
                "title": "T-15 排版",
                "status": "needs_you",
                "chat": {"id": "chat-1", "title": "Home"},
                "question": {"eventId": "e1", "text": "按这个方向实现吗？"},
                "updatedAt": 10
            },
            {
                "uid": "u2",
                "title": "合并审批",
                "status": "needs_you",
                "chat": {"id": "chat-2"},
                "wait": {"text": "等待主人确认", "at": 20},
                "updatedAt": 20
            }
        ]
    });
    let items = parse_needs_you_items(&value, "bot-a").unwrap();
    assert_eq!(items[0].question_event_id.as_deref(), Some("e1"));
    assert_eq!(items[0].question_text.as_deref(), Some("按这个方向实现吗？"));
    let notices = parse_item_notices(&items);
    assert_eq!(notices[0].id, "item:u1:q:e1");
    assert_eq!(notices[0].kind, "question");
    assert_eq!(notices[0].priority, "normal");
    assert_eq!(notices[0].chat_id.as_deref(), Some("chat-1"));
    assert_eq!(notices[1].id, "item:u2");
    assert_eq!(notices[1].kind, "approval");
    assert_eq!(notices[1].priority, "high");
}

#[test]
fn agent_notices_skip_working_and_mark_done_and_failed() {
    let value = json!({
        "agents": [
            {
                "orcaSessionId": "s1",
                "agent": "Codex",
                "state": "done",
                "updatedAt": 30,
                "title": "修复 T-15",
                "lastAssistantMessage": "已完成，等 QA。"
            },
            {
                "orcaSessionId": "s2",
                "agent": "Kimi",
                "state": "working",
                "updatedAt": 31
            },
            {
                "orcaSessionId": "s3",
                "agent": "Codex",
                "state": "failed",
                "updatedAt": 32,
                "title": "构建失败"
            }
        ]
    });
    let notices = parse_agent_notices(&value);
    assert_eq!(notices.len(), 2);
    assert_eq!(notices[0].id, "agent:s1:done");
    assert_eq!(notices[0].kind, "task_done");
    assert_eq!(notices[0].title, "Codex · 任务完成");
    assert_eq!(notices[1].id, "agent:s3:failed");
    assert_eq!(notices[1].kind, "task_failed");
    assert_eq!(notices[1].body, "构建失败");
}

#[test]
fn partial_bot_failure_is_not_zero_approvals() {
    let bots = vec!["a".to_string(), "b".to_string(), "c".to_string()];
    let scan = scan_approvals_with(
        &bots,
        Instant::now() + Duration::from_secs(5),
        |bot| match bot {
            "a" => Ok(json!({"items": [{"uid": "u1", "title": "A"}]})),
            "b" => Ok(json!({"items": []})),
            _ => Err(CliError::new("exit", "Orca CLI 退出码 1")),
        },
    );
    assert_eq!(scan.items.len(), 1);
    assert_eq!(scan.scanned, 3);
    assert_eq!(scan.failed, 1);
    assert_eq!(scan.message.as_deref(), Some("部分 bot 不可达 1/3"));
}

#[test]
fn unreachable_bots_are_counted_as_failures() {
    let bot_list = json!({
        "bots": [{"name": "a"}],
        "unreachable": [{"name": "b"}, {"name": "c"}]
    });
    assert_eq!(unreachable_bot_count(&bot_list), 2);

    let mut scan = scan_approvals_with(
        &["a".to_string()],
        Instant::now() + Duration::from_secs(5),
        |_| Ok(json!({"items": []})),
    );
    mark_unreachable_bots(&mut scan, 2);
    assert_eq!(scan.scanned, 3);
    assert_eq!(scan.failed, 2);
    assert_eq!(scan.message.as_deref(), Some("部分 bot 不可达 2/3"));

    let no_bots: Vec<String> = Vec::new();
    let mut all = scan_approvals_with(&no_bots, Instant::now() + Duration::from_secs(5), |_| {
        Ok(json!({"items": []}))
    });
    mark_unreachable_bots(&mut all, 2);
    assert_eq!(all.scanned, 2);
    assert_eq!(all.failed, 2);
    assert_eq!(all.message.as_deref(), Some("全部 bot 不可达 2/2"));
}

#[test]
fn agent_truncated_flag_is_honored() {
    assert!(agents_truncated(&json!({"agents": [], "truncated": true})));
    assert!(!agents_truncated(&json!({"agents": []})));
}

#[test]
fn rate_limits_map_unavailable_without_tokens() {
    let value = json!({
        "rateLimits": {
            "claude": {"provider": "claude", "status": "unavailable", "error": "No subscription plan", "session": null},
            "codex": {
                "provider": "codex",
                "status": "ok",
                "planType": "plus",
                "session": {"usedPercent": 73.0, "windowMinutes": 300, "resetsAt": 1, "resetDescription": "13:06"},
                "weekly": null,
                "monthly": null
            },
            // 真实 `rateLimits` 里混着配置开关、目标机器和账号容器，不能当额度卡展示。
            "minimaxCookieConfigured": true,
            "codexTarget": {"runtime": "local", "wslDistro": null},
            "inactiveClaudeAccounts": [],
        }
    });
    let usage = parse_rate_limits(&value);
    assert_eq!(usage.providers.len(), 2);
    assert!(usage
        .providers
        .iter()
        .all(|item| item.provider == "claude" || item.provider == "codex"));
    assert!(!usage.all_unavailable);
    let codex = usage
        .providers
        .iter()
        .find(|item| item.provider == "codex")
        .unwrap();
    assert_eq!(
        codex
            .session
            .as_ref()
            .and_then(|window| window.used_percent),
        Some(73.0)
    );

    let all_unavailable = parse_rate_limits(&json!({
        "rateLimits": {
            "claude": {"status": "unavailable"},
            "kimi": {"status": "unavailable"}
        }
    }));
    assert!(all_unavailable.all_unavailable);
    assert_eq!(
        all_unavailable.message.as_deref(),
        Some("未登录/额度不可用")
    );
    let serialized = serde_json::to_string(&usage).unwrap();
    assert!(!serialized.contains("token"));
    assert!(!serialized.contains("@"));
}

#[test]
fn missing_cli_snapshot_has_empty_states() {
    let snapshot = missing_cli_snapshot("未检测到 Orca CLI", 42);
    assert_eq!(snapshot.health.status, "cli_missing");
    assert!(snapshot.health.cli_path.is_none());
    assert!(snapshot.approvals.items.is_empty());
    assert!(snapshot.running.agents.is_empty());
    assert!(snapshot.usage.all_unavailable);
    assert_eq!(snapshot.fetched_at, 42);
    assert!(snapshot.errors[0].contains("Orca CLI"));

    let value = serde_json::to_value(&snapshot).unwrap();
    for key in [
        "health",
        "approvals",
        "running",
        "usage",
        "fetchedAt",
        "errors",
    ] {
        assert!(value.get(key).is_some(), "missing key {key}");
    }
    assert!(value["approvals"].get("counts").is_none());
    assert!(value["approvals"].get("waiting").is_none());
}

#[test]
fn health_maps_not_running_and_runtime_unreachable() {
    let running = json!({
        "app": {"running": true},
        "runtime": {"state": "ready", "reachable": true, "connectionState": "connected", "appVersion": "1.4.288"},
        "graph": {"state": "ready"}
    });
    assert_eq!(
        parse_health(&running, Path::new("C:/orca.exe")).status,
        "ok"
    );

    let stopped =
        json!({"app": {"running": false}, "runtime": {"state": "stopped", "reachable": false}});
    assert_eq!(
        parse_health(&stopped, Path::new("C:/orca.exe")).status,
        "not_running"
    );

    let unreachable =
        json!({"app": {"running": true}, "runtime": {"state": "ready", "reachable": false}});
    assert_eq!(
        parse_health(&unreachable, Path::new("C:/orca.exe")).status,
        "runtime_unreachable"
    );
}

#[cfg(windows)]
#[test]
fn command_timeout_is_reported() {
    let args = vec!["/C".to_string(), "ping -n 3 127.0.0.1 > NUL".to_string()];
    let started = Instant::now();
    let run = run_cli(
        Path::new("cmd.exe"),
        &args,
        Duration::from_millis(150),
        "timeout-test",
    )
    .unwrap();
    assert!(run.timed_out);
    assert!(started.elapsed() < Duration::from_secs(4));
}

/// 本机 Orca 在线时才跑：确认真实 CLI 能被解析、快照能返回，且待审批只来自 items[]。
#[test]
#[ignore = "需要本机 Orca 在线"]
fn live_snapshot_reads_real_orca() {
    let snapshot = build_snapshot(true);
    assert_ne!(snapshot.health.status, "cli_missing");
    assert!(snapshot.health.cli_path.is_some());
    assert!(snapshot.approvals.scanned_bots > 0 || snapshot.approvals.message.is_some());
    if snapshot.approvals.failed_bots == 0 {
        assert!(snapshot
            .approvals
            .items
            .iter()
            .all(|item| item.status.as_deref() != Some("waiting")));
    }
    let serialized = serde_json::to_string(&snapshot).unwrap();
    assert!(!serialized.contains("token"));
}
