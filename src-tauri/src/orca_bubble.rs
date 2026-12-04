use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;

use crate::orca_cli::{
    describe_error, now_ms, resolve_cli_path, run_action, run_read, CMD_TIMEOUT,
};
use crate::orca_cli_data::{
    error_health, mark_unreachable_bots, missing_cli_snapshot, parse_bot_names, parse_health,
    scan_approvals, timestamp, truncate_text, unreachable_bot_count, OrcaApprovalItem,
};

/// T-15 气泡提醒的单个事件。id 必须来自 Orca 的稳定标识，不能用文本 hash。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrcaBubbleNotice {
    pub id: String,
    /// approval / question / task_done / task_failed
    pub kind: String,
    pub title: String,
    pub body: String,
    /// high / normal
    pub priority: String,
    pub bot_name: Option<String>,
    pub chat_id: Option<String>,
    pub chat_title: Option<String>,
    pub orca_session_id: Option<String>,
    pub worktree_id: Option<String>,
    pub state: Option<String>,
    pub updated_at: Option<i64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrcaNotifications {
    pub health: crate::orca_cli_data::OrcaHealth,
    pub notices: Vec<OrcaBubbleNotice>,
    /// agent list 是否成功；前端用它判断「历史任务基线」能不能落下。
    pub agent_loaded: bool,
    pub fetched_at: i64,
    pub errors: Vec<String>,
}

/// 把 bot item 的 needs_you 转成气泡事件：有 question 的是「待回复提问」，
/// 没有 question 的（包括 wait 条目）按「待审批」处理。
pub fn parse_item_notices(items: &[OrcaApprovalItem]) -> Vec<OrcaBubbleNotice> {
    items
        .iter()
        .map(|item| {
            let is_question = item
                .question_text
                .as_deref()
                .map(str::trim)
                .map(|text| !text.is_empty())
                .unwrap_or(false);
            let kind = if is_question { "question" } else { "approval" };
            let body = item
                .question_text
                .clone()
                .or_else(|| item.wait_text.clone())
                .or_else(|| item.description.clone())
                .unwrap_or_else(|| "需要你处理这条 Orca 事项".to_string());
            let id = match item.question_event_id.as_deref().map(str::trim) {
                Some(event_id) if !event_id.is_empty() => {
                    format!("item:{}:q:{event_id}", item.uid)
                }
                _ => format!("item:{}", item.uid),
            };
            OrcaBubbleNotice {
                id,
                kind: kind.to_string(),
                title: format!("{} · {}", item.bot_name, item.title),
                body: truncate_text(&body, 240),
                priority: if is_question {
                    "normal".to_string()
                } else {
                    "high".to_string()
                },
                bot_name: Some(item.bot_name.clone()),
                chat_id: item.chat_id.clone(),
                chat_title: item.chat_title.clone(),
                orca_session_id: None,
                worktree_id: None,
                state: item.status.clone(),
                updated_at: item.updated_at,
            }
        })
        .collect()
}

/// 把 `agent list` 里已经结束的 session 转成任务完成/失败气泡。
/// 只认 done/error/failed；working 等中间态不弹，避免普通刷新被当成消息。
pub fn parse_agent_notices(result: &Value) -> Vec<OrcaBubbleNotice> {
    let Some(agents) = result.get("agents").and_then(Value::as_array) else {
        return Vec::new();
    };
    agents
        .iter()
        .filter_map(|agent| {
            let state = agent.get("state").and_then(Value::as_str)?;
            if !matches!(state, "done" | "error" | "failed") {
                return None;
            }
            let session_id = agent.get("orcaSessionId").and_then(Value::as_str)?;
            if session_id.trim().is_empty() {
                return None;
            }
            let agent_name = agent
                .get("agent")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .unwrap_or("Agent");
            let failed = matches!(state, "error" | "failed");
            let kind = if failed { "task_failed" } else { "task_done" };
            let label = if failed { "任务失败" } else { "任务完成" };
            let fallback = agent
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .unwrap_or("Orca 任务已结束");
            let body = agent
                .get("lastAssistantMessage")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .unwrap_or(fallback);
            Some(OrcaBubbleNotice {
                id: format!("agent:{session_id}:{state}"),
                kind: kind.to_string(),
                title: format!("{agent_name} · {label}"),
                body: truncate_text(body, 240),
                priority: "normal".to_string(),
                bot_name: None,
                chat_id: None,
                chat_title: None,
                orca_session_id: Some(session_id.to_string()),
                worktree_id: agent
                    .get("worktreeId")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                state: Some(state.to_string()),
                updated_at: timestamp(agent.get("updatedAt")),
            })
        })
        .collect()
}

fn missing_notifications(message: &str, fetched_at: i64) -> OrcaNotifications {
    OrcaNotifications {
        health: missing_cli_snapshot(message, fetched_at).health,
        notices: Vec::new(),
        agent_loaded: false,
        fetched_at,
        errors: vec![message.to_string()],
    }
}

/// T-15 气泡提醒源：只读 status / bot list / agent list + needs_you 条目。
/// 不读聊天正文、不读终端、不碰账号额度；任何一路失败都静默降级为空通知。
fn build_notifications() -> OrcaNotifications {
    let fetched_at = now_ms();
    let Some(exe) = resolve_cli_path() else {
        return missing_notifications("未检测到 Orca CLI", fetched_at);
    };

    let health = match run_read(
        &exe,
        &["status".to_string(), "--json".to_string()],
        "status",
        CMD_TIMEOUT,
    ) {
        Ok(value) => parse_health(&value, &exe),
        Err(error) => {
            return OrcaNotifications {
                health: error_health("读取 Orca 状态失败"),
                notices: Vec::new(),
                agent_loaded: false,
                fetched_at,
                errors: vec![describe_error("status", &error)],
            };
        }
    };
    // Orca 没运行/运行时不可达/CLI 缺失时，不拿旧缓存或半截数据弹气泡。
    if health.status != "ok" {
        return OrcaNotifications {
            health,
            notices: Vec::new(),
            agent_loaded: false,
            fetched_at,
            errors: Vec::new(),
        };
    }

    let deadline = Instant::now() + Duration::from_secs(20);
    let mut errors = Vec::new();
    let mut notices = Vec::new();

    match run_read(
        &exe,
        &["bot".to_string(), "list".to_string(), "--json".to_string()],
        "bot list",
        CMD_TIMEOUT,
    ) {
        Ok(value) => {
            let bots = parse_bot_names(&value);
            let unreachable = unreachable_bot_count(&value);
            let mut scan = scan_approvals(&exe, &bots, deadline);
            mark_unreachable_bots(&mut scan, unreachable);
            if scan.failed > 0 {
                errors.push(format!(
                    "bot item list: {}/{} 失败",
                    scan.failed, scan.scanned
                ));
            }
            if unreachable > 0 {
                errors.push(format!("bot list: {unreachable} 个 bot 不可达"));
            }
            notices.extend(parse_item_notices(&scan.items));
        }
        Err(error) => errors.push(describe_error("bot list", &error)),
    }

    let agent_loaded = match run_read(
        &exe,
        &[
            "agent".to_string(),
            "list".to_string(),
            "--json".to_string(),
        ],
        "agent list",
        CMD_TIMEOUT,
    ) {
        Ok(value) => {
            notices.extend(parse_agent_notices(&value));
            true
        }
        Err(error) => {
            errors.push(describe_error("agent list", &error));
            false
        }
    };

    OrcaNotifications {
        health,
        notices,
        agent_loaded,
        fetched_at,
        errors,
    }
}

#[tauri::command]
pub async fn orca_notifications() -> Result<OrcaNotifications, String> {
    tauri::async_runtime::spawn_blocking(build_notifications)
        .await
        .map_err(|error| format!("读取 Orca 消息失败：{error}"))
}

/// 点气泡后把对应 bot 的聊天 tab 打开并聚焦；只允许白名单动作。
#[tauri::command]
pub async fn orca_open_chat(bot_name: String, chat_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        run_action(
            vec![
                "bot".to_string(),
                "chats".to_string(),
                "open".to_string(),
                chat_id,
                "--bot".to_string(),
                bot_name,
                "--focus".to_string(),
                "--json".to_string(),
            ],
            "bot chats open",
        )
    })
    .await
    .map_err(|error| format!("打开 Orca 会话失败：{error}"))?
}
