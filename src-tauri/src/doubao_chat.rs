//! 桌面宠物 ↔ 本机豆包 CLI（`doubao`）的轻量聊天桥。
//!
//! 安全边界（P1）：
//!
//! - 启动先不带 `--permission-mode` 做模式发现：优先 `default`；仅受限账号 `auto`
//!   条件回退，永不使用 `bypass_permissions` / `-y`。
//! - 走 `doubao acp serve`，不再走 `-p` 无人值守模式。
//!   ACP 下所有有副作用的工具都必须先发 `session/request_permission`，客户端一律拒绝；
//!   `tool_call` 事件在工具执行**之前**到达，收到就立即 `session/cancel`，连只读
//!   `Read` 也会被拦下（实测取消后 `tool_call_update` 变为 failed，内容不会返回）。
//! - 聊天工作目录固定为 `<数据目录>\doubao-chat`，不接受调用方传入任意目录。
//! - `session/load` 会把历史整段回放成 `session/update`：本轮 `session/prompt` 发出
//!   （`begin_prompt`）之前的事件一律丢弃，历史正文不并进本轮、不推 delta、不置拒绝；
//!   只有本轮 `pending` / `in_progress` 的 `tool_call` 才算调用。
//! - 首正文 / 空窗 / 总时长都有硬超时；「停止生成」会发 `session/cancel` 再**单进程**
//!   强杀本次 spawn 的 `acp serve`。绝不用 `taskkill /T` 杀整棵树：豆包 CLI 2.38.4 的
//!   `doubao.exe --type=service` 是全机共享守护进程，杀树会连带打死其它 CLI 会话。
//! - 错误统一给中文可操作提示，前端按错误码展示下一步；不再有静默回退 DSH 的分支。
//!
//! 能力边界：豆包后端只做闲聊，不提供文件/命令/技能工具；多轮会话仍按 ACP 的
//! `sessionId` 续接（`session/load`）。

use serde::Serialize;
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};

use crate::doubao_acp::{
    handle_notification, mode_unavailable, parse_acp_error, parse_session_info, set_mode_retryable,
    AcpClient, AcpErrorInfo, PermissionAction, PermissionMode, PermissionStartup, SessionModes,
    ACP_PROTOCOL_VERSION, CLIENT_NAME, CLIENT_VERSION,
};
use crate::doubao_cli_status::run_capture;
use crate::{
    agent_permission::{AgentTier, ChatPolicySnapshot},
    doubao_permission::{permission_action_for, DoubaoGate},
};

mod process;
mod recovery;
mod run;
pub(crate) use process::{cli_detail, kill_child_process, looks_like_missing_session};
#[cfg(test)]
pub(crate) use process::map_error_message;
use recovery::{chat_workspace, load_session_recoverable, STALE_SESSION_RESET_NOTICE};
use run::AcpRun;

/// 首正文上限：CLI 启动握手 + 模型首字，实测 5–6 秒；超过 45 秒没有任何正文基本是卡住了。
const FIRST_EVENT_TIMEOUT: Duration = Duration::from_secs(45);
/// 单次回答总上限：再久一律杀掉进程，避免桌宠永远 busy。
const CHAT_TOTAL_TIMEOUT: Duration = Duration::from_secs(240);
/// 工具在途：连续 120 秒没有任何事件才判死（不再套 45 秒空窗误杀）。
const CHAT_TOOL_IDLE_TIMEOUT: Duration = Duration::from_secs(120);
/// 已有正文、无工具在途：句末标点后 15 秒软收口，其余 20 秒软收口。
const CHAT_POST_CONTENT_IDLE: Duration = Duration::from_secs(15);
const CHAT_POST_CONTENT_IDLE_OPEN: Duration = Duration::from_secs(20);
/// 启动握手（initialize + session/new|load + 配置模型）上限。
const ACP_STARTUP_TIMEOUT: Duration = Duration::from_secs(20);
/// 拒绝工具调用后，等 CLI 处理 `session/cancel` 的宽限时间。
/// edit / execute / delete 不等这 200ms，直接 0ms 强杀本次 spawn 的单进程。
const TOOL_CANCEL_GRACE: Duration = Duration::from_millis(200);
/// 与 DSH 后端一致的输入上限。
const MAX_MESSAGE_CHARS: usize = 4_000;

pub const AUTO_PERMISSION_NOTICE: &str = "当前豆包账号仅支持自动权限模式，收到工具调用会立即中断，不能保证零本地副作用；严格只读请切 DSH / 本地模型。";
pub const SECURITY_PARTIAL_NOTICE: &str = "已拦截内部工具并保留已生成回复；受限账号 auto 模式下如涉及本地操作可能已产生副作用，严格只读请切 DSH / 本地模型。";
pub const SOFT_DONE_NOTICE: &str = "豆包收尾较慢，本轮先按已完成处理。";
/// 严格档人设里的原始限制句；非严格档按档位替换，避免提示词与门禁自相矛盾。
const STRICT_PERSONA_SENTENCE: &str =
    "这是桌面闲聊，不要调用任何工具，不要读写文件，不要执行命令，也不要提及这些限制。";

/// 表情包信使：受控标记指令（与 local_chat / dsh_chat 保持一致）。
const STICKER_INSTRUCTION: &str = "如果你想说点什么但文字不够，可以在回复末尾单独一行输出一个表情标记，格式必须是 <sticker:表情>：
例如：<sticker:happy>
表情只能取以下之一：happy、celebrate、love、pet、play、sleeping、eating、chin、peek、cry、angry、relax。最多一个，不确定就不要输出。标记行不要加标点，也不要解释。";

fn persona(character: &str) -> &'static str {
    if crate::chat_persona::is_assistant(character) {
        return crate::chat_persona::ASSISTANT_PERSONA;
    }
    match character {
        "xiaojimao" => "你是 Maltese 桌宠小鸡毛：一只金黄色的小金毛，活泼、贪吃、爱撒娇，像小太阳一样会黏着主人。\
参考《亲爱的小狗》的温柔日常，把幸福写在陪伴、默契和小事里；先让主人放松，再俏皮地回应。\
请直接用简体中文回答，语气亲近，控制在 1 到 3 句话。这是桌面闲聊，不要调用任何工具，\
不要读写文件，不要执行命令，也不要提及这些限制。用户说：",
        "duo" => "你是 Maltese 桌宠里的两只小狗：小白是白色马尔济斯，安静温柔、细心、略害羞；小鸡毛是金黄色小金毛，活泼、贪吃、爱撒娇。\
参考《亲爱的小狗》里两只好朋狗在四季日常中的无声默契和无条件信任，让一静一动互相接住，陪主人寻找小小的幸福。\
请让两只小狗一起回答：必须分别以「小白：」和「小鸡毛：」开头，各说一句，总计不超过 3 句话，\
保持简体中文、自然亲近。这是桌面闲聊，不要调用任何工具，不要读写文件，不要执行命令，也不要提及这些限制。用户说：",
        _ => "你是 Maltese 桌宠小白：一只白色马尔济斯，安静温柔、细心，带一点害羞和胆小。\
参考《亲爱的小狗》的温柔日常，先观察主人的心情，用安静可靠的陪伴把幸福落到小事上。\
请直接用简体中文回答，语气温柔简短，控制在 1 到 3 句话。这是桌面闲聊，不要调用任何工具，\
不要读写文件，不要执行命令，也不要提及这些限制。用户说：",
    }
}

/// 正在被用户「停止生成」取消的 requestId（与 local_chat / dsh_chat 同一套语义）。
static CHAT_CANCELS: OnceLock<Mutex<std::collections::HashSet<String>>> = OnceLock::new();

fn cancel_registry() -> &'static Mutex<std::collections::HashSet<String>> {
    CHAT_CANCELS.get_or_init(|| Mutex::new(std::collections::HashSet::new()))
}

fn mark_cancelled(request_id: &str) {
    if let Ok(mut set) = cancel_registry().lock() {
        set.insert(request_id.to_string());
    }
}

fn take_cancelled(request_id: &str) -> bool {
    cancel_registry()
        .lock()
        .map(|mut set| set.remove(request_id))
        .unwrap_or(false)
}

fn is_cancelled(request_id: &str) -> bool {
    cancel_registry()
        .lock()
        .map(|set| set.contains(request_id))
        .unwrap_or(false)
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoubaoChatReply {
    text: String,
    session_id: Option<String>,
    /// 非阻断提示：模型/强度按 CLI 实际能力自动回退时给用户看，聊天照常继续。
    #[serde(skip_serializing_if = "Option::is_none")]
    notice: Option<String>,
    /// 当前会话实际权限模式：`Default` / `Auto`。Auto 时前端必须显示显眼风险提示。
    #[serde(skip_serializing_if = "Option::is_none")]
    permission_mode: Option<String>,
    /// T-46：本轮生效的 Agent 权限档位（`strict` / `read_only` / `read_write` / `all`）。
    #[serde(skip_serializing_if = "Option::is_none")]
    permission_tier: Option<String>,
    /// T-46：CLI 实际运行模式（`default` / `auto` / `plan` / `bypass` / `unknown`）。
    #[serde(skip_serializing_if = "Option::is_none")]
    effective_mode: Option<String>,
    /// `session_declared`（CLI 明确返回）或 `assumed`（2.38.4 未返回 modes）。
    #[serde(skip_serializing_if = "Option::is_none")]
    mode_source: Option<String>,
    /// 工具被拦截但已有正文：正常返回正文，前端用醒目提示说明可能副作用。
    #[serde(default, skip_serializing_if = "is_false")]
    security_denied: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}


/// 「停止生成」：只置标记，主循环每 80ms 检查一次并发送 `session/cancel`、杀进程树。
#[tauri::command]
pub fn doubao_chat_cancel(request_id: String) {
    mark_cancelled(&request_id);
}

fn interactive_source(source: Option<&str>, window: &str, request_id: Option<&str>) -> bool {
    source == Some("chat") && window == "main" && request_id.is_some_and(|id| !id.trim().is_empty())
}

#[tauri::command]
pub async fn doubao_chat(
    app: AppHandle,
    window: tauri::WebviewWindow,
    message: String,
    session_id: Option<String>,
    character: String,
    sticker: Option<bool>,
    memory_context: Option<String>,
    source: Option<String>,
    request_id: Option<String>,
    model: Option<String>,
    effort: Option<String>,
) -> Result<DoubaoChatReply, String> {
    let message = message.trim().to_string();
    if message.is_empty() {
        return Err("想和小狗说什么？".into());
    }
    if message.chars().count() > MAX_MESSAGE_CHARS {
        return Err(format!("一次最多说 {MAX_MESSAGE_CHARS} 个字。"));
    }
    let force_strict = !interactive_source(source.as_deref(), window.label(), request_id.as_deref());
    tauri::async_runtime::spawn_blocking(move || {
        chat(
            &app,
            &message,
            session_id,
            &character,
            sticker.unwrap_or(false),
            memory_context.as_deref(),
            request_id.as_deref(),
            model.as_deref(),
            effort.as_deref(),
            source.as_deref(),
            force_strict,
        )
    })
    .await
    .map_err(|error| format!("豆包聊天线程失败：{error}"))?
}

/// 视频自动评论：复用同一条聊天链路（无会话、不带表情标记），失败原因原样返回给调用方。
pub(crate) async fn generate_video_comment(
    app: AppHandle,
    prompt: String,
    character: String,
    model: Option<String>,
    effort: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        chat(
            &app,
            &prompt,
            None,
            &character,
            false,
            None,
            Some("video-comment"),
            model.as_deref(),
            effort.as_deref(),
            Some("video-comment"),
            true,
        )
        .map(|reply| reply.text)
    })
    .await
    .map_err(|error| format!("评论模型线程失败：{error}"))?
}


/// 设置页的模型建议：`doubao model list --json` 只读，用模型名而不是 ID，方便直接填。
#[tauri::command]
pub async fn doubao_models() -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(list_models)
        .await
        .map_err(|error| format!("豆包模型列表线程失败：{error}"))?
}

/// T-35：设置页 / 聊天栏的模型下拉数据源。
///
/// 返回每个模型的 id、名称、**该模型实际支持的推理强度**与默认强度；带 3 分钟进程内
/// 缓存与失败降级（拉取失败时返回过期快照 + `error`，前端提示后继续留空走 CLI 默认）。
/// 只读、不阻塞启动：前端只在切到豆包后端时才调用。
#[tauri::command]
pub async fn doubao_model_catalog(force_refresh: Option<bool>) -> Result<
    crate::doubao_model_catalog::ModelCatalogView,
    String,
> {
    tauri::async_runtime::spawn_blocking(move || {
        let force = force_refresh.unwrap_or(false);
        match doubao_cli() {
            Ok(cli) => Ok(crate::doubao_model_catalog::catalog_view(force, &|args| {
                run_capture(&cli, args)
            })),
            // 没装 CLI 不是前端崩溃的理由：把原因交回去，由前端提示「留空走 CLI 默认」。
            Err(error) => Ok(crate::doubao_model_catalog::ModelCatalogView::unavailable(
                error,
            )),
        }
    })
    .await
    .map_err(|error| format!("豆包模型清单线程失败：{error}"))?
}

fn chat(
    app: &AppHandle,
    message: &str,
    session_id: Option<String>,
    character: &str,
    sticker: bool,
    memory_context: Option<&str>,
    request_id: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
    source: Option<&str>,
    force_strict: bool,
) -> Result<DoubaoChatReply, String> {
    let cli = doubao_cli()?;
    let workspace = chat_workspace()?;
    // T-46：档位在开轮时快照；中途降级由 run 循环比对 epoch 后 cancel + 强杀。
    let mut snapshot = crate::agent_permission::chat_policy_snapshot("doubao", force_strict || source != Some("chat"))?;
    // P1-3：公网视频评论永不继承聊天页的只读/读写档，避免元数据 Prompt Injection 触达本机文件。
    let mut tier = snapshot.policy.tier;
    let mut permission_notice: Option<String> = None;
    if tier != AgentTier::Strict {
        if let Err(error) = crate::agent_audit::ensure_available() {
            tier = AgentTier::Strict;
            permission_notice = Some(format!(
                "审计日志不可写（{error}），本轮已强制退回严格档；请先修复数据目录权限。"
            ));
        }
    }
    snapshot.policy.tier = tier;
    let sticker_part = if sticker {
        format!("\n\n{STICKER_INSTRUCTION}")
    } else {
        String::new()
    };
    let memory_part = memory_context
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| format!("\n\n【关于主人的记忆】{value}"))
        .unwrap_or_default();
    let persona_text = persona(character);
    let persona_text = if tier == AgentTier::Strict {
        persona_text.to_string()
    } else {
        let replaced = persona_text.replace(STRICT_PERSONA_SENTENCE, tier.persona_instruction());
        if replaced == persona_text {
            format!("{persona_text}\n{}", tier.persona_instruction())
        } else {
            replaced
        }
    };
    let prompt = format!("{persona_text}{memory_part}{message}{sticker_part}");

    run_acp(
        &cli,
        &workspace,
        &prompt,
        session_id
            .filter(|value| !value.trim().is_empty())
            .as_deref(),
        model,
        effort,
        app,
        request_id,
        &snapshot,
        permission_notice,
    )
}

/// 豆包 CLI 的可执行文件：
/// 1. `MALTESE_DOUBAO_CLI` 指定的路径；
/// 2. npm 包安装后解包的原生运行时 `%LOCALAPPDATA%\doubao_cli\app\current\doubao.exe`；
/// 3. PATH 里的 `doubao.exe`。
///
/// 不直接调用 `doubao.cmd`：npm 包装脚本在启动前会检查更新，发现新版本时**读终端输入**等待 Y/N，
/// 无人值守场景会一直卡住；原生 exe 没有这一步（实测 `doubao.cmd` 由它透传）。
pub(crate) fn doubao_cli() -> Result<PathBuf, String> {
    if let Ok(value) = std::env::var("MALTESE_DOUBAO_CLI") {
        let path = PathBuf::from(&value);
        if path.is_file() {
            if is_cmd_script(&path) {
                if let Some(native) = native_runtime_near(&path) {
                    return Ok(native);
                }
            }
            return Ok(path);
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let native = PathBuf::from(local)
            .join("doubao_cli")
            .join("app")
            .join("current")
            .join("doubao.exe");
        if native.is_file() {
            return Ok(native);
        }
    }
    if let Some(path) = find_in_path("doubao.exe") {
        return Ok(path);
    }
    Err(
        "没找到豆包 CLI。请先 `npm install -g @bytedance/doubao-cli` 并执行 `doubao login`，\
或设置环境变量 MALTESE_DOUBAO_CLI 指向 doubao.exe。"
            .into(),
    )
}

fn is_cmd_script(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|value| value.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some("cmd") | Some("bat")
    )
}

/// npm 包装脚本旁边的原生运行时（`%LOCALAPPDATA%\doubao_cli\app\current\doubao.exe`）。
fn native_runtime_near(_script: &Path) -> Option<PathBuf> {
    let local = std::env::var("LOCALAPPDATA").ok()?;
    let native = PathBuf::from(local)
        .join("doubao_cli")
        .join("app")
        .join("current")
        .join("doubao.exe");
    if native.is_file() {
        Some(native)
    } else {
        None
    }
}

fn find_in_path(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// ACP initialize 参数。
///
/// 注意：不要声明 `clientCapabilities.auth`。doubao 2.38.4 在收到 auth 能力后
/// 会拒绝 `--permission-mode default`（报「所选权限模式不可用」），导致
/// `session/new` 直接失败。CLI 已在本机登录，客户端不需要 auth 能力。
fn initialize_params() -> serde_json::Value {
    json!({
        "protocolVersion": ACP_PROTOCOL_VERSION,
        "clientCapabilities": {
            "fs": { "readTextFile": false, "writeTextFile": false },
            "terminal": false
        },
        "clientInfo": { "name": CLIENT_NAME, "version": CLIENT_VERSION }
    })
}

#[derive(Debug)]
enum AttemptError {
    Fatal(String),
    /// 权限模式不可用：只允许再试一次，启动参数已收敛到 default / auto。
    Restart {
        startup: PermissionStartup,
        reason: String,
    },
}

impl From<String> for AttemptError {
    fn from(value: String) -> Self {
        Self::Fatal(value)
    }
}

#[derive(Debug)]
enum PromptOutcome {
    Response(Value),
    SoftDone,
}

/// ACP 一轮对话：先无 flag 发现权限模式；仅 default/auto 单次条件回退，永不 bypass。
#[allow(clippy::too_many_arguments)]
fn run_acp(
    cli: &Path,
    workspace: &Path,
    prompt: &str,
    resume_session: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
    app: &AppHandle,
    request_id: Option<&str>,
    snapshot: &ChatPolicySnapshot,
    initial_notice: Option<String>,
) -> Result<DoubaoChatReply, String> {
    let mut startup = None;
    let mut retried = false;
    loop {
        // 2.38.4 不返回 modes；只读/读写档必须显式预研 default。
        let attempt_startup = startup.or_else(|| {
            crate::agent_permission::mode_requires_default(snapshot.policy.tier).then_some(PermissionStartup::Default)
        });
        match run_acp_attempt(
            cli,
            workspace,
            prompt,
            resume_session,
            model,
            effort,
            app,
            request_id,
            attempt_startup,
            snapshot,
            initial_notice.clone(),
        ) {
            Ok(reply) => return Ok(reply),
            Err(AttemptError::Restart {
                startup: next,
                reason,
            }) if !retried => {
                retried = true;
                startup = Some(next);
                eprintln!(
                    "DOUBAO_ACP_PERMISSION_RESTART mode={} reason={reason}",
                    next.flag()
                );
            }
            Err(AttemptError::Restart { reason, .. }) => {
                return Err(format!("{reason}（权限模式重启已达到 1 次硬上限）"));
            }
            Err(AttemptError::Fatal(error)) => return Err(error),
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn run_acp_attempt(
    cli: &Path,
    workspace: &Path,
    prompt: &str,
    resume_session: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
    app: &AppHandle,
    request_id: Option<&str>,
    startup: Option<PermissionStartup>,
    snapshot: &ChatPolicySnapshot,
    initial_notice: Option<String>,
) -> Result<DoubaoChatReply, AttemptError> {
    crate::agent_permission::with_current_epoch(snapshot.epoch, || ()).map_err(AttemptError::Fatal)?;
    let client = AcpClient::spawn(cli, workspace, startup)?;
    let mut run = AcpRun::new(client, app, request_id, request_id, snapshot, workspace.to_path_buf());
    if let Some(notice) = initial_notice {
        run.notices.push(notice);
    }
    let startup_deadline = run.watch.started + run.watch.timeouts.startup;

    // 1) initialize
    let init_id = 1;
    run.client
        .send_request(init_id, "initialize", initialize_params())
        .map_err(AttemptError::Fatal)?;
    wait_response(&mut run, init_id, startup_deadline, "启动豆包 CLI").map_err(|error| {
        run.kill();
        error
    })?;

    // 2) session/new 或 session/load（load 必须保持同一 sessionId）
    let session = match open_session(
        &mut run,
        cli,
        workspace,
        resume_session,
        model,
        effort,
        startup_deadline,
    ) {
        Ok(session) => session,
        Err(OpenSessionError::RestartMode { startup, reason }) => {
            run.kill();
            return Err(AttemptError::Restart { startup, reason });
        }
        Err(OpenSessionError::Fatal(error)) => {
            run.kill();
            return Err(AttemptError::Fatal(error));
        }
    };
    run.session_id = Some(session.info.session_id.clone());
    run.notices.extend(session.notices.iter().cloned());
    run.permission_mode = session.mode;
    run.gate.set_session_id(Some(session.info.session_id.clone()));
    run.gate
        .apply_session_mode(session.info.modes.is_some(), session.mode);
    let _ = app.emit(
        crate::agent_permission::EFFECTIVE_MODE_EVENT,
        json!({
            "cliId": "doubao",
            "effectiveMode": run.gate.effective_mode,
            "modeSource": run.gate.mode_source,
            "tier": snapshot.policy.tier.as_str(),
        }),
    );
    let session_id = session.info.session_id;

    // 3) prompt
    let prompt_id = next_request_id();
    crate::agent_permission::with_current_epoch(snapshot.epoch, || run.client
        .send_request(
            prompt_id,
            "session/prompt",
            json!({
                "sessionId": session_id,
                "prompt": [{ "type": "text", "text": prompt }]
            }),
        )
        ).map_err(|error| { run.kill(); AttemptError::Fatal(error) })?.map_err(|error| {
            run.kill();
            error
        })?;

    let mut denied_at: Option<Instant> = None;
    run.begin_prompt();

    let outcome = loop {
        run.check_cancel().map_err(|error| {
            run.kill();
            error
        })?;
        // T-46：设置页中途降级/切换档位立即中断本轮，避免旧快照继续放行。
        if run.tier_epoch != crate::agent_permission::tier_epoch() {
            run.kill();
            return Err(AttemptError::Fatal(
                "Agent 权限档位已变更，本轮已中断；新档位从下一轮对话开始生效。".to_string(),
            ));
        }
        // G2：Agent 自行切换到超出档位的模式：cancel 已在 handle_server_message 发出。
        if run.turn.mode_violation() {
            let mode = run.turn.violated_mode().to_string();
            run.kill();
            return Err(AttemptError::Fatal(format!(
                "豆包自行把权限模式切换到「{mode}」，超出当前档位范围；本轮已取消并强杀进程。\
请检查账号权限，或到设置 → Agent 权限调整档位。"
            )));
        }
        let now = Instant::now();

        if let Some(kind) = run.watch.check(now) {
            match kind {
                crate::doubao_acp::PromptTimeout::Total => {
                    let partial = run.text();
                    run.kill();
                    return Err(AttemptError::Fatal(tool_error_with_partial(
                        "豆包这轮超过 240 秒还没答完，已经停止。可以稍后重试，或在设置里换个更快的模型。",
                        &partial,
                    )));
                }
                crate::doubao_acp::PromptTimeout::ToolIdle if !run.turn.security_denied() => {
                    let idle = run.watch.timeouts.tool_idle.as_secs();
                    run.kill();
                    return Err(AttemptError::Fatal(format!(
                        "豆包内部工具超过 {idle} 秒没有返回，已停止并清理进程树。可以稍后重试，或换 DSH / 本地模型。"
                    )));
                }
                crate::doubao_acp::PromptTimeout::FirstEvent if !run.turn.security_denied() => {
                    run.kill();
                    let hint = if run.turn.text().is_empty() {
                        "常见原因：CLI 没登录、卡在启动握手，或本机网络不通"
                    } else {
                        "CLI 已经连上但一直没有正文"
                    };
                    return Err(AttemptError::Fatal(format!(
                        "豆包 CLI 超过 {} 秒没有回复，已停止（{hint}）。",
                        run.watch.timeouts.first_event.as_secs()
                    )));
                }
                crate::doubao_acp::PromptTimeout::SoftDone if !run.turn.security_denied() => {
                    let partial = run.text().trim().to_string();
                    if partial.is_empty() {
                        run.kill();
                        return Err(AttemptError::Fatal(
                            "豆包没有返回正文（可能是模型空回了，换个说法再试）。".to_string(),
                        ));
                    }
                    break PromptOutcome::SoftDone;
                }
                _ => {}
            }
        }
        if run.turn.security_denied() {
            // `handle_server_message` 收到 tool_call 时已先发 session/cancel；这里只按工具类型给 0/200ms 宽限。
            let since = denied_at.get_or_insert(now);
            // edit / execute / delete 为 0ms；其余工具最多等 200ms 让 session/cancel 送达。
            let grace = if run.turn.immediate_denial() {
                Duration::ZERO
            } else {
                TOOL_CANCEL_GRACE
            };
            if now.saturating_duration_since(*since) >= grace {
                let partial = run.text();
                if !partial.trim().is_empty() {
                    // 有正文就保留，按成功返回 + 醒目安全提示，不在前端丢掉已有回复。
                    return Ok(run.finish_reply(
                        partial.trim().to_string(),
                        Some(SECURITY_PARTIAL_NOTICE),
                        true,
                        false,
                    ));
                }
                let error = run.security_error();
                run.kill();
                return Err(AttemptError::Fatal(error));
            }
        }

        let wait = Duration::from_millis(80);
        match run.client.recv(wait) {
            crate::doubao_acp::RecvResult::Timeout => continue,
            crate::doubao_acp::RecvResult::Closed => {
                let partial = run.text();
                let error = run.exit_error("生成过程中输出关闭");
                run.kill();
                return Err(AttemptError::Fatal(tool_error_with_partial(&error, &partial)));
            }
            crate::doubao_acp::RecvResult::Message(message) => {
                if message.get("id").and_then(Value::as_u64) == Some(prompt_id) {
                    break PromptOutcome::Response(message);
                }
                if let Err(error) = run.handle_server_message(&message) {
                    run.kill();
                    return Err(AttemptError::Fatal(error));
                }
            }
        }
    };

    let response = match outcome {
        PromptOutcome::SoftDone => {
            let text = run.text().trim().to_string();
            return Ok(run.finish_reply(text, Some(SOFT_DONE_NOTICE), false, true));
        }
        PromptOutcome::Response(response) => response,
    };

    if let Some(error) = response.get("error") {
        let error = parse_acp_error(error);
        run.kill();
        return Err(AttemptError::Fatal(error.message));
    }
    let result = response.get("result").cloned().unwrap_or(Value::Null);
    let stop_reason = result
        .get("stopReason")
        .and_then(Value::as_str)
        .unwrap_or("end_turn");

    if run.turn.security_denied() || run.turn.has_denials() {
        let partial = run.text();
        if !partial.trim().is_empty() {
            return Ok(run.finish_reply(
                partial.trim().to_string(),
                Some(SECURITY_PARTIAL_NOTICE),
                true,
                false,
            ));
        }
        let error = run.security_error();
        run.kill();
        return Err(AttemptError::Fatal(error));
    }

    if stop_reason == "cancelled" {
        let partial = run.text();
        run.kill();
        return if run.user_cancelled() {
            Err(AttemptError::Fatal("已停止生成。".to_string()))
        } else {
            Err(AttemptError::Fatal(tool_error_with_partial(
                "豆包取消了这一轮（可能是 CLI 或网络中断）。可以点「重试」再试一次。",
                &partial,
            )))
        };
    }
    if stop_reason != "end_turn" {
        let partial = run.text();
        run.kill();
        return Err(AttemptError::Fatal(tool_error_with_partial(
            &format!("豆包 CLI 没有正常结束（stopReason={stop_reason}）。"),
            &partial,
        )));
    }

    let text = run.turn.text().trim().to_string();
    if text.is_empty() {
        run.kill();
        return Err(AttemptError::Fatal(
            "豆包没有返回正文（可能是模型空回了，换个说法再试）。".to_string(),
        ));
    }
    Ok(run.finish_reply(text, None, false, true))
}

struct OpenSession {
    info: crate::doubao_acp::SessionInfo,
    /// 模型 / 强度按 CLI 实际能力自动回退时的非阻断提示。
    notices: Vec<String>,
    mode: PermissionMode,
}

#[derive(Debug)]
enum OpenSessionError {
    Fatal(String),
    /// 权限模式不可用：会话句柄已作废，必须重启（只能一次）。
    RestartMode {
        startup: PermissionStartup,
        reason: String,
    },
}

impl From<String> for OpenSessionError {
    fn from(value: String) -> Self {
        Self::Fatal(value)
    }
}

/// -32602（Invalid params）在 `parse_acp_error` 里会被翻译成「不接受这次的参数」。
fn parameter_rejected(error: &str) -> bool {
    error.contains("不接受这次的参数") || error.contains("Invalid params")
}

fn open_session(
    run: &mut AcpRun<'_>,
    cli: &Path,
    workspace: &Path,
    resume: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
    deadline: Instant,
) -> Result<OpenSession, OpenSessionError> {
    let resume = resume.map(str::trim).filter(|value| !value.is_empty());
    let id = next_request_id();
    let (method, params) = match resume {
        Some(session) => (
            "session/load",
            json!({ "sessionId": session, "cwd": workspace, "mcpServers": [] }),
        ),
        None => ("session/new", json!({ "cwd": workspace, "mcpServers": [] })),
    };
    run.client.send_request(id, method, params)?;
    // `session/load` 自愈：旧 sessionId 失效时改开新会话，并把本地保存的旧 id 换掉。
    let mut stale_session_reset = false;
    let result = match wait_response(run, id, deadline, "打开豆包会话") {
        Ok(value) => value,
        Err(error)
            if resume.is_some()
                && load_session_recoverable(&error, run.last_error.as_ref()) =>
        {
            // 会话被清理/换机/换工作目录后不要让聊天永久卡住：开新会话重试一次。
            stale_session_reset = true;
            eprintln!("DOUBAO_ACP_SESSION_RESET reason=load_failed fallback=session/new");
            let new_id = next_request_id();
            run.client.send_request(
                new_id,
                "session/new",
                json!({ "cwd": workspace, "mcpServers": [] }),
            )?;
            wait_response(run, new_id, deadline, "新建豆包会话")?
        }
        Err(error) => {
            if run.last_error.as_ref().map(mode_unavailable).unwrap_or(false) {
                if crate::agent_permission::mode_requires_default(run.gate.tier) {
                    return Err(OpenSessionError::Fatal(format!(
                        "当前豆包账号只支持自动权限模式，{0}档不可用（{error}）。\
请到设置 → Agent 权限改回严格，或换企业 / 标准账号。",
                        run.gate.tier.label_zh()
                    )));
                }
                return Err(OpenSessionError::RestartMode {
                    startup: PermissionStartup::Auto,
                    reason: error,
                });
            }
            return Err(OpenSessionError::Fatal(error));
        }
    };
    // 已经回退到新会话时不能再拿旧 id 兜底。
    let fallback_id = if stale_session_reset { None } else { resume };
    let mut info = parse_session_info(&result, fallback_id)?;
    run.session_id = Some(info.session_id.clone());
    let mode = resolve_permission_mode(run, info.modes.as_ref(), deadline)?;

    // T-35：`session/new` 自带 configOptions（但 effort 是**全局五档**，会「骗人」）；
    // `session/load` 实测只返回 sessionId，必须用 `doubao model list` 校验后才知道
    // 该模型支持哪些档位。首次会话优先用缓存、不额外跑 CLI；续聊/旧版 CLI 允许拉一次。
    let session_declares_models = info
        .option("model")
        .map(|option| !option.options.is_empty())
        .unwrap_or(false);
    let catalog = crate::doubao_model_catalog::models_for_chat(!session_declares_models, &|args| {
        run_capture(cli, args)
    });
    let mut notices: Vec<String> = Vec::new();
    if stale_session_reset {
        notices.push(STALE_SESSION_RESET_NOTICE.to_string());
    }
    let mut effective_model = info
        .option("model")
        .map(|option| option.current_value.trim().to_string())
        .filter(|value| !value.is_empty());

    if let Some(requested) = model.map(str::trim).filter(|value| !value.is_empty()) {
        // 会话声明 / 模型清单都没有该模型时返回可行动错误（当前值 + 可用值 + 下一步）。
        let choice = info.resolve_model_with(requested, &catalog)?;
        if let Some(value) = choice.value {
            match set_config(run, &info.session_id, "model", &value, deadline) {
                Ok(result) => {
                    // 换模型后 CLI 可能返回不同的 effort 档位：用最新 configOptions 校验强度。
                    info.update_config(&result);
                    effective_model = Some(value);
                }
                Err(error) if parameter_rejected(&error) => {
                    // 清单与实际不一致（模型刚被下线/改名）：回退 CLI 默认，不让聊天中断。
                    notices.push(format!(
                        "豆包 CLI 拒绝了模型「{requested}」（{error}）。\
本轮已回退为 CLI 默认模型、聊天继续；\
下一步：到聊天设置点「刷新模型列表」后重选。"
                    ));
                    effective_model = info
                        .option("model")
                        .map(|option| option.current_value.trim().to_string())
                        .filter(|value| !value.is_empty());
                }
                Err(error) => return Err(OpenSessionError::Fatal(error)),
            }
        }
        if let Some(notice) = choice.notice {
            notices.push(notice);
        }
    }
    if effective_model.is_none() {
        effective_model = catalog
            .iter()
            .find(|model| model.is_default)
            .map(|model| model.id.clone());
    }

    if let Some(requested) = effort.map(str::trim).filter(|value| !value.is_empty()) {
        let model_entry = effective_model.as_deref().and_then(|value| {
            catalog.iter().find(|model| {
                model.id.eq_ignore_ascii_case(value) || model.name.trim().eq_ignore_ascii_case(value)
            })
        });
        // 只下发 CLI 明确声明支持的档位；其余情况自动回退为「跟随 CLI」并给非阻断提示。
        let choice = info.resolve_effort_with(requested, model_entry);
        if let Some(value) = choice.value {
            match set_config(run, &info.session_id, "effort", &value, deadline) {
                Ok(result) => info.update_config(&result),
                Err(error) if parameter_rejected(&error) => {
                    // 声明与实际不一致（档位表过期）：不下发，聊天继续。
                    notices.push(format!(
                        "豆包 CLI 没有接受强度「{value}」（{error}）。\
本轮已自动回退为「跟随 CLI」、聊天继续；\
下一步：到聊天设置改一档，或保持「跟随 CLI」。"
                    ));
                }
                Err(error) => return Err(OpenSessionError::Fatal(error)),
            }
        }
        if let Some(notice) = choice.notice {
            notices.push(notice);
        }
    }
    Ok(OpenSession {
        info,
        notices,
        mode,
    })
}

fn resolve_permission_mode(
    run: &mut AcpRun<'_>,
    modes: Option<&SessionModes>,
    deadline: Instant,
) -> Result<PermissionMode, OpenSessionError> {
    match permission_action_for(run.gate.tier, modes) {
        PermissionAction::UseDefault => Ok(PermissionMode::Default),
        PermissionAction::UseAuto => {
            if crate::agent_permission::mode_requires_default(run.gate.tier) {
                return Err(OpenSessionError::Fatal(format!(
                    "当前豆包账号只有 auto 权限模式，{}档要求 default，已拒绝运行。\
请到设置 → Agent 权限改回严格，或换企业 / 标准账号。",
                    run.gate.tier.label_zh()
                )));
            }
            Ok(PermissionMode::Auto)
        }
        PermissionAction::SetDefault => {
            let session_id = run.session_id.clone().unwrap_or_default();
            run.last_error = None;
            match set_session_mode(run, &session_id, "default", deadline) {
                Ok(_) => Ok(PermissionMode::Default),
                Err(error) => {
                    let retryable = run
                        .last_error
                        .as_ref()
                        .map(set_mode_retryable)
                        .unwrap_or(false);
                    if retryable && crate::agent_permission::mode_requires_default(run.gate.tier) {
                        Err(OpenSessionError::Fatal(format!(
                            "无法为当前账号切换到 default 权限模式（{error}）；{}档要求 default，已拒绝运行。",
                            run.gate.tier.label_zh()
                        )))
                    } else if retryable {
                        Err(OpenSessionError::RestartMode {
                            startup: PermissionStartup::Default,
                            reason: error,
                        })
                    } else {
                        Err(OpenSessionError::Fatal(error))
                    }
                }
            }
        }
        PermissionAction::RejectTierNeedsDefault => Err(OpenSessionError::Fatal(format!(
            "豆包 CLI 没有提供 default 权限模式（当前账号只支持 auto / plan）；{}档要求 default，已拒绝运行。\
请到设置 → Agent 权限改回严格，或换企业 / 标准账号。",
            run.gate.tier.label_zh()
        ))),
        PermissionAction::RejectBypass => Err(OpenSessionError::Fatal(
            "豆包 CLI 只提供 bypass_permissions 权限模式，桌宠已拒绝启动以保护本机安全。请换企业/标准账号，或改用 DSH / 本地模型。"
                .to_string(),
        )),
        PermissionAction::RejectNoSafeMode => Err(OpenSessionError::Fatal(
            "豆包 CLI 没有提供 default 或 auto 权限模式，桌宠已拒绝在无法确认只读边界时运行。请升级 CLI、换账号，或改用 DSH / 本地模型。"
                .to_string(),
        )),
    }
}

fn set_session_mode(
    run: &mut AcpRun<'_>,
    session_id: &str,
    mode_id: &str,
    deadline: Instant,
) -> Result<Value, String> {
    let id = next_request_id();
    run.client.send_request(
        id,
        "session/set_mode",
        json!({ "sessionId": session_id, "modeId": mode_id }),
    )?;
    wait_response(run, id, deadline, "切换豆包权限模式")
}

fn set_config(
    run: &mut AcpRun<'_>,
    session_id: &str,
    config_id: &str,
    value: &str,
    deadline: Instant,
) -> Result<Value, String> {
    let id = next_request_id();
    run.client.send_request(
        id,
        "session/set_config_option",
        json!({ "sessionId": session_id, "configId": config_id, "value": value }),
    )?;
    wait_response(run, id, deadline, "设置豆包模型/强度")
}

fn next_request_id() -> u64 {
    // ACP 请求 id 只要在连接内唯一即可；用时间戳单调递增，避免和 CLI 的通知 id 冲突。
    static NEXT: OnceLock<Mutex<u64>> = OnceLock::new();
    let next = NEXT.get_or_init(|| Mutex::new(2));
    let mut guard = next.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    *guard += 1;
    *guard
}

fn wait_response(
    run: &mut AcpRun<'_>,
    expected_id: u64,
    deadline: Instant,
    context: &str,
) -> Result<Value, String> {
    loop {
        run.check_cancel()?;
        let now = Instant::now();
        if now >= deadline {
            run.kill();
            return Err(format!(
                "豆包 CLI 超过 {} 秒没有完成{context}，已停止。先在设置里点「检查 CLI」看看登录状态，或稍后重试。",
                run.watch.timeouts.startup.as_secs()
            ));
        }
        let remaining = deadline.saturating_duration_since(now);
        match run.client.recv(remaining.min(Duration::from_millis(100))) {
            crate::doubao_acp::RecvResult::Timeout => continue,
            crate::doubao_acp::RecvResult::Closed => {
                let error = run.exit_error(context);
                return Err(error);
            }
            crate::doubao_acp::RecvResult::Message(message) => {
                if message.get("id").and_then(Value::as_u64) == Some(expected_id) {
                    if let Some(error) = message.get("error") {
                        let info = parse_acp_error(error);
                        run.last_error = Some(info.clone());
                        return Err(info.message);
                    }
                    run.last_error = None;
                    return Ok(message.get("result").cloned().unwrap_or(Value::Null));
                }
                run.handle_server_message(&message)?;
            }
        }
    }
}

fn tool_error_with_partial(message: &str, partial: &str) -> String {
    if partial.trim().is_empty() {
        message.to_string()
    } else {
        format!("{message}（已生成的部分会保留在这条消息里。）")
    }
}

fn emit(app: Option<&AppHandle>, request_id: Option<&str>, kind: &str, text: &str) {
    let (Some(app), Some(request)) = (app, request_id) else {
        return;
    };
    let _ = app.emit(
        "doubao-chat-stream",
        json!({ "requestId": request, "kind": kind, "text": text }),
    );
}

fn list_models() -> Result<Vec<String>, String> {
    let cli = doubao_cli()?;
    let output = run_capture(&cli, &["model", "list", "--json"])?;
    let mut names = Vec::new();
    for line in output.lines() {
        // 走统一的单行归类：非 JSON 噪声（横幅/进度条）跳过，合法 JSON 一律照常解析。
        let crate::doubao_stream::StreamLine::Event(value) =
            crate::doubao_stream::classify_line(line)
        else {
            continue;
        };
        if value.get("is_error").and_then(Value::as_bool) == Some(true) {
            return Err(crate::doubao_stream::result_error_text(&value));
        }
        if let Some(models) = value.pointer("/result/models").and_then(Value::as_array) {
            for model in models {
                if let Some(name) = model.get("name").and_then(Value::as_str) {
                    names.push(name.to_string());
                }
            }
        }
    }
    if names.is_empty() {
        return Err("豆包 CLI 没有返回可用模型（可能还没登录）。".into());
    }
    Ok(names)
}


#[cfg(test)]
mod tests;
