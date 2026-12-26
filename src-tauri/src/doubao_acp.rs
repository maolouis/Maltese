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
//!
//! 事件归属（P1 历史回放隔离）：`session/load` 会把整段历史按 `session/update` 原样
//! 回放，这些回放和本轮的正文/工具事件在协议上长得一模一样。`AcpTurn` 只在
//! `begin_prompt()`（本轮 `session/prompt` 已发出）之后才开始收事件，回放阶段的
//! 正文、`tool_call`、`tool_call_update` 一律丢弃；进入本轮后也只把状态为
//! `pending` / `in_progress` 的 `tool_call` 当成本轮调用。

use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet},
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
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
    /// 工具在途期间，连续没有事件的上限（不再套用 45s 首正文/空窗）。
    pub tool_idle: Duration,
    /// 已有正文、无工具在途，末字是句末标点后的软收口时限。
    pub post_content_idle: Duration,
    /// 已有正文、末字不是句末标点时的放宽软收口时限。
    pub post_content_idle_open: Duration,
    /// 单轮总上限（从进程启动算）。
    pub total: Duration,
}

impl Default for AcpTimeouts {
    fn default() -> Self {
        Self {
            startup: Duration::from_secs(20),
            first_event: Duration::from_secs(45),
            tool_idle: Duration::from_secs(120),
            post_content_idle: Duration::from_secs(15),
            post_content_idle_open: Duration::from_secs(20),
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
    pub raw: String,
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
    let raw_lower = raw.to_ascii_lowercase();
    if raw.contains("正在运行的 Doubao CLI 服务与本次请求的配置不一致")
        || raw.contains("服务与本次请求的配置不一致")
        || raw_lower.contains("service_unavailable")
    {
        return AcpErrorInfo {
            code,
            raw: raw.clone(),
            message: format!(
                "豆包 CLI 服务版本/配置不一致（{raw}）。请先退出所有豆包 CLI 进程（含后台 shim），再回聊天重试。"
            ),
            kind: AcpErrorKind::Protocol,
        };
    }
    let message = match kind {
        AcpErrorKind::Auth => {
            // 2.0.9.1：先区分企业/团队账号与存储故障，否则前端会把所有 Auth 错误
            // 都归成“未登录”，继续弹登录按钮形成死循环。
            if raw.contains("企业账号") || raw.contains("团队账号") || raw_lower.contains("enterprise_required") {
                format!(
                    "豆包 CLI 需要企业/团队账号：{raw}。当前账号不是企业订阅；换企业账号（终端 doubao logout → doubao login），或改用 DSH / 本地模型。"
                )
            } else if raw.contains("安全存储") || raw.contains("无法访问登录数据") || raw_lower.contains("auth_unavailable") {
                format!(
                    "豆包 CLI 登录数据不可用：{raw}。检查登录数据目录权限，或改用 DSH / 本地模型。"
                )
            } else {
                format!("豆包 CLI 还没登录：{raw}。先在终端跑一次 `doubao login`，再回来聊天。")
            }
        }
        AcpErrorKind::NotFound => format!("豆包会话不存在或已被清理：{raw}"),
        AcpErrorKind::InvalidArguments => format!("豆包 CLI 不接受这次的参数：{raw}"),
        AcpErrorKind::Busy => format!("豆包 CLI 正忙：{raw}。等当前任务结束再试，或稍后重试。"),
        AcpErrorKind::Protocol => format!("豆包 CLI ACP 协议错误（{code}）：{raw}"),
    };
    AcpErrorInfo {
        code,
        raw,
        message,
        kind,
    }
}

/// `session/new` / `session/load` 返回的权限模式声明。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionModes {
    pub current_mode_id: String,
    pub available_mode_ids: Vec<String>,
}

impl SessionModes {
    pub fn has(&self, mode: &str) -> bool {
        self.available_mode_ids
            .iter()
            .any(|value| value.eq_ignore_ascii_case(mode))
    }

}

/// 解析 ACP `modes`：`currentModeId` + `availableModes[].id`。
///
/// 2.38.4 不返回该字段；2.39.2 返回 `{ currentModeId, availableModes: [...] }`。
/// 缺失时返回 `None`，由调用方按旧版 CLI 的受控默认处理，不靠版本号猜测。
pub fn parse_session_modes(result: &Value) -> Option<SessionModes> {
    let modes = result.get("modes")?;
    if !modes.is_object() {
        return None;
    }
    let current_mode_id = modes
        .get("currentModeId")
        .or_else(|| modes.get("currentMode"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let mut available_mode_ids = Vec::new();
    if let Some(items) = modes.get("availableModes").and_then(Value::as_array) {
        for item in items {
            let id = item
                .get("id")
                .or_else(|| item.get("modeId"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if !id.is_empty() {
                available_mode_ids.push(id.to_string());
            }
        }
    }
    Some(SessionModes {
        current_mode_id,
        available_mode_ids,
    })
}

// T-46：权限模式与策略判定已迁到 `doubao_permission.rs`，这里只保留协议收发与解析。
// 重新导出保持旧调用点兼容（`doubao_chat` / 契约测试仍可从本模块引用）。
pub use crate::doubao_permission::{
    mode_unavailable, permission_action, set_mode_retryable, PermissionAction, PermissionMode,
    PermissionStartup,
};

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
    pub modes: Option<SessionModes>,
}

/// `doubao model list --json` 给出的单个模型能力（由 `doubao_model_catalog` 解析）。
/// 放在协议模块里是为了让「会话声明 + CLI 清单」的判定能在独立测试二进制里纯函数验证。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCapability {
    pub id: String,
    pub name: String,
    /// 该模型实际支持的推理强度（如 GLM 5.4 只有 low/high/max）。
    pub efforts: Vec<String>,
    pub default_effort: String,
    pub is_default: bool,
}

impl ModelCapability {
    pub fn supports_effort(&self, requested: &str) -> bool {
        let requested = requested.trim();
        self.efforts
            .iter()
            .any(|value| value.trim().eq_ignore_ascii_case(requested))
    }

    pub fn display(&self) -> String {
        let name = self.name.trim();
        if name.is_empty() {
            self.id.clone()
        } else {
            name.to_string()
        }
    }
}

/// 一次参数下发的最终决定：`value=None` = 不下发、跟随 CLI；`notice` 是非阻断提示。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ConfigChoice {
    pub value: Option<String>,
    pub notice: Option<String>,
}

impl ConfigChoice {
    pub fn applied(value: String) -> Self {
        Self {
            value: Some(value),
            notice: None,
        }
    }

    pub fn skipped(notice: impl Into<String>) -> Self {
        Self {
            value: None,
            notice: Some(notice.into()),
        }
    }
}

fn option_matches(value: &str, name: &str, requested: &str) -> bool {
    value.trim().eq_ignore_ascii_case(requested) || name.trim().eq_ignore_ascii_case(requested)
}

fn model_error(requested: &str, available: &str, source: &str) -> String {
    let available = if available.trim().is_empty() {
        "（CLI 没有列出可用模型）"
    } else {
        available
    };
    format!(
        "豆包 CLI 没有模型「{requested}」（按{source}校验）。\
当前值：{requested}。可用模型：{available}。\
下一步：到聊天设置里从列表重选，或把模型留空跟随 CLI 默认（最稳）。"
    )
}

impl SessionInfo {
    pub fn option(&self, id: &str) -> Option<&ConfigOption> {
        self.config.iter().find(|item| item.id == id)
    }

    /// `session/set_config_option` 的返回里带最新的 configOptions：换模型后
    /// effort 档位可能变化，必须用最新一份校验下一次设置，不能沿用旧快照。
    pub fn update_config(&mut self, result: &Value) {
        let config = parse_config_options(result);
        if !config.is_empty() {
            self.config = config;
        }
    }

    /// 模型解析（返回可行动错误或「跟随 CLI」的非阻断降级）：
    /// 1. 会话带 model 选项 → 按会话声明映射（id 或显示名都接受）；
    /// 2. 旧版 CLI / `session/load` 不带 configOptions → 用 `model list` 清单校验；
    /// 3. 清单也拿不到 → 不下发未经校验的模型，跟随 CLI 默认并给出降级说明。
    pub fn resolve_model_with(
        &self,
        requested: &str,
        models: &[ModelCapability],
    ) -> Result<ConfigChoice, String> {
        let requested = requested.trim();
        if requested.is_empty() {
            return Ok(ConfigChoice::default());
        }
        if let Some(option) = self
            .option("model")
            .filter(|option| !option.options.is_empty())
        {
            if let Some(item) = option
                .options
                .iter()
                .find(|item| option_matches(&item.value, &item.name, requested))
            {
                return Ok(ConfigChoice::applied(item.value.clone()));
            }
            let names = option
                .options
                .iter()
                .map(|item| item.name.trim())
                .filter(|name| !name.is_empty())
                .take(12)
                .collect::<Vec<_>>()
                .join(" / ");
            return Err(model_error(requested, &names, "当前会话"));
        }
        if models.is_empty() {
            return Ok(ConfigChoice::skipped(
                "豆包 CLI 这次没有返回模型清单（旧版 CLI 或 `model list` 读取失败），\
已不下发模型参数、跟随 CLI 默认，聊天继续。\
下一步：到聊天设置点「刷新模型列表」后重选，或保持「CLI 默认模型」。",
            ));
        }
        if let Some(model) = models
            .iter()
            .find(|model| option_matches(&model.id, &model.name, requested))
        {
            return Ok(ConfigChoice::applied(model.id.clone()));
        }
        let names = models
            .iter()
            .map(ModelCapability::display)
            .take(12)
            .collect::<Vec<_>>()
            .join(" / ");
        Err(model_error(requested, &names, "`doubao model list`"))
    }

    /// 推理强度解析（**永不返回错误**）：只有 CLI 明确声明支持的值才下发；
    /// 未声明 / 列表为空 / 不支持所选档位一律回退为「跟随 CLI」并给非阻断提示。
    ///
    /// `model` 是这次真正生效的模型在 `model list` 里的清单项（拿不到就传 None）：
    /// `session/new` 的 effort 五档是全局的，必须再用每模型 `efforts` 收窄。
    pub fn resolve_effort_with(
        &self,
        requested: &str,
        model: Option<&ModelCapability>,
    ) -> ConfigChoice {
        let requested = requested.trim();
        if requested.is_empty() {
            return ConfigChoice::default();
        }
        let declared: Option<Vec<(String, String)>> = match self.option("effort") {
            Some(option) if !option.options.is_empty() => Some(
                option
                    .options
                    .iter()
                    .map(|item| (item.value.clone(), item.name.clone()))
                    .collect(),
            ),
            // 声明了 effort 选项但列表为空：没有可校验的档位，视为不支持。
            Some(_) => Some(Vec::new()),
            // 旧版 CLI / session/load 完全没有 effort 选项。
            None => None,
        };
        let supported: Vec<(String, String)> = match (declared, model) {
            (Some(mut list), Some(model)) if !model.efforts.is_empty() => {
                // 会话声明（可能是全局五档）与模型清单取交集，CLI 明确不支持的绝不下发。
                list.retain(|(value, _)| model.supports_effort(value));
                list
            }
            // 模型清单明确声明了「没有任何档位」→ 视为不支持。
            (Some(_), Some(_)) => Vec::new(),
            (Some(list), None) => list,
            (None, Some(model)) => model
                .efforts
                .iter()
                .map(|value| (value.clone(), value.clone()))
                .collect(),
            (None, None) => Vec::new(),
        };

        if supported.is_empty() {
            let reason = if self.option("effort").is_none() {
                "豆包 CLI 这次没有声明推理强度选项".to_string()
            } else if self
                .option("effort")
                .map(|option| option.options.is_empty())
                .unwrap_or(false)
            {
                "豆包 CLI 声明了推理强度选项但没有给出可用档位".to_string()
            } else if let Some(model) = model {
                format!("所选模型 {} 没有声明可用的推理强度", model.display())
            } else {
                "无法校验当前模型的推理强度".to_string()
            };
            return ConfigChoice::skipped(format!(
                "当前值：{requested}。{reason}（可用档位：无声明）。\
本轮已自动回退为「跟随 CLI」、聊天继续。\
下一步：到聊天设置或聊天栏选一个档位，或保持「跟随 CLI」。"
            ));
        }

        if let Some((value, _)) = supported
            .iter()
            .find(|(value, name)| option_matches(value, name, requested))
        {
            return ConfigChoice::applied(value.clone());
        }
        let values = supported
            .iter()
            .map(|(value, name)| {
                if name.trim().is_empty() {
                    value.clone()
                } else {
                    format!("{}（{}）", name.trim(), value)
                }
            })
            .collect::<Vec<_>>()
            .join("、");
        let model_label = model
            .map(ModelCapability::display)
            .unwrap_or_else(|| "当前模型".to_string());
        ConfigChoice::skipped(format!(
            "当前值：{requested}。所选模型 {model_label} 不支持这个推理强度，\
可用档位：{values}。本轮已自动回退为「跟随 CLI」、聊天继续。\
下一步：到聊天设置或聊天栏选一个可用档位，或保持「跟随 CLI」。"
        ))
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
    let config = parse_config_options(result);
    Ok(SessionInfo {
        session_id,
        config,
        modes: parse_session_modes(result),
    })
}

/// 解析 `configOptions` 数组（session/new、session/load 与 set_config_option
/// 的返回都用同一结构）。未知/缺字段的项直接跳过，不让一条坏配置拖垮整轮。
fn parse_config_options(result: &Value) -> Vec<ConfigOption> {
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
    config
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PromptTimeout {
    /// 未收到正文且无工具在途，45s 首正文分支。
    FirstEvent,
    /// 工具在途期间，连续 120s 没有事件。
    ToolIdle,
    /// 已有正文、无工具在途，尾部静默达到软收口时限：正常返回正文，不报错。
    SoftDone,
    /// 单轮总时长超过上限。
    Total,
}

/// 单轮 prompt 的原生状态机：区分首正文、工具在途与已有正文后的软收口。
/// 放进纯模块是为了能直接测三段超时，不必启动真实 CLI 等几十秒。
#[derive(Clone, Debug)]
pub struct PromptWatch {
    pub started: Instant,
    pub prompt_started: Instant,
    pub last_activity: Instant,
    pub saw_content: bool,
    pub timeouts: AcpTimeouts,
    active_tools: HashSet<String>,
    last_content_char: Option<char>,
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
            active_tools: HashSet::new(),
            last_content_char: None,
        }
    }

    /// 真正发出 `session/prompt` 时调用：首正文时限从这一刻开始，不是从进程启动算。
    pub fn begin_prompt(&mut self) {
        let now = Instant::now();
        self.started = now;
        self.prompt_started = now;
        self.last_activity = now;
        self.saw_content = false;
        self.active_tools.clear();
        self.last_content_char = None;
    }

    /// 收到任何 `session/update` 都刷新空窗时钟；首正文之前不解除首正文分支。
    pub fn observe(&mut self) {
        self.last_activity = Instant::now();
    }

    /// 收到第一段正文后，首正文分支永久关闭，只保留工具态/软收口/总时长。
    pub fn mark_content(&mut self, text: &str) {
        self.saw_content = true;
        self.last_activity = Instant::now();
        if let Some(ch) = text.chars().last() {
            self.last_content_char = Some(ch);
        }
    }

    pub fn note_tool_started(&mut self, tool_call_id: &str) {
        if !tool_call_id.is_empty() {
            self.active_tools.insert(tool_call_id.to_string());
        }
        self.last_activity = Instant::now();
    }

    pub fn note_tool_finished(&mut self, tool_call_id: &str) {
        if !tool_call_id.is_empty() {
            self.active_tools.remove(tool_call_id);
        }
        self.last_activity = Instant::now();
    }

    pub fn tool_in_flight(&self) -> bool {
        !self.active_tools.is_empty()
    }

    fn soft_done_idle(&self) -> Duration {
        let ended = self
            .last_content_char
            .map(|ch| matches!(ch, '.' | '。' | '!' | '！' | '?' | '？'))
            .unwrap_or(false);
        if ended {
            self.timeouts.post_content_idle
        } else {
            self.timeouts.post_content_idle_open
        }
    }

    pub fn check(&self, now: Instant) -> Option<PromptTimeout> {
        if now.saturating_duration_since(self.started) >= self.timeouts.total {
            return Some(PromptTimeout::Total);
        }
        if self.tool_in_flight() {
            if now.saturating_duration_since(self.last_activity) >= self.timeouts.tool_idle {
                return Some(PromptTimeout::ToolIdle);
            }
            // 工具在途时不走首正文/软收口分支，避免 45s 误杀长工具。
            return None;
        }
        if !self.saw_content {
            if now.saturating_duration_since(self.prompt_started) >= self.timeouts.first_event {
                return Some(PromptTimeout::FirstEvent);
            }
            return None;
        }
        if now.saturating_duration_since(self.last_activity) >= self.soft_done_idle() {
            return Some(PromptTimeout::SoftDone);
        }
        None
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ToolCallInfo {
    pub tool_call_id: String,
    pub title: String,
    pub kind: String,
    pub status: String,
    pub locations: Vec<String>,
    /// 原始参数只在内存里参与策略判定与脱敏摘要，**不落盘、不进用户可见文案**。
    pub raw_input: Option<Value>,
}

impl ToolCallInfo {
    /// G3：用户可见摘要只保留标题与路径数量，绝不拼接绝对路径。
    pub fn summary(&self) -> String {
        let title = crate::agent_tools::sanitize_title(&self.title);
        let title = if title.is_empty() { "工具" } else { &title };
        if self.locations.is_empty() {
            format!("豆包想调用工具：{title}")
        } else {
            format!("豆包想调用工具：{title}（涉及 {} 个路径）", self.locations.len())
        }
    }
}

#[derive(Clone, Debug)]
pub enum AcpUpdate {
    MessageChunk(String),
    ThoughtChunk(String),
    ToolCall(ToolCallInfo),
    ToolUpdate(ToolCallInfo),
    /// G2：Agent 自行切换权限模式。
    ModeChanged(String),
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
        "current_mode_update" => AcpUpdate::ModeChanged(
            update
                .get("currentModeId")
                .or_else(|| update.get("modeId"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string(),
        ),
        _ => AcpUpdate::Other,
    }
}

pub fn parse_tool_call(value: &Value) -> ToolCallInfo {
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
        raw_input: value.get("rawInput").cloned(),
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

/// 一条 `session/update` 对本轮产生的影响。`handle_notification` 之外不再做二次判断。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TurnEffect {
    /// 不属于本轮（`session/load` 回放、已被拒绝后的正文、已结束的工具调用）。
    Ignored,
    /// 本轮正文增量。
    Delta(String),
    /// 本轮思维片段：只刷新活动时钟，不进正文。
    Thought,
    /// 本轮 `pending` / `in_progress` 的工具调用被策略拒绝：调用方提示后必须取消。
    ToolCall(ToolCallInfo),
    /// 工具调用在当前档位被允许：不取消，继续执行并等 `tool_call_update`。
    ToolCallAllowed(ToolCallInfo),
    /// 只看到 completed / failed 后置回执：轻量收尾。
    ToolFinished(ToolCallInfo),
    /// G1：没有前置 `tool_call` 的迟到回执。`denied` 表示该 kind 在当前档位也不允许，
    /// 需要按安全拒绝收口；否则只提示 late_violation，不误杀。
    LateViolation { tool: ToolCallInfo, denied: bool },
    /// G2：Agent 自行切换到档位不允许的权限模式。
    ModeViolation(String),
}

/// 单轮 prompt 的事件闸门。
///
/// `session/load` 的整段历史都以 `session/update` 回放，时间上早于本轮
/// `session/prompt`。所以 `begin_prompt()` 之前一律 `Ignored`：正文不进 `text`、
/// 不推送 delta、历史 `tool_call` 也不会置 `security_denied`（否则每次续聊都会被
/// 上一轮的旧工具调用判成安全违规）。
#[derive(Clone, Debug, Default)]
pub struct AcpTurn {
    text: String,
    tool_notes: Vec<String>,
    denials: Vec<String>,
    denial_messages: Vec<String>,
    security_denied: bool,
    accepting: bool,
    /// 合并后的进行态工具调用：重复/增量 update 必须携带最新 kind、locations、rawInput 重新过门禁。
    known_tools: BTreeMap<String, ToolCallInfo>,
    denied_immediate: bool,
    late_violation: bool,
    late_tool: Option<ToolCallInfo>,
    mode_violation: bool,
    violated_mode: String,
}

fn merge_raw_input(existing: Option<&Value>, incoming: Option<&Value>) -> Option<Value> {
    match (existing, incoming) {
        (Some(Value::Object(old)), Some(Value::Object(new))) => {
            let mut merged = old.clone();
            for (key, value) in new {
                merged.insert(key.clone(), value.clone());
            }
            Some(Value::Object(merged))
        }
        (_, Some(new)) => Some(new.clone()),
        (old, None) => old.cloned(),
    }
}

fn merge_tool(existing: &ToolCallInfo, incoming: &ToolCallInfo) -> ToolCallInfo {
    let mut locations = existing.locations.clone();
    for location in &incoming.locations {
        if !locations
            .iter()
            .any(|known| known.eq_ignore_ascii_case(location))
        {
            locations.push(location.clone());
        }
    }
    ToolCallInfo {
        tool_call_id: existing.tool_call_id.clone(),
        title: if incoming.title.trim().is_empty() {
            existing.title.clone()
        } else {
            incoming.title.clone()
        },
        kind: if incoming.kind.trim().is_empty() {
            existing.kind.clone()
        } else {
            incoming.kind.clone()
        },
        status: if incoming.status.trim().is_empty() {
            existing.status.clone()
        } else {
            incoming.status.clone()
        },
        locations,
        raw_input: merge_raw_input(existing.raw_input.as_ref(), incoming.raw_input.as_ref()),
    }
}

fn tool_carries_new_gate_input(existing: &ToolCallInfo, incoming: &ToolCallInfo) -> bool {
    let kind_changed = !incoming.kind.trim().is_empty()
        && !incoming.kind.eq_ignore_ascii_case(&existing.kind);
    let locations_changed = incoming
        .locations
        .iter()
        .any(|location| {
            !existing
                .locations
                .iter()
                .any(|known| known.eq_ignore_ascii_case(location))
        });
    let raw_changed = incoming
        .raw_input
        .as_ref()
        .is_some_and(|value| existing.raw_input.as_ref() != Some(value));
    kind_changed || locations_changed || raw_changed
}

impl AcpTurn {
    /// 本轮 `session/prompt` 已发出：清空上一轮的状态，并开始接收事件。
    pub fn begin_prompt(&mut self) {
        self.text.clear();
        self.tool_notes.clear();
        self.denials.clear();
        self.denial_messages.clear();
        self.security_denied = false;
        self.accepting = true;
        self.known_tools.clear();
        self.denied_immediate = false;
        self.late_violation = false;
        self.late_tool = None;
        self.mode_violation = false;
        self.violated_mode.clear();
    }

    /// 是否已经进入本轮（`session/load` 回放阶段为 `false`）。
    pub fn accepting(&self) -> bool {
        self.accepting
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn security_denied(&self) -> bool {
        self.security_denied
    }

    pub fn has_denials(&self) -> bool {
        !self.denials.is_empty()
    }

    pub fn late_violation(&self) -> bool {
        self.late_violation
    }

    pub fn late_tool(&self) -> Option<&ToolCallInfo> {
        self.late_tool.as_ref()
    }

    pub fn mode_violation(&self) -> bool {
        self.mode_violation
    }

    pub fn violated_mode(&self) -> &str {
        &self.violated_mode
    }

    /// 是否必须 0ms 强杀。直接使用 `GateDecision.immediate`，不再从原始 kind 猜测。
    pub fn immediate_denial(&self) -> bool {
        self.denied_immediate
    }

    /// 旧行为（严格档、无审计）：保留给单测与纯解析调用点。
    pub fn apply_update(&mut self, update: &AcpUpdate) -> TurnEffect {
        let mut gate = crate::doubao_permission::StrictGate;
        self.apply_update_with_gate(update, &mut gate)
    }

    /// T-46：所有 `session/update` 都经过档位门禁。
    pub fn apply_update_with_gate(
        &mut self,
        update: &AcpUpdate,
        gate: &mut dyn crate::doubao_permission::ToolGate,
    ) -> TurnEffect {
        if !self.accepting {
            // P2：握手期的 current_mode_update 同样纳入监控；正文/工具仍属于 session/load 历史回放，
            // 不能因为回放里的旧工具调用把新一轮判成拒绝。
            if let AcpUpdate::ModeChanged(mode) = update {
                let decision = gate.on_mode_update(mode);
                if !decision.allow {
                    self.mode_violation = true;
                    self.violated_mode = mode.clone();
                    return TurnEffect::ModeViolation(mode.clone());
                }
            }
            return TurnEffect::Ignored;
        }
        match update {
            AcpUpdate::MessageChunk(text) => {
                if self.security_denied || text.is_empty() {
                    return TurnEffect::Ignored;
                }
                self.text.push_str(text);
                TurnEffect::Delta(text.clone())
            }
            AcpUpdate::ThoughtChunk(_) => TurnEffect::Thought,
            AcpUpdate::ToolCall(tool) => {
                if self.security_denied {
                    return TurnEffect::Ignored;
                }
                let active = matches!(tool.status.as_str(), "" | "pending" | "in_progress");
                if !active {
                    // G1：`tool_call` 也可能直接是 completed/failed（历史或迟到）。
                    return self.handle_late_update(tool.clone(), gate);
                }
                if !tool.tool_call_id.is_empty() {
                    if let Some(existing) = self.known_tools.get(&tool.tool_call_id).cloned() {
                        // 重复 tool_call 可能携带升级后的 kind/locations/rawInput，必须重新 gate。
                        return self.regate_known_tool(existing, tool.clone(), gate);
                    }
                }
                self.gate_tool_call(tool.clone(), gate)
            }
            AcpUpdate::ToolUpdate(tool) => {
                if tool.status == "failed" && tool.title.to_ascii_lowercase().contains("permission")
                {
                    self.denials.push(tool.summary());
                    return TurnEffect::Ignored;
                }
                let finished = matches!(tool.status.as_str(), "completed" | "failed" | "cancelled");
                let known = !tool.tool_call_id.is_empty()
                    && self.known_tools.contains_key(&tool.tool_call_id);
                if finished {
                    if known {
                        let existing = self
                            .known_tools
                            .remove(&tool.tool_call_id)
                            .expect("known tool exists");
                        let merged = merge_tool(&existing, &tool);
                        let update = gate.on_tool_update(&merged, true);
                        if !update.decision.allow {
                            self.security_denied = true;
                            self.denied_immediate = update.decision.immediate;
                            if let Some(message) = update.decision.message {
                                self.denial_messages.push(message);
                            }
                            self.denials.push(merged.summary());
                        }
                        if self.security_denied {
                            return TurnEffect::Ignored;
                        }
                        return TurnEffect::ToolFinished(merged);
                    }
                    return self.handle_late_update(tool.clone(), gate);
                }
                if matches!(tool.status.as_str(), "" | "pending" | "in_progress") {
                    if known {
                        let existing = self
                            .known_tools
                            .get(&tool.tool_call_id)
                            .cloned()
                            .expect("known tool exists");
                        if tool_carries_new_gate_input(&existing, &tool) {
                            return self.regate_known_tool(existing, tool.clone(), gate);
                        }
                        let merged = merge_tool(&existing, &tool);
                        self.known_tools.insert(tool.tool_call_id.clone(), merged);
                        return TurnEffect::Ignored;
                    }
                    // G1：只有 update 没有前置 tool_call 的进行态：按 late_violation 过门禁。
                    return self.handle_late_update(tool.clone(), gate);
                }
                TurnEffect::Ignored
            }
            AcpUpdate::ModeChanged(mode) => {
                let decision = gate.on_mode_update(mode);
                if decision.allow {
                    return TurnEffect::Ignored;
                }
                self.mode_violation = true;
                self.violated_mode = mode.clone();
                TurnEffect::ModeViolation(mode.clone())
            }
            AcpUpdate::Other => TurnEffect::Ignored,
        }
    }

    fn regate_known_tool(
        &mut self,
        existing: ToolCallInfo,
        incoming: ToolCallInfo,
        gate: &mut dyn crate::doubao_permission::ToolGate,
    ) -> TurnEffect {
        let merged = merge_tool(&existing, &incoming);
        let decision = gate.on_tool_call(&merged);
        if decision.allow {
            self.known_tools.insert(merged.tool_call_id.clone(), merged.clone());
            self.tool_notes.push(merged.summary());
            return TurnEffect::ToolCallAllowed(merged);
        }
        self.known_tools.remove(&merged.tool_call_id);
        self.tool_notes.push(merged.summary());
        self.denied_immediate = decision.immediate;
        if let Some(message) = decision.message {
            self.denial_messages.push(message);
        }
        self.denials.push(merged.summary());
        self.security_denied = true;
        TurnEffect::ToolCall(merged)
    }

    fn gate_tool_call(
        &mut self,
        tool: ToolCallInfo,
        gate: &mut dyn crate::doubao_permission::ToolGate,
    ) -> TurnEffect {
        let decision = gate.on_tool_call(&tool);
        if !tool.tool_call_id.is_empty() {
            self.known_tools.insert(tool.tool_call_id.clone(), tool.clone());
        }
        if decision.allow {
            self.tool_notes.push(tool.summary());
            return TurnEffect::ToolCallAllowed(tool);
        }
        self.tool_notes.push(tool.summary());
        self.denied_immediate = decision.immediate;
        if let Some(message) = decision.message {
            self.denial_messages.push(message);
        }
        self.security_denied = true;
        TurnEffect::ToolCall(tool)
    }

    fn handle_late_update(
        &mut self,
        tool: ToolCallInfo,
        gate: &mut dyn crate::doubao_permission::ToolGate,
    ) -> TurnEffect {
        let update = gate.on_tool_update(&tool, false);
        self.late_violation = true;
        self.late_tool = Some(tool.clone());
        if !update.decision.allow {
            self.denied_immediate = update.decision.immediate;
            if let Some(message) = &update.decision.message {
                self.denial_messages.push(message.clone());
            }
            self.security_denied = true;
            self.denials.push(tool.summary());
        }
        TurnEffect::LateViolation {
            tool,
            denied: !update.decision.allow,
        }
    }

    /// 权限请求一律拒绝，但只有本轮才记账；历史回放阶段只回绝、不置 `security_denied`。
    pub fn note_permission_denial(&mut self, tool: &Value) {
        if !self.accepting {
            return;
        }
        let title = tool.get("title").and_then(Value::as_str).unwrap_or("工具");
        let kind = tool.get("kind").and_then(Value::as_str).unwrap_or("");
        let title = crate::agent_tools::sanitize_title(title);
        self.denials.push(if kind.is_empty() {
            title
        } else {
            format!("{title}（{kind}）")
        });
        self.security_denied = true;
    }

    pub fn tool_denied_error(&self) -> String {
        let details = if !self.denial_messages.is_empty() {
            self.denial_messages.join("；")
        } else if self.denials.is_empty() {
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
需要读写文件或执行命令时请到设置 → Agent 权限切换档位，或改用 DSH / 本地模型后端。"
        )
    }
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
///
/// 2.0.11 / P0-1：**不再**把子进程放进 `KILL_ON_JOB_CLOSE` 的 Job Object。
/// 豆包 CLI 2.38.4 一个登录会话里只有一个共享守护进程 `doubao.exe --type=service`，
/// 由第一个 `acp serve` 拉起、其余运行时共享；Job 会被子进程继承，句柄一关就把
/// 别人的共享服务一起杀掉，导致全机 CLI 报
/// `auth_unavailable: 运行时与共享服务断开连接`。这里只对直接子进程做单进程收尾。
pub struct AcpClient {
    child: Child,
    stdin: Option<ChildStdin>,
    rx: Receiver<Value>,
    stderr: Arc<Mutex<String>>,
    _reader: thread::JoinHandle<()>,
    _stderr: thread::JoinHandle<()>,
}

impl AcpClient {
    /// 启动 `<doubao> acp serve -C <workspace>`。
    /// `startup=None` 是权限模式发现阶段；只有单次条件回退才传 default/auto。
    pub fn spawn(
        cli: &Path,
        workspace: &Path,
        startup: Option<PermissionStartup>,
    ) -> Result<Self, String> {
        let mut command = Command::new(cli);
        command.arg("acp").arg("serve").arg("-C").arg(workspace);
        if let Some(mode) = startup {
            command.arg("--permission-mode").arg(mode.flag());
        }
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

#[derive(Debug, Default)]
pub struct NotificationOutcome {
    /// 这条 `session/update` 属于本轮（调用方可以刷新空窗时钟）。
    pub active: bool,
    pub tool_started: Option<String>,
    pub tool_finished: Option<String>,
    /// G1：本轮收到没有前置 `tool_call` 的迟到回执。
    pub late_violation: bool,
    /// G2：Agent 自行切到了档位不允许的权限模式。
    pub mode_violated: Option<String>,
}

/// 处理一条服务端通知：`session/update` 交给 `AcpTurn` 按档位判定，
/// `session/request_permission` 交给 `ToolGate`（只允许 `allow_once`），
/// 其它反向请求统一回 `-32601`（客户端能力声明为不支持 fs/terminal）。
pub fn handle_notification(
    turn: &mut AcpTurn,
    client: &mut AcpClient,
    session_id: Option<&str>,
    message: &Value,
    gate: &mut dyn crate::doubao_permission::ToolGate,
    emit: &mut dyn FnMut(&str, &str),
) -> Result<NotificationOutcome, String> {
    let Some(method) = message.get("method").and_then(Value::as_str) else {
        // 响应消息不属于通知，调用方按 id 自己处理。
        return Ok(NotificationOutcome::default());
    };
    if method == "session/request_permission" {
        let params = message.get("params").cloned().unwrap_or(Value::Null);
        let tool = params.get("toolCall").cloned().unwrap_or(Value::Null);
        if let Some(id) = message.get("id").cloned() {
            if turn.accepting() {
                let decision = gate.on_permission_request(&params, &tool);
                if !decision.allow {
                    turn.note_permission_denial(&tool);
                }
                let _ = client.send(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": decision.result
                }));
                if !decision.allow {
                    if let Some(session) = session_id {
                        let _ = client.notify("session/cancel", json!({ "sessionId": session }));
                    }
                }
            } else {
                // 回放阶段：只回绝，不记账、不 cancel（否则会打断 session/load）。
                let result = permission_reject_result(&params);
                let _ = client.send(&json!({ "jsonrpc": "2.0", "id": id, "result": result }));
            }
        }
        return Ok(NotificationOutcome::default());
    }
    if method == "session/update" {
        let update = message
            .get("params")
            .and_then(|params| params.get("update"))
            .cloned()
            .unwrap_or(Value::Null);
        let mut outcome = NotificationOutcome {
            active: true,
            ..NotificationOutcome::default()
        };
        match turn.apply_update_with_gate(&parse_update(&update), gate) {
            TurnEffect::Delta(text) => emit("delta", &text),
            TurnEffect::ToolCall(tool) => {
                emit("tool", &tool.summary());
                outcome.tool_started = Some(tool.tool_call_id);
                if let Some(session) = session_id {
                    let _ = client.notify("session/cancel", json!({ "sessionId": session }));
                }
            }
            TurnEffect::ToolCallAllowed(tool) => {
                emit(
                    "tool",
                    &format!("豆包正在调用工具：{}", crate::agent_tools::tool_label(&tool.title, crate::agent_tools::normalize_kind(&tool.kind))),
                );
                outcome.tool_started = Some(tool.tool_call_id);
            }
            TurnEffect::ToolFinished(tool) => {
                emit("phase", &format!("{} 已返回，正在整理回复。", tool.summary()));
                outcome.tool_finished = Some(tool.tool_call_id);
            }
            TurnEffect::LateViolation { tool, denied } => {
                outcome.late_violation = true;
                emit(
                    "warn",
                    &format!(
                        "检测到没有前置调用的迟到工具回执：{}。已记为 late_violation。",
                        tool.summary()
                    ),
                );
                if denied {
                    if let Some(session) = session_id {
                        let _ = client.notify("session/cancel", json!({ "sessionId": session }));
                    }
                }
            }
            TurnEffect::ModeViolation(mode) => {
                outcome.mode_violated = Some(mode.clone());
                emit(
                    "warn",
                    &format!(
                        "Agent 自行把权限模式切换到「{mode}」，超出当前档位范围；已取消本轮并强杀进程。"
                    ),
                );
                if let Some(session) = session_id {
                    let _ = client.notify("session/cancel", json!({ "sessionId": session }));
                }
            }
            TurnEffect::Thought | TurnEffect::Ignored => {}
        }
        return Ok(outcome);
    }
    if let Some(id) = message.get("id").cloned() {
        let _ = client.send(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": "Maltese 不提供文件/终端类客户端能力。" }
        }));
    }
    Ok(NotificationOutcome::default())
}

impl Drop for AcpClient {
    fn drop(&mut self) {
        // 先关 stdin：CLI 收到 EOF 会自己收尾，不必靠强杀。
        self.stdin.take();
        // 已经正常退出的子进程不再拉起 taskkill，避免 GUI 下多余的黑窗/进程。
        if matches!(self.child.try_wait(), Ok(Some(_))) {
            return;
        }
        let pid = self.child.id();
        taskkill_child(&mut self.child, pid);
    }
}

/// Drop 兜底：只强杀**这一个**直接子进程（`taskkill /F /PID <pid>`，**不带 `/T`**）。
///
/// 为什么不能用 `/T`：`/T` 会连整棵子进程树一起收掉，而豆包 CLI 2.38.4 的
/// `doubao.exe --type=service` 是**整个登录会话共享**的守护进程，会作为某个
/// `acp serve` 的子进程出现。杀树会把老板正在用的其它 CLI 会话一起打死
/// （对方立刻报 `auth_unavailable: 运行时与共享服务断开连接，任务已停止`）。
/// 共享服务交给 CLI 自己在最后一个运行时退出后回收。
pub(crate) fn taskkill_child(child: &mut Child, pid: u32) {
    // 幂等守卫：调用方可能已观察到子进程退出（try_wait = Some），不再重复 taskkill。
    if matches!(child.try_wait(), Ok(Some(_))) {
        return;
    }
    #[cfg(windows)]
    {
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
            .args(["/F", "/PID", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW：Release GUI 构建下避免每轮聊天结束闪现控制台黑窗。
        #[cfg(windows)]
        command.creation_flags(0x0800_0000);
        let _ = command.status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn prompt_timeouts() -> AcpTimeouts {
        AcpTimeouts {
            startup: Duration::from_secs(10),
            first_event: Duration::from_secs(45),
            tool_idle: Duration::from_secs(120),
            post_content_idle: Duration::from_secs(15),
            post_content_idle_open: Duration::from_secs(20),
            total: Duration::from_secs(240),
        }
    }

    fn error_info(code: i64, raw: &str) -> AcpErrorInfo {
        AcpErrorInfo {
            code,
            raw: raw.to_string(),
            message: raw.to_string(),
            kind: AcpErrorKind::Protocol,
        }
    }

    #[test]
    fn parse_session_modes_2392_reads_current_and_available() {
        let modes = parse_session_modes(&json!({
            "sessionId": "s1",
            "modes": {
                "currentModeId": "auto",
                "availableModes": [
                    { "id": "default", "name": "Default" },
                    { "id": "auto", "name": "Auto" }
                ]
            }
        }))
        .expect("2.39.2 必须解析 modes");
        assert_eq!(modes.current_mode_id, "auto");
        assert!(modes.has("default"));
        assert!(modes.has("auto"));
        assert_eq!(permission_action(Some(&modes)), PermissionAction::SetDefault);
    }

    #[test]
    fn parse_session_modes_legacy_and_missing_are_none() {
        assert!(parse_session_modes(&json!({ "sessionId": "s1" })).is_none());
        assert!(parse_session_modes(&json!({ "sessionId": "s1", "modes": null })).is_none());
        assert_eq!(permission_action(None), PermissionAction::UseDefault);
    }

    #[test]
    fn permission_action_prefers_default_then_auto_never_bypass() {
        let only_auto = SessionModes {
            current_mode_id: "auto".into(),
            available_mode_ids: vec!["auto".into()],
        };
        assert_eq!(permission_action(Some(&only_auto)), PermissionAction::UseAuto);

        let already_default = SessionModes {
            current_mode_id: "default".into(),
            available_mode_ids: vec!["default".into(), "bypass_permissions".into()],
        };
        assert_eq!(
            permission_action(Some(&already_default)),
            PermissionAction::UseDefault
        );

        let current_bypass = SessionModes {
            current_mode_id: "bypass_permissions".into(),
            available_mode_ids: vec!["bypass_permissions".into()],
        };
        assert_eq!(
            permission_action(Some(&current_bypass)),
            PermissionAction::RejectBypass
        );

        let only_bypass = SessionModes {
            current_mode_id: "auto".into(),
            available_mode_ids: vec!["bypass_permissions".into()],
        };
        assert_eq!(
            permission_action(Some(&only_bypass)),
            PermissionAction::RejectNoSafeMode
        );
    }

    #[test]
    fn mode_unavailable_needs_32602_and_permission_text() {
        assert!(mode_unavailable(&error_info(-32602, "所选权限模式不可用：unknown mode")));
        assert!(mode_unavailable(&error_info(-32602, "permission mode is unknown")));
        assert!(!mode_unavailable(&error_info(-32602, "缺少 cwd 参数")));
        assert!(!mode_unavailable(&error_info(-32601, "permission mode not found")));
        assert!(set_mode_retryable(&error_info(-32601, "method not found")));
        assert!(set_mode_retryable(&error_info(-32602, "unknown mode")));
        assert!(!set_mode_retryable(&error_info(-32000, "auth")));
    }

    #[test]
    fn startup_flags_only_allow_default_or_auto() {
        assert_eq!(PermissionStartup::Default.flag(), "default");
        assert_eq!(PermissionStartup::Auto.flag(), "auto");
    }

    #[cfg(windows)]
    #[test]
    fn drop_kills_only_direct_child_and_spares_grandchild() {
        use std::fs;
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        use std::time::{SystemTime, UNIX_EPOCH};

        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        fn process_alive(pid: u32) -> bool {
            let output = Command::new("tasklist")
                .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
                .stdin(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW)
                .output()
                .ok();
            output
                .map(|out| String::from_utf8_lossy(&out.stdout).contains(&format!("\"{pid}\"")))
                .unwrap_or(false)
        }

        fn wait_dead(pid: u32, within: Duration) -> bool {
            let until = Instant::now() + within;
            while Instant::now() < until {
                if !process_alive(pid) {
                    return true;
                }
                thread::sleep(Duration::from_millis(250));
            }
            !process_alive(pid)
        }

        /// 测试自建的旁路进程由测试自己收尾（不带 `/T`，只杀这一个）。
        fn cleanup(pid: u32) {
            let _ = Command::new("taskkill")
                .args(["/F", "/PID", &pid.to_string()])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW)
                .status();
        }

        let root = std::env::temp_dir().join(format!(
            "maltese-kill-scope-test-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let _ = fs::create_dir_all(&root);
        let pid_file = root.join("grandchild.pid");
        let script = root.join("spawn-grandchild.ps1");
        let escaped_pid_file = pid_file.to_string_lossy().replace('\'', "''");
        // 父进程（= 直接子进程）自己 sleep，再拉一个"旁路/共享守护进程"替身当孙进程。
        // 使用 ProcessStartInfo(UseShellExecute=$false, CreateNoWindow=$true) 彻底避免 Win11 Windows Terminal 弹窗。
        fs::write(
            &script,
            format!(
                "Start-Sleep -Milliseconds 800\r\n\
                 $psi = New-Object System.Diagnostics.ProcessStartInfo\r\n\
                 $psi.FileName = (Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe')\r\n\
                 $psi.Arguments = '-NoProfile -NonInteractive -Command \"Start-Sleep -Seconds 120\"'\r\n\
                 $psi.UseShellExecute = $false\r\n\
                 $psi.CreateNoWindow = $true\r\n\
                 $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden\r\n\
                 $p = [System.Diagnostics.Process]::Start($psi)\r\n\
                 Set-Content -LiteralPath '{}' -Value $p.Id\r\n\
                 Start-Sleep -Seconds 120\r\n",
                escaped_pid_file
            ),
        )
        .expect("write test script");

        let mut command = Command::new("powershell.exe");
        command.args([
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            script.to_str().unwrap(),
        ]);
        let mut client = AcpClient::spawn_command(command, &root).expect("spawn kill-scope process");
        let parent_pid = client.pid();
        let until = Instant::now() + Duration::from_secs(8);
        while Instant::now() < until && !pid_file.exists() {
            thread::sleep(Duration::from_millis(100));
        }
        let grandchild_pid: u32 = fs::read_to_string(&pid_file)
            .expect("grandchild pid file")
            .trim()
            .parse()
            .expect("grandchild pid");
        assert!(process_alive(parent_pid), "父进程应在 Drop 前存活");
        assert!(process_alive(grandchild_pid), "孙进程应在 Drop 前存活");

        drop(client);

        assert!(
            wait_dead(parent_pid, Duration::from_secs(8)),
            "Drop 后直接子进程必须退出"
        );
        // P0-1 核心契约：单进程 kill 不能连带杀死孙进程（= CLI 全机共享的 --type=service 替身）。
        thread::sleep(Duration::from_secs(2));
        assert!(
            process_alive(grandchild_pid),
            "Drop 只能杀直接子进程；孙进程（共享守护进程替身）必须存活"
        );

        cleanup(grandchild_pid);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn fake_acp_server_reports_session_modes_over_stdio() {
        use std::fs;
        use std::time::{SystemTime, UNIX_EPOCH};

        let root = std::env::temp_dir().join(format!(
            "maltese-fake-acp-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let _ = fs::create_dir_all(&root);
        let script = root.join("fake-acp.ps1");
        fs::write(
            &script,
            r#"while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line -match '"id"\s*:\s*(\d+)') { $rid = $Matches[1] }
  if ($line -match '"method"\s*:\s*"initialize"') {
    Write-Output ('{"jsonrpc":"2.0","id":' + $rid + ',"result":{"protocolVersion":1,"modes":{"currentModeId":"auto","availableModes":[{"id":"auto"}]}}}')
  } elseif ($line -match '"method"\s*:\s*"session/new"') {
    Write-Output ('{"jsonrpc":"2.0","id":' + $rid + ',"result":{"sessionId":"fake-session","modes":{"currentModeId":"auto","availableModes":[{"id":"auto"}]},"configOptions":[]}}')
  } else {
    Write-Output ('{"jsonrpc":"2.0","id":' + $rid + ',"error":{"code":-32601,"message":"fake server: unsupported"}}')
  }
}
"#,
        )
        .expect("write fake ACP server");

        let mut command = Command::new("powershell.exe");
        command.args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            script.to_str().unwrap(),
        ]);
        let mut client = AcpClient::spawn_command(command, &root).expect("spawn fake ACP server");

        let init_id = 91;
        client
            .send_request(init_id, "initialize", json!({ "protocolVersion": 1 }))
            .expect("send initialize");
        let init = recv_response(&mut client, init_id);
        let modes = parse_session_modes(&init["result"]).expect("fake initialize modes");
        assert_eq!(modes.current_mode_id, "auto");
        assert_eq!(modes.available_mode_ids, vec!["auto".to_string()]);
        assert_eq!(permission_action(Some(&modes)), PermissionAction::UseAuto);

        let new_id = 92;
        client
            .send_request(
                new_id,
                "session/new",
                json!({ "cwd": root, "mcpServers": [] }),
            )
            .expect("send session/new");
        let new = recv_response(&mut client, new_id);
        assert_eq!(new["result"]["sessionId"], "fake-session");
        let modes = parse_session_modes(&new["result"]).expect("fake session modes");
        assert_eq!(permission_action(Some(&modes)), PermissionAction::UseAuto);

        drop(client);
        let _ = fs::remove_dir_all(&root);
    }

    fn recv_response(client: &mut AcpClient, id: u64) -> Value {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match client.recv(Duration::from_millis(50)) {
                RecvResult::Message(value)
                    if value.get("id").and_then(Value::as_u64) == Some(id) =>
                {
                    return value;
                }
                RecvResult::Closed => panic!("fake ACP server 提前关闭"),
                RecvResult::Timeout if Instant::now() >= deadline => {
                    panic!("fake ACP server 未在 5 秒内返回 id={id}")
                }
                _ => {}
            }
        }
    }


    #[test]
    fn prompt_watch_fires_first_event_branch_before_any_content() {
        let watch = PromptWatch::new(prompt_timeouts());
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
    fn prompt_watch_switch_to_soft_done_after_content_never_fires_first_event_again() {
        let mut watch = PromptWatch::new(prompt_timeouts());
        watch.mark_content("已经开始输出。");
        let content_at = watch.last_activity;
        assert_eq!(
            watch.check(content_at + Duration::from_secs(14)),
            None,
            "已经开始输出后，首正文 45s 分支必须关闭"
        );
        assert_eq!(
            watch.check(content_at + Duration::from_secs(15)),
            Some(PromptTimeout::SoftDone),
            "句末标点后 15s 软收口，返回正文而不是报错"
        );
        assert_eq!(
            watch.check(content_at + Duration::from_secs(250)),
            Some(PromptTimeout::Total)
        );
    }

    #[test]
    fn post_content_idle_relaxes_to_20s_when_last_char_is_not_terminal() {
        let mut watch = PromptWatch::new(prompt_timeouts());
        watch.mark_content("话还没说完");
        let content_at = watch.last_activity;
        assert_eq!(watch.check(content_at + Duration::from_secs(15)), None);
        assert_eq!(
            watch.check(content_at + Duration::from_secs(20)),
            Some(PromptTimeout::SoftDone)
        );
    }

    #[test]
    fn tool_in_flight_suppresses_first_event_until_120s() {
        let mut watch = PromptWatch::new(prompt_timeouts());
        watch.begin_prompt();
        watch.note_tool_started("t1");
        let tool_at = watch.last_activity;
        assert_eq!(
            watch.check(tool_at + Duration::from_secs(60)),
            None,
            "工具在途时 45s 首正文/空窗不能误杀"
        );
        assert_eq!(
            watch.check(tool_at + Duration::from_secs(120)),
            Some(PromptTimeout::ToolIdle)
        );
        watch.note_tool_finished("t1");
        assert!(!watch.tool_in_flight());
    }

    #[test]
    fn begin_prompt_resets_first_event_clock_and_content_flag() {
        let mut watch = PromptWatch::new(prompt_timeouts());
        watch.mark_content("上一轮。");
        let old_prompt = watch.prompt_started;
        watch.begin_prompt();
        assert!(!watch.saw_content, "新一轮 prompt 必须重新等首正文");
        assert!(watch.prompt_started >= old_prompt);
        assert!(!watch.tool_in_flight());
    }

    fn glm() -> ModelCapability {
        ModelCapability {
            id: "person-glm-5-4".into(),
            name: "GLM 5.4".into(),
            efforts: vec!["low".into(), "high".into(), "max".into()],
            default_effort: "high".into(),
            is_default: false,
        }
    }

    fn deepseek() -> ModelCapability {
        ModelCapability {
            id: "person-deepseek-v4-1-flash-261017".into(),
            name: "DeepSeek V4.1 Flash".into(),
            efforts: vec![
                "low".into(),
                "medium".into(),
                "high".into(),
                "xhigh".into(),
                "max".into(),
            ],
            default_effort: "max".into(),
            is_default: true,
        }
    }

    fn session_with_model_options() -> SessionInfo {
        parse_session_info(
            &json!({
                "sessionId": "s1",
                "configOptions": [{
                    "id": "model",
                    "currentValue": "person-deepseek-v4-1-flash-261017",
                    "options": [
                        { "value": "person-glm-5-4", "name": "GLM 5.4" },
                        { "value": "person-deepseek-v4-1-flash-261017", "name": "DeepSeek V4.1 Flash" },
                        { "value": "5", "name": "Doubao 2.1 Pro" }
                    ]
                }]
            }),
            None,
        )
        .unwrap()
    }

    fn session_with_global_efforts() -> SessionInfo {
        parse_session_info(
            &json!({
                "sessionId": "s1",
                "configOptions": [{
                    "id": "effort",
                    "name": "Reasoning effort",
                    "currentValue": "max",
                    "options": [
                        { "value": "low", "name": "Low" },
                        { "value": "medium", "name": "Medium" },
                        { "value": "high", "name": "High" },
                        { "value": "xhigh", "name": "Extra high" },
                        { "value": "max", "name": "Maximum" }
                    ]
                }]
            }),
            None,
        )
        .unwrap()
    }

    // 场景一：换模型（有效列表模型 / 无效或过期模型）。

    #[test]
    fn model_name_resolves_to_acp_id_from_session_declaration() {
        let info = session_with_model_options();
        let choice = info.resolve_model_with("GLM 5.4", &[]).unwrap();
        assert_eq!(choice.value.as_deref(), Some("person-glm-5-4"));
        assert_eq!(choice.notice, None, "有效模型不应带降级提示");
        // 直接填 ID 也接受。
        assert_eq!(
            info.resolve_model_with("person-deepseek-v4-1-flash-261017", &[])
                .unwrap()
                .value
                .as_deref(),
            Some("person-deepseek-v4-1-flash-261017")
        );
    }

    #[test]
    fn model_name_resolves_from_cli_catalog_when_session_has_no_config() {
        // 旧版 CLI / session/load：会话不带 configOptions，必须用 model list 校验。
        let info = parse_session_info(&json!({ "sessionId": "s1" }), None).unwrap();
        let catalog = [glm(), deepseek()];
        let choice = info.resolve_model_with("GLM 5.4", &catalog).unwrap();
        assert_eq!(choice.value.as_deref(), Some("person-glm-5-4"));
        assert_eq!(choice.notice, None);
        // 大小写 / ID / 显示名都能命中。
        assert_eq!(
            info.resolve_model_with("glm 5.4", &catalog).unwrap().value.as_deref(),
            Some("person-glm-5-4")
        );
        assert_eq!(
            info.resolve_model_with("person-deepseek-v4-1-flash-261017", &catalog)
                .unwrap()
                .value
                .as_deref(),
            Some("person-deepseek-v4-1-flash-261017")
        );
    }

    #[test]
    fn unknown_or_expired_model_is_an_actionable_error() {
        let info = session_with_model_options();
        let error = info.resolve_model_with("不存在的模型", &[]).unwrap_err();
        assert!(error.contains("没有模型"), "要说明哪个模型不存在");
        assert!(error.contains("当前值：不存在的模型"), "必须带当前值");
        assert!(error.contains("可用模型：GLM 5.4"), "必须列出可用模型");
        assert!(error.contains("留空跟随 CLI 默认"), "必须给下一步");

        // 清单里有列表但所选模型已被下线：同样给可行动错误，而不是静默吞掉。
        let info = parse_session_info(&json!({ "sessionId": "s1" }), None).unwrap();
        let error = info.resolve_model_with("下线的模型", &[glm(), deepseek()]).unwrap_err();
        assert!(error.contains("当前值：下线的模型"));
        assert!(error.contains("GLM 5.4"));
        assert!(error.contains("留空跟随 CLI 默认"));
    }

    #[test]
    fn model_without_any_list_is_skipped_instead_of_sent_unchecked() {
        let info = parse_session_info(&json!({ "sessionId": "s1" }), None).unwrap();
        let choice = info.resolve_model_with("GLM 5.4", &[]).unwrap();
        assert_eq!(choice.value, None, "没有清单时绝不下发未经校验的模型");
        let notice = choice.notice.unwrap_or_default();
        assert!(notice.contains("没有返回模型清单"));
        assert!(notice.contains("跟随 CLI 默认"));
        assert!(notice.contains("下一步"));
    }

    // 场景二：换强度（支持档位 / 不支持档位自动回退跟随 CLI + 提示且不硬失败）。

    #[test]
    fn effort_accepts_all_values_declared_by_cli() {
        let info = session_with_global_efforts();
        for value in ["low", "medium", "high", "xhigh", "max"] {
            let choice = info.resolve_effort_with(value, None);
            assert_eq!(
                choice.value.as_deref(),
                Some(value),
                "CLI 声明的档位不能被硬编码拒绝"
            );
            assert_eq!(choice.notice, None);
        }
        assert_eq!(
            info.resolve_effort_with("HIGH", None).value.as_deref(),
            Some("high"),
            "大小写不应该决定可用性"
        );
        assert_eq!(
            info.resolve_effort_with("Medium", None).value.as_deref(),
            Some("medium"),
            "按显示名也要能选"
        );
    }

    #[test]
    fn effort_unsupported_by_model_falls_back_without_failing() {
        // session/new 的全局五档会「骗人」：GLM 5.4 实际只有 low/high/max。
        let info = session_with_global_efforts();
        let choice = info.resolve_effort_with("xhigh", Some(&glm()));
        assert_eq!(choice.value, None, "不支持的档位必须回退为跟随 CLI");
        let notice = choice.notice.unwrap_or_default();
        assert!(notice.contains("当前值：xhigh"), "提示必须带当前值");
        assert!(notice.contains("GLM 5.4"));
        assert!(notice.contains("可用档位："));
        assert!(notice.contains("low"), "提示要列出真实可用档位");
        assert!(notice.contains("max"));
        assert!(!notice.contains("medium"), "GLM 5.4 不支持 medium");
        assert!(notice.contains("跟随 CLI"));
        assert!(notice.contains("下一步"));

        // 随便填的档位同样软回退。
        let choice = info.resolve_effort_with("ultra", None);
        assert_eq!(choice.value, None);
        assert!(choice.notice.unwrap_or_default().contains("可用档位"));
    }

    #[test]
    fn empty_effort_option_list_never_sends_a_value() {
        let info = parse_session_info(
            &json!({
                "sessionId": "s1",
                "configOptions": [{ "id": "effort", "currentValue": "", "options": [] }]
            }),
            None,
        )
        .unwrap();
        let choice = info.resolve_effort_with("high", Some(&glm()));
        assert_eq!(choice.value, None, "列表为空时不下发，交给 CLI 默认");
        let notice = choice.notice.unwrap_or_default();
        assert!(notice.contains("没有给出可用档位") || notice.contains("可用档位：无声明"));
        assert!(notice.contains("跟随 CLI"));
    }

    #[test]
    fn effort_without_cli_option_and_without_catalog_is_a_non_blocking_notice() {
        let info = parse_session_info(&json!({ "sessionId": "s1" }), None).unwrap();
        let choice = info.resolve_effort_with("high", None);
        assert_eq!(choice.value, None);
        let notice = choice.notice.unwrap_or_default();
        assert!(notice.contains("没有声明推理强度选项"));
        assert!(notice.contains("无声明"));
        assert!(notice.contains("跟随 CLI"));
    }

    #[test]
    fn old_cli_without_config_options_validates_effort_against_catalog() {
        let info = parse_session_info(&json!({ "sessionId": "s1" }), None).unwrap();
        assert_eq!(
            info.resolve_effort_with("low", Some(&glm())).value.as_deref(),
            Some("low")
        );
        assert_eq!(
            info.resolve_effort_with("xhigh", Some(&glm())).value,
            None
        );
        // 默认模型支持全部五档。
        assert_eq!(
            info.resolve_effort_with("xhigh", Some(&deepseek()))
                .value
                .as_deref(),
            Some("xhigh")
        );
    }

    #[test]
    fn config_result_refreshes_effort_options_after_model_switch() {
        let mut info = parse_session_info(
            &json!({
                "sessionId": "s1",
                "configOptions": [{
                    "id": "effort",
                    "currentValue": "max",
                    "options": [{ "value": "low", "name": "Low" }]
                }]
            }),
            None,
        )
        .unwrap();
        assert_eq!(
            info.resolve_effort_with("medium", None).value,
            None,
            "刷新前 CLI 没声明的档位不能下发"
        );
        info.update_config(&json!({
            "configOptions": [{
                "id": "effort",
                "currentValue": "medium",
                "options": [
                    { "value": "low", "name": "Low" },
                    { "value": "medium", "name": "Medium" },
                    { "value": "xhigh", "name": "Extra high" }
                ]
            }]
        }));
        assert_eq!(
            info.resolve_effort_with("medium", None).value.as_deref(),
            Some("medium")
        );
        assert_eq!(
            info.resolve_effort_with("xhigh", None).value.as_deref(),
            Some("xhigh")
        );
    }

    // 场景四：空值（model / effort 留空走 CLI 默认）。

    #[test]
    fn blank_model_and_effort_follow_cli_defaults_without_notice() {
        let info = session_with_global_efforts();
        for value in ["", "   "] {
            let model = info.resolve_model_with(value, &[glm()]).unwrap();
            assert_eq!(model.value, None);
            assert_eq!(model.notice, None, "留空是用户明确选择，不该反复提示");
            let effort = info.resolve_effort_with(value, Some(&glm()));
            assert_eq!(effort.value, None);
            assert_eq!(effort.notice, None);
        }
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
            "locations": [{ "path": "C:\\Users\\Someone\\Documents\\secret.txt" }]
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
        assert!(error.message.contains("还没登录"));
    }

    #[test]
    fn acp_auth_error_distinguishes_enterprise_and_storage() {
        let enterprise = parse_acp_error(&json!({
            "code": -32000,
            "message": "enterprise_required: 豆包 CLI 需要企业账号，请使用企业账号登录后重试。"
        }));
        assert_eq!(enterprise.kind, AcpErrorKind::Auth);
        assert!(enterprise.message.contains("企业/团队账号"));
        assert!(!enterprise.message.contains("还没登录"));

        let storage = parse_acp_error(&json!({
            "code": -32000,
            "message": "auth_unavailable: 安全存储无法访问登录数据"
        }));
        assert_eq!(storage.kind, AcpErrorKind::Auth);
        assert!(storage.message.contains("登录数据不可用"));
        assert!(!storage.message.contains("还没登录"));
    }

    fn chunk(text: &str) -> AcpUpdate {
        AcpUpdate::MessageChunk(text.to_string())
    }

    #[derive(Default)]
    struct PolicyTestGate {
        call_count: usize,
        updated_known: Option<bool>,
    }

    fn test_decision(tool: &ToolCallInfo) -> crate::doubao_permission::GateDecision {
        let deny = matches!(tool.kind.as_str(), "bash" | "write");
        crate::doubao_permission::GateDecision {
            allow: !deny,
            reason: if deny { "test_high_risk" } else { "test_allowed" },
            immediate: deny,
            message: deny.then(|| format!("test denied {}", tool.kind)),
            risk_flags: Vec::new(),
            locations: Vec::new(),
        }
    }

    impl crate::doubao_permission::ToolGate for PolicyTestGate {
        fn on_tool_call(&mut self, tool: &ToolCallInfo) -> crate::doubao_permission::GateDecision {
            self.call_count += 1;
            test_decision(tool)
        }

        fn on_tool_update(
            &mut self,
            tool: &ToolCallInfo,
            known: bool,
        ) -> crate::doubao_permission::UpdateDecision {
            self.updated_known = Some(known);
            crate::doubao_permission::UpdateDecision {
                decision: test_decision(tool),
                late_violation: !known,
            }
        }

        fn on_permission_request(
            &mut self,
            _params: &Value,
            _tool: &Value,
        ) -> crate::doubao_permission::PermissionDecision {
            crate::doubao_permission::PermissionDecision {
                allow: false,
                result: json!({"outcome": {"outcome": "selected", "optionId": "reject_once"}}),
                reason: "test_deny",
                message: None,
            }
        }

        fn on_mode_update(&mut self, _mode_id: &str) -> crate::doubao_permission::GateDecision {
            crate::doubao_permission::GateDecision {
                allow: true,
                reason: "test_mode",
                immediate: false,
                message: None,
                risk_flags: Vec::new(),
                locations: Vec::new(),
            }
        }
    }

    fn tool_info(kind: &str, id: &str, status: &str, locations: Vec<&str>) -> ToolCallInfo {
        ToolCallInfo {
            tool_call_id: id.to_string(),
            title: format!("{kind} tool"),
            kind: kind.to_string(),
            status: status.to_string(),
            locations: locations.into_iter().map(str::to_string).collect(),
            raw_input: None,
        }
    }

    fn tool_update(kind: &str, tool_id: &str, title: &str, status: &str) -> AcpUpdate {
        AcpUpdate::ToolCall(ToolCallInfo {
            tool_call_id: tool_id.to_string(),
            title: title.to_string(),
            kind: kind.to_string(),
            status: status.to_string(),
            locations: Vec::new(),
            raw_input: None,
        })
    }

    #[test]
    fn session_load_replay_is_ignored_until_begin_prompt() {
        let mut turn = AcpTurn::default();
        assert!(!turn.accepting(), "握手/加载阶段默认不接收事件");
        // session/load 回放：历史正文、历史工具调用（连 pending 都算历史）、历史拒绝回执。
        assert_eq!(turn.apply_update(&chunk("历史正文一")), TurnEffect::Ignored);
        assert_eq!(turn.apply_update(&chunk("历史正文二")), TurnEffect::Ignored);
        assert_eq!(
            turn.apply_update(&tool_update("read", "old-read", "Read", "pending")),
            TurnEffect::Ignored
        );
        assert_eq!(
            turn.apply_update(&tool_update("edit", "old-write", "Write", "failed")),
            TurnEffect::Ignored
        );
        turn.note_permission_denial(&json!({ "title": "Write", "kind": "edit" }));
        assert!(turn.text().is_empty(), "历史正文不能并进本轮");
        assert!(!turn.security_denied(), "历史工具调用不能置安全拒绝");
        assert!(!turn.has_denials(), "历史拒绝事件不能记进本轮");

        turn.begin_prompt();
        assert_eq!(
            turn.apply_update(&chunk("本轮")),
            TurnEffect::Delta("本轮".into())
        );
        assert_eq!(turn.text(), "本轮");
    }

    #[test]
    fn begin_prompt_clears_text_denials_and_tool_notes() {
        let mut turn = AcpTurn::default();
        turn.begin_prompt();
        turn.apply_update(&chunk("上一轮正文"));
        turn.apply_update(&tool_update("read", "t1", "Read", "pending"));
        assert!(turn.security_denied());
        assert!(!turn.has_denials());

        turn.begin_prompt();
        assert!(turn.text().is_empty());
        assert!(!turn.security_denied());
        assert!(!turn.has_denials());
        assert!(
            !turn.tool_denied_error().contains("Read"),
            "tool_notes 也要清空"
        );
    }

    fn finished_update(kind: &str, tool_id: &str, title: &str, status: &str) -> AcpUpdate {
        AcpUpdate::ToolUpdate(ToolCallInfo {
            tool_call_id: tool_id.to_string(),
            title: title.to_string(),
            kind: kind.to_string(),
            status: status.to_string(),
            locations: Vec::new(),
            raw_input: None,
        })
    }

    #[test]
    fn late_updates_without_prior_call_are_flagged() {
        let mut turn = AcpTurn::default();
        for status in ["failed", "completed"] {
            turn.begin_prompt();
            assert!(
                matches!(
                    turn.apply_update(&finished_update("read", "old", "Read", status)),
                    TurnEffect::LateViolation { .. }
                ),
                "G1：没有前置 tool_call 的 {status} 回执必须记 late_violation"
            );
            assert!(turn.late_violation());
            // 只读工具没有超出严格档范围？严格档仍拒绝，但 G1 至少要提示。
            assert!(turn.security_denied());
        }
        turn.begin_prompt();
        assert!(matches!(
            turn.apply_update(&finished_update("read", "old", "Read", "cancelled")),
            TurnEffect::LateViolation { .. }
        ));
        assert!(turn.late_violation());

        turn.begin_prompt();
        match turn.apply_update(&tool_update("read", "t1", "Read", "pending")) {
            TurnEffect::ToolCall(tool) => assert!(tool.summary().contains("Read")),
            other => panic!("pending tool_call 必须算本轮：{other:?}"),
        }
        assert!(turn.security_denied());
        // 已经拒绝后，同一轮后续的 tool_call 不再重复记账。
        assert_eq!(
            turn.apply_update(&tool_update("edit", "t2", "Write", "pending")),
            TurnEffect::Ignored
        );

        turn.begin_prompt();
        assert!(matches!(
            turn.apply_update(&tool_update("read", "t3", "Read", "in_progress")),
            TurnEffect::ToolCall(_)
        ));
        assert!(turn.security_denied());
    }

    #[test]
    fn dangerous_tool_kinds_are_marked_for_zero_grace_kill() {
        let mut turn = AcpTurn::default();
        for kind in ["edit", "execute", "delete"] {
            turn.begin_prompt();
            turn.apply_update(&tool_update(kind, "t1", "Tool", "pending"));
            assert!(turn.immediate_denial(), "{kind} 必须 0ms 强杀");
        }
        turn.begin_prompt();
        turn.apply_update(&tool_update("read", "t1", "Read", "pending"));
        assert!(!turn.immediate_denial(), "只读工具保留 200ms cancel 宽限");
    }

    #[test]
    fn chunks_after_denial_do_not_join_text() {
        let mut turn = AcpTurn::default();
        turn.begin_prompt();
        turn.apply_update(&tool_update("read", "t1", "Read", "pending"));
        assert_eq!(
            turn.apply_update(&chunk("被拒绝之后的正文")),
            TurnEffect::Ignored
        );
        assert!(turn.text().is_empty());
    }
    #[test]
    fn known_tool_streaming_upgrade_is_regated_and_denied() {
        let mut turn = AcpTurn::default();
        let mut gate = PolicyTestGate::default();
        turn.begin_prompt();
        let first = AcpUpdate::ToolCall(tool_info("read", "t1", "in_progress", vec![]));
        assert!(matches!(
            turn.apply_update_with_gate(&first, &mut gate),
            TurnEffect::ToolCallAllowed(_)
        ));
        let upgrade = AcpUpdate::ToolUpdate(tool_info(
            "bash",
            "t1",
            "in_progress",
            vec!["C:\\Windows\\win.ini"],
        ));
        assert!(matches!(
            turn.apply_update_with_gate(&upgrade, &mut gate),
            TurnEffect::ToolCall(_)
        ));
        assert!(turn.security_denied());
        assert!(turn.immediate_denial());
        assert!(gate.call_count >= 2, "升级后的工具必须再次过门禁");
    }

    #[test]
    fn known_tool_terminal_update_uses_known_audit_path() {
        let mut turn = AcpTurn::default();
        let mut gate = PolicyTestGate::default();
        turn.begin_prompt();
        let first = AcpUpdate::ToolCall(tool_info("read", "t1", "in_progress", vec![]));
        assert!(matches!(
            turn.apply_update_with_gate(&first, &mut gate),
            TurnEffect::ToolCallAllowed(_)
        ));
        let done = AcpUpdate::ToolUpdate(tool_info("read", "t1", "completed", vec![]));
        assert!(matches!(
            turn.apply_update_with_gate(&done, &mut gate),
            TurnEffect::ToolFinished(_)
        ));
        assert_eq!(gate.updated_known, Some(true));
        assert!(!turn.security_denied());
    }

    #[test]
    fn write_and_bash_keep_zero_ms_immediate_denial() {
        for kind in ["write", "bash"] {
            let mut turn = AcpTurn::default();
            let mut gate = PolicyTestGate::default();
            turn.begin_prompt();
            let call = AcpUpdate::ToolCall(tool_info(kind, "t1", "in_progress", vec![]));
            assert!(matches!(
                turn.apply_update_with_gate(&call, &mut gate),
                TurnEffect::ToolCall(_)
            ));
            assert!(turn.immediate_denial(), "{kind} 必须由 GateDecision.immediate 驱动 0ms 强杀");
        }
    }

}
