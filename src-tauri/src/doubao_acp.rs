//! 豆包 CLI 的 ACP（Agent Client Protocol）薄客户端。
//!
//! 为什么不用 `doubao -p`：实测非交互模式（`ask_risky` / `ask_always`）下 CLI 不会弹授权，
//! 模型可以直接读写工作目录外的文件，`-p` 协议里没有任何“拒绝”路径。ACP 模式则会把
//! 有副作用的工具调用发成 `session/request_permission`，客户端可以明确拒绝；同时
//! `tool_call` 事件会在工具真正执行**之前**到达，客户端可以立即 `session/cancel`，
//! 把包括只读 `Read` 在内的所有工具调用一起拦下来。
//!
//! 本模块只负责协议收发与纯解析，不依赖 Tauri；超时、取消、进程树回收和事件推送
//! 在 `doubao_chat.rs` 里编排。

use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        mpsc::{self, Receiver, RecvTimeoutError},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

/// ACP 协议版本（CLI 2.38.4 实测支持 1）。
pub const ACP_PROTOCOL_VERSION: u64 = 1;

/// 客户端信息里的版本号，仅用于协议握手标识。
pub const CLIENT_NAME: &str = "Maltese";
pub const CLIENT_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Clone, Copy, Debug)]
pub struct AcpTimeouts {
    /// 启动握手（initialize + session/new|load + 设置模型）上限。
    pub startup: Duration,
    /// 发出 prompt 后，一直没有正文（`agent_message_chunk`）的上限；thought 不解除首正文计时。
    pub first_event: Duration,
    /// 已经开始输出后，两段内容之间允许的空窗。
    pub idle: Duration,
    /// 单轮总上限（从进程启动算）。
    pub total: Duration,
}

impl Default for AcpTimeouts {
    fn default() -> Self {
        Self {
            startup: Duration::from_secs(20),
            first_event: Duration::from_secs(45),
            idle: Duration::from_secs(45),
            total: Duration::from_secs(240),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AcpErrorKind {
    Auth,
    NotFound,
    InvalidArguments,
    Busy,
    Protocol,
}

#[derive(Clone, Debug)]
pub struct AcpErrorInfo {
    pub code: i64,
    pub message: String,
    pub kind: AcpErrorKind,
}

impl AcpErrorInfo {
    pub fn is_not_found(&self) -> bool {
        self.kind == AcpErrorKind::NotFound
    }
}

/// 把 JSON-RPC `error` 对象翻译成可操作的中文错误信息。
pub fn parse_acp_error(error: &Value) -> AcpErrorInfo {
    let code = error.get("code").and_then(Value::as_i64).unwrap_or(-32603);
    let raw = error
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("豆包 CLI 返回了未知的 ACP 错误。")
        .trim()
        .to_string();
    let kind = match code {
        -32000 => AcpErrorKind::Auth,
        -32002 => AcpErrorKind::NotFound,
        -32602 => AcpErrorKind::InvalidArguments,
        -32901 => AcpErrorKind::Busy,
        _ => AcpErrorKind::Protocol,
    };
    let message = match kind {
        AcpErrorKind::Auth => {
            format!("豆包 CLI 还没登录：{raw}。先在终端跑一次 `doubao login`，再回来聊天。")
        }
        AcpErrorKind::NotFound => format!("豆包会话不存在或已被清理：{raw}"),
        AcpErrorKind::InvalidArguments => format!("豆包 CLI 不接受这次的参数：{raw}"),
        AcpErrorKind::Busy => format!("豆包 CLI 正忙：{raw}。等当前任务结束再试，或稍后重试。"),
        AcpErrorKind::Protocol => format!("豆包 CLI ACP 协议错误（{code}）：{raw}"),
    };
    AcpErrorInfo {
        code,
        message,
        kind,
    }
}

#[derive(Clone, Debug, Default)]
pub struct ConfigOptionValue {
    pub value: String,
    pub name: String,
}

#[derive(Clone, Debug, Default)]
pub struct ConfigOption {
    pub id: String,
    pub current_value: String,
    pub options: Vec<ConfigOptionValue>,
}

#[derive(Clone, Debug, Default)]
pub struct SessionInfo {
    pub session_id: String,
    pub config: Vec<ConfigOption>,
}

impl SessionInfo {
    pub fn option(&self, id: &str) -> Option<&ConfigOption> {
        self.config.iter().find(|item| item.id == id)
    }

    /// 把用户填的模型名 / 模型 ID 解析成 ACP `set_config_option` 需要的值。
    /// 找不到时返回 `Err`，绝不把错误名字静默吞掉。
    pub fn resolve_model(&self, requested: &str) -> Result<Option<String>, String> {
        let requested = requested.trim();
        if requested.is_empty() {
            return Ok(None);
        }
        let option = self.option("model");
        let Some(option) = option else {
            // 会话响应没带 configOptions 时，让 CLI 自己校验；错误会原样带回来。
            return Ok(Some(requested.to_string()));
        };
        for item in &option.options {
            if item.value.eq_ignore_ascii_case(requested) || item.name.trim() == requested {
                return Ok(Some(item.value.clone()));
            }
        }
        let names = option
            .options
            .iter()
            .map(|item| item.name.trim())
            .filter(|name| !name.is_empty())
            .take(8)
            .collect::<Vec<_>>()
            .join(" / ");
        Err(format!(
            "豆包 CLI 没有模型「{requested}」。可用模型：{names}。到聊天设置里留空（用 CLI 默认）或按 `doubao model list` 的名字填。"
        ))
    }

    /// ACP 的推理强度只有 low / high / max；其它值明确报错，不做静默降级。
    pub fn resolve_effort(&self, requested: &str) -> Result<Option<String>, String> {
        let requested = requested.trim();
        if requested.is_empty() {
            return Ok(None);
        }
        if !matches!(requested, "low" | "high" | "max") {
            return Err(format!(
                "豆包 CLI 只支持 low / high / max 三档推理强度，收到「{requested}」。到聊天设置里改一档，或留空用 CLI 默认。"
            ));
        }
        if let Some(option) = self.option("effort") {
            if !option.options.is_empty()
                && !option.options.iter().any(|item| item.value == requested)
            {
                return Err(format!(
                    "当前豆包模型不支持「{requested}」推理强度，请换一档。"
                ));
            }
        }
        Ok(Some(requested.to_string()))
    }
}

/// `session/new` 或 `session/load` 的结果解析。`fallback_id` 用于 `session/load`
/// 只返回配置、不重复返回 sessionId 的兼容情况。
pub fn parse_session_info(
    result: &Value,
    fallback_id: Option<&str>,
) -> Result<SessionInfo, String> {
    let session_id = result
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .or_else(|| fallback_id.map(str::to_string))
        .ok_or_else(|| "豆包 CLI 没有返回 sessionId，无法继续对话。".to_string())?;
    let mut config = Vec::new();
    if let Some(options) = result.get("configOptions").and_then(Value::as_array) {
        for option in options {
            let Some(id) = option.get("id").and_then(Value::as_str) else {
                continue;
            };
            let current_value = option
                .get("currentValue")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let mut values = Vec::new();
            if let Some(items) = option.get("options").and_then(Value::as_array) {
                for item in items {
                    let Some(value) = item.get("value").and_then(Value::as_str) else {
                        continue;
                    };
                    let name = item.get("name").and_then(Value::as_str).unwrap_or(value);
                    values.push(ConfigOptionValue {
                        value: value.to_string(),
                        name: name.to_string(),
                    });
                }
            }
            config.push(ConfigOption {
                id: id.to_string(),
                current_value,
                options: values,
            });
        }
    }
    Ok(SessionInfo { session_id, config })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PromptTimeout {
    /// 发出 prompt 后一直没有正文（45s 首正文分支）。
    FirstEvent,
    /// 已经开始输出，但两段内容之间空窗太久。
    Idle,
    /// 单轮总时长超过上限。
    Total,
}

/// 单轮 prompt 的超时状态机。放进纯模块是为了能直接测「45 秒首正文分支」，
/// 不必启动真实 CLI 等 45 秒。
#[derive(Clone, Debug)]
pub struct PromptWatch {
    pub started: Instant,
    pub prompt_started: Instant,
    pub last_activity: Instant,
    pub saw_content: bool,
    pub timeouts: AcpTimeouts,
}

impl PromptWatch {
    pub fn new(timeouts: AcpTimeouts) -> Self {
        let now = Instant::now();
        Self {
            started: now,
            prompt_started: now,
            last_activity: now,
            saw_content: false,
            timeouts,
        }
    }

    /// 真正发出 `session/prompt` 时调用：首正文时限从这一刻开始，不是从进程启动算。
    pub fn begin_prompt(&mut self) {
        let now = Instant::now();
        self.prompt_started = now;
        self.last_activity = now;
        self.saw_content = false;
    }

    /// 收到任何 `session/update` 都刷新空窗时钟；首正文之前不解除首正文分支。
    pub fn observe(&mut self) {
        self.last_activity = Instant::now();
    }

    /// 收到第一段正文后，首正文分支永久关闭，只保留空窗与总时长。
    pub fn mark_content(&mut self) {
        self.saw_content = true;
        self.last_activity = Instant::now();
    }

    pub fn check(&self, now: Instant) -> Option<PromptTimeout> {
        if now.saturating_duration_since(self.started) >= self.timeouts.total {
            return Some(PromptTimeout::Total);
        }
        if !self.saw_content
            && now.saturating_duration_since(self.prompt_started) >= self.timeouts.first_event
        {
            return Some(PromptTimeout::FirstEvent);
        }
        if self.saw_content
            && now.saturating_duration_since(self.last_activity) >= self.timeouts.idle
        {
            return Some(PromptTimeout::Idle);
        }
        None
    }
}

#[derive(Clone, Debug, Default)]
pub struct ToolCallInfo {
    pub tool_call_id: String,
    pub title: String,
    pub kind: String,
    pub status: String,
    pub locations: Vec<String>,
}

impl ToolCallInfo {
    pub fn summary(&self) -> String {
        let title = self.title.trim();
        let title = if title.is_empty() { "工具" } else { title };
        if self.locations.is_empty() {
            format!("豆包想调用工具：{title}")
        } else {
            format!("豆包想调用工具：{title}（{}）", self.locations.join("、"))
        }
    }
}

#[derive(Clone, Debug)]
pub enum AcpUpdate {
    MessageChunk(String),
    ThoughtChunk(String),
    ToolCall(ToolCallInfo),
    ToolUpdate(ToolCallInfo),
    Other,
}

/// 解析 `session/update` 的 update 对象。未知类型统一归到 `Other`，不中断会话。
pub fn parse_update(update: &Value) -> AcpUpdate {
    let kind = update
        .get("sessionUpdate")
        .and_then(Value::as_str)
        .unwrap_or("");
    match kind {
        "agent_message_chunk" => {
            let text = update
                .pointer("/content/text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            AcpUpdate::MessageChunk(text)
        }
        "agent_thought_chunk" => {
            let text = update
                .pointer("/content/text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            AcpUpdate::ThoughtChunk(text)
        }
        "tool_call" => AcpUpdate::ToolCall(parse_tool_call(update)),
        "tool_call_update" => AcpUpdate::ToolUpdate(parse_tool_call(update)),
        _ => AcpUpdate::Other,
    }
}

fn parse_tool_call(value: &Value) -> ToolCallInfo {
    let locations = value
        .get("locations")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.get("path").and_then(Value::as_str))
                .map(str::to_string)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    ToolCallInfo {
        tool_call_id: value
            .get("toolCallId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        title: value
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        kind: value
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        status: value
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        locations,
    }
}

/// 对 `session/request_permission` 的拒绝响应：优先选择 `reject_once`，否则直接 cancelled。
pub fn permission_reject_result(params: &Value) -> Value {
    let options = params.get("options").and_then(Value::as_array);
    if let Some(options) = options {
        if let Some(option_id) = options
            .iter()
            .find(|item| item.get("kind").and_then(Value::as_str) == Some("reject_once"))
            .and_then(|item| item.get("optionId"))
            .and_then(Value::as_str)
        {
            return json!({ "outcome": { "outcome": "selected", "optionId": option_id } });
        }
    }
    json!({ "outcome": { "outcome": "cancelled" } })
}

pub fn request(id: u64, method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })
}

pub fn notification(method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "method": method, "params": params })
}

#[derive(Debug)]
pub enum RecvResult {
    Message(Value),
    Timeout,
    Closed,
}

/// ACP stdio 客户端：一个子进程 + 一个读线程；写是同步的（每条消息一行 JSON）。
pub struct AcpClient {
    child: Child,
    stdin: Option<ChildStdin>,
    rx: Receiver<Value>,
    stderr: Arc<Mutex<String>>,
    _reader: thread::JoinHandle<()>,
    _stderr: thread::JoinHandle<()>,
}

impl AcpClient {
    /// 启动 `<doubao> acp serve -C <workspace> --permission-mode default`。
    pub fn spawn(cli: &Path, workspace: &Path) -> Result<Self, String> {
        let mut command = Command::new(cli);
        command
            .arg("acp")
            .arg("serve")
            .arg("-C")
            .arg(workspace)
            .arg("--permission-mode")
            .arg("default");
        Self::spawn_command(command, workspace)
    }

    /// 给集成测试用的入口：调用方自己设置 program/args（例如 Node 假 ACP 服务）。
    pub fn spawn_command(mut command: Command, workspace: &Path) -> Result<Self, String> {
        command
            .current_dir(workspace)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let program = command.get_program().to_string_lossy().into_owned();
        let mut child = command
            .spawn()
            .map_err(|error| format!("无法启动豆包 CLI ACP 服务（{program}）：{error}"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "无法读取豆包 CLI ACP 输出。".to_string())?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| "无法读取豆包 CLI ACP 错误输出。".to_string())?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "无法写入豆包 CLI ACP 输入。".to_string())?;

        let (tx, rx) = mpsc::channel::<Value>();
        let reader = thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) => break,
                    Ok(_) => {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
                            continue;
                        };
                        if tx.send(value).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });
        let stderr_text = Arc::new(Mutex::new(String::new()));
        let stderr_capture = stderr_text.clone();
        let stderr_reader = thread::spawn(move || {
            let mut reader = BufReader::new(stderr);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) => break,
                    Ok(_) => {
                        if let Ok(mut text) = stderr_capture.lock() {
                            // 只保留最近 8 KB，避免长日志无限增长。
                            text.push_str(&line);
                            if text.len() > 8 * 1024 {
                                let cut = text.len() - 8 * 1024;
                                text.drain(..cut);
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
        });

        Ok(Self {
            child,
            stdin: Some(stdin),
            rx,
            stderr: stderr_text,
            _reader: reader,
            _stderr: stderr_reader,
        })
    }

    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    pub fn child_mut(&mut self) -> &mut Child {
        &mut self.child
    }

    pub fn stderr(&self) -> String {
        self.stderr
            .lock()
            .map(|text| text.clone())
            .unwrap_or_default()
    }

    pub fn send(&mut self, value: &Value) -> Result<(), String> {
        let Some(stdin) = self.stdin.as_mut() else {
            return Err("豆包 CLI 的 ACP 输入已经关闭。".to_string());
        };
        let line = serde_json::to_string(value)
            .map_err(|error| format!("序列化 ACP 消息失败：{error}"))?;
        stdin
            .write_all(line.as_bytes())
            .and_then(|_| stdin.write_all(b"\n"))
            .and_then(|_| stdin.flush())
            .map_err(|error| format!("写入豆包 CLI ACP 失败：{error}"))
    }

    pub fn send_request(&mut self, id: u64, method: &str, params: Value) -> Result<(), String> {
        self.send(&request(id, method, params))
    }

    pub fn notify(&mut self, method: &str, params: Value) -> Result<(), String> {
        self.send(&notification(method, params))
    }

    pub fn recv(&self, timeout: Duration) -> RecvResult {
        match self.rx.recv_timeout(timeout) {
            Ok(value) => RecvResult::Message(value),
            Err(RecvTimeoutError::Timeout) => RecvResult::Timeout,
            Err(RecvTimeoutError::Disconnected) => RecvResult::Closed,
        }
    }

    /// 关闭 stdin，让 CLI 有机会正常退出（会话在不被 kill 的情况下也会持久化）。
    pub fn close_stdin(&mut self) {
        self.stdin.take();
    }
}

impl Drop for AcpClient {
    fn drop(&mut self) {
        self.stdin.take();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn prompt_watch_fires_first_event_branch_before_any_content() {
        let watch = PromptWatch::new(AcpTimeouts {
            startup: Duration::from_secs(10),
            first_event: Duration::from_secs(45),
            idle: Duration::from_secs(45),
            total: Duration::from_secs(240),
        });
        assert_eq!(
            watch.check(watch.prompt_started + Duration::from_secs(44)),
            None
        );
        assert_eq!(
            watch.check(watch.prompt_started + Duration::from_secs(45)),
            Some(PromptTimeout::FirstEvent)
        );
    }

    #[test]
    fn prompt_watch_switches_to_idle_after_content_and_never_fires_first_event_again() {
        let mut watch = PromptWatch::new(AcpTimeouts {
            startup: Duration::from_secs(10),
            first_event: Duration::from_secs(45),
            idle: Duration::from_secs(45),
            total: Duration::from_secs(240),
        });
        watch.mark_content();
        let content_at = watch.last_activity;
        assert_eq!(
            watch.check(content_at + Duration::from_secs(44)),
            None,
            "已经开始输出后，首正文 45s 分支必须关闭"
        );
        assert_eq!(
            watch.check(content_at + Duration::from_secs(45)),
            Some(PromptTimeout::Idle)
        );
        assert_eq!(
            watch.check(content_at + Duration::from_secs(250)),
            Some(PromptTimeout::Total)
        );
    }

    #[test]
    fn begin_prompt_resets_first_event_clock_and_content_flag() {
        let mut watch = PromptWatch::new(AcpTimeouts {
            startup: Duration::from_secs(10),
            first_event: Duration::from_secs(45),
            idle: Duration::from_secs(45),
            total: Duration::from_secs(240),
        });
        watch.mark_content();
        let old_prompt = watch.prompt_started;
        watch.begin_prompt();
        assert!(!watch.saw_content, "新一轮 prompt 必须重新等首正文");
        assert!(watch.prompt_started >= old_prompt);
    }

    #[test]
    fn resolves_ui_model_name_to_acp_value_and_rejects_unknown() {
        let info = parse_session_info(
            &json!({
                "sessionId": "s1",
                "configOptions": [{
                    "id": "model",
                    "currentValue": "person-glm-5-4",
                    "options": [
                        { "value": "person-glm-5-4", "name": "GLM 5.4" },
                        { "value": "5", "name": "Auto" }
                    ]
                }]
            }),
            None,
        )
        .unwrap();
        assert_eq!(
            info.resolve_model("GLM 5.4").unwrap(),
            Some("person-glm-5-4".into())
        );
        let error = info.resolve_model("不存在的模型").unwrap_err();
        assert!(error.contains("没有模型"));
        assert!(error.contains("GLM 5.4"));
    }

    #[test]
    fn effort_only_accepts_low_high_max() {
        let info = parse_session_info(
            &json!({
                "sessionId": "s1",
                "configOptions": [{
                    "id": "effort",
                    "options": [
                        { "value": "low", "name": "Low" },
                        { "value": "high", "name": "High" },
                        { "value": "max", "name": "Max" }
                    ]
                }]
            }),
            None,
        )
        .unwrap();
        assert_eq!(info.resolve_effort("high").unwrap(), Some("high".into()));
        assert!(info
            .resolve_effort("none")
            .unwrap_err()
            .contains("low / high / max"));
    }

    #[test]
    fn permission_rejection_prefers_reject_once() {
        let params = json!({
            "options": [
                { "optionId": "allow_once", "kind": "allow_once" },
                { "optionId": "reject_once", "kind": "reject_once" }
            ]
        });
        assert_eq!(
            permission_reject_result(&params),
            json!({ "outcome": { "outcome": "selected", "optionId": "reject_once" } })
        );
        assert_eq!(
            permission_reject_result(&json!({ "options": [] })),
            json!({ "outcome": { "outcome": "cancelled" } })
        );
    }

    #[test]
    fn parses_tool_call_and_tool_call_update() {
        let update = json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "t1",
            "title": "Read",
            "kind": "read",
            "status": "pending",
            "locations": [{ "path": "C:\\Users\\Administrator\\Documents\\secret.txt" }]
        });
        match parse_update(&update) {
            AcpUpdate::ToolCall(info) => {
                assert_eq!(info.title, "Read");
                assert_eq!(info.kind, "read");
                assert_eq!(info.locations.len(), 1);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn maps_acp_auth_error_to_chinese_hint() {
        let error = parse_acp_error(&json!({ "code": -32000, "message": "login required" }));
        assert_eq!(error.kind, AcpErrorKind::Auth);
        assert!(error.message.contains("doubao login"));
    }
}
