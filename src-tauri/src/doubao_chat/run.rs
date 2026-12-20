//! `AcpRun` 的单轮状态与收口逻辑，拆出主文件以守住 `doubao_chat.rs` 的行数预算。

use super::{
    cli_detail, emit, handle_notification, is_cancelled, kill_child_process, take_cancelled,
    DoubaoChatReply, ACP_STARTUP_TIMEOUT, AUTO_PERMISSION_NOTICE, CHAT_POST_CONTENT_IDLE,
    CHAT_POST_CONTENT_IDLE_OPEN, CHAT_TOTAL_TIMEOUT, CHAT_TOOL_IDLE_TIMEOUT, FIRST_EVENT_TIMEOUT,
};
use crate::{
    agent_permission::{AgentTier, ChatPolicySnapshot},
    doubao_acp::{AcpClient, AcpErrorInfo, AcpTimeouts, AcpTurn, PermissionMode, PromptWatch},
    doubao_permission::DoubaoGate,
};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    thread,
    time::{Duration, Instant},
};
use tauri::AppHandle;

/// 「全部」档只对 execute 放宽：总 600s、工具空窗 300s。
const ALL_TIER_TOTAL_TIMEOUT: Duration = Duration::from_secs(600);
const ALL_TIER_TOOL_IDLE_TIMEOUT: Duration = Duration::from_secs(300);

pub(super) struct AcpRun<'a> {
    pub(super) client: AcpClient,
    app: &'a AppHandle,
    request_id: Option<&'a str>,
    cancel_key: Option<&'a str>,
    pub(super) watch: PromptWatch,
    /// 本轮事件闸门：`begin_prompt` 之前是 `session/load` 的历史回放，全部丢弃。
    pub(super) turn: AcpTurn,
    /// T-46：四档策略门禁（工具调用/权限请求/模式变更都经过它）。
    pub(super) gate: DoubaoGate,
    /// 开轮时的档位 epoch：设置页切换后本轮立即中断。
    pub(super) tier_epoch: u64,
    user_cancelled: bool,
    pub(super) session_id: Option<String>,
    pub(super) permission_mode: PermissionMode,
    pub(super) notices: Vec<String>,
    pub(super) last_error: Option<AcpErrorInfo>,
}

impl<'a> AcpRun<'a> {
    pub(super) fn new(
        client: AcpClient,
        app: &'a AppHandle,
        request_id: Option<&'a str>,
        cancel_key: Option<&'a str>,
        snapshot: &ChatPolicySnapshot,
        workspace: PathBuf,
    ) -> Self {
        let policy = &snapshot.policy;
        let all_tier = policy.tier == AgentTier::All;
        let timeouts = AcpTimeouts {
            startup: ACP_STARTUP_TIMEOUT,
            first_event: FIRST_EVENT_TIMEOUT,
            tool_idle: if all_tier {
                ALL_TIER_TOOL_IDLE_TIMEOUT
            } else {
                CHAT_TOOL_IDLE_TIMEOUT
            },
            post_content_idle: CHAT_POST_CONTENT_IDLE,
            post_content_idle_open: CHAT_POST_CONTENT_IDLE_OPEN,
            total: if all_tier {
                ALL_TIER_TOTAL_TIMEOUT
            } else {
                CHAT_TOTAL_TIMEOUT
            },
        };
        let gate = DoubaoGate::new(
            policy.tier,
            workspace,
            policy.read_roots.clone(),
            crate::paths::data_root(),
            request_id.map(str::to_string),
        );
        Self {
            client,
            app,
            request_id,
            cancel_key,
            watch: PromptWatch::new(timeouts),
            turn: AcpTurn::default(),
            gate,
            tier_epoch: snapshot.epoch,
            user_cancelled: false,
            session_id: None,
            permission_mode: PermissionMode::Default,
            notices: Vec::new(),
            last_error: None,
        }
    }

    /// 本轮 `session/prompt` 已发出：清空上一轮残留，开始接收本轮事件。
    pub(super) fn begin_prompt(&mut self) {
        self.turn.begin_prompt();
        self.watch.begin_prompt();
    }

    pub(super) fn text(&self) -> String {
        self.turn.text().to_string()
    }

    /// 超时 / 取消 / 拒绝工具的兜底收口：只杀本次 spawn 的直接子进程，
    /// 不碰 CLI 全机共享的 `--type=service` 守护进程。
    pub(super) fn kill(&mut self) {
        let pid = self.client.pid();
        kill_child_process(self.client.child_mut(), pid);
    }

    /// 统一收口：正常结束给 CLI 500ms 关闭 stdin；其余路径立即单进程强杀。
    pub(super) fn finish_reply(
        &mut self,
        text: String,
        extra_notice: Option<&str>,
        security_denied: bool,
        graceful: bool,
    ) -> DoubaoChatReply {
        if graceful {
            self.client.close_stdin();
            let wait_until = Instant::now() + Duration::from_millis(500);
            while Instant::now() < wait_until {
                if self.client.child_mut().try_wait().ok().flatten().is_some() {
                    break;
                }
                thread::sleep(Duration::from_millis(20));
            }
        }
        // 正常优雅退出已在上面观察到子进程结束，这里不再重复 taskkill；
        // 超时/异常路径仍由 kill() 单进程强杀兜底。
        if !matches!(self.client.child_mut().try_wait(), Ok(Some(_))) {
            self.kill();
        }
        let mut notices = self.notices.clone();
        if let Some(extra) = extra_notice.map(str::trim).filter(|value| !value.is_empty()) {
            notices.push(extra.to_string());
        }
        let notice = if notices.is_empty() {
            None
        } else {
            Some(notices.join(" "))
        };
        DoubaoChatReply {
            text,
            session_id: self.session_id.clone(),
            notice,
            permission_mode: Some(self.permission_mode.as_str().to_string()),
            permission_tier: Some(self.gate.tier.as_str().to_string()),
            effective_mode: Some(self.gate.effective_mode.clone()),
            mode_source: Some(self.gate.mode_source.clone()),
            security_denied,
        }
    }

    /// 用户点了「停止生成」：先发 ACP cancel，再杀进程树。已推送的正文由前端保留。
    pub(super) fn check_cancel(&mut self) -> Result<(), String> {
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

    pub(super) fn stderr_detail(&self) -> Option<String> {
        cli_detail(&self.client.stderr())
    }

    pub(super) fn exit_error(&mut self, context: &str) -> String {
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

    pub(super) fn handle_server_message(&mut self, message: &Value) -> Result<(), String> {
        let app = self.app;
        let request_id = self.request_id;
        let outcome = crate::agent_permission::with_current_epoch(self.tier_epoch, || handle_notification(
            &mut self.turn,
            &mut self.client,
            self.session_id.as_deref(),
            message,
            &mut self.gate,
            &mut |kind, text| emit(Some(app), request_id, kind, text),
        ))??;
        if let Some(tool_id) = outcome.tool_started.as_deref() {
            self.watch.note_tool_started(tool_id);
        }
        if let Some(tool_id) = outcome.tool_finished.as_deref() {
            self.watch.note_tool_finished(tool_id);
        }
        if outcome.late_violation && !self.turn.security_denied() {
            // 未导致拒绝的迟到回执也要让用户看见，不能只写日志。
            let detail = self
                .turn
                .late_tool()
                .map(|tool| tool.summary())
                .unwrap_or_else(|| "未知工具".to_string());
            self.notices.push(format!(
                "检测到没有前置调用的迟到工具回执：{detail}；已记为 late_violation。"
            ));
        }
        if outcome.active {
            self.watch.observe();
            // 已经有正文就关闭「首正文 45s」分支；thought 不算正文。
            if !self.turn.text().is_empty() {
                self.watch.mark_content(self.turn.text());
            }
        }
        Ok(())
    }

    pub(super) fn tool_denied_error(&self) -> String {
        let mut error = self.turn.tool_denied_error();
        error.push_str(&format!("\n{}", self.gate.tier_notice()));
        error
    }

    pub(super) fn security_error(&self) -> String {
        let base = self.tool_denied_error();
        if self.permission_mode == PermissionMode::Auto {
            format!("{base}\n{AUTO_PERMISSION_NOTICE}")
        } else {
            base
        }
    }

    pub(super) fn user_cancelled(&self) -> bool {
        self.user_cancelled
    }
}
