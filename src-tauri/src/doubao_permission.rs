//! T-46：豆包 ACP 的权限适配层。
//!
//! 从 `doubao_acp.rs` 迁出的权限类型（`PermissionMode` / `PermissionStartup` /
//! `PermissionAction` / `permission_action`）在这里，避免协议模块继续膨胀。
//! 同时实现 `ToolGate`：把 ACP 的 `tool_call` / `tool_call_update` /
//! `session/request_permission` / `current_mode_update` 映射成四档策略决策，
//! 并在决策前后写审计。
//!
//! 关键安全语义。
//! - 未知 kind / 缺路径 / 敏感目录一律拒绝；
//! - `session/request_permission` 只在 `allow_once` 时放行，永不 `allow_always`。
//! - 永久禁止 `bypass_permissions` / `-y`：启动 flag 只有 default / auto。
//! - Agent 自行切换到超出档位的模式记 `mode_violation`，调用方 cancel + 强杀。
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

use crate::{
    agent_audit::{AuditWriter, ModeAudit, ToolAudit},
    agent_permission::{
        self, effective_kind, mode_allowed, mode_requires_default, AgentTier, Decision,
        PolicyContext,
    },
    agent_tools::{args_summary, tool_label, ToolKind},
    doubao_acp::{parse_tool_call, permission_reject_result, SessionModes, ToolCallInfo},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PermissionMode {
    Default,
    Auto,
}

impl PermissionMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Default => "Default",
            Self::Auto => "Auto",
        }
    }

    pub fn effective(self) -> EffectiveMode {
        match self {
            Self::Default => EffectiveMode::Default,
            Self::Auto => EffectiveMode::Auto,
        }
    }
}

/// CLI 实际运行的权限模式（审计字段 `effective_mode`）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EffectiveMode {
    Default,
    Auto,
    Plan,
    Bypass,
    Unknown,
}

impl EffectiveMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::Auto => "auto",
            Self::Plan => "plan",
            Self::Bypass => "bypass",
            Self::Unknown => "unknown",
        }
    }

    pub fn parse(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "default" => Self::Default,
            "auto" => Self::Auto,
            "plan" => Self::Plan,
            "bypass_permissions" | "bypass" => Self::Bypass,
            _ => Self::Unknown,
        }
    }
}

/// 只允许两个启动 flag；`bypass_permissions` / `-y` 在类型层面就不存在入口。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PermissionStartup {
    Default,
    Auto,
}

impl PermissionStartup {
    pub fn flag(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::Auto => "auto",
        }
    }

    pub fn mode(self) -> PermissionMode {
        match self {
            Self::Default => PermissionMode::Default,
            Self::Auto => PermissionMode::Auto,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PermissionAction {
    /// 当前已是 default，直接只读运行。
    UseDefault,
    /// available 有 default，但当前不是：调用 `session/set_mode` 切过去。
    SetDefault,
    /// 没有 default、只有 auto：老板已批准的显式条件回退（仅严格/全部档）。
    UseAuto,
    /// 当前/唯一安全选项是 bypass：立即杀进程，永久拒绝。
    RejectBypass,
    /// 没有任何可接受的模式。
    RejectNoSafeMode,
    /// 只读/读写档要求 default，但账号只有 auto/plan。
    RejectTierNeedsDefault,
}

/// 严格档兼容入口（旧测试与旧调用）。
pub fn permission_action(modes: Option<&SessionModes>) -> PermissionAction {
    permission_action_for(AgentTier::Strict, modes)
}

/// 权限模式选择纯函数：default 优先；auto 仅在 default 完全不可用时兜底。
/// `bypass_permissions` 永远不是候选。只读/读写档必须 default。
pub fn permission_action_for(tier: AgentTier, modes: Option<&SessionModes>) -> PermissionAction {
    let Some(modes) = modes else {
        // 2.38.4 不返回 modes：沿用其受控默认（CLI 无 flag 时按 default 行为运行）。
        return PermissionAction::UseDefault;
    };
    let current = modes.current_mode_id.to_ascii_lowercase();
    if current == "bypass_permissions" || current == "bypass" {
        return PermissionAction::RejectBypass;
    }
    if mode_requires_default(tier) {
        if current == "default" {
            return PermissionAction::UseDefault;
        }
        if modes.has("default") {
            return PermissionAction::SetDefault;
        }
        return PermissionAction::RejectTierNeedsDefault;
    }
    if current == "default" {
        return PermissionAction::UseDefault;
    }
    if modes.has("default") {
        return PermissionAction::SetDefault;
    }
    if modes.has("auto") {
        return PermissionAction::UseAuto;
    }
    PermissionAction::RejectNoSafeMode
}

/// `-32602` 只有同时带权限模式文案时才算「模式不可用」，其它参数错误不能误触发重启。
pub fn mode_unavailable(error: &crate::doubao_acp::AcpErrorInfo) -> bool {
    if error.code != -32602 {
        return false;
    }
    let lower = error.raw.to_ascii_lowercase();
    error.raw.contains("所选权限模式不可用")
        || error.raw.contains("权限模式不可用")
        || error.raw.contains("未知权限模式")
        || lower.contains("permission mode")
        || lower.contains("unknown mode")
}

/// `session/set_mode` 的 `-32601`（方法不存在）或 `-32602`（模式不可用）可单次重启。
pub fn set_mode_retryable(error: &crate::doubao_acp::AcpErrorInfo) -> bool {
    matches!(error.code, -32601 | -32602)
}

/// 允许响应：只选 `allow_once`；没有该选项就不允许（不退回 `allow_always`）。
pub fn permission_allow_result(params: &Value) -> Option<Value> {
    let options = params.get("options").and_then(Value::as_array)?;
    let option_id = options
        .iter()
        .find(|item| item.get("kind").and_then(Value::as_str) == Some("allow_once"))
        .and_then(|item| item.get("optionId"))
        .and_then(Value::as_str)?;
    Some(json!({ "outcome": { "outcome": "selected", "optionId": option_id } }))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GateDecision {
    pub allow: bool,
    pub reason: &'static str,
    pub immediate: bool,
    pub message: Option<String>,
    pub risk_flags: Vec<&'static str>,
    pub locations: Vec<String>,
}

impl GateDecision {
    fn allow(reason: &'static str) -> Self {
        Self {
            allow: true,
            reason,
            immediate: false,
            message: None,
            risk_flags: Vec::new(),
            locations: Vec::new(),
        }
    }

    fn deny(reason: &'static str, immediate: bool) -> Self {
        Self {
            allow: false,
            reason,
            immediate,
            message: None,
            risk_flags: Vec::new(),
            locations: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UpdateDecision {
    pub decision: GateDecision,
    pub late_violation: bool,
}

#[derive(Clone, Debug)]
pub struct PermissionDecision {
    pub allow: bool,
    pub result: Value,
    pub reason: &'static str,
    pub message: Option<String>,
}

pub trait ToolGate {
    fn on_tool_call(&mut self, tool: &ToolCallInfo) -> GateDecision;
    fn on_tool_update(&mut self, tool: &ToolCallInfo, known: bool) -> UpdateDecision;
    fn on_permission_request(&mut self, params: &Value, tool: &Value) -> PermissionDecision;
    fn on_mode_update(&mut self, mode_id: &str) -> GateDecision;
}

/// 严格档的“无审计”门：保留旧 `AcpTurn::apply_update` 的行为，供单测使用。
pub struct StrictGate;

impl ToolGate for StrictGate {
    fn on_tool_call(&mut self, tool: &ToolCallInfo) -> GateDecision {
        let kind = effective_kind(&tool.kind, tool.raw_input.as_ref());
        GateDecision::deny("strict_all_denied", kind.is_high_risk())
    }

    fn on_tool_update(&mut self, tool: &ToolCallInfo, known: bool) -> UpdateDecision {
        let kind = effective_kind(&tool.kind, tool.raw_input.as_ref());
        UpdateDecision {
            decision: if known {
                GateDecision::deny("strict_all_denied", kind.is_high_risk())
            } else {
                GateDecision::deny("late_update", kind.is_high_risk())
            },
            late_violation: !known,
        }
    }

    fn on_permission_request(&mut self, params: &Value, _tool: &Value) -> PermissionDecision {
        PermissionDecision {
            allow: false,
            result: permission_reject_result(params),
            reason: "strict_all_denied",
            message: None,
        }
    }

    fn on_mode_update(&mut self, mode_id: &str) -> GateDecision {
        if mode_allowed(AgentTier::Strict, mode_id) {
            GateDecision::allow("mode_allowed")
        } else {
            GateDecision::deny("mode_violation", true)
        }
    }
}

/// 四档门禁：策略 + 审计 + 工具上下文。
pub struct DoubaoGate {
    pub tier: AgentTier,
    pub workspace: PathBuf,
    pub read_roots: Vec<PathBuf>,
    pub data_root: PathBuf,
    pub effective_mode: String,
    pub mode_source: String,
    pub session_id: Option<String>,
    pub request_id: Option<String>,
    pub audit_ok: bool,
    local_audit: Option<AuditWriter>,
}

impl DoubaoGate {
    pub fn new(
        tier: AgentTier,
        workspace: PathBuf,
        read_roots: Vec<PathBuf>,
        data_root: PathBuf,
        request_id: Option<String>,
    ) -> Self {
        Self {
            tier,
            workspace,
            read_roots,
            data_root,
            effective_mode: "unknown".to_string(),
            mode_source: "assumed".to_string(),
            session_id: None,
            request_id,
            audit_ok: true,
            local_audit: None,
        }
    }

    /// 测试注入：把审计写到临时目录，避免碰真实 `<data>`。
    pub fn with_audit_dir(mut self, dir: PathBuf) -> Result<Self, String> {
        self.local_audit = Some(AuditWriter::with_limits(dir, 8 * 1024 * 1024, 30, 200 * 1024 * 1024)?);
        Ok(self)
    }

    pub fn set_session_id(&mut self, session_id: Option<String>) {
        self.session_id = session_id;
    }

    pub fn set_effective_mode(&mut self, mode: crate::doubao_permission::PermissionMode) {
        self.effective_mode = mode.effective().as_str().to_string();
        self.mode_source = "session_declared".to_string();
    }

    pub fn set_assumed_mode(&mut self, mode: EffectiveMode) {
        self.effective_mode = mode.as_str().to_string();
        self.mode_source = "assumed".to_string();
    }

    /// 会话声明的模式与 2.38.4 无 modes 的受控推导分开记录，审计才能区分真实来源。
    pub fn apply_session_mode(&mut self, declared: bool, mode: PermissionMode) {
        if declared {
            self.set_effective_mode(mode);
        } else {
            self.set_assumed_mode(mode.effective());
        }
    }

    pub fn tier_notice(&self) -> &'static str {
        match self.tier {
            AgentTier::Strict => {
                "当前是严格档：所有工具调用都会被拒绝；需要读取/写入请到设置 → Agent 权限切换档位。"
            }
            AgentTier::ReadOnly => {
                "当前是只读档：只允许读取工作区与授权目录；写入、删除、移动、命令、联网都会被拒绝。"
            }
            AgentTier::ReadWrite => {
                "当前是读写档：只允许工作区内读取/写入；删除、移动、命令、联网都会被拒绝。"
            }
            AgentTier::All => "当前是全部档：可读写任意文件、执行命令、访问网络；审计会记录每一步。",
        }
    }

    fn audit_tool_event(
        &mut self,
        event: &str,
        tool: &ToolCallInfo,
        kind: ToolKind,
        decision: &Decision,
        decision_label: &str,
        result: &str,
        duration_ms: Option<u64>,
    ) -> Result<(), String> {
        let (summary, paths, args_hash) = args_summary(
            tool.raw_input.as_ref(),
            &self.workspace,
            &self.data_root,
        );
        let locations = if decision.locations.is_empty() {
            paths
        } else {
            decision.locations.clone()
        };
        let path_hash = locations
            .first()
            .map(|value| crate::agent_tools::path_hash(value));
        let label = tool_label(&tool.title, kind);
        let Self {
            local_audit,
            session_id,
            request_id,
            effective_mode,
            mode_source,
            tier,
            ..
        } = self;
        let audit = ToolAudit {
            cli_id: "doubao",
            backend: "doubao",
            tier: *tier,
            effective_mode,
            mode_source,
            session_id: session_id.as_deref(),
            request_id: request_id.as_deref(),
            tool_call_id: &tool.tool_call_id,
            tool_name: &label,
            kind: kind.as_str(),
            locations: &locations,
            args_summary: &summary,
            args_hash: &args_hash,
            decision: decision_label,
            reason_code: decision.reason,
            result,
            duration_ms,
            risk_flags: &decision.risk_flags,
            user_confirm: None,
        };
        let _ = path_hash;
        match local_audit {
            Some(writer) => writer.write_tool_event(event, &audit),
            None => crate::agent_audit::record_tool_event(event, &audit),
        }
    }

    fn mode_audit(&mut self, mode: &str, allowed: bool, reason: &str) -> Result<(), String> {
        let Self {
            local_audit,
            session_id,
            request_id,
            effective_mode,
            mode_source,
            tier,
            ..
        } = self;
        let audit = ModeAudit {
            cli_id: "doubao",
            backend: "doubao",
            tier: *tier,
            effective_mode,
            mode_source,
            session_id: session_id.as_deref(),
            request_id: request_id.as_deref(),
        };
        match local_audit {
            Some(writer) => writer.write_mode_changed(&audit, mode, allowed, reason),
            None => crate::agent_audit::record_mode_changed(&audit, mode, allowed, reason),
        }
    }

    fn policy_context(&self) -> PolicyContext<'_> {
        PolicyContext {
            tier: self.tier,
            workspace: &self.workspace,
            read_roots: &self.read_roots,
            data_root: &self.data_root,
        }
    }
}

impl ToolGate for DoubaoGate {
    fn on_tool_call(&mut self, tool: &ToolCallInfo) -> GateDecision {
        let kind = effective_kind(&tool.kind, tool.raw_input.as_ref());
        let mut paths = tool.locations.clone();
        paths.extend(crate::agent_tools::raw_input_paths(tool.raw_input.as_ref()));
        let decision = agent_permission::decide_tool(&self.policy_context(), kind, &paths);
        let requested = Decision {
            allowed: true,
            reason: "tool_requested",
            risk_flags: decision.risk_flags.clone(),
            locations: decision.locations.clone(),
        };
        let mut audit_ok = self
            .audit_tool_event("tool_requested", tool, kind, &requested, "observed", "unknown", None)
            .is_ok();
        let mut allow = decision.allowed;
        let mut reason = decision.reason;
        if allow && self.tier != AgentTier::Strict && !audit_ok {
            allow = false;
            reason = "no_audit";
        }
        if self
            .audit_tool_event(
                "tool_decision",
                tool,
                kind,
                &decision,
                if allow { "allow" } else { "deny" },
                "unknown",
                None,
            )
            .is_err()
        {
            audit_ok = false;
            if self.tier != AgentTier::Strict && allow {
                allow = false;
                reason = "no_audit";
            }
        }
        if !audit_ok {
            self.audit_ok = false;
        }
        let mut result = GateDecision {
            allow,
            reason,
            immediate: kind.is_high_risk(),
            message: None,
            risk_flags: decision.risk_flags,
            locations: decision.locations,
        };
        if !allow {
            result.message = Some(deny_message(self.tier, reason, kind));
        }
        result
    }

    fn on_tool_update(&mut self, tool: &ToolCallInfo, known: bool) -> UpdateDecision {
        let kind = effective_kind(&tool.kind, tool.raw_input.as_ref());
        let mut paths = tool.locations.clone();
        paths.extend(crate::agent_tools::raw_input_paths(tool.raw_input.as_ref()));
        let decision = agent_permission::decide_tool(&self.policy_context(), kind, &paths);
        let late = !known && matches!(tool.status.as_str(), "completed" | "failed" | "cancelled");
        if late {
            let _ = self.audit_tool_event(
                "tool_result",
                tool,
                kind,
                &decision,
                "late_violation",
                if tool.status == "failed" { "failed" } else { "completed" },
                None,
            );
            let allow = decision.allowed;
            let mut result = GateDecision {
                allow,
                reason: "late_update",
                immediate: kind.is_high_risk(),
                message: Some(
                    "检测到没有前置 tool_call 的迟到工具回执；已记为 late_violation 并提示，\
本轮不会把这次调用当成正常完成。"
                        .to_string(),
                ),
                risk_flags: decision.risk_flags.clone(),
                locations: decision.locations.clone(),
            };
            if !allow {
                result.message = Some(deny_message(self.tier, decision.reason, kind));
            }
            return UpdateDecision {
                decision: result,
                late_violation: true,
            };
        }
        if known {
            let result_label = match tool.status.as_str() {
                "completed" => "completed",
                "failed" | "cancelled" => "failed",
                _ => "unknown",
            };
            if self
                .audit_tool_event(
                    "tool_result",
                    tool,
                    kind,
                    &decision,
                    if decision.allowed { "observed" } else { "deny" },
                    result_label,
                    None,
                )
                .is_err()
            {
                self.audit_ok = false;
            }
        }
        UpdateDecision {
            decision: GateDecision {
                allow: decision.allowed,
                reason: decision.reason,
                immediate: kind.is_high_risk(),
                message: None,
                risk_flags: decision.risk_flags,
                locations: decision.locations,
            },
            late_violation: false,
        }
    }

    fn on_permission_request(&mut self, params: &Value, tool: &Value) -> PermissionDecision {
        let info = parse_tool_call(tool);
        let kind = effective_kind(&info.kind, info.raw_input.as_ref());
        let mut paths = info.locations.clone();
        paths.extend(crate::agent_tools::raw_input_paths(info.raw_input.as_ref()));
        let decision = agent_permission::decide_tool(&self.policy_context(), kind, &paths);
        let request_record = Decision {
            allowed: true,
            reason: "tool_requested",
            risk_flags: decision.risk_flags.clone(),
            locations: decision.locations.clone(),
        };
        if self
            .audit_tool_event(
                "tool_requested",
                &info,
                kind,
                &request_record,
                "observed",
                "unknown",
                None,
            )
            .is_err()
        {
            self.audit_ok = false;
        }
        let mut allow = decision.allowed && self.audit_ok;
        let mut reason = if self.audit_ok {
            decision.reason
        } else {
            "no_audit"
        };
        if allow {
            if let Some(result) = permission_allow_result(params) {
                if self
                    .audit_tool_event(
                        "tool_decision",
                        &info,
                        kind,
                        &decision,
                        "allow",
                        "unknown",
                        None,
                    )
                    .is_err()
                {
                    self.audit_ok = false;
                    return PermissionDecision {
                        allow: false,
                        result: permission_reject_result(params),
                        reason: "no_audit",
                        message: Some(deny_message(self.tier, "no_audit", kind)),
                    };
                }
                return PermissionDecision {
                    allow: true,
                    result,
                    reason: decision.reason,
                    message: None,
                };
            }
            allow = false;
            reason = "no_allow_once";
        }
        let _ = self.audit_tool_event(
            "tool_decision",
            &info,
            kind,
            &decision,
            "deny",
            "not_run",
            None,
        );
        PermissionDecision {
            allow,
            result: permission_reject_result(params),
            reason,
            message: Some(deny_message(self.tier, reason, kind)),
        }
    }

    fn on_mode_update(&mut self, mode_id: &str) -> GateDecision {
        let allowed = mode_allowed(self.tier, mode_id);
        let reason = if allowed { "mode_allowed" } else { "mode_violation" };
        if self.mode_audit(mode_id, allowed, reason).is_err() {
            self.audit_ok = false;
        }
        if allowed {
            GateDecision::allow(reason)
        } else {
            let mut decision = GateDecision::deny(reason, true);
            decision.message = Some(format!(
                "Agent 自行把权限模式切换到「{mode_id}」，超出当前档位允许范围；已取消本轮并强杀进程。"
            ));
            decision
        }
    }
}

/// 按档位给出可操作的拒绝说明（用户可见，但只出现占位路径）。
pub fn deny_message(tier: AgentTier, reason: &'static str, kind: ToolKind) -> String {
    let specific = match reason {
        "path_traversal" => "路径包含 `..`，已按穿越攻击拒绝。",
        "path_unc" => "不允许 UNC 网络路径。",
        "path_device" => "不允许设备路径。",
        "path_ads" => "不允许备用数据流（ADS）。",
        "path_env" => "不允许环境变量展开路径。",
        "path_outside" => "目标不在允许的工作区/授权目录内。",
        "sensitive_path" => "目标是敏感目录（登录数据、密钥、系统目录等），永久拒绝。",
        "path_unknown" => "工具没有给出可校验的路径，按 fail-closed 拒绝。",
        "self_protected" => "目标是审计日志或权限策略文件，任何档位都不允许改写。",
        "no_audit" => "审计不可写，本轮已强制退回严格并拒绝工具。",
        "unknown_kind" => "工具类别未知或属于 other/MCP，非「全部」档一律拒绝。",
        "execute_denied" => "当前档位不允许执行命令（读写档也禁止，防止一条命令绕过路径限制）。",
        "fetch_denied" => "当前档位不允许联网抓取（防止把本机内容带出去）。",
        "delete_denied" => "当前档位不允许删除。",
        "move_denied" => "当前档位不允许移动/重命名。",
        "write_denied" => "当前档位不允许写入。",
        "switch_mode_denied" => "当前档位不允许 Agent 自行切换权限模式。",
        "late_update" => "收到没有前置 tool_call 的迟到回执，已记为 late_violation。",
        "mode_violation" => "Agent 自行切换到了档位不允许的权限模式。",
        "no_allow_once" => "CLI 没有提供 allow_once 选项；按最小授权原则拒绝。",
        _ => "已按当前 Agent 权限档位拒绝。",
    };
    format!(
        "豆包想调用工具（{}）：{specific}\n{}",
        tool_label("", kind),
        match tier {
            AgentTier::Strict => "当前是严格档：所有工具调用都会被拒绝；需要读取/写入请到设置 → Agent 权限切换档位。",
            AgentTier::ReadOnly => "当前是只读档：只允许读取工作区与授权目录。",
            AgentTier::ReadWrite => "当前是读写档：只允许工作区内读取/写入。",
            AgentTier::All => "当前是全部档：仍会记录审计并保护审计/策略文件。",
        }
    )
}

/// UI 的模式来源（`session_declared` / `assumed`）。
pub fn mode_source_label(source: &str) -> &str {
    source
}

#[cfg(test)]
#[path = "doubao_permission/tests.rs"]
mod tests;
