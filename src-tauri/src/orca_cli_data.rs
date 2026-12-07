//! Orca CLI 快照的数据结构与纯解析函数（无进程/无 IO，便于单测）。
//!
//! 待审批只读 `items[]`；额度只读 `rateLimits`；两者都不碰 `counts` / `waiting` / 账号容器。

use crate::orca_cli::{run_read, CMD_TIMEOUT};
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::HashMap,
    path::Path,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Mutex,
    },
    thread,
    time::Instant,
};

const MAX_TEXT_CHARS: usize = 600;
const MAX_WORKERS: usize = 6;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrcaHealth {
    pub status: String,
    pub message: String,
    pub app_running: bool,
    pub runtime_state: Option<String>,
    pub reachable: bool,
    pub connection_state: Option<String>,
    pub graph_state: Option<String>,
    pub app_version: Option<String>,
    pub cli_path: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrcaApprovalItem {
    pub uid: String,
    pub number: Option<i64>,
    pub bot_name: String,
    pub owner: Option<String>,
    pub title: String,
    pub description: Option<String>,
    pub status: Option<String>,
    pub chat_id: Option<String>,
    pub chat_title: Option<String>,
    pub chat_kind: Option<String>,
    pub wait_text: Option<String>,
    pub wait_at: Option<i64>,
    pub question_text: Option<String>,
    pub question_event_id: Option<String>,
    pub updated_at: Option<i64>,
    pub created_at: Option<i64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrcaApprovals {
    pub items: Vec<OrcaApprovalItem>,
    pub scanned_bots: usize,
    pub failed_bots: usize,
    pub message: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrcaTerminal {
    pub handle: String,
    pub title: Option<String>,
    pub connected: bool,
    pub writable: bool,
    pub worktree_id: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrcaRunningAgent {
    pub orca_session_id: String,
    pub agent: String,
    pub state: String,
    pub worktree_id: String,
    pub worktree_name: Option<String>,
    pub repo: Option<String>,
    pub branch: Option<String>,
    pub path: Option<String>,
    pub workspace: Option<String>,
    pub title: Option<String>,
    pub updated_at: Option<i64>,
    pub terminals: Vec<OrcaTerminal>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrcaRunning {
    pub agents: Vec<OrcaRunningAgent>,
    pub truncated: bool,
    pub message: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrcaRateWindow {
    pub used_percent: Option<f64>,
    pub window_minutes: Option<i64>,
    pub resets_at: Option<i64>,
    pub reset_description: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrcaRateLimit {
    pub provider: String,
    pub status: String,
    pub error: Option<String>,
    pub plan_type: Option<String>,
    pub updated_at: Option<i64>,
    pub session: Option<OrcaRateWindow>,
    pub weekly: Option<OrcaRateWindow>,
    pub monthly: Option<OrcaRateWindow>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrcaUsage {
    pub providers: Vec<OrcaRateLimit>,
    pub all_unavailable: bool,
    pub message: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrcaSnapshot {
    pub health: OrcaHealth,
    pub approvals: OrcaApprovals,
    pub running: OrcaRunning,
    pub usage: OrcaUsage,
    pub fetched_at: i64,
    pub errors: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct CliError {
    pub code: String,
    pub message: String,
}

impl CliError {
    pub fn new(code: &str, message: &str) -> Self {
        Self {
            code: code.to_string(),
            message: message.to_string(),
        }
    }
}

pub fn truncate_text(text: &str, limit: usize) -> String {
    let max = limit.min(MAX_TEXT_CHARS);
    if text.chars().count() <= max {
        text.to_string()
    } else {
        text.chars().take(max).collect::<String>() + "…"
    }
}

pub fn truncated_text(value: Option<&Value>, limit: usize) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(|text| truncate_text(text, limit))
}

pub fn timestamp(value: Option<&Value>) -> Option<i64> {
    value.and_then(|item| item.as_i64().or_else(|| item.as_str()?.parse().ok()))
}

pub fn parse_health(result: &Value, cli_path: &Path) -> OrcaHealth {
    let app_running = result
        .pointer("/app/running")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let runtime_state = truncated_text(result.pointer("/runtime/state"), 80);
    let reachable = result
        .pointer("/runtime/reachable")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let connection_state = truncated_text(result.pointer("/runtime/connectionState"), 80);
    let graph_state = truncated_text(result.pointer("/graph/state"), 80);
    let app_version = truncated_text(result.pointer("/runtime/appVersion"), 80);
    let (status, message) = if !app_running {
        ("not_running", "Orca 未运行")
    } else if !reachable {
        ("runtime_unreachable", "Orca 运行时不可达")
    } else if runtime_state.as_deref() != Some("ready") && runtime_state.is_some() {
        ("starting", "Orca 正在启动")
    } else {
        ("ok", "Orca 运行正常")
    };
    OrcaHealth {
        status: status.to_string(),
        message: message.to_string(),
        app_running,
        runtime_state,
        reachable,
        connection_state,
        graph_state,
        app_version,
        cli_path: Some(cli_path.to_string_lossy().to_string()),
    }
}

pub fn error_health(message: &str) -> OrcaHealth {
    OrcaHealth {
        status: "error".to_string(),
        message: message.to_string(),
        app_running: false,
        runtime_state: None,
        reachable: false,
        connection_state: None,
        graph_state: None,
        app_version: None,
        cli_path: None,
    }
}

pub fn missing_cli_snapshot(message: &str, fetched_at: i64) -> OrcaSnapshot {
    OrcaSnapshot {
        health: OrcaHealth {
            status: "cli_missing".to_string(),
            message: message.to_string(),
            app_running: false,
            runtime_state: None,
            reachable: false,
            connection_state: None,
            graph_state: None,
            app_version: None,
            cli_path: None,
        },
        approvals: OrcaApprovals {
            items: Vec::new(),
            scanned_bots: 0,
            failed_bots: 0,
            message: Some("未检测到 Orca CLI".to_string()),
        },
        running: OrcaRunning {
            agents: Vec::new(),
            truncated: false,
            message: Some("未检测到 Orca CLI".to_string()),
        },
        usage: OrcaUsage {
            providers: Vec::new(),
            all_unavailable: true,
            message: Some("未登录/额度不可用".to_string()),
        },
        fetched_at,
        errors: vec![message.to_string()],
    }
}

pub fn parse_bot_names(result: &Value) -> Vec<String> {
    result
        .get("bots")
        .and_then(Value::as_array)
        .map(|bots| {
            bots.iter()
                .filter_map(|bot| bot.get("name").and_then(Value::as_str))
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// `bot list` 里可能同时返回 `bots` 和 `unreachable`；后者必须计入失败，不能当成 0 条审批。
pub fn unreachable_bot_count(result: &Value) -> usize {
    result
        .get("unreachable")
        .and_then(Value::as_array)
        .map(Vec::len)
        .unwrap_or(0)
}

pub fn mark_unreachable_bots(scan: &mut ApprovalScan, unreachable: usize) {
    if unreachable == 0 {
        return;
    }
    scan.scanned = scan.scanned.saturating_add(unreachable);
    scan.failed = scan.failed.saturating_add(unreachable);
    scan.message = Some(if scan.failed >= scan.scanned {
        format!("全部 bot 不可达 {}/{}", scan.failed, scan.scanned)
    } else {
        format!("部分 bot 不可达 {}/{}", scan.failed, scan.scanned)
    });
}

/// 待审批唯一口径：只读 `result.items[]`；`counts` / `waiting` 完全不碰。
pub fn parse_needs_you_items(
    result: &Value,
    bot_name: &str,
) -> Result<Vec<OrcaApprovalItem>, CliError> {
    let items = result
        .get("items")
        .and_then(Value::as_array)
        .ok_or_else(|| CliError::new("invalid_payload", "待审批响应缺少 items 字段"))?;
    let mut output = Vec::new();
    for item in items {
        let Some(uid) = item.get("uid").and_then(Value::as_str) else {
            return Err(CliError::new("invalid_payload", "待审批条目缺少 uid"));
        };
        let chat = item.get("chat");
        let wait = item.get("wait");
        let question = item.get("question");
        output.push(OrcaApprovalItem {
            uid: uid.to_string(),
            number: timestamp(item.get("number")),
            bot_name: bot_name.to_string(),
            owner: truncated_text(item.get("owner"), 120),
            title: truncated_text(item.get("title"), 160)
                .unwrap_or_else(|| "未命名条目".to_string()),
            description: truncated_text(item.get("description"), 600),
            status: truncated_text(item.get("status"), 60),
            chat_id: truncated_text(chat.and_then(|value| value.get("id")), 120),
            chat_title: truncated_text(chat.and_then(|value| value.get("title")), 160),
            chat_kind: truncated_text(chat.and_then(|value| value.get("kind")), 60),
            wait_text: truncated_text(wait.and_then(|value| value.get("text")), 200),
            wait_at: timestamp(wait.and_then(|value| value.get("at"))),
            question_text: truncated_text(question.and_then(|value| value.get("text")), 300),
            question_event_id: truncated_text(question.and_then(|value| value.get("eventId")), 80),
            updated_at: timestamp(item.get("updatedAt")),
            created_at: timestamp(item.get("createdAt")),
        });
    }
    Ok(output)
}


pub struct ApprovalScan {
    pub items: Vec<OrcaApprovalItem>,
    pub scanned: usize,
    pub failed: usize,
    pub message: Option<String>,
}

pub fn scan_approvals_with<F>(bots: &[String], deadline: Instant, run: F) -> ApprovalScan
where
    F: Fn(&str) -> Result<Value, CliError> + Sync,
{
    if bots.is_empty() {
        return ApprovalScan {
            items: Vec::new(),
            scanned: 0,
            failed: 0,
            message: Some("没有可扫描的 bot".to_string()),
        };
    }
    let results = parallel_map(bots, MAX_WORKERS, deadline, |bot| run(bot));
    let mut items = Vec::new();
    let mut failed = 0usize;
    for (bot, result) in bots.iter().zip(results.into_iter()) {
        match result {
            Some(Ok(value)) => match parse_needs_you_items(&value, bot) {
                Ok(mut approval) => items.append(&mut approval),
                Err(_) => failed += 1,
            },
            _ => failed += 1,
        }
    }
    items.sort_by(|left, right| right.updated_at.cmp(&left.updated_at));
    let message = if failed == 0 {
        None
    } else if failed >= bots.len() {
        Some(format!("全部 bot 不可达 {}/{}", failed, bots.len()))
    } else {
        Some(format!("部分 bot 不可达 {}/{}", failed, bots.len()))
    };
    ApprovalScan {
        items,
        scanned: bots.len(),
        failed,
        message,
    }
}

pub fn scan_approvals(exe: &Path, bots: &[String], deadline: Instant) -> ApprovalScan {
    scan_approvals_with(bots, deadline, |bot| {
        let remaining = deadline
            .saturating_duration_since(Instant::now())
            .min(CMD_TIMEOUT);
        if remaining.is_zero() {
            return Err(CliError::new("timeout", "扫描预算已用完"));
        }
        let args = vec![
            "bot".to_string(),
            "item".to_string(),
            "list".to_string(),
            "--bot".to_string(),
            bot.to_string(),
            "--status".to_string(),
            "needs_you".to_string(),
            "--json".to_string(),
        ];
        run_read(exe, &args, "bot item list", remaining)
    })
}

pub struct WorktreeInfo {
    pub display_name: Option<String>,
    pub repo: Option<String>,
    pub branch: Option<String>,
    pub path: Option<String>,
}

pub fn parse_worktrees(result: &Value) -> (HashMap<String, WorktreeInfo>, bool) {
    let mut map = HashMap::new();
    let mut truncated = false;
    if let Some(worktrees) = result.get("worktrees").and_then(Value::as_array) {
        truncated = result
            .get("truncated")
            .and_then(Value::as_bool)
            .unwrap_or(worktrees.len() >= 50);
        for worktree in worktrees {
            let Some(id) = worktree.get("worktreeId").and_then(Value::as_str) else {
                continue;
            };
            map.insert(
                id.to_string(),
                WorktreeInfo {
                    display_name: truncated_text(worktree.get("displayName"), 160),
                    repo: truncated_text(worktree.get("repo"), 120),
                    branch: truncated_text(worktree.get("branch"), 120),
                    path: truncated_text(worktree.get("path"), 400),
                },
            );
        }
    }
    (map, truncated)
}

pub fn parse_terminals(result: &Value, requested_worktree: &str) -> Vec<OrcaTerminal> {
    let Some(terminals) = result.get("terminals").and_then(Value::as_array) else {
        return Vec::new();
    };
    terminals
        .iter()
        .filter_map(|terminal| {
            let handle = terminal.get("handle").and_then(Value::as_str)?;
            if !handle.starts_with("term_") {
                return None;
            }
            Some(OrcaTerminal {
                handle: handle.to_string(),
                title: truncated_text(terminal.get("title"), 160),
                connected: terminal
                    .get("connected")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                writable: terminal
                    .get("writable")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                worktree_id: terminal
                    .get("worktreeId")
                    .and_then(Value::as_str)
                    .unwrap_or(requested_worktree)
                    .to_string(),
            })
        })
        .collect()
}

pub fn agents_truncated(result: &Value) -> bool {
    result
        .get("truncated")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

pub fn parse_working_agents(result: &Value) -> Vec<OrcaRunningAgent> {
    let Some(agents) = result.get("agents").and_then(Value::as_array) else {
        return Vec::new();
    };
    agents
        .iter()
        .filter(|agent| agent.get("state").and_then(Value::as_str) == Some("working"))
        .filter_map(|agent| {
            let orca_session_id = agent.get("orcaSessionId").and_then(Value::as_str)?;
            let worktree_id = agent
                .get("worktreeId")
                .and_then(Value::as_str)
                .unwrap_or("");
            Some(OrcaRunningAgent {
                orca_session_id: orca_session_id.to_string(),
                agent: agent
                    .get("agent")
                    .and_then(Value::as_str)
                    .unwrap_or("agent")
                    .to_string(),
                state: "working".to_string(),
                worktree_id: worktree_id.to_string(),
                worktree_name: None,
                repo: None,
                branch: None,
                path: None,
                workspace: truncated_text(agent.get("workspace"), 160),
                title: truncated_text(agent.get("title"), 160),
                updated_at: timestamp(agent.get("updatedAt")),
                terminals: Vec::new(),
            })
        })
        .collect()
}

pub fn parse_rate_window(value: Option<&Value>) -> Option<OrcaRateWindow> {
    let value = value?.as_object()?;
    Some(OrcaRateWindow {
        used_percent: value.get("usedPercent").and_then(Value::as_f64),
        window_minutes: value.get("windowMinutes").and_then(Value::as_i64),
        resets_at: value.get("resetsAt").and_then(Value::as_i64),
        reset_description: truncated_text(value.get("resetDescription"), 80),
    })
}

pub fn parse_rate_limits(result: &Value) -> OrcaUsage {
    let Some(limits) = result.get("rateLimits").and_then(Value::as_object) else {
        return OrcaUsage {
            providers: Vec::new(),
            all_unavailable: true,
            message: Some("未登录/额度不可用".to_string()),
        };
    };
    let mut providers = Vec::new();
    for (key, value) in limits {
        let Some(value) = value.as_object() else {
            continue;
        };
        // `rateLimits` 里还混着配置开关、目标机器和账号容器（布尔/数组/无 status 的对象），
        // 只有真正带 status 或 provider 的条目才是额度。
        if value.get("status").and_then(Value::as_str).is_none()
            && value.get("provider").and_then(Value::as_str).is_none()
        {
            continue;
        }
        let provider = value
            .get("provider")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .unwrap_or(key)
            .to_string();
        // 只取额度字段；账号容器和邮箱不进入快照。
        providers.push(OrcaRateLimit {
            provider,
            status: value
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("unavailable")
                .to_string(),
            error: truncated_text(value.get("error"), 200),
            plan_type: truncated_text(value.get("planType"), 60),
            updated_at: value.get("updatedAt").and_then(Value::as_i64),
            session: parse_rate_window(value.get("session")),
            weekly: parse_rate_window(value.get("weekly")),
            monthly: parse_rate_window(value.get("monthly")),
        });
    }
    providers.sort_by(|left, right| left.provider.cmp(&right.provider));
    let all_unavailable = providers.iter().all(|provider| provider.status != "ok");
    OrcaUsage {
        providers,
        all_unavailable,
        message: if all_unavailable {
            Some("未登录/额度不可用".to_string())
        } else {
            None
        },
    }
}

pub fn parallel_map<T, R, F>(
    items: &[T],
    workers: usize,
    deadline: Instant,
    job: F,
) -> Vec<Option<R>>
where
    T: Sync,
    R: Send,
    F: Fn(&T) -> R + Sync,
{
    if items.is_empty() {
        return Vec::new();
    }
    let results: Mutex<Vec<Option<R>>> = Mutex::new((0..items.len()).map(|_| None).collect());
    let next = AtomicUsize::new(0);
    let results_ref = &results;
    let next_ref = &next;
    let job_ref = &job;
    thread::scope(|scope| {
        for _ in 0..workers.max(1).min(items.len()) {
            scope.spawn(move || loop {
                if Instant::now() >= deadline {
                    break;
                }
                let index = next_ref.fetch_add(1, Ordering::SeqCst);
                if index >= items.len() {
                    break;
                }
                let value = job_ref(&items[index]);
                if let Ok(mut slots) = results_ref.lock() {
                    if let Some(slot) = slots.get_mut(index) {
                        *slot = Some(value);
                    }
                }
            });
        }
    });
    results
        .into_inner()
        .unwrap_or_else(|error| error.into_inner())
}
