//! T-46：豆包 CLI 权限模式的一次性探针（缓存 10 分钟）。
//!
//! 设置页切换只读/读写前需要知道账号是否支持 `default`；2.38.4 的 `session/new`
//! 不返回 `modes`，此时结果里的 `available_modes` 为空，表示“未知”，聊天时会按
//! 实际握手结果再 fail-closed 判定。探针使用独立的 ACP 进程，结束立即杀进程树，
//! 不读写聊天数据、不改生产目录内容。

use serde::Serialize;
use serde_json::json;
use std::{
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

use crate::doubao_acp::{
    parse_session_modes, AcpClient, RecvResult, ACP_PROTOCOL_VERSION, CLIENT_NAME, CLIENT_VERSION,
};

pub const PROBE_CACHE_TTL: Duration = Duration::from_secs(600);
const PROBE_TIMEOUT: Duration = Duration::from_secs(25);

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeSnapshot {
    pub current_mode: String,
    pub available_modes: Vec<String>,
    pub probed_at: String,
}

fn cache() -> &'static Mutex<Option<(Instant, ProbeSnapshot)>> {
    static CACHE: OnceLock<Mutex<Option<(Instant, ProbeSnapshot)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

pub fn cached() -> Option<ProbeSnapshot> {
    let guard = cache().lock().ok()?;
    let (at, snapshot) = guard.as_ref()?;
    if at.elapsed() > PROBE_CACHE_TTL {
        return None;
    }
    Some(snapshot.clone())
}

fn store(snapshot: &ProbeSnapshot) {
    if let Ok(mut guard) = cache().lock() {
        *guard = Some((Instant::now(), snapshot.clone()));
    }
}

/// 强制/缓存探针。CLI 未安装或未登录时返回可读错误，由调用方决定是否降级。
pub fn probe(force: bool) -> Result<ProbeSnapshot, String> {
    if !force {
        if let Some(snapshot) = cached() {
            return Ok(snapshot);
        }
    }
    let cli = crate::doubao_chat::doubao_cli()?;
    let workspace = crate::agent_permission::default_workspace();
    std::fs::create_dir_all(&workspace)
        .map_err(|error| format!("无法创建探测工作目录：{error}"))?;
    let snapshot = probe_with(&cli, &workspace, PROBE_TIMEOUT)?;
    store(&snapshot);
    Ok(snapshot)
}

/// 测试入口：调用方指定 CLI 路径与工作目录（可以是 fake ACP server）。
pub fn probe_with(cli: &Path, workspace: &Path, timeout: Duration) -> Result<ProbeSnapshot, String> {
    let mut client = AcpClient::spawn(cli, workspace, None)?;
    let deadline = Instant::now() + timeout;
    let result = probe_handshake(&mut client, workspace, deadline);
    drop(client);
    result
}

/// 测试入口：调用方完全控制子进程命令（fake ACP server），不经过 `doubao acp serve`。
pub fn probe_with_command(
    command: std::process::Command,
    workspace: &Path,
    timeout: Duration,
) -> Result<ProbeSnapshot, String> {
    let mut client = AcpClient::spawn_command(command, workspace)?;
    let deadline = Instant::now() + timeout;
    let result = probe_handshake(&mut client, workspace, deadline);
    drop(client);
    result
}

fn probe_handshake(
    client: &mut AcpClient,
    workspace: &Path,
    deadline: Instant,
) -> Result<ProbeSnapshot, String> {
    client.send_request(
        1,
        "initialize",
        json!({
            "protocolVersion": ACP_PROTOCOL_VERSION,
            "clientCapabilities": {
                "fs": { "readTextFile": false, "writeTextFile": false },
                "terminal": false
            },
            "clientInfo": { "name": CLIENT_NAME, "version": CLIENT_VERSION }
        }),
    )?;
    let init = wait_for_id(client, 1, deadline, "初始化权限探测")?;
    let init_result = init.get("result").unwrap_or(&init);
    let mut modes = parse_session_modes(init_result);
    // session/new 的 modes 更权威（2.39.2）；初始化结果只在 session/new 缺失时兜底。
    client.send_request(
        2,
        "session/new",
        json!({ "cwd": workspace, "mcpServers": [] }),
    )?;
    let session = wait_for_id(client, 2, deadline, "探测权限模式")?;
    let session_result = session.get("result").unwrap_or(&session);
    if let Some(session_modes) = parse_session_modes(session_result) {
        modes = Some(session_modes);
    }
    let (current_mode, available_modes) = match modes {
        Some(modes) => (modes.current_mode_id, modes.available_mode_ids),
        None => (String::new(), Vec::new()),
    };
    Ok(ProbeSnapshot {
        current_mode,
        available_modes,
        probed_at: format!(
            "unix:{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_secs())
                .unwrap_or(0)
        ),
    })
}

fn wait_for_id(
    client: &mut AcpClient,
    id: u64,
    deadline: Instant,
    context: &str,
) -> Result<serde_json::Value, String> {
    loop {
        let now = Instant::now();
        if now >= deadline {
            return Err(format!("豆包 CLI 超过 {} 秒没有完成{context}。", PROBE_TIMEOUT.as_secs()));
        }
        let remaining = deadline.saturating_duration_since(now);
        match client.recv(remaining.min(Duration::from_millis(100))) {
            RecvResult::Timeout => continue,
            RecvResult::Closed => return Err(format!("豆包 CLI 在{context}时关闭了连接。")),
            RecvResult::Message(message) => {
                if message.get("id").and_then(serde_json::Value::as_u64) == Some(id) {
                    if let Some(error) = message.get("error") {
                        let info = crate::doubao_acp::parse_acp_error(error);
                        return Err(info.message);
                    }
                    return Ok(message);
                }
                if message.get("method").and_then(serde_json::Value::as_str) == Some("session/request_permission") {
                    if let Some(request_id) = message.get("id").cloned() {
                        let _ = client.send(&json!({
                            "jsonrpc": "2.0",
                            "id": request_id,
                            "result": { "outcome": { "outcome": "cancelled" } }
                        }));
                    }
                }
            }
        }
    }
}

#[tauri::command]
pub async fn agent_permission_probe(
    app: tauri::AppHandle,
    cli_id: Option<String>,
    force: Option<bool>,
) -> Result<crate::agent_permission::AgentPermissionStatus, String> {
    use tauri::Emitter;
    let cli_id = crate::agent_permission::normalize_cli_id(cli_id.as_deref().unwrap_or("doubao"));
    if cli_id != "doubao" {
        return Ok(crate::agent_permission::status_for(&cli_id));
    }
    let force = force.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || probe(force))
        .await
        .map_err(|error| format!("权限模式探测线程失败：{error}"))??;
    let status = crate::agent_permission::status_for(&cli_id);
    let _ = app.emit(crate::agent_permission::PERMISSIONS_EVENT, &status);
    Ok(status)
}

/// 设置页切换档位。读策略/写策略/审计都在 Rust；前端传参只是“期望值”。
///
/// 放在探针模块是因为只读/读写开档前要先确认账号支持 default；`agent_permission`
/// 本身保持纯策略与持久化，不依赖 CLI 探测。
#[tauri::command]
pub async fn agent_permission_set_tier(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    cli_id: String,
    tier: String,
    confirm_token: Option<String>,
) -> Result<crate::agent_permission::AgentPermissionStatus, String> {
    use tauri::Emitter;
    let caller = crate::agent_permission::tier_caller(&window)?;
    let cli_id = crate::agent_permission::normalize_cli_id(&cli_id);
    let parsed = crate::agent_permission::AgentTier::parse(&tier)
        .ok_or_else(|| format!("未知档位：{tier}"))?;
    tauri::async_runtime::spawn_blocking(move || {
        let current_policy = crate::agent_permission::resolve_policy(&cli_id);
        let current_tier = crate::agent_permission::runtime_tier(&current_policy)
            .unwrap_or(crate::agent_permission::AgentTier::Strict);
        if parsed > current_tier && cli_id == "doubao"
            && matches!(
                parsed,
                crate::agent_permission::AgentTier::ReadOnly
                    | crate::agent_permission::AgentTier::ReadWrite
            )
        {
            match probe(true) {
                Ok(snapshot) => {
                    let available = &snapshot.available_modes;
                    if !available.is_empty()
                        && !available
                            .iter()
                            .any(|mode| mode.eq_ignore_ascii_case("default"))
                    {
                        return Err(
                            "当前豆包账号仅支持自动权限模式，只读 / 读写档不可用；请保持严格，或换企业 / 标准账号。"
                                .to_string(),
                        );
                    }
                }
                // 探针失败不阻断保存：下一轮聊天会再次校验，auto-only 账号会直接 Fatal。
                Err(error) => {
                    eprintln!("AGENT_PERMISSION_PROBE_WARN cli={cli_id} error={error}");
                }
            }
        }
        let _policy = crate::agent_permission::apply_tier_from_window(
            &cli_id, parsed, confirm_token.as_deref(), caller,
        )?;
        let status = crate::agent_permission::status_for(&cli_id);
        let _ = app.emit(crate::agent_permission::PERMISSIONS_EVENT, &status);
        Ok(status)
    })
    .await
    .map_err(|error| format!("切换权限档位线程失败：{error}"))?
}

/// 保存用户授权的只读目录。路径规范化、敏感目录与受保护路径校验全部在 Rust。
#[tauri::command]
pub fn agent_permission_set_read_roots(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    cli_id: Option<String>,
    paths: Vec<String>,
) -> Result<crate::agent_permission::AgentPermissionStatus, String> {
    use tauri::Emitter;
    let cli_id = cli_id.unwrap_or_else(|| "doubao".to_string());
    let owner = crate::agent_permission::settings_caller(&window)?;
    let policy = crate::agent_permission::set_read_roots_from_window(&cli_id, &paths, owner)?;
    let status = crate::agent_permission::status_for(&policy.cli_id);
    let _ = app.emit(crate::agent_permission::PERMISSIONS_EVENT, &status);
    Ok(status)
}

/// 供设置页显示的 CLI 路径（不暴露用户名之外的额外信息）。
pub fn cli_path() -> Option<PathBuf> {
    crate::doubao_chat::doubao_cli().ok()
}
