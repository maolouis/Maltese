//! 桌面宠物 ↔ 本机豆包 CLI（`doubao`）的轻量聊天桥。
//!
//! 安全边界（P1）：
//!
//! - 走 `doubao acp serve --permission-mode default`，不再走 `-p` 无人值守模式。
//!   ACP 下所有有副作用的工具都必须先发 `session/request_permission`，客户端一律拒绝；
//!   `tool_call` 事件在工具执行**之前**到达，收到就立即 `session/cancel`，连只读
//!   `Read` 也会被拦下（实测取消后 `tool_call_update` 变为 failed，内容不会返回）。
//! - 聊天工作目录固定为 `<数据目录>\doubao-chat`，不接受调用方传入任意目录。
//! - `session/load` 会把历史整段回放成 `session/update`：本轮 `session/prompt` 发出
//!   （`begin_prompt`）之前的事件一律丢弃，历史正文不并进本轮、不推 delta、不置拒绝；
//!   只有本轮 `pending` / `in_progress` 的 `tool_call` 才算调用。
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
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Mutex, OnceLock,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};

use crate::doubao_acp::{
    handle_notification, parse_acp_error, parse_session_info, AcpClient, AcpTimeouts, AcpTurn,
    PromptWatch, ACP_PROTOCOL_VERSION, CLIENT_NAME, CLIENT_VERSION,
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
/// T-43：探测结果缓存 TTL（前端还有一层 60 秒内存缓存，两层都命中时不跑 CLI）。
const PROBE_CACHE_TTL: Duration = Duration::from_secs(60);
/// T-43：登录窗口最短重复打开间隔；控制台关闭后由等待线程立即解除。
const LOGIN_REOPEN_GUARD: Duration = Duration::from_secs(30);
/// Windows `CREATE_NEW_CONSOLE`：`doubao login` 必须在自己的控制台里显示二维码。
#[cfg(windows)]
const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
/// 与 DSH 后端一致的输入上限。
const MAX_MESSAGE_CHARS: usize = 4_000;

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

/// T-43（D5）：`doubao_cli_login` 的返回；`started=false` 表示登录窗口已经开着。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoubaoLoginStart {
    started: bool,
    message: String,
}

/// T-43：带 TTL 的探测缓存（独立结构，单测可直接验证 TTL/命中）。
#[derive(Default)]
struct TimedProbeCache {
    entry: Option<(Instant, DoubaoCliInfo)>,
}

impl TimedProbeCache {
    fn get(&self, ttl: Option<Duration>, now: Instant) -> Option<DoubaoCliInfo> {
        let (stored_at, info) = self.entry.as_ref()?;
        if let Some(ttl) = ttl {
            if now.saturating_duration_since(*stored_at) >= ttl {
                return None;
            }
        }
        Some(info.clone())
    }

    fn store(&mut self, info: DoubaoCliInfo, now: Instant) {
        self.entry = Some((now, info));
    }
}

/// T-43：登录窗口防重复启动；控制台关闭（等待线程返回）后立即解除。
#[derive(Default)]
struct LoginLaunchGuard {
    active: Option<(Instant, u64)>,
}

impl LoginLaunchGuard {
    fn may_start(&self, now: Instant) -> bool {
        match self.active {
            Some((started_at, _)) => {
                now.saturating_duration_since(started_at) >= LOGIN_REOPEN_GUARD
            }
            None => true,
        }
    }

    fn begin(&mut self, now: Instant, token: u64) -> bool {
        if !self.may_start(now) {
            return false;
        }
        self.active = Some((now, token));
        true
    }

    fn finish(&mut self, token: u64) {
        if self.active.map(|(_, value)| value) == Some(token) {
            self.active = None;
        }
    }
}

static PROBE_CACHE: OnceLock<Mutex<TimedProbeCache>> = OnceLock::new();
static PROBE_RUN_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static LOGIN_GUARD: OnceLock<Mutex<LoginLaunchGuard>> = OnceLock::new();
static LOGIN_SEQ: AtomicU64 = AtomicU64::new(0);
/// Rust → 前端的状态事件：跨 WebView 同步安装/登录状态（payload 不含 auth 原文）。
pub const DOUBAO_CLI_STATUS_EVENT: &str = "maltese-doubao-cli-status";

fn probe_cache_lock() -> &'static Mutex<TimedProbeCache> {
    PROBE_CACHE.get_or_init(|| Mutex::new(TimedProbeCache::default()))
}

fn probe_run_lock() -> &'static Mutex<()> {
    PROBE_RUN_LOCK.get_or_init(|| Mutex::new(()))
}

fn login_guard_lock() -> &'static Mutex<LoginLaunchGuard> {
    LOGIN_GUARD.get_or_init(|| Mutex::new(LoginLaunchGuard::default()))
}

fn cached_probe(ttl: Option<Duration>) -> Option<DoubaoCliInfo> {
    probe_cache_lock()
        .lock()
        .ok()
        .and_then(|cache| cache.get(ttl, Instant::now()))
}

fn store_probe(info: &DoubaoCliInfo) {
    if let Ok(mut cache) = probe_cache_lock().lock() {
        cache.store(info.clone(), Instant::now());
    }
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

/// T-43：探测 CLI 状态。
///
/// - 60 秒内命中 Rust 缓存直接返回（设置窗/聊天窗不会同时跑 CLI）；
/// - `force=true` 绕过缓存：复用已缓存的 path/version，只重跑 `auth status`，
///   把登录轮询从「两命令 40 秒」降到「一命令 20 秒」；
/// - 成功/失败都只返回结构化字段，成功后 `emit` 给所有 WebView 同步。
#[tauri::command]
pub async fn doubao_cli_probe(
    app: AppHandle,
    force: Option<bool>,
) -> Result<DoubaoCliInfo, String> {
    let force = force.unwrap_or(false);
    if !force {
        if let Some(info) = cached_probe(Some(PROBE_CACHE_TTL)) {
            return Ok(info);
        }
    }
    let base = cached_probe(None);
    let result = tauri::async_runtime::spawn_blocking(move || run_probe(force, base))
        .await
        .map_err(|error| format!("豆包探测线程失败：{error}"))?;
    if let Ok(info) = &result {
        store_probe(info);
        let _ = app.emit(DOUBAO_CLI_STATUS_EVENT, info);
    }
    result
}

/// 串行执行一次真实探测；等锁期间可能已有别的窗口把缓存填好。
fn run_probe(force: bool, base: Option<DoubaoCliInfo>) -> Result<DoubaoCliInfo, String> {
    let _serial = probe_run_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if !force {
        if let Some(info) = cached_probe(Some(PROBE_CACHE_TTL)) {
            return Ok(info);
        }
    }
    probe_cli(if force { base.as_ref() } else { None })
}

/// T-43（D5）：固定 `doubao login`（不经过 shell、不拼接任何参数），
/// Windows 用 `CREATE_NEW_CONSOLE` 在新控制台显示二维码；防重复弹窗。
#[tauri::command]
pub fn doubao_cli_login() -> Result<DoubaoLoginStart, String> {
    let cli = doubao_cli()?;
    let token = LOGIN_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    {
        let mut guard = login_guard_lock()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !guard.begin(Instant::now(), token) {
            return Ok(DoubaoLoginStart {
                started: false,
                message:
                    "登录窗口已经打开：请在弹出的控制台里扫码，完成后会自动刷新登录状态。".into(),
            });
        }
    }
    let child = spawn_login_console(&cli).map_err(|error| {
        // 启动失败要解除占位，允许用户立刻重试。
        if let Ok(mut guard) = login_guard_lock().lock() {
            guard.finish(token);
        }
        format!("无法打开豆包登录控制台：{error}")
    })?;
    // 控制台关闭（进程退出）后立刻解除防重复标记，按钮恢复可用。
    thread::spawn(move || {
        let mut child = child;
        let _ = child.wait();
        if let Ok(mut guard) = login_guard_lock().lock() {
            guard.finish(token);
        }
    });
    Ok(DoubaoLoginStart {
        started: true,
        message: "已打开登录控制台：请扫码完成登录。".into(),
    })
}

fn spawn_login_console(cli: &Path) -> std::io::Result<Child> {
    let mut command = Command::new(cli);
    // 参数固定为 `login`；不接管道、不重定向 stdio，二维码要留在新控制台里给用户扫。
    command.arg("login");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NEW_CONSOLE);
    }
    command.spawn()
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
    /// 本轮事件闸门：`begin_prompt` 之前是 `session/load` 的历史回放，全部丢弃。
    turn: AcpTurn,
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
            turn: AcpTurn::default(),
            user_cancelled: false,
            session_id: None,
        }
    }

    /// 本轮 `session/prompt` 已发出：清空上一轮残留，开始接收本轮事件。
    fn begin_prompt(&mut self) {
        self.turn.begin_prompt();
        self.watch.begin_prompt();
    }

    fn text(&self) -> String {
        self.turn.text().to_string()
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
        let app = self.app;
        let request_id = self.request_id;
        let active = handle_notification(
            &mut self.turn,
            &mut self.client,
            self.session_id.as_deref(),
            message,
            &mut |kind, text| emit(Some(app), request_id, kind, text),
        )?;
        if active {
            self.watch.observe();
            // 已经有正文就关闭「首正文 45s」分支；thought 不算正文。
            if !self.turn.text().is_empty() {
                self.watch.mark_content();
            }
        }
        Ok(())
    }

    fn tool_denied_error(&self) -> String {
        self.turn.tool_denied_error()
    }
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
            initialize_params(),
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
        cli,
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
    run.session_id = Some(session.info.session_id.clone());

    // 3) prompt
    let prompt_id = next_request_id();
    run.client
        .send_request(
            prompt_id,
            "session/prompt",
            json!({
                "sessionId": session.info.session_id,
                "prompt": [{ "type": "text", "text": prompt }]
            }),
        )
        .map_err(|error| {
            run.kill();
            error
        })?;

    let mut denied_at: Option<Instant> = None;
    run.begin_prompt();

    let response = loop {
        run.check_cancel().map_err(|error| {
            run.kill();
            error
        })?;
        let now = Instant::now();

        if let Some(kind) = run.watch.check(now) {
            match kind {
                crate::doubao_acp::PromptTimeout::Total => {
                    let partial = run.text();
                    run.kill();
                    return Err(timeout_error(
                        "豆包这轮超过 240 秒还没答完，已经停止。可以稍后重试，或在设置里换个更快的模型。",
                        &partial,
                    ));
                }
                crate::doubao_acp::PromptTimeout::FirstEvent if !run.turn.security_denied() => {
                    run.kill();
                    let hint = if run.turn.text().is_empty() {
                        "常见原因：CLI 没登录、卡在启动握手，或本机网络不通"
                    } else {
                        "CLI 已经连上但一直没有正文"
                    };
                    return Err(format!(
                        "豆包 CLI 超过 {} 秒没有回复，已停止（{hint}）。",
                        run.watch.timeouts.first_event.as_secs()
                    ));
                }
                crate::doubao_acp::PromptTimeout::Idle if !run.turn.security_denied() => {
                    let partial = run.text();
                    run.kill();
                    return Err(timeout_error(
                        "豆包已经输出了一部分，但 45 秒没有新内容，已停止。",
                        &partial,
                    ));
                }
                _ => {}
            }
        }
        if run.turn.security_denied() {
            let since = denied_at.get_or_insert(now);
            if now - *since >= TOOL_CANCEL_GRACE {
                let partial = run.text();
                run.kill();
                return Err(tool_error_with_partial(&run.tool_denied_error(), &partial));
            }
        }

        let wait = Duration::from_millis(80);
        match run.client.recv(wait) {
            crate::doubao_acp::RecvResult::Timeout => continue,
            crate::doubao_acp::RecvResult::Closed => {
                let partial = run.text();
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

    if run.turn.security_denied() || run.turn.has_denials() {
        let partial = run.text();
        run.kill();
        return Err(tool_error_with_partial(&run.tool_denied_error(), &partial));
    }

    if stop_reason == "cancelled" {
        let partial = run.text();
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
        let partial = run.text();
        run.kill();
        return Err(tool_error_with_partial(
            &format!("豆包 CLI 没有正常结束（stopReason={stop_reason}）。"),
            &partial,
        ));
    }

    let text = run.turn.text().trim().to_string();
    if text.is_empty() {
        run.kill();
        return Err("豆包没有返回正文（可能是模型空回了，换个说法再试）。".to_string());
    }

    let session_id = run.session_id.clone();
    let notice = if session.notices.is_empty() {
        None
    } else {
        Some(session.notices.join(" "))
    };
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
    Ok(DoubaoChatReply {
        text,
        session_id,
        notice,
    })
}

struct OpenSession {
    info: crate::doubao_acp::SessionInfo,
    /// 模型 / 强度按 CLI 实际能力自动回退时的非阻断提示。
    notices: Vec<String>,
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
) -> Result<OpenSession, String> {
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
    let mut info = parse_session_info(&result, resume)?;
    run.session_id = Some(info.session_id.clone());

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
                Err(error) => return Err(error),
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
                Err(error) => return Err(error),
            }
        }
        if let Some(notice) = choice.notice {
            notices.push(notice);
        }
    }
    Ok(OpenSession { info, notices })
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

fn missing_cli_info() -> DoubaoCliInfo {
    DoubaoCliInfo {
        installed: false,
        path: None,
        version: None,
        logged_in: None,
        message: "没找到豆包 CLI。先 `npm install -g @bytedance/doubao-cli`，再 `doubao login`。"
            .into(),
    }
}

fn probe_cli(reuse: Option<&DoubaoCliInfo>) -> Result<DoubaoCliInfo, String> {
    probe_cli_with(doubao_cli().ok(), reuse)
}

/// 把“解析 CLI”和“探测 CLI”拆开，便于单测无 CLI 的 fallback。
fn probe_cli_with(
    cli: Option<PathBuf>,
    reuse: Option<&DoubaoCliInfo>,
) -> Result<DoubaoCliInfo, String> {
    match cli {
        Some(cli) => probe_cli_at(&cli, reuse),
        None => Ok(missing_cli_info()),
    }
}

fn probe_cli_at(cli: &Path, reuse: Option<&DoubaoCliInfo>) -> Result<DoubaoCliInfo, String> {
    let path = cli.display().to_string();
    let version = reusable_probe_version(reuse, &path).or_else(|| {
        let version_output = run_capture(cli, &["--version"]).unwrap_or_default();
        parse_cli_version(&version_output)
    });
    let auth_output = run_capture(cli, &["auth", "status"]).unwrap_or_default();
    let logged_in = login_state_from_auth(&auth_output);
    let message = cli_message(version.as_deref(), logged_in);
    Ok(DoubaoCliInfo {
        installed: true,
        path: Some(path),
        version,
        logged_in,
        message,
    })
}

/// `force` 探测只重跑 auth：同一条 CLI 路径的版本号直接复用缓存。
fn reusable_probe_version(reuse: Option<&DoubaoCliInfo>, path: &str) -> Option<String> {
    reuse
        .filter(|info| info.installed && info.path.as_deref() == Some(path))
        .and_then(|info| info.version.clone())
}

fn parse_cli_version(output: &str) -> Option<String> {
    output
        .lines()
        .find(|line| !line.trim().is_empty())
        .map(|line| line.trim().trim_start_matches("doubao").trim().to_string())
        .filter(|value| !value.is_empty())
}

/// 空输出 = 登录状态未知（None）；本地化字符串判断失败也只落到未知，不误报未登录。
fn login_state_from_auth(output: &str) -> Option<bool> {
    if output.trim().is_empty() {
        None
    } else {
        Some(output.contains("登录成功") || output.contains("已通过验证"))
    }
}

fn cli_message(version: Option<&str>, logged_in: Option<bool>) -> String {
    match (version, logged_in) {
        (Some(version), Some(true)) => format!("豆包 CLI {version}，已登录。"),
        (Some(version), Some(false)) => {
            format!("豆包 CLI {version}，但还没登录：先跑 `doubao login`。")
        }
        (Some(version), None) => format!("豆包 CLI {version}，登录状态未知。"),
        _ => "找到了豆包 CLI，但读不到版本号。".to_string(),
    }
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
    fn initialize_params_do_not_declare_auth_capability() {
        let params = initialize_params();
        let caps = params["clientCapabilities"].as_object().expect("capabilities");
        assert!(caps.contains_key("terminal"));
        assert!(
            !caps.contains_key("auth"),
            "doubao 2.38.4 rejects session/new with --permission-mode default when client declares auth capability"
        );
    }

    #[test]
    fn persona_matches_each_pet_character() {
        assert!(persona("xiaobai").contains("小白"));
        assert!(persona("xiaojimao").contains("小鸡毛"));
        assert!(persona("duo").contains("小白："));
        assert!(persona("duo").contains("小鸡毛："));
        assert!(persona("unknown").contains("小白"));
    }

    #[test]
    fn assistant_persona_is_used_when_dog_persona_is_off() {
        assert_eq!(
            persona("assistant"),
            crate::chat_persona::ASSISTANT_PERSONA
        );
        assert!(!persona("assistant").contains("马尔济斯"));
        assert!(!persona("assistant").contains("小鸡毛"));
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

    // T-43：探测缓存 / 登录引导 / 安全 payload。
    fn sample_info() -> DoubaoCliInfo {
        DoubaoCliInfo {
            installed: true,
            path: Some("C:\\doubao.exe".into()),
            version: Some("2.38.4".into()),
            logged_in: Some(true),
            message: "豆包 CLI 2.38.4，已登录。".into(),
        }
    }

    #[test]
    fn probe_cache_respects_ttl_and_force_reads_stale_snapshot() {
        let mut cache = TimedProbeCache::default();
        let now = Instant::now();
        cache.store(sample_info(), now);
        assert!(cache.get(Some(PROBE_CACHE_TTL), now + Duration::from_secs(30)).is_some());
        assert!(cache.get(Some(PROBE_CACHE_TTL), now + Duration::from_secs(61)).is_none());
        // force 用 None 读取旧快照，只复用 path/version，不拿旧登录状态。
        assert_eq!(
            cache
                .get(None, now + Duration::from_secs(120))
                .and_then(|info| info.version),
            Some("2.38.4".to_string())
        );
    }

    #[test]
    fn login_guard_blocks_double_launch_until_console_closes() {
        let mut guard = LoginLaunchGuard::default();
        let now = Instant::now();
        assert!(guard.begin(now, 1));
        assert!(!guard.begin(now + Duration::from_secs(5), 2));
        assert!(!guard.begin(now + Duration::from_secs(LOGIN_REOPEN_GUARD.as_secs() - 1), 3));
        guard.finish(1);
        assert!(guard.begin(now + Duration::from_secs(10), 4));
        // 旧 token 不能误清新登录。
        guard.finish(1);
        assert!(!guard.may_start(now + Duration::from_secs(12)));
    }

    #[test]
    fn missing_cli_info_is_not_installed_and_has_no_path() {
        let info = missing_cli_info();
        assert!(!info.installed);
        assert!(info.path.is_none());
        assert!(info.logged_in.is_none());
        assert!(info.message.contains("npm install -g @bytedance/doubao-cli"));
        // probe_cli 在没有解析到 CLI 时也走同一条 fallback，而不是报错。
        let probed = probe_cli_with(None, None).expect("missing cli must not error");
        assert!(!probed.installed);
        assert!(probed.path.is_none());
    }

    #[test]
    fn probe_version_parsing_and_auth_detection_are_localized_safe() {
        assert_eq!(parse_cli_version("doubao 2.38.4\n").as_deref(), Some("2.38.4"));
        assert_eq!(parse_cli_version("\n  doubao 2.39.2  \n").as_deref(), Some("2.39.2"));
        assert_eq!(parse_cli_version(""), None);
        assert_eq!(login_state_from_auth(""), None);
        assert_eq!(login_state_from_auth("   \n"), None);
        assert_eq!(login_state_from_auth("登录成功"), Some(true));
        assert_eq!(login_state_from_auth("已通过验证"), Some(true));
        assert_eq!(login_state_from_auth("未登录，请先执行 doubao login"), Some(false));
    }

    #[test]
    fn forced_probe_reuses_version_only_for_same_cli_path() {
        let base = sample_info();
        assert_eq!(
            reusable_probe_version(Some(&base), "C:\\doubao.exe").as_deref(),
            Some("2.38.4")
        );
        assert_eq!(
            reusable_probe_version(Some(&base), "C:\\other\\doubao.exe"),
            None
        );
        assert_eq!(reusable_probe_version(None, "C:\\doubao.exe"), None);
        let mut missing = base;
        missing.installed = false;
        assert_eq!(reusable_probe_version(Some(&missing), "C:\\doubao.exe"), None);
    }

    #[test]
    fn cli_info_payload_never_carries_raw_auth_output() {
        let json = serde_json::to_value(sample_info()).expect("serialize cli info");
        let object = json.as_object().expect("object");
        assert_eq!(object.len(), 5);
        for forbidden in ["auth", "token", "userId", "deviceId", "raw"] {
            assert!(!object.contains_key(forbidden), "payload leaked {forbidden}");
        }
        assert!(!json.to_string().contains("auth status"));
    }
}
