//! 桌面宠物 ↔ 本机豆包 CLI（`doubao`）的轻量聊天桥。
//!
//! 安全边界（P1）：
//!
//! - 走 `doubao acp serve --permission-mode default`，不再走 `-p` 无人值守模式。
//!   ACP 下所有有副作用的工具都必须先发 `session/request_permission`，客户端一律拒绝；
//!   `tool_call` 事件在工具执行**之前**到达，收到就立即 `session/cancel`，连只读
//!   `Read` 也会被拦下（实测取消后 `tool_call_update` 变为 failed，内容不会返回）。
//! - 聊天工作目录固定为 `<数据目录>\doubao-chat`，不接受调用方传入任意目录。
//! - 首正文 / 空窗 / 总时长都有硬超时；「停止生成」会发 `session/cancel` 再杀进程树。
//! - 错误统一给中文可操作提示，前端按错误码展示下一步；不再有静默回退 DSH 的分支。
//!
//! 能力边界：豆包后端只做闲聊，不提供文件/命令/技能工具；多轮会话仍按 ACP 的
//! `sessionId` 续接（`session/load`）。

use serde::Serialize;
use serde_json::{json, Value};
use std::{
    io::Read,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{mpsc, Mutex, OnceLock},
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};

use crate::doubao_acp::{
    parse_acp_error, parse_session_info, parse_update, permission_reject_result, AcpClient,
    AcpTimeouts, AcpUpdate, PromptWatch, ACP_PROTOCOL_VERSION, CLIENT_NAME, CLIENT_VERSION,
};

/// 首正文上限：CLI 启动握手 + 模型首字，实测 5–6 秒；超过 45 秒没有任何正文基本是卡住了。
const FIRST_EVENT_TIMEOUT: Duration = Duration::from_secs(45);
/// 单次回答总上限：再久一律杀掉进程，避免桌宠永远 busy。
const CHAT_TOTAL_TIMEOUT: Duration = Duration::from_secs(240);
/// 已经输出后，两段内容之间允许的空窗（与前端 chatGuard 的 idle 一致）。
const CHAT_IDLE_TIMEOUT: Duration = Duration::from_secs(45);
/// 启动握手（initialize + session/new|load + 配置模型）上限。
const ACP_STARTUP_TIMEOUT: Duration = Duration::from_secs(20);
/// 拒绝工具调用后，等 CLI 处理 `session/cancel` 的宽限时间。
const TOOL_CANCEL_GRACE: Duration = Duration::from_millis(1200);
/// `--version` / `model list` 这类探测命令的上限。
const PROBE_TIMEOUT: Duration = Duration::from_secs(20);
/// 与 DSH 后端一致的输入上限。
const MAX_MESSAGE_CHARS: usize = 4_000;

/// 表情包信使：受控标记指令（与 local_chat / dsh_chat 保持一致）。
const STICKER_INSTRUCTION: &str = "如果你想说点什么但文字不够，可以在回复末尾单独一行输出一个表情标记，格式必须是 <sticker:表情>：
例如：<sticker:happy>
表情只能取以下之一：happy、celebrate、love、pet、play、sleeping、eating、chin、peek、cry、angry、relax。最多一个，不确定就不要输出。标记行不要加标点，也不要解释。";

fn persona(character: &str) -> &'static str {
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
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoubaoCliInfo {
    installed: bool,
    path: Option<String>,
    version: Option<String>,
    logged_in: Option<bool>,
    message: String,
}

/// 「停止生成」：只置标记，主循环每 80ms 检查一次并发送 `session/cancel`、杀进程树。
#[tauri::command]
pub fn doubao_chat_cancel(request_id: String) {
    mark_cancelled(&request_id);
}

#[tauri::command]
pub async fn doubao_chat(
    app: AppHandle,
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
    let _ = source;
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
        )
        .map(|reply| reply.text)
    })
    .await
    .map_err(|error| format!("评论模型线程失败：{error}"))?
}

/// 设置页「检查 CLI」：跑 `--version` 与 `auth status`，不触发任何任务。
#[tauri::command]
pub async fn doubao_cli_probe() -> Result<DoubaoCliInfo, String> {
    tauri::async_runtime::spawn_blocking(probe_cli)
        .await
        .map_err(|error| format!("豆包探测线程失败：{error}"))?
}

/// 设置页的模型建议：`doubao model list --json` 只读，用模型名而不是 ID，方便直接填。
#[tauri::command]
pub async fn doubao_models() -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(list_models)
        .await
        .map_err(|error| format!("豆包模型列表线程失败：{error}"))?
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
) -> Result<DoubaoChatReply, String> {
    let cli = doubao_cli()?;
    let workspace = chat_workspace()?;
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
    let prompt = format!("{}{memory_part}{message}{sticker_part}", persona(character));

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
    )
}

/// 豆包 CLI 的可执行文件：
/// 1. `MALTESE_DOUBAO_CLI` 指定的路径；
/// 2. npm 包安装后解包的原生运行时 `%LOCALAPPDATA%\doubao_cli\app\current\doubao.exe`；
/// 3. PATH 里的 `doubao.exe`。
///
/// 不直接调用 `doubao.cmd`：npm 包装脚本在启动前会检查更新，发现新版本时**读终端输入**等待 Y/N，
/// 无人值守场景会一直卡住；原生 exe 没有这一步（实测 `doubao.cmd` 由它透传）。
fn doubao_cli() -> Result<PathBuf, String> {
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

/// 聊天专用工作目录：数据目录下的 `doubao-chat`。**固定路径**，不接受调用方覆盖；
/// ACP 的 `cwd`、`session/load` 和文件工具都落到这里。
fn chat_workspace() -> Result<PathBuf, String> {
    let directory = crate::paths::data_root().join("doubao-chat");
    std::fs::create_dir_all(&directory)
        .map_err(|error| format!("无法创建豆包聊天工作目录：{error}"))?;
    Ok(directory)
}

struct AcpRun<'a> {
    client: AcpClient,
    app: &'a AppHandle,
    request_id: Option<&'a str>,
    cancel_key: Option<&'a str>,
    watch: PromptWatch,
    text: String,
    tool_notes: Vec<String>,
    denials: Vec<String>,
    security_denied: bool,
    user_cancelled: bool,
    session_id: Option<String>,
}

impl<'a> AcpRun<'a> {
    fn new(
        client: AcpClient,
        app: &'a AppHandle,
        request_id: Option<&'a str>,
        cancel_key: Option<&'a str>,
    ) -> Self {
        let timeouts = AcpTimeouts {
            startup: ACP_STARTUP_TIMEOUT,
            first_event: FIRST_EVENT_TIMEOUT,
            idle: CHAT_IDLE_TIMEOUT,
            total: CHAT_TOTAL_TIMEOUT,
        };
        Self {
            client,
            app,
            request_id,
            cancel_key,
            watch: PromptWatch::new(timeouts),
            text: String::new(),
            tool_notes: Vec::new(),
            denials: Vec::new(),
            security_denied: false,
            user_cancelled: false,
            session_id: None,
        }
    }

    fn emit(&self, kind: &str, text: &str) {
        emit(Some(self.app), self.request_id, kind, text);
    }

    fn kill(&mut self) {
        let pid = self.client.pid();
        kill_child_tree(self.client.child_mut(), pid);
    }

    /// 用户点了「停止生成」：先发 ACP cancel，再杀进程树。已推送的正文由前端保留。
    fn check_cancel(&mut self) -> Result<(), String> {
        let Some(key) = self.cancel_key else {
            return Ok(());
        };
        if !is_cancelled(key) {
            return Ok(());
        }
        self.user_cancelled = true;
        take_cancelled(key);
        if let Some(session) = self.session_id.clone() {
            let _ = self
                .client
                .notify("session/cancel", json!({ "sessionId": session }));
        }
        self.kill();
        Err("已停止生成。".to_string())
    }

    fn stderr_detail(&self) -> Option<String> {
        cli_detail(&self.client.stderr())
    }

    fn exit_error(&mut self, context: &str) -> String {
        // stdout 关闭时进程可能还没被回收：轮询 1 秒拿退出码，避免把非零退出误报成“连接中断”。
        let deadline = Instant::now() + Duration::from_secs(1);
        let status = loop {
            let status = self.client.child_mut().try_wait().ok().flatten();
            if status.is_some() || Instant::now() >= deadline {
                break status;
            }
            thread::sleep(Duration::from_millis(20));
        };
        let code = status.as_ref().and_then(|status| status.code());
        let detail = self.stderr_detail();
        let base = match code {
            Some(code) if code != 0 => {
                format!("豆包 CLI 异常退出（退出码 {code}）：{context}")
            }
            Some(_) => format!("豆包 CLI 提前结束，没有返回最终结果：{context}"),
            None => format!("豆包 CLI 的输出连接中断：{context}"),
        };
        match detail {
            Some(detail) if !detail.is_empty() => format!("{base}（{detail}）"),
            _ => base,
        }
    }

    fn handle_server_message(&mut self, message: &Value) -> Result<(), String> {
        if let Some(method) = message.get("method").and_then(Value::as_str) {
            if method == "session/request_permission" {
                let params = message.get("params").cloned().unwrap_or(Value::Null);
                let tool = params.get("toolCall").cloned().unwrap_or(Value::Null);
                let title = tool.get("title").and_then(Value::as_str).unwrap_or("工具");
                let kind = tool.get("kind").and_then(Value::as_str).unwrap_or("");
                self.denials.push(if kind.is_empty() {
                    title.to_string()
                } else {
                    format!("{title}（{kind}）")
                });
                // 明确拒绝：优先 reject_once，没有就 cancelled。
                if let Some(id) = message.get("id").cloned() {
                    let result = permission_reject_result(&params);
                    let _ = self
                        .client
                        .send(&json!({ "jsonrpc": "2.0", "id": id, "result": result }));
                }
                self.security_denied = true;
                if let Some(session) = self.session_id.clone() {
                    let _ = self
                        .client
                        .notify("session/cancel", json!({ "sessionId": session }));
                }
                return Ok(());
            }
            if method == "session/update" {
                self.watch.observe();
                let update = message
                    .get("params")
                    .and_then(|params| params.get("update"))
                    .cloned()
                    .unwrap_or(Value::Null);
                match parse_update(&update) {
                    AcpUpdate::MessageChunk(text) => {
                        if self.security_denied {
                            return Ok(());
                        }
                        if !text.is_empty() {
                            self.text.push_str(&text);
                            self.watch.mark_content();
                            self.emit("delta", &text);
                        }
                    }
                    AcpUpdate::ThoughtChunk(_) => {
                        // ACP 的思考片段不单独展示；只刷新空窗时钟，首正文之前不解除 45s 分支。
                        self.watch.observe();
                    }
                    AcpUpdate::ToolCall(tool) => {
                        if !self.security_denied {
                            let summary = tool.summary();
                            self.tool_notes.push(summary.clone());
                            self.emit("tool", &summary);
                        }
                        self.security_denied = true;
                        if let Some(session) = self.session_id.clone() {
                            let _ = self
                                .client
                                .notify("session/cancel", json!({ "sessionId": session }));
                        }
                    }
                    AcpUpdate::ToolUpdate(tool) => {
                        if tool.status == "failed"
                            && tool.title.to_ascii_lowercase().contains("permission")
                        {
                            self.denials.push(tool.summary());
                        }
                    }
                    AcpUpdate::Other => {}
                }
                return Ok(());
            }
            // 客户端能力声明为不支持 fs/terminal，CLI 不应反向请求；真收到就明确拒绝，
            // 绝不让它因为等回复而挂住。
            if let Some(id) = message.get("id").cloned() {
                let _ = self.client.send(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32601, "message": "Maltese 不提供文件/终端类客户端能力。" }
                }));
            }
            return Ok(());
        }
        Ok(())
    }

    fn tool_denied_error(&self) -> String {
        let details = if self.denials.is_empty() {
            self.tool_notes.join("；")
        } else {
            self.denials.join("；")
        };
        let detail = if details.trim().is_empty() {
            "工具调用".to_string()
        } else {
            details
        };
        format!(
            "豆包想调用工具（{detail}），桌宠已按安全策略拒绝并取消这一轮。\
需要读写文件或执行命令时请切到 DSH / 本地模型后端；闲聊可以直接换个说法再试。"
        )
    }
}

/// ACP 一轮对话：握手 → 建/载会话 → 配置模型/强度 → prompt → 收流。
fn run_acp(
    cli: &Path,
    workspace: &Path,
    prompt: &str,
    resume_session: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
    app: &AppHandle,
    request_id: Option<&str>,
) -> Result<DoubaoChatReply, String> {
    let client = AcpClient::spawn(cli, workspace)?;
    let mut run = AcpRun::new(client, app, request_id, request_id);
    let startup_deadline = run.watch.started + run.watch.timeouts.startup;

    // 1) initialize
    let init_id = 1;
    run.client
        .send_request(
            init_id,
            "initialize",
            json!({
                "protocolVersion": ACP_PROTOCOL_VERSION,
                "clientCapabilities": {
                    "fs": { "readTextFile": false, "writeTextFile": false },
                    "terminal": false,
                    "auth": { "terminal": false }
                },
                "clientInfo": { "name": CLIENT_NAME, "version": CLIENT_VERSION }
            }),
        )
        .map_err(|error| {
            run.kill();
            error
        })?;
    wait_response(&mut run, init_id, startup_deadline, "启动豆包 CLI").map_err(|error| {
        run.kill();
        error
    })?;

    // 2) session/new 或 session/load
    let session = open_session(
        &mut run,
        workspace,
        resume_session,
        model,
        effort,
        startup_deadline,
    )
    .map_err(|error| {
        run.kill();
        error
    })?;
    run.session_id = Some(session.session_id.clone());

    // 3) prompt
    let prompt_id = next_request_id();
    run.client
        .send_request(
            prompt_id,
            "session/prompt",
            json!({
                "sessionId": session.session_id,
                "prompt": [{ "type": "text", "text": prompt }]
            }),
        )
        .map_err(|error| {
            run.kill();
            error
        })?;

    let mut denied_at: Option<Instant> = None;
    run.watch.begin_prompt();

    let response = loop {
        run.check_cancel().map_err(|error| {
            run.kill();
            error
        })?;
        let now = Instant::now();

        if let Some(kind) = run.watch.check(now) {
            match kind {
                crate::doubao_acp::PromptTimeout::Total => {
                    let partial = run.text.clone();
                    run.kill();
                    return Err(timeout_error(
                        "豆包这轮超过 240 秒还没答完，已经停止。可以稍后重试，或在设置里换个更快的模型。",
                        &partial,
                    ));
                }
                crate::doubao_acp::PromptTimeout::FirstEvent if !run.security_denied => {
                    run.kill();
                    let hint = if run.text.is_empty() {
                        "常见原因：CLI 没登录、卡在启动握手，或本机网络不通"
                    } else {
                        "CLI 已经连上但一直没有正文"
                    };
                    return Err(format!(
                        "豆包 CLI 超过 {} 秒没有回复，已停止（{hint}）。",
                        run.watch.timeouts.first_event.as_secs()
                    ));
                }
                crate::doubao_acp::PromptTimeout::Idle if !run.security_denied => {
                    let partial = run.text.clone();
                    run.kill();
                    return Err(timeout_error(
                        "豆包已经输出了一部分，但 45 秒没有新内容，已停止。",
                        &partial,
                    ));
                }
                _ => {}
            }
        }
        if run.security_denied {
            let since = denied_at.get_or_insert(now);
            if now - *since >= TOOL_CANCEL_GRACE {
                let partial = run.text.clone();
                run.kill();
                return Err(tool_error_with_partial(&run.tool_denied_error(), &partial));
            }
        }

        let wait = Duration::from_millis(80);
        match run.client.recv(wait) {
            crate::doubao_acp::RecvResult::Timeout => continue,
            crate::doubao_acp::RecvResult::Closed => {
                let partial = run.text.clone();
                let error = run.exit_error("生成过程中输出关闭");
                run.kill();
                return Err(tool_error_with_partial(&error, &partial));
            }
            crate::doubao_acp::RecvResult::Message(message) => {
                if message.get("id").and_then(Value::as_u64) == Some(prompt_id) {
                    break message;
                }
                run.watch.observe();
                if let Err(error) = run.handle_server_message(&message) {
                    run.kill();
                    return Err(error);
                }
            }
        }
    };

    if let Some(error) = response.get("error") {
        let error = parse_acp_error(error);
        run.kill();
        return Err(error.message);
    }
    let result = response.get("result").cloned().unwrap_or(Value::Null);
    let stop_reason = result
        .get("stopReason")
        .and_then(Value::as_str)
        .unwrap_or("end_turn");

    if run.security_denied || !run.denials.is_empty() {
        let partial = run.text.clone();
        run.kill();
        return Err(tool_error_with_partial(&run.tool_denied_error(), &partial));
    }

    if stop_reason == "cancelled" {
        let partial = run.text.clone();
        run.kill();
        return if run.user_cancelled {
            Err("已停止生成。".to_string())
        } else {
            Err(tool_error_with_partial(
                "豆包取消了这一轮（可能是 CLI 或网络中断）。可以点「重试」再试一次。",
                &partial,
            ))
        };
    }
    if stop_reason != "end_turn" {
        let partial = run.text.clone();
        run.kill();
        return Err(tool_error_with_partial(
            &format!("豆包 CLI 没有正常结束（stopReason={stop_reason}）。"),
            &partial,
        ));
    }

    let text = run.text.trim().to_string();
    if text.is_empty() {
        run.kill();
        return Err("豆包没有返回正文（可能是模型空回了，换个说法再试）。".to_string());
    }

    let session_id = run.session_id.clone();
    // 正常结束：关闭 stdin，给 CLI 500ms 收尾；仍在就杀进程树，避免遗留。
    run.client.close_stdin();
    let wait_until = Instant::now() + Duration::from_millis(500);
    while Instant::now() < wait_until {
        if run.client.child_mut().try_wait().ok().flatten().is_some() {
            break;
        }
        thread::sleep(Duration::from_millis(20));
    }
    run.kill();
    Ok(DoubaoChatReply { text, session_id })
}

fn open_session(
    run: &mut AcpRun<'_>,
    workspace: &Path,
    resume: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
    deadline: Instant,
) -> Result<crate::doubao_acp::SessionInfo, String> {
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
    let result = match wait_response(run, id, deadline, "打开豆包会话") {
        Ok(value) => value,
        Err(error) if resume.is_some() && looks_like_missing_session(&error) => {
            // 会话被清理/换机后不要让聊天永久卡住：开新会话重试一次。
            let new_id = next_request_id();
            run.client.send_request(
                new_id,
                "session/new",
                json!({ "cwd": workspace, "mcpServers": [] }),
            )?;
            wait_response(run, new_id, deadline, "新建豆包会话")?
        }
        Err(error) => return Err(error),
    };
    let info = parse_session_info(&result, resume)?;
    run.session_id = Some(info.session_id.clone());

    if let Some(requested) = model {
        if let Some(value) = info.resolve_model(requested)? {
            set_config(run, &info.session_id, "model", &value, deadline)?;
        }
    }
    if let Some(requested) = effort {
        if let Some(value) = info.resolve_effort(requested)? {
            set_config(run, &info.session_id, "effort", &value, deadline)?;
        }
    }
    Ok(info)
}

fn set_config(
    run: &mut AcpRun<'_>,
    session_id: &str,
    config_id: &str,
    value: &str,
    deadline: Instant,
) -> Result<(), String> {
    let id = next_request_id();
    run.client.send_request(
        id,
        "session/set_config_option",
        json!({ "sessionId": session_id, "configId": config_id, "value": value }),
    )?;
    wait_response(run, id, deadline, "设置豆包模型/强度")?;
    Ok(())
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
                        return Err(parse_acp_error(error).message);
                    }
                    return Ok(message.get("result").cloned().unwrap_or(Value::Null));
                }
                run.handle_server_message(&message)?;
            }
        }
    }
}

fn timeout_error(message: &str, partial: &str) -> String {
    if partial.trim().is_empty() {
        message.to_string()
    } else {
        format!("{message}（已生成的部分会保留在这条消息里。）")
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

/// 中文错误映射：CLI 的 `errors[]` 本身是中文，但需要补一句「下一步怎么做」。
#[cfg(test)]
fn map_error_message(message: &str, stderr: &str, exit_code: Option<i32>) -> String {
    let trimmed = message.trim();
    let lower = trimmed.to_ascii_lowercase();
    if trimmed.is_empty() || matches!(exit_code, Some(130)) {
        return "已停止生成。".into();
    }
    if lower.contains("未登录")
        || lower.contains("not login")
        || lower.contains("unauthorized")
        || trimmed.contains("请先登录")
    {
        return "豆包 CLI 还没登录：先在终端跑一次 `doubao login`，再回来聊天。".into();
    }
    if lower.contains("invalid_arguments")
        || trimmed.contains("无法识别参数")
        || trimmed.contains("参数非法")
    {
        return format!("豆包 CLI 不接受这次的参数：{trimmed}");
    }
    if lower.contains("数据不存在")
        || lower.contains("会话不存在")
        || lower.contains("session not found")
    {
        return format!("豆包的会话已经不在了（{trimmed}），这次会开一个新会话。");
    }
    if lower.contains("timeout") || trimmed.contains("超时") {
        return format!("豆包这次超时了：{trimmed}");
    }
    // 兜底：CLI 的原文通常已经是中文，直接带出来，避免用户只看到「未知错误」。
    let detail = cli_detail(stderr);
    match detail {
        Some(detail) if !trimmed.contains(&detail) => {
            format!("豆包 CLI 出错：{trimmed}（{detail}）")
        }
        _ => format!("豆包 CLI 出错：{trimmed}"),
    }
}

fn looks_like_missing_session(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    error.contains("数据不存在")
        || error.contains("会话") && error.contains("不存在")
        || lower.contains("not found")
        || lower.contains("session not found")
}

/// stderr 里混着 `[cli-chat] {...}` / ACP 的运行日志，只保留真正像错误/提示的行。
fn cli_detail(stderr: &str) -> Option<String> {
    let mut picked: Vec<String> = Vec::new();
    for line in stderr.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("[cli-chat]") || trimmed.starts_with("[acp]") {
            continue;
        }
        picked.push(trimmed.to_string());
    }
    if picked.is_empty() {
        return None;
    }
    picked.truncate(4);
    Some(picked.join("\n"))
}

/// `taskkill /T /F` 才能把 CLI 拉起的子进程（沙箱/工具宿主）一起收掉。
fn kill_child_tree(child: &mut Child, pid: u32) {
    let system_root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let taskkill = system_root.join("System32").join("taskkill.exe");
    let program = if taskkill.is_file() {
        taskkill
    } else {
        PathBuf::from("taskkill.exe")
    };
    let mut command = Command::new(program);
    command
        .arg("/PID")
        .arg(pid.to_string())
        .arg("/T")
        .arg("/F")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let _ = command.status();
    let _ = child.kill();
    let _ = child.wait();
}

fn probe_cli() -> Result<DoubaoCliInfo, String> {
    let cli =
        match doubao_cli() {
            Ok(cli) => cli,
            Err(_) => return Ok(DoubaoCliInfo {
                installed: false,
                path: None,
                version: None,
                logged_in: None,
                message:
                    "没找到豆包 CLI。先 `npm install -g @bytedance/doubao-cli`，再 `doubao login`。"
                        .into(),
            }),
        };
    let version_output = run_capture(&cli, &["--version"]).unwrap_or_default();
    let version = version_output
        .lines()
        .find(|line| !line.trim().is_empty())
        .map(|line| line.trim().trim_start_matches("doubao").trim().to_string())
        .filter(|value| !value.is_empty());
    let auth_output = run_capture(&cli, &["auth", "status"]).unwrap_or_default();
    let logged_in = if auth_output.trim().is_empty() {
        None
    } else {
        Some(auth_output.contains("登录成功") || auth_output.contains("已通过验证"))
    };
    let message = match (&version, logged_in) {
        (Some(version), Some(true)) => format!("豆包 CLI {version}，已登录。"),
        (Some(version), Some(false)) => {
            format!("豆包 CLI {version}，但还没登录：先跑 `doubao login`。")
        }
        (Some(version), None) => format!("豆包 CLI {version}，登录状态未知。"),
        _ => "找到了豆包 CLI，但读不到版本号。".to_string(),
    };
    Ok(DoubaoCliInfo {
        installed: true,
        path: Some(cli.display().to_string()),
        version,
        logged_in,
        message,
    })
}

fn list_models() -> Result<Vec<String>, String> {
    let cli = doubao_cli()?;
    let output = run_capture(&cli, &["model", "list", "--json"])?;
    let mut names = Vec::new();
    for line in output.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with('{') {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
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

/// 跑一条只读命令：stdin 置空、带超时、stdout+stderr 合并返回。
fn run_capture(cli: &Path, args: &[&str]) -> Result<String, String> {
    let mut command = Command::new(cli);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("无法启动豆包 CLI：{error}"))?;
    let pid = child.id();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let (tx, rx) = mpsc::channel::<(String, String)>();
    thread::spawn(move || {
        let mut out = String::new();
        if let Some(mut stdout) = stdout {
            let _ = stdout.read_to_string(&mut out);
        }
        let mut err = String::new();
        if let Some(mut stderr) = stderr {
            let _ = stderr.read_to_string(&mut err);
        }
        let _ = tx.send((out, err));
    });
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if started.elapsed() < PROBE_TIMEOUT => {
                thread::sleep(Duration::from_millis(40));
            }
            Ok(None) => {
                kill_child_tree(&mut child, pid);
                return Err("豆包 CLI 探测超时。".into());
            }
            Err(error) => return Err(format!("等待豆包 CLI 失败：{error}")),
        }
    }
    let _ = child.wait();
    let (out, err) = rx.recv_timeout(Duration::from_secs(2)).unwrap_or_default();
    if out.trim().is_empty() {
        Ok(err)
    } else {
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persona_matches_each_pet_character() {
        assert!(persona("xiaobai").contains("小白"));
        assert!(persona("xiaojimao").contains("小鸡毛"));
        assert!(persona("duo").contains("小白："));
        assert!(persona("duo").contains("小鸡毛："));
        assert!(persona("unknown").contains("小白"));
    }

    #[test]
    fn missing_session_error_is_detected_for_retry() {
        // 事件解析已经搬到 doubao_stream.rs；这里只验证「换新会话重试」的判定。
        assert!(looks_like_missing_session(
            "豆包 CLI 出错：数据不存在（错误码 712017001）"
        ));
        assert!(looks_like_missing_session("会话不存在"));
        assert!(!looks_like_missing_session("豆包 CLI 不接受这次的参数"));
    }

    #[test]
    fn maps_not_logged_in_to_actionable_chinese_hint() {
        let message = map_error_message("未登录，请先执行 doubao login", "", Some(1));
        assert!(message.contains("doubao login"));
        assert!(message.starts_with("豆包 CLI 还没登录"));
    }

    #[test]
    fn maps_invalid_arguments_and_keeps_original_text() {
        let message = map_error_message("--model 参数非法：不支持此模型。", "", Some(2));
        assert!(message.contains("不接受这次的参数"));
        assert!(message.contains("不支持此模型"));
    }

    #[test]
    fn cli_detail_skips_runtime_logs() {
        let stderr = "[cli-chat] {\"level\":\"info\"}\n真正的错误：磁盘满了\n";
        assert_eq!(cli_detail(stderr).as_deref(), Some("真正的错误：磁盘满了"));
        assert_eq!(cli_detail("[cli-chat] {\"level\":\"info\"}\n"), None);
    }
}
