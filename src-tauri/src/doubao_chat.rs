//! 桌面宠物 ↔ 本机豆包 CLI（`doubao`）的轻量聊天桥。
//!
//! 每次消息启动一个 `doubao -p <提示词> --output-format stream-json` 进程：
//!
//! - **输出**：CLI 的 `stream-json` 是逐行 JSON（`system/init`、`stream_event` 的
//!   `content_block_delta`、`assistant`、`result`），所以能边收边推给前端；
//!   实测首包约 5–6 秒（CLI 启动握手 + 模型首字），之后增量很快。
//! - **会话**：事件里带 `session_id`，下一轮用 `--resume <id>` 续接；
//!   会话不存在时 CLI 返回「数据不存在」，这里会自动开新会话重试一次。
//! - **stdin 必须是 EOF（`Stdio::null()`）**：`-p` 模式会读取管道输入并追加为上下文，
//!   如果 stdin 是一个没有关闭的管道/控制台，CLI 会**静默挂起、毫无输出**（实测 4 分钟以上）。
//! - **权限**：默认 `ask_risky`；在非交互的 `-p` 模式下 CLI 不会弹授权确认，而是**直接放行**
//!   （实测 `--permission-mode ask_always` 也照样写文件）。所以桌宠只把 CLI 当闲聊模型：
//!   提示词明确禁止调用工具，工作目录固定到数据目录下的 `doubao-chat`，并且仍有总超时兜底。
//! - **能力边界**：CLI 没有「只回一段话」的开关，模型仍可能调用工具；因此界面与文档里
//!   都写明「豆包后端 = 一次任务一次回答」，不做多轮槽位/排队语义。

use serde::Serialize;
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{mpsc, Arc, Mutex, OnceLock},
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};

use crate::doubao_stream::{apply_event, StreamEmit, StreamState};

/// 首包上限：CLI 启动握手 + 模型首字，实测 5–6 秒；超过 45 秒基本是卡住了。
const FIRST_EVENT_TIMEOUT: Duration = Duration::from_secs(45);
/// 单次回答总上限：再久一律杀掉进程，避免桌宠永远 busy。
const CHAT_TOTAL_TIMEOUT: Duration = Duration::from_secs(240);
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

/// 「停止生成」：只置标记，主循环每 60ms 检查一次并杀掉整个进程树。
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
    cwd: Option<String>,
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
            cwd.as_deref(),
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
            None,
            None,
            None,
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
    cwd: Option<&str>,
) -> Result<DoubaoChatReply, String> {
    let cli = doubao_cli()?;
    let workspace = chat_workspace(cwd)?;
    let sticker_part = if sticker { STICKER_INSTRUCTION } else { "" };
    let memory_part = memory_context
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| format!("\n\n【关于主人的记忆】{value}"))
        .unwrap_or_default();
    let prompt = format!("{}{}{memory_part}{message}", persona(character), sticker_part);

    let resume = session_id.filter(|value| !value.trim().is_empty());
    match run_once(
        &cli,
        &workspace,
        &prompt,
        resume.as_deref(),
        app,
        request_id,
        model,
        effort,
    ) {
        Ok(reply) => Ok(reply),
        Err(error) if resume.is_some() && looks_like_missing_session(&error) => {
            // 会话被清理/换机后不要让聊天永久卡住：清空 id 重新开一个会话。
            run_once(&cli, &workspace, &prompt, None, app, request_id, model, effort)
        }
        Err(error) => Err(error),
    }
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
    Err("没找到豆包 CLI。请先 `npm install -g @bytedance/doubao-cli` 并执行 `doubao login`，\
或设置环境变量 MALTESE_DOUBAO_CLI 指向 doubao.exe。"
        .into())
}

fn is_cmd_script(path: &Path) -> bool {
    matches!(
        path.extension().and_then(|value| value.to_str()).map(str::to_ascii_lowercase).as_deref(),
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

/// 聊天专用工作目录：数据目录下的 `doubao-chat`（可用 `MALTESE_DOUBAO_CHAT_CWD` 覆盖）。
/// 固定目录有两个好处：会话按目录归属更稳定；模型万一真的动了文件，也只落在数据目录里。
fn chat_workspace(override_dir: Option<&str>) -> Result<PathBuf, String> {
    if let Some(value) = override_dir.map(str::trim).filter(|value| !value.is_empty()) {
        let path = PathBuf::from(value);
        if path.is_dir() {
            return Ok(path);
        }
        return Err(format!("指定的豆包工作目录不存在：{}", path.display()));
    }
    if let Ok(value) = std::env::var("MALTESE_DOUBAO_CHAT_CWD") {
        let path = PathBuf::from(value);
        if path.is_dir() {
            return Ok(path);
        }
    }
    let directory = crate::paths::data_root().join("doubao-chat");
    std::fs::create_dir_all(&directory)
        .map_err(|error| format!("无法创建豆包聊天工作目录：{error}"))?;
    Ok(directory)
}

#[allow(clippy::too_many_arguments)]
fn run_once(
    cli: &Path,
    workspace: &Path,
    prompt: &str,
    resume_session: Option<&str>,
    app: &AppHandle,
    request_id: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
) -> Result<DoubaoChatReply, String> {
    let mut command = Command::new(cli);
    if let Some(session) = resume_session {
        command.arg("--resume").arg(session);
    }
    command.arg("-p").arg(prompt);
    command.arg("--output-format").arg("stream-json");
    if let Some(value) = model.map(str::trim).filter(|value| !value.is_empty()) {
        command.arg("--model").arg(value);
    }
    if let Some(value) = effort.map(str::trim).filter(|value| !value.is_empty()) {
        if !matches!(value, "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max") {
            return Err(format!("不支持的推理强度：{value}"));
        }
        command.arg("--effort").arg(value);
    }
    command
        .current_dir(workspace)
        // 关键：stdin 必须是 EOF。`-p` 会读取管道输入当上下文，
        // 一个没关闭的 stdin 会让 CLI 静默挂起（实测 > 4 分钟无任何输出）。
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    let spawn_context = format!("{}（工作目录 {}）", cli.display(), workspace.display());
    let mut child = command
        .spawn()
        .map_err(|error| format!("无法启动豆包 CLI {spawn_context}：{error}"))?;
    let pid = child.id();
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "无法读取豆包 CLI 输出。".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "无法读取豆包 CLI 错误输出。".to_string())?;

    let state = Arc::new(Mutex::new(StreamState::default()));
    let (stdout_tx, stdout_rx) = mpsc::channel::<StreamState>();
    let (stderr_tx, stderr_rx) = mpsc::channel::<String>();

    let reader_state = state.clone();
    let reader_app = app.clone();
    let reader_request = request_id.map(str::to_string);
    thread::spawn(move || {
        let mut local = StreamState::default();
        let reader = BufReader::new(stdout);
        for line in reader.lines() {
            let Ok(line) = line else { break };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            local.saw_output = true;
            if !trimmed.starts_with('{') {
                continue;
            }
            let Ok(event) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            // 解析规则在 `doubao_stream.rs`（纯逻辑、可单测），这里只负责把事件推给前端。
            for item in apply_event(&mut local, &event) {
                match item {
                    StreamEmit::Delta(text) => {
                        emit(Some(&reader_app), reader_request.as_deref(), "delta", &text)
                    }
                    StreamEmit::Done(text) => {
                        emit(Some(&reader_app), reader_request.as_deref(), "done", &text)
                    }
                    StreamEmit::Tool(text) => {
                        emit(Some(&reader_app), reader_request.as_deref(), "tool", &text)
                    }
                }
            }
            if let Ok(mut shared) = reader_state.lock() {
                shared.saw_output = true;
                shared.saw_event = local.saw_event;
                shared.text = local.text.clone();
                shared.error_message = local.error_message.clone();
            }
        }
        if let Ok(mut shared) = reader_state.lock() {
            shared.saw_output = local.saw_output;
            shared.saw_event = local.saw_event;
            shared.text = local.text.clone();
        }
        let _ = stdout_tx.send(local);
    });

    thread::spawn(move || {
        let mut text = String::new();
        let _ = BufReader::new(stderr).read_to_string(&mut text);
        let _ = stderr_tx.send(text);
    });

    let started = Instant::now();
    let cancel_key = request_id;
    let status = loop {
        if let Some(key) = cancel_key {
            if is_cancelled(key) {
                take_cancelled(key);
                kill_child_tree(&mut child, pid);
                return Err("已停止生成。".into());
            }
        }
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                let elapsed = started.elapsed();
                if elapsed >= CHAT_TOTAL_TIMEOUT {
                    kill_child_tree(&mut child, pid);
                    return Err(format!(
                        "豆包这轮超过 {} 秒还没答完，已经停止。可以稍后重试，或在设置里换个更快的模型。",
                        CHAT_TOTAL_TIMEOUT.as_secs()
                    ));
                }
                let (no_output_yet, saw_event) = state
                    .lock()
                    .map(|guard| (!guard.saw_output, guard.saw_event))
                    .unwrap_or((true, false));
                if no_output_yet && elapsed >= FIRST_EVENT_TIMEOUT {
                    kill_child_tree(&mut child, pid);
                    let hint = if saw_event {
                        "CLI 已经连上但一直没有正文"
                    } else {
                        "常见原因：CLI 没登录、卡在启动握手，或 stdin 没关闭"
                    };
                    return Err(format!(
                        "豆包 CLI 超过 {} 秒没有回复，已停止（{hint}）。",
                        FIRST_EVENT_TIMEOUT.as_secs()
                    ));
                }
                thread::sleep(Duration::from_millis(60));
            }
            Err(error) => return Err(format!("等待豆包 CLI 失败：{error}")),
        }
    };
    let _ = child.wait();

    let final_state = stdout_rx
        .recv_timeout(Duration::from_secs(3))
        .unwrap_or_default();
    let error_output = stderr_rx.recv_timeout(Duration::from_secs(3)).unwrap_or_default();

    if let Some(message) = final_state.error_message.clone() {
        return Err(map_error_message(&message, &error_output, status.as_ref().and_then(|s| s.code())));
    }
    let text = final_state
        .final_text
        .clone()
        .unwrap_or_else(|| final_state.text.clone())
        .trim()
        .to_string();
    if text.is_empty() {
        if let Some(detail) = cli_detail(&error_output) {
            return Err(map_error_message(
                &detail,
                &error_output,
                status.as_ref().and_then(|s| s.code()),
            ));
        }
        return Err("豆包没有返回正文（可能是模型空回了，换个说法再试）。".into());
    }
    Ok(DoubaoChatReply {
        text,
        session_id: final_state.session_id,
    })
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
fn map_error_message(message: &str, stderr: &str, exit_code: Option<i32>) -> String {    let trimmed = message.trim();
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
    if lower.contains("invalid_arguments") || trimmed.contains("无法识别参数") || trimmed.contains("参数非法") {
        return format!("豆包 CLI 不接受这次的参数：{trimmed}");
    }
    if lower.contains("数据不存在") || lower.contains("会话不存在") || lower.contains("session not found") {
        return format!("豆包的会话已经不在了（{trimmed}），这次会开一个新会话。");
    }
    if lower.contains("timeout") || trimmed.contains("超时") {
        return format!("豆包这次超时了：{trimmed}");
    }
    // 兜底：CLI 的原文通常已经是中文，直接带出来，避免用户只看到「未知错误」。
    let detail = cli_detail(stderr);
    match detail {
        Some(detail) if !trimmed.contains(&detail) => format!("豆包 CLI 出错：{trimmed}（{detail}）"),
        _ => format!("豆包 CLI 出错：{trimmed}"),
    }
}

fn looks_like_missing_session(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    error.contains("数据不存在")
        || error.contains("会话") && error.contains("不存在")
        || lower.contains("session")
}

/// stderr 里混着 `[cli-chat] {...}` 的运行日志，只保留真正像错误/提示的行。
fn cli_detail(stderr: &str) -> Option<String> {
    let mut picked: Vec<String> = Vec::new();
    for line in stderr.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("[cli-chat]") {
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
    let cli = match doubao_cli() {
        Ok(cli) => cli,
        Err(_) => {
            return Ok(DoubaoCliInfo {
                installed: false,
                path: None,
                version: None,
                logged_in: None,
                message: "没找到豆包 CLI。先 `npm install -g @bytedance/doubao-cli`，再 `doubao login`。"
                    .into(),
            })
        }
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
        assert!(looks_like_missing_session("豆包 CLI 出错：数据不存在（错误码 712017001）"));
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
